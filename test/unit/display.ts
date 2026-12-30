// Unit checks: hit testing, display geometry, transform matrix.
// Moved verbatim out of the single-file test.ts (阶段九十六·一); each group
// still returns the list of failed labels and is registered as one node:test
// case, so it can be re-run alone with:
//   node --test --test-name-pattern='display/' test/unit/*.ts

import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { lex } from '../../src/lexer.ts';
import { RUNTIME_PREAMBLE } from '../../src/runtime.ts';
import { defaultBuildConfig, loadManifest, applyManifest, applyManifestOverlay, buildCompileCommand, buildCompileSteps, buildWebCompileSteps, effectiveDefines, validateFeatures, knownFeatures } from '../../src/build.ts';
import type { BuildConfig, Target, Manifest } from '../../src/build.ts';
import { airManifest, prepareAirApp } from '../../src/air-app.ts';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { registerGroup, root, dir, EXAMPLE_TIMEOUT_MS } from '../harness.ts';
import { readGlue } from '../harness.ts';

// ---- hitTestPoint(x, y, shapeFlag) region test (stage 94.22) ----
//
// AIR answers shapeFlag=true from the drawn REGION, not the bounding box: the gap
// between two children of a Sprite is a miss, a stroke-only line is hit along its
// band, a TextField and a Bitmap are their rect (a fully transparent BitmapData
// still hits -- shapeFlag is NOT a pixel test), and neither flag cares about
// visible/mouseEnabled/mouseChildren (measured, temp/editprobe/app8..app10).
function checkHitShape(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [hitshape] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [hitshape] ${label}`); }
  };

  const glue = readGlue();
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const emitted = [...emitSource.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');

  // Containment must come from the same geometry that is painted: the fill via
  // SkPath::contains (even-odd) and the stroke via the stroke outline Skia would
  // build, with AIR's default round caps/joints.
  check('the glue answers fill and stroked-band containment',
    glue.includes('int sk_path_contains(void* path, double x, double y)') &&
    glue.includes('int sk_path_stroke_contains(void* path, double width, double x, double y)') &&
    glue.includes('SkStrokeRec rec(p);') && glue.includes('applyToPath(&dst, *(SkPath*)path)') &&
    glue.includes('SkPaint::kRound_Cap, SkPaint::kRound_Join') &&
    runtime.includes('extern int sk_path_stroke_contains(void* path, double width, double x, double y);') &&
    runtime.includes('static inline int as_skia_path_stroke_contains(void* p, double width, double x, double y) { return sk_path_stroke_contains(p, width, x, y); }'));
  // ... and the fill rule must be even-odd, matching what AIR paints: one fill with
  // two same-direction nested drawRects leaves the inner rect hollow on adl, both
  // in the hit test and in the rendered pixels (Ed21 §E, Ed26).
  check('graphics fills are even-odd, so paint and hit region agree',
    glue.includes('SkPathFillType::kEvenOdd : SkPathFillType::kWinding') &&
    emitted.includes('as_skia_path_set_even_odd(o->path, 1);'));
  // No alpha/pixel sampling anywhere in the region path.
  check('the region test never samples pixels',
    emitted.includes('static bool as_obj_region_hit_local(DisplayObject* o, double lx, double ly, int pick) {') &&
    !/as_obj_region_hit_local\(DisplayObject\* o, double lx, double ly, int pick\) \{[\s\S]{0,1200}?getPixel32/.test(emitted) &&
    emitted.includes('if (as_is((void*)o, &Bitmap_vt) || as_is((void*)o, &TextField_vt)) {'));
  // Containers recurse (gap = miss) instead of falling back to their own box.
  check('containers recurse into children',
    /as_obj_region_hit_local\(DisplayObject\* o, double lx, double ly, int pick\) \{[\s\S]{0,2600}?if \(as_obj_region_hit_local\(ch, clx, cly, pick\)\) return true;/.test(emitted));
  // The box flag includes the stroke, which also makes stroke-only Shapes pickable.
  check('the box hit test includes the stroke',
    emitted.includes('if (!as_bounds_walk(o, 1, 0, &l, &t, &r, &b)) return false;') &&
    !/as_obj_hit_local\(DisplayObject\* o, double lx, double ly\) \{[\s\S]{0,300}?as_bounds_walk\(o, 0/.test(emitted));
  check('hitTestPoint dispatches on shapeFlag instead of ignoring it',
    !emitSource.includes("this.line('(void)shapeFlag;');") &&
    emitted.includes('if (shapeFlag) return as_obj_region_hit(_this, x, y);'));

  // ---- SimpleButton: no shape of its own (D3) ----
  // adl 51.4.1 实测（temp/sbtnstate2，七个探针）：按钮的 shapeFlag=true 命中区恒为空
  // （四态是独立 DisplayObject，hitTestState 只是**事件输入**的命中区），且 upState==NULL 时
  // 什么都不画、width/height/getRect 全 0。
  check('a SimpleButton has no shapeFlag region of its own',
    emitted.includes('if (as_is((void*)o, &SimpleButton_vt)) return pick ? as_sbtn_contains_local((SimpleButton*)o, lx, ly) != 0 : false;') &&
    emitted.includes('return as_obj_region_hit_local(o, lx, ly, 0);'));
  // ---- 鼠标拾取与 hitTestPoint 是两条路（阶段一百五十七 D20）----
  // 真应用里 29 个 `DefineButton2` / 73 处 placement 全点不动，而同类位置的 Sprite 按钮能点：
  // 那些按钮是「**隐形点击靶**」（SWF 里只有 down + hit 两条记录、没有 up），`upState == NULL`
  // ⇒ `as_bounds_walk` 的 PAINT 状态拿不到任何盒子 ⇒ 包围盒拾取永远失败。AIR 是拿**命中态**
  // 做拾取的（与 hover 同一个判据），所以拾取必须走 `as_sbtn_contains_local`；
  // 而 `hitTestPoint(x, y, false)` 仍走包围盒（无 up 态时 0x0 就是 adl 的实测答案）—— 两条路不得混。
  check('the mouse pick path asks a button through its hit state, not its painted box',
    emitted.includes('static bool as_pick_hit_local(DisplayObject* o, double lx, double ly) {') &&
    /as_pick_hit_local\(DisplayObject\* o, double lx, double ly\) \{[\s\S]{0,400}?if \(as_is\(\(void\*\)o, &SimpleButton_vt\)\) return as_sbtn_contains_local\(\(SimpleButton\*\)o, lx, ly\) != 0;/.test(emitted) &&
    emitted.includes('if (as_pick_hit_local(o, lx, ly) && ((InteractiveObject*)obj)->mouseEnabled) return obj;') &&
    !emitted.includes('if (as_obj_hit_local(o, lx, ly) && ((InteractiveObject*)obj)->mouseEnabled) return obj;'));
  check('hitTestPoint keeps the bounding-box path for shapeFlag=false',
    emitted.includes('bool DisplayObject_hitTestPoint(void* _this, double x, double y, bool shapeFlag) {') &&
    emitted.includes('if (shapeFlag) return as_obj_region_hit(_this, x, y);') &&
    emitted.includes('return as_obj_hit(_this, x, y);'));
  // ---- 阶段二百三十三：鼠标拾取问的是「画出来的区域」，不是子件的包围盒 ----
  //
  // 真应用症状：窗口 resize 后整片文档面板（连同底部工具栏、标题栏按钮）都点不到，
  // 而同一份代码在最大化窗口下工具栏又能点。ASC_MOUSE_TRACE=2 的实测给出根因：
  // `as_pick_hit_m` 自下而上问每个节点 `as_pick_hit_local`，而旧的拾取判据是
  // `as_obj_hit_local`——它把「所有子件包围盒的并集」当作本节点的命中区。于是任何
  // **自己不画任何东西**的容器（应用里为弹层预留的空 ViewControl / 各种层）都成了
  // 它整块矩形里的命中者，而它按添加顺序压在真控件之上。AIR 不是这样：不画的 Sprite
  // 在任何位置都不是命中目标（这正是 Flash 里「画一块透明 fill 来吃掉点击」这个惯例
  // 的来源），两个子件之间的空隙也是 miss。所以拾取必须与 hitTestPoint(…, true) 同源，
  // 只多两条拾取特有的规则：不可见子树不是目标、按钮问命中态。
  check('the mouse pick asks the PAINTED region, not the descendant bounding box',
    emitted.includes('static bool as_pick_hit_local(DisplayObject* o, double lx, double ly) {') &&
    /as_pick_hit_local\(DisplayObject\* o, double lx, double ly\) \{[\s\S]{0,400}?return as_obj_region_hit_local\(o, lx, ly, 1\);/.test(emitted) &&
    !/as_pick_hit_local\(DisplayObject\* o, double lx, double ly\) \{[\s\S]{0,400}?as_obj_hit_local\(o, lx, ly\)/.test(emitted));
  check('an invisible subtree is not a pick target (hitTestPoint still ignores visible)',
    emitted.includes('if (pick && !o->visible) return false;'));
  check('the SimpleButton hit region never falls back to the button itself',
    emitted.includes('DisplayObject* hs = (b->hitTestState != NULL) ? b->hitTestState : b->upState;') &&
    emitted.includes('if (hs == NULL) return 0;') &&
    !emitted.includes('? b->upState : (DisplayObject*)b)'));
  check('upState==NULL paints nothing',
    emitted.includes('if (b->upState == NULL) return NULL;'));

  // ---- scrollRect 裁的是**鼠标**命中区（阶段三百）----
  //
  // 真应用症状：分享屏幕窗口底部按钮（采集系统声音 / 开始共享 / 刷新）全点不动，
  // ASC_MOUSE_TRACE=2 显示 `pick=MHIOSScrollBar` 而 `content=SimpleButton/TextField`：
  // 那个 576x332 的滚动视图里 items 画到 y=590.9，旧命中区不认 scrollRect，于是滚动条
  // 把「自己一格像素都没有」的下方整条区域（stage y 344..400）当成命中目标，而它按添加
  // 顺序压在按钮之上。
  //
  // 但只能裁 `pick` 那一版：adl 实测 hitTestPoint(x, y, true) **不**看 scrollRect
  // （temp/dlorder/Xcheck.as：100x300 子件挂在 (0,0,100,100) 的 scrollRect 下，stage
  // y=250 / y=390 仍答 true）。两条路不得给成同一个答案。
  {
    // 只看这个函数体：渲染/指纹里也有 `o->_scroll_rect != NULL`，全局否定会误伤。
    const at = emitted.indexOf('static bool as_obj_region_hit_local(DisplayObject* o, double lx, double ly, int pick) {');
    const body = emitted.slice(at, emitted.indexOf(String.fromCharCode(10) + '}', at));
    check('the PICK region is clipped by scrollRect (window + content shift)',
      body.includes('if (pick && o->_scroll_rect != NULL) {')
      && body.includes('if (lx < 0 || ly < 0 || lx > sr->width || ly > sr->height) return false;')
      && body.includes('lx += sr->x; ly += sr->y;')
      && !body.includes('if (o->_scroll_rect != NULL) {'));
  }
  check('hitTestPoint(shapeFlag=true) is NOT clipped by scrollRect (adl-measured)',
    emitted.includes('return as_obj_region_hit_local(o, lx, ly, 0);')
    && emitted.includes('return as_obj_region_hit_local(o, lx, ly, 1);'));
  // 行为跟钉在 examples/displaylist-removechildren.as（末端三条 hitTestPoint 断言）；
  // 鼠标侧的真值证据在 temp/pickclip（剔除 scrollRect 后同一击变成 `CLICK bar(bug)`）。
  const rcExample = readFileSync(join(root, 'examples', 'displaylist-removechildren.as'), 'utf8');
  check('the example pins the unclipped shapeFlag region',
    rcExample.includes('if (!clip.hitTestPoint(150, 250, true)) throw new Error("FAIL scroll: belowClip(150,250)");') &&
    rcExample.includes('if (clip.hitTestPoint(90, 150, true)) throw new Error("FAIL scroll: left(90,150)");'));

  if (ok > 0) console.log(`[hitshape] ${ok} hit-region checks passed`);
  return bad;
}

// ---- 阶段九十四·五 C1：DisplayObject 几何 + 变换感知命中测试 ----------------
// 被实测推翻的三条旧假设（证据 temp/c1probe/ + temp/c1probe/click/，adl 51.4.1）：
// width/height 是派生值而非存储槽、赋值 = 缩放、命中要逐层折算父变换。
function checkDisplayGeometry(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [geometry] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [geometry] ${label}`); }
  };
  const c = generateC(parse('var s:Shape = new Shape();\ns.graphics.drawRect(0, 0, 10, 10);\nvar t:TextField = new TextField();\nt.width = 5;\nvar n:Number = s.width;\n')).c;

  // width/height 是访问器，不是槽：typedef 里必须有 get/set 槽，且不再有裸字段。
  check('DisplayObject declares width/height as accessors',
    c.includes('double (*get_width)(void* _this);') && c.includes('void (*set_width)(void* _this, double);'));
  check('DisplayObject no longer stores width/height as plain fields',
    !/typedef struct DisplayObject \{[\s\S]{0,600}?double width;/.test(c));

  // 派生 = 内容包围盒经自身变换；赋值为缩放（实测 50 宽 + width=100 -> scaleX 2）。
  check('width measures the content bounds through the object transform',
    c.includes('static double as_do_width(DisplayObject* o) {')
    && c.includes('if (!as_bounds_walk(o, 1, 1, &l, &t, &r, &b)) return 0.0;')
    && c.includes('return r - l;'));
  check('the width setter SCALES (AIR semantics), collapsing to 0 on empty content',
    c.includes('o->scaleX = o->scaleX * value / cur;')
    && c.includes('if (cur == 0.0 || cur != cur) { o->scaleX = 0.0; return; }'));
  check('TextField keeps real storage and the setter writes the field',
    c.includes('((TextField*)o)->_fieldWidth = value; return;')
    && c.includes('((TextField*)o)->_fieldHeight = value; return;'));
  check('strokes count toward width (half thickness per side) but not the hit test',
    c.includes('if (with_stroke && g->_max_sw > 0.0) {')
    && c.includes('double half = g->_max_sw * 0.5;')
    && c.includes('if (!as_bounds_walk(o, 0, 0, &l, &t, &r, &b)) return false;'));

  // CPU 侧路径包围盒：纯 C（无 Skia）构建也必须能测几何。
  check('every path mutation maintains a CPU-side bounds box',
    c.includes('static void as_gpath_pt(Graphics* g, double x, double y) {')
    && c.includes('void Graphics_lineTo(void* _this, double x, double y) { Graphics* g = (Graphics*)_this; as_skia_path_line_to(g->path, x, y); as_gpath_pt(g, x, y); as_gpen(g, x, y); as_gpath_mark(g); }')
    && c.includes('as_skia_path_add_rect(g->path, x, y, w, h); as_gpath_rect(g, x, y, w, h); as_gclosed(g, x, y);'));

  // E（阶段九十五）：Graphics 从「单路径 + 单组画笔」升级为「有序绘制组」。
  // AIR 按 beginFill/endFill 组独立上色，旧模型会用最后写入的画笔把之前画的
  // 图形全部重涂；这里把新模型的三个不变量钉死：组在样式/endFill 处切分、
  // 画笔位置跨切分延续、渲染/命中/指纹都逐组遍历。
  check('Graphics splits draw groups at every style change and at endFill',
    c.includes('static void as_gflush(Graphics* g) {')
    && c.includes('void Graphics_endFill(void* _this) { as_gflush((Graphics*)_this); }')
    && c.includes('as_gflush(g);'));
  check('a closed group keeps its own paints instead of the last style written',
    c.includes('d->path = g->path; d->fill = g->fill; d->stroke = g->stroke;')
    && c.includes('g->fill = NULL; g->stroke = NULL; g->strokeWidth = 0.0;'));
  check('the pen position carries across a flush so a mid-path style change keeps the segment',
    c.includes('if (g->_cur_open) as_skia_path_move_to(g->path, g->_lastx, g->_lasty);')
    && c.includes('static void as_gpen(Graphics* g, double x, double y) {'));
  check('render and hit test both walk the group list (the fingerprint that also walked it is gone in stage C)',
    c.includes('for (as_gdraw* d = (as_gdraw*)g->draws; d != NULL; d = d->next) {')
    && c.includes('static void as_graphics_paint(void* canvas, Graphics* g) {')
    && c.includes('d->fill != NULL && as_skia_path_contains(d->path, lx, ly)'));
  check('clear() releases the group list (the only owner of the malloc nodes)',
    c.includes('as_gdraw* next = d->next;') && c.includes('free(d);'));
  check('bounds read the CPU box, never Skia',
    c.includes('if (g == NULL || !g->_has_b) return 0;')
    && c.includes('*l = g->_bl; *t = g->_bt; *r = g->_br; *b = g->_bb;'));
  check('clear() resets the box and the stroke width',
    c.includes('g->strokeWidth = 0.0;') && c.includes('g->_has_b = 0;'));

  // C1-1：Sprite/MovieClip 也有 graphics（惰性创建，不进每个容器的分配路径）。
  check('Sprite/MovieClip expose a lazy graphics getter',
    c.includes('Graphics* Sprite_get_graphics(void* _this) {')
    && c.includes('if (o->_graphics == NULL) {')
    && c.includes('o->_graphics = Graphics_new();'));
  check('the accessor is scanned and write-barriered for the GC',
    c.includes('gc_write_barrier((void*)o->_graphics);'));
  check('geometry dispatch covers Shape and Sprite/MovieClip',
    c.includes('if (as_is((void*)o, &Shape_vt)) return ((Shape*)o)->graphics;')
    && c.includes('if (as_is((void*)o, &Sprite_vt)) return ((Sprite*)o)->_graphics;'));
  check('a container draws its own graphics under its children',
    /DisplayObjectContainer\* c = \(DisplayObjectContainer\*\)o;[\s\S]{0,700}?Graphics\* sg = as_graphics_of\(o\);[\s\S]{0,400}?for \(int i = 0; i < c->children->length; i\+\+\) as_render_object/.test(c));
  check('Sprite/MovieClip graphics render through as_graphics_of (a render input)',
    c.includes('Graphics* g = as_graphics_of(o);'));

  // 命中测试：舞台坐标 -> 逐层折算局部坐标 -> 按内容包围盒判定。
  check('the pick carries the accumulated parent matrix into each child',
    c.includes('as_mat_mul(oa, ob, oc, od, otx, oty, ca, cb, ccn, cd, ctx, cty, &ga, &gb, &gc, &gd, &gtx, &gty);')
    && c.includes('void* res = as_pick_hit_m(ch, x, y, ga, gb, gc, gd, gtx, gty);'));
  check('the object matrix is recovered from the same transform the renderer uses',
    c.includes('as_do_point(o, &x0, &y0); as_do_point(o, &x1, &y1); as_do_point(o, &x2, &y2);')
    && c.includes('*a = x1 - x0; *b = y1 - y0; *c = x2 - x0; *d = y2 - y0; *tx = x0; *ty = y0;'));
  check('hitTestPoint takes a stage point and walks the parent chain',
    c.includes('if (!as_local_point(o, x, y, &lx, &ly)) return false;')
    && c.includes('p = (DisplayObject*)p->parent;'));
  check('MouseEvent.localX/localY and the caret index use the same mapping',
    c.includes('as_local_point(o, x, y, &tlx, &tly);')
    && c.includes('as_local_point((DisplayObject*)tf, x, y, &tfx, &tfy);'));

  // 阶段九十四·九：DisplayObject 几何/坐标 API 族（口径全部来自 adl 51.4.1
  // 实测，证据台 temp/geoprobe/）。
  check('the geometry family lives on DisplayObject and is dispatched through the vtable',
    c.includes('Rectangle* DisplayObject_getBounds(void* _this, DisplayObject* target) {')
    && c.includes('Rectangle* DisplayObject_getRect(void* _this, DisplayObject* target) {')
    && c.includes('Point* DisplayObject_localToGlobal(void* _this, Point* point) {')
    && c.includes('Point* DisplayObject_globalToLocal(void* _this, Point* point) {')
    && c.includes('bool DisplayObject_hitTestObject(void* _this, DisplayObject* obj) {')
    && c.includes('Rectangle* (*getBounds)(void*, DisplayObject*);'));
  check('hitTestPoint moved off Sprite onto DisplayObject (AIR owner)',
    c.includes('bool DisplayObject_hitTestPoint(void* _this, double x, double y, bool shapeFlag) {')
    && !c.includes('Sprite_hitTestPoint'));
  check('the local->stage matrix composes with temporaries, never aliasing as_mat_mul inputs',
    c.includes('as_mat_mul(pa, pb, pc, pd, ptx, pty, *a, *b, *c, *d, *tx, *ty, &na, &nb, &nc, &nd, &ntx, &nty);')
    && c.includes('*a = na; *b = nb; *c = nc; *d = nd; *tx = ntx; *ty = nty;'));
  check('getBounds/getRect use the stroke flag and short-circuit a self target',
    c.includes('as_rect_to_stage(o, &l, &t, &r, &b); as_rect_from_stage(target, &l, &t, &r, &b);')
    && c.includes('if (target != NULL && target != o) {')
    && c.includes('if (!as_bounds_walk(o, 1, 1, &l, &t, &r, &b)) return Rectangle_new(0.0, 0.0, 0.0, 0.0);')
    && c.includes('if (!as_bounds_walk(o, 0, 2, &l, &t, &r, &b)) return Rectangle_new(0.0, 0.0, 0.0, 0.0);'));
  // SWC 矢量：AIR 报的 Shape 包围盒 = 角色自己声明的 SWF ShapeBounds（也等于
  // 路径并集 + 描边，实测 #210/#212/#214 三者完全相等），而不是我们运行时那套
  // 路径点累积盒（它在若干角色上会偏）。命中测试刻意仍用绘制区域（decl 0）。
  check('a display getter reports a baked shape box as its declared ShapeBounds',
    c.includes('} else if (decl == 1 && g->_clip) {')
    && c.includes('*l = g->_clx; *t = g->_cly; *r = g->_clx + g->_clw; *b = g->_cly + g->_clh;')
    && c.includes('static int as_bounds_walk(DisplayObject* o, int with_stroke, int decl,')
    && c.includes('if (!as_bounds_walk(ch, with_stroke, decl, &cl, &ct, &cr, &cb)) continue;'));
  // morph（阶段三百一十四）：显示盒单独一个字段，且只有 decl != 0（显示盒/getRect）
  // 才答它；decl 0（命中测试）仍走实际几何，形变中的 morph 必须按当前形状可点。
  check('a morph answers its START box for both reporting modes and its geometry for hit tests',
    c.includes('if (g->_mdecl && decl != 0) {')
    && c.includes('*l = g->_ml; *t = g->_mt; *r = g->_ml + g->_mw; *b = g->_mt + g->_mh;')
    && !c.includes('if (decl && g->_clip) {'));
  check('hitTestObject intersects stroke-inclusive stage boxes and rejects empties',
    c.includes('return l1 <= r2 && l2 <= r1 && t1 <= b2 && t2 <= b1;')
    && c.includes('if (!as_bounds_walk(o, 1, 1, &l1, &t1, &r1, &b1)) return false;'));
  check('a null point throws TypeError #2007 in localToGlobal/globalToLocal',
    (c.match(/Error #2007: Parameter point must be non-null\./g) || []).length === 2);

  // 阶段三百零二：AIR 把 scrollRect 的内容平折进「上一帧已渲染」的串接矩阵。
  // 设置当次读取仍是旧值，ENTER_FRAME 后自身与祖先的偏移都生效（temp/srtest）；
  // 真应用 List.updateItemIndex 靠它回收国家行，缺了就会在滚动后留下灰带。
  const matrixAt = c.indexOf('static void as_to_stage_matrix(DisplayObject* o,');
  const matrixBody = c.slice(matrixAt, c.indexOf('\nstatic int as_local_point', matrixAt));
  check('local/global geometry folds self and ancestor RENDERED scroll offsets',
    matrixBody.includes('*tx -= *a * o->_scroll_render_x + *c * o->_scroll_render_y;')
    && matrixBody.includes('ptx -= pa * p->_scroll_render_x + pc * p->_scroll_render_y;')
    && !matrixBody.includes('o->_scroll_rect') && !matrixBody.includes('p->_scroll_rect'));
  const renderAt = c.indexOf('static void as_render_object(void* canvas, DisplayObject* o) {');
  const snapshotAt = c.indexOf('o->_scroll_render_x = o->_scroll_rect != NULL ? o->_scroll_rect->x : 0.0;', renderAt);
  const cacheAt = c.indexOf('int use_cache = 0;', renderAt);
  check('the renderer snapshots both scroll axes before any cached-paint branch',
    snapshotAt > renderAt && cacheAt > snapshotAt
    && c.slice(snapshotAt, cacheAt).includes('o->_scroll_render_y = o->_scroll_rect != NULL ? o->_scroll_rect->y : 0.0;'));

  const preamble = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  check('the pure-C Skia stubs still compile against the new geometry code',
    preamble.includes('static inline int as_skia_path_get_bounds(void* p, double* l, double* t, double* r, double* b) { (void)p;'));

  return bad;
}

// ---- DisplayObject.transform.matrix, the TextField repaint fingerprint, cursors ----
// Three adl-fidelity fixes measured in stage 89-51:
//  * `X.transform.matrix` used to be a raw read/write of Transform's own matrix
//    slot, so `get -> rotate(30) -> set` left the object at its old x/y and moved
//    the artwork instead of the object (adl moves the object: assigning a matrix
//    re-derives x/y/rotation/scaleX/scaleY). Reads and writes now route through a
//    compose/decompose accessor pair.
//  * A TextField's auto-bake fingerprint (its repaint signature) ignored the
//    selection range and scroll offset, so a drag-selection only showed up once
//    something else forced a repaint (scrolling).
//  * `Mouse.cursor` was stored but never applied: selectable text never got an
//    I-beam (adl shows one). The generated mouse handler now samples the cursor
//    after dispatch and pushes it to the glue.
function checkTransformMatrix(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [xform] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [xform] ${label}`); }
  };

  const src = [
    'import flash.display.Shape;',
    'import flash.display.Stage;',
    'import flash.geom.Matrix;',
    'import flash.text.TextField;',
    'var s:Shape = new Shape();',
    'var m:Matrix = new Matrix(2, 0, 0, 2, 5, 6);',
    's.transform.matrix = m;',
    'var r:Matrix = s.transform.matrix;',
    'var q:Matrix = (s.transform.matrix = m);',
    'var f:TextField = new TextField();',
    'var t:String = f.text;',
    '',
  ].join('\n');
  const c = generateC(parse(src)).c;
  const preamble = RUNTIME_PREAMBLE.replace(/\r\n/g, '\n');
  const glue = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8');
  const webGlue = readFileSync(join(root, 'vendor', 'web_glue.cc'), 'utf8');
  const body = (sig: string): string => {
    const i = c.indexOf(sig);
    return i < 0 ? '' : c.slice(i, c.indexOf('\n}', i) + 2);
  };
  const count = (s: string, sub: string): number => s.split(sub).length - 1;

  // (1) The accessor pair exists and the expression routes through it on both
  // sides. The old failure mode was a silent no-op: `transform->matrix` was read
  // and written directly, so the write never reached x/y/rotation/scale.
  const getter = body('static Matrix* DisplayObject_get_transform_matrix(void* _this) {');
  const setter = body('static void DisplayObject_set_transform_matrix(void* _this, Matrix* m) {');
  check('a Shape built per-case emits both accessors', getter.length > 0 && setter.length > 0);
  check('the read is the accessor, not Transform\'s raw matrix slot',
    c.includes('DisplayObject_get_transform_matrix((void*)'));
  check('the write is the accessor, not a raw slot store',
    count(c, 'DisplayObject_set_transform_matrix((void*)') >= 2);
  // The getter must hand back a fresh Matrix: adl returns a copy, so mutating the
  // result without setting it back must not move the object.
  check('the getter returns a copy (Matrix_new), never the stored matrix',
    getter.includes('return Matrix_new(') && !getter.includes('return o->transform->matrix;'));

  // (2) The decomposition gauge is the one measured on adl: rotation=atan2(b,a),
  // scaleX=hypot(a,b), determinant sign folded into scaleY, and the residual
  // (skew, if any) re-based on the linear factor so the render stays exact.
  check('rotation comes from atan2(b, a) and the scale from the column norms',
    setter.includes('atan2(m->b, m->a)') && setter.includes('sqrt(m->a * m->a + m->b * m->b)')
    && setter.includes('sqrt(m->c * m->c + m->d * m->d)'));
  check('a negative determinant folds into scaleY', setter.includes('if (det < 0.0) sy = -sy;'));
  check('the residual is re-based (tx/ty zeroed) so it only holds the skew',
    setter.includes('dst->tx = 0.0; dst->ty = 0.0;'));
  check('a singular linear factor still renders the assigned matrix',
    setter.includes('if (sx == 0.0 || sy == 0.0) {') && setter.includes('*dst = *m;'));

  // (3) `a = b.transform.matrix = m` is a property write in AIR, so the expression
  // yields the assigned matrix. The setter returns void, so a value context must
  // hoist the RHS into a temp instead of nesting the call.
  check('a valued transform.matrix write is hoisted, never nested as a void operand',
    !c.includes('(Matrix*)(DisplayObject_set_transform_matrix') && !c.includes(' = DisplayObject_set_transform_matrix'));

  // (4) Stage C: the TextField selection/scroll/text/layout inputs are still
  // render inputs, but invalidation is now WRITE-driven (selection/scrollH/text/
  // setTextFormat setters mark dirty). Those write points are pinned in
  // render/RepaintBoundary; here we only assert no fingerprint residue remains.
  check('the TextField fingerprint is gone (selection/scroll invalidation is write-driven)',
    !c.includes('static uint32_t as_render_fp')
    && !c.includes('as_textformat_fp'));

  // (5) Cursor: the glue seam must exist on every backend, the sampler must run
  // after the mouse dispatch (a listener may set Mouse.cursor or toggle
  // selectable), and leaving the window must restore the arrow.
  check('the generated mouse handler samples the cursor after dispatching',
    c.includes('ASC_window_update_cursor(') && /ASC_window_update_cursor\(id, [^)]*\);\s*\n\s*}\s*\n\s*\n?/.test(c));
  check('the sampler maps Mouse.cursor names and falls back to hit testing',
    body('static int ASC_cursor_kind_of_name(const char* name) {').includes('"ibeam"')
    && c.includes('ASC_cursor_kind_of_name'));
  check('selectable text is reported as an I-beam, everything else the arrow',
    c.includes('AS_CURSOR_IBEAM : AS_CURSOR_ARROW') && c.includes('&TextField_vt'));
  // The AS_CURSOR_* kinds are needed by the generated sampler in EVERY build, so
  // they must be defined exactly ONCE and OUTSIDE the backend branches. A
  // per-branch copy is how the documented "Skia offscreen, no window" manifest
  // lost its enum and stopped compiling (2026-10-06: 10 x "use of undeclared
  // identifier", examples/skia-link.build.example.json); pinning the count keeps
  // the duplication from creeping back, and pinning the position keeps a future
  // copy from landing inside a branch again.
  const cursorDefine = preamble.indexOf('#define AS_CURSOR_ARROW');
  const firstBranch = Math.min(
    ...[preamble.indexOf('#ifdef ASC_USE_SKIA'), preamble.indexOf('#ifdef ASC_USE_WINDOW'),
        preamble.indexOf('#ifdef ASC_RENDER_')].filter((i) => i >= 0));
  check('the cursor kinds are defined exactly once',
    count(preamble, '#define AS_CURSOR_IBEAM  1') === 1);
  check('...and outside every backend branch, so no define set can miss them',
    cursorDefine >= 0 && cursorDefine < firstBranch);
  check('the runtime calls the glue through the as_window_* seam',
    preamble.includes('as_window_set_cursor(int id, int kind) {') && preamble.includes('sk_window_set_cursor(id, kind);')
    && preamble.includes('extern void sk_window_set_cursor(int id, int kind);'));
  check('the native glue defines the seam and caches one SDL_Cursor per kind',
    glue.includes('void sk_window_set_cursor(int id, int kind)') && glue.includes('SDL_CreateSystemCursor')
    && glue.includes('static SDL_Cursor* g_cursors[4]'));
  check('the glue declares the seam before the event pump uses it',
    glue.indexOf('void sk_window_set_cursor(int id, int kind);') < glue.indexOf('SDL_WINDOWEVENT_LEAVE'));
  check('leaving the window restores the arrow',
    glueBodyArrow(glue).includes('sk_window_set_cursor(id, SK_CURSOR_ARROW);'));
  check('the web glue stubs the seam so wasm builds still link',
    webGlue.includes('void sk_window_set_cursor(int id, int kind) { (void)id; (void)kind; }'));

  if (ok > 0) console.log(`[xform] ${ok} transform/cursor checks passed`);
  return bad;
}

// ---- DisplayObject.scale9Grid (stage 101) ----
//
// The AS3 property over the DefineScalingGrid slots, aligned with adl 51.4.1
// (examples/scale9grid.as carries the behavioural assertions; the catches below are
// negative/source-level facts an example cannot pin). The trap this group guards is
// that AIR validates the RAW numbers (so (0.5,0.5,5,5) is inside while (0,5,5,5) is
// not), stores the TRUNCATED ones, and keeps the truncated grid readable after it
// throws -- the store order and the separation of "present" (_s9_on, the getter) from
// "apply" (_s9_apply, the renderer) are exactly what makes that observable behaviour
// hold, so both are pinned here.
function checkScale9Grid(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [s9grid] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [s9grid] ${label}`); }
  };

  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const emitted = [...emitSource.matchAll(/this\.line\(\'((?:[^\'\\]|\\.)*)\'/g)].map((m) => m[1]).join('\n');
  const symbols = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const example = readFileSync(join(root, 'examples', 'scale9grid.as'), 'utf8');
  // The generated C itself, for the bits that are emitted through template literals
  // (the reflection shims and the SWC bind line) and therefore invisible to the
  // `this.line('...')` scrape above.
  const gen = generateC(parse('import flash.display.Sprite;\nimport flash.geom.Rectangle;\n'
    + 'var s:Sprite = new Sprite();\ns.scale9Grid = new Rectangle(10, 10, 5, 5);\n'
    + 'trace(s.scale9Grid.x);\n')).c;

  // The property is an accessor pair over the private C slots -- NOT an AS3 field.
  // Declaring a `_s9x` member in symbols.ts would emit a second `double _s9x;` in
  // every display struct, so pin both the declaration and the single C field.
  check('scale9Grid is a declared getter/setter of type Rectangle',
    symbols.includes("['scale9Grid', dog({ kind: 'object', className: 'Rectangle' })]") &&
    symbols.includes("['scale9Grid', dos('Rectangle')]"));
  check('the grid slots are not exposed as AS3 fields (no duplicate C field)',
    !/[\[]'_s9/.test(symbols) &&
    (emitted.match(/double _s9x;/g) || []).length === 1 &&
    (emitted.match(/int _s9_apply;/g) || []).length === 1);

  // Getter: fresh Rectangle per read, built from the truncated slots.
  check('the getter builds a FRESH Rectangle from the stored slots',
    emitted.includes('Rectangle* DisplayObject_get_scale9Grid(void* _this) {') &&
    emitted.includes('if (!o->_s9_on) return NULL;') &&
    emitted.includes('return Rectangle_new(o->_s9x, o->_s9y, o->_s9w, o->_s9h);'));

  // Setter: validate the raw numbers, store truncated, keep the present bit even when
  // invalid, then throw #2004.
  check('the setter validates the RAW numbers before truncating them',
    emitted.indexOf('int ok = as_do_s9_valid(o, x, y, w, h);') > -1 &&
    emitted.indexOf('int ok = as_do_s9_valid(o, x, y, w, h);') <
      emitted.indexOf('o->_s9x = trunc(x); o->_s9y = trunc(y); o->_s9w = trunc(w); o->_s9h = trunc(h);'));
  check('storage truncates toward zero',
    emitted.includes('o->_s9x = trunc(x); o->_s9y = trunc(y); o->_s9w = trunc(w); o->_s9h = trunc(h);'));
  check('presence and application are separate bits',
    emitted.includes('o->_s9_on = 1; o->_s9_apply = ok;'));
  check('the throw happens AFTER the store, so the getter still reports it',
    emitted.indexOf('o->_s9_on = 1; o->_s9_apply = ok;') <
      emitted.indexOf('as_throw(ArgumentError_new((char*)"Error #2004: One of the parameters is invalid.", 2004))'));
  check('null clears both bits and returns early',
    emitted.includes('if (value == NULL) { o->_s9_on = 0; o->_s9_apply = 0; return; }'));

  // Validation: strictly inside, non-degenerate, bounds come from the object.
  check('validation is strict on all four sides',
    emitted.includes('return x > l && y > t && x + w < r && y + h < b;'));
  check('a degenerate grid is invalid and an empty object has no valid grid',
    emitted.includes('if (!(w > 0.0) || !(h > 0.0)) return 0;') &&
    emitted.includes('if (!as_bounds_walk(o, 1, 1, &l, &t, &r, &b)) return 0;'));

  // Renderer/ctor/wiring.
  check('the 9-slice render gate reads the apply bit, not the present bit',
    emitted.includes("if (o->_s9_apply && (o->scaleX != 1.0 || o->scaleY != 1.0)) {"));
  check('a DefineScalingGrid character sets both bits, so SWC rendering is unchanged',
    emitSource.includes('o->_s9_on = 1; o->_s9_apply = 1; o->_s9x = ${this.formatDouble(g.x)}'));
  check('the DisplayObject ctor resets both bits',
    emitted.includes('o->_s9_on = 0;') && emitted.includes('o->_s9_apply = 0;'));
  check('the dynamic shim unwraps a Rectangle argument (null-safe: #1009 via as_req_inst)',
    gen.includes('DisplayObject_set_scale9Grid(_this, ((Rectangle*)as_v_req_inst(args[0], &Rectangle_vt, "flash.geom::Rectangle")));'));
  check('the compiled accessors are the ones this group pinned',
    gen.includes('static Rectangle* DisplayObject_get_scale9Grid(void* _this) {')
    && gen.includes('return Rectangle_new(o->_s9x, o->_s9y, o->_s9w, o->_s9h);')
    && gen.includes('static int as_do_s9_valid(DisplayObject* o, double x, double y, double w, double h) {')
    && gen.includes('o->_s9_on = 1; o->_s9_apply = ok;')
    && gen.includes('as_throw(ArgumentError_new((char*)"Error #2004: One of the parameters is invalid.", 2004));')
    && gen.includes('if (o->_s9_apply && (o->scaleX != 1.0 || o->scaleY != 1.0)) {'));

  // The example has to be the positive regression, and it must cover the raw-value
  // trap (the one case that separates "validate raw" from "validate truncated").
  check('the example pins the raw-value vs truncated-value trap',
    example.includes('check(setAndRead(box(30, 30, 0, 0), 0.5, 0.5, 5, 5) == "ok", "validation uses the RAW values: (0.5,..) is inside");') &&
    example.includes('check(setAndRead(valid, 25, 25, 5, 5) == "THROW 2004", "touching right/bottom throws");') &&
    example.includes('trace("scale9grid: all assertions passed");'));

  if (ok > 0) console.log(`[s9grid] ${ok} scale9Grid checks passed`);
  return bad;
}

// The SDL_WINDOWEVENT_LEAVE arm of the glue's event switch, isolated so the check
// cannot be satisfied by some other SK_CURSOR_ARROW mention.
function glueBodyArrow(glue: string): string {
  // The body of the SDL_WINDOWEVENT_LEAVE branch: from its marker to the next
  // SDL_WINDOWEVENT case (the branch made room for the "is the pointer really
  // outside" filter and its comment, so a fixed-length slice is not enough).
  const i = glue.indexOf('SDL_WINDOWEVENT_LEAVE) {');
  if (i < 0) return '';
  const next = glue.indexOf('SDL_WINDOWEVENT', i + 30);
  return glue.slice(i, next < 0 ? i + 2400 : next);
}

// ---- TextField.getLineMetrics / flash.text.TextLineMetrics (stage 103) ----
//
// The numbers have to follow AIR's model, which was measured on adl 51.4.1
// (temp/metricprobe/: Metrics6.as, Align6.as, Lead7.as):
//   * out of range -> RangeError #2006 (NOT null);
//   * "height == ascent + descent + leading" with ascent/descent INDEPENDENT of the
//     leading (Monaco 12: 12/3 at leading 0, 4, 10 and -3), so the leading is
//     split back out of the line box (h = asc + desc + leading) instead of being
//     folded into the ascent. The box itself is Skia's per-line height, so a rich
//     paragraph gets one box PER LINE rather than a paragraph-wide average;
//   * x == 2px inset + a PER-LINE alignment shift (center 89/75, right 176/147.5 on a
//     200px field), which is why this uses as_tf_align_index + the line's own width
//     rather than the painter's whole-block as_tf_align_dx;
//   * an empty field is still 1 line and reports textHeight/textWidth 0 (both paths).
function checkLineMetrics(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [linemetrics] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [linemetrics] ${label}`); }
  };

  const glue = readGlue();
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const symbols = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const emitted = [...emitSource.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');
  const example = readFileSync(join(root, 'examples', 'textline.as'), 'utf8');
  // The generated C, for the parts that come out of template literals (the vtable
  // entries and the reflection shims) and are invisible to the scrape above.
  const gen = generateC(parse('import flash.text.TextField;\nimport flash.text.TextLineMetrics;\n'
    + 'var tf:TextField = new TextField();\ntf.text = "a\\nb";\n'
    + 'var m:TextLineMetrics = tf.getLineMetrics(0);\ntrace(m.height, m.ascent);\n')).c;

  // ---- the AS3 surface -------------------------------------------------
  check('TextLineMetrics declares the six Number fields',
    symbols.includes("this.classMap.set('TextLineMetrics', {") &&
    ['x', 'width', 'height', 'ascent', 'descent', 'leading'].every((f) =>
      symbols.includes(`['${f}', tlmf({ kind: 'number' })]`)));
  check('its constructor takes exactly the six documented Numbers, in order',
    /this\.classMap\.set\('TextLineMetrics', \{[\s\S]{0,2500}?constructor: \{ params: \[[\s\S]{0,900}?\{ name: 'x'[\s\S]{0,600}?\{ name: 'leading'/.test(symbols) &&
    (symbols.match(/set\('TextLineMetrics', \{[\s\S]{0,2500}?constructor: \{ params: \[([\s\S]{0,900}?)\] \}/) || ['', ''])[1]
      .split('name:').length - 1 === 6);
  check('TextField.getLineMetrics(index:int) is declared as returning a TextLineMetrics',
    symbols.includes("['getLineMetrics', txm({ kind: 'object', className: 'TextLineMetrics' }, [{ name: 'index', type: 'int', defaultValue: null, isRest: false }])]"));

  // ---- the C function --------------------------------------------------
  check('the line count comes from as_tf_line_table, and the range check throws #2006',
    emitted.includes('int n = as_tf_line_table(tf, starts, NULL, NULL, AS_TF_MAX_LINES);') &&
    emitted.includes('if (index < 0 || index >= n) { as_throw(RangeError_new((char*)"Error #2006: The supplied index is out of bounds.", 2006)); return NULL; }'));
  // The body, isolated: textHeight's no-Skia branch DOES clamp a negative leading
  // (a different model -- it approximates a line height), so a whole-file search
  // for a clamp would false-positive. getLineMetrics must pass it through verbatim.
  const lmBody = gen.slice(gen.indexOf('static TextLineMetrics* TextField_getLineMetrics(void* _this, int index) {'));
  const lmBodyScoped = lmBody.slice(0, lmBody.indexOf('\n}\n'));
  // 阶段三百三十六: the leading comes from the format IN EFFECT ON THE LINE (a
  // stylesheet rule's `leading` lives on the run, adl reports asc 9 / desc 3 /
  // lead 6 for such a line), not from defaultTextFormat -- and it is still not
  // clamped, unlike textHeight's no-Skia approximation.
  // 阶段三百四十二 (G28): the format in effect on the line is the TALLEST one on it,
  // not the one at its first character -- adl reports 20/6 h=26 for
  // "x<font size=24>yy</font>" in either run order (temp/g28/Main5.as), while the
  // line after a <br> keeps its own 12/3 h=15. as_tf_line_fmt owns that rule and
  // serves getLineMetrics and the underline row alike.
  check('the leading comes from the line\'s own format and is NOT clamped',
    lmBodyScoped.includes('double lead = (lf != NULL) ? as_v_num_val(lf->leading) : 0.0;') &&
    lmBodyScoped.includes('TextFormat* lf = as_tf_line_fmt(tf, starts, n, index);') &&
    !/lead\s*<\s*0/.test(lmBodyScoped));
  check('the line format is the tallest run on that line (as_tf_line_fmt)',
    emitted.includes('static TextFormat* as_tf_line_fmt(TextField* tf, const int* starts, int n, int idx) {')
    && emitted.includes('if (sz > bw) { bw = sz; best = rf; }')
    && emitted.includes('if (r1 <= starts[idx] || r0 >= le) continue;'));
  check('an empty line is measured with the DEFAULT format box (idx -1)',
    lmBodyScoped.includes('int lempty = (le0 <= starts[index]) ? 1 : 0;') &&
    lmBodyScoped.includes('as_skia_textlayout_line_box(para, lempty ? -1 : index, lead, fam, size, bold, italic, &asc, &desc, &left, &w);'));
  check('x is the 2px inset, the block align shift and the line box left offset',
    emitted.includes('double x = 2.0 + as_tf_align_dx(tf) + left;'));
  // A field with no layout width (wordWrap off) still honours horizontalAlign PER
  // LINE (adl: 200 px center field, "abc\\ndefghij" -> line left edges 89/75).
  // Skia can only align inside a layout width, so the paragraph is laid out
  // unwrapped once to measure the longest line, then re-laid-out at that width
  // with the real align: no line exceeds it, nothing wraps, and the shifts of the
  // two stages sum to AIR's per-line offset (the M terms cancel, hence the +1).
  check('a width-less field hands its align to the paragraph, sized to its longest line',
    emitted.includes('if (w <= 0.0 && (align == 1 || align == 2)) layoutAlign = align;') &&
    emitted.includes('void* pp = as_skia_textlayout_new_leading(ltext, fmt->font, size, bold, italic, color, leading, letterSpacing, 0.0, 0, collapse);') &&
    emitted.includes('void* pr = as_skia_textlayout_new_runs(ltext, &dr, runs, n, 0.0, 0, collapse);') &&
    emitted.includes('sk_text_run dr;') &&
    emitted.includes('dr.family = fmt->font; dr.size = size;') &&
    emitted.includes('if (m > 0.0) pw = m + 1.0; else pa = 0;') &&
    emitted.includes('tf->_para = as_skia_textlayout_new_leading(ltext, fmt->font, size, bold, italic, color, leading, letterSpacing, pw, pa, collapse);') &&
    emitted.includes('tf->_para = as_skia_textlayout_new_runs(ltext, &dr, runs, n, pw, pa, collapse);'));
  // justify needs a wrap width to stretch into: it is left to the old path.
  check('justify keeps the old path (only center/right are carried into a width-less paragraph)',
    !emitted.includes('&& (align == 3') && !emitted.includes('align <= 3'));
  check('a wrapping field leaves the alignment to Skia (as_tf_align_dx returns 0)',
    emitted.includes('if (tf->wordWrap && tf->_fieldWidth > 0.0) return 0.0;'));
  check('the hit test subtracts the same block shift (a click in a centered field)',
    emitted.includes('double lx = x + (double)leftpx - 2.0 - as_tf_align_dx(tf);'));
  check('height is built as ascent + descent + leading, in that argument order',
    emitted.includes('return TextLineMetrics_new(x, w, asc + desc + lead, asc, desc, lead);'));
  check('the compiled function is the one this group pinned',
    gen.includes('static TextLineMetrics* TextField_getLineMetrics(void* _this, int index) {') &&
    gen.includes('as_throw(RangeError_new((char*)"Error #2006: The supplied index is out of bounds.", 2006));') &&
    gen.includes('return TextLineMetrics_new(x, w, asc + desc + lead, asc, desc, lead);'));

  // ---- the value type --------------------------------------------------
  check('the ctor assigns the six fields in declaration order',
    emitted.includes('o->x = x; o->width = width; o->height = height;') &&
    emitted.includes('o->ascent = ascent; o->descent = descent; o->leading = leading;'));
  check('new allocates on the GC heap and sets the vtable (closed over by the GC)',
    emitted.includes('TextLineMetrics* o = (TextLineMetrics*)gc_alloc(GCT_CLASS, sizeof(TextLineMetrics));') &&
    emitted.includes('o->vtable = &TextLineMetrics_vt;'));
  check('the class is registered as an Object subclass and gets a vtable slot',
    gen.includes('static TextLineMetrics_vtable TextLineMetrics_vt = { "TextLineMetrics", &Object_vt,') &&
    gen.includes('TextLineMetrics* (*getLineMetrics)(void*, int);'));
  check('TextField\'s vtable and method table expose it through both call forms',
    gen.includes('TextField_getLineMetrics,') &&
    // as_method is { name, fn, vis, sig }: the trailing sig is describeType's
    // <method><parameter/></method> source.
    gen.includes('{ "getLineMetrics", TextField_getLineMetrics__dyn, 0, "flash.text::TextLineMetrics;int" }') &&
    // The dynamic thunk's argument is a typed `int` parameter, so it COERCES
    // (ES3 ToInt32); the raw as_v_int_val would read .num and turn a String index
    // into 0 (see unit: emit/DynamicSlotCoercion).
    gen.includes('TextField_getLineMetrics((TextField*)_this, as_v_int_cast(args[0]))'));

  // ---- the glue model --------------------------------------------------
  check('the glue takes the leading and the face explicitly, and writes four outs',
    glue.includes('int sk_textlayout_line_box(void* para, int idx, double leading, const char* family, double size,') &&
    glue.includes('int bold, int italic,') &&
    glue.includes('double* ascent, double* descent, double* left, double* width) {'));
  check('an empty field falls back to the AIR face metrics with width 0',
    /if \(idx >= n\) \{[\s\S]{0,600}?if \(idx != 0 \|\| n != 0\) return 0;[\s\S]{0,300}?SkAirLineMetrics am = sk_air_line_metrics\(family, size, bold, italic\);/.test(glue) &&
    glue.includes('if (left) *left = 0.0;') && glue.includes('if (width) *width = 0.0;'));
  // The per-line box is Skia's own LineMetrics (indexed by the line, never a
  // paragraph-wide stride), and the ascent/descent split is rebuilt to AIR's
  // model: rhalf(face ascent) / rhalf(face descent), dropping the face's line gap.
  // Skia keeps exposing the UNFORCED halves there (the line gap folded in as
  // half-leading), so we read the AIR halves straight from sk_air_line_metrics --
  // the same source the G41 fast path uses, so underline (which disables the fast
  // path) cannot change the reported ascent/descent.
  check('the line box is Skia\'s own per-line box, not a stride over the paragraph',
    glue.includes('LineMetrics& m = lm[idx];') &&
    !glue.includes('double stride = (n > 1) ? (lm[n - 1].fBaseline') &&
    !glue.includes('(double)idx * stride'));
  check('the ascent/descent pair is AIR\'s rounded face halves, not Skia\'s unforced halves',
    glue.includes('double asc = am.asc;') &&
    glue.includes('double desc = am.desc;') &&
    !glue.includes('const double sum = (double)m.fAscent + (double)m.fDescent;') &&
    !glue.includes('double asc = (double)m.fAscent * k;'));
  check('left/width come from the line box itself',
    glue.includes('if (left) *left = (double)m.fLeft;') &&
    glue.includes('if (width) *width = sk_line_advance_incl_spaces((Paragraph*)para, m);'));

  // ---- runtime plumbing: extern + BOTH stubs ---------------------------
  check('runtime declares the extern so C99 does not reject the call',
    runtime.includes('extern int sk_textlayout_line_box(void* para, int idx, double leading, const char* family, double size, int bold, int italic, double* ascent, double* descent, double* left, double* width);'));
  check('both the Skia and the no-Skia inline stubs forward the same 11 arguments',
    runtime.includes('static inline int as_skia_textlayout_line_box(void* p, int i, double ld, const char* fam, double sz, int b, int it, double* a, double* d, double* l, double* w) { return sk_textlayout_line_box(p, i, ld, fam, sz, b, it, a, d, l, w); }') &&
    runtime.includes('static inline int as_skia_textlayout_line_box(void* p, int i, double ld, const char* fam, double sz, int b, int it, double* a, double* d, double* l, double* w) { (void)p; (void)i; (void)ld; (void)fam; (void)sz; (void)b; (void)it; (void)a; (void)d; (void)l; (void)w; return 0; }'));

  // ---- the empty-field fix in textHeight/textWidth ---------------------
  // 阶段四百三十八: the empty-paragraph guard moved into as_tf_metrics_refresh, which
  // leaves _m_ok = 0 and _m_th = 0 when the paragraph has no lines, so both getters
  // answer 0 from the cache. The pure-C (no paragraph) path keeps its own guard.
  check('textHeight returns 0 for an empty field on BOTH paths (Skia and stub)',
    /static void as_tf_metrics_refresh\(TextField\* tf\) \{[\s\S]{0,400}?if \(n < 1\) return;[\s\S]{0,1200}?tf->_m_ok = 1;/.test(gen) &&
    emitted.includes('const char* t = as_tf_layout_text(tf);') &&
    emitted.includes('if (t == NULL || t[0] == 0) return 0.0;'));
// 阶段二百三十七: the raw accessor answers -FLT_MAX for a paragraph that produced
  // no text runs, and autoSize wrote that into _fieldWidth (examples/tf-autosize-empty.as),
  // so BOTH guards must stay: no line box => 0, and the remaining value must come from
  // as_tf_longest_line (clamped to >= 0) rather than from the raw accessor.
  // 阶段四百三十八: the guard now reads the cached line count, and the value is the
  // cached width -- which is only ever written from as_tf_longest_line (see the
  // emit/TextFieldMetricsCache group for that half of the invariant).
  check('textWidth guards the empty paragraph instead of reporting -FLT_MAX',
    /double TextField_get_textWidth\(void\* _this\) \{[\s\S]{0,400}?if \(!tf->_m_ok\) return 0\.0;[\s\S]{0,160}?tf->_m_tw/.test(gen) &&
    /static double as_tf_longest_line\(void\* para\) \{[\s\S]{0,400}?return \(w > 0\.0 && w < 1e30\) \? w : 0\.0;/.test(gen));

  // ---- the example -----------------------------------------------------
  check('the example asserts the adl-measured model (#2006, leading per line, height identity)',
    example.includes('check(errId(empty, 1) == 2006, "getLineMetrics(1) on a 1-line field throws #2006");') &&
    example.includes('check(q0.leading == 4 && q1.leading == 4, "leading is reported on every line, last included");') &&
    example.includes('check(n0.height == n0.ascent + n0.descent - 3, "negative leading shrinks the line height");') &&
    example.includes('check(empty.textHeight == 0, "an empty field has textHeight 0");'));
  check('the example stays valid under the no-Skia regression build (font metrics guarded)',
    example.includes('if (l0.ascent > 0) {') &&
    example.includes('check(l0.ascent == 0 && l0.descent == 0, "no-Skia fallback reports zero font metrics");') &&
    example.includes('trace("textline: all assertions passed; lines="'));
  check('the ctor order and w/h model are asserted in the example too',
    example.includes('check(m.leading == 6, "ctor arg order (leading)");') &&
    example.includes('check(m.ascent == 9.5, "ascent is writable");'));

  if (ok > 0) console.log(`[linemetrics] ${ok} getLineMetrics checks passed`);
  return bad;
}

// ---- G41 light text path: the per-font ASCII glyph-id table ----------------
//
// The G41 single-line fast path shapes through HarfBuzz, whose nominal-glyph
// callback calls SkFont::unicharToGlyph per character. On Windows that is
// IDWriteFontFace::GetGlyphIndices with count=1: ~9us per character (measured
// 2026-12-30 on Windows: a 50-char light shape took 0.475ms against 0.025ms
// for the full SkParagraph path -- the "fast" path was ~20x
// SLOWER there and a 300-changing-label frame took 104ms). The callback now
// reads a 128-entry ASCII table filled with ONE unicharsToGlyphs call when the
// shaping font is created. Pinned here so a refactor cannot put the per-char
// DirectWrite call back (the light predicate is pure ASCII, so 128 covers it).
function checkTextLightNominal(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [textlight] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [textlight] ${label}`); }
  };
  const glue = readGlue();
  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const a = glue.indexOf('static hb_bool_t sk_g42_nominal_glyph');
  const b = glue.indexOf('static hb_position_t sk_g42_h_advance', a);
  const cb = (a >= 0 && b > a) ? glue.slice(a, b) : '';
  check('the shaping font carries a 128-entry ASCII glyph table',
    glue.includes('struct sk_g42_font {') && glue.includes('SkGlyphID ascii[128];'));
  check('the nominal-glyph callback answers ASCII from the table',
    cb.includes('if (f->ascii_ok && u < 128) g = f->ascii[u];'));
  check('...and unicharToGlyph is only the non-ASCII fallback',
    cb.includes('else g = f->font->unicharToGlyph(u);')
    && cb.indexOf('ascii[u]') >= 0 && cb.indexOf('ascii[u]') < cb.indexOf('unicharToGlyph(u)')
    && !cb.includes('SkGlyphID g = font->unicharToGlyph(u);'));
  check('the table is filled by one batch unicharsToGlyphs call per shaping font',
    glue.includes('tf->unicharsToGlyphs(uni, 128, gf->ascii); gf->ascii_ok = 1;')
    && glue.includes('hb_font_set_funcs(sub, sk_g42_funcs(), gf, sk_g42_font_destroy);'));
  check('the light predicate is still pure ASCII, so 128 entries cover every input',
    emitSource.includes('as_tf_fast_ascii') && emitSource.includes('c >= 0x80'));
  if (ok > 0) console.log(`[textlight] ${ok} light-path nominal-glyph checks passed`);
  return bad;
}

// ---- display-list add/remove events (the TalkMED ViewControl leak) ----------
//
// AIR dispatches ADDED/REMOVED (bubbling) and ADDED_TO_STAGE/REMOVED_FROM_STAGE
// (non-bubbling, one per descendant) on every add/remove; nothing stage-related
// when the container is off the stage; and addChild() of an object that already
// has a parent first removes it (REMOVED through the OLD parent, then ADDED).
// Every expected string in the example is verbatim adl 51.4.1 output
// (temp/dlprobe/), and the example is what test/examples.ts executes; these are
// the source-level invariants behind it. Not cosmetic: TalkMED's
// com.vsdevelop.proxy.ViewControl listens for Event.REMOVED and stops a leaked
// Timer from it -- with no "removed" at all, closing the WeChat scan-code dialog
// left its 2 s poll running forever.
function checkListEvents(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [listev] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [listev] ${label}`); }
  };

  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const emitted = [...emitSource.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');

  check('ADDED/REMOVED bubble, the stage pair does not',
    emitted.includes('EventDispatcher_dispatchEvent(child, Event_new((char*)"added", true, false));') &&
    (emitted.match(/EventDispatcher_dispatchEvent\(child, Event_new\(\(char\*\)"added", true, false\)\);/g) ?? []).length === 2 &&
    emitted.includes('EventDispatcher_dispatchEvent(child, Event_new((char*)"removed", true, false));') &&
    emitted.includes('as_disp_stage_walk(child, (char*)"addedToStage");') &&
    emitted.includes('as_disp_stage_walk(child, (char*)"removedFromStage");') &&
    emitted.includes('EventDispatcher_dispatchEvent((void*)o, (Event*)Event_new(type, false, false));'));

  check('the stage pair walks the whole subtree, parent first',
    emitted.includes('static void as_disp_stage_walk(DisplayObject* o, char* type) {') &&
    emitted.includes('if (!as_is((void*)o, &DisplayObjectContainer_vt)) return;') &&
    emitted.includes('for (int i = 0; i < c->children->length; i++) as_disp_stage_walk((DisplayObject*)as_v_obj_val(c->children->data[i]), type);'));

  // DisplayObject_get_stage deliberately falls back to ASC_root_stage (the document
  // class's `stage` is non-null in its constructor, matching Flash) -- but an orphan
  // is NOT on the stage in AIR, so the event path must ask the strict question.
  check('off-stage containers dispatch no stage events (no root-stage fallback)',
    emitted.includes('static int as_on_stage(DisplayObject* o) {') &&
    emitted.includes('return o->vtable != NULL && strcmp(o->vtable->cls_name, "Stage") == 0;') &&
    (emitted.match(/if \(as_on_stage\(\(DisplayObject\*\)_this\)\) as_disp_stage_walk\(child, /g) ?? []).length === 2 &&
    emitted.includes('int was_on_stage = as_on_stage(child);') &&
    !emitted.includes('if (DisplayObject_get_stage(_this) != NULL) EventDispatcher_dispatchEvent(child,'));

  // AIR dispatches REMOVED while the child is still attached (the handler sees
  // parent/numChildren/index intact and the event bubbles to the parent).
  check('REMOVED is dispatched before the child is detached, then re-found',
    emitted.includes('int was_on_stage = as_on_stage(child);') &&
    emitted.includes('as_disp_stage_walk(child, (char*)"removedFromStage");') &&
    emitted.includes('if ((DisplayObject*)as_v_obj_val(c->children->data[i]) != child) continue;') &&
    emitted.includes('if (child->parent == (Object*)_this) child->parent = NULL;') &&
    emitted.includes('return DisplayObjectContainer_removeChild(_this, (DisplayObject*)as_v_obj_val(c->children->data[index]));'));

  // Order matters, not just presence: AIR walks REMOVED_FROM_STAGE while the
  // child is still in the old parent, so the handler can read parent,
  // numChildren, index and stage -- measured in temp/dispabort. Detaching first
  // sent a tooltip relistener to the wrong Stage, which left the handler alive
  // to throw #1009 on every mouseMove and abort the dispatch before the next
  // tooltip handler ran.
  {
    const iRemoved = emitted.indexOf('EventDispatcher_dispatchEvent(child, Event_new((char*)"removed", true, false));');
    const iStage = emitted.indexOf('as_disp_stage_walk(child, (char*)"removedFromStage");');
    const iDetach = emitted.indexOf('if (child->parent == (Object*)_this) child->parent = NULL;');
    check('REMOVED_FROM_STAGE is dispatched while the child is still attached',
      iRemoved > 0 && iStage > iRemoved && iDetach > iStage);
  }

  check('addChild implicitly re-parents through the old parent first',
    (emitted.match(/if \(child->parent != NULL\) DisplayObjectContainer_removeChild\(\(void\*\)child->parent, child\);/g) ?? []).length === 2);

  // ---- removeChildren(): ASCENDING from beginIndex, endIndex INCLUSIVE ----
  //
  // 阶段三百（temp/dlorder，adl 51.4.1 四种子件 A..D 实测）：
  //   removeChildren()     -> A B C D ；removeChildren(0,2) -> A B C（剩 D）
  //   removeChildren(1,3)  -> B C D ；removeChildren(0,0) -> A（剩 BCD）
  // 顺序是硬语义，不是实现细节：真应用关闭会议时
  // ViewControl.removeChildall() 调 removeChildren()，而被摘掉的 VideoRootView 在自己的
  // REMOVED_FROM_STAGE 里做 `upBtn.parent.removeChild(upBtn)` —— upBtn 是同一个父容器的
  // **后加兄弟**。降序（旧实现从 endIndex-1 往下）会先摘掉 upBtn，等视图的 handler 跑时
  // upBtn.parent 已是 NULL，#1009 打断整条关闭链（diag.log：紧接 #1009 的就是 websocket close）。
  check('removeChildren walks ASCENDING from beginIndex (one removal per slot)',
    emitted.includes('if (endIndex >= c->children->length) endIndex = c->children->length - 1;') &&
    emitted.includes('int n = endIndex - beginIndex + 1;') &&
    emitted.includes('for (int i = 0; i < n; i++) DisplayObjectContainer_removeChildAt(_this, beginIndex);') &&
    !/for \(int i = endIndex - 1; i >= beginIndex; i--\)/.test(emitted));
  check('a re-entrant handler cannot walk removeChildAt out of range',
    /DisplayObjectContainer_removeChildAt\(void\* _this, int index\) \{[\s\S]{0,200}?index >= c->children->length\) return NULL;/.test(emitted));

  // The behaviour itself is pinned by the example (run by test/examples.ts).
  const example = readFileSync(join(root, 'examples', 'displaylist-events.as'), 'utf8');
  check('the example asserts the adl-measured sequences verbatim',
    example.includes('check("addChild", "kid:added b=1 p=2 kid:added b=1 p=3 kid:addedToStage b=0 p=2 ");') &&
    example.includes('check("nested addChild", "grand:added b=1 p=2 grand:added b=1 p=3 grand:added b=1 p=3 grand:addedToStage b=0 p=2 ");') &&
    example.includes('check("removeChild", "kid:removed b=1 p=2 kid:removed b=1 p=3 kid:removedFromStage b=0 p=2 ");') &&
    example.includes('check("removeChildAt", "kid:removed b=1 p=2 kid:removed b=1 p=3 kid:removedFromStage b=0 p=2 grand:removedFromStage b=0 p=2 ");') &&
    example.includes('check("addChild off stage", "c2:added b=1 p=2 ");') &&
    example.includes('check("re-parent", "kid:removed b=1 p=2 kid:removed b=1 p=3 kid:removedFromStage b=0 p=2 grand:removedFromStage b=0 p=2 kid:added b=1 p=2 kid:addedToStage b=0 p=2 grand:addedToStage b=0 p=2 ");') &&
    example.includes('check("subtree remove", "sub:removed b=1 p=2 sub:removedFromStage b=0 p=2 subsub:removedFromStage b=0 p=2 ")'));

  if (ok > 0) console.log(`[listev] ${ok} display-list event checks passed`);
  return bad;
}

// ---- TextField.autoSize 的大小口径 + 装不上的字族的兜底脸（阶段一百六十八）----
//
// 两个 AIR 保真回归，都用 adl 51.4.1 双端同源探针定过真值（temp/tfswc 的 case ⑥⑦⑧⑨⑩，
// 修后 AOT 侧与 adl 的报告逐字相同）：
//   ① wordWrap=true 时 autoSize **只改高度**（height = textHeight + 4），宽度保持用户值；
//      只有 wordWrap=false 才 width = textWidth + 4。旧的「高度从当前换行宽算、宽度取换行后的
//      最长行 + 4」会在每次绘制后把宽度再收一圈（290 → 64.66 → 50.66 → 36.66 → 32），
//      把 AI 同传列表项的 title 断成三行压住 ctime。
//   ② 装不上的字族用**平台默认脸**的行盒（adl 对 MiSans Regular / 宋体 量到 16px → 行盒 16 = 
//      Helvetica），不是「哪个 CJK 脸供字形就用哪个的行盒」（PingFang/Songti SC 1.4em → 22）。
// 行为型判据（断言式）在 examples/autosize-metrics.as；这里只钉生成 C / glue 的结构，
// 因为 CI 上既没有 微软雅黑 也没有 MiSans，像素级真值不可能有。
function checkAutoSizeMetrics(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [autosize] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [autosize] ${label}`); }
  };

  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const glue = readGlue();
  const emitted = [...emitSource.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');
  const example = readFileSync(join(root, 'examples', 'autosize-metrics.as'), 'utf8');
  const registry = readFileSync(join(root, 'test', 'examples.ts'), 'utf8');

  // ① autoSize：宽度只在 wordWrap=false 时才跟 textWidth 走
  check('the width hug is guarded on wordWrap (height stays unconditional)',
    emitted.includes('double nw = tf->wordWrap ? tf->_fieldWidth : tw + 4.0;') &&
    emitted.includes('double nh = th + 4.0;') &&
    !/^\ttf->_fieldWidth = tw \+ 4\.0;$/m.test(emitted));

  // ①b 几何读取也要刷新 autoSize（adl 赋值后不画就能读到新高度）
  check('geometry access refreshes autoSize (as_do_extents -> as_tf_apply_autosize)',
    emitted.includes('if (as_is((void*)o, &TextField_vt)) as_tf_apply_autosize((TextField*)o);'));

  // ② 装不上的字族 → 平台默认脸（名字替换 + 度量兜底两处都在）
  const aliasBody = glue.slice(glue.indexOf('static const char* sk_family_alias(const char* family) {'));
  check('an uninstalled family is substituted with the platform default family',
    aliasBody.includes('!mgr->matchFamilyStyle(family, SkFontStyle())') &&
    aliasBody.includes('dflt->getFamilyName(&n)') &&
    aliasBody.includes('alias_cache'));
  check('the typeface lookup falls back to the default face when the family misses',
    glue.includes('if (!tf && mgr) tf = mgr->matchFamilyStyle(nullptr, style);'));

  // ③ 行为型回归必须真的存在并被回归套件跑到（链 Skia，否则度量恒 0）
  check('examples/autosize-metrics.as asserts the no-cascade + fallback rules',
    example.includes('反复绘制后宽度/行数不得自噬') &&
    example.includes('wordWrap=false 时宽度收成 textWidth + 4') &&
    example.includes('装不上的字族必须用平台默认脸的行盒'));
  check('the example is registered with its Skia manifest',
    registry.includes("'autosize-metrics.as': ['--manifest', join(dir, 'autosize-metrics.build.json')]"));

  if (ok > 0) console.log(`[autosize] ${ok} autoSize/family-fallback checks passed`);
  return bad;
}

// unit: display/TfScaleMetrics — TextField 缩放下的度量/字形口径（阶段一百六十九，adl 口径：
// textWidth/textHeight = 名义 × scaleY/scaleX（含祖先链），字形按 scaleY 整体缩放、scaleX 不拉宽）。
// 结构钉子盯生成 C 的两处来源：度量 getter 的 ÷ 比值、绘制前对 CTM 的归一化；行为钉子靠
// examples/tf-scale-metrics.as 的相对断言 + temp/tfswc 双端探针（case ⑯⑯b⑯c⑰b）钉绝对数。
function checkTfScaleMetrics(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [tfscale] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [tfscale] ${label}`); }
  };

  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const emitted = [...emitSource.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');
  const example = readFileSync(join(root, 'examples', 'tf-scale-metrics.as'), 'utf8');
  const registry = readFileSync(join(root, 'test', 'examples.ts'), 'utf8');

  // ① 累积 scale 助手真的沿 parent 链走，而且线性部分按 T·R·S·M 的顺序累乘
  check('the accumulated scale walks the parent chain',
    emitted.includes('for (DisplayObject* p = o; p != NULL; p = (DisplayObject*)p->parent) {'));
  check('the accumulated scale composes R(rotation)*S(scaleX,scaleY)*transform.matrix',
    emitted.includes('double la = cs * p->scaleX, lb = sn * p->scaleX, lc = -sn * p->scaleY, ld = cs * p->scaleY;') &&
    emitted.includes('Matrix* m = (p->transform != NULL) ? p->transform->matrix : NULL;'));

  // ② 度量 = 名义 × (scaleY/scaleX)，两个方向同一个除数
  check('the ratio is scaleY/scaleX',
    emitted.includes('return (sx > 0.0) ? sy / sx : 1.0;'));
  // 阶段四百三十八: both read the paragraph-cached extent (_m_tw / _m_th), which is
  // exactly what the old code recomputed per read (see emit/TextFieldMetricsCache).
  check('textWidth is scaled by the ratio',
    emitted.includes('return tf->_m_tw * as_tf_scale_ratio(tf);'));
  check('textHeight is scaled by the ratio (Skia path)',
    emitted.includes('return tf->_m_th * as_tf_scale_ratio(tf);'));
  check('textHeight is scaled by the ratio (pure-C path)',
    emitted.includes('double lh = (double)lk * (size * 1.2 + lead) - ((lk > 1) ? lead : 0.0);')
    && emitted.includes('return lh * as_tf_scale_ratio(tf);'));

  // ③ 绘制前把 CTM 归一成 scaleY 的均匀缩放；基准必须是**画布实际缩放**。
  //
  // 曾经用 ASC_bake_ctm_*（bake 的「最终落点」缩放，边界线/caret 需要它），但那个值
  // **已经含字段自身的 scaleX**，拿它当除数等于把要消除的拉伸又留下：TalkMED 登录页
  // 两个页签（SWC placement scaleX 0.9594、dpr 1.5 ⇒ canvas 1.439072 x 1.5）在 bake 里
  // 只归一化到 1.439072，比 live 的 1.5 窄 4%；每次焦点切换祖先 bake 掉一帧，两个页签
  // 就右跳 3-4 px 再回来。画布缩放在两遍渲染里是同一个数（bake 被封顶时两轴同乘 f，
  // 比值不变），所以只有它能让 live 与 bake 一致。
  check('the glyph paint normalises the CTM to a uniform scaleY',
    emitted.includes('if (tsx > 0.0 && tsy > 0.0 && fabs(tsy / tsx - 1.0) > 1e-9) as_skia_canvas_scale(canvas, tsy / tsx, 1.0);'));
  check('the normalisation measures the CANVAS scale, not the published bake CTM',
    emitted.includes('as_skia_canvas_total_scale(canvas, &tsx, &tsy);') &&
    !emitted.includes('double tsx = ASC_bake_ctm_x, tsy = ASC_bake_ctm_y;'));

  // ④ 行为型回归必须存在并被套件跑到（链 Skia，否则度量恒 0、draw 是空桩）
  check('examples/tf-scale-metrics.as asserts both the metric and the glyph rules',
    example.includes('scaleX=2 时 textWidth 减半') &&
    example.includes('scaleX=2 时 textHeight 也减半（同除 scaleX）') &&
    example.includes('父容器 scaleX=2 时子字段 textWidth 减半') &&
    example.includes('scaleX=2 不得把字形横向拉宽') &&
    example.includes('scaleY=2 时字形整体放大一倍') &&
    example.includes('烘焙下字段自身 scaleX=2 也不得拉宽字形'));
  check('the example is registered with its Skia manifest',
    registry.includes("'tf-scale-metrics.as': ['--manifest', join(dir, 'tf-scale-metrics.build.json')]"));

  if (ok > 0) console.log(`[tfscale] ${ok} TextField scale-metric checks passed`);
  return bad;
}

// unit: swc/TextChildOrigin — 被缩放的文本子件的 x/y（阶段一百六十九；adl 口径：
// 文本子件的 RECT 原点在**角色自己的空间**里，故要走 placement 的线性部分，且 AIR 把结果
// 存回 twip 栅格（1/20 px）。真值 = temp/tfswc case ⑰ 的四个判别例（subtitleskin.ctime
// 12.0000 / filesskin.tab1 0.0500 / filesskin.tab2 90.1000 / logintabskin.tab1 0.0000，
// 与 `tx + ox` 分别差 11.7 / 0.45 / 0.45 / 0.10 px）。本组只钉生成侧来源与两处调用点，
// 绝对数由 temp/tfswc 双端探针钉（CI 无 .swc，见 test/unit 的约定：不断言 temp/ 内容）。
function checkSwcTextChildOrigin(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [swcxy] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [swcxy] ${label}`); }
  };

  // Normalize CRLF: this repo keeps sources CRLF on Windows (only *.bat is pinned
  // by .gitattributes), while two pins below match a literal '\n' between two lines
  // of src/emit.ts. Unnormalized, the same untouched code is green on the LF CI
  // checkout and false-red here -- a line-ending artifact reported as a code
  // regression. Generated C is emitted with '\n' on every host, so only these two
  // source-file reads need it.
  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8').replace(/\r\n/g, '\n');
  const swcSource = readFileSync(join(root, 'src', 'swc.ts'), 'utf8').replace(/\r\n/g, '\n');

  // ① 原点走线性部分，并把结果落到 AIR 的 twip 栅格上
  const helper = emitSource.slice(emitSource.indexOf('private swcTextChildXY('));
  const helperDoc = emitSource.slice(emitSource.indexOf('a TEXT child reports for a placement'));
  check('the RECT origin is mapped through the placement linear part',
    helper.includes('x: round20(m[4] + m[0] * ox + m[2] * oy),') &&
    helper.includes('y: round20(m[5] + m[1] * ox + m[3] * oy),'));
  check('the result is snapped to the twip grid (1/20 px)',
    helper.includes('const round20 = (v: number): number => Math.round(v * 20) / 20;'));

  // ② 两处（帧 1 placement / 时间轴 modify）都必须走这个 helper，不能再各算一份
  check('the frame-1 placement uses the helper',
    emitSource.includes('const { x, y } = this.swcTextChildXY(m, ox, oy);\n      this.line(`  ${child}->x = '));
  check('the timeline modify path uses the helper',
    emitSource.includes('const { x, y } = this.swcTextChildXY(m, ox, oy);\n      this.line(`${name}->x = '));
  check('no call site still adds the raw origin',
    !/->x = \$\{this\.formatDouble\(m\[4\] \+ ox\)\}/.test(emitSource));

  // ③ 四条判别证据留在注释里（数量级决定 1/20 取整这一条）
  check('the four discriminating measurements are cited',
    helperDoc.includes('subtitleskin.ctime') && helperDoc.includes('filesskin.tab1') &&
    helperDoc.includes('filesskin.tab2') && helperDoc.includes('logintabskin.tab1') &&
    helperDoc.includes('adl 12.0000') && helperDoc.includes('adl  0.0500') && helperDoc.includes('adl  0.0000'));

  // ④ swc.ts 的接口注释同步（老注释写的是 `x = matrix.tx + xmin`）
  check('swc.ts documents the linear-part + twip-grid rule',
    swcSource.includes('x = round20(tx + a*xmin + c*ymin)'));

  if (ok > 0) console.log(`[swcxy] ${ok} SWC text-child origin checks passed`);
  return bad;
}

// unit: display/McButtonState — MovieClip 的三种按钮态（阶段一百七十一）。
// adl 51.4.1 实测口径在 temp/btnprobe（Probe.as + p4~p7 截图 + Aot.as 双端）；本组只钉生成侧
// 来源与关键判断点（CI 无 .swc，按 test/unit 约定不断言 temp/ 内容）。四条最容易再丢的东西：
//   ① 门是 buttonMode（不是“有标签就算按钮”）；
//   ② 帧由标签决定，且缺失时按 _down → _over → _up 退链；
//   ③ 按压锁在“按下的那个对象”上（生成号递增，鼠标松开靠 ASC_mouse_down 清）；
//   ④ 状态在**指纹 pass**与绘制 pass 两处都要结算 —— 祖先被自动烘培时只有指纹 pass 会走到子件。
function checkMcButtonState(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [mcbtn] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [mcbtn] ${label}`); }
  };

  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const symbolsSource = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const registry = readFileSync(join(root, 'test', 'examples.ts'), 'utf8');
  const example = readFileSync(join(root, 'examples', 'swc-mc-button.as'), 'utf8');
  const fn = emitSource.slice(emitSource.indexOf("this.line('static void as_mc_button_state(DisplayObject* o) {')"));

  // ① 三道门：有烘培时间轴、buttonMode、真的有鼠标（离屏保持 _up）。第三道门按对象
  // **自己的** stage 看（阶段二百零七：指针态按 Stage 隔离）
  check('the state machine is gated on a baked timeline, buttonMode and a live pointer',
    fn.includes("if (mc->_tl_char == 0) return;") &&
    fn.includes("if (!((InteractiveObject*)o)->buttonMode) return;") &&
    fn.includes('Stage* mst = as_mouse_owner_stage(o);') &&
    fn.includes('if (mst == NULL || !mst->_mouse_in) return;'));

  // ② 帧由标签决定 + 缺失时退链（不作帧号映射）
  check('the frame comes from the label, with a _down -> _over -> _up fallback chain',
    fn.includes("const char* want = pressed ? \"_down\" : (over ? \"_over\" : \"_up\");") &&
    fn.includes("as_swc_tl_labelframe(mc->_tl_char, want)") &&
    fn.includes("if (f <= 0 && pressed) f = as_swc_tl_labelframe(mc->_tl_char, \"_over\");") &&
    fn.includes("if (f <= 0 && (pressed || over)) f = as_swc_tl_labelframe(mc->_tl_char, \"_up\");"));
  check('an unchanged state never re-enters as_mc_goto (frame scripts must not replay)',
    fn.includes('if (f > 0 && f != mc->currentFrame) as_mc_goto(mc, f);'));
  check('the roll-over target is the pick result, walked up the ancestor chain',
    emitSource.includes("this.line('for (DisplayObject* p = (DisplayObject*)ASC_mouse_target; p != NULL; p = (DisplayObject*)p->parent) if (p == o) return 1;');"));

  // ③ 按压锁：按下的代际 + 只增不减 + 链上盖章
  check('the press is latched by a generation on the pressed chain',
    emitSource.includes("for (DisplayObject* p = (DisplayObject*)target; p != NULL; p = (DisplayObject*)p->parent) { if (as_is((void*)p, &InteractiveObject_vt)) ((InteractiveObject*)p)->_btn_press_gen = ASC_press_gen; }") &&
    fn.includes('int pressed = ASC_mouse_down && ASC_press_gen != 0 && ((InteractiveObject*)o)->_btn_press_gen == ASC_press_gen;'));
  check('the generation only grows (a stale stamp can never match a later press)',
    emitSource.includes("if (ASC_press_gen <= 0) ASC_press_gen = 1;") &&
    !emitSource.includes("ASC_press_gen = 0;  // mouseUp"));
  check('the private latch field is declared on InteractiveObject (not a GC-rooted pointer)',
    symbolsSource.includes("['_btn_press_gen', { type: { kind: 'int' }, init: null, visibility: 'private', owner: 'InteractiveObject'"));

  // ④ 两处结算点：绘制 pass + 状态结算 pass（祖先被自动烘培时只有后者会走到子件）
  check('the state settles in the paint pass',
    emitSource.includes("if (as_is((void*)o, &MovieClip_vt)) as_mc_button_state(o);"));
  check('the state settles in as_render_states (baked-ancestor path)',
    emitSource.includes("if (as_is(o, &MovieClip_vt)) as_mc_button_state(o);"));
  check('a timeline frame change marks the MovieClip dirty (write-driven, not a fingerprint)',
    emitSource.includes('if (f != o->currentFrame) as_mark_dirty((DisplayObject*)o);'));

  // ⑤ 每帧刷新拾取目标（鼠标停着不动时也要跟着显示列表变）+ 两个入口都要刷新，
  // 且用的是**正在绘制那个 stage** 自己的坐标
  check('the pointer target is refreshed once per pass, in both paint entries',
    (emitSource.match(/as_mouse_refresh_target\(\(DisplayObject\*\)/g) ?? []).length === 2 &&
    emitSource.includes('ASC_mouse_target = (mst != NULL && mst->_mouse_in) ? as_pick_hit((void*)root, mst->_mouse_x, mst->_mouse_y) : NULL;'));

  // ⑥ 四条实测结论留在注释里（门是 buttonMode / 帧看标签 / 按压锁 / 祖先烘培）
  const doc = emitSource.slice(emitSource.indexOf('MovieClip button states: buttonMode + the FrameLabel triple'));
  check('the measurements are cited in the runtime comment',
    doc.slice(0, 4000).includes('gate = buttonMode, NOT the labels') &&
    doc.slice(0, 4000).includes('the LABEL decides the frame, not an index') &&
    doc.slice(0, 4000).includes('press is LATCHED') &&
    doc.slice(0, 4000).includes('29 symbols in the TalkMED skin carry the triple'));

  // ⑦ 示例与登记
  check('the example is registered with the Skia manifest and the skin requirement',
    registry.includes("'swc-mc-button.as': ['--manifest', join(dir, 'swc-bitmap.build.json')]") &&
    registry.includes("'swc-mc-button.as': join(dir, 'embed-assets', 'skin.swc')"));
  check('the example asserts the exact label frames measured on adl',
    example.includes('_up@1,_over@4,_down@7') && example.includes('_up@1,_over@5,_down@10') &&
    example.includes('home card roll-over -> 5:_over'));
  check('the example exercises the auto-bake (many frames per state) and pixel differences',
    example.includes('for (var i:int = 0; i < n; i++) stage.render(400, 700, "temp/swc-mc-button.png");') &&
    example.includes('function inkDiff(a:BitmapData, b:BitmapData):int'));

  if (ok > 0) console.log(`[mcbtn] ${ok} MovieClip button-state checks passed`);
  return bad;
}

// unit: display/PerStagePointer — 指针态按 Stage 隔离 + 离开窗口的回滚（阶段二百零七）。
// AIR 每个 Stage 各有一份指针（一个 NativeWindow 一个 Stage），所以坐标必须挂在 Stage 对象上。
// 旧实现把它们放在进程级 static 里，症状是「鼠标在别的窗口里动一下，本窗口的按钮就悬停、
// mouseX/mouseY 跟着别的窗口的客户端坐标走」（实测现场 temp/mouse2w：双窗口 + 真实指针 +
// Stage.dispatchMouse 两臂；行为钉子见 examples/pointer-per-stage.as，变异测试可击穿）。
// 本组钉五件最容易再丢的事：
//   ① 坐标在 Stage 上（私有槽），进程级坐标一个不剩；
//   ② 每个读点都从**对象自己的** stage 取坐标（SimpleButton 态、MovieClip 态、mouseX/Y、刷新拾取目标）；
//   ③ 取 stage 的助手刻意**没有** ASC_root_stage 兜底（DisplayObject_get_stage 的兜底会借来别的窗口的 stage）；
//   ④ 悬停门是 `_mouse_in`、坐标门是 `_mouse_has`（adl 实测：离开窗口回滚悬停态但**保留**坐标）；
//   ⑤ 离开事件（SDL_WINDOWEVENT_LEAVE → "mouseLeave"）两端都在，且按键期间被忽略。
//   另外 ASC_mouse_down 仍是进程级（一个 OS 指针、一个按键态，在别的窗口松手也要清）。
function checkPerStagePointer(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [perstage] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [perstage] ${label}`); }
  };

  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const symbolsSource = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const example = readFileSync(join(root, 'examples', 'pointer-per-stage.as'), 'utf8');
  const glue = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8');
  const webGlue = readFileSync(join(root, 'vendor', 'web_glue.cc'), 'utf8');
  const owner = emitSource.slice(emitSource.indexOf('static Stage* as_mouse_owner_stage'));
  const sbtn = emitSource.slice(emitSource.indexOf("this.line('static DisplayObject* as_sbtn_state(DisplayObject* o) {'"));
  const dispatch = emitSource.slice(emitSource.indexOf("this.line('void Stage_dispatchMouse(void* _this"));

  // ① 坐标挂在 Stage 上，进程级坐标一个不剩
  check('the pointer coordinates live on the Stage (private slots)',
    symbolsSource.includes("['_mouse_x', stgp({ kind: 'number' })]") &&
    symbolsSource.includes("['_mouse_y', stgp({ kind: 'number' })]") &&
    symbolsSource.includes("['_mouse_has', stgp({ kind: 'bool' })]") &&
    symbolsSource.includes("['_mouse_in', stgp({ kind: 'bool' })]"));
  check('no process-wide pointer coordinate survives in the emitter',
    !emitSource.includes('ASC_mouse_x') && !emitSource.includes('ASC_mouse_y') && !emitSource.includes('ASC_mouse_has'));
  check('the dispatch writes the stage it was called on, not a shared slot',
    emitSource.includes("this.line('Stage* mst = (Stage*)_this;')") &&
    emitSource.includes('if (mst != NULL) { mst->_mouse_x = x; mst->_mouse_y = y; mst->_mouse_has = true; mst->_mouse_in = true; }'));

  // ② 每个读点各取自己的 stage
  check('every reader resolves the object own stage through the helper',
    (emitSource.match(/as_mouse_owner_stage\(/g) ?? []).length >= 6);
  check('the SimpleButton state hovers off that button own stage',
    sbtn.includes('Stage* mst = as_mouse_owner_stage(o);') &&
    sbtn.includes('int hover = (mst != NULL && mst->_mouse_in) ? as_sbtn_contains(b, mst->_mouse_x, mst->_mouse_y) : 0;'));
  check('mouseX/mouseY read the stage the object belongs to',
    emitSource.includes('double DisplayObject_get_mouseX(void* _this) { Stage* mst = as_mouse_owner_stage((DisplayObject*)_this); if (mst == NULL || !mst->_mouse_has) return 0.0;'));
  check('the paint pass refreshes the roll-over target from the stage it paints',
    emitSource.includes('ASC_mouse_target = (mst != NULL && mst->_mouse_in) ? as_pick_hit((void*)root, mst->_mouse_x, mst->_mouse_y) : NULL;'));

  // ③ 助手不借别的窗口的 stage
  check('as_mouse_owner_stage walks to the root and demands it BE a Stage',
    owner.includes('while (o != NULL && o->parent != NULL) o = (DisplayObject*)o->parent;') &&
    owner.includes('strcmp(o->vtable->cls_name, "Stage") == 0') &&
    !owner.slice(0, 900).includes('ASC_root_stage'));

  // ④ 离开窗口：悬停门回 false、坐标门不动（adl 实测「回滚悬停态但保留坐标」）—— 只看
  //    分支自己的语句（到它自己的 return 为止），绝不能碰坐标：
  const leaveAt = dispatch.indexOf('strcmp(type, "mouseLeave")');
  const leave = dispatch.slice(leaveAt, dispatch.indexOf("this.line('return;')", leaveAt));
  check('a leave clears the hover gate and NOT the coordinates',
    dispatch.includes("this.line('if (strcmp(type, \"mouseLeave\") == 0) {')") &&
    leave.includes('mst->_mouse_in = false;') &&
    !leave.includes('_mouse_x =') && !leave.includes('_mouse_y =') && !leave.includes('_mouse_has ='));
  check('a leave dispatches the AIR-measured mouseLeave ON THE STAGE',
    dispatch.includes('EventDispatcher_dispatchEvent((void*)mst, (Event*)Event_new((char*)"mouseLeave", false, false));'));
  check('a leave while the button is held is ignored (the press owns the pointer)',
    dispatch.includes('if (mst != NULL && !ASC_mouse_down) {'));
  check('mouseX/mouseY still gate on the coordinate slot, not on the hover slot',
    emitSource.includes('Stage* mst = as_mouse_owner_stage((DisplayObject*)_this); if (mst == NULL || !mst->_mouse_has) return 0.0;'));
  // 后端那一半：没有它，窗口里永远收不到 mouseLeave（CI 无窗口，只能钉源级）
  check('the window backend forwards SDL_WINDOWEVENT_LEAVE on the mouse channel',
    glue.includes('e.window.event == SDL_WINDOWEVENT_LEAVE') &&
    glue.includes('c->on_mouse(id, 0.0, 0.0, "mouseLeave");') &&
    glue.includes('c->dirty = 1;'));
  // web 那一半同样要有：阶段二百零七只修了 native，web 至今没有 mouseMove / mouseLeave
  // （「指针移出窗口必须 roll-out」同一缺陷只补了一边，本项目禁止这种单侧修复）。两边
  // 一起钉住，谁再只改一边就会红。
  check('the web backend registers mousemove/mouseleave on the canvas',
    webGlue.includes('emscripten_set_mousemove_callback("#canvas", nullptr, EM_FALSE, on_mouse_evt);') &&
    webGlue.includes('emscripten_set_mouseleave_callback("#canvas", nullptr, EM_FALSE, on_mouse_evt);'));
  check('the web backend forwards mousemove and mouseleave on the mouse channel',
    webGlue.includes('EMSCRIPTEN_EVENT_MOUSEMOVE') &&
    webGlue.includes('g_on_mouse(0, (double)e->targetX, (double)e->targetY, "mouseMove");') &&
    webGlue.includes('EMSCRIPTEN_EVENT_MOUSELEAVE') &&
    webGlue.includes('g_on_mouse(0, 0.0, 0.0, "mouseLeave");'));
  // 但「报上来的 LEAVE」不等于真的离开：窗口在静止指针下被抬起/激活时，Windows 会发
  // WM_MOUSELEAVE，SDL 随之报一个指针仍在窗内的 LEAVE（实测 temp/mouse2w GLUE-DBG：
  // 指针 1268,301 落在该窗 1108,181 304x201 客户区里）。没这个过滤，应用会收到假的
  // mouseLeave（adl 同一时序下没有），所以它必须按几何再判一次。
  check('a reported leave with the pointer still inside is filtered out',
    glue.includes('int still_inside = gx >= wx + 2 && gx <= wx + ww - 2 &&') &&
    glue.includes('gy >= wy + 2 && gy <= wy + wh - 2;') &&
    glue.includes('if (!still_inside) {'));

  // ④ 按键态仍是进程级 + 行为钉子在场（且反例在前）
  check('the button-down latch stays process-wide (one OS pointer)',
    emitSource.includes('static int ASC_mouse_down = 0;'));
  check('the behavior pin dispatches into the OTHER stage before this one',
    example.indexOf('b.dispatchMouse') > 0 &&
    example.indexOf('b.dispatchMouse') < example.indexOf('a.dispatchMouse(20, 20') &&
    example.includes("a pointer on another stage does not hover this stage's button") &&
    example.includes('btn.width, 40'));
  check('the behavior pin covers the leave roll-back and the retained coordinates',
    example.includes('a.dispatchMouse(20, 20, "mouseLeave");') &&
    example.includes('leaving the window rolls the button back to up') &&
    example.includes('...but mouseX/mouseY keep the last in-window position') &&
    example.includes('...and the stage gets the AIR-measured mouseLeave event') &&
    example.includes('a leave while the button is held is ignored (the press owns the pointer)'));

  if (ok > 0) console.log(`[perstage] ${ok} per-Stage pointer checks passed`);
  return bad;
}

// unit: window/SlotReuse — 后端的窗口槽位会被回收，两侧都必须「重新出生」（阶段二百零八）。
// 症状实测来自真应用（TalkMED Meeting）：开着 3 个副窗口时，非主窗的关闭按钮全部失灵，点主窗里的
// 设置也不开新窗 / 焦点跑到同传窗上。根因不在输入路由，而在**槽位复用**：`sk_alloc_slot()` 只发
// 「最低空闲槽位」，window_glue.cc 的 `sk_alloc_slot_ex` 会在发放前 memset 该槽位，而生成侧只有
// `ASC_win_claim_main`（槽 0）做了同样的事，`NativeWindow_ctor` 没有 —— 于是新窗口继承了上一个
// 窗口的 `closed = 1`，`ASC_win_poll` 第一行就 `return`（关闭请求永不落地）、`ASC_win_fire` 丢掉
// CLOSING/ACTIVATE、openedWindows/activeWindow 也跳过它；同时死窗口对象的 `_win` 仍指着这个槽位，
// 对它 `activate()` 等于把**别的**窗口抬起来（「点设置焦点跑到同传窗」就是这个）。
// 行为钉子：examples/native-window.as 的 phase5/phase6（带窗口后端手动跑；A/B 实测 26 全过 vs
// 去掉这两处后 4 条红）。CI 无窗口后端，所以这里钉源级结构。
function checkWindowSlotReuse(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [slotreuse] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [slotreuse] ${label}`); }
  };

  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const glue = readFileSync(join(root, 'vendor', 'window_glue.cc'), 'utf8');
  const example = readFileSync(join(root, 'examples', 'native-window.as'), 'utf8');

  const ctor = emitSource.slice(emitSource.indexOf("this.line('void NativeWindow_ctor(NativeWindow* o, NativeWindowInitOptions* options) {'"));
  const ctorHead = ctor.slice(0, ctor.indexOf("this.line('w->window = (void*)o;'"));
  const onClose = emitSource.slice(
    emitSource.indexOf("this.line('static void ASC_window_on_close(int id) {'"),
    emitSource.indexOf("this.line('static NativeWindow* as_win_wrapper(int id) {'"));

  // ① 发放槽位的两侧都清零：后端一侧（本来就对）+ 生成侧（本轮补上）
  check('the backend zeroes a slot before handing it out',
    glue.includes('memset(&g_wins[i], 0, sizeof(g_wins[i]));') &&
    glue.includes('if (!g_wins[i].used) {'));
  check('the main-window slot is zeroed before it is seeded',
    emitSource.includes("this.line('  memset(&ASC_wins[0], 0, sizeof(ASCWin));')"));
  check('a NativeWindow resets its (possibly recycled) slot before installing itself',
    ctorHead.includes("this.line('memset(w, 0, sizeof(*w));')"));
  // “先清后装”：写在 w->window/w->title/stage 之前，否则清掉了刚装上的东西
  check('...and the reset happens BEFORE any field of the new window is written',
    ctor.indexOf("this.line('memset(w, 0, sizeof(*w));')") < ctor.indexOf("this.line('w->window = (void*)o;')") &&
    ctor.indexOf("this.line('memset(w, 0, sizeof(*w));')") < ctor.indexOf("this.line('w->stage = (Stage*)Stage_new();')") &&
    ctor.indexOf("this.line('memset(w, 0, sizeof(*w));')") < ctor.indexOf("this.line('w->is_gpu = gpu;')"));

  // ② 死窗口对象脱钩：CLOSE 派发之后、槽位清空之前
  check('a destroyed window detaches its object from the slot',
    onClose.includes("this.line('if (w->window != NULL) ((NativeWindow*)w->window)->_win = -1;')"));
  check('...after Event.CLOSE was dispatched (listeners still see their stage)',
    onClose.indexOf("EventDispatcher_dispatchEvent(w->window, Event_new((char*)\"close\"")
    < onClose.indexOf("'if (w->window != NULL) ((NativeWindow*)w->window)->_win = -1;'"));
  check('...and before the slot itself is cleared',
    onClose.indexOf("'if (w->window != NULL) ((NativeWindow*)w->window)->_win = -1;'")
    < onClose.indexOf("this.line('w->stage = NULL;')"));
  // 槽位释放后 id 会被再发出去，所以每个访问器都必须走 _win，而 _win = -1 必须是安全的：
  // ASC_w 对越界 id 回 NULL，所有访问器也就蓝成了空操作（AIR：已关闭窗口的调用无效果）。
  check('every NativeWindow accessor resolves the slot through _win',
    (emitSource.match(/NativeWindow\*\)_this\)->_win/g) ?? []).length >= 40 &&
    emitSource.includes("this.line('o->_win = -1;')"));
  check('ASC_w answers NULL for out-of-range ids (so _win = -1 is a no-op everywhere)',
    emitSource.includes("this.line('static ASCWin* ASC_w(int id) { return (id >= 0 && id < ASC_MAX_WINDOWS) ? &ASC_wins[id] : NULL; }')"));

  // ③ 行为钉子必须在场（带窗口后端手动跑；见文件头）
  check('the behavior pin creates a window in a just-freed slot and checks its state',
    example.includes('a window created in a recycled slot starts out open') &&
    example.includes('...and is listed in openedWindows') &&
    example.includes('the closed window does not alias the new occupant') &&
    example.includes('a second recycled window is open again'));

  if (ok > 0) console.log(`[slotreuse] ${ok} window slot-reuse checks passed`);
  return bad;
}

// unit: display/ParentAccessor — DisplayObject.parent 必须是 DisplayObjectContainer
// 访问器（阶段二百九十四）。现场：talkmed-meeting 设置窗三个 i 图标的 tooltip 只闪不显，
// 因为 MyTip.onMouseMove 的 `this.parent.mouseX` 读的是 EventDispatcher 的父指针**字段**
// （静态类型 Object）→ 动态查表 → null → NaN → 提示框被摆到 (NaN,NaN)（visible=true、
// 画不出、点不到）。本组钉三件最容易再丢的事：
//   ① parent 在 DisplayObject 的**访问器**表里，返回类型是容器；
//   ② C 体返回显示树父指针（只读，没有 setter）；
//   ③ 生成的 C 里 `parent.mouseX` 是静态访问器链，不是 as_dyn_get。
function checkParentAccessor(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [parent] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [parent] ${label}`); }
  };
  const symbolsSource = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');

  // ① 访问器登记（不是字段：字段那条路会把表达式定型成 Object）
  check('DisplayObject registers parent as a DisplayObjectContainer getter',
    /\['parent', dog\(\{ kind: 'object', className: 'DisplayObjectContainer' \}\)\]/.test(symbolsSource));
  check('parent has no setter (AIR: read-only)',
    !/\['parent', dos\(/.test(symbolsSource));

  // ② C 体：返回显示树父指针
  check('the getter body returns the display parent pointer',
    emitSource.includes("this.line('DisplayObjectContainer* DisplayObject_get_parent(void* _this) { return (DisplayObjectContainer*)(((DisplayObject*)_this)->parent); }');"));

  // ③ 生成 C：parent.mouseX 是静态访问器链
  const gen = generateC(parse('import flash.display.Sprite;\nvar p:Sprite = new Sprite();\nvar q:Sprite = new Sprite();\np.addChild(q);\nvar a:Number = q.parent.x;\nvar b:Number = q.parent.mouseX;\n')).c;
  check('the vtable carries a get_parent slot',
    gen.includes('DisplayObjectContainer* (*get_parent)(void* _this);'));
  check('parent.mouseX reads through the accessor chain',
    gen.includes('->vtable->get_parent(') && gen.includes('->vtable->get_mouseX('));
  check('parent.mouseX is NOT a dynamic property lookup',
    !/as_dyn_get\([^;]*"mouseX"/.test(gen));
  check('the reflection table exposes the accessor with its container type',
    gen.includes('{ "parent", DisplayObject_get_parent__dyn, 0, "flash.display::DisplayObjectContainer" }'));

  if (ok > 0) console.log(`[parent] ${ok} DisplayObject.parent checks passed`);
  return bad;
}

// ---- DisplayObject.mask: the stencil (阶段三百一十八) ----
//
// AIR uses the mask object as a BINARY STENCIL, and every detail of that showed up
// in the adl measurements (temp/mask/MaskProbe*.as): the mask's alpha and its
// `visible` flag are ignored, its ink comes from its own graphics AND its children
// (holes kept), the stencil sits in the mask's own ancestor chain rather than the
// masked object's local pixels, and the mask itself is never painted, never counted
// as a primitive and never picked. The PIXELS are pinned by examples/display-mask.as
// (a real Skia build); what a source-level test can pin is the SHAPE of the emitted
// code, which is where a silent regression would hide.
function checkDisplayObjectMask(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [mask] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [mask] ${label}`); }
  };

  const c = generateC(parse('import flash.display.Sprite;\nimport flash.display.Shape;\n' +
    'var p:Sprite = new Sprite();\nvar box:Sprite = new Sprite();\nvar m:Shape = new Shape();\n' +
    'p.addChild(box);\np.addChild(m);\nbox.mask = m;\n')).c;

  // The backing field that says "I am somebody's mask" lives on DisplayObject ...
  check('DisplayObject carries the _mask_user flag', /bool _mask_user;/.test(c));
  // ... and the accessor pair maintains it (mask=null must put the mask back on
  // screen as an ordinary child -- measured, MaskProbe case C).
  check('set_mask clears the flag on the old mask and sets it on the new one',
    c.includes('if (o->_mask_ref != NULL) o->_mask_ref->_mask_user = false;') &&
    c.includes('{ gc_write_barrier((void*)value); value->_mask_user = true; }'));
  check('set_mask no longer reports the property as unimplemented',
    !c.includes('as_shell_unsupported("DisplayObject.mask (this renderer does not apply masks)")'));
  check('get_mask still round-trips by identity', c.includes('return o->_mask_ref;'));

  // The paint path: a clip in the object's PARENT space, issued after the save and
  // BEFORE the object's own translate (a mask is a sibling and must not travel).
  // 阶段四百二十七（D1）：矢量 clipPath 路径移入「像素遮罩门控」的 else 分支——content 设
  // cacheAsBitmap 且遮罩是 Bitmap/TextField 时走像素 alpha 合成，其余仍走 clipPath。
  check('as_render_object clips to the mask stencil',
    c.includes('void* mp = as_mask_path(o, o->_mask_ref);') &&
    c.includes('if (mp != NULL) { as_skia_canvas_clip_path(canvas, mp, 1); as_skia_path_delete(mp); }') &&
    c.includes('if (o->_cache_flag && as_mask_has_pixels(o->_mask_ref)) {'));
  const renderBody = c.slice(c.indexOf('static void as_render_object(void* canvas, DisplayObject* o) {'));
  const iSave = renderBody.indexOf('as_skia_canvas_save(canvas);');
  const iMask = renderBody.indexOf('void* mp = as_mask_path(o, o->_mask_ref);');
  const iXlate = renderBody.indexOf('as_skia_canvas_translate(canvas, o->x, o->y);');
  check('the mask clip lands between the save and the object transform',
    iSave >= 0 && iMask > iSave && iXlate > iMask);

  // The stencil itself: own graphics + descendants (a union that keeps holes), and
  // the mask's own ancestor chain composed against this object's parent chain.
  // 阶段三百一十九: only groups that PAINT contribute. A group with no fill and a
  // zero-width stroke still carries the same outline, and two coincident contours
  // cancel each other inside the stencil (measured on skin.swc's morph mask #70).
  check('the stencil collects the mask draws and its legacy path',
    c.includes('if (dr->fill == NULL && (dr->stroke == NULL || dr->stroke_width <= 0.0)) continue;') &&
    c.includes('as_skia_path_add_transformed(p, dr->path, a, b, c, d, tx, ty);') &&
    c.includes('if (g->fill != NULL || (g->stroke != NULL && g->strokeWidth > 0.0)) as_skia_path_add_transformed(p, g->path, a, b, c, d, tx, ty);'));
  check('the stencil recurses into the mask children (union, holes preserved)',
    c.includes('as_mask_ink(ch, p, na, nb, nc, nd, ntx, nty);'));
  const inkBody = c.slice(c.indexOf('static void as_mask_ink(DisplayObject* o, void* p'), c.indexOf('static void* as_mask_path(DisplayObject* o, DisplayObject* m) {'));
  check('the stencil ignores the mask visible flag (measured: an invisible mask still clips)',
    inkBody.length > 0 && !inkBody.includes('->visible'));
  check('the stencil is built in the parent space from the mask own chain',
    c.includes('if (o->parent != NULL) as_to_stage_matrix((DisplayObject*)o->parent, &pa, &pb, &pc, &pd, &ptx, &pty);\n  double ia, ib, ic, id, itx, ity;\n  if (!as_mat_invert(pa, pb, pc, pd, ptx, pty, &ia, &ib, &ic, &id, &itx, &ity)) return NULL;'));
  check('a Bitmap/TextField mask falls back to its box and says so once',
    c.includes('as_shell_unsupported("a Bitmap/TextField used as a mask (stencilled by its box, not its pixels)");'));

  // Hit testing consults the same stencil, on both flavours (the box test behind
  // hitTestPoint(x, y, false) and the region test behind shapeFlag=true and the
  // mouse pick).
  check('both hit-test flavours consult the mask gate',
    c.includes('static bool as_obj_hit_local(DisplayObject* o, double lx, double ly) {\n  if (!as_mask_gate(o, lx, ly)) return false;') &&
    c.includes('static bool as_obj_region_hit_local(DisplayObject* o, double lx, double ly, int pick) {\n  if (!as_mask_gate(o, lx, ly)) return false;'));
  check('the gate maps local -> parent -> stage -> mask',
    c.includes('double gx = pa * px + pc * py + ptx, gy = pb * px + pd * py + pty;') &&
    c.includes('bool hit = as_obj_region_hit_local(m, mx, my, 0);'));
  check('the gate is cycle safe (as_mask_busy)',
    c.includes('static int as_mask_busy = 0;') && c.includes('if (as_mask_busy) return true;'));

  // A mask object is not a painter, not a draw-count primitive and not a hit target.
  check('a mask object is skipped by the paint path',
    c.includes('if (o->_mask_object || o->_mask_user) return;'));
  check('a mask object is skipped by the draw counter (alpha folding)',
    c.includes('if (o == NULL || o->_mask_object || o->_mask_user || !o->visible) return 0;'));
  check('a mask object is not a hit target',
    c.includes('if (o->_mask_object || o->_mask_user) return NULL;'));

  if (ok > 0) console.log(`[mask] ${ok} DisplayObject.mask checks passed`);
  return bad;
}

registerGroup('unit: display/HitShape', checkHitShape);registerGroup('unit: display/DisplayObjectMask', checkDisplayObjectMask);registerGroup('unit: display/ParentAccessor', checkParentAccessor);
registerGroup('unit: swc/TextChildOrigin', checkSwcTextChildOrigin);
registerGroup('unit: display/McButtonState', checkMcButtonState);
registerGroup('unit: display/PerStagePointer', checkPerStagePointer);
registerGroup('unit: window/SlotReuse', checkWindowSlotReuse);
registerGroup('unit: display/DisplayGeometry', checkDisplayGeometry);
registerGroup('unit: display/TransformMatrix', checkTransformMatrix);
registerGroup('unit: display/Scale9Grid', checkScale9Grid);
registerGroup('unit: display/LineMetrics', checkLineMetrics);
registerGroup('unit: display/TextLightNominal', checkTextLightNominal);
// ---- TextFormat.underline / htmlText <u> actually paints (阶段三百四十二 · G28) ----
//
// AIR paints ONE device-pixel row per (visual line, underlined range) at
// floor(2 + ascent + descent/2), spanning the range's ADVANCE on each line, in the
// run's own colour, and the row is NOT a layout input (textWidth / textHeight /
// getLineMetrics are bit-identical with and without it). All of that was measured
// on adl 51.4.1 over 22 face/size pairs plus htmlText / mixed / leading / wrap cases
// (temp/g28/, air-out-1.txt + g28e/f/g/h-out.txt). Before this stage the flag was
// parsed into the run table and then thrown away with `(void)underline`.
function checkUnderline(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [underline] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [underline] ${label}`); }
  };

  const glue = readGlue();
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const emitted = [...emitSource.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');
  const gen = generateC(parse('import flash.text.TextField;\nvar tf:TextField = new TextField();\n'
    + 'tf.text = "ab";\ntrace(tf.textWidth);\n')).c;

  // ---- the flag has to REACH both run builders -------------------------
  check('the per-run builder copies TextFormat.underline onto the run',
    emitted.includes('runs[i].underline = as_v_bool_val(rf->underline) ? 1 : 0;'));
  check('the default style carries it too (that is what fills run gaps)',
    emitted.includes('dr.bold = bold; dr.italic = italic; dr.color = color; dr.leading = leading; dr.letterSpacing = letterSpacing; dr.underline = as_v_bool_val(fmt->underline) ? 1 : 0;'));
  check('sk_text_run declares the field in the C struct',
    gen.includes('typedef struct { unsigned start; unsigned end; const char* family; double size; int bold; int italic; unsigned color; double leading; double letterSpacing; int underline; } sk_text_run;'));
  // The C and C++ sides of the bridge are two copies of one struct; a field added to
  // only one of them silently reads garbage. Compare the field NAME sequences.
  const rtStruct = (runtime.match(/typedef struct \{ unsigned start;[\s\S]*?\} sk_text_run;/) || [''])[0];
  const ccStruct = (glue.match(/struct sk_text_run \{[\s\S]*?\n\};/) || [''])[0];
  const fieldsOf = (src: string, dropComments: boolean): string[] => {
    const body = src.slice(src.indexOf('{') + 1, src.lastIndexOf('}'));
    const stripped = dropComments ? body.replace(/\/\/[^\n]*/g, '') : body;
    return stripped.split(';').map((f) => f.trim()).filter((f) => f.length > 0)
      .map((f) => f.replace(/^[a-zA-Z_]+/, '').trim());
  };
  const rtFields = fieldsOf(rtStruct, false);
  const ccFields = fieldsOf(ccStruct, true);
  check('runtime.ts and the glue declare sk_text_run with the same fields, in the same order',
    rtFields.length === 10 && rtFields.join(',') === ccFields.join(','));
  // G32: letterSpacing crosses the same C/C++ seam in the slot right before underline,
  // so adding it to one side only would silently read the wrong double.
  check('...and letterSpacing sits between leading and underline on both sides',
    rtFields[8] === 'letterSpacing' && ccFields[8] === 'letterSpacing' && rtFields[7] === 'leading');

  // ---- G32: letterSpacing must reach the shaper, not just the TextFormat ----
  check('TextFormat.letterSpacing is read into a local, stored on the run and on the default run',
    emitted.includes('double letterSpacing = as_v_num_val(fmt->letterSpacing);') &&
    emitted.includes('runs[i].letterSpacing = as_v_num_val(rf->letterSpacing);') &&
    emitted.includes('dr.letterSpacing = letterSpacing;'));
  // An edit that only changes the tracking must rebuild the paragraph, or the old
  // layout is reused and the new spacing never shows up.
  check('letterSpacing is part of the paragraph cache key',
    emitted.includes('tf->_para_ls == letterSpacing &&') &&
    emitted.includes('tf->_para_ls = letterSpacing;') &&
    gen.includes('double _para_ls;'));
  // AIR and SkParagraph both express it in pixels (Run::addSpacesEvenly adds the
  // raw value to every cluster), so the seam must not divide by the font size.
  check('both paragraph builders forward the px value unconverted',
    glue.includes('ts.setLetterSpacing((SkScalar)r.letterSpacing)') &&
    glue.includes('ts.setLetterSpacing((SkScalar)letterSpacing)') &&
    glue.includes('double letterSpacing,') &&
    glue.includes('color, leading, letterSpacing, double width') === false);
  check('...and underline is one of them on both sides',
    rtFields[9] === 'underline' && ccFields[9] === 'underline');

  // ---- the seam exists in every build shape ----------------------------
  // Three definitions (Skia linked / text engine absent / pure C) plus the extern.
  check('the paint seam is declared and stubbed for every build shape',
    (runtime.match(/static inline void as_skia_textlayout_paint_underline\(/g) || []).length === 3
    && runtime.includes('extern void sk_textlayout_paint_underline(void* para, void* canvas, double ox, const double* rowY, int lineCount, const int* u16, const unsigned* colors, int rangeCount);'));

  // ---- the row geometry is AIR's, not the font's -----------------------
  check('the row is floored from the line box: floor(oy + lineTop + ascent + descent/2)',
    emitted.includes('rowy[i] = floor(oy + (tops[i] - t0) + a + d * 0.5);'));
  check('...with line offsets taken RELATIVE to the first line (Skia sits half a leading high)',
    emitted.includes('if (tops[0] != 0.0) t0 = tops[0];'));
  check('the row uses the same line format getLineMetrics reports (tallest run on the line)',
    emitted.includes('TextFormat* lf = as_tf_line_fmt(tf, starts, n, i);'));
  check('the glue draws exactly one pixel tall, in the run colour, over the range advance',
    glue.includes('void sk_textlayout_paint_underline(void* para, void* canvas, double ox,') &&
    glue.includes('getRectsForRange((unsigned)s, (unsigned)e, RectHeightStyle::kMax,') &&
    glue.includes('RectWidthStyle::kTight') &&
    glue.includes('1.0f),') &&
    glue.includes('paint.setColor(0xFF000000u | (colors[r] & 0x00FFFFFFu));'));

  // ---- which characters are underlined ---------------------------------
  check('an explicit underline=false on a run beats an underlined base format',
    emitted.includes('if (rf != NULL && rf->underline.tag != 0) return as_v_bool_val(rf->underline) ? 1 : 0;'));
  check('runs and the gaps between them are resolved in text order, gaps taking the base format',
    emitted.includes('if (b > prev && baseUl) { ulr[uln * 2] = as_tf_utf16_index(tf, prev); ulr[uln * 2 + 1] = as_tf_utf16_index(tf, b); ulc[uln] = baseCol; uln++; }')
    && emitted.includes('if (prev < len && baseUl && uln < AS_TF_MAX_UL) { ulr[uln * 2] = as_tf_utf16_index(tf, prev); ulr[uln * 2 + 1] = as_tf_utf16_index(tf, len); ulc[uln] = baseCol; uln++; }'));
  check('the byte-offset ranges are converted to Skia UTF-16 code units',
    emitted.includes('static int as_tf_utf16_index(TextField* tf, int byteIndex) {')
    && emitted.includes('ulr[uln * 2] = as_tf_utf16_index(tf, b); ulr[uln * 2 + 1] = as_tf_utf16_index(tf, e);'));

  // ---- htmlText --------------------------------------------------------
  check('htmlText <u> reaches the run instead of being dropped on the floor',
    !emitted.includes('(void)underline;')
    && emitted.includes('TextFormat* f = as_tf_fmt_make(face, size, color, bold, italic, underline ? 1 : 0, lead);'));
  // adl: with defaultTextFormat.bold/italic/underline = true, htmlText "ab" reads back
  // as <B>ab</B> / <I>ab</I> / <U>ab</U> (temp/g28/Main6.as) -- un-tagged text inherits
  // ALL of the default format's emphasis flags, like it inherits font/size/color.
  check('un-tagged htmlText text inherits the default format\'s bold/italic/underline',
    emitted.includes('bool bold = (as_tf_base_fmt(tf) != NULL && as_v_bool_val(as_tf_base_fmt(tf)->bold));')
    && emitted.includes('bool italic = (as_tf_base_fmt(tf) != NULL && as_v_bool_val(as_tf_base_fmt(tf)->italic));')
    && emitted.includes('bool underline = (as_tf_base_fmt(tf) != NULL && as_v_bool_val(as_tf_base_fmt(tf)->underline));'));

  // ---- where it is painted ---------------------------------------------
  // After the glyphs (a descender crosses over the row, not under it) and before the
  // selection re-colour, which must be able to blacken it like any other glyph pixel.
  const paintBody = gen.slice(gen.indexOf('as_skia_textlayout_paint(para, canvas, 2.0 + alignDx - scrollX, 2.0 - scrollY);'));
  const iPaint = paintBody.indexOf('as_skia_textlayout_paint(para, canvas,');
  const iUnder = paintBody.indexOf('as_tf_paint_underline(tf, canvas, 2.0 + alignDx - scrollX, 2.0 - scrollY);');
  const iSel = paintBody.indexOf('as_skia_paint_black()');
  check('the row is painted after the glyphs and before the selection overlay',
    iPaint >= 0 && iUnder > iPaint && iSel > iUnder);
  check('an untouched field pays nothing: the pass returns before any line walk',
    emitted.includes("int any = baseUl;")
    && emitted.includes('if (!any) return;'));

  if (ok > 0) console.log(`[underline] ${ok} underline checks passed`);
  return bad;
}
registerGroup('unit: display/Underline', checkUnderline);

registerGroup('unit: display/AutoSizeMetrics', checkAutoSizeMetrics);
registerGroup('unit: display/TfScaleMetrics', checkTfScaleMetrics);
// ---- htmlText 的块级行高、规则 leading 与 getLineText（阶段三百三十六）----------
// 三项都在阶段一百四十八登记为未修，本轮按 adl 51.4.1 双端实测落地（temp/htmlprobe）：
//   * 规则 `leading:6px` 折进 run 自己的 TextFormat（行盒 18 = 9+3+6，而不是 12）；
//   * 尾部空行不计入 textHeight（`"ab\\n"` 是 numLines 2 / textHeight 12）；
//   * getLineText(index) 存在，越界抛 RangeError #2006，行尾不带宽字符。
function checkHtmlTextMetrics(): string[] {
  let ok = 0;
  const bad: string[] = [];
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [htmlmeta] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [htmlmeta] ${label}`); }
  };

  const glue = readGlue();
  const symbols = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const emitSource = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const emitted = [...emitSource.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');

  check('getLineText is declared as String getLineText(lineIndex:int)',
    symbols.includes("['getLineText', txm({ kind: 'string' }, [{ name: 'lineIndex', type: 'int', defaultValue: null, isRest: false }])]"));
  check('getLineText throws #2006 for an index outside [0, numLines)',
    emitted.includes('char* TextField_getLineText(void* _this, int lineIndex) {')
    && emitted.includes('if (lineIndex < 0 || lineIndex >= n) { as_throw(RangeError_new((char*)"Error #2006: The supplied index is out of bounds.", 2006)); return NULL; }'));
  check('...and returns the line WITHOUT its break byte',
    emitted.includes('int le = as_tf_line_end(t, starts, n, lineIndex, len);')
    && emitted.includes('return as_str_substring_b(t, ls, le);'));

  // 阶段四百三十八: lives in as_tf_metrics_refresh now (`ln` is the table's count).
  check('textHeight drops trailing EMPTY lines (their boxes are not charged)',
    emitted.includes('int k = ln;')
    && emitted.includes('while (k > 1 && as_tf_line_end(et, starts, ln, k - 1, elen) <= starts[k - 1]) k--;')
    && emitted.includes('double h = (k < ln) ? tops[k] : as_skia_textlayout_height(para);'));
  check('the pure-C textHeight applies the same rule and drops ONE trailing leading',
    emitted.includes('int lk = ln;')
    && emitted.includes('double lh = (double)lk * (size * 1.2 + lead) - ((lk > 1) ? lead : 0.0);'));

  check('the html run carries its own leading',
    emitted.includes('static void as_tf_html_emit_run(TextField* tf, int begin, int end, char* face, double size, unsigned color, bool bold, bool italic, bool underline, double lead) {')
    && emitted.includes('TextFormat* f = as_tf_fmt_make(face, size, color, bold, italic, underline ? 1 : 0, lead);'));
  check('the style stack saves and restores it',
    emitted.includes('double st_lead[AS_TF_STACK];')
    && emitted.includes('st_lead[depth] = lead;')
    && emitted.includes('face = st_face[depth]; size = st_size[depth]; color = st_color[depth]; lead = st_lead[depth];'));
  check('a stylesheet rule folds `leading` (and `line-height`) in',
    emitted.includes('v = as_ss_str(rule, "leading"); if (v == NULL) v = as_ss_str(rule, "line-height"); if (v != NULL) { double d = as_css_num(v); if (d >= 0.0) lead = ((as_tf_base_fmt(tf) != NULL) ? as_v_num_val(as_tf_base_fmt(tf)->leading) : 0.0) + d; }'));
  check('an empty line box is asked for with idx -1 (the default format box)',
    glue.includes('if (idx == -1) {')
    && glue.includes('if (para == NULL || idx < -1) return 0;'));

  if (ok > 0) console.log(`[htmlmeta] ${ok} htmlText metric checks passed`);
  return bad;
}
registerGroup('unit: display/HtmlTextMetrics', checkHtmlTextMetrics);

registerGroup('unit: display/ListEvents', checkListEvents);
