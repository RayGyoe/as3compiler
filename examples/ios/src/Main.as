package demo {
  import flash.display.Sprite;
  import flash.display.Shape;
  import flash.events.Event;
  import flash.events.TouchEvent;
  import flash.system.Capabilities;
  import flash.ui.Multitouch;

  // iOS window-arm probe (阶段四百八十八).
  //
  // It is a PROBE, not an assertion suite: the iOS half of what it reports (the
  // stage size, the frame count, the presented pixels, the dispatched touches) can
  // only be observed on a Simulator or a device, and the example suite has neither.
  // The suite therefore compiles and links it on the host; the measured iOS runs
  // are recorded in examples/ios/README.md and docs/zh-cn/ios.md.
  //
  // What it deliberately keeps doing forever: an iOS app does not exit when the
  // program is done, so the frame loop stays alive for as long as the window does.
  public class Main extends Sprite {
    private var n:int = 0;
    private var box:Shape;

    public function Main() {
      if (stage) start(); else addEventListener(Event.ADDED_TO_STAGE, onAdded);
    }
    private function onAdded(e:Event):void {
      removeEventListener(Event.ADDED_TO_STAGE, onAdded);
      start();
    }
    private function start():void {
      trace("iosprobe: stage " + stage.stageWidth + "x" + stage.stageHeight);
      trace("iosprobe: caps maxTouchPoints=" + Multitouch.maxTouchPoints
            + " supportsTouchEvents=" + Multitouch.supportsTouchEvents
            + " touchscreenType=" + Capabilities.touchscreenType);
      // TOUCH_POINT is what makes this backend dispatch TouchEvent at all; AIR's
      // default is "gesture" and no gesture recognition is implemented.
      Multitouch.inputMode = "touchPoint";

      box = new Shape();
      box.graphics.beginFill(0x00FF00);
      box.graphics.drawRect(20, 20, 200, 120);
      box.graphics.endFill();
      addChild(box);

      addEventListener(Event.ENTER_FRAME, onFrame);
      addEventListener(TouchEvent.TOUCH_BEGIN, onTouch);
      addEventListener(TouchEvent.TOUCH_MOVE, onTouch);
      addEventListener(TouchEvent.TOUCH_END, onTouch);
    }
    private function onFrame(e:Event):void {
      n++;
      if (n == 5) trace("iosprobe: frames ok");
      // The box moves every frame, so a screenshot that only ever shows the FIRST
      // presented frame is obvious instead of looking like a working render.
      box.x = (n % 120);
      box.y = 40 + (n % 40);
    }
    private function onTouch(e:TouchEvent):void {
      trace("iosprobe: " + e.type + " id=" + e.touchPointID
            + " primary=" + e.isPrimaryTouchPoint
            + " stage=" + e.stageX + "," + e.stageY);
    }
  }
}
