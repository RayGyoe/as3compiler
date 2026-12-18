# examples/ios — iOS window-arm probe (阶段四百八十八)

A probe, not an assertion suite: everything it reports (stage size, presented
frames, dispatched touches, capability answers) can only be observed on an iOS
Simulator or a device, and the example suite has neither. The suite therefore
only **compiles and links it on the host**; the iOS build layer itself is pinned
in `test/unit/ios.ts`, and the measured runs are below.

## Build + run

```bash
# Simulator, windowed (the app stays alive; pixels on screen)
node src/index.ts --air-app examples/ios/app.xml --main-class Main \
  --target ios --ios-window -o temp/ios-win

# Simulator, headless (console output + exit code, for automated assertions)
node src/index.ts examples/multitouch-caps.as --target ios --ios-headless -o temp/ios-headless --run

# A paired iPhone (development signing: profile + entitlements + identity)
node src/index.ts --air-app examples/ios/app.xml --main-class Main \
  --target ios --ios-device --ios-window -o temp/ios-dev-win

# Device archive (Payload/<name>.app); development-signed, not distributable
node src/index.ts examples/multitouch-caps.as --target ios --ios-device --ios-headless \
  --package ipa -o temp/ios-ipa
```

`--ios-headless` and `--ios-window` are mutually exclusive; `--package` with
`--target ios` accepts only `raw` (default) and `ipa` (`ipa` needs `--ios-device`).

## Measured

Simulator (iPhone 17 Pro Max simulator, 402×874 window, stage 300×200):

```
iosprobe: stage 300x200
iosprobe: caps maxTouchPoints=0 supportsTouchEvents=false touchscreenType=none
iosprobe: frames ok
```

A screenshot shows the white stage with the green rectangle (moving, because the
probe redraws every frame), with correct colours.

Touch, through the real SDL queue (`Stage.dispatchTouch` → `sk_touch_inject` →
`SDL_PushEvent`), on `examples/touch`:

```
touchBegin id=7 primary=true  stage=29.85,44.78 pressure=0.5
touchMove  id=7 primary=true  stage=37.31,52.24 pressure=0.6
touchEnd   id=7 primary=true  pressure=0
touchBegin id=9 primary=true  stage=89.55,22.39
touchBegin id=11 primary=false stage=149.25,111.94
touchEnd   id=11 primary=false
touchEnd   id=9 primary=true
```

Device (iPhone 17 Pro Max, iOS 27.3): installed with `devicectl`, launched,
`iosframe: stage 300x200` + `iosframe: frames ok` on the console, process stays
alive, screen visually confirmed.

## Not covered

* **Real-device touch** needs XCUITest — neither `simctl` nor `devicectl` can
  inject touches, and `devicectl` has no screenshot channel either (the device
  result above was confirmed by eye).
* **AIR end-to-end**: macOS has no touchscreen and `adl` does not dispatch
  `TouchEvent`, so the touch semantics here are documentation-calibrated.
* `Multitouch.maxTouchPoints` answers `0` on every non-Windows backend: SDL2 has
  no hardware maximum-touch-point query.
