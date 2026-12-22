// 阶段四百八十八·十一：G54 剩余的 AIR 面 —— Screen.contentsScaleFactor / mode / modes
// （含 ScreenMode）与软键盘面（needsSoftKeyboard / requestSoftKeyboard / SoftKeyboardEvent）。
//
// 口径全部读自 AIR 官方参考；**本机没有 AIR SDK，未做 adl 实测**（TODO.md 已登记）：
//   * contentsScaleFactor（AIR 50.0）：屏幕的缩放因子（每点多少设备像素）；
//   * mode / modes（AIR 31.0）：移动端两者都答 null、赋值**无效果**；桌面端 mode 可读写，
//     但**只有全屏下才能设**，非全屏设置抛异常；
//   * ScreenMode：四个只读 int（refreshRate 在设备不支持时答 0），参考里**没有构造器**；
//   * needsSoftKeyboard / requestSoftKeyboard()（AIR 2.6）：AIR 在 iOS 上不支持，且
//     「硬件键盘可用或系统不支持虚拟键盘时不弹键盘」⇒ 返回 false；
//   * SoftKeyboardEvent：三个常量 + 五参构造器（**全必填**）+ relatedObject 读写 +
//     triggerType 只读。
// 本示例只钉与主机无关的结构不变量：没有显示模式时 mode/modes 必须**同时**为 null（不是
// 空数组），有显示模式时必须给出真实的 ScreenMode；具体数值随机器而变。
import flash.display.Screen;
import flash.display.ScreenMode;
import flash.display.Sprite;
import flash.events.SoftKeyboardEvent;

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
  // AIR：非全屏下设置 mode 抛异常。
  threw = false;
  try { ms.mode = m; } catch (err2:Error) { threw = true; }
  check(threw, "AIR throws when mode is set outside full-screen");
}

// ScreenMode 在参考里没有构造器：构造必须**报明**，不得交回一个四个 int 全是猜的对象。
threw = false;
try { var sm:ScreenMode = new ScreenMode(); } catch (err3:Error) { threw = true; }
check(threw, "ScreenMode has no public constructor (the AIR reference lists none)");

// ---- 软键盘面 ----
var sp:Sprite = new Sprite();
check(sp.needsSoftKeyboard == false, "needsSoftKeyboard defaults to false");
sp.needsSoftKeyboard = true;
check(sp.needsSoftKeyboard == true, "needsSoftKeyboard is read/write");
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

trace("screen-mode: all checks passed");
