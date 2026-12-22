# iOS target (`--target ios`)

Hands the generated C to `clang -target arm64-apple-ios[-simulator]`, wraps the result
in a `.app`, and can install + launch it on an iOS Simulator or a device. The target
only **translates and assembles**: compiling, linking, signing and installing all go
through the Xcode toolchain (`clang` / `codesign` / `simctl` / `devicectl`); this
project ships no iOS runtime of its own.

> Touch input is documented in `docs/en/touch.md`; this file covers the iOS assembly
> and what was measured.

## 1. Three host shapes

| Shape | Flag | Entry | Behaviour |
|---|---|---|---|
| UIKit host (default) | -- | `vendor/ios_entry.mm` | A real app: scene lifecycle + an on-screen text view; the process stays alive |
| Headless console | `--ios-headless` | `vendor/ios_entry.c` | The program runs and exits; output goes to the console for automated assertions |
| Window arm | `--ios-window` | `vendor/ios_entry.mm` + `ios_present.mm` | Links SDL2 + Skia (CPU raster), presents through its own CALayer host, dispatches `SDL_FINGER*` touch |

`--ios-headless` and `--ios-window` are mutually exclusive.

## 2. Dependency tree (outside the repo; a missing tree is a loud failure)

The window arm needs per-ABI static libraries at fixed paths under `../build-tools`:

* SDL2: `build-tools/sdl2-ios-sim-build` / `build-tools/sdl2-ios-device-build`
* Skia: `build-tools/skia-src/out/ios-arm64-sim` / `build-tools/skia-src/out/ios-arm64`

A missing tree **fails the build**; there is no fallback to the host's macOS archives.
Device and Simulator archives are different ABIs (`platform 2` vs `platform 7`), and
mixing them only fails at install time.

Both trees are built at **minos 16.0**, matching `-mios-version-min=16.0` in `src/ios.ts`;
otherwise ld warns about every archive member ("built for newer iOS version"). Two traps
when rebuilding:

* **The Simulator needs `-mios-simulator-version-min=16.0`.** Measured with clang: passing
  `-mios-version-min=16.0` on the `arm64-apple-ios-simulator` triple stamps `platform 2`
  (the device ABI) into the objects and the Simulator link fails outright. Only the device
  tree uses `-mios-version-min=16.0`.
* **The ICU data blob (`icudtl_dat.S`) goes through the asm tool**, which takes `asmflags`
  rather than `cflags`. With `extra_asmflags` missing from `args.gn` it is the single
  member of `libicu.a` / `libskunicode.a` left at 27.3 — and ld stays silent about it as
  long as that member is not pulled into the link.

Both Skia trees are built with `skia_enable_skottie` (so `--features lottie` works on iOS): the
window arm enumerates the `.a` files in the out directory, so `libskottie.a` / `libsksg.a` /
`libskresources.a` reach the link line with no change to `src/ios.ts`; the iOS include root is the
Skia source tree, so `modules/skottie/**` resolves directly and the 6 vendored headers the
macOS/web builds need are not required. Measurements and gaps: [`lottie.md`](lottie.md) §7.1 / §9.

The two non-windowed shapes (`--ios-headless` and the default UIKit text host) get their link
set sanitized by `applyIosBaseArm`: only the iOS Skia tree is linked, and only when the config
actually asks for Skia; the window backend (`window_glue.cc` / `SDL2`) and prebuilt objects are
dropped WITH a note. The window backend's DEFINE leaves with its translation unit: the
`ASC_USE_WINDOW=1` that `--air-app` pushes for a visible app is dropped and reported too, so the
runtime's `#ifdef ASC_USE_WINDOW` menu / Dock / clipboard / screen / touch seams take their
no-backend stubs and answer honestly instead of linking against symbols no object provides
(measured: `--air-app` + `--ios-headless` used to die on `_sk_menu_install_app` /
`_sk_dock_bounce` / `_sk_clipboard_get_text` / `_sk_display_usable_bounds`; it now builds and
runs -- `screens=1 bounds=0,0,0,0 visible=0x0 colorDepth=32`, and `System.setClipboard` reports
"not implemented by this build: Clipboard.setData"). A program that really needed a dropped
LIBRARY still fails at link with undefined symbols rather than producing a silently smaller
binary. Before the fix, `--manifest examples/lottie.build.json --target ios --ios-headless` died on
`ld: framework 'ApplicationServices' not found` (the manifest's macOS frameworks and
`vendor/skia/lib/macos-arm64` went straight into an iOS link); headless + a Skia manifest now
builds and runs.

The windowed arm (`applyIosWindowedArm`) owns three translation units (`skia_glue.cc` /
`window_glue.cc` / `ios_present.mm`), but a define must never outlive its translation unit:
when the build wants text (the source list already carries `skia_text_glue.cc`, or the defines
carry `ASC_HAVE_TEXT`) the arm keeps/inserts `vendor/skia_text_glue.cc` -- otherwise every
text-drawing iOS window app dies on `ld: symbol(s) not found` (`_sk_textlayout_*`). Both arms
also sanitize defines whose backend has no iOS tree: `ASC_HAVE_CURL` / `CURL_STATICLIB` are
dropped WITH a note (`[ios] no iOS curl tree: dropped ...`) -- left in place, the generated C
includes `<curl/curl.h>` and the build dies at compile time; dropped, `flash.net` takes the
runtime's honest "no backend" path (`as_http_perform` reports `AS_JOB_ERR_UNSUPPORTED`).
Measured: a windowed app that draws text and names `URLRequest` now builds and runs.

`Screen.safeArea` (AIR 50.0) answers the REAL UIKit `safeAreaInsets` in the iOS windowed arm:
`ios_safe_area_insets` in `vendor/ios_present.mm` reads them and the caller scales them into
`Screen`'s own space by the ratio between the window and the SDL display rectangle (measured on
an iPhone 16 Pro Simulator: `bounds=0,0,402,874` -> `safeArea=0,62,402,778`, i.e. a 62pt
Dynamic Island plus a 34pt home indicator). Every other platform has no cut-out and answers
`visibleBounds`, as AIR documents. The window is picked by AREA first, then scene activity,
then key-ness: the glue's own border-measuring window can be the key window, and SDL's window
stays hidden under our scene host (measured `hidden=1 key=0`) -- so hidden does not disqualify
and key does not decide alone; the first version skipped hidden windows and preferred key, and
measured as answering `bounds`.

`Screen.contentsScaleFactor` (AIR 50.0) and `Screen.mode` / `Screen.modes` (AIR 31.0) answer iOS's
**mobile** contract: the scale comes from UIKit's `UIScreen.scale` (measured `scale=3` on an iPhone
16 Pro Simulator), while `mode` and `modes` are `null` **together** and assigning `mode` has **no
effect** and does not throw (measured `mode=null modes=null / setter threw=false`). Both getters
read the SAME "does this backend support display modes" switch -- the first version gated only
`modes`, and SDL still answers a current display mode on iOS, which produced the half-null pair
`mode=402x874` next to `modes=null`; AIR never produces that combination, and it is fixed.
`flash.display.ScreenMode` is only ever produced by `mode` / `modes`; `new ScreenMode()`
**compiles** and throws AIR's own `ArgumentError #2012` (message exactly `Error #2012`) at run time,
while any argument is a **compile-time** error in both mxmlc and here.
`flash.events.SoftKeyboardEvent` (AIR 2.6) has the shape (three constants, a constructor with five
**all-required** parameters, read/write `relatedObject` and read-only `triggerType`) **and** AIR's
own `toString()` / `clone()` (the clone is a `SoftKeyboardEvent` that keeps the `relatedObject`
identity and `triggerType`); `InteractiveObject.needsSoftKeyboard` is read/write (default `false`),
and `requestSoftKeyboard()` honestly answers `false` and **does not fake focus** -- no backend in
this runtime raises a virtual keyboard, so **no `SoftKeyboardEvent` is dispatched**.

**This surface is now MEASURED against the AIR SDK 51.4.1 installed on this machine** (probes in
`temp/g54-air/`, 2026-12-22; the earlier "this machine has no AIR SDK" note was wrong). Measuring it
found and fixed seven divergences from AIR: (1) on a notched display `safeArea` is NOT
`visibleBounds` -- AIR moves BOTH the left and the top edge in by `NSScreen.safeAreaInsets.top` and
leaves right/bottom alone (a display without a cut-out still answers `visibleBounds`), while the
desktop arm used to alias `visibleBounds` unconditionally; (2) `ms.mode === ms.mode` is **true** in
AIR (it used to be rebuilt per read); (3) `getQualifiedClassName(mode)` is
`flash.display::ScreenMode` (it used to be the bare `ScreenMode`); (4) assigning `mode` neither
throws nor takes effect in AIR -- outside full-screen AND in full-screen (the reference's "throws
outside full-screen" wording did not hold here, and §2.4 makes adl the authority), while it used to
throw an `Error`; (5) `new ScreenMode()` is `ArgumentError #2012` with the message `Error #2012`
(it used to be an `Error` with an invented text); (6) `SoftKeyboardEvent.toString()` has its own
shape (it used to inherit `Event`'s); (7) `clone()` returns a `SoftKeyboardEvent` carrying both own
fields (it used to return an `Event`). **One item is still reference-only**: the mobile rule that
`mode` / `modes` are `null` together -- desktop `adl -profile mobileDevice` still reports the host
screens, so it cannot be measured that way. **Backend difference, recorded honestly**: `modes` comes
from SDL's enumeration (88 entries on this machine, including the current mode) while AIR
enumerates 60 and does NOT include the current mode; desktop `ScreenMode.width/height` are SDL's
numbers (points on macOS). The macOS `safeArea` rule was measured only for the
`safeAreaInsets.top`-only combination; other inset combinations are unmeasured.

## 3. Commands

```bash
# Simulator - window arm (app stays alive, pixels on screen)
node src/index.ts --air-app examples/ios/app.xml --main-class Main \
  --target ios --ios-window -o temp/ios-win

# Simulator - headless assertions
node src/index.ts examples/multitouch-caps.as --target ios --ios-headless -o temp/ios-headless --run

# A paired iPhone (development signing: profile + entitlements + identity)
node src/index.ts --air-app examples/ios/app.xml --main-class Main \
  --target ios --ios-device --ios-window -o temp/ios-dev-win

# Device archive (Payload/<name>.app)
node src/index.ts examples/multitouch-caps.as --target ios --ios-device --ios-headless \
  --package ipa -o temp/ios-ipa
```

With `--target ios`, `--package` accepts only `raw` (default) and `ipa`; `ipa` requires
`--ios-device`. Anything else is an **explicit error** rather than a silent no-op.

## 4. Why SDL's own `main` is not used

Measured: SDL's `main` (`libSDL2main.a`) runs `SDL_main` inside
`application:didFinishLaunching`; once the frame loop blocks there the app never becomes
active and the window never becomes key -- Skia pixels and the `CGImage` are correct and
the screen stays black (trace: `key=0`, an empty `UIApplication.windows`). So:

1. `vendor/ios_entry.mm` owns `main` and the scene host; **`libSDL2main.a` is not linked**;
2. the program starts from `-sceneDidBecomeActive:` (starting in `willConnectToSession`
   also leaves the window non-key, because the scene never reaches foreground-active);
3. the host does **not** `makeKeyAndVisible` its own window (measured: it stole key and
   covered SDL's window);
4. `SDL_SetMainReady()` precedes `SDL_Init`, or SDL refuses to initialise;
5. SDL builds its `UIWindow` with `-initWithFrame:`, which in a scene app is not attached
   to the active scene; `ios_present.mm` re-parents it onto the foreground-active
   `UIWindowScene` and then makes it key;
6. the frame loop owns the main thread, so `ios_present.mm` pumps the run loop once per
   frame -- otherwise CoreAnimation never commits.

SDL's SIGINT/SIGTERM -> `SDL_QUIT` translation is **explicitly disabled** on iOS
(`SDL_HINT_NO_SIGNAL_HANDLERS`), not left to an environment variable.

## 5. Presentation path

SDL's UIKit driver has no framebuffer path and its renderer never reaches the screen
(measured: `SDL_UpdateTexture` and `SDL_RenderCopy` both return 0, screen still black).
iOS therefore does **not** use the SDL renderer: Skia CPU raster -> copied pixels ->
premultiplied RGBA `CGImage` -> `CALayer.contents` (top-left, 1:1 pixels). The
copy is required: CoreAnimation may retain the image while Skia rewrites the same
surface on the next frame.

The frame is placed by **explicit geometry**, on a **sublayer of our own**: `sub.frame` takes the
frame's size **converted to points** (frame pixels / the raster scale) with its origin pinned to the
root view's origin, `masksToBounds` is `NO` and `sub.contentsScale` is that same raster scale, so the
frame's pixels land 1:1 on the device's -- **`contentsGravity` is not trusted**. Measured
(iPhone 16 Pro Simulator, a 440x956 frame inside a 402x874 layer): setting only
`kCAGravityTopLeft` + `masksToBounds = YES` **bottom-aligned** the image, so the top 82 pt
(frame height - layer height) fell off the screen entirely -- an app that only drew text at
y=40 looked exactly like "text does not render on iOS"; on a device, gravity alone bottom-aligns
too (the top 82 pt of the screen black). An oversized stage clips at the right/bottom edge (AIR's
behaviour) instead of at the top.

**Why a sublayer, and why the host view's geometry must never be written.** The presenter draws
through the **root view's own layer**, whose bounds ARE the host view's size: whatever is written
there grows the window. Measured with `requestedDisplayResolution=high`: writing a 1206x2622
frame's PIXEL size as 1206x2622 points grew the window, SDL then reported a 3x larger logical size,
`do_resize` rebuilt a 3x larger surface from it and the next present grew it again -- 402 -> 1206 ->
3618 -> 10854 points in three frames, while every touch coordinate was divided by a growing factor
(the probe round-tripped 1:1, the next tap answered `stageX = 201/9`). Even with the right size in
points, writing it every frame fights the layout SDL's UIKit backend owns: the window's logical
size drifted between the frame a touch was injected on and the frame it was pumped on, and the
round trip answered **1.0011** instead of 1.0. A sublayer has its own geometry and leaves the view
alone, so the round trip is exactly 1.0.

**Which raster scale (two kinds of frame).** `window_glue.cc` records `c->scale` where the frame's
pixel size is established: when the frame's pixel size **equals the window's own pixel size** (iOS +
`high`: the probe answers the window's pixels -- an iPhone 17 Pro Max, 1320x2868 for a 440x956pt
window -- while the w/h passed in are still the descriptor's 402x874) it is the frame pixels over
the **window's logical width**; otherwise the frame is the buffer the program built for its own
w x h logical size (the standard case: a 402x874px stage inside a 440x956 window) and `pw / w` is
its raster scale; a resize re-records it from `do_resize`'s own measured pair. It must **not** be
one rule for both: `frame pixels / window logical width` answers 0.914 in the standard case and
would stretch a 402px frame across 440pt, while `pw / w` answers 3.28 on a device under `high` and
the presenter then squeezes a 1320px frame into 1206 device pixels -- measured: every glyph edge
picks up intermediate pixels (2.79 on average, 1.64 on the Simulator).

**High resolution, measured**: without `requestedDisplayResolution` the window arm rasterises at
1 pt = 1 px (`as_window_device_scale` answers 1.0 without `ASC_DISPLAY_HIGH`) and CoreAnimation
magnifies the frame 3x -- on the Simulator the appBar title's edge peaks at a contrast of 78 across
6 intermediate pixels; with `high` the frame is native 3x and the same edge measures 231 across
**none**, with no `s3d_trace resize` at all. A device (iPhone 17 Pro Max) is native too: title edges
average 1.49 intermediate pixels (1.64 on the Simulator), peak 229, touch round trip 1.0, tour
PASS 11 checks. Omitting it is still AIR's standard (1x) behaviour; the sharpness difference is by
design.

**The stage takes its size from the SCREEN, not from the descriptor (G57).** An initial window's
logical size on iOS is `UIScreen.bounds` (points, current interface orientation): `ios_screen_bounds`
in `ios_present.mm` reads it and `sk_window_stage_size` in `window_glue.cc` rewrites the pair
**under `ASC_IOS` only** -- every other platform, and iOS when no screen can be read, answers 0 and
leaves the caller's pair untouched (the descriptor's width/height stay the DESIGN size and the
fallback). The web glue provides the same symbol and answers 0 (the canvas is the stage there), and
so does the pure-C runtime: the generated `Stage_showWindow` calls it unconditionally, so a missing
stub breaks every non-Skia example (measured).

Measured on an iPhone 17 Pro Max (440x956 screen) running a 402x874 descriptor: before, the frame
was pinned to the top-left corner at 402x874 and everything from x=402pt / y=874pt on was black;
after, `stage 440x956` equals the screen, and BOTH resolution modes screenshot with **0/40 black**
samples along the right and bottom edges, touch round trip 1.0. **The stage's coordinate space is
still the `scaleMode`'s business**: a noScale stage IS the screen (1:1), a showAll stage keeps the
descriptor design size and scales its content by `min(lw/dw, lh/dh)` -- neither shows bars any more.

## 6. Signing and `.ipa`

* Simulator: ad-hoc signature.
* Device: reads `~/Library/Developer/Xcode/UserData/Provisioning Profiles` and
  `~/Library/MobileDevice/Provisioning Profiles`, decodes the profile with `security cms -D`
  (`plutil`'s JSON conversion rejects `<date>`/`<data>`), and requires an unexpired
  profile that covers the bundle id, contains the device UDID, and whose certificate has
  a private key on this machine. The `application-identifier` entitlement takes the
  **profile's own AppID prefix** (using TeamIdentifier installs as `0xe8008015`).
* `--package ipa`: stages the signed `.app` as `Payload/<name>.app` and zips it with
  `zip -r -X -y` (`ditto -c -k` writes the bundle's extended attributes as `._*`
  AppleDouble entries inside `Payload`). This is the **archive layout** only and stays
  development-signed; distribution signing (App Store / TestFlight) is out of scope.

## 7. Measured

* Simulator (402x874 window, stage 300x200): `iosprobe: stage 300x200` / `frames ok`;
  the screenshot shows the white stage and the green rectangle with correct colours
  (no R/B swap).
* Touch (`examples/touch`, through the real SDL queue): seven begin/move/end events with
  correct two-finger primary latching; `Multitouch.maxTouchPoints` truthfully answers `0`
  (SDL2 has no hardware maximum query).
* Device (iPhone 17 Pro Max / iOS 27.3): `devicectl` install + `--console` launch,
  `iosframe: stage 300x200` / `frames ok`, the process stays alive, screen confirmed by
  screenshot (below).
* Device screenshot: `devicectl device capture screenshot --destination <png>` (measured
  1320x2868 on an iPhone 17 Pro Max) -- white stage plus the green rectangle, matching
  the Simulator.
* Device touch (driven by XCUITest; the probe and project live in `temp/ios-touch/`,
  machine specific and not tracked): after the runner `launch()`es the app, three single
  taps, one drag and one two-finger tap ALL arrive:
  * taps: `touchBegin`/`touchEnd` report `stageX`/`stageY` 1:1 with the screen point (the
    probe's stage is 440x956 to match the window; the ~1e-6 error comes from SDL's
    normalised coordinates times the window size);
  * drag: `touchBegin`(40,100) + 21 `touchMove`s (x monotonic 53 -> 260, y constant 100)
    + `touchEnd`(260,100);
  * two-finger tap: two finger ids, the one that lands first reports
    `isPrimaryTouchPoint=true` and the second `false`, and each end reports its own;
  * `pressure` is always 0 (`SDL_TouchFingerEvent` carries none).
* **`Multitouch.mapTouchToMouse` (AIR 3)**: `true` by default, exactly as in AIR -- a touch
  dispatches a `TouchEvent` **and** a mapped mouse event. SDL performs that mapping itself
  (`src/events/SDL_touch.c`, those events carry `mouseID == SDL_TOUCH_MOUSEID`), so the
  property is a **filter on that id**: set to `false`, the mapped motion / down / up are
  dropped while a **real mouse is unaffected** (its id is a device id, not
  `SDL_TOUCH_MOUSEID`). Measured with the XCUITest real-finger arm of
  `ui-demo/ios-touch-demo`: before the switch, one real tap fired a control **twice** (a
  button's `clicks=2`, a checkbox toggled twice and landed back where it started); after it,
  `clicks=1` / `cbA=true` and that arm passes **31 checks**. Synthetic touch
  (`Stage.dispatchTouch`) pushes finger events only, so it **cannot** see the difference.
* Capability face (device): under `ASC_IOS`, `vendor/window_glue.cc` answers
  `supportsTouchEvents = true` / `touchscreenType = "finger"` **from the platform** --
  SDL's UIKit driver registers its touch device only when the window is created, so a
  device-list answer made an init-time capability check miss touch (before the fix the
  device answered `false` / `"none"` at start and only became correct from frame 5; after
  it, the answer is right from program start). `maxTouchPoints` still truthfully answers
  `0`; the non-window shapes do not contain `window_glue.cc` and still answer "no touch".

## 8. Known gaps

* **XCUITest has to `launch()` the app itself**: `activate()` on a process started by
  `devicectl device process launch` cannot find the accessibility main window
  (`Error getting main window kAXErrorServerNotFound`); only a runner `launch()` can drive
  it (the cost is that the `--console` stream ends with the old process, so evidence is
  pulled back from `<container>/Documents` instead).
* **Touch dispatch is hit-tested**: only a point that lands on a display object dispatches
  `TouchEvent` (same rule as AIR), so a probe whose only shape is a moving box dispatches
  nothing for taps outside that box -- that is not a lost event.
* ~~**The stage takes its size from the descriptor, not from the screen**~~: **fixed (end of §5)**
  -- an initial window's logical size on iOS is `UIScreen.bounds`, so a noScale stage IS the screen;
  a showAll stage still keeps the descriptor design size (AIR's behaviour).
* **Transparent windows**: iOS has no Cocoa layer-hosting, so a transparent window is
  not supported (explicitly unavailable, never silently degraded).
* AppKit menus / native drag are unavailable; window borders are always 0; the backing
  scale comes from SDL queries.
* AIR end-to-end is unmeasured (no touchscreen on this machine; `adl` does not dispatch
  `TouchEvent`).
