// s3d-native-mrt.as — 原生通道 MRT（Context3DNative.setRenderTargets）。
//
// 与 s3d-mrt.as（AGAL 臂，setRenderToTexture 第 5 参）互为对照：那一个钉 AIR 的
// [0..3] 语义与 #3770/#3779 门，这一个钉增强路径——原生通道没有 AIR 对应物，上限是
// 8，且附件各自 load/store，所以「绑得比程序写得多」合法、「程序写得比绑得多」必须
// 报明并丢 draw。
//
// 读回口径与 s3d-mrt.as 相同：把离屏附件当 sampler 画回 back buffer，再
// drawToBitmapData 取中心像素。

function check(cond:Boolean, msg:String):void { if (!cond) throw new Error("FAIL: " + msg); }

// 一个全屏三角。aPos 走 location 0 —— 原生通道要求属性显式 layout(location=N)，
// 否则 MSL 侧直接编译失败。
const VS:String =
  "#version 300 es\n" +
  "layout(location=0) in vec2 aPos;\n" +
  "out vec2 vUV;\n" +
  "void main() {\n" +
  "  vUV = aPos * 0.5 + 0.5;\n" +
  "  gl_Position = vec4(aPos, 0.0, 1.0);\n" +
  "}\n";

// 两个输出各写一个纯色：附件 0 红、附件 1 绿。哪个附件拿到哪个颜色是这条探针的全部
// 断言——绑定错位、PSO 少烘一个附件、clear 扫到不该扫的附件，都会让它变红。
const FS_MRT:String =
  "#version 300 es\n" +
  "precision highp float;\n" +
  "in vec2 vUV;\n" +
  "layout(location=0) out vec4 o0;\n" +
  "layout(location=1) out vec4 o1;\n" +
  "void main() {\n" +
  "  o0 = vec4(1.0, 0.0, 0.0, 1.0);\n" +
  "  o1 = vec4(0.0, 1.0, 0.0, 1.0);\n" +
  "}\n";

const FS_SAMPLE:String =
  "#version 300 es\n" +
  "precision highp float;\n" +
  "in vec2 vUV;\n" +
  "uniform sampler2D uTex;\n" +
  "layout(location=0) out vec4 o0;\n" +
  "void main() {\n" +
  "  o0 = texture(uTex, vUV);\n" +
  "}\n";

// 两个阶段各声明一个 sampler：uTexV 只在顶点阶段、uTexF 只在片元阶段。原生通道
// 按阶段绑表，所以它们可以是两张不同的纹理；共享索引空间下这两个都会落到同一个
// 槽位，后绑的那张赢。
const VS_STAGE:String =
  "#version 300 es\n" +
  "layout(location=0) in vec2 aPos;\n" +
  "uniform sampler2D uTexV;\n" +
  "out vec3 vCol;\n" +
  "void main() {\n" +
  "  vCol = texture(uTexV, aPos * 0.5 + 0.5).rgb;\n" +
  "  gl_Position = vec4(aPos, 0.0, 1.0);\n" +
  "}\n";

const FS_STAGE:String =
  "#version 300 es\n" +
  "precision highp float;\n" +
  "in vec3 vCol;\n" +
  "uniform sampler2D uTexF;\n" +
  "layout(location=0) out vec4 o0;\n" +
  "void main() {\n" +
  "  o0 = vec4(vCol + texture(uTexF, vec2(0.5, 0.5)).rgb, 1.0);\n" +
  "}\n";

// 半浮点 mip 链：level 0 上半绿、下半黑，再显式采 level 6（64x64 的最顶层，1x1）。
const FS_HALF:String =
  "#version 300 es\n" +
  "precision highp float;\n" +
  "in vec2 vUV;\n" +
  "layout(location=0) out vec4 o0;\n" +
  "void main() {\n" +
  "  o0 = vec4(0.0, vUV.y > 0.5 ? 1.0 : 0.0, 0.0, 1.0);\n" +
  "}\n";

const FS_LOD:String =
  "#version 300 es\n" +
  "precision highp float;\n" +
  "in vec2 vUV;\n" +
  "uniform sampler2D uTex;\n" +
  "layout(location=0) out vec4 o0;\n" +
  "void main() {\n" +
  "  o0 = textureLod(uTex, vUV, 6.0);\n" +
  "}\n";

var st:Stage = new Stage();
var s3d:Stage3D = st.stage3Ds[0];
s3d.requestContext3D(Context3DRenderMode.AUTO);
var c:Context3D = s3d.context3D;
check(c != null, "context created");
c.configureBackBuffer(64, 64, 0, false);

var c3n:Context3DNative = Context3DNative.fromContext(c);
check(c3n != null, "Context3DNative.fromContext");

// 全屏三角：(-1,-1) (3,-1) (-1,3)，两个 float 一个顶点。
var vb:VertexBuffer3D = c.createVertexBuffer(3, 2);
vb.uploadFromVector(Vector.<Number>([-1, -1, 3, -1, -1, 3]), 0, 3);
var ib:IndexBuffer3D = c.createIndexBuffer(3);
ib.uploadFromVector(Vector.<uint>([0, 1, 2]), 0, 3);

var pMrt:NativeProgram3D = c3n.uploadProgram(VS, FS_MRT);
check(pMrt.ok, "MRT program should compile, infoLog=" + pMrt.infoLog);
check(pMrt.colorAttachments == 2, "expected 2 colour attachments, got " + pMrt.colorAttachments);

var pShow:NativeProgram3D = c3n.uploadProgram(VS, FS_SAMPLE);
check(pShow.ok, "sampling program should compile, infoLog=" + pShow.infoLog);

// 两个附件同尺寸、格式不同：附件 1 用半浮点，PSO 必须按各自格式烘 RTVFormats，
// 只带附件 0 的变体键会在这里命中旧管线并被后端拒掉整笔 draw。
var t0:Texture = c3n.createTexture(64, 64, "bgra", true, false);
var t1:Texture = c3n.createTexture(64, 64, "rgbaHalfFloat", true, false);
check(t0 != null && t1 != null, "both attachments created");

function drawInto(colors:Array):void {
  c3n.setRenderTargets(colors);
  c.clear(0, 0, 0, 1);
  c.setVertexBufferAt(0, vb, 0, Context3DVertexBufferFormat.FLOAT_2);
  c3n.useProgram(pMrt);
  c3n.drawTriangles(pMrt, ib, 0, 1);
}

function readBack(tex:Texture):int {
  c3n.setBackBuffer();
  c.clear(0, 0, 0, 1);
  c.setVertexBufferAt(0, vb, 0, Context3DVertexBufferFormat.FLOAT_2);
  c3n.useProgram(pShow);
  c3n.bindTexture(pShow, "uTex", tex);
  c3n.drawTriangles(pShow, ib, 0, 1);
  var bb:BitmapData = new BitmapData(64, 64, false, 0);
  c.drawToBitmapData(bb);
  var px:int = bb.getPixel(32, 32);
  bb.dispose();
  return px;
}

// ---- 1. 两个附件各写各的 ----
drawInto([t0, t1]);
var p0:int = readBack(t0);
check(p0 == 0xFF0000, "attachment 0 should be red, got 0x" + p0.toString(16));
var p1:int = readBack(t1);
check(p1 == 0x00FF00, "attachment 1 should be green, got 0x" + p1.toString(16));

// ---- 2. 上限是 8：第 9 个附件必须报明，不是静默截断 ----
var nine:Array = [t0, t1, t0, t1, t0, t1, t0, t1, t0];
var e2004:int = 0;
try { c3n.setRenderTargets(nine); } catch (e:Error) { e2004 = e.errorID; }
check(e2004 == 2004, "9 attachments -> #2004, got " + e2004);

// 八个是合法的上限本身。
var eight:Array = [t0, t1, t0, t1, t0, t1, t0, t1];
var e8:int = 0;
try { c3n.setRenderTargets(eight); } catch (e2:Error) { e8 = e2.errorID; }
check(e8 == 0, "8 attachments must be accepted, got #" + e8);

// ---- 3. 程序写得比绑得多 ⇒ 丢 draw，且目标保持 clear 色 ----
// 双输出程序绑单目标：第二个输出没有附件可写，后端会拒掉整笔 draw。这里断言的是
// 「丢」而不是「画一半」——附件 0 若变红，说明后端悄悄少写了一个输出。
drawInto([t0]);
var p2:int = readBack(t0);
check(p2 == 0x000000, "2-output program on 1 target must drop the draw, got 0x" + p2.toString(16));

// ---- 4. 绑得比程序写得多是合法的：多出来的附件保持自己的内容 ----
var t2:Texture = c3n.createTexture(64, 64, "bgra", true, false);
check(t2 != null, "third attachment created");
drawInto([t0, t1, t2]);
var p3:int = readBack(t2);
check(p3 == 0x000000, "an attachment the program never writes keeps its contents, got 0x" + p3.toString(16));

// ---- 5. per-stage 纹理：顶点阶段的 t0 与片元阶段的 t0 是两张不同的纹理 ----
// 复用上面已经写好的附件（t0 红、t1 绿）。两阶段各采一张，结果应是黄；若后端仍用
// 共享索引空间，两个 sampler 会撞同一槽位，结果是纯红或纯绿。
var pStage:NativeProgram3D = c3n.uploadProgram(VS_STAGE, FS_STAGE);
check(pStage.ok, "per-stage program should compile, infoLog=" + pStage.infoLog);
c3n.setBackBuffer();
c.clear(0, 0, 0, 1);
c.setVertexBufferAt(0, vb, 0, Context3DVertexBufferFormat.FLOAT_2);
c3n.useProgram(pStage);
c3n.bindTexture(pStage, "uTexV", t0);
c3n.bindTexture(pStage, "uTexF", t1);
c3n.drawTriangles(pStage, ib, 0, 1);
var bbStage:BitmapData = new BitmapData(64, 64, false, 0);
c.drawToBitmapData(bbStage);
var pxStage:int = bbStage.getPixel(32, 32);
bbStage.dispose();
check(pxStage == 0xFFFF00, "vertex t0 + fragment t0 must be two textures (red+green=yellow), got 0x" + pxStage.toString(16));

// ---- 6. 半浮点 mip 链：非 BGRA8 的 generateMipmaps ----
// level 0 上半是绿、下半是黑，所以最顶层（level 6，1x1）必须是 0.5 的绿。这条钉两件
// 事：非 BGRA8 的链真的被生成（此前直接报明「未生成」），以及 box filter 在浮点上求
// 平均——8 位整数平均会把 0.5 截成 0。
var tm:Texture = c3n.createTexture(64, 64, "rgbaHalfFloat", true, true);
check(tm != null, "half-float mipmapped target created");
var pHalf:NativeProgram3D = c3n.uploadProgram(VS, FS_HALF);
check(pHalf.ok, "half program should compile, infoLog=" + pHalf.infoLog);
var pLod:NativeProgram3D = c3n.uploadProgram(VS, FS_LOD);
check(pLod.ok, "lod program should compile, infoLog=" + pLod.infoLog);

c3n.setRenderTargets([tm]);
c.clear(0, 0, 0, 1);
c.setVertexBufferAt(0, vb, 0, Context3DVertexBufferFormat.FLOAT_2);
c3n.useProgram(pHalf);
c3n.drawTriangles(pHalf, ib, 0, 1);
c3n.generateMipmaps(tm);

c3n.setBackBuffer();
c.clear(0, 0, 0, 1);
c.setVertexBufferAt(0, vb, 0, Context3DVertexBufferFormat.FLOAT_2);
c3n.useProgram(pLod);
c3n.setSamplerStateAtStage(1, 0, Context3DWrapMode.CLAMP, Context3DTextureFilter.LINEAR,
                           Context3DMipFilter.MIPLINEAR);
c3n.bindTexture(pLod, "uTex", tm);
c3n.drawTriangles(pLod, ib, 0, 1);
var bbMip:BitmapData = new BitmapData(64, 64, false, 0);
c.drawToBitmapData(bbMip);
var pxMip:int = bbMip.getPixel(32, 32);
bbMip.dispose();
var gMip:int = (pxMip >> 8) & 0xFF;
// 0.5 的绿：UNORM 写回时 127.5 落在 127/128 之间，容忍一个 LSB。
check(gMip >= 126 && gMip <= 129, "half-float mip level 6 must average to ~0.5 green, got g=" + gMip + " (px 0x" + pxMip.toString(16) + ")");
// 红蓝必须是 0：只查绿会漏掉「整条链被写成常量」这种错法。
check(((pxMip >> 16) & 0xFF) == 0 && (pxMip & 0xFF) == 0, "half-float mip level 6 must stay pure green, got 0x" + pxMip.toString(16));

c3n.setBackBuffer();
trace("s3d-native-mrt: ALL PASS");
