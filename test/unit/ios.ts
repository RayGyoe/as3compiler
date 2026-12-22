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
  ok(/host->layer\.bounds = CGRectMake\(0, 0, \(CGFloat\)w, \(CGFloat\)h\);/.test(present)
    && /host->layer\.position = CGPointMake\(\(CGFloat\)w \/ 2\.0, \(CGFloat\)h \/ 2\.0\);/.test(present),
    'the frame must be placed by explicit layer geometry (bounds = frame size, top-left pinned to the view origin)');
  ok(/host->layer\.masksToBounds = NO;/.test(present) && !/host->layer\.masksToBounds = YES/.test(present),
    'the presenter must not clip its layer: masksToBounds = YES with an oversized frame cropped the TOP of the stage');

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
