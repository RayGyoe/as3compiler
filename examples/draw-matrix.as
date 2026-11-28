// draw-matrix.as — BitmapData.draw 的矩阵采样几何保真（DM 轮，adl 51.4.1 三方对照）。
//
// 背景：CutPilot 曾报「bd.draw 的 scale+translate 对 setVector 写入的 bd 错切」并以应用层
// 整数双线性烘焙规避。DM 轮实测（temp/drawprobe/ + adl oracle）：整数矩阵在 HEAD 三方
// （AIR / runtime / 独立模型）逐字一致 —— 历史「错切」已被 MAC-5 的 rs=1 修复覆盖；
// 真缺陷是**分数 scale+translate 的边界整行透明**：预合成逆平移 itx/ity 再相加在映射坐标
// 恰为整数的行上 catastrophic cancellation（id*(dy+0.5)+ity = -2e-16 ⇒ floor=-1）。
// 修：先减平移、先乘后除 (d*ax - c*ay)/det，逐 texel 直接求值（不增量累加）。
//
// 期望模型独立于 runtime：逆矩阵映射 dest 中心 → src；nearest=floor；bilinear=u-0.5
// 四抽头、权重预乘序与 runtime 同序。只比内部点（四抽头全在源内），避开边缘夹取口径。
// 残留报明：AIR 在精确整数边界做部分 alpha 混合、smoothing 通道有 ±1 级差异（滤波考古，
// 见 docs/zh-cn/repaint-boundary.md DM 段），本例钉的是几何不丢失 + 模型逐字一致。

import flash.display.BitmapData;
import flash.geom.Matrix;
import flash.geom.Rectangle;
import flash.geom.Point;

function check(cond:Boolean, msg:String):void { if (!cond) throw new Error("FAIL: " + msg); }

var W:int = 16;
var H:int = 12;
function px(x:int, y:int):uint {
  return 0xFF000000 | ((x * 17) << 16) | ((y * 23) << 8) | ((x * 7 + y * 13) & 0xFF);
}
var srcV:BitmapData = new BitmapData(W, H, true, 0);
var vv:Vector.<uint> = new Vector.<uint>();
for (var y:int = 0; y < H; y++) for (var x:int = 0; x < W; x++) vv.push(px(x, y));
srcV.setVector(srcV.rect, vv);
var srcC:BitmapData = new BitmapData(W, H, true, 0);
srcC.copyPixels(srcV, srcV.rect, new Point(0, 0));

function invU(m:Matrix, dx:Number, dy:Number):Number {
  var det:Number = m.a * m.d - m.b * m.c;
  return (m.d * (dx + 0.5 - m.tx) - m.c * (dy + 0.5 - m.ty)) / det;
}
function invV(m:Matrix, dx:Number, dy:Number):Number {
  var det:Number = m.a * m.d - m.b * m.c;
  return (-m.b * (dx + 0.5 - m.tx) + m.a * (dy + 0.5 - m.ty)) / det;
}
function near(u:Number, v:Number):uint {
  var sx:int = int(Math.floor(u));
  var sy:int = int(Math.floor(v));
  if (sx < 0 || sy < 0 || sx >= W || sy >= H) return 0;
  return px(sx, sy);
}
function bili(u:Number, v:Number):uint {
  var fu:Number = u - 0.5;
  var fv:Number = v - 0.5;
  var x0:int = int(Math.floor(fu));
  var y0:int = int(Math.floor(fv));
  if (x0 < 0 || y0 < 0 || x0 + 1 >= W || y0 + 1 >= H) return 0xFFFFFFFF; // 哨兵：跳过
  var fx:Number = fu - x0;
  var fy:Number = fv - y0;
  var w00:Number = (1 - fx) * (1 - fy);
  var w10:Number = fx * (1 - fy);
  var w01:Number = (1 - fx) * fy;
  var w11:Number = fx * fy;
  var c00:uint = px(x0, y0);
  var c10:uint = px(x0 + 1, y0);
  var c01:uint = px(x0, y0 + 1);
  var c11:uint = px(x0 + 1, y0 + 1);
  var out:uint = 0xFF000000;
  for (var ch:int = 0; ch < 3; ch++) {
    var sh:int = ch * 8;
    var val:Number = ((c00 >> sh) & 0xFF) * w00 + ((c10 >> sh) & 0xFF) * w10
      + ((c01 >> sh) & 0xFF) * w01 + ((c11 >> sh) & 0xFF) * w11;
    out |= (uint(Math.floor(val + 0.5)) & 0xFF) << sh;
  }
  return out;
}
function run(tag:String, s:BitmapData, m:Matrix, smooth:Boolean, dw:int, dh:int):void {
  var dst:BitmapData = new BitmapData(dw, dh, true, 0);
  dst.draw(s, m, null, null, null, smooth);
  var dv:Vector.<uint> = dst.getVector(dst.rect);
  var n:int = 0;
  for (var dy:int = 0; dy < dh; dy++) for (var dx:int = 0; dx < dw; dx++) {
    var u:Number = invU(m, dx, dy);
    var v:Number = invV(m, dx, dy);
    var want:uint = smooth ? bili(u, v) : near(u, v);
    if (want == 0xFFFFFFFF) continue;
    n++;
    check(dv[dy * dw + dx] == want, tag + ' d(' + dx + ',' + dy + ') got='
      + dv[dy * dw + dx].toString(16) + ' want=' + want.toString(16));
  }
  check(n > 0, tag + ' compared points');
}
var m1:Matrix = new Matrix();
m1.scale(1.5, 1.5); m1.translate(7.25, 2.5);
run('frac1.5+tr', srcV, m1, false, 40, 30);
var m2:Matrix = new Matrix();
m2.scale(2, 3); m2.translate(-4, 1);
run('nonuni2x3', srcV, m2, false, 40, 40);
var m3:Matrix = new Matrix();
m3.scale(1.7, 1.7); m3.rotate(0.5236); m3.translate(20, 6);
run('rot30+1.7', srcV, m3, false, 48, 40);
var m4:Matrix = new Matrix();
m4.scale(0.5, 0.5); m4.translate(2, 1);
run('min0.5', srcV, m4, false, 12, 10);
run('frac-smooth', srcV, m1, true, 40, 30);
run('frac-copyPixels', srcC, m1, false, 40, 30);
var m6:Matrix = new Matrix();
m6.scale(2, 2); m6.translate(3.5, 5.5);
run('halftr', srcV, m6, false, 40, 30);
var m7:Matrix = new Matrix();
m7.scale(2, 2); m7.translate(3, 5);
run('int2+tr', srcV, m7, false, 32, 32);

// 边界行存在钉：分数矩阵映射坐标恰为整数的行（dy=2 ⇒ v=0）不得整行透明
// （修前 catastrophic cancellation 把整行 floor 到 -1；AIR 该行有部分 alpha 覆盖）。
var dstB:BitmapData = new BitmapData(40, 30, true, 0);
dstB.draw(srcV, m1);
var dvB:Vector.<uint> = dstB.getVector(dstB.rect);
var opaqueRow:int = 0;
for (var bx:int = 8; bx < 32; bx++) if (((dvB[2 * 40 + bx] >>> 24) & 0xFF) > 0) opaqueRow++;
check(opaqueRow >= 20, 'boundary row dy=2 keeps coverage, got ' + opaqueRow);

// 1:1 恒等逐字拷贝（快路不被稳定形式改动）。
var dstI:BitmapData = new BitmapData(W, H, true, 0);
dstI.draw(srcV);
var dvI:Vector.<uint> = dstI.getVector(dstI.rect);
for (var i:int = 0; i < vv.length; i++) check(dvI[i] == vv[i], 'identity copy at ' + i);

trace('draw-matrix: all geometry pins passed');