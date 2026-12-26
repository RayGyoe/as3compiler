// lottie-stage.as -- the ON-STAGE (display-list) half of Lottie, headless.
//
// examples/lottie.as is the OBJECT half: it draws the Lottie into a BitmapData and
// asserts those pixels. That path follows the Skottie handle directly and never
// goes through the compositor, which is exactly where stage 490's defect lived: a
// Lottie changes its own pixels WITHOUT any field write, so nothing marked it
// render-dirty; the enclosing auto-bake was built once and then kept being
// presented while the frames advanced (the stage readback froze on an old frame
// while the object-level draw stayed byte-identical to the reference).
//
// This example puts a Lottie on a real Stage, pumps frames through `stage.render`
// -- the only offscreen entry point that runs the per-frame fingerprint pass, and
// therefore the only one that can reach the auto-baked state -- and asserts the
// COMPOSITED stage pixels after every content-changing call:
//
//   gotoAndStop / seekFrame  frame content moves (green x 40 -> 100)
//   seekTime                 the seconds entry point, same invalidation
//   play + tickLotties()     the per-frame advance (wall clock), same
//   dispose                  the pixels go away
//
// Every one of those is a site that used to change the picture silently. Without
// the render invalidation the assertions below read the frame the subtree was
// baked at, which is what a real window showed (two screenshots a second apart
// had the moving layer in the same place).
//
// Compile: as-aot examples/lottie-stage.as --manifest examples/lottie-stage.build.json --run

import flash.display.BitmapData;
import flash.display.Lottie;
import flash.display.Stage;
import flash.utils.ByteArray;

function check(cond:Boolean, msg:String):void {
  if (!cond) throw new Error("FAIL: " + msg);
}

class LottieStageAssets {
  [Embed(source="lottie-assets/anim.json", mimeType="application/octet-stream")]
  public static const anim:Class;
}

var passed:int = 0;
function ok(label:String, actual:*, expected:*):void {
  if (actual != expected) throw new Error("FAIL " + label + " = " + actual + " (expected " + expected + ")");
  trace("ok   " + label + " = " + actual);
  passed++;
}

var stage:Stage = new Stage();
stage.stageWidth = 200;
stage.stageHeight = 200;

var lt:Lottie = new Lottie(new LottieStageAssets.anim() as ByteArray);
lt.x = 0;
lt.y = 0;
stage.addChild(lt);
lt.gotoAndStop(0);

// Frames through the offscreen paint. This is what runs the fingerprint pass and
// clears the dirty state at end of frame, i.e. what lets a static subtree reach
// the auto-baked state -- without it there is no bake to invalidate.
function pump(n:int):void {
  for (var i:int = 0; i < n; i++) stage.render(200, 200, "temp/lottie-stage.png");
}

// The COMPOSITED stage, not the object: `draw(stage)` goes through the same
// render walk (and therefore the same bakes) the window paint uses.
function snapshot():BitmapData {
  var bd:BitmapData = new BitmapData(200, 200, true, 0);
  bd.draw(stage);
  return bd;
}

function diffCount(a:BitmapData, b:BitmapData):int {
  var n:int = 0;
  for (var y:int = 0; y < 200; y++) {
    for (var x:int = 0; x < 200; x++) {
      if (a.getPixel32(x, y) != b.getPixel32(x, y)) n++;
    }
  }
  return n;
}

// ---- 1. bake the subtree at frame 0 ------------------------------------------
// Geometry comes from the same Skottie reference examples/lottie.as asserts
// against: red (40,40), green (40,120), blue (150,40) at frame 0.
lt.gotoAndStop(0);
pump(6);
var s0:BitmapData = snapshot();
ok("f0 red", s0.getPixel32(40, 40), 0xFFFF0000);
ok("f0 green", s0.getPixel32(40, 120), 0xFF00FF00);
ok("f0 blue", s0.getPixel32(150, 40), 0xFF0000FF);

// ---- 2. seekFrame / gotoAndStop must invalidate the bake ----------------------
lt.gotoAndStop(30);
pump(2);
var s30:BitmapData = snapshot();
ok("f30 green moved", s30.getPixel32(100, 120), 0xFF00FF00);
ok("f30 red still painted", s30.getPixel32(40, 40), 0xFFFF0000);
check(s30.getPixel32(40, 120) != 0xFF00FF00,
      "the green cell left behind at (40,120) is still painted: the bake was not invalidated");

// ---- 3. seekTime (seconds) is the same invalidation ---------------------------
lt.seekTime(1.0);
pump(2);
var sT:BitmapData = snapshot();
ok("seekTime green at frame 30", sT.getPixel32(100, 120), 0xFF00FF00);
check(sT.getPixel32(40, 120) != 0xFF00FF00,
      "seekTime left the old green cell painted: the bake was not invalidated");

// ---- 4. the per-frame advance (play + tickLotties) ---------------------------
// Headless there is no frame loop, so tickLotties() pumps exactly what
// Stage_dispatchFrame pumps in a window build.
lt.gotoAndStop(0);
pump(6);
var base:BitmapData = snapshot();
lt.play();
var t0:int = getTimer();
while (getTimer() - t0 < 150) { }   // ~4.5 frames at 30 fps
tickLotties();
pump(2);
var moved:BitmapData = snapshot();
check(lt.currentFrame > 0.0, "the tick must advance a playing Lottie, frame=" + lt.currentFrame);
var d:int = diffCount(base, moved);
check(d > 0,
      "a tick must invalidate the bake: the composited stage still shows the frame it was baked at (differing pixels = " + d + ")");
trace("ok   tick changed " + d + " composited pixels");
passed++;

// ---- 5. dispose: the pixels go away, so the bake holding them is stale --------
lt.stop();
lt.dispose();
pump(2);
var gone:BitmapData = snapshot();
check(gone.getPixel32(40, 40) != 0xFFFF0000,
      "dispose must invalidate the bake: the red cell is still painted");
check(gone.getPixel32(100, 120) != 0xFF00FF00,
      "dispose must invalidate the bake: the green cell is still painted");
trace("ok   dispose emptied the composited stage");
passed++;

trace("RESULT passed=" + passed + " failed=0");
