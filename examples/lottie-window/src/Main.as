package demo {
  import flash.display.Lottie;
  import flash.display.Shape;
  import flash.display.Sprite;
  import flash.events.Event;
  import flash.events.KeyboardEvent;
  import flash.events.MouseEvent;
  import flash.ui.Keyboard;
  import flash.utils.ByteArray;

  // A windowed Lottie demo -- the one example where the animation is actually
  // VISIBLE: a real display object on the stage, its vector ops painted straight
  // into the display canvas (docs/zh-cn/lottie.md §3), composed on the GPU because
  // the descriptor asks for <renderMode>direct</renderMode> (Windows D3D12 /
  // macOS Metal).
  //
  // examples/lottie.as is the headless counterpart: it never touches the stage and
  // only reads pixels back out of a BitmapData to assert them.
  //
  //   click / DOWN     next animation
  //   UP               previous animation
  //   1 .. 5           jump straight to an animation
  //   SPACE            play / pause (remembered across switches)
  //   LEFT / RIGHT     step one frame (pauses)
  //   R                restart from frame 0
  public class Main extends Sprite {
    private static const COUNT:int = 5;

    private var bg:Shape;
    private var lt:Lottie = null;
    private var index:int = 0;
    private var frames:int = 0;
    private var paused:Boolean = false;

    public function Main() {
      if (stage) start(); else addEventListener(Event.ADDED_TO_STAGE, onAdded);
    }

    private function onAdded(e:Event):void {
      removeEventListener(Event.ADDED_TO_STAGE, onAdded);
      start();
    }

    private function start():void {
      bg = new Shape();
      bg.graphics.beginFill(0x202020, 1.0);
      bg.graphics.drawRect(0, 0, stage.stageWidth, stage.stageHeight);
      bg.graphics.endFill();
      addChild(bg);

      stage.addEventListener(MouseEvent.CLICK, onClick);
      stage.addEventListener(KeyboardEvent.KEY_DOWN, onKey);
      addEventListener(Event.ENTER_FRAME, onFrame);

      show(0);
      trace("lottie-window: stage=" + stage.stageWidth + "x" + stage.stageHeight);
    }

    // The assets are instantiated straight off the qualified static members.
    // `new Assets.anim()` reads the Class VALUE `Assets.anim` holds and
    // instantiates it, which is why the reachability closure has to follow the
    // QUALIFIER (`Assets`) as well as the dotted name (src/reach.ts, `New` case).
    private function assetBytes(i:int):ByteArray {
      if (i == 0) return new Assets.anim() as ByteArray;
      if (i == 1) return new Assets.animImage() as ByteArray;
      if (i == 2) return new Assets.animText() as ByteArray;
      if (i == 3) return new Assets.confetti() as ByteArray;
      return new Assets.error404() as ByteArray;
    }

    private function assetName(i:int):String {
      if (i == 0) return "shapes";
      if (i == 1) return "image";
      if (i == 2) return "text";
      if (i == 3) return "confetti";
      return "error404";
    }

    private function show(i:int):void {
      if (lt != null) {
        removeChild(lt);
        lt.dispose();
        lt = null;
      }
      index = ((i % COUNT) + COUNT) % COUNT;
      lt = new Lottie(assetBytes(index));

      // Fit the intrinsic box into the stage, both ways: the downloaded assets are
      // 609x812 and 512x512 while the stage is 480x360, and the built-in ones are
      // 200x200. A Lottie is vector, so scaling it stays crisp -- the same property
      // examples/lottie.as pins with a 2x matrix draw.
      var margin:Number = 20;
      var sx:Number = (stage.stageWidth - margin * 2) / lt.animationWidth;
      var sy:Number = (stage.stageHeight - margin * 2) / lt.animationHeight;
      var s:Number = sx < sy ? sx : sy;
      lt.scaleX = s;
      lt.scaleY = s;
      lt.x = (stage.stageWidth - lt.animationWidth * s) / 2;
      lt.y = (stage.stageHeight - lt.animationHeight * s) / 2;
      lt.loop = true;
      addChild(lt);
      if (paused) lt.gotoAndStop(0); else lt.play();

      if (stage.nativeWindow != null) {
        stage.nativeWindow.title = "Lottie - " + assetName(index)
          + " (" + (index + 1) + "/" + COUNT + ")";
      }
      trace("lottie-window: showing " + assetName(index)
            + " [" + (index + 1) + "/" + COUNT + "]"
            + " size=" + lt.animationWidth + "x" + lt.animationHeight
            + " duration=" + lt.duration + " fps=" + lt.fps
            + " frames=" + lt.totalFrames
            + " scale=" + s + " at " + lt.x + "," + lt.y
            + " playing=" + lt.playing);
    }

    private function onClick(e:MouseEvent):void {
      show(index + 1);
    }

    private function onKey(e:KeyboardEvent):void {
      if (lt == null) return;
      var k:int = e.keyCode;
      if (k == Keyboard.SPACE) {
        paused = !paused;
        if (paused) lt.stop(); else lt.play();
        trace("lottie-window: playing=" + lt.playing);
      } else if (k == Keyboard.RIGHT) {
        paused = true;
        lt.gotoAndStop(lt.currentFrame + 1);
      } else if (k == Keyboard.LEFT) {
        paused = true;
        lt.gotoAndStop(lt.currentFrame - 1);
      } else if (k == 82) {          // R
        paused = false;
        lt.gotoAndPlay(0);
      } else if (k == Keyboard.DOWN) {
        show(index + 1);
      } else if (k == Keyboard.UP) {
        show(index - 1);
      } else if (k >= Keyboard.NUMBER_1 && k <= Keyboard.NUMBER_5) {
        show(k - Keyboard.NUMBER_1);
      }
    }

    private function onFrame(e:Event):void {
      frames++;
      if (lt != null && (frames % 60) == 0) {
        trace("lottie-window: frames=" + frames + " frame=" + lt.currentFrame
              + " playing=" + lt.playing);
      }
    }
  }
}
