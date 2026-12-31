// air-app.ts — AIR application descriptor (air-native-app.xml) parsing plus
// bootstrap/manifest generation for the `--air-app` migration adapter.
//
// A hand-written minimal XML extractor (zero dependencies) reads the few fields
// as-aot needs from an AIR app.xml, then turns them into an AS3 bootstrap source
// string (fed through the normal lexer/parser, so the "frontend only translates"
// rule holds) and a build manifest that links the Skia + SDL2 backend.
//
// The one piece of information app.xml does NOT carry is the document class
// (main class) — mxmlc gets it from the compile arguments, not the descriptor.
// So the main class must come from `--main-class`, or (by convention) a unique
// `src/**/Main.as` whose `package` statement yields the FQN.

import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { resolve, dirname, relative, basename, sep, isAbsolute } from 'node:path';
import { resolveExtensionPackages } from './ane.ts';
import { AUDIO_GLUE_HOSTS, checkFailure, requireCheck, type CheckCtx } from './checks.ts';
import { applyManifest, defaultBuildConfig, nonWindowsVendorKey, type Manifest } from './build.ts';

// A single <font> entry under <embedFonts>. AIR uses these for StageText custom
// fonts: <fontPath> is the ttf relative to the app root, <fontName> is the name
// StageText references it by (which need not equal the ttf's internal family).
export interface EmbedFont {
  path: string;
  name: string;
}

export interface AirAppInfo {
  id: string;
  versionNumber: string;
  versionLabel: string;
  filename: string;
  content: string;
  title: string;
  // Release metadata: <name> is the product's display name; <title> only names
  // the initial window. Icons remain descriptor-relative until the generated
  // manifest resolves them (the same rule as every other path field).
  name: string;
  // <publisher>/<copyright>: Windows VERSIONINFO CompanyName and LegalCopyright.
  // AIR itself only shows these in the installer/app-manager UI, but a native PE
  // exposes them in the file properties page, so the release packager fills them
  // from the descriptor instead of leaving the company blank.
  publisher: string;
  copyright: string;
  icons: Record<string, string>;
  visible: boolean;
  resizable: boolean;
  width: number;
  height: number;
  displayResolution: string;
  renderMode: string;
  depthAndStencil: boolean;
  // The rest of <initialWindow>: the frame style of the app's FIRST window. Kept in
  // one object because that is the only window AIR's descriptor describes — measured
  // on adl 51.4.1, a `<resizable>false</resizable>` descriptor still yields a
  // `new NativeWindow(new NativeWindowInitOptions())` whose resizable/maximizable/
  // minimizable are all true and whose minSize/maxSize are the platform's defaults
  // (temp/nwwin/Leak.as) — so nothing here may be read for a window the program makes.
  style: InitialWindowStyle;
  // <architecture> — the bit width of the Windows captive app, "32" or "64".
  // AIR's default is 32 when the element is absent (airsdk.dev
  // application#architecture), so that is what a descriptor without it means.
  architecture: string;
  fonts: EmbedFont[];
  // <extensions><extensionID>…</extensionID></extensions> — the native extensions
  // this app requires, named by ID. AIR declares them here and never by path; the
  // packages are located through an `-extdir` on the command line instead. Kept in
  // descriptor order, because that order decides the build's extension table.
  extensionIDs: string[];
}

// The <initialWindow> members that describe the initial window's frame besides its
// size/title/content. AIR's schema fixes each one's domain: <systemChrome> is
// "none"|"standard", <x>/<y> are xs:int (negative is legal), and <minSize>/<maxSize>
// are BoundsSizeType — a whitespace-separated list of exactly two unsigned ints, e.g.
// `<minSize>300 500</minSize>`.
export interface InitialWindowStyle {
  maximizable: boolean;
  minimizable: boolean;
  systemChrome: string;
  // <transparent>: the window's backing store carries alpha, and the stage's own
  // colour is NOT filled (measured on adl 51.4.1: `stage.color` still answers
  // 0xFFFFFFFF while the window image is alpha 0 wherever the display list did not
  // paint). Consumed as ASC_WINDOW_TRANSPARENT by the glue's window creation and by
  // the generated compose step's clear.
  transparent: boolean;
  x?: number;
  y?: number;
  minSize?: { w: number; h: number };
  maxSize?: { w: number; h: number };
}

export class AirAppError extends Error {}

// Reverse-DNS third-party library directories. They ship with real AIR apps but
// usually depend on language features outside this compiler's subset, so the
// src/**/*.as walk skips them (mirroring test.ts's SKIP_DIRS). The specific
// GreenSock core files the air-native demo reaches are re-added explicitly.
const THIRD_PARTY_DIRS = new Set(['com', 'org', 'net']);
// Dead-code sources skipped by the src walk (path relative to srcDir). Starling
// ships TWO AssetManager classes: the legacy starling.utils.AssetManager (1.x)
// and the current starling.assets.AssetManager. This demo reaches only the latter;
// the legacy one is unreferenced here AND its identical short name collides with
// the current class in the compiler's global short-name alias table, so it is
// excluded rather than let `AssetManager` resolve to the wrong FQN.
const SKIP_FILES = new Set(['starling/utils/AssetManager.as']);
// GreenSock core files TweenDemo actually reaches. Only these are pulled in; the
// rest of the vendored com/greensock library (TweenMax/TimelineMax/loading/layout/
// motionPaths/43 plugins/easing/help bundle) stays outside the subset and is left
// to the mxmlc/adl path (build-and-run.sh). Mirrors test.ts's GREENSOCK_CORE.
//
// 阶段二百五十四: examples/air-native no longer vendors these under its own src/ —
// they live in the shared root examples/as-library and the app reaches them with
// `--as-class-path`. This re-add therefore finds nothing for THAT demo; it stays
// because it is a generic convenience for projects that still vendor a greensock
// core inside their own src/ (where the reverse-DNS walk would skip it).
const GREEN_SOCK_CORE = [
  'com/greensock/TweenLite.as',
  'com/greensock/core/TweenCore.as',
  'com/greensock/core/SimpleTimeline.as',
  'com/greensock/core/PropTween.as',
  'com/greensock/plugins/TweenPlugin.as',
  'com/greensock/easing/Quad.as',
  'com/greensock/easing/Cubic.as',
];
// Adobe's AGALMiniAssembler (com/adobe/utils) is the official AGAL1 assembler that
// Stage3D demos drive to build their shader binaries. It sits in a reverse-DNS
// third-party dir (skipped by the src walk) but is a hard dependency of those
// demos, so it is re-added explicitly — same pattern as GREEN_SOCK_CORE.
const ADOBE_UTILS_CORE = [
  'com/adobe/utils/AGALMiniAssembler.as',
];

// Stage3D usage detector: the generated manifest must link stage3d_glue.mm +
// define ASC_RENDER_STAGE3D (the offscreen Metal triangle pipeline), otherwise
// Context3D falls back to a no-op software state machine and the demo renders
// nothing but the 2D display list (the "white screen" symptom). Detect it by
// scanning for the flash.display3D import, the unambiguous marker that a project
// drives the programmable pipeline.
function detectStage3D(asFiles: string[]): boolean {
  for (const f of asFiles) {
    try {
      if (readFileSync(f, 'utf8').includes('flash.display3D')) return true;
    } catch {
      // unreadable file: skip
    }
  }
  return false;
}

// Network usage detector: a remote URL is only fetched when the build declares a
// transport backend, and the backend is chosen by a *define* (the generated C is
// byte-identical either way). Without one, `http(s)://` still runs through the
// async job table — so the async contract holds and the app compiles cleanly —
// but every request ends in AS_JOB_ERR_UNSUPPORTED, which surfaces as ioError on
// every load (the "网络访问都是 ioError" symptom).
//
// `URLRequest` is the marker, and it is the WHOLE marker: every path that reaches
// the HTTP seam must build one first (URLLoader.load, URLStream.load, Loader.load
// for a remote image, navigateToURL/sendToURL), whereas the `flash.net` *package*
// also hosts classes that never touch the network — SharedObject, FileReference,
// LocalConnection. Matching the package name would link 1.4 MB of static curl into
// an app that only wants local storage and, worse, would hard-fail on a machine
// without vendor/curl (see the check in prepareAirApp). Deliberately NOT a marker
// either: Socket/XMLSocket (they need ASC_SOCK_POSIX, not the HTTP backend) and
// NetConnection/NetStream (RTMP has no curl backend here).
// Same shape as detectStage3D: scan the app's own sources, no config to write.
function detectNetworking(asFiles: string[]): boolean {
  for (const f of asFiles) {
    try {
      const text = readFileSync(f, 'utf8');
      // air.net.WebSocket is a networking user too: its transport is the same
      // static libcurl archive (curl_ws_*), so an app that only speaks WebSocket
      // must still get ASC_HAVE_CURL and the curl link line.
      if (text.includes('URLRequest') || text.includes('air.net.WebSocket')) return true;
    } catch {
      // unreadable file: skip
    }
  }
  return false;
}

// Text-drawing detector: on a web build every glyph comes from a font the page
// injects — the browser sandbox has NO system fonts, so with nothing registered
// sk_platform_fontmgr() returns SkFontMgr_New_Custom_Empty() and drawString
// paints nothing at all. An app that draws text without a font therefore renders
// its TextFields as empty boxes: the field's own background paints (so the
// layout is visibly there) and every glyph is missing. Native/adl are immune
// (CoreText enumerates the installed families), which makes this a web-only trap,
// and a SILENT one: the build succeeds, the page runs, only the text is absent.
//
// `flash.text` is the marker: unlike `flash.net` (whose SharedObject /
// FileReference never touch the network — see detectNetworking), the whole
// package is about drawing text (TextField, TextFormat, TextFieldAutoSize,
// StaticText…), so there is no class in it that would make this a false positive.
function detectText(asFiles: string[]): boolean {
  for (const f of asFiles) {
    try {
      if (readFileSync(f, 'utf8').includes('flash.text')) return true;
    } catch {
      // unreadable file: skip
    }
  }
  return false;
}

// Audio (flash.media) is delivered by a backend the build layer chooses, exactly
// like the network transport: vendor/audio_glue.c (miniaudio) is compiled into
// the app and ASC_HAVE_AUDIO turns the as_audio_* seam from "no backend" into a
// real device. The generated C is byte-identical either way — without the define
// play() honestly returns null and areSoundsInaccessible() is true rather than
// pretending to play (src/runtime.ts).
function detectAudio(asFiles: string[]): boolean {
  for (const f of asFiles) {
    try {
      if (readFileSync(f, 'utf8').includes('flash.media')) return true;
    } catch {
      // unreadable file: skip
    }
  }
  return false;
}

// Extract the text of a single element by name (no nested same-name elements in
// the AIR descriptor subset we read).
function childText(xml: string, name: string): string | null {
  const m = xml.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? m[1].trim() : null;
}

// Strip XML comments (`<!-- … -->`) from a descriptor.
//
// Not cosmetic: every reader below is regex-based, and the SDK's own descriptor
// template comments whole element examples out (`<!-- <width></width> -->`,
// `<!-- <visible></visible> -->`, `<!-- <extensionID></extensionID> -->` …). A tag
// name spelled inside a comment would then be read as a live element: an empty
// <width> parses to NaN and trips the width/height check, and a commented-out
// <extensionID> asks the build for an extension the app has switched off.
// Comments carry no descriptor data, so comment-free descriptors parse as before.
//
// Deliberately not imported from ane.ts, which strips comments from an
// extension.xml: air-app parses the DESCRIPTOR and reads no ANEs (§2.8's table),
// and the two are different inputs sharing only a syntax.
function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

// Parse <extensions> into the extensionID list.
//
//   <extensions>
//     <extensionID>com.example.MyExtension</extensionID>…
//   </extensions>
//
// Comments are stripped first, for the reason above.
function parseExtensionIDs(xml: string): string[] {
  const wrap = stripXmlComments(xml).match(/<extensions\b[^>]*>([\s\S]*?)<\/extensions>/);
  if (!wrap) return [];
  const ids: string[] = [];
  const re = /<extensionID\b[^>]*>([\s\S]*?)<\/extensionID>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(wrap[1])) !== null) {
    // A whitespace-only body is the template's placeholder, not an extension.
    const id = m[1].trim();
    if (id !== '') ids.push(id);
  }
  return ids;
}

// Parse <embedFonts> into [{ path, name }]. AIR nests it as
//   <embedFonts><font><fontPath>ttf/x.ttf</fontPath><fontName>x</fontName></font>…</embedFonts>
// with any number of <font> children. Empty (the common case) yields [].
function parseEmbedFonts(xml: string): EmbedFont[] {
  const wrap = xml.match(/<embedFonts\b[^>]*>([\s\S]*?)<\/embedFonts>/);
  if (!wrap) return [];
  const fonts: EmbedFont[] = [];
  const re = /<font\b[^>]*>([\s\S]*?)<\/font>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(wrap[1])) !== null) {
    const path = childText(m[1], 'fontPath');
    const name = childText(m[1], 'fontName');
    if (path) fonts.push({ path, name: name ?? path });
  }
  return fonts;
}

export function parseAirApp(xml: string): AirAppInfo {
  // Comments are dropped before any element is read; see stripXmlComments for why
  // an AIR-accepted descriptor would otherwise be rejected here.
  const doc = stripXmlComments(xml);
  const id = childText(doc, 'id') ?? '';
  const versionNumber = childText(doc, 'versionNumber') ?? '';
  const versionLabel = childText(doc, 'versionLabel') ?? '';
  const filename = childText(doc, 'filename') ?? '';
  const name = childText(doc, 'name') ?? '';
  const publisher = childText(doc, 'publisher') ?? '';
  const copyright = childText(doc, 'copyright') ?? '';
  const icons: Record<string, string> = {};
  const iconBlock = doc.match(/<icon\b[^>]*>([\s\S]*?)<\/icon>/);
  if (iconBlock) {
    const image = /<(image\d+x\d+)\b[^>]*>([\s\S]*?)<\/\1>/g;
    let match: RegExpExecArray | null;
    while ((match = image.exec(iconBlock[1])) !== null) {
      const path = match[2].trim();
      if (path) icons[match[1]] = path;
    }
  }

  const iw = doc.match(/<initialWindow\b[^>]*>([\s\S]*?)<\/initialWindow>/);
  const iwXml = iw ? iw[1] : '';
  const content = childText(iwXml, 'content') ?? '';
  const title = childText(iwXml, 'title') ?? '';
  const visibleStr = childText(iwXml, 'visible') ?? 'true';
  const resizableStr = childText(iwXml, 'resizable') ?? 'true';
  const widthStr = childText(iwXml, 'width') ?? '800';
  const heightStr = childText(iwXml, 'height') ?? '600';
  // AIR's default is "standard" (1x, blurry on Retina); "high" renders at the
  // device's native resolution.
  const resolutionStr = (childText(iwXml, 'requestedDisplayResolution') ?? 'standard').toLowerCase();
  // <renderMode> selects the GPU/CPU split (see airsdk.dev initialWindow):
  //   auto   (default) — currently falls back to CPU mode.
  //   cpu    — hardware acceleration is not used (software raster + putImageData).
  //   direct — composition on CPU, blit via GPU (software raster + WebGL blit).
  //   gpu    — full hardware-accelerated composition (Ganesh; not yet wired).
  const renderMode = (childText(iwXml, 'renderMode') ?? 'auto').toLowerCase();
  // <depthAndStencil> allocates the depth/stencil buffer at startup, before any
  // content loads (required for Context3D.configureBackBuffer's matching
  // enableDepthAndStencil flag). Only valid when renderMode is direct/gpu.
  const depthAndStencil = (childText(iwXml, 'depthAndStencil') ?? 'false').toLowerCase() === 'true';
  // <architecture> is a direct child of <application>, NOT of <initialWindow>,
  // and it exists for the Windows captive app only: it picks 32- or 64-bit. AIR's
  // documented default is 32 — which is also what the project's own descriptor
  // carries. Any other value is a descriptor AIR itself rejects, so it is an
  // error rather than a silently-ignored fallback (§2.5).
  const architectureStr = (childText(doc, 'architecture') ?? '32').trim();
  if (architectureStr !== '32' && architectureStr !== '64') {
    throw new AirAppError(`air-app.xml <architecture> must be "32" or "64" (got "${architectureStr}")`);
  }

  const visible = visibleStr.toLowerCase() !== 'false';
  const resizable = resizableStr.toLowerCase() !== 'false';
  const width = parseInt(widthStr, 10);
  const height = parseInt(heightStr, 10);
  // <maximizable>/<minimizable>/<systemChrome> are the initial window's frame as well,
  // and each one is observable: AIR answers the first two back through
  // `stage.nativeWindow.maximizable/minimizable` and puts them on the real win32 frame
  // (measured: WS_MAXIMIZEBOX ⟺ maximizable, WS_MINIMIZEBOX ⟺ minimizable,
  // temp/nwwin/out-ws-*.txt), while systemChrome decides whether the frame has a
  // non-client area at all. An out-of-domain value is an error rather than a silent
  // fallback: AIR's schema rejects it, so a descriptor carrying one is already broken.
  const maximizable = (childText(iwXml, 'maximizable') ?? 'true').toLowerCase() !== 'false';
  const minimizable = (childText(iwXml, 'minimizable') ?? 'true').toLowerCase() !== 'false';
  // <transparent> is a plain AIR boolean; an out-of-domain value is treated as false
  // the same way AIR's schema does for the other booleans above.
  const transparent = (childText(iwXml, 'transparent') ?? 'false').toLowerCase() !== 'false';
  const systemChrome = (childText(iwXml, 'systemChrome') ?? 'standard').toLowerCase();
  if (systemChrome !== 'standard' && systemChrome !== 'none') {
    throw new AirAppError(`air-app.xml <initialWindow> <systemChrome> must be "standard" or "none" (got "${systemChrome}")`);
  }
  const style: InitialWindowStyle = {
    maximizable,
    minimizable,
    systemChrome,
    transparent,
    x: parseWindowInt(childText(iwXml, 'x'), 'x'),
    y: parseWindowInt(childText(iwXml, 'y'), 'y'),
    minSize: parseBoundsSize(childText(iwXml, 'minSize'), 'minSize'),
    maxSize: parseBoundsSize(childText(iwXml, 'maxSize'), 'maxSize'),
  };
  const fonts = parseEmbedFonts(doc);
  const extensionIDs = parseExtensionIDs(xml);

  if (!id || !filename) {
    throw new AirAppError('air-app.xml is missing <id> or <filename>');
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AirAppError('air-app.xml <initialWindow> width/height must be positive integers');
  }
  return { id, versionNumber, versionLabel, filename, content, title: title || filename, name: name || filename, publisher, copyright, icons, visible, resizable, width, height, displayResolution: resolutionStr, renderMode, depthAndStencil, style, architecture: architectureStr, fonts, extensionIDs };
}

// <x>/<y> of <initialWindow>, both xs:int — so a negative coordinate is legal and means
// what it says (a window whose frame starts off the top-left of the desktop).
function parseWindowInt(text: string | null, name: string): number | undefined {
  if (text === null) return undefined;
  const raw = text.trim();
  if (raw === '') return undefined;
  const v = Number(raw);
  if (!Number.isInteger(v)) {
    throw new AirAppError(`air-app.xml <initialWindow> <${name}> must be an integer (got "${raw}")`);
  }
  return v;
}

// BoundsSizeType: a whitespace-separated list of exactly two unsigned ints.
function parseBoundsSize(text: string | null, name: string): { w: number; h: number } | undefined {
  if (text === null) return undefined;
  const raw = text.trim();
  if (raw === '') return undefined;
  const parts = raw.split(/\s+/);
  const nums = parts.map((p) => Number(p));
  if (parts.length !== 2 || !nums.every((n) => Number.isInteger(n) && n >= 0)) {
    throw new AirAppError(`air-app.xml <initialWindow> <${name}> must be two unsigned integers, e.g. <${name}>300 500</${name}> (got "${raw}")`);
  }
  return { w: nums[0], h: nums[1] };
}

// Short name of a fully-qualified class: `demo.Main` -> `Main`.
export function shortClassName(fqn: string): string {
  const i = fqn.lastIndexOf('.');
  return i >= 0 ? fqn.slice(i + 1) : fqn;
}

function escapeAsString(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

// Generate the bootstrap AS3 source (equivalent to boot-gui.as / boot.as). It is
// parsed by the normal lexer/parser rather than emitted as C directly.
export function generateBootstrap(info: AirAppInfo, mainClass: string): string {
  const short = shortClassName(mainClass);
  const lines: string[] = [
    `// auto-generated bootstrap by as-aot --air-app (main class: ${mainClass})`,
    `import ${mainClass};`,
    // Only the offscreen branch needs a File (see below). Emitted at the head
    // because an AS3 import is only legal at the top of the compilation unit --
    // and by SHORT name, not fully qualified: `flash.filesystem.File.x` is a
    // member read on a Class VALUE, which goes through the reflection helper
    // (as_class_member_value), and the built-in File carries no static member
    // table, so it reads undefined and throws #1010 at run time (measured).
    ...(info.visible ? [] : ['import flash.filesystem.File;']),
    '',
    // Resolve Stage via its fully-qualified name so the built-in flash.display
    // Stage (keyed by short name 'Stage' in classMap) is used, not a user
    // starling.display.Stage whose constructor takes width/height.
    'var stage:flash.display.Stage = new flash.display.Stage();',
    // adl creates the NativeWindow before the document class runs, so stage
    // dimensions are already set when Main's constructor reads them. Preset
    // stageWidth/stageHeight here so trace(stage.stageWidth, stage.stageHeight)
    // inside Main.start() matches adl (1000 680) instead of default 0 0.
    `stage.stageWidth = ${info.width};`,
    `stage.stageHeight = ${info.height};`,
    `var app:${short} = new ${short}();`,
    'stage.addChild(app);',
  ];
  if (info.visible) {
    lines.push(`stage.showWindow(${info.width}, ${info.height}, "${escapeAsString(info.title)}");`);
    lines.push('trace("window closed");');
  } else {
    // The offscreen frame goes into the app's OWN directory, not the process's
    // CWD: `File.applicationDirectory` is the executable's directory for a
    // native build (= the `-o` dir, see docs/zh-cn/swc.md §11) and the page's
    // directory on web, and both the extensions/ staging and icudtl.dat land
    // there too — so the PNG is a build product that moves with the output
    // rather than a side effect on whatever directory the program was started
    // from. Measured: with a bare `"<filename>.png"` the regression suite (which
    // runs examples with cwd = the repo root) collected ane-app.png IN THE
    // SOURCE TREE, because a relative path is resolved against the CWD.
    lines.push(`stage.render(${info.width}, ${info.height}, File.applicationDirectory.resolvePath("${escapeAsString(info.filename)}.png").nativePath);`);
    lines.push(`trace("${escapeAsString(info.filename)} rendered");`);
  }
  lines.push('');
  return lines.join('\n');
}

// ---- GPU window backend (--gpu-backend) ---------------------------------------
//
// Which native API composites the window. `auto` is the behaviour every build had
// before this switch existed: the platform's own backend, D3D12 on Windows and
// Metal on macOS. The other two names exist for one reason — D3D12 cannot run
// below Windows 10 1507 (WDDM 2.0 + feature level 11_0 are hard requirements of
// device creation), while `gl` goes through the WGL context opengl32.dll has
// provided since XP, which makes it the only GPU-accelerated option on Windows
// 7/8.x. See the header of vendor/gl_glue.cc for what that costs.
//
// This is deliberately NOT read from app.xml. AIR's descriptor offers no extension
// point at all: <windows> is an xs:all of UseWebView2/maxD3D/localAppData/
// useDirectDrawFonts (Descriptor.51.4.xsd:435) and the schema has no xs:any
// anywhere, so `adt -package` refuses any extra element BY NAME — measured:
// `<windows><gpuBackend>gl</gpuBackend></windows>` yields
// `error 103: application.windows.gpuBackend is an unexpected element/attribute`,
// and a foreign-namespace element or attribute is refused the same way
// (temp/descext/, all four variants). `adl` stays silent, which is NOT schema
// acceptance but adl's own hand-rolled subset check: it also accepts
// `<maxD3D>abc</maxD3D>`, which adt rejects as error 105. Since one descriptor
// usually has to package for real AIR as well, the choice travels in the
// generated build manifest (`gpu-backend`) instead, which AIR never reads.
export const GPU_BACKENDS = ['auto', 'd3d12', 'gl'] as const;
export type GpuBackend = (typeof GPU_BACKENDS)[number];

// Accept only a name that is actually implemented. Not a silent fallback: a typo
// would otherwise build the DEFAULT backend while the user believes they asked
// for another one — the "compiles, but wrong" outcome §2.5 forbids.
export function parseGpuBackend(raw: string): GpuBackend {
  const v = raw.trim().toLowerCase();
  for (const b of GPU_BACKENDS) if (b === v) return b;
  throw new AirAppError(
    `unknown GPU backend '${raw}' (known: ${GPU_BACKENDS.join(', ')})\n` +
    `  auto  — the platform's own backend: D3D12 on Windows 10 1507+, Metal on macOS\n` +
    `  d3d12 — force Direct3D 12 (Windows only)\n` +
    `  gl    — force WGL/OpenGL (Windows only; the only GPU option on Windows 7/8.x)`
  );
}

// Build the manifest object (kebab-case fields, matching build.ts's Manifest).
// `vendorRel` is the path from the manifest's directory to as3compiler/vendor,
// so all Skia/SDL2 paths resolve correctly regardless of where the app.xml lives.
//
// `web` switches the manifest to the browser backend (--target wasm --package web):
// the same generated .c links against web_glue.cc (canvas + rAF frame driver) and
// the wasm build of Skia, with no SDL2/objc/Cocoa — those are native-only and wasm-ld
// cannot find them (`-lobjc`). The AIR <initialWindow> visible/resizable/highdpi
// flags still shape defines, but the window-backend specifics differ per target.
//
// `style` carries the remaining <initialWindow> frame members. They become defines for
// the same reason ASC_WINDOW_FIXED does: a define reaches BOTH the generated C (which
// mirrors the values for the NativeWindow getters) and window_glue.cc (which puts them
// on the real window), and both must agree. It defaults to AIR's own defaults, so a
// caller that has no descriptor in hand asks for nothing.
export function airManifest(vendorRel: string, visible: boolean, resizable: boolean, highDpi: boolean, web: boolean, renderMode: string, usesStage3D: boolean, depthAndStencil: boolean, fonts: EmbedFont[], preloadPaths: string[], preloadExcludes: string[], appFontUrls: string[], usesNetworking: boolean, usesAudio: boolean, architecture: string, features: string[] = [], style: InitialWindowStyle = { maximizable: true, minimizable: true, systemChrome: 'standard', transparent: false }, gpuBackend: GpuBackend = 'auto'): Record<string, unknown> {
  // A named backend must be one this build can actually compile in. Checked
  // BEFORE the web/native split, because a web build returns early and would
  // otherwise accept `--gpu-backend gl` and composite on WebGL2 anyway. Each
  // refusal says what to do instead: all four ways to get this wrong would
  // otherwise produce a build that succeeds and composites exactly like the
  // default (§2.5) — the flag would look honoured and change nothing.
  if (gpuBackend !== 'auto') {
    if (web) {
      throw new AirAppError(
        `--gpu-backend ${gpuBackend} selects a native window backend, but this is a web build:\n` +
        `  a browser page composites on WebGL2 (ASC_RENDER_GPU) and has no choice here\n` +
        `  drop --gpu-backend, or build for --target native`
      );
    }
    if (process.platform !== 'win32') {
      throw new AirAppError(
        `--gpu-backend ${gpuBackend} is Windows-only; this host is ${process.platform}:\n` +
        `  macOS composites on Metal through vendor/metal_glue.mm, which is the platform's\n` +
        `  only window GPU backend and has no WGL/D3D12 counterpart to switch to\n` +
        `  drop --gpu-backend to get the platform's own backend`
      );
    }
    if (!visible || (renderMode !== 'direct' && renderMode !== 'gpu')) {
      throw new AirAppError(
        `--gpu-backend ${gpuBackend} needs a GPU-composited window, but this descriptor does not ask for one:\n` +
        `  it requires <visible>true</visible> (the default) plus <renderMode>direct</renderMode>\n` +
        `  or <renderMode>gpu</renderMode> under <initialWindow>; this one says "${renderMode}"\n` +
        (visible ? '' : `  and <visible>false</visible>\n`) +
        `  which compiles NO window GPU backend at all — the backend name would be\n` +
        `  silently ignored (§2.5)`
      );
    }
  }
  // Browser backend: skia_glue.cc + web_glue.cc, the wasm Skia library set, no
  // SDL2/Cocoa/frameworks. Mirrors examples/web/hello-web.build.json. The wasm
  // Skia build omits the native-only animation/image codecs (skottie/svg/...), so
  // the library list is the wasm subset; zlib comes from Emscripten's USE_ZLIB.
  if (web) {
    const defines = ['ASC_USE_SKIA=1', 'ASC_USE_WINDOW=1'];
    // Network transport: the browser cannot open a socket, so a remote URL is
    // fetched by the page's own fetch() — the only HTTP client a browser sandbox
    // permits (src/runtime.ts ASC_HTTP_WEB). Opted in by define for the same
    // reason as curl on native: the generated C is identical either way, and
    // without the define every request reports the honest AS_JOB_ERR_UNSUPPORTED
    // (ioError on every load) instead of a silent wrong result.
    if (usesNetworking) defines.push('ASC_HAVE_FETCH=1');
    // ASC_DISPLAY_HIGH mirrors <requestedDisplayResolution>high: the offscreen
    // surface is sized in physical pixels (window.devicePixelRatio) and the canvas
    // CSS box stays at logical size, so a Retina display presents 1:1 instead of
    // the browser stretching a 1x bitmap into blur — the same flag as the native
    // backend, just resolved via window.devicePixelRatio instead of SDL's probe.
    if (visible && highDpi) defines.push('ASC_DISPLAY_HIGH=1');
    // <renderMode> maps to the Skia backend in skia_glue.cc / web_glue.cc.
    // Efficiency-first (not AIR's "direct = CPU compose + GPU blit" split):
    //   cpu/auto — pure software raster + putImageData (the default; no define).
    //   direct/gpu — full Ganesh GPU rasterization: Skia composes on the GPU
    //     (GrDirectContext + WebGL2) so the whole render loop is hardware
    //     accelerated, not just the final blit.
    if (renderMode === 'direct' || renderMode === 'gpu') defines.push('ASC_RENDER_GPU=1');
    // Stage3D (flash.display3D): link the WebGL2 triangle pipeline and stop the
    // as_s3d_* wrappers from being no-ops. Starling draws *everything* through
    // Context3D, so without this the page shows only the 2D display-list overlay
    // while the stage stays black. ASC_S3D_GLSL picks the AGAL translator's GLSL ES
    // output (stage3d_glue.mm/the Metal backend compiles MSL instead).
    const webSources = [`${vendorRel}/skia_glue.cc`, `${vendorRel}/web_glue.cc`];
    if (usesStage3D) {
      webSources.push(`${vendorRel}/stage3d_webgl.cc`);
      defines.push('ASC_RENDER_STAGE3D=1');
      defines.push('ASC_S3D_GLSL=1');
      // <depthAndStencil>true</depthAndStencil> allocates the depth/stencil
      // attachment (Starling's masking depends on the stencil buffer).
      if (depthAndStencil) defines.push('ASC_RENDER_DEPTH_STENCIL=1');
    }
    return {
      target: 'wasm',
      package: 'web',
      opt: '-O2',
      sources: webSources,
      'include-paths': [`${vendorRel}/skia`],
      'link-libs': [
        'skia', 'skparagraph', 'skshaper', 'skunicode', 'skcms', 'wuffs',
        'png', 'jpeg', 'webp', 'webp_sse41', 'freetype2', 'harfbuzz', 'icu',
        // E2 (--features lottie): Skottie + its scene-graph/resource modules. The
        // wasm archives were rebuilt with skia_enable_skottie=true in stage 475.
        // Gated on the feature, unlike the native arm where they sit in the list
        // unconditionally and dead-strip removes them: a wasm payload is downloaded
        // over the network, so "the linker will drop it" is not a good enough reason
        // to put three more archives in every default web build (§1.2d).
        ...(features.includes('lottie') ? ['skottie', 'sksg', 'skresources'] : []),
      ],
      'link-paths': [`${vendorRel}/skia/lib/wasm`],
      defines,
      // The browser has no system fonts; the page fetches these at runtime and
      // injects them into Skia's custom font manager (see html5-web.md §3). The
      // list comes from the descriptor's <embedFonts> <fontPath> entries (relative
      // to the app.xml dir), so swapping/adding fonts is a descriptor edit, not a
      // code edit. With no <embedFonts>, the app's own bundled TTFs are used (see
      // findAppFonts) — falling back to a font the app does not ship would leave
      // every requested family unresolved and render no glyphs at all.
      'font-urls': fonts.length > 0 ? fonts.map((f) => f.path) : appFontUrls,
      // Data roots packed into the FS image (see BuildConfig.preloadPaths). The
      // app root IS `File.applicationDirectory` for adl, so the browser build
      // mirrors it by packing the app root's entries that are neither sources nor
      // this compiler's own artifacts.
      'preload-paths': preloadPaths,
      // Holes punched in the preload set above (emcc `--exclude-file`). A font in
      // `font-urls` is fetched over HTTP by the page and injected into Skia's font
      // manager, so a copy inside the FS image is dead weight — it is downloaded
      // twice and, for a CJK face, that is the bulk of the payload. The FS copy is
      // never read (measured: a page whose `.data` omits the font renders text
      // normally), so `--air-app` excludes exactly the fonts it also lists as
      // `font-urls` and nothing else: bitmap fonts read as real data files
      // (`.fnt` + atlas, which the app opens through File/FileStream) are NOT in
      // font-urls and stay in the image. Entries are fnmatch patterns matched
      // against the host path (see BuildConfig.preloadExcludes), so the generator
      // escapes literals.
      'preload-excludes': preloadExcludes,
      // Carried through even when empty: for the web backend every feature is a
      // native-only channel, so this is [] today — but writing it keeps the
      // persisted choice visible in the generated file (see prepareAirApp).
      features,
      objects: [],
    };
  }

  const skiaSrc = `${vendorRel}/skia_glue.cc`;
  const winSrc = `${vendorRel}/window_glue.cc`;
  const mtlSrc = `${vendorRel}/metal_glue.mm`;
  const d3dSrc = `${vendorRel}/d3d_glue.cc`;
  // The WGL backend (gl_glue.cc) — the third native window-GPU backend, selected
  // by ASC_GPU_BACKEND=gl on Windows. It exists because D3D12 cannot run below
  // Windows 10 1507; see the header of vendor/gl_glue.cc.
  const glSrc = `${vendorRel}/gl_glue.cc`;
  const sources = visible ? [skiaSrc, winSrc] : [skiaSrc];
  // The menu-bar status item (阶段二百六十) is Cocoa-only AND opt-in: with
  // `--features tray` the generated C calls sk_tray_*, so the translation unit has
  // to be on the link line; without it, compiling ObjC-runtime code into every app
  // would be dead weight (and the feature is refused off-macOS anyway).
  if (visible && features.includes('tray')) sources.push(`${vendorRel}/statusitem_glue.cc`);

  // ---- Native platform profile -------------------------------------------------
  // The native app is built for the host OS: there is no cross-compilation, because
  // the vendor libraries themselves are host artifacts (vendor/provision/windows.ps1
  // writes windows-<arch> on Windows, build-static.sh writes macos-arm64 on macOS).
  // So the running compiler's platform IS the target's.
  //   * macOS   — platform key `macos-arm64`, Cocoa/Metal frameworks, libobjc;
  //   * Windows — platform key `windows-<arch>` (built by vendor/provision/windows.ps1,
  //     named after AIR's own wording), D3D12/Win32 system libraries, and NO
  //     `-framework` at all (that flag does not exist in lld-link).
  // Both platforms key off the SAME `libDir`, because every vendor package now uses one
  // layout: archives under `<pkg>/lib/<platform>/` and headers under `<pkg>/include/`
  // — shared when they are platform-independent, split into `<pkg>/include/<platform>/`
  // when they are not. SDL2 is the only package that needs the split: its SDL_config.h is
  // generated by the build (CMake on Windows, configure on macOS) and names the platform's
  // subsystems, while Skia's and curl's headers are byte-identical across platforms, where
  // a second copy could only drift. (Skia's `-I` is the package ROOT, not `include/`,
  // because the glue spells its headers `include/core/SkCanvas.h`.) Until this landed, SDL2
  // alone used `<pkg>/<platform>/{lib,include}` and macOS's key was the bare `arm64`,
  // with no OS prefix to tell it apart from a Windows ARM64 tree.
  // <architecture> chooses x64 vs x86 on Windows and is inert elsewhere.
  // What DOES need care: the `-l` stems. gn names an archive `<target>.lib` on
  // Windows but `lib<target>.a` on POSIX, while clang resolves `-l<stem>` to
  // `<stem>.lib` on the MSVC target and `lib<stem>.a` on macOS. So every target
  // whose NAME already starts with `lib` needs the prefix spelled out on Windows
  // only: target `libpng` is reached by `-lpng` on macOS but `-llibpng` on Windows
  // (its file is `libpng.lib`). Measured, not guessed: `gn gen` with
  // target_os="win" emits `build libpng: phony ./libpng.lib` and
  // `build skia: phony ./skia.lib`.
  const onWin = process.platform === 'win32';
  const winArch = architecture === '32' ? 'x86' : 'x64';
  // On Windows the key follows the descriptor's <architecture> (the archives must
  // match the target ABI). Off Windows it follows the HOST -- and until now that
  // was a bare `'macos-arm64'` literal, which pointed Linux and Intel Macs at an
  // ARM64 archive set plus Cocoa/Metal frameworks. It did not fail early and it
  // did not say why, so it was a silent wrong answer rather than a loud one
  // (AGENTS.md 1.5); the empty string now makes that host say so instead.
  const hostKey = onWin ? `windows-${winArch}` : nonWindowsVendorKey(process.platform, process.arch);
  if (hostKey === '') {
    throw new AirAppError(
      `no prebuilt dependency tree for this host (${process.platform}/${process.arch}): ` +
      `vendor/ carries macos-arm64, windows-x64, windows-x86 and wasm only.\n` +
      `  build the tree for this host, or run on a host that already has one ` +
      `(see vendor/provision/ and docs/zh-cn/compile.md)`
    );
  }
  const libDir = hostKey;
  const defines = visible ? ['ASC_USE_SKIA=1', 'ASC_USE_WINDOW=1'] : ['ASC_USE_SKIA=1'];
  // ASC_WINDOW_FIXED mirrors AIR's <resizable>false</resizable>: the window is
  // created without SDL_WINDOW_RESIZABLE, matching adl's fixed-size window.
  if (visible && !resizable) defines.push('ASC_WINDOW_FIXED=1');
  // The rest of the initial window's frame, each as its own define because each one is
  // observable independently: maximizable/minimizable are the win32
  // WS_MAXIMIZEBOX/WS_MINIMIZEBOX bits (measured with temp/nwwin/wstyle.exe — SDL does
  // NOT separate them, it ties both THICKFRAME and MAXIMIZEBOX to resizable and always
  // keeps MINIMIZEBOX), systemChrome=none drops the frame, and x/y/minSize/maxSize are
  // the initial placement and the window manager's limits. All of them describe the
  // FIRST window only (AIR's descriptor has no say over a window the program creates),
  // which is why the C side reads every one of them under its own `is_main`.
  if (visible && !style.maximizable) defines.push('ASC_WINDOW_NOT_MAXIMIZABLE=1');
  if (visible && !style.minimizable) defines.push('ASC_WINDOW_NOT_MINIMIZABLE=1');
  if (visible && style.systemChrome === 'none') defines.push('ASC_WINDOW_NOCHROME=1');
  // The descriptor's <width>/<height> is the initial window's OUTER frame (AIR), not
  // its client area: Stage_showWindow subtracts the chrome insets so the stage
  // (noScale), surface and SDL window all land on the client size. First window only.
  if (visible) defines.push('ASC_WINDOW_FRAME_SIZE=1');
  // A transparent initial window: the glue makes the NSWindow non-opaque (and the
  // generated compose step clears to alpha 0 instead of the stage colour), because
  // AIR does NOT fill the stage background in this mode.
  if (visible && style.transparent) defines.push('ASC_WINDOW_TRANSPARENT=1');
  if (visible && style.x !== undefined) defines.push(`ASC_WIN_X=${style.x}`);
  if (visible && style.y !== undefined) defines.push(`ASC_WIN_Y=${style.y}`);
  if (visible && style.minSize !== undefined) {
    defines.push(`ASC_WIN_MIN_W=${style.minSize.w}`, `ASC_WIN_MIN_H=${style.minSize.h}`);
  }
  if (visible && style.maxSize !== undefined) {
    defines.push(`ASC_WIN_MAX_W=${style.maxSize.w}`, `ASC_WIN_MAX_H=${style.maxSize.h}`);
  }
  // ASC_DISPLAY_HIGH mirrors <requestedDisplayResolution>high: the window asks SDL
  // for a native-resolution drawable and the offscreen surface is sized in physical
  // pixels, so text is not stretched by the compositor (the "blurry" symptom).
  if (visible && highDpi) defines.push('ASC_DISPLAY_HIGH=1');
  // `linkLibs` is declared here, before every `linkLibs.push` below: the <renderMode>
  // block a few lines down pushes the GPU backend's libraries, and a `const` in
  // the temporal dead zone would throw the moment that branch runs. The macOS
  // branch only pushes `defines`/`sources`, so this ordering trap is invisible on
  // macOS and only fires on Windows — it was caught by running the real pipeline
  // with process.platform faked to "win32".
  // `winLib` spells out the `lib` prefix for the third-party targets whose name
  // already carries it (png/jpeg/webp/webp_sse41 are literally named `lib*` in
  // Skia's BUILD.gn), because their Windows archive is `libpng.lib` etc.
  const winLib = (name: string): string => (onWin ? `lib${name}` : name);
  const linkLibs: string[] = [
    'skia', 'skparagraph', 'skshaper', 'skunicode', 'skottie', 'sksg', 'svg',
    'skresources', 'bentleyottmann', 'skcms', 'wuffs',
    winLib('png'), winLib('jpeg'), winLib('webp'), winLib('webp_sse41'),
    'dng_sdk', 'piex', 'expat', 'freetype2', 'harfbuzz', 'icu',
    'zlib',
  ];
  // skia.lib on Windows is built with skia_use_direct3d=true, so linking the archive
  // at ALL pulls in D3D-referencing members -- measured: a CPU-raster app (no
  // ASC_RENDER_WINGPU, no d3d_glue.cc, no gl_glue.cc) still fails to link with
  //   lld-link: undefined symbol: D3D12SerializeRootSignature  (skia.lib gpu.GrD3DRootSignature.obj)
  //   lld-link: undefined symbol: D3DCompile                   (skia.lib gpu.GrD3DPipelineStateBuilder.obj)
  // The two import libraries are the measured minimum and stay link-time-only: the
  // resulting import table carries neither d3d12.dll nor d3dcompiler_47.dll, which is
  // what keeps the win32 floor at Win7 for the CPU path (scripts/win7-imports.ts).
  // `dxgi` and `d3d12allocator` belong to the D3D12 backend proper and are added there.
  // Scope: a WINDOW build. A headless (visible=false) build is rasterized into a
  // surface with no swapchain and never loads the archive members that need these,
  // and test/unit/build.ts pins that the offscreen link set stays free of D3D
  // (a headless build that drags in D3D has linked a window it does not have).
  if (onWin && visible) linkLibs.push('d3d12', 'd3dcompiler');
  // <renderMode> direct/gpu maps to the native window-on-GPU backend. The switch
  // the *generated C* and window_glue.cc key off is ASC_RENDER_WINGPU, which is
  // backend-neutral ("this window's Skia composition runs on the GPU"); the
  // concrete backend is then named by ASC_RENDER_METAL (macOS, Objective-C++
  // metal_glue.mm + SDL_Metal_CreateView/CAMetalLayer) or ASC_RENDER_D3D (Windows,
  // C++ d3d_glue.cc + our own ID3D12 swapchain on the SDL window's HWND). Splitting
  // the two keeps the generated C and the window glue free of per-backend branches.
  // Whichever backend is picked replaces the CPU raster surface + SDL blit for the
  // window; offscreen PNG export and cacheAsBitmap stay CPU-raster regardless (GPU
  // window surfaces are frame-scoped and cannot back a persistent offscreen one).
  // Under <renderMode>auto the glue decides at runtime from what is actually linked
  // (see window_glue.cc): no ASC_RENDER_WINGPU means the GPU path is not compiled
  // in at all.
  const gpu = renderMode === 'direct' || renderMode === 'gpu';
  // Which Windows GPU backend this build links: the WGL one (vendor/gl_glue.cc)
  // or D3D12 (vendor/d3d_glue.cc). `auto` keeps D3D12, so a build that names no
  // backend is byte-for-byte what it was before the switch existed. The
  // platform/window refusals above already ruled out every other pairing.
  const glWindowBackend = gpuBackend === 'gl';
  if (visible && gpu) {
    defines.push('ASC_RENDER_WINGPU=1');
    if (onWin && glWindowBackend) {
      defines.push('ASC_RENDER_GL=1');
      sources.push(glSrc);
      // opengl32.dll ships with Windows (GL 1.1 + WGL 1.1) and its import
      // library comes with the SDK, so this adds no redistributable. Everything
      // newer than 1.1 (FBOs, shader objects, VAOs) reaches the driver through
      // wglGetProcAddress, which Skia's GrGLMakeNativeInterface resolves itself.
      linkLibs.push('opengl32');
      // The two D3D import libraries below are a LINK-TIME-ONLY requirement of
      // the vendored skia.lib, not a runtime dependency of this backend — and
      // they are the measured minimum, not a guess.
      //
      // Why any at all: windows-x64/skia.lib is built with skia_use_direct3d=true,
      // so `GrDirectContext::MakeDirect3D` is compiled into gpu.GrDirectContext.obj
      // — an object this backend loads anyway, because it also holds ordinary
      // GrDirectContext members the GL path calls. lld-link loads an archive member
      // for every undefined symbol of every object it has loaded, and only THEN
      // runs /OPT:REF, so MakeDirect3D's D3D references are resolved before the
      // now-dead section can be discarded. Measured, not inferred:
      //   * dropping the libs fails on exactly `D3DCompile` and
      //     `D3D12SerializeRootSignature`;
      //   * adding -Wl,/OPT:REF explicitly changes nothing;
      //   * `-Wl,/verbose` names the edge: "Loaded skia.lib(gpu.GrD3DGpu.obj) for
      //     public: ... GrD3DGpu::Make(...)", reached from gpu.GrDirectContext.obj.
      // `dxgi` and `d3d12allocator` are NOT needed: dropping either still links,
      // and the resulting binary is byte-identical to the four-library one
      // (11,126,272 B, same sha256) — they belong to the D3D12 backend proper.
      //
      // None of it reaches the product: the two- and four-library links are the
      // same bytes, and the import table carries opengl32 plus system DLLs only
      // (no d3d12.dll, dxgi.dll or d3dcompiler_47.dll). That absence is exactly
      // what makes this backend the answer below D3D12's Win10 floor — check it
      // with `node scripts/win7-imports.ts <exe>`, a PE import-directory reader
      // (a whole-file string scan is not evidence: the static archive still
      // contains D3D names as debug strings).
      //
      // The only way past the two remaining libs is a skia.lib built with
      // skia_use_direct3d=false, i.e. a second full Skia build per bit width
      // (~+36 MB each) for a build-machine-only benefit. Not worth it while the
      // runtime artifact is already provably clean; see docs/zh-cn/win32.md §6 (Win7).
      // (d3d12 + d3dcompiler are already on every Windows Skia link, above.)
    } else if (onWin) {
      defines.push('ASC_RENDER_D3D=1');
      sources.push(d3dSrc);
      // Skia's Ganesh D3D12 backend lists these three as its own link libraries
      // (Skia BUILD.gn, `if (skia_use_direct3d)`); an import-lib consumer of that
      // static archive must resolve them too.
      linkLibs.push('d3d12', 'dxgi', 'd3dcompiler');
      // The D3D backend's allocator lives in its own archive: Skia's
      // `deps += [ //third_party/d3d12allocator ]` builds a separate target, so
      // skia.lib carries undefined D3D12MemAlloc* symbols. On macOS the
      // equivalent Metal backend needs no extra archive, which is why this is
      // Windows-only. (Confirmed in the gn-generated Windows build.ninja:
      // `build d3d12allocator: phony ./d3d12allocator.lib`.)
      linkLibs.push('d3d12allocator');
    } else {
      defines.push('ASC_RENDER_METAL=1');
      sources.push(mtlSrc);
    }
  }
  const includePaths = [`${vendorRel}/skia`, `${vendorRel}/sdl2/include/${libDir}`];
  const linkPaths = [`${vendorRel}/skia/lib/${libDir}`, `${vendorRel}/sdl2/lib/${libDir}`];
  // Standard zlib: compress/uncompress/compressBound (what ByteArray.compress/
  // uncompress calls) plus the unprefixed deflate/inflate. macOS reaches it as
  // the system libz (`z`) and the system <zlib.h>. Windows has neither, and
  // Skia's own `zlib` target above is Chromium's *prefixed* fork
  // (`_Cr_z_compress` etc.) that libpng/libwebp consume but which does NOT
  // expose the unprefixed names our generated C calls. Windows' standard zlib --
  // library AND header -- is the one curl's dependency stack builds (`z.lib` and
  // `zlib.h` in curl/lib/<arch> + curl/include; see vendor/provision/windows.ps1).
  //
  // Both halves are pushed together, and on Windows UNCONDITIONALLY: the
  // generated C includes <zlib.h> in every native build (src/runtime.ts), so a
  // Windows app that never makes a request needs the header just as much as one
  // that does. `-L` alone (what this did until 阶段一百八十四) is therefore a
  // half-link that fails at `#include <zlib.h>` for every non-networking Windows
  // app -- invisible on macOS, where the system header serves it and the arm64
  // CI runner lives.
  linkLibs.push('z');
  const needsCurlTree = onWin || usesNetworking;
  if (needsCurlTree) {
    includePaths.push(`${vendorRel}/curl/include`);
    linkPaths.push(`${vendorRel}/curl/lib/${libDir}`);
  }
  if (onWin) {
    // skia_glue.cc's SkFontMgr_New_GDI backend shapes text with Uniscribe
    // (ScriptItemize/ScriptShape/ScriptFreeCache), all in the system usp10.lib.
    linkLibs.push('usp10');
    // The GDI font manager lives in skia_glue.cc, which is compiled into EVERY
    // native app -- so gdi32 (the whole CreateCompatibleDC / ExtTextOutW /
    // GetGlyphOutlineW family, measured as 18 unresolved symbols) and user32
    // (SystemParametersInfoA) are needed even when <visible>false</visible> has
    // taken SDL2 and the window out of the build. They used to sit in the
    // `visible` branch below, which made a Windows offscreen/headless app fail to
    // LINK -- while the same manifest's macOS twin (which reaches GDI nowhere)
    // linked fine, so no macOS CI run could see it.
    linkLibs.push('user32', 'gdi32', 'ole32', 'advapi32');
  }
  const frameworks = onWin ? [] : [
    'CoreFoundation', 'CoreGraphics', 'CoreText', 'CoreServices',
    'ApplicationServices', 'ImageIO', 'Accelerate',
  ];
  if (visible) {
    linkLibs.push('SDL2');
    if (onWin) {
      // SDL2 is linked statically, so every Win32/COM import lib its backends
      // reference is ours to supply (SDL2's own CMakeLists puts these in
      // INTERFACE_LINK_LIBRARIES for the static build; with a bare archive we
      // restate them). Direct3D/DXGI come from the <renderMode> branch above.
      // user32/gdi32 are NOT here: skia_glue.cc needs both whether or not the
      // window exists, so they are pushed with usp10 above.
      linkLibs.push('winmm', 'imm32', 'oleaut32',
                    'version', 'uuid', 'setupapi', 'shell32', 'dinput8');
    } else {
      // libobjc is the NSWindow border shim in window_glue.cc (SDL_GetWindowBordersSize
      // is unimplemented by the Cocoa driver); there is no libobjc on Windows.
      linkLibs.push('objc');
      frameworks.push('CoreVideo', 'Cocoa', 'Carbon', 'IOKit', 'Metal', 'QuartzCore');
    }
  }
  // Network transport (flash.net / a remote Loader.load): link the static curl
  // built into vendor/curl by build-tools/curl-src/build-static.sh and define
  // ASC_HAVE_CURL, which is what turns as_http_perform from an honest
  // AS_JOB_ERR_UNSUPPORTED into a real transfer (src/runtime.ts). The static
  // archive keeps the default build self-contained, which is the project's shape:
  // linking the system libcurl would make the executable depend on
  // libcurl.4.dylib at runtime. Security + SystemConfiguration are curl's macOS
  // TLS (Secure Transport) and system-proxy dependencies; nghttp2 is its HTTP/2
  // framing library (only exercised when ASC_HTTP2 is also defined).
  if (usesNetworking) {
    // The curl include/lib dirs are already pushed above (needsCurlTree); what is
    // networking-specific is the transport itself.
    linkLibs.push('curl', 'nghttp2');
    defines.push('ASC_HAVE_CURL=1');
    if (onWin) {
      // curl was built with CURL_USE_SCHANNEL (Windows TLS, the counterpart of
      // macOS SecureTransport): Schannel itself, the Winsock stack its threaded
      // resolver uses, and the CNG/CryptoAPI entry points it calls. nghttp2 is
      // linked above like on macOS. CURL_STATICLIB is the consumer-side twin of
      // the `-DNGHTTP2_STATICLIB` the curl *build* uses: without it curl/curl.h
      // declares every API __declspec(dllimport), and the static curl.lib cannot
      // satisfy those __imp_ references.
      defines.push('CURL_STATICLIB=1');
      linkLibs.push('crypt32', 'ws2_32', 'secur32', 'bcrypt', 'iphlpapi');
    } else {
      frameworks.push('Security', 'SystemConfiguration');
    }
  }
  // Stage3D (flash.display3D): link the offscreen triangle pipeline and define
  // ASC_RENDER_STAGE3D so the as_s3d_* wrappers stop being no-ops. Without this the
  // demo runs Context3D as a software state machine and never produces GPU pixels
  // (the "white screen" symptom). The backend is per-OS *and* per-API: Metal through
  // stage3d_glue.mm on macOS, Direct3D 12 through stage3d_d3d.cc on Windows, and
  // WebGL2 through stage3d_webgl.cc on the web target (wired in the `web` branch
  // above).
  if (usesStage3D) {
    // A WGL window cannot be paired with Stage3D: stage3d_d3d.cc speaks D3D12
    // (HLSL through D3DCompile) and stage3d_webgl.cc is Emscripten-only, so there
    // is no GL backend to link. Linking one anyway would leave Context3D a
    // software no-op state machine — a black stage with no diagnostic, the silent
    // wrong result AGENTS.md §1.5 forbids. So the combination is refused by name,
    // at build time, and the message says what to do instead.
    if (onWin && glWindowBackend) {
      throw new AirAppError(
        '--gpu-backend gl has no Stage3D backend on Windows: stage3d_d3d.cc targets ' +
        'D3D12 and stage3d_webgl.cc is wasm-only. Drop --gpu-backend to build the ' +
        'D3D12 backend, or drop flash.display3D usage from this app.',
      );
    }
    // Each backend consumes the AGAL translator's own dialect: MSL for Metal (the
    // default target 0), GLSL ES for WebGL2 (ASC_S3D_GLSL -> 1) and HLSL for D3D12
    // (ASC_S3D_HLSL -> 2). Defining the dialect is what keeps stage3d_d3d.cc from
    // being handed MSL it cannot compile.
    if (onWin) {
      sources.push(`${vendorRel}/stage3d_d3d.cc`);
      defines.push('ASC_S3D_HLSL=1');
      // d3d12/dxgi are the device and swapchain APIs, d3dcompiler the fxc entry
      // point (D3DCompile) that turns the translated HLSL into vs_5_1/ps_5_1
      // bytecode. The window GPU branch above links the same three, so in
      // <renderMode>direct</renderMode> this only guards the CPU-render-mode build
      // (where Stage3D still needs a device of its own).
      for (const lib of ['d3d12', 'dxgi', 'd3dcompiler']) if (!linkLibs.includes(lib)) linkLibs.push(lib);
    } else {
      sources.push(`${vendorRel}/stage3d_glue.mm`);
      if (!frameworks.includes('Metal')) frameworks.push('Metal');
      if (!frameworks.includes('Foundation')) frameworks.push('Foundation');
    }
    defines.push('ASC_RENDER_STAGE3D=1');
    // <depthAndStencil>true</depthAndStencil> allocates the depth/stencil buffer at
    // startup (AIR requires it before any content loads; it must match the
    // enableDepthAndStencil argument to Context3D.configureBackBuffer). Mirror it
    // as ASC_RENDER_DEPTH_STENCIL so the backend attaches a depth+stencil render
    // target, which the CPU-side setDepthTest/setStencilActions state machine
    // (stage 87) defers to.
    if (depthAndStencil) defines.push('ASC_RENDER_DEPTH_STENCIL=1');
  }
  // Audio (flash.media, see detectAudio): compile vendor/audio_glue.c into the app
  // and define ASC_HAVE_AUDIO, which is what turns the as_audio_* seam from "no
  // backend" into a real device -- CoreAudio on macOS, WASAPI on Windows
  // (src/runtime.ts). The glue carries the 4 MB MINIAUDIO_IMPLEMENTATION in its own
  // translation unit, so the generated C stays a single readable file.
  if (usesAudio) {
    sources.push(`${vendorRel}/audio_glue.c`);
    defines.push('ASC_HAVE_AUDIO=1');
    // The backend's SYSTEM dependencies are the one thing that cannot be shared.
    // On macOS miniaudio's CoreAudio implementation is resolved through the two
    // Apple frameworks (CoreFoundation is already in the list above); on Windows
    // all three backends are reached via LoadLibrary/GetProcAddress (ole32.dll,
    // dsound.dll, winmm.dll, avrt.dll) and so add nothing to the link line -- and
    // `-framework` is not even a Windows flag (lld-link: "ignoring unknown
    // argument '-framework'" followed by "could not open 'CoreAudio'").
    if (process.platform === 'darwin') {
      for (const fw of ['CoreAudio', 'AudioToolbox']) {
        if (!frameworks.includes(fw)) frameworks.push(fw);
      }
    }
  }
  // Two *independent* reasons can want the same directory: curl's lib dir is pushed
  // once on Windows for the zlib our own generated C links against (`z.lib` —
  // compress/uncompress) and again for the network transport, so a networked Windows
  // app used to emit the identical `-L` twice. `-I`/`-L` are sets (order and
  // repetition are inert), so they are emitted as one — first occurrence wins, which
  // keeps the list stable. `link-libs` is deliberately NOT deduplicated: `-l` order
  // is significant to the linker.
  const unique = (paths: string[]): string[] => [...new Set(paths)];
  return {
    target: 'native',
    'c-compiler': 'clang',
    opt: '-O2',
    architecture,
    sources,
    'include-paths': unique(includePaths),
    'link-libs': linkLibs,
    'link-paths': unique(linkPaths),
    frameworks,
    defines,
    features,
    // Recorded, not acted on: `defines`/`sources`/`link-libs` above are what the
    // compiler reads, and this field is how the choice survives the next
    // `--air-app` run (the manifest is regenerated in full every time) and stays
    // visible in the file instead of being implied by two macros. Omitted for
    // `auto` — an absent field is the default and cannot go stale.
    ...(gpuBackend === 'auto' ? {} : { 'gpu-backend': gpuBackend }),
    objects: [],
  };
}

// Font byte-stream URLs for a web build of an app whose descriptor has no
// <embedFonts> (the Starling demo ships its TrueType font as a plain data file
// under assets/fonts/ and references it by family name at runtime). Without a
// font the wasm sandbox has nothing to shape with: every requested family stays
// unresolved and all text draws as nothing. Roots are app-dir-relative paths;
// each is scanned for font files (sorted, so the manifest is deterministic).
// Family names are read by Skia from the font data itself, so a shipped
// Ubuntu-R.ttf satisfies `format.font = "Ubuntu"` with no extra mapping.
function findAppFonts(appDir: string, roots: string[]): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string): void => {
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return; // a single preloaded file, or unreadable
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(resolve(abs, e.name), childRel);
      else if (/\.(ttf|otf|ttc)$/i.test(e.name)) out.push(childRel);
    }
  };
  for (const r of roots) {
    if (/\.(ttf|otf|ttc)$/i.test(r)) out.push(r);
    else walk(resolve(appDir, r), r);
  }
  return out;
}

// Escape a literal host path so emcc's `--exclude-file` matches that exact path
// and nothing else. The pattern language is fnmatch (file_packager's
// should_ignore), where `*?[` are metacharacters: passing a path through verbatim
// would make `weird[1].png` a character class that excludes the unrelated
// `weird1.png` while sparing the file it names (measured), and a font named e.g.
// `MyFont[bold].ttf` would silently delete a neighbour from the FS image. Each
// metacharacter is wrapped in a one-character class, which is how fnmatch spells
// a literal; a single pass (rather than four `replace` calls) keeps the brackets
// this introduces from being escaped again.
function escapeFnmatch(p: string): string {
  return p.replace(/[\[\]*?]/g, (c) => (c === ']' ? '[]]' : `[${c}]`));
}

// Data roots for a web build. adl resolves `File.applicationDirectory` to the
// app's install directory (the directory holding app.xml), and the native AOT
// build mirrors that by running with its CWD set there — so a program reading
// `assets/...` finds its files. The browser sandbox instead starts with an empty
// in-memory FS, so the same tree must be packed into it explicitly. This walks
// the app directory and returns every entry that is program data, i.e. everything
// EXCEPT:
//   - `src/`            the ActionScript sources this compiler translated,
//   - dotfiles          (.DS_Store and friends — never program data),
//   - `<filename>*`     this compiler's own artifacts (the generated .c, the .o,
//                       the .js/.wasm/.html sidecars, the native executable, the
//                       xcode project). AIR app descriptors name every artifact
//                       with the <filename> base, so one prefix test covers them.
// The `<content>` SWF and the descriptor itself stay in (they are part of the
// app's install directory for adl too, and tiny next to the asset tree).
//
// `outputDir` is the directory the current build writes into (-o). The
// `<filename>` prefix test above only catches artifacts named after the
// descriptor, so a build rooted anywhere else inside the app dir (the common
// `-o temp/<x>` / `-o build/<x>` shapes) would be swept in whole - packing the
// executable this very build is producing into the page's FS image (measured:
// a 24 MB native binary plus the generated .c took the root entry from 1.9 MB
// of assets to 36 MB). That is the same "this compiler's own artifacts" rule as
// the prefix test, one directory level deeper than the prefix can reach. The
// exclusion is therefore as coarse as the prefix test is: the top-level entry
// containing the output is dropped, not just the output subtree.
function findPreloadPaths(dir: string, filename: string, outputDir: string | null = null): string[] {
  // Top-level app-dir entry that contains the output, e.g. `/app/temp/web/x`
  // under `/app` -> `temp`. Null when the output is outside the app dir (then
  // there is nothing of ours to exclude) or sits directly in it (the
  // `<filename>` prefix test already covers it).
  let buildRoot: string | null = null;
  if (outputDir !== null) {
    const rel = relative(dir, outputDir);
    const first = rel.split(sep)[0];
    if (first !== '' && first !== '..' && !isAbsolute(rel)) buildRoot = first;
  }
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.')) continue;
    if (e.name === 'src') continue;
    if (e.name === buildRoot) continue;
    if (filename !== '' && e.name.startsWith(filename)) continue;
    out.push(e.name);
  }
  return out;
}

// The `<content>` SWF and the descriptor itself stay in (they are part of the
// app's install directory for adl too, and tiny next to the asset tree).

// Where an AIR project keeps its native extension packages, relative to the app
// directory. AIR has no descriptor element for this location — both tools that
// consume extensions take it as a command-line argument (`-extdir`) — so these are
// the two directories the SDK's own project template establishes: `lib` holds the
// packed `.ane` files (`adt -package … -extdir lib`), and `ext-folder` holds the
// unpacked trees `adl -extdir ext-folder` reads (the template's `unzipane.bat`
// builds it from `lib`). Both are searched, `lib` first, and `--extdir <dir>`
// replaces the pair outright — a project that keeps its packages elsewhere says so
// once instead of relying on a guess.
//
// `ext-aot` is this build's own third convention, and it is searched FIRST. It holds
// the recompiled-for-AOT copy of an extension whose AIR original also lives in `lib`
// — the two declare the SAME <extensionID>, because an app must not need a source
// change to switch which one it is built against. Order is the entire mechanism, so
// the choice has to be a named directory rather than a name-sort accident, and the
// originals stay untouched where `adl` and `adt` look for them. Getting this wrong
// is silent at build time and fatal at run time, measured: with the AIR package
// resolved instead, the program stages it, loads it, and dies on
// `Win32 error 126 … an ANE that still imports Adobe AIR.dll must be recompiled`.
const DEFAULT_EXT_DIRS = ['ext-aot', 'lib', 'ext-folder'];

export interface PreparedAirApp {
  info: AirAppInfo;
  mainClass: string;
  asFiles: string[];
  // Every root those files were swept from, absolute, `src/` first: what
  // `prepareReachFiles` needs to give each file a stable identity (a class's
  // anonymous-namespace key is its path relative to ITS OWN root — see reach.ts).
  sourceRoots: string[];
  manifestPath: string;
  // Non-fatal problems the adapter can see but not fix (it must not silently
  // produce a build that looks fine and renders wrong). Printed by the caller.
  warnings: string[];
}

// Orchestrate the `--air-app` migration: parse the descriptor, collect every
// .as under <app.xml dir>/src, resolve the main class, and write the generated
// build manifest next to the descriptor. `web` selects the browser backend
// (--target wasm --package web) so the manifest links the right glue + libraries.
// `features` is the resolved --features set for this invocation: `null` means the
// flag was absent, so whatever the existing manifest already pins is kept (this is
// what makes a chosen enhancement survive regeneration); an array (possibly empty,
// from `--features none`) means the user has just decided, so it replaces it.
// `includeThirdParty` walks the reverse-DNS dirs the demo-oriented default skips
// (com/org/net) — required by a real AIR app whose OWN framework layer lives under
// `com/` (the TalkMED meeting app's com.vsdevelop.*, com.greensock, com.hurlant…),
// which is otherwise invisible to the reachability closure.
// `extDirOpts` is `--extdir <dir>`, repeated: the directories to locate the
// descriptor's `<extensions>` packages in, overriding DEFAULT_EXT_DIRS.
// `gpuBackend` is `--gpu-backend <auto|d3d12|gl>`: `null` means the flag was
// absent, so the value the previous manifest recorded is kept (this is what makes
// one `--gpu-backend gl` stick across regenerations); `--gpu-backend auto`
// explicitly clears it. The environment alias ASC_GPU_BACKEND applies only when
// neither said anything, and is reported when it loses — see below.
export function prepareAirApp(appXmlPath: string, mainClassOpt: string | null, vendorAbs: string, web: boolean, features: string[] | null = null, outputPath: string | null = null, includeThirdParty = false, extDirOpts: readonly string[] = [], asClassPaths: readonly string[] = [], gpuBackend: GpuBackend | null = null): PreparedAirApp {
  const xml = readFileSync(appXmlPath, 'utf8');
  const info = parseAirApp(xml);
  const dir = dirname(resolve(appXmlPath));
  const srcDir = resolve(dir, 'src');
  if (!existsSync(srcDir)) {
    throw new AirAppError(`air-app src directory not found: ${srcDir}`);
  }

  // Extra source roots (`--as-class-path`, 阶段二百五十): a library shared by several
  // apps lives outside each of them, instead of as a byte-identical copy under every
  // app's src/. CLI paths are resolved against the working directory — the same rule
  // `--extdir` follows — and a root that is not a directory is refused by name,
  // because "the flag was accepted and contributed nothing" is the shape of a
  // silent wrong build (§2.5).
  const classPaths = asClassPaths.map((p) => resolve(p));
  for (let ci = 0; ci < classPaths.length; ci++) {
    const r = classPaths[ci];
    let isDir = false;
    try { isDir = statSync(r).isDirectory(); } catch { isDir = false; }
    if (!isDir) {
      // A bare Windows path typed into bash/MSYS loses its backslashes before we ever
      // see it: `E:\Works\eDoctor\Lib` arrives as `E:WorkseDoctorLib`. The refusal
      // therefore names the path as RECEIVED and says how to quote it -- otherwise the
      // user compares a flag that looks right on their own command line with a path we
      // claim does not exist. Only a mangled drive prefix (`E:` not followed by a
      // separator) can mean this; a real `E:\...` or `E:/...` never matches.
      // Test the value the shell actually handed over, not the resolved form: `resolve`
      // turns the mangled `E:WorkseDoctor` back into `E:\WorkseDoctor`, which looks
      // like a path the user did write.
      const mangled = /^[A-Za-z]:(?![\\/])/.test(asClassPaths[ci])
        ? `\n  (the path arrived mangled -- an unquoted backslash is eaten by the shell:\n` +
          `   quote it, --as-class-path "E:\\path\\to\\root", or use forward slashes)`
        : '';
      throw new AirAppError(
        `--as-class-path is not a directory: ${r}\n` +
          `  the flag names a source ROOT (the directory holding the package tree),\n` +
          `  not an individual .as file` +
          mangled
      );
    }
    if (r === resolve(srcDir)) {
      throw new AirAppError(`--as-class-path names the app's own src/ (${srcDir}); it is already the first source root`);
    }
  }
  const sourceRoots = [srcDir, ...classPaths];
  const asFiles: string[] = [];
  const seen = new Set<string>();
  // `src/` keeps the demo-oriented skip rules (a vendored reverse-DNS tree stays
  // invisible unless --include-third-party asks for it, and SKIP_FILES drops the one
  // dead starling file). An explicitly named root is swept WHOLE: naming it is the
  // user's decision, and a root that quietly dropped a package would fail far from
  // the cause.
  const walk = (d: string, skipThirdParty: boolean, skipListed: boolean): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = resolve(d, e.name);
      if (e.isDirectory()) {
        if (skipThirdParty && THIRD_PARTY_DIRS.has(e.name)) continue;
        walk(p, skipThirdParty, skipListed);
      } else if (e.name.endsWith('.as')) {
        if (skipListed && SKIP_FILES.has(relative(srcDir, p).replace(/\\/g, '/'))) continue;
        if (seen.has(p)) continue;
        seen.add(p);
        asFiles.push(p);
      }
    }
  };
  walk(srcDir, !includeThirdParty, true);
  for (const r of classPaths) walk(r, false, false);
  // Re-add the GreenSock core the demo reaches (present only in this example; a
  // different project without these vendored files simply gets nothing added).
  // Skipped when the walk already swept them (--include-third-party): a duplicate
  // declaration would be a hard symbol clash.
  for (const rel of GREEN_SOCK_CORE) {
    const p = resolve(srcDir, rel);
    if (existsSync(p) && !seen.has(p)) { seen.add(p); asFiles.push(p); }
  }
  for (const rel of ADOBE_UTILS_CORE) {
    const p = resolve(srcDir, rel);
    if (existsSync(p) && !seen.has(p)) { seen.add(p); asFiles.push(p); }
  }
  if (asFiles.length === 0) {
    throw new AirAppError(`no .as sources found under ${srcDir}`);
  }

  let mainClass = mainClassOpt;
  if (!mainClass) {
    // `basename`, NOT a suffix test (阶段二百五十一): a shared root full of unrelated
    // libraries carries `Chart3DMain.as`, which `endsWith('Main.as')` counted as a
    // second document class -- so adding one `--as-class-path` broke the unique-Main
    // convention for an app whose own `src/` holds exactly one Main.as. The candidates
    // are listed because "found 2" without names leaves the user hunting a file we
    // already know (§2.5: a diagnostic must locate, not merely refuse).
    const mains = asFiles.filter((f) => basename(f) === 'Main.as');
    if (mains.length !== 1) {
      throw new AirAppError(
        `cannot infer the main class: found ${mains.length} Main.as in the source roots` +
          (mains.length === 0 ? '' : `\n${mains.map((f) => `  - ${f}`).join('\n')}`) +
          `\n  pass --main-class <pkg.Main>`
      );
    }
    const src = readFileSync(mains[0], 'utf8');
    const pkg = src.match(/package\s+([\w.]+)/);
    mainClass = pkg ? `${pkg[1]}.Main` : 'Main';
  }

  const vendorRel = relative(dir, vendorAbs).replace(/\\/g, '/');
  const manifestPath = resolve(dir, `${info.filename}.build.json`);
  // Stage3D detection runs for both targets: native links stage3d_glue.mm (Metal),
  // web links stage3d_webgl.cc (WebGL2). The descriptor's <depthAndStencil> feeds
  // ASC_RENDER_DEPTH_STENCIL on both.
  const usesStage3D = detectStage3D(asFiles);
  // Browser builds get the app's data tree packed into the wasm FS (see
  // findPreloadPaths) and, when the descriptor has no <embedFonts>, a font list
  // derived from the TTFs the app itself ships. Native builds read the real
  // directory and need only the descriptor's font list.
  const preloadPaths = web ? findPreloadPaths(dir, info.filename, outputPath === null ? null : dirname(resolve(outputPath))) : [];
  const appFontUrls = web ? findAppFonts(dir, preloadPaths) : [];
  // The list airManifest actually writes: the descriptor's <embedFonts> wins, else
  // the TTFs the app itself ships. Needed here as well because the empty case is
  // exactly the silent-blank-text trap checked just below.
  const fontUrls = info.fonts.length > 0 ? info.fonts.map((f) => f.path) : appFontUrls;
  // Keep those same fonts out of the FS image: the page fetches them itself, so
  // the copy a preload root sweeps in is never read (see BuildConfig.preloadExcludes).
  const preloadExcludes = web ? fontUrls.map(escapeFnmatch) : [];
  // App-local extra preload opt-outs (one relative path or glob per line, '#'
  // comments allowed). Both the host path (emcc file_packager matches host
  // source paths) and the staged virtual path are listed, so a directory entry
  // excludes its whole subtree without relying on preload-root layout.
  const preloadListPath = resolve(dir, 'preload-excludes.txt');
  if (web && existsSync(preloadListPath)) {
    for (const rawLine of readFileSync(preloadListPath, 'utf8').split(/\r?\n/)) {
      const item = rawLine.trim();
      if (item === '' || item.startsWith('#')) continue;
      const hostPat = resolve(dir, item).replace(/\\/g, '/');
      preloadExcludes.push(hostPat, hostPat + '/**');
      if (!item.includes('*')) preloadExcludes.push(item, item + '/**');
    }
  }
  // Networking is detected from the app's own sources (see detectNetworking).
  // Native needs the vendored static curl on disk; saying so here beats letting
  // clang report a bare "'curl/curl.h' file not found" against a path the user
  // never wrote. The failure is explicit and one command away from fixed, which
  // is the §2.5 rule applied to the build layer rather than the frontend.
  const usesNetworking = detectNetworking(asFiles);
  const usesAudio = detectAudio(asFiles);
  // A native audio build links the miniaudio glue translation unit. The glue is
  // ONE file for every desktop OS: miniaudio picks its backend from the target
  // (`MA_HAS_WASAPI` / `MA_SUPPORT_*`), and vendor/audio_glue.c's own
  // as_audio_pick_backends() names CoreAudio on Apple and WASAPI/DirectSound/WinMM
  // on Windows. Windows is not a special case for the LINKER either: miniaudio
  // reaches all three of its Windows backends through LoadLibrary/GetProcAddress
  // (measured: the compiled Windows object's only undefined imports are kernel32
  // and the CRT), so that link line needs no `-l` at all -- while macOS needs its
  // two Apple frameworks named (see airManifest's audio block). WHICH hosts have a
  // backend is stated once, in checks.ts (AUDIO_GLUE_HOSTS), because two callers
  // need the same answer for different reasons: this one decides whether the glue
  // goes on the link line, and the `doctor` report decides how to explain the gap
  // when it does not. Every other host keeps the honest no-backend answer (play()
  // returns null, which is AIR's own no-sound-card result) rather than --
  // `-framework CoreAudio` is not a clang argument on Windows -- a build failure
  // with no hint of the real cause. Without the define the seam answers honestly,
  // so this is a missing capability to name, not a wrong result to hide (§1.5).
  const audioGluePath = resolve(vendorAbs, 'audio_glue.c');
  const audioLinked = usesAudio && existsSync(audioGluePath) && AUDIO_GLUE_HOSTS.includes(process.platform);
  // The curl tree and the audio backend used to be diagnosed right here, with
  // messages written by hand. They now come from checks.ts -- the same table
  // `as-aot doctor` renders -- and are read further down, from the manifest this
  // function is about to generate. See the block after writeFileSync.
  //
  // The reason the curl tree is needed at all (still worth stating once, because
  // it is not obvious): it is needed by EVERY Windows native build, not only a
  // networking one. Windows has no system zlib, so both halves of the generated
  // C's zlib use -- the unconditional `#include <zlib.h>` and `-l z` -- resolve
  // inside that tree (see airManifest's zlib block). Checking only for networking
  // is how a pure offscreen app ended up failing at the header with no mention of
  // curl.
  // A web build that draws text but resolves no font renders blank (see
  // detectText): the generated page gets `FONT_URLS = []`, so the wasm side stays
  // on the empty font manager and every glyph disappears. That is a silent wrong
  // output, not a missing feature — §2.5 forbids shipping it quietly, so say what
  // is wrong and name the two ways to fix it. Not a hard error: the app still
  // previews correctly in every other respect (layout, bitmaps), and failing the
  // build would not make the font appear.
  const warnings: string[] = [];
  // A web build has no audio backend yet (the glue's miniaudio build is
  // CoreAudio/AudioToolbox, native-only). The wasm side keeps answering honestly
  // — play() null, areSoundsInaccessible() true — so this is a missing capability,
  // not a wrong result; §1.5 says name it rather than let it be discovered at
  // runtime. Not a hard error: the app is complete in every other respect.
  if (web && usesAudio) {
    warnings.push(
      `this app uses flash.media, but the web build has no audio backend yet, so nothing will play:\n` +
      `  play() returns null and SoundMixer.areSoundsInaccessible() is true (the app can branch on it)\n` +
      `  native builds link the CoreAudio backend automatically; see docs/zh-cn/audio.md`
    );
  }
  if (web && fontUrls.length === 0 && detectText(asFiles)) {
    warnings.push(
      `this app draws text (flash.text) but its web build resolves no font, so every TextField will render blank:\n` +
      `  the browser sandbox has no system fonts — a page can only use what it injects\n` +
      `  fix: drop a .ttf/.otf/.ttc under the app dir (picked up automatically), or\n` +
      `       list one under <embedFonts> in ${basename(appXmlPath)}`
    );
  }
  // Persist the enhancement choice. The manifest is regenerated in full on every
  // run (it is a build artifact derived from app.xml + the src scan), so a
  // hand-edited `features` would otherwise be wiped by the next build - which made
  // "turn SVG on" impossible to express except on the command line every time.
  // Read the previous file back and carry its set forward unless this invocation
  // said otherwise. Only `features` and `gpu-backend` are carried: every other field
  // is a function of the descriptor and sources, and resurrecting a stale generated
  // value (a dropped define, an old link lib) would be a silent wrong build.
  // (`extra-roots` is NOT carried -- it has a `--extra-roots` flag of its own; pass
  // it every run, which is what apps/shader-m30/build.sh does.)
  let persistedFeatures: string[] = [];
  // `gpu-backend` is the second carried field, and for the same reason: the
  // manifest is regenerated in full every run, so the only memory of a
  // `--gpu-backend` choice is the file it was written to. It cannot be derived
  // from the descriptor the way the OTHER fields are, because AIR's descriptor
  // has no extension point (see the GPU_BACKENDS block above).
  let persistedGpuBackend: GpuBackend = 'auto';
  let prevManifest: unknown = null;
  try {
    prevManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    // No readable previous manifest (first run, or it was deleted): nothing to keep.
  }
  if (prevManifest !== null && typeof prevManifest === 'object') {
    const prev = prevManifest as { features?: unknown; 'gpu-backend'?: unknown };
    if (Array.isArray(prev.features)) persistedFeatures = prev.features.filter((f): f is string => typeof f === 'string');
    // Parsed strictly rather than trusted-then-coerced: a value this file wrote
    // itself should never be invalid, and quietly reverting to `auto` would build
    // a different backend than the manifest on disk claims (§2.5).
    if (typeof prev['gpu-backend'] === 'string') persistedGpuBackend = parseGpuBackend(prev['gpu-backend']);
  }
  const effectiveFeatures = features ?? persistedFeatures;
  const keptFromManifest = features === null && persistedFeatures.length > 0;

  // Backend precedence: --gpu-backend (this invocation) > what the previous
  // manifest pinned > ASC_GPU_BACKEND > auto. The environment variable is the
  // prototype-era switch, kept only as a lowest-precedence alias so an A/B run
  // needs no manifest edit; when it loses, say so — a switch that the user just
  // set and that is not in effect is exactly the silent kind of wrong (§2.5).
  const envRaw = process.env.ASC_GPU_BACKEND;
  const envGpuBackend = envRaw === undefined || envRaw.trim() === '' ? null : parseGpuBackend(envRaw);
  const effectiveGpuBackend: GpuBackend = gpuBackend
    ?? (persistedGpuBackend !== 'auto' ? persistedGpuBackend : (envGpuBackend ?? 'auto'));
  if (envGpuBackend !== null && effectiveGpuBackend !== envGpuBackend) {
    const loser = gpuBackend !== null
      ? '--gpu-backend was given on the command line'
      : `${basename(manifestPath)} pins gpu-backend ${persistedGpuBackend}`;
    warnings.push(
      `ASC_GPU_BACKEND=${envGpuBackend} is ignored: ${loser}\n` +
      `  remove that to let the environment switch decide (the flag is the supported way)`
    );
  }

  const generated = airManifest(vendorRel, info.visible, info.resizable, info.displayResolution === 'high', web, info.renderMode, usesStage3D, info.depthAndStencil, info.fonts, preloadPaths, preloadExcludes, appFontUrls, usesNetworking, audioLinked, info.architecture, effectiveFeatures, info.style, effectiveGpuBackend);
  // Packaging identity is derived from the descriptor, not maintained a second
  // time in the generated build manifest. Explicit values in a hand-written
  // manifest still win when that manifest is used without --air-app.
  generated['bundle-id'] = info.id;
  generated['display-name'] = info.name;
  // VERSIONINFO company/copyright: only emitted when the descriptor has them, so a
  // descriptor without <publisher> keeps the previous blank-company output instead
  // of gaining an empty string field nobody asked for.
  if (info.publisher) generated['company-name'] = info.publisher;
  if (info.copyright) generated['legal-copyright'] = info.copyright;
  if (info.versionNumber) generated.version = info.versionNumber;
  if (info.versionLabel) generated['build-version'] = info.versionLabel;
  if (Object.keys(info.icons).length > 0) generated['air-icons'] = info.icons;
  // Native extensions. The descriptor names them by ID and never by path — AIR is
  // the same, locating the packages through `-extdir` — so the two halves are put
  // together here and written into the manifest as resolved paths.
  //
  // Not silent, and not optional: measured under adl, a descriptor declaring an
  // extension that `-extdir` cannot supply is refused outright (`Requested
  // extension com.… could not be found.` — exit 5). Before this, `--air-app` read
  // no `<extensions>` element at all, so a descriptor declaring extensions built
  // green with an extension table of zero and every createExtensionContext missing
  // at run time: a §1.5 defect (adl right, this build wrong), not a gap to document.
  //
  // Resolving to paths rather than to "everything in the directory" is what keeps
  // a directory holding OTHER platforms' packages from failing the build: measured
  // on a real project, `lib/` carries 14 `.ane` files while the descriptor declares
  // 5, and sweeping all of them in aborts on a package the app never asked for.
  const extDirs = extDirOpts.length > 0 ? extDirOpts.map((p) => resolve(p)) : DEFAULT_EXT_DIRS.map((d) => resolve(dir, d));
  if (info.extensionIDs.length > 0) {
    const packages = resolveExtensionPackages(extDirs, info.extensionIDs);
    // Descriptor order, relative to the manifest (which sits in the app directory),
    // the same rule `swc-paths` and `sources` follow.
    generated['ane-paths'] = info.extensionIDs.map((id) => relative(dir, packages.get(id)!).replace(/\\/g, '/'));
  } else if (extDirOpts.length > 0) {
    // --extdir names where the extension packages are, and the descriptor asks for
    // none: there is nothing to resolve from it. Saying so beats accepting the flag
    // and quietly building an app with no extensions.
    throw new AirAppError(
      `--extdir was given, but ${basename(appXmlPath)} declares no <extensions>: there is nothing to resolve.\n` +
        `  either add the <extensionID> entries the app needs to ${basename(appXmlPath)},\n` +
        `  or name each package directly with --ane <package>`
    );
  }
  // applicationStorageDirectory is per application id, and AIR nests local shared
  // objects under "#SharedObjects/<content path>/" (the descriptor's <content>).
  // Both ride along as defines so the generated C can place ".sol" files exactly
  // where adl does; parsing the descriptor stays here, in one place.
  const generatedDefines = generated.defines;
  if (Array.isArray(generatedDefines)) {
    generatedDefines.push(`ASC_APP_ID="${info.id}"`, `ASC_SWF_PATH="${info.content}"`);
  }
  writeFileSync(manifestPath, JSON.stringify(generated, null, 2) + '\n');
  // stderr ONLY: stdout is consumed by build-log parsers. Name the exact two
  // carried-over fields so nobody trusts a hand-edited `extra-roots` next run.
  process.stderr.write(
    `\x1b[2mnote: ${basename(manifestPath)} is regenerated on each --air-app build` +
    ` (carried over: features, gpu-backend; pass --extra-roots / --as-class-path / -D / --cflag` +
    ` via CLI or a separate --manifest overlay)\x1b[0m\n`
  );

  // Enforce (and warn about) exactly what `as-aot doctor` will report, using the
  // manifest just written as the input. Reading it back through applyManifest
  // means the build is judged on the config it will actually consume, rather
  // than on a second description of it -- which is what the two hand-written
  // blocks above used to be, and how they could drift from doctor's view.
  const requirementCtx: CheckCtx = {
    cfg: applyManifest(defaultBuildConfig(), generated as Manifest, manifestPath),
    vendorDir: vendorAbs,
    repoDir: resolve(vendorAbs, '..'),
    outDir: null,
    // The one signal the manifest cannot carry: it defines ASC_HAVE_AUDIO only
    // once a backend IS linked, so "uses flash.media but has no backend" -- the
    // case this warning exists for -- is invisible in `generated`.
    appUses: { audio: usesAudio },
  };
  const missingCurl = requireCheck('vendor.curl', requirementCtx);
  if (missingCurl !== null) throw new AirAppError(missingCurl);
  const audioGap = checkFailure('vendor.audio', requirementCtx);
  if (audioGap !== null) warnings.push(audioGap);
  if (keptFromManifest) {
    // Not silent (§1.5): the artifact about to be built is NOT an AIR-identical
    // default, and the reason is a setting from a previous run.
    warnings.push(
      `enhancements carried over from ${basename(manifestPath)}: ${persistedFeatures.join(', ')}` + '\n' +
      `  these make the build an AIR superset (adl rejects the same input); run` + '\n' +
      `  \`--features none\` to clear them and get the AIR-identical default back`
    );
  }

  return { info, mainClass, asFiles, sourceRoots, manifestPath, warnings };
}
