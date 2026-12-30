// keyboard-web.as — web 键盘输入验收示例（阶段五百一十二，--target wasm --package web）。
//
// 演示并自验 web 端的键盘链路（vendor/web_glue.cc 的 DOM 键盘事件 → AIR KeyboardEvent）：
//   1. keyDown 先于 textInput，二者先于 TextField 的 change（AIR 实测顺序）；
//   2. keyCode 用 flash.ui.Keyboard 常量核对（字母 65..90、数字 48..57、LEFTBRACKET 219、方向键 37..40）；
//   3. 修饰键（Shift/Ctrl）与 Shift+字母的 charCode；
//   4. keyDown 上 preventDefault() 吞掉对应 textInput（按 B 不进入文本）；
//   5. window 失焦释放所有按住键（合成 keyUp，不会卡住移动键）。
//
// 编译（需 Emscripten SDK + wasm 版 Skia，见 docs/zh-cn/html5-web.md）：
//   as-aot examples/web/keyboard-web.as --manifest examples/web/keyboard-web.build.json
// 产物在 examples/web/ 下：keyboard-web.html + keyboard-web.js + keyboard-web.wasm，经 HTTP 打开。

import flash.display.Shape;
import flash.display.Stage;
import flash.events.KeyboardEvent;
import flash.events.TextEvent;
import flash.events.Event;
import flash.text.TextField;
import flash.text.TextFieldType;

var stage:Stage = new Stage();

var bg:Shape = new Shape();
bg.graphics.beginFill(0x1E2A38);
bg.graphics.drawRect(0, 0, 720, 480);
bg.graphics.endFill();
stage.addChild(bg);

var tf:TextField = new TextField();
tf.type = TextFieldType.INPUT;
tf.selectable = true;
tf.border = true;
tf.text = "";
tf.x = 20;
tf.y = 20;
tf.width = 680;
tf.height = 32;
stage.addChild(tf);

var view:TextField = new TextField();
view.selectable = true;
view.textColor = 0xDDEEFF;
view.x = 20;
view.y = 64;
view.width = 680;
view.height = 380;
view.multiline = true;
view.wordWrap = true;
stage.addChild(view);

var lines:Array = [];
function log(s:String):void {
    lines.push(s);
    if (lines.length > 30) lines.shift();
    view.text = lines.join("\n");
    trace("[WebKey] " + s);
}

log("Ready: type into the focused field. B is preventDefault()ed.");

stage.addEventListener(KeyboardEvent.KEY_DOWN, function(e:KeyboardEvent):void {
    log("down kc=" + e.keyCode + " cc=" + e.charCode
        + " ctrl=" + (e.ctrlKey ? 1 : 0) + " alt=" + (e.altKey ? 1 : 0)
        + " shift=" + (e.shiftKey ? 1 : 0));
    if (e.keyCode == 66) {   // Keyboard.B
        e.preventDefault();
        log("  B cancelled -> no textInput");
    }
});

stage.addEventListener(KeyboardEvent.KEY_UP, function(e:KeyboardEvent):void {
    log("up kc=" + e.keyCode + " cc=" + e.charCode);
});

stage.addEventListener(TextEvent.TEXT_INPUT, function(e:TextEvent):void {
    log("text " + e.text);
});

tf.addEventListener(Event.CHANGE, function(e:Event):void {
    log("change [" + tf.text + "]");
});

stage.addEventListener(Event.ENTER_FRAME, function(e:Event):void {
    // Keep focus on the editable field so typed characters land in it, while
    // stage still sees bubbled keyDown/keyUp and events for other focus targets.
    if (stage.focus != tf) stage.focus = tf;
});

stage.showWindow(720, 480, "Web Keyboard Example");
