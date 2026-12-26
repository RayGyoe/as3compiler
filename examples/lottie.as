// lottie.as -- E2 Lottie 矢量动画（--features lottie，阶段四百七十五）。
//
// AIR 完全没有矢量动画播放器，所以没有 adl 对照物：验收基准是 **Skottie 自己的参考
// 渲染**（temp/lottie-probe/ref.cc 直接驱动 Animation 逐帧出 PNG），本例的期望值就是
// 那份参考图在对应帧上的像素。三个图层各自钉一件事：
//   static-red   纯形状渲染（不随帧变）
//   moving-green 线性位置动画（钉 seekFrame 的插值，含小数帧）
//   fading-blue  线性透明度动画（钉 alpha 通道）
//
// 上屏走**方案 A**：Skottie 的矢量指令直接 paint 进显示 canvas，不经 BitmapData 中转。
// 本例用 BitmapData.draw(lt) 取像素只是为了**断言**——那条出口是既有 IBitmapDrawable
// 通道白送的，不是上屏路径（docs/zh-cn/lottie.md §3）。
//
// 帧号口径刻意不同于 MovieClip：0 基、可小数（Skottie seekFrame 的原生单位）。
// duration 是秒。见 docs/zh-cn/lottie.md §4.2。

import flash.display.BitmapData;
import flash.display.Lottie;
import flash.utils.ByteArray;
import flash.geom.Matrix;

function check(cond:Boolean, msg:String):void { if (!cond) throw new Error("FAIL: " + msg); }
function eq(label:String, actual:*, expected:*):void {
  if (actual != expected) throw new Error("FAIL " + label + " = " + actual + " (expected " + expected + ")");
  trace("ok   " + label + " = " + actual);
}
function near(label:String, actual:Number, expected:Number, tol:Number):void {
  var d:Number = actual - expected; if (d < 0) d = -d;
  if (d > tol) throw new Error("FAIL " + label + " = " + actual + " (expected " + expected + " +/- " + tol + ")");
  trace("ok   " + label + " = " + actual);
}

class LottieAssets {
  [Embed(source="lottie-assets/anim.json", mimeType="application/octet-stream")]
  public static const anim:Class;
  [Embed(source="lottie-assets/anim-image.json", mimeType="application/octet-stream")]
  public static const animImage:Class;
  [Embed(source="lottie-assets/anim-text.json", mimeType="application/octet-stream")]
  public static const animText:Class;
}

var passed:int = 0;
function ok(label:String, actual:*, expected:*):void { eq(label, actual, expected); passed++; }
function okNear(label:String, actual:Number, expected:Number, tol:Number):void { near(label, actual, expected, tol); passed++; }
// A measured SPAN rather than a centre +/- tolerance: used where the value legitimately
// varies per platform rasterizer (see the M3 text block below).
function okRange(label:String, actual:Number, lo:Number, hi:Number):void {
  if (actual < lo || actual > hi) throw new Error("FAIL " + label + " = " + actual + " (expected " + lo + ".." + hi + ")");
  trace("ok   " + label + " = " + actual);
  passed++;
}

// ---- M1：元信息 + 纯形状 + 插值 + alpha ----
var lt:Lottie = new Lottie(new LottieAssets.anim() as ByteArray);
okNear("animationWidth", lt.animationWidth, 200, 0.001);
okNear("animationHeight", lt.animationHeight, 200, 0.001);
okNear("duration", lt.duration, 2.0, 0.0001);
okNear("fps", lt.fps, 30.0, 0.0001);
okNear("totalFrames", lt.totalFrames, 60.0, 0.0001);
ok("version", lt.version, "5.7.4");
eq("playing-before-play", lt.playing, false);
okNear("currentFrame-initial", lt.currentFrame, 0.0, 0.0001);

var shot:BitmapData = new BitmapData(200, 200, true, 0);

// 参考图 ref-0.png：red(40,40)=(255,0,0,255) green(40,120)=(0,255,0,255)
//                  blue(150,40)=(0,0,255,255) bg(5,190)=(0,0,0,0)
lt.seekFrame(0);
shot.fillRect(shot.rect, 0x00000000);
shot.draw(lt);
ok("f0 red", shot.getPixel32(40, 40), 0xFFFF0000);
ok("f0 green", shot.getPixel32(40, 120), 0xFF00FF00);
ok("f0 blue", shot.getPixel32(150, 40), 0xFF0000FF);
ok("f0 transparent bg", shot.getPixel32(5, 190), 0x00000000);

// 参考图 ref-30.png：green 走到 x=100，blue alpha=128
lt.seekFrame(30);
shot.fillRect(shot.rect, 0x00000000);
shot.draw(lt);
ok("f30 green moved", shot.getPixel32(100, 120), 0xFF00FF00);
ok("f30 green origin empty", shot.getPixel32(40, 120), 0x00000000);
okNear("f30 blue alpha", shot.getPixel32(150, 40) >>> 24, 128, 2);

// 参考图 ref-45.png：blue alpha=64
lt.seekFrame(45);
shot.fillRect(shot.rect, 0x00000000);
shot.draw(lt);
okNear("f45 blue alpha", shot.getPixel32(150, 40) >>> 24, 64, 2);

// 小数帧有意义（Skottie 原生单位）：参考图 ref-59.5.png blue alpha=2
lt.seekFrame(59.5);
shot.fillRect(shot.rect, 0x00000000);
shot.draw(lt);
okNear("f59.5 blue alpha", shot.getPixel32(150, 40) >>> 24, 2, 2);
okNear("currentFrame after seek", lt.currentFrame, 59.5, 0.0001);

// seekTime 是秒：1.0s == frame 30
lt.seekTime(1.0);
okNear("seekTime maps to frame", lt.currentFrame, 30.0, 0.0001);

// 显示盒 = 内在尺寸（未缩放时）
okNear("width", lt.width, 200, 0.001);
okNear("height", lt.height, 200, 0.001);

// 矢量分辨率无关：用 2 倍矩阵 draw，内容按矢量重画而不是放大一张位图。
// 注意 BitmapData.draw 会**忽略源对象自身的 placement 变换**（AIR 口径，runtime
// 在 draw 前把 x/y/scale/rotation/matrix 归零再还原），所以缩放必须走 matrix 参数。
lt.seekFrame(0);
var big:BitmapData = new BitmapData(400, 400, true, 0);
big.draw(lt, new Matrix(2, 0, 0, 2, 0, 0));
ok("scaled red still solid", big.getPixel32(80, 80), 0xFFFF0000);
ok("scaled green still solid", big.getPixel32(80, 240), 0xFF00FF00);
ok("scaled bg still transparent", big.getPixel32(10, 380), 0x00000000);

// play/stop 状态机
lt.play();
eq("playing-after-play", lt.playing, true);
lt.stop();
eq("playing-after-stop", lt.playing, false);
lt.gotoAndStop(15);
okNear("gotoAndStop frame", lt.currentFrame, 15.0, 0.0001);
eq("gotoAndStop not playing", lt.playing, false);
lt.gotoAndPlay(0);
eq("gotoAndPlay playing", lt.playing, true);
lt.stop();

// dispose 释放句柄，getter 归零（不崩、不 double free）
lt.dispose();
okNear("duration after dispose", lt.duration, 0.0, 0.0001);
eq("playing after dispose", lt.playing, false);
lt.dispose();   // 二次 dispose 必须安全
ok("double dispose safe", true, true);

// ---- M2：内嵌 base64 图片资产（data: URI）----
var li:Lottie = new Lottie(new LottieAssets.animImage() as ByteArray);
okNear("image anim width", li.animationWidth, 200, 0.001);
li.seekFrame(0);
var ishot:BitmapData = new BitmapData(200, 200, true, 0);
ishot.draw(li);
// 图片层：4x4 纯红 PNG 放大 10 倍置于 (100,170)，锚点 (2,2) ⇒ 覆盖 x,y in [80,120)x[150,190)
ok("embedded image asset drawn", ishot.getPixel32(100, 170), 0xFFFF0000);
ok("image asset outside transparent", ishot.getPixel32(140, 170), 0x00000000);
li.dispose();

// ---- M3：文字层（Skottie Shaper + 平台字体管理器）----
// 包围盒 x in [60,139]、y in [83,99] —— **四端逐字相同**（几何与光栅器无关，故钉精确值）。
// 白色字形**覆盖像素数**是抗锯齿覆盖度，随平台字体光栅器变（同一份素材、同一帧实测）：
//   macOS CoreText 263 · web FreeType 259 · Windows DirectWrite 275 · Windows GDI 278
// Windows 的 278 **不是我们的渲染偏差**：与同平台 Skottie 直驱基准（temp/lottie-probe/ref.cc，
// GDI 字体管理器）逐字节比对 200x200 = 40000 像素，**差异 0 字节**（docs/zh-cn/lottie.md §6.2）。
// 故覆盖像素数钉**实测跨度带**（250..290），带宽按四端实测值定，不是为了迁就某台机器：
// 层被丢掉（count=0）或换错字体（数百偏差）仍然必红。
// 字体用 Arial：macOS CoreText 有它，web 侧也能用 examples/web/fonts/Arial.ttf 注入，
// Windows 由 GDI 主层解析（DirectWrite 只做逐字符回退，见 vendor/skia_glue.cc 的 SkAirFontMgr），
// 所以同一份素材四端都能渲染（web 沙箱没有系统字体，见 html5-web.md §3）。
// 字体表来自 JSON 的 fonts.list（fName 必须与文字层的 f 一致），缺了它 Skottie
// 报 "Unknown font" 并丢掉整个文字层 —— 这是实装时踩到的真坑，钉在这里。
var ltxt:Lottie = new Lottie(new LottieAssets.animText() as ByteArray);
ltxt.seekFrame(0);
var tshot:BitmapData = new BitmapData(200, 200, true, 0);
tshot.draw(ltxt);
var whiteCount:int = 0;
var minX:int = 200, maxX:int = -1, minY:int = 200, maxY:int = -1;
for (var ty:int = 0; ty < 200; ty++) {
  for (var tx:int = 0; tx < 200; tx++) {
    if (tshot.getPixel32(tx, ty) == 0xFFFFFFFF) {
      whiteCount++;
      if (tx < minX) minX = tx;
      if (tx > maxX) maxX = tx;
      if (ty < minY) minY = ty;
      if (ty > maxY) maxY = ty;
    }
  }
}
trace("text metrics count=" + whiteCount + " bbox=" + minX + "," + maxX + "," + minY + "," + maxY);
okRange("text glyph pixel count", whiteCount, 250, 290);
ok("text bbox minX", minX, 60);
ok("text bbox maxX", maxX, 139);
ok("text bbox minY", minY, 83);
ok("text bbox maxY", maxY, 99);
ltxt.dispose();

// ---- 失败路径：响亮报错，不静默出空动画 ----
var threw:Boolean = false;
try { new Lottie("this is not json"); } catch (e:Error) { threw = true; }
eq("invalid json throws", threw, true);

var threw2:Boolean = false;
try { new Lottie(42); } catch (e2:Error) { threw2 = true; }
eq("wrong source type throws", threw2, true);

// 空 Lottie（未 load）的 getter 全 0，不崩
var empty:Lottie = new Lottie();
okNear("empty duration", empty.duration, 0.0, 0.0001);
okNear("empty currentFrame", empty.currentFrame, 0.0, 0.0001);
eq("empty playing", empty.playing, false);
empty.play();   // 无句柄时 play 是安全 no-op
eq("empty play noop", empty.playing, false);

trace("RESULT passed=" + passed + " failed=0");