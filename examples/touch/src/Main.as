package demo {
  import flash.display.Sprite;
  import flash.display.Shape;
  import flash.events.Event;
  import flash.events.TouchEvent;
  import flash.system.Capabilities;
  import flash.system.System;
  import flash.ui.Multitouch;
  import flash.ui.MultitouchInputMode;

  // Touch-dispatch probe (阶段四百八十三 M1). No touch hardware is involved: every
  // finger event is pushed into SDL's queue through Stage.dispatchTouch, so the whole
  // path -- normalized->window conversion, primary latch, on_touch routing, hit test,
  // TouchEvent construction and bubbling -- runs for real.
  public class Main extends Sprite {
    private var n:int = 0;
    private var types:Array = [];
    private var ids:Array = [];
    private var prims:Array = [];
    private var xs:Array = [];
    private var ys:Array = [];
    private var ps:Array = [];
    private var defaultMode:String = "";

    public function Main() {
      if (stage) start(); else addEventListener(Event.ADDED_TO_STAGE, onAdded);
    }
    private function onAdded(e:Event):void { removeEventListener(Event.ADDED_TO_STAGE, onAdded); start(); }

    private function start():void {
      // AIR's documented default is GESTURE; this backend dispatches no TouchEvent in
      // that mode (no gesture recognition exists), so the probe opts in explicitly.
      defaultMode = Multitouch.inputMode;
      Multitouch.inputMode = MultitouchInputMode.TOUCH_POINT;
      var s:Shape = new Shape();
      s.graphics.beginFill(0x3366CC, 1.0); s.graphics.drawRect(0, 0, 300, 200); s.graphics.endFill();
      addChild(s);
      stage.addEventListener(TouchEvent.TOUCH_BEGIN, onTouch);
      stage.addEventListener(TouchEvent.TOUCH_MOVE, onTouch);
      stage.addEventListener(TouchEvent.TOUCH_END, onTouch);
      addEventListener(Event.ENTER_FRAME, onFrame);
      trace("touchprobe: start inputMode=" + Multitouch.inputMode + " default=" + defaultMode);
      trace("touchprobe: caps maxTouchPoints=" + Multitouch.maxTouchPoints
            + " supportsTouchEvents=" + Multitouch.supportsTouchEvents
            + " supportsGestureEvents=" + Multitouch.supportsGestureEvents
            + " supportedGestures=" + Multitouch.supportedGestures
            + " touchscreenType=" + Capabilities.touchscreenType);
    }

    private function onTouch(e:TouchEvent):void {
      types.push(e.type);
      ids.push(e.touchPointID);
      prims.push(e.isPrimaryTouchPoint);
      xs.push(e.stageX);
      ys.push(e.stageY);
      ps.push(e.pressure);
      trace("touchprobe: " + e.type + " id=" + e.touchPointID + " primary=" + e.isPrimaryTouchPoint
            + " stage=" + e.stageX + "," + e.stageY + " pressure=" + e.pressure);
    }

    private function onFrame(e:Event):void {
      n++;
      // finger 7: down, move, up -- it is the FIRST finger down, so it owns the
      // primary role for its whole life.
      if (n == 3) stage.dispatchTouch(7, 40.0, 60.0, 0.5, "touchBegin");
      if (n == 5) stage.dispatchTouch(7, 50.0, 70.0, 0.6, "touchMove");
      if (n == 7) stage.dispatchTouch(7, 50.0, 70.0, 0.0, "touchEnd");
      // finger 9 goes down while no other finger is down (7 already lifted), so it
      // becomes primary too; a second finger while 9 is down would NOT be.
      if (n == 8) stage.dispatchTouch(9, 120.0, 30.0, 0.4, "touchBegin");
      if (n == 9) stage.dispatchTouch(11, 200.0, 150.0, 0.3, "touchBegin");
      if (n == 10) stage.dispatchTouch(11, 200.0, 150.0, 0.0, "touchEnd");
      if (n == 11) stage.dispatchTouch(9, 120.0, 30.0, 0.0, "touchEnd");
      // inputMode gate: with "none" AIR dispatches nothing, and neither do we.
      if (n == 12) { Multitouch.inputMode = MultitouchInputMode.NONE; stage.dispatchTouch(13, 10.0, 10.0, 0.5, "touchBegin"); }
      if (n == 16) report();
    }

    private function report():void {
      var fails:Array = [];
      if (types.length != 7) fails.push("count=" + types.length + " (want 7)");
      // ---- the capability contract (阶段四百八十四) ----
      if (defaultMode != MultitouchInputMode.GESTURE) fails.push("default inputMode=" + defaultMode);
      if (Multitouch.maxTouchPoints < 0) fails.push("maxTouchPoints=" + Multitouch.maxTouchPoints);
      if (Multitouch.supportsGestureEvents != false) fails.push("supportsGestureEvents must be false");
      if (Multitouch.supportedGestures != null) fails.push("supportedGestures must be null");
      var tst:String = Capabilities.touchscreenType;
      if (tst != "none" && tst != "finger") fails.push("touchscreenType=" + tst);
      var wantTypes:Array = ["touchBegin", "touchMove", "touchEnd", "touchBegin", "touchBegin", "touchEnd", "touchEnd"];
      var wantIds:Array = [7, 7, 7, 9, 11, 11, 9];
      var wantPrim:Array = [true, true, true, true, false, false, true];
      var wantX:Array = [40.0, 50.0, 50.0, 120.0, 200.0, 200.0, 120.0];
      var wantY:Array = [60.0, 70.0, 70.0, 30.0, 150.0, 150.0, 30.0];
      var wantP:Array = [0.5, 0.6, 0.0, 0.4, 0.3, 0.0, 0.0];
      for (var i:int = 0; i < types.length && i < 7; i++) {
        if (types[i] != wantTypes[i]) fails.push("type[" + i + "]=" + types[i]);
        if (ids[i] != wantIds[i]) fails.push("id[" + i + "]=" + ids[i]);
        if (prims[i] != wantPrim[i]) fails.push("primary[" + i + "]=" + prims[i]);
        if (Math.abs(xs[i] - wantX[i]) > 0.5) fails.push("stageX[" + i + "]=" + xs[i]);
        if (Math.abs(ys[i] - wantY[i]) > 0.5) fails.push("stageY[" + i + "]=" + ys[i]);
        if (Math.abs(ps[i] - wantP[i]) > 0.001) fails.push("pressure[" + i + "]=" + ps[i]);
      }
      trace("touchprobe: events=" + types.length);
      if (fails.length == 0) {
        trace("touchprobe: OK");
        System.exit(0);
      } else {
        trace("touchprobe: FAIL " + fails.join("; "));
        System.exit(1);
      }
    }
  }
}
