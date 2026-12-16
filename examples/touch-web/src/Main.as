package demo {
  import flash.display.Sprite;
  import flash.display.Shape;
  import flash.events.Event;
  import flash.events.TouchEvent;
  import flash.system.Capabilities;
  import flash.system.System;
  import flash.ui.Multitouch;
  import flash.ui.MultitouchInputMode;

  // Web-arm touch probe (阶段四百八十五 M3). Unlike examples/touch it does NOT inject
  // anything: a browser has no SDL queue, so this probe waits for REAL DOM touch
  // events (driven by CDP / a touch device) and validates the same contract the
  // native arm asserts:
  //
  //   * the event type is one of touchBegin / touchMove / touchEnd;
  //   * exactly one finger owns isPrimaryTouchPoint at a time, and a finger keeps
  //     that role for its whole life (the latch lives in vendor/web_glue.cc);
  //   * stage coordinates are finite and inside the stage;
  //   * pressure is 1.0 -- Emscripten's touch struct carries no `force`, and AIR
  //     documents 1.0 as the value when the device cannot report pressure;
  //   * an id never speaks again after its touchEnd.
  //
  // Build + drive:
  //   node src/index.ts --air-app examples/touch-web/app.xml --main-class Main \
  //     --target wasm --package web -o temp/touchweb
  //   # serve temp/touchweb.* and dispatch DOM TouchEvents on #canvas
  public class Main extends Sprite {
    private var frames:int = 0;
    private var events:int = 0;
    private var fails:Array = [];
    private var down:Object = {};      // id -> true while the finger is down
    private var primaryId:int = -1;    // the id that owns isPrimaryTouchPoint
    private var ended:Object = {};     // id -> true once it has lifted
    private var wasPrimary:Object = {}; // id -> the primary flag it began with

    public function Main() {
      if (stage) start(); else addEventListener(Event.ADDED_TO_STAGE, onAdded);
    }
    private function onAdded(e:Event):void { removeEventListener(Event.ADDED_TO_STAGE, onAdded); start(); }

    private function start():void {
      Multitouch.inputMode = MultitouchInputMode.TOUCH_POINT;
      var s:Shape = new Shape();
      s.graphics.beginFill(0x3366CC, 1.0); s.graphics.drawRect(0, 0, 300, 200); s.graphics.endFill();
      addChild(s);
      stage.addEventListener(TouchEvent.TOUCH_BEGIN, onTouch);
      stage.addEventListener(TouchEvent.TOUCH_MOVE, onTouch);
      stage.addEventListener(TouchEvent.TOUCH_END, onTouch);
      addEventListener(Event.ENTER_FRAME, onFrame);
      trace("touchweb: ready caps maxTouchPoints=" + Multitouch.maxTouchPoints
            + " supportsTouchEvents=" + Multitouch.supportsTouchEvents
            + " touchscreenType=" + Capabilities.touchscreenType
            + " stage=" + stage.stageWidth + "x" + stage.stageHeight);
    }

    private function onTouch(e:TouchEvent):void {
      events++;
      var id:int = e.touchPointID;
      trace("touchweb: " + e.type + " id=" + id + " primary=" + e.isPrimaryTouchPoint
            + " stage=" + e.stageX + "," + e.stageY + " pressure=" + e.pressure);

      if (e.type != TouchEvent.TOUCH_BEGIN && e.type != TouchEvent.TOUCH_MOVE && e.type != TouchEvent.TOUCH_END) {
        fails.push("type=" + e.type);
      }
      if (ended[id] == true) fails.push("id " + id + " spoke after its touchEnd");
      // Exactly one finger owns the role, so a second claim while another owns it is
      // a latch bug. Checked BEFORE the bookkeeping below, which clears the owner on
      // a touchEnd (checking afterwards made the probe fail its own contract).
      if (e.isPrimaryTouchPoint && primaryId != -1 && primaryId != id) {
        fails.push("id " + id + " claimed primary while " + primaryId + " owns it");
      }
      if (e.type == TouchEvent.TOUCH_BEGIN) {
        if (down[id] == true) fails.push("id " + id + " began twice");
        down[id] = true;
        wasPrimary[id] = e.isPrimaryTouchPoint;
        if (e.isPrimaryTouchPoint) primaryId = id;
      } else if (e.type == TouchEvent.TOUCH_END) {
        if (down[id] != true) fails.push("id " + id + " ended without a begin");
        // A finger keeps the role for its whole life: the latch is released only by
        // its own touchEnd.
        if (wasPrimary[id] == true && !e.isPrimaryTouchPoint) fails.push("id " + id + " lost primary before its end");
        delete down[id];
        ended[id] = true;
        if (primaryId == id) primaryId = -1;
      } else {
        if (down[id] != true) fails.push("id " + id + " moved without a begin");
        if (wasPrimary[id] == true && !e.isPrimaryTouchPoint) fails.push("id " + id + " lost primary mid-life");
      }
      if (isNaN(e.stageX) || isNaN(e.stageY)) fails.push("stage coords are NaN");
      if (e.stageX < 0 || e.stageY < 0 || e.stageX > stage.stageWidth || e.stageY > stage.stageHeight) {
        fails.push("stage coords outside the stage: " + e.stageX + "," + e.stageY);
      }
      if (e.pressure != 1.0) fails.push("pressure=" + e.pressure + " (the web arm has no force; AIR says 1.0)");
    }

    private function onFrame(e:Event):void {
      frames++;
      // Report once a handful of events arrived, or after ~20 s of idling.
      if (events >= 6 || frames == 1200) report();
    }

    private function report():void {
      trace("touchweb: events=" + events);
      if (events == 0) { trace("touchweb: NO EVENTS (drive #canvas with DOM TouchEvents)"); return; }
      if (fails.length == 0) { trace("touchweb: OK"); System.exit(0); }
      else { trace("touchweb: FAIL " + fails.join("; ")); System.exit(1); }
    }
  }
}
