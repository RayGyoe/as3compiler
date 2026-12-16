// Unit checks: the gesture class SHAPES (阶段四百八十六, 触摸立项 M4).
//
// examples/gesture-shapes.as pins the RUNTIME half -- 29 assertions over the AIR
// constructor order/defaults, the writable fields, the read-only derived accessors,
// the inheritance chain and every constant's literal value. What an example cannot
// assert is the wiring that only breaks at link time, at compile time, or as a silent
// semantic hole:
//
//   * the generated ctor/_new/getter pairs must exist with the exact AIR parameter
//     ORDER (a swapped scaleX/scaleY or a modifier flag read from the wrong slot is a
//     wrong value, not a compile error);
//   * `phase` is a String stored into a class slot, so it needs the GC write barrier
//     like every other GC pointer in this runtime;
//   * stageX/stageY and tapStageX/tapStageY are READ-ONLY in AIR -- the example can
//     only read them, so only a pin can prove the write is REJECTED;
//   * SHAPE ONLY: nothing in this backend recognises a gesture, so no dispatcher may
//     construct one. Multitouch.supportedGestures must keep answering null, otherwise
//     a capability check turns into a silent no-op;
//   * the class that does not exist in AIR (PressAndHoldGestureEvent) must stay out
//     of the sources -- the M4 class list came from the reference, not from memory.
//
//   node --test --test-name-pattern='gesture/' test/unit/*.ts

import { join } from 'node:path';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { registerGroup, root, readNorm } from '../harness.ts';

const SRC = `
package {
  import flash.events.GestureEvent;
  import flash.events.TransformGestureEvent;
  import flash.events.PressAndTapGestureEvent;
  import flash.events.GesturePhase;
  import flash.ui.Multitouch;
  public class Probe {
    public function Probe() {
      Multitouch.inputMode = "touchPoint";
      var g:GestureEvent = new GestureEvent(GestureEvent.GESTURE_TWO_FINGER_TAP);
      var t:TransformGestureEvent = new TransformGestureEvent(TransformGestureEvent.GESTURE_PAN);
      var p:PressAndTapGestureEvent = new PressAndTapGestureEvent(PressAndTapGestureEvent.GESTURE_PRESS_AND_TAP);
      trace(g.stageX + g.stageY + t.scaleX + p.tapStageX + p.tapStageY);
      trace(GesturePhase.ALL + GesturePhase.BEGIN + GesturePhase.END + GesturePhase.UPDATE);
      trace(Multitouch.supportsGestureEvents + Multitouch.supportedGestures);
    }
  }
}
`;

// A write to a read-only accessor must be rejected at COMPILE time (AIR rejects it;
// a writable field would silently accept it).
const WRITE_STAGE_X = `
package {
  import flash.events.GestureEvent;
  public class Probe {
    public function Probe() {
      var g:GestureEvent = new GestureEvent(GestureEvent.GESTURE_TWO_FINGER_TAP);
      g.stageX = 5;
    }
  }
}
`;

const WRITE_TAP_STAGE_Y = `
package {
  import flash.events.PressAndTapGestureEvent;
  public class Probe {
    public function Probe() {
      var p:PressAndTapGestureEvent = new PressAndTapGestureEvent(PressAndTapGestureEvent.GESTURE_PRESS_AND_TAP);
      p.tapStageY = 7;
    }
  }
}
`;

export function checkGesture(): string[] {
  const fails: string[] = [];
  const ok = (cond: boolean, label: string): void => {
    if (cond) { console.log(`PASS  [gesture] ${label}`); } else { fails.push(label); console.log(`FAIL  [gesture] ${label}`); }
  };

  const emitSrc = readNorm(join(root, 'src', 'emit.ts'));
  const symbolsSrc = readNorm(join(root, 'src', 'symbols.ts'));
  const runtimeSrc = readNorm(join(root, 'src', 'runtime.ts'));
  // Assert on what the emitter WRITES OUT, not on comments quoting a form.
  const emitted = [...emitSrc.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');
  const c = generateC(parse(SRC), [], [], undefined, [], undefined, undefined, [], []).c;

  const expectThrow = (src: string, needle: string, label: string): void => {
    let msg = '';
    try { generateC(parse(src), [], [], undefined, [], undefined, undefined, [], []); }
    catch (e) { msg = String((e as Error).message); }
    ok(msg.includes(needle), label);
  };

  // ---- GestureEvent: ctor order/defaults are the contract ----
  ok(c.includes('void GestureEvent_ctor(GestureEvent* o, char* type, bool bubbles, bool cancelable, char* phase, double localX, double localY, bool ctrlKey, bool altKey, bool shiftKey, bool commandKey, bool controlKey)'),
    'GestureEvent_ctor must take AIR\'s 11 parameters in order (phase before localX/localY, the five modifiers last)');
  ok(c.includes('GestureEvent* GestureEvent_new(char* type, bool bubbles, bool cancelable, char* phase, double localX, double localY, bool ctrlKey, bool altKey, bool shiftKey, bool commandKey, bool controlKey)')
    && c.includes('o->vtable = &GestureEvent_vt;'),
    'GestureEvent_new must mirror the ctor order and install its own vtable');
  ok(c.includes('o->phase = phase; gc_write_barrier((void*)phase);'),
    'phase is a GC string stored into a class slot, so it needs the write barrier');
  ok(c.includes('double GestureEvent_get_stageX(void* _this)')
    && c.includes('double GestureEvent_get_stageY(void* _this)'),
    'stageX/stageY must be generated as derived getters (AIR rejects the write)');
  ok(c.includes('void GestureEvent_updateAfterEvent(void* _this) { (void)_this; }'),
    'updateAfterEvent() must exist as the same rendering no-op the pointer/keyboard events use');

  // ---- TransformGestureEvent: own fields + delegation to the base ctor ----
  ok(c.includes('void TransformGestureEvent_ctor(TransformGestureEvent* o, char* type, bool bubbles, bool cancelable, char* phase, double localX, double localY, double scaleX, double scaleY, double rotation, double offsetX, double offsetY, bool ctrlKey, bool altKey, bool shiftKey, bool commandKey, bool controlKey, double velocity)'),
    'TransformGestureEvent_ctor must take AIR\'s 17 parameters in order (velocity last, after the modifiers)');
  ok(/void TransformGestureEvent_ctor\([\s\S]{0,400}GestureEvent_ctor\(\(GestureEvent\*\)o, type, bubbles, cancelable, phase, localX, localY, ctrlKey, altKey, shiftKey, commandKey, controlKey\);/.test(c),
    'TransformGestureEvent must delegate the base fields to GestureEvent_ctor in order');
  ok(c.includes('o->scaleX = scaleX; o->scaleY = scaleY; o->rotation = rotation; o->offsetX = offsetX; o->offsetY = offsetY; o->velocity = velocity;'),
    'TransformGestureEvent must store its own six fields from the matching parameters');

  // ---- PressAndTapGestureEvent: tap coordinates + derived tap stage accessors ----
  ok(c.includes('void PressAndTapGestureEvent_ctor(PressAndTapGestureEvent* o, char* type, bool bubbles, bool cancelable, char* phase, double localX, double localY, double tapLocalX, double tapLocalY, bool ctrlKey, bool altKey, bool shiftKey, bool commandKey, bool controlKey)'),
    'PressAndTapGestureEvent_ctor must take AIR\'s 13 parameters in order (tapLocalX/tapLocalY before the modifiers)');
  ok(/void PressAndTapGestureEvent_ctor\([\s\S]{0,400}GestureEvent_ctor\(\(GestureEvent\*\)o, type, bubbles, cancelable, phase, localX, localY, ctrlKey, altKey, shiftKey, commandKey, controlKey\);/.test(c),
    'PressAndTapGestureEvent must delegate the base fields to GestureEvent_ctor in order');
  ok(c.includes('double PressAndTapGestureEvent_get_tapStageX(void* _this)')
    && c.includes('double PressAndTapGestureEvent_get_tapStageY(void* _this)'),
    'tapStageX/tapStageY must be generated as derived getters');

  // ---- read-only accessors must REJECT the write at compile time ----
  expectThrow(WRITE_STAGE_X, "cannot assign to read-only property 'stageX' of 'GestureEvent'",
    'writing stageX must be a codegen error, not a silently accepted field');
  expectThrow(WRITE_TAP_STAGE_Y, "cannot assign to read-only property 'tapStageY' of 'PressAndTapGestureEvent'",
    'writing tapStageY must be a codegen error, not a silently accepted field');

  // ---- constants and inheritance in the symbol table ----
  ok(/this\.classMap\.set\('GestureEvent', \{/.test(symbolsSrc)
    && /this\.classMap\.set\('TransformGestureEvent', \{/.test(symbolsSrc)
    && /this\.classMap\.set\('PressAndTapGestureEvent', \{/.test(symbolsSrc)
    && /this\.classMap\.set\('GesturePhase', \{/.test(symbolsSrc),
    'all four gesture classes must be registered');
  const superGesture = (symbolsSrc.match(/superClass: 'GestureEvent',/g) || []).length;
  ok(superGesture === 2,
    'exactly two classes extend GestureEvent (TransformGestureEvent, PressAndTapGestureEvent)');
  ok(/gec\('GestureEvent', 'gestureTwoFingerTap'\)/.test(symbolsSrc)
    && /gec\('TransformGestureEvent', 'gestureDirectionalTap'\)/.test(symbolsSrc)
    && /gec\('TransformGestureEvent', 'gesturePan'\)/.test(symbolsSrc)
    && /gec\('TransformGestureEvent', 'gestureRotate'\)/.test(symbolsSrc)
    && /gec\('TransformGestureEvent', 'gestureSwipe'\)/.test(symbolsSrc)
    && /gec\('TransformGestureEvent', 'gestureZoom'\)/.test(symbolsSrc)
    && /gec\('PressAndTapGestureEvent', 'gesturePressAndTap'\)/.test(symbolsSrc),
    'every gesture type constant must keep its AIR literal value');
  ok(/gec\('GesturePhase', 'all'\)/.test(symbolsSrc)
    && /gec\('GesturePhase', 'begin'\)/.test(symbolsSrc)
    && /gec\('GesturePhase', 'end'\)/.test(symbolsSrc)
    && /gec\('GesturePhase', 'update'\)/.test(symbolsSrc),
    'GesturePhase must carry ALL/BEGIN/END/UPDATE with their AIR literal values');
  ok(/geNum\('scaleX', 1\.0\)/.test(symbolsSrc) && /geNum\('scaleY', 1\.0\)/.test(symbolsSrc)
    && /geNum\('rotation', 0\)/.test(symbolsSrc) && /geNum\('velocity', 0\)/.test(symbolsSrc),
    'TransformGestureEvent must default scaleX/scaleY to 1.0 and rotation/offset/velocity to 0');
  ok(/gePhase\(\)/.test(symbolsSrc),
    'phase must be a String parameter defaulting to null');

  // ---- SHAPE ONLY: no recognition, no dispatch ----
  const dispAt = c.indexOf('ASC_stage_dispatch_touch');
  ok(dispAt > 0 && !c.slice(dispAt, dispAt + 6000).includes('Gesture'),
    'the touch dispatcher must never construct a gesture event (this backend recognises none)');
  ok(!/ASC_stage_dispatch_touch[\s\S]{0,6000}Gesture/.test(emitted),
    'no emitted dispatch path may mention the gesture classes');
  ok(/bool Multitouch_get_supportsGestureEvents_static\(void\* _this\) \{ \(void\)_this; return false; \}/.test(emitted),
    'having the class shapes must not make supportsGestureEvents claim true');
  ok(/as_vector_string\* Multitouch_get_supportedGestures_static\(void\* _this\) \{ \(void\)_this; return NULL; \}/.test(emitted),
    'supportedGestures must keep answering NULL (AIR value for an environment with no gestures)');

  // ---- the class that does not exist in AIR must stay out of the sources ----
  ok(!/PressAndHoldGestureEvent/.test(symbolsSrc) && !/PressAndHoldGestureEvent/.test(emitSrc)
    && !/PressAndHoldGestureEvent/.test(runtimeSrc),
    'PressAndHoldGestureEvent does not exist in AIR (the reference 404s) -- it must not be introduced');

  return fails;
}

registerGroup('unit: gesture/Shapes', checkGesture);
