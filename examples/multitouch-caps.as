// examples/multitouch-caps.as -- flash.ui.Multitouch / Capabilities.touchscreenType 的
// 契约断言（阶段四百八十四，触摸立项 M2）。
//
// 为什么要有这个文件：M1 落地后 `Multitouch.maxTouchPoints` 仍是硬编码 `0.0`、
// `Capabilities.touchscreenType` 仍是硬编码 `"none"`、`inputMode` 的默认值是 `none`
// （AIR 文档写的是 `gesture`），而 `supportsTouchEvents` / `supportsGestureEvents` /
// `supportedGestures` 三个属性**根本不存在**。这些都能在**无头**形态下断言——它们是
// 契约面，不依赖真实触摸硬件；窗口臂的「设备真实回答」由 test/unit/touch.ts 的钉子与
// examples/touch/README.md 的人工实测覆盖。
//
//   node src/index.ts examples/multitouch-caps.as --run
//
// 无头构建没有窗口后端（没有 ASC_USE_WINDOW），所以能力面一律如实答「没有」：
// maxTouchPoints 0 / supportsTouchEvents false / touchscreenType "none"。
// 这不是占位符——没有事件泵就没有触摸可谈。

import flash.events.TouchEvent;
import flash.events.TouchEventIntent;
import flash.system.Capabilities;
import flash.system.System;
import flash.ui.Multitouch;
import flash.ui.MultitouchInputMode;

var passed:int = 0;
var failed:Array = [];
function ck(what:String, cond:Boolean):void {
  if (cond) { passed++; trace("  ok   " + what); }
  else { failed.push(what); trace("  FAIL " + what); }
}

// ---- inputMode：AIR 文档的默认值是 gesture，不是 none ----
ck("Multitouch.inputMode defaults to gesture", Multitouch.inputMode == MultitouchInputMode.GESTURE);
Multitouch.inputMode = MultitouchInputMode.TOUCH_POINT;
ck("inputMode is writable (touchPoint)", Multitouch.inputMode == "touchPoint");
Multitouch.inputMode = MultitouchInputMode.NONE;
ck("inputMode is writable (none)", Multitouch.inputMode == "none");
Multitouch.inputMode = MultitouchInputMode.GESTURE;
ck("inputMode is writable (gesture)", Multitouch.inputMode == "gesture");

// ---- 能力面：无头构建没有窗口后端，一律如实答「没有」 ----
var mtp:int = Multitouch.maxTouchPoints;
ck("maxTouchPoints is an int and 0 without a window backend", mtp == 0);
ck("supportsTouchEvents is false without a window backend", Multitouch.supportsTouchEvents == false);
ck("supportsGestureEvents is false (this backend recognises no gestures)", Multitouch.supportsGestureEvents == false);
ck("supportedGestures is null (AIR's value when no gesture is supported)", Multitouch.supportedGestures == null);
ck("Capabilities.touchscreenType is \"none\"", Capabilities.touchscreenType == "none");

// ---- `public final class Multitouch`：`new Multitouch()` 抛 #2012 ----
var threw:int = 0;
try { new Multitouch(); } catch (e:Error) { threw = e.errorID; }
ck("new Multitouch() throws #2012", threw == 2012);

// ---- flash.events.TouchEventIntent（AIR 3）----
ck("TouchEventIntent.ERASER == \"eraser\"", TouchEventIntent.ERASER == "eraser");
ck("TouchEventIntent.PEN == \"pen\"", TouchEventIntent.PEN == "pen");
ck("TouchEventIntent.UNKNOWN == \"unknown\"", TouchEventIntent.UNKNOWN == "unknown");
var te:TouchEvent = new TouchEvent(TouchEvent.TOUCH_BEGIN);
ck("TouchEvent.touchIntent defaults to TouchEventIntent.UNKNOWN", te.touchIntent == TouchEventIntent.UNKNOWN);

trace("multitouch-caps: " + passed + " passed, " + failed.length + " failed");
if (failed.length > 0) System.exit(1);
