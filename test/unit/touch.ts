// Unit checks: multi-touch dispatch (阶段四百八十三 M1) and the capability
// surface (阶段四百八十四 M2).
//
// examples/touch pins the RUNTIME half -- seven injected finger events, the primary
// latch and the inputMode gate, all through the real SDL pump. What an example cannot
// assert is the wiring that only breaks at link time or as a silent semantic hole:
//
//   * the glue must convert SDL's NORMALIZED finger coordinates (0..1) to window
//     points; skipping it puts every touch in the top-left corner;
//   * the pump must resolve the window id from e.tfinger.windowID -- without that
//     branch the id defaults to 0 and a secondary window's touches land on the main one;
//   * the primary latch must live per window and release on the primary finger's lift;
//     without it every finger reports isPrimaryTouchPoint = true;
//   * the dispatcher must stay silent unless Multitouch.inputMode is TOUCH_POINT. AIR's
//     default is gesture (it dispatches GestureEvent) and this backend implements no
//     gesture recognition, so inventing TouchEvents there would be a silent wrong
//     semantic rather than a missing feature;
//   * stageX/stageY are READ-ONLY getters, so the dispatcher's stage point needs the
//     private _stageX/_stageY slots AND the NaN default that keeps a user-constructed
//     event's measured behaviour (NaN while localX is NaN, else 0.0);
//   * Stage.dispatchTouch must route through sk_touch_inject instead of dispatching
//     directly -- that is what makes the glue half verifiable without touch hardware.
//
//   node --test --test-name-pattern='touch/' test/unit/*.ts

import { join } from 'node:path';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { registerGroup, root, readNorm } from '../harness.ts';

const SRC = `
package {
  import flash.events.TouchEvent;
  import flash.system.Capabilities;
  import flash.ui.Multitouch;
  public class Probe {
    public function Probe() {
      Multitouch.inputMode = "touchPoint";
      var e:TouchEvent = new TouchEvent(TouchEvent.TOUCH_BEGIN);
      trace(e.type + e.touchPointID + e.stageX);
      trace(Multitouch.maxTouchPoints + Multitouch.supportsTouchEvents
            + Multitouch.supportsGestureEvents + Multitouch.supportedGestures
            + Capabilities.touchscreenType);
    }
  }
}
`;

export function checkTouch(): string[] {
  const fails: string[] = [];
  const ok = (cond: boolean, label: string): void => {
    if (cond) { console.log(`PASS  [touch] ${label}`); } else { fails.push(label); console.log(`FAIL  [touch] ${label}`); }
  };

  const glue = readNorm(join(root, 'vendor', 'window_glue.cc'));
  const emitSrc = readNorm(join(root, 'src', 'emit.ts'));
  const symbolsSrc = readNorm(join(root, 'src', 'symbols.ts'));
  const runtimeSrc = readNorm(join(root, 'src', 'runtime.ts'));
  // Assert on what the emitter WRITES OUT, not on comments quoting both forms.
  const emitted = [...emitSrc.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');

  // ---- the glue transport ----
  ok(/typedef void \(\*sk_touch_cb\)\(int win, int finger, double x, double y, double pressure,\s*int is_primary, int mod, const char\* type\);/.test(glue),
    'sk_touch_cb must carry win/finger/x/y/pressure/is_primary/mod/type');
  ok(/static sk_touch_cb g_on_touch = NULL;/.test(glue) && /void sk_touch_set_cb\(sk_touch_cb cb\)/.test(glue),
    'the touch callback must be a process-wide slot with a setter');
  ok(/case SDL_FINGERDOWN:\s*case SDL_FINGERMOTION:\s*case SDL_FINGERUP:/.test(glue),
    'the pump must handle all three finger phases');
  ok(/e\.type == SDL_FINGERDOWN \|\| e\.type == SDL_FINGERMOTION \|\| e\.type == SDL_FINGERUP \? e\.tfinger\.windowID/.test(glue),
    'the window id must be resolved from e.tfinger.windowID (else it defaults to 0)');
  ok(/\(double\)e\.tfinger\.x \* \(double\)lw/.test(glue) && /\(double\)e\.tfinger\.y \* \(double\)lh/.test(glue),
    'SDL reports NORMALIZED finger coordinates; the pump must scale them to window points');
  ok(/if \(!c->touch_has_primary\) \{ c->touch_primary = fid; c->touch_has_primary = 1; primary = 1; \}/.test(glue),
    'the first finger down must take the primary role');
  ok(/if \(e\.type == SDL_FINGERUP && primary\) c->touch_has_primary = 0;/.test(glue),
    'the primary role must be released when the primary finger lifts');
  ok(/primary = \(c->touch_has_primary && fid == c->touch_primary\) \? 1 : 0;/.test(glue),
    'a finger that is not the primary one must report isPrimaryTouchPoint = false');
  ok(/int sk_touch_inject\(int win, int finger, double x, double y, double pressure, const char\* type\)/.test(glue)
    && /SDL_PushEvent\(&e\)/.test(glue),
    'the injection seam must push a real SDL_TouchFingerEvent through SDL_PushEvent');
  ok(/e\.tfinger\.x = \(lw > 0\) \? \(float\)\(x \/ \(double\)lw\) : 0\.0f;/.test(glue),
    'the seam must normalise window points back into SDL 0..1 coordinates');

  // ---- the emitter ----
  ok(/static void ASC_window_on_touch\(int id, int finger, double x, double y, double pressure, int is_primary, int mod, const char\* type\);/.test(emitted),
    'ASC_window_on_touch must be forward-declared (claim_main calls it before its definition)');
  ok(/if \(strcmp\(ASC_multitouch_input_mode, "touchPoint"\) != 0\) return;/.test(emitted),
    'touch must be dispatched ONLY in MultitouchInputMode.TOUCH_POINT');
  ok(/evt->_stageX = x; evt->_stageY = y;/.test(emitted),
    'the dispatcher must write the stage point into the private slots');
  ok(/if \(target == NULL\) target = _this;/.test(emitted) && /TouchEvent\* evt = TouchEvent_new\(/.test(emitted),
    'a miss must fall back to the stage (AIR dispatches stage touch events regardless)');
  ok(/if \(w != NULL && w->stage == \(Stage\*\)_this\) \{ as_touch_inject\(/.test(emitted),
    'Stage.dispatchTouch must inject through the glue, not dispatch directly');
  ok(/o->_stageX = NAN; o->_stageY = NAN;/.test(emitted),
    'the private stage slots must default to NaN so a user-constructed event keeps its measured getter');
  ok(/if \(o->_stageX == o->_stageX\) return o->_stageX;/.test(emitted),
    'the stageX getter must prefer the dispatched value and otherwise fall back to the measured rule');
  // A native callback that can re-enter AS3 must be able to unwind to the frame,
  // exactly like mouse/wheel/key: without this plant a throw inside a touch
  // listener would exit the process instead of being recovered at the frame.
  ok(/if \(planted && AS_SETJMP\(as_frame_jmp\) != 0\) \{ as_frame_guard = 0; as_disp_depth = 0; as_astack_depth = 0;/.test(emitted),
    'the touch callback must plant the frame buffer like every other native entry point');
  const regs = [...emitted.matchAll(/as_touch_set_cb\(ASC_window_on_touch\);/g)].length;
  ok(regs >= 2, `the callback must be registered for the main window AND a NativeWindow (found ${regs})`);

  // ---- symbols ----
  ok(/\['_stageX', tep\(\{ kind: 'number' \}\)\]/.test(symbolsSrc) && /const tep = \(t: CType\): FieldInfo => \(\{ type: t, init: null, visibility: 'private', owner: 'TouchEvent'/.test(symbolsSrc),
    'TouchEvent must carry PRIVATE _stageX/_stageY slots (stageX/stageY are read-only getters)');
  ok(/\['dispatchTouch', \{ returnType: \{ kind: 'void' \}, params: \[/.test(symbolsSrc),
    'Stage must expose the dispatchTouch test hook');

  // ---- the runtime seam exists on BOTH sides of ASC_USE_WINDOW ----
  ok(/extern void sk_touch_set_cb\(/.test(runtimeSrc) && /extern int sk_touch_inject\(/.test(runtimeSrc),
    'the glue entry points must be declared for a windowed build');
  ok(/static inline void as_touch_set_cb\(/.test(runtimeSrc) && /static inline int as_touch_inject\(/.test(runtimeSrc),
    'the generated C must call wrappers, never the glue directly');
  ok(/static inline void as_touch_set_cb\(void \(\*cb\)\(int, int, double, double, double, int, int, const char\*\)\) \{ \(void\)cb; \}/.test(runtimeSrc)
    && /static inline int as_touch_inject\(int win, int finger, double x, double y, double pressure, const char\* type\) \{ \(void\)win;/.test(runtimeSrc),
    'an offscreen build (no ASC_USE_WINDOW) must still link: the no-window stubs are required');

  // ---- and the generated C really carries all of it ----
  const c = generateC(parse(SRC), [], [], undefined, [], undefined, undefined, [], []).c;
  ok(c.includes('ASC_stage_dispatch_touch'), 'the generated C must contain the touch dispatcher');
  ok(c.includes('strcmp(ASC_multitouch_input_mode, "touchPoint") != 0'), 'the generated C must carry the inputMode gate');
  ok(c.includes('evt->_stageX = x; evt->_stageY = y;'), 'the generated C must write the stage point');
  ok(c.includes('as_touch_set_cb(ASC_window_on_touch);'), 'the generated C must register the callback');
  ok(c.includes('as_touch_inject('), 'the generated C must route the test hook through the injection seam');
  ok(c.includes('o->_stageX = NAN;'), 'the generated C must default the private stage slots to NaN');

  // ================= M2: the capability surface (阶段四百八十四) =================
  const webSrc = readNorm(join(root, 'vendor', 'web_glue.cc'));

  // ---- native answers come from the device, never from a guessed number ----
  ok(/int sk_touch_max_points\(void\) \{\s*#if defined\(_WIN32\)\s*int n = \(int\)GetSystemMetrics\(SM_MAXIMUMTOUCHES\);/.test(glue),
    'maxTouchPoints must ask the OS where an OS answer exists (Windows SM_MAXIMUMTOUCHES)');
  ok(/if \(SDL_GetNumTouchDevices\(\) <= 0\) return 0;\s*static int warned = 0;/.test(glue),
    'where SDL2 cannot measure a maximum the answer must be 0 plus a one-time note, not a guess');
  ok(/int sk_touch_supports\(void\) \{\s*#if defined\(ASC_IOS\)\s*return 1;\s*#else\s*return SDL_GetNumTouchDevices\(\) > 0 \? 1 : 0;/.test(glue),
    'supportsTouchEvents must mean "this environment can deliver touch"; iOS answers from the platform, because SDL registers its touch device only once the window exists');
  ok(/if \(SDL_GetTouchDeviceType\(SDL_GetTouchDevice\(i\)\) == SDL_TOUCH_DEVICE_DIRECT\) return "finger";/.test(glue),
    'only a DIRECT device is a touchscreen; a trackpad (INDIRECT_*) must answer "none"');
  ok(/const char\* sk_touch_type\(void\) \{\s*#if defined\(ASC_IOS\)\s*return "finger";/.test(glue),
    'iOS must answer touchscreenType "finger" from the platform: the device list is empty until the SDL window exists, so an init-time query used to answer "none" on a touchscreen phone');

  // ---- the web arm must define the SAME seam (M1 shipped without it: wasm-ld
  //      reported `undefined symbol: sk_touch_set_cb / sk_touch_inject`) ----
  const SEAM = [
    'sk_window_show', 'sk_window_probe_scale', 'sk_window_get_display_size',
    'sk_window_get_display_refresh', 'sk_touch_set_cb', 'sk_touch_inject',
    'sk_touch_max_points', 'sk_touch_supports', 'sk_touch_type',
  ];
  const defined = (src: string, n: string): boolean =>
    new RegExp(`(?:^|\\n)[^\\n;{}]*\\b${n}\\s*\\([^;{]*\\)\\s*\\{`).test(src)
    || new RegExp(`EM_JS\\([^,]+,\\s*${n}\\s*,`).test(src);
  const missing = SEAM.filter((n) => !defined(glue, n) || !defined(webSrc, n));
  ok(missing.length === 0,
    `both window backends must define the whole input/capability seam (missing: ${missing.join(', ') || 'none'})`);
  // The detector itself must be able to fail, and a CALL SITE must not pass for a
  // definition -- otherwise the pin above is green for the wrong reason.
  ok(!defined(glue, 'sk_touch_definitely_absent') && !defined('void f(void) { sk_touch_max_points(); }', 'sk_touch_max_points'),
    'the seam detector must reject an absent symbol and a bare call site');
  ok(/EM_JS\(int, sk_touch_max_points, \(void\), \{\s*return \(navigator\.maxTouchPoints \| 0\);/.test(webSrc),
    'the browser answers maxTouchPoints from navigator.maxTouchPoints');
  ok(!/EM_ASM(_INT|_INT64|_FLOAT)?\s*\(\s*\{\s*return \(navigator\.maxTouchPoints/.test(webSrc),
    'the touch capability accessors must use EM_JS, never EM_ASM (inline asm may not share a function with setjmp)');
  ok(/int sk_touch_inject\([^)]*\) \{[\s\S]{0,400}return -1;/.test(webSrc),
    'the web injection seam must report that it cannot deliver instead of pretending');

  // ---- the emitted contract ----
  ok(/static char\* ASC_multitouch_input_mode = \(char\*\)"gesture";/.test(emitted),
    'AIR documents inputMode defaulting to GESTURE, not "none"');
  ok(/int Multitouch_get_maxTouchPoints_static\(void\* _this\) \{ \(void\)_this; return as_touch_max_points\(\); \}/.test(emitted),
    'maxTouchPoints must be an int answered by the backend');
  ok(/bool Multitouch_get_supportsTouchEvents_static\(void\* _this\) \{ \(void\)_this; return as_touch_supports\(\) != 0; \}/.test(emitted),
    'supportsTouchEvents must come from the backend');
  ok(/bool Multitouch_get_supportsGestureEvents_static\(void\* _this\) \{ \(void\)_this; return false; \}/.test(emitted),
    'supportsGestureEvents must answer false: this backend recognises no gestures');
  ok(/as_vector_string\* Multitouch_get_supportedGestures_static\(void\* _this\) \{ \(void\)_this; return NULL; \}/.test(emitted),
    'supportedGestures must be NULL (AIR value for an environment with no gestures)');
  ok(/Multitouch\* Multitouch_new\(void\) \{ as_throw\(Error_new\(\(char\*\)"Error #2012: Multitouch\$ class cannot be instantiated\.", 2012\)\); return NULL; \}/.test(emitted),
    'new Multitouch() must throw #2012 (AIR: the class cannot be instantiated)');

  // ---- symbols: the AIR shape ----
  ok(/\['maxTouchPoints', \{ returnType: \{ kind: 'int' \}/.test(symbolsSrc),
    'maxTouchPoints is an int in AIR, not a Number');
  // mapTouchToMouse USED to be pinned as deliberately absent ("a flag we cannot honour
  // is worse than no flag"). The mapping now exists -- SDL's emulated mouse events are
  // filtered by mouseID when the flag is off -- so the property is declared and the
  // invariants below pin that it is actually honoured. See the section at the end.
  ok(/\['mapTouchToMouse',/.test(symbolsSrc),
    'mapTouchToMouse is declared now that the glue can honour it');
  ok(/this\.classMap\.set\('TouchEventIntent', \{[\s\S]{0,1600}?isFinal: true/.test(symbolsSrc),
    'TouchEventIntent must exist and be final');

  // ---- runtime: the wrappers exist on BOTH sides of ASC_USE_WINDOW ----
  ok(/static inline int as_touch_max_points\(void\) \{\s*#ifdef ASC_USE_WINDOW\s*return sk_touch_max_points\(\);/.test(runtimeSrc)
    && /static inline const char\* as_touch_type\(void\) \{\s*#ifdef ASC_USE_WINDOW\s*return sk_touch_type\(\);/.test(runtimeSrc),
    'the capability wrappers must call the glue under ASC_USE_WINDOW');
  ok(/static inline int as_touch_max_points\(void\) \{ return 0; \}/.test(runtimeSrc)
    && /static inline int as_touch_supports\(void\) \{ return 0; \}/.test(runtimeSrc)
    && /static inline const char\* as_touch_type\(void\) \{ return "none"; \}/.test(runtimeSrc),
    'an offscreen build must answer "no touch" rather than fail to link');

  // ---- and the generated C really carries it ----
  const c2 = generateC(parse(SRC), [], [], undefined, [], undefined, undefined, [], []).c;
  ok(c2.includes('ASC_multitouch_input_mode = (char*)"gesture"'), 'the generated C must default inputMode to gesture');
  ok(c2.includes('as_touch_max_points()'), 'the generated C must ask the backend for maxTouchPoints');
  ok(c2.includes('Multitouch$ class cannot be instantiated'), 'the generated C must carry the non-instantiable Multitouch');
  ok(c2.includes('(char*)as_touch_type()'), 'Capabilities.touchscreenType must no longer be a folded "none"');

  // ================= M3: the web arm (阶段四百八十五) =================
  // The browser has no SDL queue, so the web arm converts DOM touch events into the
  // SAME callback. What can silently go wrong here: dispatching every active touch
  // instead of the changed ones (Emscripten's list holds ALL of them), losing the
  // primary latch, reporting a pressure the struct does not carry, or letting the
  // page ALSO synthesize compatibility mouse events (a second, unasked-for source).
  ok(/static EM_BOOL on_touch_evt\(int eventType, const EmscriptenTouchEvent\* e, void\* ud\)/.test(webSrc),
    'the web arm must convert DOM touch events through a callback');
  ok(/emscripten_set_touchstart_callback\("#canvas", nullptr, EM_FALSE, on_touch_evt\);/.test(webSrc)
    && /emscripten_set_touchmove_callback\("#canvas", nullptr, EM_FALSE, on_touch_evt\);/.test(webSrc)
    && /emscripten_set_touchend_callback\("#canvas", nullptr, EM_FALSE, on_touch_evt\);/.test(webSrc)
    && /emscripten_set_touchcancel_callback\("#canvas", nullptr, EM_FALSE, on_touch_evt\);/.test(webSrc),
    'all four DOM touch phases must be registered on the canvas');
  ok(/if \(!t\.isChanged\) continue;/.test(webSrc),
    'only the CHANGED touches may be dispatched (Emscripten lists every active touch)');
  ok(/const bool is_down = \(eventType == EMSCRIPTEN_EVENT_TOUCHSTART\);/.test(webSrc)
    && /const bool is_up = \(eventType == EMSCRIPTEN_EVENT_TOUCHEND \|\| eventType == EMSCRIPTEN_EVENT_TOUCHCANCEL\);/.test(webSrc)
    && /const char\* type = is_down \? "touchBegin" : \(is_up \? "touchEnd" : "touchMove"\);/.test(webSrc),
    'start -> touchBegin, end AND cancel -> touchEnd, everything else -> touchMove');
  ok(/g_on_touch\(0, \(int\)t\.identifier, \(double\)t\.targetX, \(double\)t\.targetY, 1\.0, primary, mod, type\);/.test(webSrc),
    'the callback must carry targetX/targetY and pressure 1.0 (no force in the struct; AIR documents 1.0)');
  ok(/if \(!g_touch_has_primary\) \{ g_touch_primary = t\.identifier; g_touch_has_primary = true; primary = 1; \}/.test(webSrc),
    'the web latch must use an explicit flag, not an id sentinel');
  ok(/\/\/ EM_FALSE => preventDefault:[\s\S]{0,300}return EM_FALSE;/.test(webSrc),
    'the callback must preventDefault, or the page also synthesizes mouse events for the same contact');
  ok(/#define ASC_WEB_MOD_CTRL  1[\s\S]{0,200}#define ASC_WEB_MOD_CMD   8/.test(webSrc)
    && /if \(e->ctrlKey\) mod \|= ASC_WEB_MOD_CTRL;/.test(webSrc)
    && /if \(e->metaKey\) mod \|= ASC_WEB_MOD_CMD;/.test(webSrc),
    'the web modifier bits must match the native SK_MOD_* layout (1 ctrl, 2 alt, 4 shift, 8 command)');

  // ---- the native latch must not treat finger id 0 as "nobody" ----
  ok(/SDL_FingerID touch_primary;\s*int touch_has_primary;/.test(glue)
    && /if \(!c->touch_has_primary\) \{ c->touch_primary = fid; c->touch_has_primary = 1; primary = 1; \}/.test(glue)
    && !/c->touch_primary == 0/.test(glue),
    'an SDL_FingerID of 0 is legal, so the latch must not use it as the empty sentinel');

  // ---- Multitouch.mapTouchToMouse (AIR 3) ----
  //
  // AIR's default is TRUE: "the AIR runtime dispatches a mouse event in addition to a
  // touch event for touch inputs". SDL performs that mapping itself and stamps the
  // events with mouseID SDL_TOUCH_MOUSEID (src/events/SDL_touch.c), so the property is
  // a filter on that id. Without the off switch a touch-first framework double-fires
  // every tap -- measured with XCUITest on a real finger: one tap fired a button's
  // click twice and a checkbox toggled twice, i.e. back to where it started.
  ok(/\['mapTouchToMouse', \{ returnType: \{ kind: 'bool' \}[\s\S]{0,200}?isGetter: true, isSetter: false \}\]/.test(symbolsSrc),
    'Multitouch.mapTouchToMouse must be a static getter');
  ok(/\['mapTouchToMouse', \{ returnType: \{ kind: 'void' \}, params: \[\{ name: 'value', type: 'Boolean'/.test(symbolsSrc),
    'Multitouch.mapTouchToMouse must be a static setter taking a Boolean');
  ok(/static int ASC_multitouch_map_touch_to_mouse = 1;/.test(emitted),
    'the generated default must be AIR\'s: mapTouchToMouse = true');
  ok(/bool Multitouch_get_mapTouchToMouse_static\(void\* _this\) \{ \(void\)_this; return ASC_multitouch_map_touch_to_mouse != 0; \}/.test(emitted)
    && /void Multitouch_set_mapTouchToMouse_static\(void\* _this, bool value\) \{ \(void\)_this; ASC_multitouch_map_touch_to_mouse = value \? 1 : 0; as_touch_set_map_to_mouse\(ASC_multitouch_map_touch_to_mouse\); \}/.test(emitted),
    'the accessors must round-trip the flag AND push it to the glue (the filter lives where the events are read)');
  ok(/extern void sk_window_set_map_touch_to_mouse\(int v\);/.test(runtimeSrc),
    'the runtime must declare the seam');
  ok(/static inline void as_touch_set_map_to_mouse\(int v\) \{\s*#ifdef ASC_USE_WINDOW\s*sk_window_set_map_touch_to_mouse\(v\);\s*#else\s*\(void\)v;\s*#endif\s*\}/.test(runtimeSrc),
    'the window build must forward the flag to the glue');
  ok(/static inline void as_touch_set_map_to_mouse\(int v\) \{ \(void\)v; \}/.test(runtimeSrc),
    'the pure-C build needs its own stub -- without it every non-window example fails to compile');
  ok(/static int g_map_touch_to_mouse = 1;/.test(glue)
    && /void sk_window_set_map_touch_to_mouse\(int v\) \{ g_map_touch_to_mouse = v \? 1 : 0; \}/.test(glue)
    && /static int sk_mouse_from_touch\(Uint32 which\) \{ return which == \(Uint32\)SDL_TOUCH_MOUSEID; \}/.test(glue),
    'the glue must hold the flag (AIR default true) and key the filter on SDL_TOUCH_MOUSEID');
  ok((glue.match(/if \(!g_map_touch_to_mouse && sk_mouse_from_touch\(e\.(motion|button)\.which\)\) break;/g) || []).length === 3,
    'all three mapped phases (motion, button down, button up) must be filtered -- dropping only the press leaves a stray release');
  ok(!/sk_mouse_from_touch\(e\.(motion|button)\.which\)\) break;[\s\S]{0,80}?g_map_touch_to_mouse = 0;/.test(glue),
    'the filter must not flip the flag itself (a real mouse must keep working)');
  ok(/void sk_window_set_map_touch_to_mouse\(int v\) \{ \(void\)v; \}/.test(webSrc),
    'web needs the same seam symbol (the DOM never maps touch to mouse, so it is a no-op)');

  return fails;
}

registerGroup('unit: touch/Dispatch', checkTouch);
