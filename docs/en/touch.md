# Touch input and gesture class shapes: measured contract and implementation

> This page answers one question: **how does multi-touch input actually flow in an AOT build** —
> native SDL finger events, browser DOM touch, what the capability surface answers, and why the
> three gesture event classes are **shape only**.
>
> The contract has two halves. **What can be measured** was measured with real injection / real
> DOM events: native pushes a synthetic `SDL_TouchFingerEvent` through `SDL_PushEvent` so it
> really traverses the event pump, and web dispatches page-script `TouchEvent`s on `#canvas`
> that enter the same C callback through Emscripten's registered listeners. **What cannot be
> measured** is labelled as unmeasured: this macOS machine has no touchscreen and `adl`
> dispatches no `TouchEvent`, so the AIR baseline is calibrated from the airsdk.dev reference
> plus the pre-existing class shapes.
>
> In one sentence: **in `MultitouchInputMode.TOUCH_POINT` the native and web arms share one
> generated dispatcher with identical field semantics; AIR's default `gesture` mode dispatches
> nothing, because this backend recognises no gestures.**

---

## 1. Scope and stages

| Milestone | Stage | Version | What landed |
|---|---|---|---|
| M1 | four hundred and eighty-three | v0.4.465 | native dispatch: `SDL_FINGERDOWN/MOTION/UP` → `TouchEvent` |
| M2 | four hundred and eighty-four | v0.4.466 | truthful capability surface + AIR contract completion |
| M3 | four hundred and eighty-five | v0.4.467 | web arm: DOM touch → the same dispatch entry |
| M4 | four hundred and eighty-six | v0.4.468 | the three gesture events + `GesturePhase`: **shapes only** |

**Explicitly not done**: gesture recognition and dispatch, touch-to-mouse mapping
(`Multitouch.mapTouchToMouse`), `TOUCH_OVER`/`TOUCH_OUT`/`TOUCH_ROLL_OVER`/`TOUCH_ROLL_OUT`/
`TOUCH_TAP` dispatch, `InteractiveObject.startTouchDrag`/`stopTouchDrag`, proximity events, and
setting `isTouchPointCanceled`.

## 2. The dispatch path

```
SDL_FINGERDOWN / SDL_FINGERMOTION / SDL_FINGERUP          (vendor/window_glue.cc)
  → sk_touch_cb(win, finger, x, y, pressure, is_primary, mod, type)
  → ASC_window_on_touch                                    (src/emit.ts, plants the frame buffer)
  → ASC_stage_dispatch_touch
       inputMode gate → hit test → stage fallback → local conversion → build TouchEvent → bubble
```

| Point | Why |
|---|---|
| The window id comes from `e.tfinger.windowID` | Without it the id defaults to 0 and a **secondary window's touches land on the main one** |
| SDL finger coordinates are **normalised** 0..1 and scaled by the logical window size | Skip it and every contact piles into the top-left corner |
| One primary latch per window: the first finger down owns `isPrimaryTouchPoint` until it lifts | Otherwise every finger reports itself as primary |
| The latch uses an **explicit flag**, not an id sentinel | An `SDL_FingerID` of 0 is a **legal id**; treating `== 0` as "nobody is down" makes the second finger primary too (a real defect fixed in M3) |
| `stageX`/`stageY` are read-only getters, so the dispatcher's stage point lives in private `_stageX`/`_stageY` | AIR rejects assigning them; a public field would silently accept the write |
| The private slots default to `NaN` | A user-constructed event keeps the measured rule (`stageX` is `NaN` while `localX` is `NaN`, else `0.0`); only events **we** dispatched carry a real stage point |
| `Stage.dispatchTouch` → `sk_touch_inject` → `SDL_PushEvent` | The injection goes through the **real SDL queue**, not a direct-dispatch shortcut — which is what makes both halves verifiable without touch hardware |
| The touch callback is a peer of mouse/wheel/key/frame/resize/close and **also plants the frame buffer** | It is the eighth native entry that can re-enter AS3; a throw inside a listener must unwind to the frame |

**Frame-entry plant count 7 → 8** (`test/unit/reflect.ts` / `setjmp.ts` / `stacktrace.ts` updated
accordingly).

## 3. The `Multitouch.inputMode` gate

| Mode | This backend |
|---|---|
| `gesture` (**AIR's documented default**) | **dispatches nothing**: AIR dispatches `GestureEvent` there, and this backend recognises no gestures; fabricating `TouchEvent`s would be a silent wrong semantic |
| `touchPoint` | dispatches `touchBegin` / `touchMove` / `touchEnd` |
| `none` | dispatches nothing |

An application must set `Multitouch.inputMode = MultitouchInputMode.TOUCH_POINT` explicitly.

## 4. Field semantics

| Field | native (SDL) | web (DOM) | Note |
|---|---|---|---|
| `touchPointID` | `SDL_FingerID` | DOM `identifier` | never seen again after the finger lifts |
| `isPrimaryTouchPoint` | per-window latch | same rule (explicit flag) | the first finger down owns it for life |
| `localX` / `localY` | window point → target-local | `targetX`/`targetY` → same conversion | converted against the hit target |
| `stageX` / `stageY` | real stage point (private slots) | same | ~`1e-6` float32 round-trip error (SDL finger coordinates are float32 normalised values) |
| `sizeX` / `sizeY` | always `0.0` | always `0.0` | `SDL_TouchFingerEvent` has no contact-area field; the DOM arm does not read `radiusX/Y` either |
| `pressure` | SDL `tfinger.pressure` | always `1.0` | Emscripten's touch struct has **no `force`**; AIR documents `1.0` when the device cannot measure pressure |
| `relatedObject` | always `NULL` | always `NULL` | per-contact `TOUCH_OVER/OUT/ROLL_*` tracking is not implemented |
| `ctrlKey`/`altKey`/`shiftKey`/`commandKey` | `SK_MOD_*` (1/2/4/8) | same layout | the browser's Meta reports `commandKey` only and does **not** also set `ctrlKey` (AIR's `ctrlKey` rule is platform-dependent and a web build cannot know whether the host is macOS) |
| `controlKey` | always `false` | always `false` | AIR's `ctrlKey`/`controlKey` split is unmeasured here |
| `touchIntent` | `"unknown"` | `"unknown"` | documentation-calibrated, not measured (the AIR page does not print `UNKNOWN`'s literal) |
| `isTouchPointCanceled` | never set | never set | `touchcancel` maps to `touchEnd`, but the field is not set true |

## 5. The capability surface (M2)

| Item | Contract | Measured here (macOS arm64, `SDL_GetNumTouchDevices()==0`) |
|---|---|---|
| `Multitouch.inputMode` default | AIR documents `gesture` (not `none`) | `default=gesture` |
| `maxTouchPoints` | `int`; `SM_MAXIMUMTOUCHES` on Windows, `navigator.maxTouchPoints` in a browser, and **`0` plus a one-time note when SDL2 cannot measure a hardware maximum** (never a guessed number) | `0` |
| `supportsTouchEvents` | whether the environment can deliver touch (true when a touch device exists); **the iOS window arm answers `true` from the platform** (SDL's UIKit driver registers its touch device only when the window is created, so a device-list answer made an init-time capability check miss touch; measured on device: `true` from program start) | `false` |
| `supportsGestureEvents` | always `false` (AIR documents `true` on macOS ⇒ a **deliberate, registered difference**: a capability flag reporting `true` turns `if` into a silent no-op) | `false` |
| `supportedGestures` | `null`, AIR's documented value for an environment with no gestures | `null` |
| `Capabilities.touchscreenType` | only `SDL_TOUCH_DEVICE_DIRECT` answers `"finger"`; trackpads (`INDIRECT_*`) answer `"none"`; SDL2 cannot tell pen from finger, so `"stylus"` is **never** reported; **the iOS window arm answers `"finger"` from the platform** (same reason) | `"none"` |
| `new Multitouch()` | the class is not instantiable ⇒ throws `Error #2012` | throws `#2012` |
| `Multitouch.mapTouchToMouse` | **deliberately absent**: the property is not provided until the mapping exists — a flag that cannot be honoured is worse than no flag | does not exist |
| `flash.events.TouchEventIntent` | `ERASER="eraser"` / `PEN="pen"` / `UNKNOWN="unknown"` (`final` constant class) | — |

## 6. The web arm (M3)

`vendor/web_glue.cc` registers `touchstart`/`touchmove`/`touchend`/`touchcancel` on `#canvas` and
converts them into **exactly the native callback signature** (window id always 0), so the
generated dispatcher (gate, hit test, stage fallback, construction, bubbling) is **unchanged**.

- Only `isChanged` contacts are dispatched: Emscripten's list holds **all** active contacts, and
  not filtering would dispatch duplicates.
- Coordinates come from `targetX`/`targetY` (CSS pixels relative to the canvas, the same
  convention as the mouse callback).
- The callback returns `EM_FALSE` (`preventDefault`): otherwise the page **also synthesizes a set
  of mouse events** for the same contact, and this backend has no touch-to-mouse mapping — that
  would be a second, invented input source.
- `touchcancel` → `touchEnd`.
- There is **no SDL queue** in a browser, so the injection seam `sk_touch_inject` returns `-1`
  (honest, not silently successful).
- M2 also fixed M1's link regression: M1 only touched `window_glue.cc`, while the generated C
  registers the touch callback **unconditionally** under both window backends ⇒ every web build
  failed with `wasm-ld: undefined symbol: sk_touch_set_cb / sk_touch_inject`.

**How the web run was verified, stated honestly**: the measurement used page-script `TouchEvent`s
dispatched on `#canvas`, **not** CDP `Input.dispatchTouchEvent` browser-level input injection —
page script is what the available tooling exposes. From the listener inward both paths are
identical; the difference is only whether the event is `isTrusted`.

## 7. Gesture class shapes (M4)

**Shapes only — no dispatch, no recognition** (the same standing `TouchEvent` had before M1: only
user code ever constructs one).

| Class | Extends | Constructor | Own read-only accessors | Constants |
|---|---|---|---|---|
| `GestureEvent` | `Event` | 11 args `(type, bubbles=true, cancelable=false, phase=null, localX=0, localY=0, ctrlKey, altKey, shiftKey, commandKey, controlKey)` | `stageX` / `stageY` (derived) | `GESTURE_TWO_FINGER_TAP` |
| `TransformGestureEvent` | `GestureEvent` | 17 args (…`scaleX=1.0`, `scaleY=1.0`, `rotation=0`, `offsetX=0`, `offsetY=0`, the five modifiers, `velocity=0`) | — | `GESTURE_DIRECTIONAL_TAP` / `GESTURE_PAN` / `GESTURE_ROTATE` / `GESTURE_SWIPE` / `GESTURE_ZOOM` |
| `PressAndTapGestureEvent` | `GestureEvent` | 13 args (…`tapLocalX=0`, `tapLocalY=0`, the five modifiers) | `tapStageX` / `tapStageY` (derived) | `GESTURE_PRESS_AND_TAP` |
| `GesturePhase` | `Object` | — | — | `ALL` / `BEGIN` / `END` / `UPDATE` |

- Every member was taken item by item from the airsdk.dev class references; **AIR has no
  `PressAndHoldGestureEvent`** (that reference page 404s). The real class is
  `PressAndTapGestureEvent` (`TouchEventIntent` already landed in M2).
- `updateAfterEvent()` is a rendering hint and this runtime paints from its own frame loop ⇒ a
  no-op, the same contract the pointer/keyboard events use.
- `phase` is a GC string stored into a class slot ⇒ it **takes the write barrier**.
- **Not modelled (registered)**: `clone()`'s subclass return type and `toString()`'s AIR string —
  a gesture event's `toString()` has never been measured here, and inventing one would be a guessed
  AIR behaviour ⇒ the three classes inherit `Event.clone()` / `Event.toString()`.
- Derived `stageX`/`stageY`/`tapStageX`/`tapStageY` follow the rule measured on `TouchEvent`
  (`NaN` while `local*` is `NaN`, else `0.0`); **unmeasured for gesture events**.
- A shape existing is not a capability existing: `supportsGestureEvents` stays `false`,
  `supportedGestures` still answers `null`, and **no gesture class appears in any dispatcher body**.

## 8. Reproducing

```sh
# native: compile + link (a windowed example cannot run headless; the verdict is the run output)
node src/index.ts --air-app examples/touch/app.xml --main-class Main \
  --target native -o temp/touch && ./temp/touch

# capability surface (headless, 14 assertions)
node src/index.ts examples/multitouch-caps.as --run

# gesture class shapes (headless, 29 assertions)
node src/index.ts examples/gesture-shapes.as --run

# web: emcc 3.1.44
node src/index.ts --air-app examples/touch-web/app.xml --main-class Main \
  --target wasm --package web -o temp/touchweb
```

Pins: `test/unit/touch.ts` (`unit: touch/Dispatch`, 63) and `test/unit/gesture.ts`
(`unit: gesture/Shapes`, 24).

## 9. Measurements

native (macOS arm64, 300×200 window, seven injected events):

```
touchprobe: start inputMode=touchPoint default=gesture
touchprobe: caps maxTouchPoints=0 supportsTouchEvents=false supportsGestureEvents=false supportedGestures=null touchscreenType=none
touchBegin id=7  primary=true  stage=40.000002,60.000002 pressure=0.5
touchMove  id=7  primary=true  stage=50.000001,69.999999 pressure=0.6
touchEnd   id=7  primary=true  stage=50.000001,69.999999 pressure=0
touchBegin id=9  primary=true  stage=120.000002,30.000001 pressure=0.4
touchBegin id=11 primary=false stage=200.000006,150      pressure=0.3
touchEnd   id=11 primary=false stage=200.000006,150      pressure=0
touchEnd   id=9  primary=true  stage=120.000002,30.000001 pressure=0
touchprobe: events=7 / OK
```

web (emcc 3.1.44 + a managed browser; canvas CSS box 1534×834, stage 300×200 `showAll` ⇒ 4.17×
scale; that headless browser reports `navigator.maxTouchPoints == 0`, so the capability surface
honestly answers "none"):

```
touchweb: ready caps maxTouchPoints=0 supportsTouchEvents=false touchscreenType=none stage=300x200
touchweb: touchBegin id=7  primary=true  stage=9.59232613908873,14.388489208633093 pressure=1
touchweb: touchMove  id=7  primary=true  stage=11.990407673860911,16.786570743405274 pressure=1
touchweb: touchEnd   id=7  primary=true  stage=11.990407673860911,16.786570743405274 pressure=1
touchweb: touchBegin id=9  primary=true  stage=28.776978417266186,7.194244604316546 pressure=1
touchweb: touchBegin id=11 primary=false stage=47.961630695443645,35.97122302158274 pressure=1
touchweb: touchEnd   id=11 primary=false stage=47.961630695443645,35.97122302158274 pressure=1
touchweb: touchEnd   id=9  primary=true  stage=28.776978417266186,7.194244604316546 pressure=1
touchweb: events=7 / touchweb: OK
```

`targetX 40 → stageX 9.59` is exactly `showAll`'s 4.17× scale, which shows the window→stage
conversion runs through the same generated path.

## 10. Known gaps

- **AIR end-to-end is unmeasured** (no touchscreen on this machine, `adl` dispatches no
  `TouchEvent`); the contract is calibrated from the airsdk.dev reference plus the pre-existing
  class shapes, which is why touch is **not** in `TODO.md`'s `### 遗留待开发` (per §1.5 a legacy
  gap requires an `adl` measurement).
- Gesture recognition and dispatch are not done; the gesture `clone()`/`toString()` shapes are not
  modelled.
- `mapTouchToMouse` is absent; `TOUCH_OVER/OUT/ROLL_OVER/ROLL_OUT/TAP`, `startTouchDrag` and
  proximity are not done; `isTouchPointCanceled` is never set; `sizeX`/`sizeY`/`relatedObject`/
  `controlKey` stay at their defaults.
- **Web builds are not in the automatic suite** (the suite has no emcc); the web arm rests on
  structural pins plus the manual run in §9.
- The Windows `SM_MAXIMUMTOUCHES` branch was not compiled locally (Windows CI covers it).
