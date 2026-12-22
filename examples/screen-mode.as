// 阶段四百八十八·十一：G54 剩余的 AIR 面 —— Screen.contentsScaleFactor / mode / modes
// （含 ScreenMode）与软键盘面（needsSoftKeyboard / requestSoftKeyboard / SoftKeyboardEvent）。
//
// 口径来源：**adl 51.4.1 实测**（探针在 temp/g54-air/，2026-12-22；本机装有 AIR SDK
// 51.4.1）。早先"本机没有 AIR SDK、只读官方参考"的说明已作废。
//   * contentsScaleFactor：Retina 屏答 2（= NSScreen.backingScaleFactor），外接 1x 屏答 1；
//   * mode / modes：桌面端两者同时非空；移动端 AIR 参考说两者同时为 null、赋值无效果
//     （桌面 adl 的 `-profile mobileDevice` 仍报宿主屏幕，故移动端那条**仍是参考口径**）；
//   * mode 在同一个 Screen 实例内**身份稳定**（`ms.mode === ms.mode` 为 true），而
//     `modes` 每次读都是**新数组**（数组内元素身份稳定）；
//   * 设 `mode`：**不抛、也不生效** —— 非全屏与全屏下 mode 都读回原值。参考文档写的
//     "非全屏抛异常"在本机不成立，§2.4 以 adl 为准；
//   * `new ScreenMode()`：**编译通过**，运行期抛 ArgumentError #2012，文案恰为 "Error #2012"；
//     带参构造在 mxmlc 是编译期错（我们同样在编译期拒）；
//   * SoftKeyboardEvent.toString()：AIR 自己的形状；clone() 返回 SoftKeyboardEvent 并保留
//     relatedObject 的**身份**与 triggerType；
//   * needsSoftKeyboard 默认 false、可读写；requestSoftKeyboard() 答 false（本机无虚拟键盘，
//     且 AIR 在 iOS 上不支持该 API）。
// 本示例只钉与主机无关的结构不变量：具体数值随机器而变。
import flash.display.Screen;
import flash.display.ScreenMode;
import flash.display.Sprite;
import flash.events.Event;
import flash.events.SoftKeyboardEvent;
import flash.utils.getQualifiedClassName;

function check(cond:Boolean, msg:String):void { if (!cond) throw new Error("FAIL: " + msg); }

var ms:Screen = Screen.mainScreen;
check(ms.contentsScaleFactor >= 1, "contentsScaleFactor >= 1");

var m:ScreenMode = ms.mode;
var modes:Array = ms.modes;
// AIR 在移动端两者同时答 null（iOS 模拟器实测：SDL 仍能答出当前显示模式，故闸门必须在
// 这对 getter 上共用），桌面端两者同时非空。
check((m == null) == (modes == null), "mode and modes are null together (AIR mobile rule)");
var threw:Boolean = false;
if (m == null) {
  // AIR 的移动端口径，也是本运行时没有显示模式后端时的答案：两者同时为 null。
  check(modes == null, "modes is null exactly when mode is unsupported");
  // 「trying to set the property has no effect」—— 不得抛错。
  try { ms.mode = null; } catch (err:Error) { threw = true; }
  check(!threw, "setting mode has no effect where display modes are unsupported");
} else {
  check(m.width > 0 && m.height > 0, "mode is non-empty");
  check(m.colorDepth > 0, "mode colorDepth is positive");
  check(m.refreshRate >= 0, "mode refreshRate >= 0 (0 when the device cannot tell)");
  check(modes != null && modes.length >= 1, "modes is non-empty when mode is supported");
  var first:ScreenMode = modes[0] as ScreenMode;
  check(first != null && first.width > 0 && first.height > 0, "modes[0] is a ScreenMode");
  // adl 51.4.1 实测的身份语义：mode 在一个 Screen 内稳定，modes 每次读是新数组。
  check(ms.mode === m, "mode identity is stable within one Screen (adl-measured)");
  check(ms.modes !== modes, "modes is a fresh Array on every read (adl-measured)");
  check(getQualifiedClassName(m) == "flash.display::ScreenMode", "mode's qcn is flash.display::ScreenMode");
  // adl 实测：设 mode 既不抛也不生效（非全屏与全屏都是），mode 必须读回原值。
  threw = false;
  try { ms.mode = m; } catch (err2:Error) { threw = true; }
  check(!threw, "setting mode never throws (adl-measured: no throw outside full-screen either)");
  check(ms.mode === m, "setting mode leaves the mode unchanged (adl-measured)");
}

// adl 实测：零参构造编译通过、运行期抛 ArgumentError #2012，文案恰为 "Error #2012"
//（带参构造在 mxmlc 与我们这里都是编译期错）。
threw = false;
var ctorErr:Error = null;
try { var sm:ScreenMode = new ScreenMode(); } catch (err3:Error) { threw = true; ctorErr = err3; }
check(threw, "new ScreenMode() throws at run time (adl-measured)");
check(ctorErr != null && ctorErr.errorID == 2012, "new ScreenMode() throws error #2012");
check(ctorErr != null && getQualifiedClassName(ctorErr) == "ArgumentError", "that error is an ArgumentError");
check(ctorErr != null && ctorErr.message == "Error #2012", "and its message is exactly \"Error #2012\"");

// ---- 软键盘面 ----
var sp:Sprite = new Sprite();
check(sp.needsSoftKeyboard == false, "needsSoftKeyboard defaults to false");
sp.needsSoftKeyboard = true;
check(sp.needsSoftKeyboard == true, "needsSoftKeyboard is read/write");
sp.needsSoftKeyboard = false;
// AIR：有硬件键盘或系统不支持虚拟键盘时不弹 ⇒ false；本运行时每个后端都是这种情形。
check(sp.requestSoftKeyboard() == false, "requestSoftKeyboard answers false (no virtual keyboard)");

check(SoftKeyboardEvent.SOFT_KEYBOARD_ACTIVATE == "softKeyboardActivate", "SOFT_KEYBOARD_ACTIVATE");
check(SoftKeyboardEvent.SOFT_KEYBOARD_ACTIVATING == "softKeyboardActivating", "SOFT_KEYBOARD_ACTIVATING");
check(SoftKeyboardEvent.SOFT_KEYBOARD_DEACTIVATE == "softKeyboardDeactivate", "SOFT_KEYBOARD_DEACTIVATE");

var e:SoftKeyboardEvent = new SoftKeyboardEvent(SoftKeyboardEvent.SOFT_KEYBOARD_ACTIVATE, true, false, sp, "userTriggered");
check(e.type == "softKeyboardActivate", "type");
check(e.bubbles == true, "bubbles");
check(e.cancelable == false, "cancelable");
check(e.relatedObject === sp, "relatedObject");
check(e.triggerType == "userTriggered", "triggerType");
e.relatedObject = null;
check(e.relatedObject == null, "relatedObject is read/write");

// toString()：AIR 自己的形状（adl 实测，逐字）。
var e1:SoftKeyboardEvent = new SoftKeyboardEvent(
    SoftKeyboardEvent.SOFT_KEYBOARD_ACTIVATING, false, true, sp, "contentTriggered");
check(e1.toString() == "[SoftKeyboardEvent type=\"softKeyboardActivating\" bubbles=false cancelable=true relatedObject=[object Sprite] triggerType=\"contentTriggered\"]",
    "toString() has AIR's own shape");
var e2:SoftKeyboardEvent = new SoftKeyboardEvent(
    SoftKeyboardEvent.SOFT_KEYBOARD_DEACTIVATE, true, true, null, null);
check(e2.toString() == "[SoftKeyboardEvent type=\"softKeyboardDeactivate\" bubbles=true cancelable=true relatedObject=null triggerType=null]",
    "a null relatedObject / triggerType prints as the bare word null");

// clone()：返回 SoftKeyboardEvent（不是 Event），保留 relatedObject 身份与 triggerType。
var c:Event = e1.clone();
check(getQualifiedClassName(c) == "flash.events::SoftKeyboardEvent", "clone() returns a SoftKeyboardEvent");
var cs:SoftKeyboardEvent = c as SoftKeyboardEvent;
check(cs != null && cs.relatedObject === sp, "clone keeps the relatedObject identity");
check(cs != null && cs.triggerType == "contentTriggered", "clone keeps triggerType");
check(c.toString() == e1.toString(), "the clone's toString() is identical to the source's");

// relatedObject 的形参是 InteractiveObject：经 * 传入别的对象在 adl 里是 TypeError #1034。
threw = false;
var coerceErr:Error = null;
try {
  var loose:* = new Object();
  var e3:SoftKeyboardEvent = new SoftKeyboardEvent(
      SoftKeyboardEvent.SOFT_KEYBOARD_ACTIVATE, true, true, loose, "x");
} catch (err4:Error) { threw = true; coerceErr = err4; }
check(threw && coerceErr != null && coerceErr.errorID == 1034, "a non-InteractiveObject relatedObject is TypeError #1034");

trace("screen-mode: all checks passed");
