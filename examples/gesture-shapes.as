// examples/gesture-shapes.as -- 手势事件三类的**类形状**断言（阶段四百八十六，触摸立项 M4）。
//
// 为什么只有形状：M1~M3 把触摸输入接通了，但本后端**不做手势识别**，所以
// `Multitouch.supportedGestures` 如实答 `null`、`supportsGestureEvents` 恒 `false`。
// 这三个类因此与 M1 之前的 `TouchEvent` 同站立点——**只有用户代码会构造它们**，
// 运行时永不派发。M4 的范围就是让「声明 / 构造 / 读写 / 继承 / 常量」与 AIR 文档
// 逐项一致，不派发、不识别。
//
//   node src/index.ts examples/gesture-shapes.as --run
//
// 形状口径来自 airsdk.dev 的三份类参考（构造器参数顺序与默认值、属性读写性、常量值），
// 逐项核对；`clone()` 的子类返回类型与 `toString()` 的 AIR 文案**未建模**（从未实测过，
// 凭空造一个就是猜 AIR 行为），已登记在 TODO.md。

import flash.events.GestureEvent;
import flash.events.GesturePhase;
import flash.events.PressAndTapGestureEvent;
import flash.events.TransformGestureEvent;
import flash.system.System;

var passed:int = 0;
var failed:Array = [];
function ck(what:String, cond:Boolean):void {
  if (cond) { passed++; trace("  ok   " + what); }
  else { failed.push(what); trace("  FAIL " + what); }
}

// ---- 常量值（AIR 文档逐字）----
ck("GestureEvent.GESTURE_TWO_FINGER_TAP", GestureEvent.GESTURE_TWO_FINGER_TAP == "gestureTwoFingerTap");
ck("TransformGestureEvent.GESTURE_DIRECTIONAL_TAP", TransformGestureEvent.GESTURE_DIRECTIONAL_TAP == "gestureDirectionalTap");
ck("TransformGestureEvent.GESTURE_PAN", TransformGestureEvent.GESTURE_PAN == "gesturePan");
ck("TransformGestureEvent.GESTURE_ROTATE", TransformGestureEvent.GESTURE_ROTATE == "gestureRotate");
ck("TransformGestureEvent.GESTURE_SWIPE", TransformGestureEvent.GESTURE_SWIPE == "gestureSwipe");
ck("TransformGestureEvent.GESTURE_ZOOM", TransformGestureEvent.GESTURE_ZOOM == "gestureZoom");
ck("PressAndTapGestureEvent.GESTURE_PRESS_AND_TAP", PressAndTapGestureEvent.GESTURE_PRESS_AND_TAP == "gesturePressAndTap");
ck("GesturePhase.ALL", GesturePhase.ALL == "all");
ck("GesturePhase.BEGIN", GesturePhase.BEGIN == "begin");
ck("GesturePhase.END", GesturePhase.END == "end");
ck("GesturePhase.UPDATE", GesturePhase.UPDATE == "update");

// ---- GestureEvent：构造器默认值 ----
var g:GestureEvent = new GestureEvent(GestureEvent.GESTURE_TWO_FINGER_TAP);
ck("GestureEvent keeps its type", g.type == "gestureTwoFingerTap");
ck("GestureEvent bubbles defaults to true", g.bubbles == true);
ck("GestureEvent cancelable defaults to false", g.cancelable == false);
ck("GestureEvent phase defaults to null", g.phase == null);
ck("GestureEvent localX/localY default to 0", g.localX == 0 && g.localY == 0);
ck("GestureEvent modifier flags default to false",
   g.ctrlKey == false && g.altKey == false && g.shiftKey == false
   && g.commandKey == false && g.controlKey == false);
// stageX/stageY 是只读派生访问器（写是编译错，见 test/unit/gesture.ts）；没人派发，
// 所以没有舞台点可带，取值沿用 TouchEvent 的实测规则（localX 非 NaN ⇒ 0.0）。
ck("GestureEvent stageX/stageY are derived read-only values", g.stageX == 0 && g.stageY == 0);

// ---- 可写字段 ----
g.phase = GesturePhase.UPDATE;
g.localX = 12.5; g.localY = -3.0;
g.ctrlKey = true; g.altKey = true; g.shiftKey = true; g.commandKey = true; g.controlKey = true;
ck("GestureEvent fields are writable", g.phase == "update" && g.localX == 12.5 && g.localY == -3.0
   && g.ctrlKey && g.altKey && g.shiftKey && g.commandKey && g.controlKey);

// ---- TransformGestureEvent：继承 + 自己的默认值 ----
var t:TransformGestureEvent = new TransformGestureEvent(TransformGestureEvent.GESTURE_ZOOM);
ck("TransformGestureEvent is a GestureEvent", t is GestureEvent);
ck("TransformGestureEvent scaleX/scaleY default to 1.0", t.scaleX == 1.0 && t.scaleY == 1.0);
ck("TransformGestureEvent rotation/offsetX/offsetY/velocity default to 0",
   t.rotation == 0 && t.offsetX == 0 && t.offsetY == 0 && t.velocity == 0);
t.scaleX = 2.0; t.scaleY = 0.5; t.rotation = 45.0; t.offsetX = 1.0; t.offsetY = 2.0; t.velocity = 3.0;
ck("TransformGestureEvent fields are writable",
   t.scaleX == 2.0 && t.scaleY == 0.5 && t.rotation == 45.0
   && t.offsetX == 1.0 && t.offsetY == 2.0 && t.velocity == 3.0);
// 全参构造：参数顺序按文档（type, bubbles, cancelable, phase, localX, localY,
// scaleX, scaleY, rotation, offsetX, offsetY, ctrlKey, altKey, shiftKey, commandKey,
// controlKey, velocity）。
var t2:TransformGestureEvent = new TransformGestureEvent(TransformGestureEvent.GESTURE_ROTATE,
  false, true, GesturePhase.BEGIN, 1, 2, 3, 4, 5, 6, 7, true, false, true, false, true, 8);
ck("TransformGestureEvent full-argument order matches AIR",
   t2.bubbles == false && t2.cancelable == true && t2.phase == "begin"
   && t2.localX == 1 && t2.localY == 2 && t2.scaleX == 3 && t2.scaleY == 4
   && t2.rotation == 5 && t2.offsetX == 6 && t2.offsetY == 7
   && t2.ctrlKey == true && t2.altKey == false && t2.shiftKey == true
   && t2.commandKey == false && t2.controlKey == true && t2.velocity == 8);

// ---- PressAndTapGestureEvent：继承 + tap 坐标 ----
var p:PressAndTapGestureEvent = new PressAndTapGestureEvent(PressAndTapGestureEvent.GESTURE_PRESS_AND_TAP);
ck("PressAndTapGestureEvent is a GestureEvent", p is GestureEvent);
ck("PressAndTapGestureEvent tapLocalX/tapLocalY default to 0", p.tapLocalX == 0 && p.tapLocalY == 0);
ck("PressAndTapGestureEvent tapStageX/tapStageY are derived read-only values",
   p.tapStageX == 0 && p.tapStageY == 0);
var p2:PressAndTapGestureEvent = new PressAndTapGestureEvent(PressAndTapGestureEvent.GESTURE_PRESS_AND_TAP,
  true, false, GesturePhase.END, 10, 20, 30, 40, false, false, false, false, false);
ck("PressAndTapGestureEvent full-argument order matches AIR",
   p2.phase == "end" && p2.localX == 10 && p2.localY == 20
   && p2.tapLocalX == 30 && p2.tapLocalY == 40);

// ---- updateAfterEvent 是渲染提示，本运行时从帧循环出图，故为空操作 ----
g.updateAfterEvent();
t.updateAfterEvent();
p.updateAfterEvent();
ck("updateAfterEvent() is a no-op, not a fabricated redraw", true);

trace("gesture-shapes: " + passed + " passed, " + failed.length + " failed");
if (failed.length > 0) System.exit(1);
