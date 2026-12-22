// iOS target: compile the generated C for the iOS Simulator (or a device), bundle
// it as a `.app`, ad-hoc sign it and optionally install + launch it on the booted
// simulator.
//
// Why this lives beside build.ts instead of inside `buildCompileCommand`: the
// native path there is macOS/Windows/Linux-shaped down to its vendor keys
// (`hostVendorKey`), its fixed link libraries (`-liconv`) and its platform
// frameworks (IOKit, which the iOS SDK does not expose). An iOS link is a
// different platform triple, a different sysroot and a different framework set,
// so it gets its own small module rather than another branch in that function.
//
// Three shapes: the console shim (`--ios-headless`, output asserted through
// `simctl`/`devicectl --console`), the UIKit text host (default) and the windowed
// arm (`--ios-window`, SDL2 + Skia CPU raster presented through a CALayer host).
// The two non-windowed shapes get their link set sanitized by `applyIosBaseArm`,
// so a desktop manifest can never leak macOS frameworks into an iOS link.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  debugInfoFlags,
  effectiveDefines,
  fpFlags,
  linkTrimFlags,
  perfFlags,
  type BuildConfig,
} from './build.ts';

export interface IosOptions {
  /** false = iOS Simulator (default), true = a real device (`arm64-apple-ios`). */
  device: boolean;
  /** Minimum iOS version; the simulator SDK accepts anything the SDK supports. */
  minVersion: string;
  /**
   * true = the console shim (`vendor/ios_entry.c`): the program runs and the
   * process exits, so `simctl launch --console` / `devicectl --console` can
   * assert on its output. false (default) = the UIKit host
   * (`vendor/ios_entry.mm`): a real app with a run loop that mirrors the
   * program's output onto the screen. A console program is not an iOS app --
   * tapped from the Home screen it starts, finishes and vanishes.
   */
  headless?: boolean;
  /**
   * true = link the window backend (SDL2 + Skia, CPU raster) and present frames
   * through `vendor/ios_present.mm`; the bootstrap stays our own scene host (SDL's
   * UIKit `main` never activates the app). Mutually exclusive with `headless`.
   */
  window?: boolean;
}

export const IOS_DEFAULT_OPTIONS: IosOptions = { device: false, minVersion: '16.0' };

function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

/** `xcrun --sdk <iphoneos|iphonesimulator> --show-sdk-path`, or a loud failure. */
export function iosSdkPath(opts: IosOptions): string {
  const sdk = opts.device ? 'iphoneos' : 'iphonesimulator';
  const r = spawnSync('xcrun', ['--sdk', sdk, '--show-sdk-path'], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout.trim()) {
    throw new Error(`cannot locate the ${sdk} SDK: ${(r.stderr || r.stdout || '').trim() || 'xcrun failed'}`);
  }
  return r.stdout.trim();
}

export function iosTargetTriple(opts: IosOptions): string {
  return opts.device ? 'arm64-apple-ios' : 'arm64-apple-ios-simulator';
}

function isCppSource(p: string): boolean {
  return /\.(cc|cpp|cxx|mm|m)$/i.test(p);
}

/**
 * The entry shim the iOS link adds. The generated C keeps its plain
 * `int main(void)`; the iOS build renames that token to `asc_generated_main` so
 * the shim can call it through a matching prototype. With SDL linked, SDL's own
 * UIKit `main` (libSDL2main.a) calls `SDL_main`, which the shim defines; without
 * SDL the shim provides `main` itself.
 */
export function iosEntryShim(opts: IosOptions = IOS_DEFAULT_OPTIONS): string {
  // The UIKit host owns the bootstrap in BOTH UIKit shapes (the text-view host and
  // the windowed host); the console shim is only for --ios-headless. SDL's own
  // `main` is deliberately not used: it runs SDL_main inside
  // application:didFinishLaunching, so the app never becomes active and the window
  // never becomes key (measured: key=0 and an empty UIApplication.windows).
  return join(repoRoot(), 'vendor', opts.headless ? 'ios_entry.c' : 'ios_entry.mm');
}

/**
 * Assemble the windowed arm on top of whatever the pipeline decided: SDL2 +
 * Skia from the iOS dependency tree, the two glue translation units, and the
 * frameworks SDL's UIKit backend and Skia's Apple font/image paths need.
 *
 * The dependency tree lives outside this repo (`../build-tools`), because the
 * archives are per-target build products (the Simulator and a device are
 * different ABIs). A missing tree is a loud failure, never a silent fallback to
 * the host's macOS archives.
 */
export function applyIosWindowedArm(cfg: BuildConfig, opts: IosOptions): void {
  const bt = resolve(repoRoot(), '..', 'build-tools');
  const sdlDir = join(bt, opts.device ? 'sdl2-ios-device-build' : 'sdl2-ios-sim-build');
  const skiaOut = join(bt, 'skia-src', 'out', opts.device ? 'ios-arm64' : 'ios-arm64-sim');
  for (const [what, p] of [['SDL2 iOS build', sdlDir], ['Skia iOS output', skiaOut]] as const) {
    if (!existsSync(p)) {
      throw new Error(`${what} not found at ${p}: build the iOS dependency tree first (it lives outside this repo, under build-tools/)`);
    }
  }
  // The arm OWNS three translation units, but it must not orphan a define that
  // index.ts already decided on: ASC_HAVE_TEXT is what turns the text seam from
  // no-ops into real entry points, so a build that wants text needs
  // vendor/skia_text_glue.cc on the link line. Clobbering cfg.sources dropped it
  // while the define stayed, and every iOS window app that draws a glyph failed to
  // link with undefined _sk_textlayout_* (measured: G52 in asaotui/compiler-gaps.md).
  const textGlue = cfg.sources.find((s) => basename(s) === 'skia_text_glue.cc');
  const wantsText = textGlue !== undefined
    || cfg.defines.some((d) => d === 'ASC_HAVE_TEXT' || d.startsWith('ASC_HAVE_TEXT='));
  cfg.sources = [
    join(repoRoot(), 'vendor', 'skia_glue.cc'),
    ...(wantsText ? [textGlue ?? join(repoRoot(), 'vendor', 'skia_text_glue.cc')] : []),
    join(repoRoot(), 'vendor', 'window_glue.cc'),
    // iOS presents CPU-raster frames through its own CALayer host (SDL's UIKit
    // driver has no framebuffer path and its renderer does not reach the screen).
    join(repoRoot(), 'vendor', 'ios_present.mm'),
  ];
  cfg.objects = [];
  cfg.includePaths = [
    // SDL's generated SDL_config.h lives in its own directory and includes
    // SDL_platform.h by bare name, so both directories are needed.
    join(sdlDir, 'include'),
    join(sdlDir, 'include', 'SDL2'),
    join(sdlDir, 'include-config-release', 'SDL2'),
    join(bt, 'skia-src'),
    join(repoRoot(), 'vendor'),
  ];
  cfg.linkPaths = [sdlDir, skiaOut];
  const skiaStems = readdirSync(skiaOut)
    .filter((f) => f.endsWith('.a'))
    .map((f) => f.replace(/^lib/, '').replace(/\.a$/, ''));
  // No libSDL2main.a: it would define `main` and hand the bootstrap to SDL's own
  // UIKit delegate, which is exactly what the iOS host replaces.
  cfg.linkLibs = ['SDL2', ...skiaStems];
  cfg.frameworks = [
    'UIKit', 'QuartzCore', 'CoreGraphics', 'CoreText', 'ImageIO',
    'OpenGLES', 'CoreBluetooth', 'CoreHaptics', 'AVFoundation',
    'AudioToolbox', 'CoreAudio', 'GameController', 'Metal', 'MetalKit',
    // SDL's MFi joystick backend references CMMotionManager (measured: it is the
    // one undefined symbol when this set is complete).
    'CoreMotion',
  ];
  dropIosHostOnlyDefines(cfg);
  if (!cfg.defines.includes('ASC_USE_SKIA=1')) cfg.defines.push('ASC_USE_SKIA=1');
}

const WINDOW_HINT = ' -- a program that needs the window backend must be built with --ios-window';

/**
 * Defines whose backend has no iOS tree. They must never reach an iOS compile: the
 * generated C includes the backend's headers under `#if defined(...)`, so a
 * leftover define fails the BUILD (`fatal error: 'curl/curl.h' file not found`,
 * measured) and, once the headers happen to be found, the LINK (`_curl_global_init`
 * undefined). Dropping the define is what lets the runtime take its honest "no
 * backend" path instead -- as_http_perform reports AS_JOB_ERR_UNSUPPORTED.
 *
 * Nothing here is silent: every drop is reported, and a program that really needs
 * the backend still fails -- at runtime, with the error the seam defines. An iOS
 * curl tree would have to exist before this define can stay.
 */
function dropIosHostOnlyDefines(cfg: BuildConfig): void {
  const curl = cfg.defines.filter(
    (d) => d === 'ASC_HAVE_CURL' || d.startsWith('ASC_HAVE_CURL=') || d.startsWith('CURL_STATICLIB'),
  );
  if (curl.length === 0) return;
  cfg.defines = cfg.defines.filter((d) => !curl.includes(d));
  console.log(`[ios] no iOS curl tree: dropped ${curl.join(', ')} -- flash.net networking reports "no backend" on iOS`);
}

/**
 * Sanitize the link set for the two NON-windowed iOS shapes (the console shim and
 * the UIKit text host). Neither has a window backend, and neither may inherit a
 * desktop-shaped link set: `--manifest examples/lottie.build.json --target ios
 * --ios-headless` used to die on `ld: framework 'ApplicationServices' not found`,
 * because the manifest's macOS frameworks and `vendor/skia/lib/macos-arm64` went
 * straight into an iOS link.
 *
 * What such a build may link is exactly one library surface: the iOS Skia tree
 * (CPU raster), and only when the config actually asks for Skia. Everything the
 * config asked for that cannot exist on iOS is dropped WITH a note -- never
 * silently, and never by substituting the host's macOS archives. A program that
 * really needed a dropped library still fails, at link, with undefined symbols:
 * that is the loud failure we want, not a silently smaller binary.
 */
export function applyIosBaseArm(cfg: BuildConfig, opts: IosOptions): void {
  // Before anything else, and before the early return below: a build with no Skia
  // still compiles the generated C, so a leftover ASC_HAVE_CURL fails it the same way.
  dropIosHostOnlyDefines(cfg);
  // The window backend's DEFINE has to leave with its translation unit. Every
  // menu / Dock / clipboard / screen / touch seam in the runtime is guarded by
  // `#ifdef ASC_USE_WINDOW` with a complete no-op stub in the #else branch, so a
  // define left behind by --air-app (src/air-app.ts pushes ASC_USE_WINDOW=1 for a
  // visible app) makes the generated C call symbols no object provides -- measured:
  // --air-app + --ios-headless died on _sk_menu_install_app / _sk_dock_bounce /
  // _sk_clipboard_get_text / _sk_display_usable_bounds. Dropping it puts the build
  // on the same honest "no backend" answers a pure-C build gets, and like every
  // other drop here it is reported, never silent.
  const windowDefines = cfg.defines.filter((d) => d === 'ASC_USE_WINDOW' || d.startsWith('ASC_USE_WINDOW='));
  if (windowDefines.length > 0) {
    cfg.defines = cfg.defines.filter((d) => !windowDefines.includes(d));
    console.log(`[ios] no window backend in this shape: dropped ${windowDefines.join(', ')} -- menus, Dock, clipboard, screen queries and touch answer their no-backend values${WINDOW_HINT}`);
  }
  const dropped: string[] = [];
  let droppedWindow = false;
  const isFile = (s: string, name: string): boolean => basename(s) === name;

  // A console/text build runs no UIApplication, so SDL can never create a window:
  // the window glue and SDL2 go together or not at all.
  const windowSources = cfg.sources.filter((s) => isFile(s, 'window_glue.cc') || isFile(s, 'ios_present.mm'));
  const sdlLibs = cfg.linkLibs.filter((l) => l === 'SDL2' || l === 'SDL2main');
  if (windowSources.length > 0 || sdlLibs.length > 0) {
    droppedWindow = true;
    dropped.push(...windowSources.map((s) => basename(s)), ...sdlLibs.map((l) => `-l${l}`));
    cfg.sources = cfg.sources.filter((s) => !windowSources.includes(s));
    cfg.linkLibs = cfg.linkLibs.filter((l) => !sdlLibs.includes(l));
  }
  // Prebuilt objects are host-specific: an iOS link cannot consume a macOS .o.
  if (cfg.objects.length > 0) {
    dropped.push(...cfg.objects.map((o) => basename(o)));
    cfg.objects = [];
  }

  const wantsSkia = cfg.sources.some((s) => isFile(s, 'skia_glue.cc'))
    || cfg.defines.includes('ASC_USE_SKIA=1')
    || cfg.linkLibs.some((l) => l === 'skia' || l === 'skparagraph' || l === 'skunicode' || l === 'skottie');
  if (!wantsSkia) {
    dropped.push(...cfg.linkLibs.map((l) => `-l${l}`), ...cfg.linkPaths.map((p) => `-L ${p}`),
      ...cfg.frameworks.map((f) => `-framework ${f}`));
    cfg.linkLibs = [];
    cfg.linkPaths = [];
    cfg.frameworks = [];
    if (dropped.length > 0) {
      console.log(`[ios] this shape links no host libraries; dropped ${dropped.join(', ')}${droppedWindow ? WINDOW_HINT : ''}`);
    }
    return;
  }

  const bt = resolve(repoRoot(), '..', 'build-tools');
  const skiaOut = join(bt, 'skia-src', 'out', opts.device ? 'ios-arm64' : 'ios-arm64-sim');
  if (!existsSync(skiaOut)) {
    throw new Error(`Skia iOS output not found at ${skiaOut}: build the iOS dependency tree first (it lives outside this repo, under build-tools/)`);
  }
  const stems = readdirSync(skiaOut)
    .filter((f) => f.endsWith('.a'))
    .map((f) => f.replace(/^lib/, '').replace(/\.a$/, ''));
  // Skia's Apple paths: CoreText for the font manager, ImageIO for the codecs, and
  // Metal/MetalKit because the glue can reach the Ganesh Metal backend even when the
  // frame is CPU-raster. Nothing SDL-shaped: there is no window here.
  const iosFrameworks = ['CoreGraphics', 'CoreText', 'ImageIO', 'Metal', 'MetalKit'];
  // Report only what really stops reaching the link: buildIosSteps re-adds the
  // system libs (m/z/iconv) and CoreFoundation/Foundation, and the frameworks the
  // iOS set above still provides are not "dropped" in any sense a reader cares about.
  const keptFrameworks = new Set([...iosFrameworks, 'CoreFoundation', 'Foundation']);
  const sysLibs = ['m', 'z', 'iconv'];
  dropped.push(
    ...cfg.linkLibs.filter((l) => !stems.includes(l) && !sysLibs.includes(l)).map((l) => `-l${l}`),
    ...cfg.linkPaths.map((p) => `-L ${p}`),
    ...cfg.frameworks.filter((f) => !keptFrameworks.has(f)).map((f) => `-framework ${f}`),
    ...cfg.includePaths.map((p) => `-I ${p}`),
  );
  if (!cfg.sources.some((s) => isFile(s, 'skia_glue.cc'))) {
    cfg.sources = [...cfg.sources, join(repoRoot(), 'vendor', 'skia_glue.cc')];
  }
  cfg.includePaths = [join(bt, 'skia-src'), join(repoRoot(), 'vendor')];
  cfg.linkPaths = [skiaOut];
  cfg.linkLibs = stems;
  cfg.frameworks = iosFrameworks;
  if (!cfg.defines.includes('ASC_USE_SKIA=1')) cfg.defines.push('ASC_USE_SKIA=1');
  if (dropped.length > 0) {
    console.log(`[ios] linking the iOS Skia tree at ${skiaOut}; dropped ${dropped.join(', ')}${droppedWindow ? WINDOW_HINT : ''}`);
  }
}

/** Compile (+ link) steps for the iOS target, mirroring the native step list. */
export function buildIosSteps(cfg: BuildConfig, cPath: string, outPath: string, opts: IosOptions): string[][] {
  const sdk = iosSdkPath(opts);
  const triple = iosTargetTriple(opts);
  const minFlag = opts.device
    ? `-mios-version-min=${opts.minVersion}`
    : `-mios-simulator-version-min=${opts.minVersion}`;
  const common = [
    '-target', triple,
    '-isysroot', sdk,
    minFlag,
    cfg.opt,
    ...perfFlags(cfg),
    // §2.4: -ffp-contract=off is a semantic flag, not a tuning knob.
    ...fpFlags(cfg),
    ...debugInfoFlags(cfg),
  ];
  // The `main` rename applies to the generated C and the glue, NOT to the entry
  // shim -- the shim is the file that DEFINES `main`/`SDL_main`, so renaming its
  // own definition would leave the link with no entry point at all.
  // effectiveDefines adds the desktop file dialog / native drag switches to ANY
  // native build that links window_glue.cc. iOS has neither translation unit
  // (they are AppKit / Win32), so keeping them would make the generated C call
  // symbols no object provides.
  const defines = [...effectiveDefines(cfg), 'ASC_IOS=1', 'main=asc_generated_main']
    .filter((d) => d !== 'ASC_USE_FILE_DIALOG=1' && d !== 'ASC_USE_NATIVE_DRAG=1');
  const shimDefines = defines.filter((d) => d !== 'main=asc_generated_main');
  // The windowed host: no text view, SDL + the AS3 frame loop on the main thread.
  if (opts.window) shimDefines.push('ASC_IOS_WINDOW=1');
  const includeArgs = cfg.includePaths.flatMap((p) => ['-I', p]);
  const defineArgs = defines.flatMap((d) => ['-D', d]);
  const shimDefineArgs = shimDefines.flatMap((d) => ['-D', d]);

  const cppFiles = cfg.sources.filter(isCppSource);
  const shim = iosEntryShim(opts);
  const cFiles = [cPath, ...cfg.sources.filter((s) => !isCppSource(s))];
  const scratch = join(dirname(resolve(outPath)), `${opts.device ? 'ios' : 'iossim'}-obj`);
  mkdirSync(scratch, { recursive: true });
  const objFor = (src: string, i: number): string => join(scratch, `o${i}-${src.split('/').pop()}.o`);

  const steps: string[][] = [];
  const objects: string[] = [...cfg.objects];
  cFiles.forEach((src, i) => {
    const obj = objFor(src, i);
    objects.push(obj);
    steps.push(['clang', ...common, '-c', src, ...includeArgs, ...defineArgs, ...cfg.cFlags, '-o', obj]);
  });
  {
    const obj = objFor(shim, cFiles.length);
    objects.push(obj);
    // The UIKit host is Objective-C++ (UIKit has no C interface); the console
    // shim stays plain C.
    if (/\.mm?$/i.test(shim)) {
      steps.push(['clang++', ...common, '-std=c++17', '-x', 'objective-c++', '-fobjc-arc', '-c', shim, ...includeArgs, ...shimDefineArgs, ...cfg.cFlags, '-o', obj]);
    } else {
      steps.push(['clang', ...common, '-c', shim, ...includeArgs, ...shimDefineArgs, ...cfg.cFlags, '-o', obj]);
    }
  }
  cppFiles.forEach((src, i) => {
    const obj = objFor(src, cFiles.length + i);
    objects.push(obj);
    const lang = /\.mm?$/i.test(src) ? ['-x', 'objective-c++', '-fobjc-arc'] : [];
    steps.push(['clang++', ...common, '-std=c++17', ...lang, '-c', src, ...includeArgs, ...defineArgs, ...cfg.cFlags, '-o', obj]);
  });

  // Frameworks: CoreFoundation is what the runtime's locale reads (see
  // platformFrameworks in build.ts); IOKit is deliberately absent -- the iOS SDK
  // does not publish it. The windowed arm adds UIKit/QuartzCore/Metal when SDL2
  // and Skia are linked (not part of the minimal loop yet).
  const frameworks = new Set<string>(['CoreFoundation', 'Foundation', ...cfg.frameworks]);
  // The UIKit host needs UIKit (+ QuartzCore/CoreGraphics, which UIKit itself
  // pulls in); the console shim links neither.
  if (!opts.headless) {
    frameworks.add('UIKit');
    frameworks.add('QuartzCore');
    frameworks.add('CoreGraphics');
  }
  // The iOS SDK ships libm / libz / libiconv, which is exactly what the native
  // macOS link adds (posixLinkLibs + platformLinkLibs in build.ts). A config that
  // already names `z` keeps its own entry rather than a duplicate `-lz`.
  const sysLibs = ['m', 'z', 'iconv'].filter((l) => !cfg.linkLibs.includes(l));
  const linkArgs = [
    ...linkTrimFlags(cfg),
    '-o', outPath,
    ...objects,
    ...cfg.linkPaths.flatMap((p) => ['-L', p]),
    ...cfg.linkLibs.map((l) => `-l${l}`),
    ...sysLibs.map((l) => `-l${l}`),
    ...[...frameworks].flatMap((f) => ['-framework', f]),
  ];
  // clang++ drives the link so the C++/ObjC pieces get libc++ and the runtime.
  steps.push(['clang++', ...common, ...linkArgs]);
  return steps;
}

export interface IosApp {
  appPath: string;
  bundleId: string;
  binaryPath: string;
}

function sanitizeBundlePart(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
}

/** Wrap the linked binary in a minimal `.app` (Info.plist + binary). */
export function createIosApp(binaryPath: string, base: string, opts: IosOptions): IosApp {
  const name = sanitizeBundlePart(base.split('/').pop() ?? 'app');
  const appPath = `${base}.app`;
  rmSync(appPath, { recursive: true, force: true });
  mkdirSync(appPath, { recursive: true });
  const exec = name;
  const dest = join(appPath, exec);
  // The link step already wrote `binaryPath`; move it into the bundle.
  spawnSync('cp', ['-f', binaryPath, dest], { stdio: 'inherit' });
  const bundleId = `com.example.${name}`;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>${exec}</string>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundleName</key><string>${exec}</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>MinimumOSVersion</key><string>${opts.minVersion}</string>
  <key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
  <key>UILaunchScreen</key><dict/>${opts.window ? `
  <!-- SDL logs "You need UIApplicationSupportsIndirectInputEvents in your Info.plist
       for mouse support" without this key; the windowed arm does receive pointer input. -->
  <key>UIApplicationSupportsIndirectInputEvents</key><true/>` : ''}
  <key>CFBundleSupportedPlatforms</key><array><string>${opts.device ? 'iPhoneOS' : 'iPhoneSimulator'}</string></array>${opts.headless ? '' : `
  <!-- Mandatory on a real device: an app that runs UIApplicationMain without
       adopting the scene lifecycle traps with EXC_BREAKPOINT in
       ___UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption (iOS 27). -->
  <key>UIApplicationSceneManifest</key>
  <dict>
    <key>UIApplicationSupportsMultipleScenes</key><false/>
    <key>UISceneConfigurations</key>
    <dict>
      <key>UIWindowSceneSessionRoleApplication</key>
      <array>
        <dict>
          <key>UISceneConfigurationName</key><string>Default Configuration</string>
          <key>UISceneDelegateClassName</key><string>AscSceneDelegate</string>
        </dict>
      </array>
    </dict>
  </dict>`}
</dict>
</plist>
`;
  writeFileSync(join(appPath, 'Info.plist'), plist);
  return { appPath, bundleId, binaryPath: dest };
}

/** Ad-hoc signature ("Sign to Run Locally"), which is all the Simulator needs. */
export function adHocSignIosApp(appPath: string): void {
  const r = spawnSync('codesign', ['-s', '-', '--force', appPath], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`codesign failed for ${appPath}: ${(r.stderr || r.stdout || '').trim()}`);
  }
}

/** Install + launch on the booted simulator, with stdout/stderr attached. */
export function runOnSimulator(app: IosApp, opts: IosOptions = IOS_DEFAULT_OPTIONS): number {
  const install = spawnSync('xcrun', ['simctl', 'install', 'booted', app.appPath], { encoding: 'utf8' });
  if (install.status !== 0) {
    console.error(`simctl install failed: ${(install.stderr || install.stdout || '').trim()}`);
    return install.status ?? 1;
  }
  if (opts.headless) {
    const launch = spawnSync('xcrun', ['simctl', 'launch', '--console', 'booted', app.bundleId], { stdio: 'inherit' });
    return launch.status ?? 1;
  }
  // A UIKit app keeps running, so `--console` (which waits for exit) would hang
  // the build; launch detached and say where the output went.
  const launch = spawnSync('xcrun', ['simctl', 'launch', 'booted', app.bundleId], { encoding: 'utf8' });
  if (launch.status !== 0) {
    console.error(`simctl launch failed: ${(launch.stderr || launch.stdout || '').trim()}`);
    return launch.status ?? 1;
  }
  console.log(`launched ${app.bundleId} on the booted simulator -- the app stays running; its output is on the simulator screen`);
  return 0;
}

export interface IosDevice { udid: string; name: string; }

interface IosProfile {
  path: string;
  uuid: string;
  name: string;
  appId: string;          // e.g. "CJPP3F2HQK.*"
  teamId: string;
  expires: number;
  devices: string[];
  certs: string[];        // SHA-1 of every DeveloperCertificates entry
  entitlements: Record<string, unknown>;
}

/** Connected physical iOS devices, as `devicectl` sees them. */
export function listIosDevices(): IosDevice[] {
  const r = spawnSync('xcrun', ['devicectl', 'list', 'devices', '--json-output', '-'], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  let json: any;
  try { json = JSON.parse(r.stdout); } catch { return []; }
  const out: IosDevice[] = [];
  for (const d of json?.result?.devices ?? []) {
    const hw = d?.hardwareProperties ?? {};
    const conn = d?.connectionProperties ?? {};
    // `reality` (physical | simulated) is what separates a real device from a
    // simulator; `deviceType` is the product family and says nothing about it.
    if (hw?.reality !== 'physical') continue;
    if (conn?.pairingState !== 'paired') continue;
    const udid = String(hw?.udid ?? d?.identifier ?? '');
    const name = String(d?.deviceProperties?.name ?? hw?.marketingName ?? 'iPhone');
    if (udid) out.push({ udid, name });
  }
  return out;
}

function sha1Hex(bytes: Buffer): string {
  // node:crypto would be the obvious import, but the runtime preamble rules keep
  // this module dependency-free; a tiny shell-out keeps it that way.
  const r = spawnSync('openssl', ['dgst', '-sha1', '-r'], { input: bytes });
  return (r.stdout?.toString() ?? '').split(' ')[0].trim().toUpperCase();
}


type PlistValue = string | number | boolean | PlistValue[] | { [k: string]: PlistValue } | Buffer;

interface PlistTok { kind: 'open' | 'close' | 'selfclose' | 'text'; name?: string; text?: string }

function plistTokens(src: string): PlistTok[] {
  const out: PlistTok[] = [];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<\/([a-zA-Z]+)\s*>|<([a-zA-Z]+)\s*([^>]*?)\/?>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (m[1]) out.push({ kind: 'close', name: m[1] });
    else if (m[2]) out.push({ kind: m[0].endsWith('/>') ? 'selfclose' : 'open', name: m[2] });
    else if (m[4] !== undefined) {
      const text = m[4].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
      out.push({ kind: 'text', text });
    }
  }
  return out;
}

/** Minimal XML-plist reader for what `security cms -D` emits (no plutil JSON: it rejects <date>/<data>). */
function parsePlistXml(src: string): Record<string, PlistValue> {
  const toks = plistTokens(src);
  const at = { i: 0 };
  // Pretty-printed plists put whitespace text nodes between elements; they are
  // not values, so every structural read skips them first.
  const skipWs = (): void => {
    while (toks[at.i]?.kind === 'text' && (toks[at.i].text ?? '').trim() === '') at.i++;
  };
  const parse = (): PlistValue => {
    skipWs();
    const t = toks[at.i++];
    if (!t) throw new Error('plist: unexpected end of document');
    if (t.kind === 'selfclose') {
      if (t.name === 'true') return true;
      if (t.name === 'false') return false;
      if (t.name === 'dict') return {};
      if (t.name === 'array') return [];
      if (t.name === 'string') return '';
      return '';
    }
    if (t.kind !== 'open') throw new Error(`plist: expected a tag, got ${t.kind}`);
    const text = (): string => {
      let s = '';
      while (toks[at.i]?.kind === 'text') s += toks[at.i++].text;
      return s;
    };
    const close = (): void => { skipWs(); if (toks[at.i]?.kind === 'close') at.i++; };
    switch (t.name) {
      case 'dict': {
        const obj: Record<string, PlistValue> = {};
        for (;;) {
          skipWs();
          const k = toks[at.i];
          if (!k) break;
          if (k.kind === 'close' && k.name === 'dict') { at.i++; break; }
          if (k.kind !== 'open' || k.name !== 'key') throw new Error('plist: expected <key>');
          at.i++;
          const name = text();
          close();
          obj[name] = parse();
          skipWs();
        }
        return obj;
      }
      case 'array': {
        const arr: PlistValue[] = [];
        for (;;) {
          skipWs();
          const k = toks[at.i];
          if (!k) break;
          if (k.kind === 'close' && k.name === 'array') { at.i++; break; }
          arr.push(parse());
        }
        return arr;
      }
      case 'string': { const v = text(); close(); return v; }
      case 'integer': { const v = Number(text()); close(); return v; }
      case 'real': { const v = Number(text()); close(); return v; }
      case 'true': { text(); close(); return true; }
      case 'false': { text(); close(); return false; }
      case 'date': { const v = text(); close(); return v; }
      case 'data': { const v = text().replace(/\s+/g, ''); close(); return Buffer.from(v, 'base64'); }
      default: throw new Error(`plist: unsupported tag <${t.name}>`);
    }
  };
  // Skip the <plist> wrapper and read the root <dict>.
  while (at.i < toks.length && !(toks[at.i].kind === 'open' && toks[at.i].name === 'dict')) at.i++;
  return parse() as Record<string, PlistValue>;
}

function readProfiles(): IosProfile[] {
  const home = process.env.HOME ?? '';
  const dirs = [
    join(home, 'Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles'),
    join(home, 'Library', 'MobileDevice', 'Provisioning Profiles'),
  ];
  const out: IosProfile[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try { names = spawnSync('ls', [dir], { encoding: 'utf8' }).stdout?.split('\n').filter(Boolean) ?? []; } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.mobileprovision')) continue;
      const path = join(dir, n);
      const cms = spawnSync('security', ['cms', '-D', '-i', path], { encoding: 'utf8' });
      if (cms.status !== 0) continue;
      let p: Record<string, PlistValue>;
      try { p = parsePlistXml(cms.stdout ?? ''); } catch { continue; }
      const ent = (p.Entitlements ?? {}) as Record<string, PlistValue>;
      const appId = String(ent['application-identifier'] ?? '');
      const team = p.TeamIdentifier;
      const teamId = Array.isArray(team) ? String(team[0] ?? '') : String(team ?? '');
      out.push({
        path,
        uuid: String(p.UUID ?? ''),
        name: String(p.Name ?? ''),
        appId,
        teamId,
        expires: p.ExpirationDate ? new Date(String(p.ExpirationDate)).getTime() : 0,
        devices: Array.isArray(p.ProvisionedDevices) ? (p.ProvisionedDevices as PlistValue[]).map(String) : [],
        certs: (Array.isArray(p.DeveloperCertificates) ? (p.DeveloperCertificates as PlistValue[]) : [])
          .filter((c): c is Buffer => Buffer.isBuffer(c))
          .map((c) => sha1Hex(c)),
        entitlements: ent as Record<string, unknown>,
      });
    }
  }
  return out;
}

interface SigningIdentity { sha1: string; name: string; notAfter: number }

function identityNotAfter(name: string, sha1: string): number {
  const pem = spawnSync('security', ['find-certificate', '-a', '-c', name, '-p'], { encoding: 'utf8' }).stdout ?? '';
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  for (const block of blocks) {
    const r = spawnSync('openssl', ['x509', '-noout', '-fingerprint', '-sha1', '-enddate'], { input: block, encoding: 'utf8' });
    const fp = (/SHA1 Fingerprint=([0-9A-F:]+)/i.exec(r.stdout ?? '') ?? [])[1]?.replace(/:/g, '').toUpperCase();
    if (fp !== sha1) continue;
    const end = (/notAfter=(.*)/.exec(r.stdout ?? '') ?? [])[1];
    return end ? new Date(end).getTime() : 0;
  }
  return 0;
}

function signingIdentities(): SigningIdentity[] {
  const r = spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
  const out: SigningIdentity[] = [];
  for (const line of (r.stdout ?? '').split('\n')) {
    const m = /^\s*\d+\) ([0-9A-F]{40}) "(.*)"$/.exec(line.trim());
    if (m) out.push({ sha1: m[1].toUpperCase(), name: m[2], notAfter: identityNotAfter(m[2], m[1].toUpperCase()) });
  }
  return out;
}

function bundleIdMatches(profile: IosProfile, bundleId: string): boolean {
  const star = profile.appId.indexOf('*');
  if (star < 0) return profile.appId === `${profile.teamId}.${bundleId}` || profile.appId.endsWith(`.${bundleId}`);
  return true; // wildcard AppID covers every bundle id under the team prefix
}

/** Sign the bundle for a real device: profile + entitlements + development identity. */
export function signIosAppForDevice(app: IosApp, device: IosDevice): void {
  const identities = signingIdentities();
  const profiles = readProfiles().filter((p) => p.expires > Date.now() && bundleIdMatches(p, app.bundleId));
  // The profile must name a certificate whose private key we hold AND list this device.
  const usable = profiles.filter((p) => p.devices.includes(device.udid) && p.certs.some((c) => identities.some((i) => i.sha1 === c)));
  if (usable.length === 0) {
    const why = profiles.length === 0
      ? 'no unexpired provisioning profile covers this bundle id'
      : 'no provisioning profile both lists this device and includes a certificate whose private key is in the keychain';
    throw new Error(`cannot sign for device ${device.name} (${device.udid}): ${why}`);
  }
  // A profile may name several certificates; only the ones we hold a key for are
  // usable, and an expired one installs nothing on iOS. Prefer a live certificate.
  const pairs = usable.flatMap((p) => identities.filter((i) => p.certs.includes(i.sha1)).map((i) => ({ p, i })));
  const live = pairs.filter((x) => x.i.notAfter > Date.now());
  if (live.length === 0) {
    const names = pairs.map((x) => `${x.i.name} (expired ${new Date(x.i.notAfter).toISOString().slice(0, 10)})`).join(', ');
    throw new Error(
      `cannot sign for device ${device.name} (${device.udid}): the provisioning profile on disk only includes certificate(s) that expired — ${names}. ` +
      'Refresh the profile in Xcode (Settings > Accounts > team > Download Manual Profiles, or build once with automatic signing) so it picks up the new Apple Development certificate.',
    );
  }
  const profile = live[0].p;
  const identity = live[0].i;

  // Wildcard profiles carry `<PREFIX>.*`; the signed app needs the concrete id.
  // The prefix is the profile's OWN AppID prefix -- it is not always the team
  // identifier (this machine's profile says `CJPP3F2HQK.*` while the team is
  // `884R4CPE3U`), and the entitlement must match the profile, not the team.
  const star = profile.appId.indexOf('*');
  const prefix = star >= 0 ? profile.appId.slice(0, star).replace(/\.$/, '') : profile.appId;
  const concrete = star >= 0 ? `${prefix}.${app.bundleId}` : prefix;
  const ent: Record<string, unknown> = { ...profile.entitlements };
  ent['application-identifier'] = concrete;
  if (Array.isArray(ent['keychain-access-groups'])) {
    ent['keychain-access-groups'] = (ent['keychain-access-groups'] as string[]).map((g) => g.replace(/\*$/, app.bundleId));
  }
  const entPath = join(app.appPath, '..', `${app.bundleId}.entitlements`);
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${Object.entries(ent).map(([k, v]) => {
    if (Array.isArray(v)) return `  <key>${k}</key>\n  <array>\n${v.map((x) => `    <string>${x}</string>`).join('\n')}\n  </array>`;
    if (typeof v === 'boolean') return `  <key>${k}</key>\n  <${v ? 'true' : 'false'}/>`;
    return `  <key>${k}</key>\n  <string>${v}</string>`;
  }).join('\n')}
</dict>
</plist>
`;
  writeFileSync(entPath, plist);
  spawnSync('cp', ['-f', profile.path, join(app.appPath, 'embedded.mobileprovision')], { stdio: 'inherit' });
  const r = spawnSync('codesign', ['-s', identity.sha1, '--entitlements', entPath, '--force', app.appPath], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`codesign failed (${identity.name}): ${(r.stderr || r.stdout || '').trim()}`);
  }
  console.log(`[4/4] sign        ${identity.name} + ${profile.name}`);
}

/** Install + launch on a real device through devicectl. */
export function runOnDevice(app: IosApp, device: IosDevice, opts: IosOptions = IOS_DEFAULT_OPTIONS): number {
  const install = spawnSync('xcrun', ['devicectl', 'device', 'install', 'app', '--device', device.udid, app.appPath], { encoding: 'utf8' });
  if (install.status !== 0) {
    console.error(`devicectl install failed: ${(install.stderr || install.stdout || '').trim()}`);
    return install.status ?? 1;
  }
  // `--console` attaches stdout/stderr and waits for the process to exit, which
  // is what a headless `--run` needs; without it devicectl only reports that a
  // short-lived process is already gone. A UIKit app never exits on its own, so
  // it is launched detached.
  const launchArgs = ['devicectl', 'device', 'process', 'launch'];
  if (opts.headless) launchArgs.push('--console');
  launchArgs.push('--device', device.udid, app.bundleId);
  if (opts.headless) {
    const launch = spawnSync('xcrun', launchArgs, { stdio: 'inherit' });
    return launch.status ?? 1;
  }
  const launch = spawnSync('xcrun', launchArgs, { encoding: 'utf8' });
  if (launch.status !== 0) {
    console.error(`devicectl launch failed: ${(launch.stderr || launch.stdout || '').trim()}`);
    return launch.status ?? 1;
  }
  console.log(`launched ${app.bundleId} on ${device.name} -- the app stays running; its output is on the device screen`);
  return 0;
}

/**
 * Wrap the signed `.app` in the `Payload/<name>.app` layout an `.ipa` is.
 *
 * This is the ARCHIVE layout only: the bundle is signed exactly as it was for
 * `devicectl` (a development identity + the embedded profile), which is what an
 * ad-hoc/development IPA carries. Distribution signing (App Store / TestFlight)
 * is a separate identity and is deliberately not attempted here -- producing an
 * .ipa that claims to be distributable but is not would be worse than none.
 */
export function packageIosIpa(app: IosApp, base: string, dry = false): string {
  const ipaPath = `${base}.ipa`;
  if (dry) return ipaPath;
  const stage = `${base}.ipa-stage`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, 'Payload'), { recursive: true });
  // cp -R, not ditto: the bundle's symlinks/permissions must survive verbatim.
  const cp = spawnSync('cp', ['-R', app.appPath, join(stage, 'Payload', basename(app.appPath))], { encoding: 'utf8' });
  if (cp.status !== 0) {
    throw new Error(`cannot stage ${app.appPath} for the .ipa: ${(cp.stderr || cp.stdout || '').trim()}`);
  }
  rmSync(ipaPath, { force: true });
  // `zip -X` (eXclude extra file attributes) rather than `ditto -c -k`: ditto
  // writes the bundle's extended attributes as `._<name>` AppleDouble entries
  // INSIDE Payload/<name>.app, which no installer needs and which make the
  // archive look corrupt to a reader (measured: 6 such entries per build).
  // `-y` keeps a symlink a symlink instead of duplicating its target.
  // Run from the stage dir so the archive's top level is exactly `Payload/`.
  // zip runs with cwd=stage, so the output path must be absolute -- a relative
  // one would be resolved against the stage dir and fail to be created.
  const zip = spawnSync('zip', ['-r', '-X', '-y', '-q', resolve(ipaPath), 'Payload'], { encoding: 'utf8', cwd: stage });
  if (zip.status !== 0) {
    throw new Error(`zip failed to build ${ipaPath}: ${(zip.stderr || zip.stdout || '').trim()}`);
  }
  rmSync(stage, { recursive: true, force: true });
  return ipaPath;
}

/** The device to build/install for, or a loud failure when none is paired. */
export function pickIosDevice(): IosDevice {
  const devices = listIosDevices();
  if (devices.length === 0) {
    throw new Error('no paired physical iOS device found (unlock the iPhone, accept "Trust This Computer", and check `xcrun devicectl list devices`)');
  }
  return devices[0];
}
