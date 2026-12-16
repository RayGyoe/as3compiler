// Unit checks: multi-touch dispatch (阶段四百八十三 M1).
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
  import flash.ui.Multitouch;
  public class Probe {
    public function Probe() {
      Multitouch.inputMode = "touchPoint";
      var e:TouchEvent = new TouchEvent(TouchEvent.TOUCH_BEGIN);
      trace(e.type + e.touchPointID + e.stageX);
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
  ok(/if \(c->touch_primary == 0\) \{ c->touch_primary = fid; primary = 1; \}/.test(glue),
    'the first finger down must take the primary role');
  ok(/if \(e\.type == SDL_FINGERUP && primary\) c->touch_primary = 0;/.test(glue),
    'the primary role must be released when the primary finger lifts');
  ok(/primary = \(fid == c->touch_primary\) \? 1 : 0;/.test(glue),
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

  return fails;
}

registerGroup('unit: touch/Dispatch', checkTouch);
