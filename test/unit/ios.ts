// Unit checks: the iOS target (阶段四百八十八).
//
// An iOS build needs Xcode, an SDK and a booted Simulator or a paired iPhone, so
// none of it can be asserted from the example suite -- which runs programs on the
// host. What CAN be pinned here is the wiring that only breaks on a real build, and
// every pin below is one that a wrong edit would silently pass:
//
//   * the Simulator and a device are different triples AND different SDKs; mixing
//     them links fine and fails at install time;
//   * the entry shim decides who owns `main`: the console shim only for
//     `--ios-headless`, the UIKit host otherwise. SDL's own `main` is never used
//     (measured: it runs SDL_main inside application:didFinishLaunching, so the app
//     never activates, the window never becomes key and nothing reaches the screen);
//   * the windowed arm must NOT link libSDL2main.a -- it would define `main` and
//     hand the bootstrap back to the SDL delegate we just replaced;
//   * `SDL_SetMainReady()` must precede `SDL_Init`, or SDL refuses to initialise
//     ("did you include SDL_main.h in the file containing your main() function?");
//   * iOS must disable SDL's SIGINT/SIGTERM -> SDL_QUIT translation explicitly,
//     not through an environment variable supplied by whoever launches the app;
//   * the host must start the program from -sceneDidBecomeActive:, and must not put
//     a window of its own up: measured, the host's window became key and covered
//     SDL's, and starting in willConnectToSession kept the scene from ever
//     reaching foreground-active;
//   * the presenter must re-parent SDL's -initWithFrame: window onto the active
//     UIWindowScene and pump the run loop once per frame -- without either, the
//     frame is built, assigned and never composited;
//   * the device signature takes the AppID prefix from the profile itself: using
//     TeamIdentifier instead installed as 0xe8008015 (no provisioning profile);
//   * `--package` is validated rather than ignored, and the .ipa is the
//     `Payload/<name>.app` layout with no AppleDouble noise.
//
//   node --test --test-name-pattern='ios/' test/unit/*.ts

import { join } from 'node:path';
import { registerGroup, root, readNorm } from '../harness.ts';

export function checkIos(): string[] {
  const fails: string[] = [];
  const ok = (cond: boolean, label: string): void => {
    if (cond) { console.log(`PASS  [ios] ${label}`); } else { fails.push(label); console.log(`FAIL  [ios] ${label}`); }
  };

  const ios = readNorm(join(root, 'src', 'ios.ts'));
  const index = readNorm(join(root, 'src', 'index.ts'));
  const build = readNorm(join(root, 'src', 'build.ts'));
  const glue = readNorm(join(root, 'vendor', 'window_glue.cc'));
  const entry = readNorm(join(root, 'vendor', 'ios_entry.mm'));
  const present = readNorm(join(root, 'vendor', 'ios_present.mm'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));

  // ---- target selection ----
  ok(/return opts\.device \? 'arm64-apple-ios' : 'arm64-apple-ios-simulator';/.test(ios),
    'a device and the Simulator are different triples (arm64-apple-ios vs arm64-apple-ios-simulator)');
  ok(/const sdk = opts\.device \? 'iphoneos' : 'iphonesimulator';/.test(ios),
    'the SDK must follow the same split (iphoneos vs iphonesimulator)');
  ok(/export const IOS_DEFAULT_OPTIONS: IosOptions = \{ device: false, minVersion: '16\.0' \};/.test(ios)
    && /`-mios-version-min=\$\{opts\.minVersion\}`/.test(ios),
    'the link must carry -mios-version-min from the options (default 16.0)');

  // ---- who owns main ----
  ok(/return join\(repoRoot\(\), 'vendor', opts\.headless \? 'ios_entry\.c' : 'ios_entry\.mm'\);/.test(ios),
    'the console shim is for --ios-headless only; every UIKit shape uses ios_entry.mm');
  ok(!/ASC_IOS_SDL_MAIN/.test(ios),
    'the SDL-owned bootstrap (ASC_IOS_SDL_MAIN) must be gone: it is what kept the app from activating');
  ok(/cfg\.linkLibs = \['SDL2', \.\.\.skiaStems\];/.test(ios),
    'the windowed arm must link SDL2 WITHOUT libSDL2main.a (it would redefine main)');
  ok(/join\(repoRoot\(\), 'vendor', 'ios_present\.mm'\)/.test(ios),
    'the windowed arm must compile the CALayer presenter (SDL\'s UIKit renderer never reaches the screen)');
  ok(/'CoreMotion',/.test(ios),
    'CoreMotion must stay in the framework set (SDL\'s MFi backend is the one undefined symbol otherwise)');
  ok(/opts\.device \? 'sdl2-ios-device-build' : 'sdl2-ios-sim-build'/.test(ios)
    && /opts\.device \? 'ios-arm64' : 'ios-arm64-sim'/.test(ios),
    'the dependency tree is per-ABI: a device build must never pick up Simulator archives');
  ok(/throw new Error\(`\$\{what\} not found at \$\{p\}: build the iOS dependency tree first/.test(ios),
    'a missing dependency tree must fail loudly, never fall back to the host archives');

  // ---- the non-windowed shapes must not inherit a desktop link set ----
  // Measured: `--manifest examples/lottie.build.json --target ios --ios-headless` died on
  // `ld: framework 'ApplicationServices' not found`, because the manifest's macOS
  // frameworks and `vendor/skia/lib/macos-arm64` went straight into an iOS link.
  ok(/else applyIosBaseArm\(cfg, iosOpts\);/.test(index),
    'the non-windowed iOS shapes must go through applyIosBaseArm (a native manifest used to leak macOS frameworks)');
  ok(/const windowSources = cfg\.sources\.filter\(\(s\) => isFile\(s, 'window_glue\.cc'\) \|\| isFile\(s, 'ios_present\.mm'\)\);/.test(ios)
    && /const sdlLibs = cfg\.linkLibs\.filter\(\(l\) => l === 'SDL2' \|\| l === 'SDL2main'\);/.test(ios),
    'a console/text build has no window backend: the window glue and SDL2 must be dropped together');
  ok(/dropped\.push\(\.\.\.cfg\.objects\.map\(\(o\) => basename\(o\)\)\);\s*\n\s*cfg\.objects = \[\];/.test(ios),
    'prebuilt objects are host-specific: an iOS link must not consume a macOS .o');
  ok(/cfg\.linkPaths = \[skiaOut\];/.test(ios) && /cfg\.linkLibs = stems;/.test(ios)
    && /const iosFrameworks = \['CoreGraphics', 'CoreText', 'ImageIO', 'Metal', 'MetalKit'\];/.test(ios),
    'the Skia branch must link the iOS tree (out-dir archives + an iOS framework set), never vendor/skia/lib/<host>');
  ok(/Skia iOS output not found at \$\{skiaOut\}: build the iOS dependency tree first/.test(ios),
    'a missing iOS Skia tree must fail loudly, never fall back to the host archives');
  ok(/\[ios\] linking the iOS Skia tree at \$\{skiaOut\}; dropped/.test(ios)
    && /\[ios\] this shape links no host libraries; dropped/.test(ios),
    'whatever is dropped must be reported, never silently');
  ok(/a program that needs the window backend must be built with --ios-window/.test(ios),
    'dropping the window backend must say what to do instead (--ios-window)');

  // ---- a define must never outlive its translation unit ----
  // Measured: an iOS windowed build of a program that draws text died on
  // `ld: symbol(s) not found` (_sk_textlayout_*), because applyIosWindowedArm
  // replaced cfg.sources while index.ts had already pushed
  // vendor/skia_text_glue.cc AND ASC_HAVE_TEXT. Same class, other direction: a
  // program that merely NAMES URLRequest made --air-app add ASC_HAVE_CURL, and
  // iOS has no curl tree, so the generated C asked for <curl/curl.h> and the
  // build died at compile time.
  ok(/const textGlue = cfg\.sources\.find\(\(s\) => basename\(s\) === 'skia_text_glue\.cc'\);/.test(ios)
    && /const wantsText = textGlue !== undefined\s*\n\s*\|\| cfg\.defines\.some\(\(d\) => d === 'ASC_HAVE_TEXT' \|\| d\.startsWith\('ASC_HAVE_TEXT='\)\);/.test(ios)
    && /\.\.\.\(wantsText \? \[textGlue \?\? join\(repoRoot\(\), 'vendor', 'skia_text_glue\.cc'\)\] : \[\]\),/.test(ios),
    'the windowed arm must keep vendor/skia_text_glue.cc whenever the build wants text (source or ASC_HAVE_TEXT), or every text-drawing iOS app fails to link');
  ok(/function dropIosHostOnlyDefines\(cfg: BuildConfig\): void \{[\s\S]{0,500}d\.startsWith\('ASC_HAVE_CURL='\)[\s\S]{0,400}\[ios\] no iOS curl tree: dropped/.test(ios),
    'a define whose backend has no iOS tree must be dropped AND reported (ASC_HAVE_CURL made the generated C include <curl/curl.h>)');
  ok(ios.split('dropIosHostOnlyDefines(cfg);').length - 1 === 2,
    'both iOS arms must sanitize host-only defines: the windowed arm and the non-windowed shapes compile the same generated C');
  // Same rule, one level up: the window backend's DEFINE has to leave with the
  // translation unit that provides it. Measured: --air-app + --ios-headless died
  // on _sk_menu_install_app / _sk_dock_bounce / _sk_clipboard_get_text /
  // _sk_display_usable_bounds, because every one of those seams is
  // `#ifdef ASC_USE_WINDOW` with a complete no-op stub in the #else branch.
  ok(/const windowDefines = cfg\.defines\.filter\(\(d\) => d === 'ASC_USE_WINDOW' \|\| d\.startsWith\('ASC_USE_WINDOW='\)\);/.test(ios)
    && /\[ios\] no window backend in this shape: dropped \$\{windowDefines\.join\(', '\)\}/.test(ios),
    'the non-windowed shapes must drop ASC_USE_WINDOW with window_glue.cc and report it, or the generated C links against symbols no object provides');
  {
    const baseArm = ios.slice(ios.indexOf('export function applyIosBaseArm'));
    ok(baseArm.indexOf('windowDefines') > 0 && baseArm.indexOf('windowDefines') < baseArm.indexOf('const wantsSkia'),
      'the drop must happen before the no-Skia early return: that path still compiles the generated C');
  }

  // ---- SDL bootstrap ----
  ok(/SDL_SetMainReady\(\);\s*\n#ifdef ASC_IOS/.test(glue),
    'SDL_SetMainReady() must precede SDL_Init (our host owns main)');
  ok(/SDL_SetHint\(SDL_HINT_NO_SIGNAL_HANDLERS, "1"\);/.test(glue) && /#ifdef ASC_IOS[\s\S]{0,600}SDL_HINT_NO_SIGNAL_HANDLERS/.test(glue),
    'iOS must disable SDL\'s SIGINT/SIGTERM -> SDL_QUIT translation explicitly, not via the environment');
  ok(/#define ASC_COCOA 1/.test(glue) && /#define ASC_COCOA 0/.test(glue),
    'iOS is Apple but not Cocoa: the AppKit blocks must stay behind ASC_COCOA');
  // A macro used before it is defined reads as 0, which silently dropped the
  // objc headers on macOS and broke every native window build (SEL unknown at the
  // NSWindow border shim). The definition must precede its first use.
  ok(glue.indexOf('#define ASC_COCOA 1') < glue.indexOf('#if ASC_COCOA'),
    'ASC_COCOA must be defined before its first #if use (else the objc headers vanish on macOS)');

  // ---- the UIKit host ----
  const windowBranch = entry.slice(entry.indexOf('#if defined(ASC_IOS_WINDOW)'), entry.indexOf('#else', entry.indexOf('#if defined(ASC_IOS_WINDOW)')));
  ok(windowBranch.length > 0 && !/makeKeyAndVisible/.test(windowBranch),
    'the windowed host must not make its own window key -- measured, it stole key and covered SDL\'s window');
  ok(/- \(void\)sceneDidBecomeActive:\(UIScene \*\)scene \{[\s\S]{0,600}g_window_started = YES;/.test(entry),
    'the program must start from -sceneDidBecomeActive: (starting in willConnectToSession kept the scene inactive)');
  ok(/static BOOL g_window_started = NO;/.test(entry),
    'a scene reconnect must not run the AS3 program a second time');

  // ---- the presenter ----
  ok(/win\.windowScene = activeScene;/.test(present) && /\[win makeKeyAndVisible\];/.test(present),
    'SDL builds its UIWindow with -initWithFrame:, so it must be re-parented onto the active scene and made key');
  ok(/\[\[NSRunLoop mainRunLoop\] runMode:NSDefaultRunLoopMode/.test(present),
    'the frame loop blocks the main thread, so the presenter must give the run loop a turn or CoreAnimation never commits');
  // Measured: contentsGravity alone BOTTOM-aligned a 440x956 frame inside a 402x874
  // layer, so the top 82 pt fell off the screen and a TextField drawn at y=40 never
  // appeared -- which read as "text does not render on iOS" while the text engine was
  // in fact fine (identical metrics to macOS, glyph ink in the canvas and the buffer).
  //
  // The frame is drawn into a SUBLAYER of the root view's layer, because the root layer's
  // bounds ARE the host view's size and writing them resizes the SDL window. Measured with
  // requestedDisplayResolution=high: a 1206x2622 frame's PIXEL size written as 1206x2622
  // points grew the window, SDL then reported a 3x larger logical size, do_resize rebuilt a
  // 3x larger surface from it and the next present grew it again -- 402 -> 1206 -> 3618 ->
  // 10854 points in three frames, while every touch coordinate was divided by a growing
  // factor (the probe round-tripped 1:1, the next tap answered stageX = 201/9). Even the
  // right size in points made the window's logical size drift between the frame a touch was
  // injected on and the frame it was pumped on, and the round trip answered 1.0011 instead
  // of 1.0 -- which is why the geometry lives on a layer of our own.
  //
  // The geometry itself must still be EXPLICIT: measured on an iPhone 17 Pro Max (a
  // 402x874pt frame in a 440x956pt host), gravity alone left the frame BOTTOM-aligned, the
  // top 82pt of the screen black. And it must be in POINTS (frame px / raster scale), with
  // contentsScale = that scale so the frame lands 1:1 on the device (a 1x frame magnified
  // 3x measures a peak edge contrast of 78 across 6 intermediate pixels, the native 3x
  // frame 231 across none).
  ok(/const CGFloat ptW = \(CGFloat\)w \/ \(CGFloat\)scale;/.test(present)
    && /const CGFloat ptH = \(CGFloat\)h \/ \(CGFloat\)scale;/.test(present)
    && /host->sub\.frame = CGRectMake\(0, 0, ptW, ptH\);/.test(present)
    && /host->sub\.contentsScale = \(CGFloat\)scale;/.test(present)
    && /host->sub\.contentsGravity = kCAGravityTopLeft;/.test(present)
    && /host->sub\.masksToBounds = NO;/.test(present),
    'the frame is placed by explicit geometry in POINTS (frame px / raster scale) on our own sublayer, with contentsScale = that scale');
  ok(/\[root\.layer addSublayer:host->sub\];/.test(present)
    && !/host->layer\.bounds\s*=/.test(present)
    && !/host->layer\.position\s*=/.test(present),
    'the presenter must never write the ROOT view layer\'s geometry -- its bounds ARE the host view\'s size (measured: 402 -> 1206 -> 3618 -> 10854 points, then a 1.0011 touch round trip)');
  ok(/void sk_ios_present_frame\(void \*host_, const void \*pixels, int w, int h, int rowBytes, double scale\)/.test(present)
    && /sk_ios_present_frame\(void\* host, const void\* pixels, int w, int h, int rowBytes, double scale\);/.test(glue),
    'the presenter takes the frame\'s raster scale -- in the definition AND in the glue\'s extern declaration');
  ok(/double pscale = c->scale;/.test(glue)
    && /sk_ios_present_frame\(c->ios_host, pixels, w, h, rowBytes, pscale\);/.test(glue),
    'the iOS presenter must take the recorded raster scale, not re-derive one at present time');
  ok(/if \(wl > 0 && pw == wpw && ph == wph\) \{/.test(glue)
    && /c->scale = \(double\)pw \/ \(double\)wl;/.test(glue)
    && /c->scale = \(w > 0 && pw > 0\) \? \(double\)pw \/ \(double\)w : 1\.0;/.test(glue),
    'the raster scale is recorded where the frame\'s pixel size is established -- a window-sized frame over the window\'s logical width, an own-buffer frame over the w it was built for');
  ok(/double scale = sk_window_device_scale\(c->win, &nw, &nh, npw, nph\);[\s\S]{0,240}c->scale = scale;/.test(glue),
    'a resize re-records the raster scale from the pair it just measured');
  // Measured on an iPhone 17 Pro Max with high: the window is the whole screen (440pt)
  // while the frame is still the descriptor size (402pt x 3.0 = 1206px), so dividing the
  // frame by SDL's logical width answered 2.741 and the stage was magnified 1.094x to
  // fill the screen (appBar title ink 372px vs 340px on the Simulator) instead of being
  // shown 1:1. The scale must come from where the frame was built, never from the window.
  ok(!/sk_window_device_scale\(c->win, &plw, &plh, w, h\)/.test(glue),
    'the presenter must not divide the frame by SDL\'s window logical size (that is the 1.094x stretch on a device whose stage is smaller than its screen)');
  ok(/host->sub\.masksToBounds = NO;/.test(present) && /root\.layer\.masksToBounds = NO;/.test(present)
    && !/\.masksToBounds = YES/.test(present),
    'the presenter must not clip: masksToBounds = YES with an oversized frame cropped the TOP of the stage');

  // ---- stage size: AIR's iOS stage IS the screen (G57) ----
  // Measured on an iPhone 17 Pro Max (screen 440x956pt) running a 402x874 descriptor:
  // the frame was pinned to the top-left corner and everything from x=402pt / y=874pt
  // on was black. SDL's window there is full-screen whatever size it is asked for, so
  // the only wrong number was the STAGE the frame is built for.
  ok(/int ios_screen_bounds\(double\* w, double\* h\) \{[\s\S]{0,300}UIScreen \*s = \[UIScreen mainScreen\];[\s\S]{0,200}CGSize size = s\.bounds\.size;[\s\S]{0,200}if \(size\.width <= 0 \|\| size\.height <= 0\) return 0;/.test(present),
    'the screen size comes from UIScreen.bounds in POINTS, and an empty/absent screen answers 0 (the descriptor then stays the fallback)');
  ok(/int sk_window_stage_size\(int\* w, int\* h\) \{[\s\S]{0,120}#if defined\(ASC_IOS\)[\s\S]{0,300}if \(!ios_screen_bounds\(&sw, &sh\)\) return 0;[\s\S]{0,300}#else[\s\S]{0,120}\(void\)w;[\s\S]{0,40}\(void\)h;[\s\S]{0,40}return 0;/.test(glue),
    'the glue answers the screen size on iOS only, and answers 0 WITHOUT touching the pair everywhere else');
  ok(/extern int sk_window_stage_size\(int\* w, int\* h\);/.test(runtime)
    && /static inline int as_window_initial_stage_size\(int\* w, int\* h\) \{\s*#ifdef ASC_USE_WINDOW\s*return sk_window_stage_size\(w, h\);\s*#else\s*\(void\)w; \(void\)h;\s*return 0;\s*#endif/.test(runtime),
    'the runtime helper is a no-op without the window backend (an offscreen build has no stage to size)');
  // Stage_showWindow calls it unconditionally, so the PURE-C block (ASC_USE_SKIA
  // undefined) needs its own stub: measured, without it every non-Skia example failed
  // to compile with "call to undeclared function 'as_window_initial_stage_size'".
  ok(/static inline int as_window_initial_stage_size\(int\* w, int\* h\) \{ \(void\)w; \(void\)h; return 0; \}/.test(runtime),
    'the pure-C runtime answers 0 for the stage-size query too -- the generated call is unconditional, so a missing stub breaks every non-Skia build');
  ok(/w->design_w = \(int\)width; w->design_h = \(int\)height;[\s\S]{0,4000}if \(as_window_initial_stage_size\(&ios_sw, &ios_sh\)\) \{ width = ios_sw; height = ios_sh; \}[\s\S]{0,200}w->lw = \(int\)width; w->lh = \(int\)height;/.test(emit),
    'the initial window takes the screen size AFTER design_w/h is recorded from the descriptor and BEFORE the client/stage size is derived');
  ok(!/as_window_initial_stage_size\(&ios_sw, &ios_sh\)\) \{[^}]*design_w/.test(emit)
    && !/as_window_initial_stage_size\(&ios_sw, &ios_sh\)\) \{[^}]*stage_w/.test(emit),
    'the override must change neither the design size nor stage_w directly -- a showAll stage still answers the descriptor and a noScale one is re-derived from w->lw/lh by ASC_window_apply_stage_size');

  // ---- device signing ----
  ok(/const cms = spawnSync\('security', \['cms', '-D', '-i', path\]/.test(ios),
    'the provisioning profile is read with `security cms -D` (plutil\'s JSON conversion rejects <date>/<data>)');
  ok(/const concrete = star >= 0 \? `\$\{prefix\}\.\$\{app\.bundleId\}` : prefix;/.test(ios)
    && /ent\['application-identifier'\] = concrete;/.test(ios),
    'the entitlement takes the profile\'s own AppID prefix (TeamIdentifier installed as 0xe8008015)');

  // ---- packaging ----
  ok(/export type Package = 'raw' \| 'xcode-project' \| 'android-project' \| 'web' \| 'app' \| 'dmg' \| 'exe' \| 'ipa';/.test(build),
    'ipa must be a first-class package');
  ok(/'raw', 'xcode-project', 'android-project', 'web', 'app', 'dmg', 'exe', 'ipa'/.test(index),
    '--package ipa must pass the CLI validation list');
  ok(/`--package \$\{iosPkg\} is not supported with --target ios \(supported: raw, ipa\)`/.test(index),
    'an unsupported --package with --target ios must fail instead of being silently ignored');
  ok(/'--package ipa needs --ios-device/.test(index),
    'an .ipa is a device archive: the Simulator case must say so');
  ok(/mkdirSync\(join\(stage, 'Payload'\), \{ recursive: true \}\);/.test(ios)
    && /spawnSync\('zip', \['-r', '-X', '-y', '-q', resolve\(ipaPath\), 'Payload'\], \{ encoding: 'utf8', cwd: stage \}\);/.test(ios),
    'the .ipa must be the Payload/<name>.app layout, zipped with -X (no AppleDouble) and an absolute output path');

  return fails;
}

registerGroup('unit: ios/Target', checkIos);
