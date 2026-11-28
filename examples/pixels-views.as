// PV 三视图同步契约（pixels / live view / getVector）：同 tick 写后三视图逐字一致。
// 历史「->pixels 三视图异步」在 HEAD 不可复现（无 Skia 桩构建/解码时间滞后/光栅窗/
// 身份缓存才是历史签名）；本示例把同步契约钉成回归，见 docs/zh-cn/repaint-boundary.md §6.2。
import flash.display.BitmapData;
import flash.display.Bitmap;
import flash.display.Sprite;
import flash.display.Shape;
import flash.geom.Rectangle;
import flash.geom.Point;
import flash.text.TextField;

function fail(msg:String):void { throw new Error(msg); }
function cmp(tag:String, a:Vector.<uint>, b:Vector.<uint>):void {
  if (a.length != b.length) fail(tag + ' length');
  for (var i:int = 0; i < a.length; i++) if (a[i] != b[i]) fail(tag + ' diff at ' + i);
}
// live view oracle：光栅化显示列表 Bitmap（走 as_bmd_visible_image，而非 pixels 直读）。
function liveView(src:BitmapData):BitmapData {
  var out:BitmapData = new BitmapData(src.width, src.height, true, 0);
  out.draw(new Bitmap(src));
  return out;
}

// A：setVector 写 → getVector / live view 同 tick 一致
var sa:BitmapData = new BitmapData(16, 12, true, 0);
var va:Vector.<uint> = new Vector.<uint>();
for (var i:int = 0; i < 16 * 12; i++) va.push(0xFF000000 | ((i * 7919) & 0xFFFFFF));
sa.setVector(sa.rect, va);
cmp('A getVector', sa.getVector(sa.rect), va);
var la:BitmapData = liveView(sa);
cmp('A live', sa.getVector(sa.rect), la.getVector(la.rect));
la.dispose();

// A2：二次写（_px_ver 递增）→ live view 必须重建，不得缓存旧内容
for (var i2:int = 0; i2 < va.length; i2++) va[i2] = 0xFF000000 | ((i2 * 104729) & 0xFFFFFF);
sa.setVector(sa.rect, va);
var la2:BitmapData = liveView(sa);
cmp('A2 live', sa.getVector(sa.rect), la2.getVector(la2.rect));
la2.dispose();

// B：draw(Sprite+TextField) → pixels / getPixel32 / live view 同 tick 一致
var sb:BitmapData = new BitmapData(64, 32, true, 0);
var sp:Sprite = new Sprite();
var sh:Shape = new Shape();
sh.graphics.beginFill(0xFF3366CC);
sh.graphics.drawRect(0, 0, 64, 32);
sh.graphics.endFill();
sp.addChild(sh);
var tf:TextField = new TextField();
tf.text = 'PV';
tf.textColor = 0xFFFFFF;
sp.addChild(tf);
sb.draw(sp);
var vb:Vector.<uint> = sb.getVector(sb.rect);
if (sb.getPixel32(10, 10) != vb[10 * 64 + 10]) fail('B getPixel32 vs getVector');
if (vb[10 * 64 + 10] == 0) fail('B draw produced empty pixels');
var lb:BitmapData = liveView(sb);
cmp('B live', vb, lb.getVector(lb.rect));
lb.dispose();

// B2：draw 后单点写 → live 跟随
sb.setPixel32(5, 5, 0xFF00FF00);
var lb2:BitmapData = liveView(sb);
if (lb2.getPixel32(5, 5) != 0xFF00FF00) fail('B2 live stale');
lb2.dispose();

// C：fillRect / copyPixels 写 → live 跟随
var sc:BitmapData = new BitmapData(24, 16, true, 0);
sc.fillRect(new Rectangle(2, 2, 10, 8), 0xFFCC3366);
var lc:BitmapData = liveView(sc);
cmp('C fillRect live', sc.getVector(sc.rect), lc.getVector(lc.rect));
lc.dispose();
var sd:BitmapData = new BitmapData(24, 16, true, 0);
sd.copyPixels(sc, sc.rect, new Point(0, 0));
var ld:BitmapData = liveView(sd);
cmp('C copyPixels live', sd.getVector(sd.rect), ld.getVector(ld.rect));
ld.dispose();

sa.dispose(); sb.dispose(); sc.dispose(); sd.dispose();
trace('pixels-views: three-view sync ok');