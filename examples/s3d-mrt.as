// MRT（阶段四百五十四）：Context3D.setRenderToTexture 第 5 参 colorOutputIndex。
// AIR 51.4.1 定标（temp/mrtprobe/air）：范围 [0..3] 先于 profile 检查（#3770 /
// #3779）；≥2 slot 活跃时回 backbuffer 报 #3728；活跃 slot 数超过程序输出数 ⇒
// 整笔 draw 静默丢弃但 clear 仍生效。回读走采样 quad → backbuffer（AIR 同口径）。
import flash.display.Stage;
import flash.display.Stage3D;
import flash.display3D.Context3D;
import flash.display3D.Context3DRenderMode;
import flash.display3D.Context3DTextureFormat;
import flash.display3D.Context3DBlendFactor;
import flash.display3D.Program3D;
import flash.display3D.VertexBuffer3D;
import flash.display3D.IndexBuffer3D;
import flash.display3D.textures.TextureBase;
import flash.display.BitmapData;
import flash.utils.ByteArray;
import flash.utils.Endian;

function check(cond:Boolean, msg:String):void { if (!cond) throw new Error("FAIL: " + msg); }
function u32le(ba:ByteArray, v:int):void {
  ba.writeByte(v & 0xFF); ba.writeByte((v >> 8) & 0xFF);
  ba.writeByte((v >> 16) & 0xFF); ba.writeByte((v >> 24) & 0xFF);
}
function ins(ba:ByteArray, op:int, dstReg:int, dstNum:int, s1Num:int, s1Reg:int):void {
  u32le(ba, op);
  u32le(ba, (0xF << 16) | (dstReg << 24) | dstNum);
  u32le(ba, (0xE4 << 24) | s1Num); u32le(ba, s1Reg);
  u32le(ba, 0); u32le(ba, 0);
}
function head(ba:ByteArray, type:int, ver:int):void {
  ba.endian = Endian.LITTLE_ENDIAN;
  ba.writeByte(0xA0); u32le(ba, ver); ba.writeByte(0xA1); ba.writeByte(type);
}
function vert2():ByteArray {
  var ba:ByteArray = new ByteArray();
  head(ba, 0, 2);
  ins(ba, 0x00, 3, 0, 0, 0);   // mov op, va0
  ins(ba, 0x00, 4, 0, 1, 0);   // mov v0, va1
  return ba;
}
function fragMrt():ByteArray {
  var ba:ByteArray = new ByteArray();
  head(ba, 1, 2);
  ins(ba, 0x00, 3, 0, 0, 1);   // mov oc0, fc0
  ins(ba, 0x00, 3, 1, 1, 1);   // mov oc1, fc1
  return ba;
}
function fragSingle():ByteArray {
  var ba:ByteArray = new ByteArray();
  head(ba, 1, 2);
  ins(ba, 0x00, 3, 0, 0, 1);   // mov oc, fc0
  return ba;
}
function fragSample():ByteArray {
  var ba:ByteArray = new ByteArray();
  head(ba, 1, 2);
  // tex ft0, v0, fs0 <2d,linear,clamp,nomip>：src2 LO=unit、HI=5|flags<<28
  // （AGALMiniAssembler 位布局；filter=1 linear）。
  u32le(ba, 0x28);
  u32le(ba, (0xF << 16) | (2 << 24) | 0);
  u32le(ba, (0xE4 << 24) | 0); u32le(ba, 4);
  u32le(ba, 0); u32le(ba, 5 | (1 << 28));
  ins(ba, 0x00, 3, 0, 0, 2);   // mov oc, ft0
  return ba;
}
function readRt(cc:Context3D, tex:TextureBase, ibb:IndexBuffer3D, pqq:Program3D):int {
  cc.setRenderToTexture(null, false, 0, 0, 1);
  cc.setRenderToTexture(null, false, 0, 0, 0);
  cc.setRenderToBackBuffer();
  cc.setTextureAt(0, tex);
  cc.setProgram(pqq);
  cc.clear(0, 0, 0, 1);
  cc.drawTriangles(ibb, 0, 1);
  var bb:BitmapData = new BitmapData(64, 64, false, 0);
  cc.drawToBitmapData(bb);
  var px:int = bb.getPixel(32, 32);
  bb.dispose();
  return px;
}

var st:Stage = new Stage();
var s3d:Stage3D = st.stage3Ds[0];
s3d.requestContext3D(Context3DRenderMode.AUTO);
var c:Context3D = s3d.context3D;
check(c != null, "context created");
c.configureBackBuffer(64, 64, 0, false);
var gpu:Boolean = c.driverInfo.indexOf("Software") < 0;

// 范围检查先于 profile 检查（adl 实测顺序）。
var e3770:int = 0;
try { c.setRenderToTexture(null, false, 0, 0, 4); } catch (e4:Error) { e3770 = e4.errorID; }
check(e3770 == 3770, "idx4 -> #3770");
var e3770n:int = 0;
try { c.setRenderToTexture(null, false, 0, 0, -1); } catch (en:Error) { e3770n = en.errorID; }
check(e3770n == 3770, "idx-1 -> #3770");

if (!gpu) {
  // 纯 C 状态机无 MRT 能力：profile 声明 baseline*，index>0 报 #3779。
  check(c.profile == "baseline" || c.profile == "baselineExtended", "pure-C profile baseline*");
  var rtX:TextureBase = c.createRectangleTexture(16, 16, Context3DTextureFormat.BGRA, true);
  var e3779:int = 0;
  try { c.setRenderToTexture(rtX, false, 0, 0, 1); } catch (e9:Error) { e3779 = e9.errorID; }
  check(e3779 == 3779, "pure-C idx1 -> #3779");
  trace("s3d-mrt (state machine) passed");
} else {
  check(c.profile == "standard" || c.profile == "standardConstrained", "GPU profile standard*");
  var rt0:TextureBase = c.createRectangleTexture(16, 16, Context3DTextureFormat.BGRA, true);
  var rt1:TextureBase = c.createRectangleTexture(16, 16, Context3DTextureFormat.BGRA, true);
  var pos:Vector.<Number> = new Vector.<Number>();
  pos.push(-1); pos.push(-1);
  pos.push(3); pos.push(-1);
  pos.push(-1); pos.push(3);
  var vb:VertexBuffer3D = c.createVertexBuffer(3, 2);
  vb.uploadFromVector(pos, 0, 3);
  c.setVertexBufferAt(0, vb, 0, "float2");
  var uv:Vector.<Number> = new Vector.<Number>();
  uv.push(0); uv.push(0);
  uv.push(1); uv.push(0);
  uv.push(0); uv.push(1);
  var vb2:VertexBuffer3D = c.createVertexBuffer(3, 2);
  vb2.uploadFromVector(uv, 0, 3);
  c.setVertexBufferAt(1, vb2, 0, "float2");
  var idx:Vector.<uint> = new Vector.<uint>();
  idx.push(0); idx.push(1); idx.push(2);
  var ib:IndexBuffer3D = c.createIndexBuffer(3);
  ib.uploadFromVector(idx, 0, 3);
  var fc0:Vector.<Number> = new Vector.<Number>();
  fc0.push(1); fc0.push(0); fc0.push(0); fc0.push(1);
  var fc1:Vector.<Number> = new Vector.<Number>();
  fc1.push(0); fc1.push(1); fc1.push(0); fc1.push(1);
  c.setProgramConstantsFromVector(Context3DProgramType.FRAGMENT, 0, fc0, 1);
  c.setProgramConstantsFromVector(Context3DProgramType.FRAGMENT, 1, fc1, 1);
  var pm:Program3D = c.createProgram();
  pm.upload(vert2(), fragMrt());
  var ps:Program3D = c.createProgram();
  ps.upload(vert2(), fragSingle());
  var pq:Program3D = c.createProgram();
  pq.upload(vert2(), fragSample());
  c.setBlendFactors(Context3DBlendFactor.ONE, Context3DBlendFactor.ZERO);
  c.setProgram(pm);
  c.setRenderToTexture(rt0, false, 0, 0, 0);
  c.setRenderToTexture(rt1, false, 0, 0, 1);
  c.clear(0, 0, 1, 1);
  c.drawTriangles(ib, 0, 1);
  var p0:int = readRt(c, rt0, ib, pq);
  var p1:int = 0;
  if (c.driverInfo.indexOf("Direct3D12") >= 0 || c.driverInfo.indexOf("Metal") >= 0) {
    check(p0 == 0xFF0000, "MRT oc0 -> rt0 red (got 0x" + p0.toString(16) + ")");
    c.setProgram(pm);
    c.setRenderToTexture(rt0, false, 0, 0, 0);
    c.setRenderToTexture(rt1, false, 0, 0, 1);
    c.clear(0, 0, 1, 1);
    c.drawTriangles(ib, 0, 1);
    p1 = readRt(c, rt1, ib, pq);
    check(p1 == 0x00FF00, "MRT oc1 -> rt1 green (got 0x" + p1.toString(16) + ")");
  } else {
    // WebGL 的 MRT 已实现但未实机定标 ⇒ 像素断言钉 D3D12/Metal（Mac 实机已定标），WebGL 报明跳过。
    trace("s3d-mrt: pixel assertions skipped on " + c.driverInfo + " (未实机定标)");
  }
  // 单 oc 程序 + 双 slot：draw 静默丢弃，clear 蓝保留（adl 实测）。
  c.setProgram(ps);
  c.setRenderToTexture(rt0, false, 0, 0, 0);
  c.setRenderToTexture(rt1, false, 0, 0, 1);
  c.clear(0, 0, 1, 1);
  c.drawTriangles(ib, 0, 1);
  var p2:int = readRt(c, rt0, ib, pq);
  if (c.driverInfo.indexOf("Direct3D12") >= 0 || c.driverInfo.indexOf("Metal") >= 0) {
    check(p2 == 0x0000FF, "single-oc + 2 slots keeps clear blue (got 0x" + p2.toString(16) + ")");
  }
  // ≥2 slot 活跃时回 backbuffer ⇒ #3728。
  c.setRenderToTexture(rt0, false, 0, 0, 0);
  c.setRenderToTexture(rt1, false, 0, 0, 1);
  var e3728:int = 0;
  try { c.setRenderToBackBuffer(); } catch (e8:Error) { e3728 = e8.errorID; }
  check(e3728 == 3728, "backbuffer with 2 slots -> #3728");
  c.setRenderToTexture(null, false, 0, 0, 1);
  c.setRenderToTexture(null, false, 0, 0, 0);
  c.setRenderToBackBuffer();
  rt0.dispose();
  rt1.dispose();
  trace("s3d-mrt (GPU) passed");
}