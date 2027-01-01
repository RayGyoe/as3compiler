// Unit checks: Stage3D texture upload semantics (mip levels, dispose safety,
// cube faces). Moved/added alongside the other unit groups; each group returns
// the list of failed labels and is registered as one node:test case, so it can be
// re-run alone with:
//   node --test --test-name-pattern='stage3d/' test/unit/*.ts
//
// Why this group exists at all: every one of these rules was found by driving a
// real GPU app (Basic_SkyBox) and none of them can be asserted by an examples/
// entry. The example suite runs manifest-free in pure-C mode (no Metal, no Skia),
// so `uploadFromBitmapData` only touches the CPU state machine there — a wrong
// upload cannot make any example fail. The failure mode is a *silent* empty
// texture: the 3D pass draws with no sampler bound and the window shows the bare
// stage background (Basic_SkyBox rendered pure white for exactly this reason).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerGroup, root, readNorm, stripComments } from '../harness.ts';

// The emitter builds the generated C from `this.line('...')` string literals.
// Assert on the emitted statements, not on the raw source: comments in emit.ts
// quote both the broken and the fixed forms (the same trap render.ts documents).
// E6 (阶段三百五十三): `--features native-shader` is a NATIVE-ONLY channel, and the
// runtime declares its `s3d_native_*` seam inside `#if ASC_HAS_NATIVE_SHADER`. Those
// five symbols are therefore not part of the shared s3d_* ABI that every glue must
// define -- asking the WebGL/D3D glues for them would demand dead stubs for a backend
// they never serve. Dropping the gated region is the honest reading of the seam rule.
//
// Nesting-aware on purpose: those blocks contain ordinary `#ifdef ASC_RENDER_STAGE3D`
// bodies, so a non-greedy first-`#endif` regex stops at an inner branch and leaks the
// remainder back into the ABI set.
function stripNativeGate(s: string): string {
  const out: string[] = [];
  let depth = 0;
  for (const line of s.split('\n')) {
    if (depth === 0) {
      if (/^#if\s+ASC_HAS_NATIVE_SHADER\b/.test(line)) { depth = 1; continue; }
      out.push(line);
      continue;
    }
    if (/^#\s*if/.test(line)) depth++;
    else if (/^#\s*endif/.test(line)) depth--;
  }
  return out.join('\n');
}

// src/runtime.ts is TypeScript, not C++, so the harness' C scanner cannot be used on it:
// a regex literal may contain a quote, which derails that scanner's quote tracking
// (measured: ~185 KB of comments survive it). What matters here is the ORDER -- line
// comments first, then block comments -- because the hazard is a `/*` inside a `//`
// comment, and this file has two live openers (:12214 `*outx/*outy`, :14676
// `"accept: text/*"`). The old block-first order was silently dropping :12214..:17894
// from the `referenced` set below, so a new s3d_* call landing in that span would never
// have been checked against the glue.
function stripTsComments(s: string): string {
  return s.replace(/^[ \t]*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function emittedLines(): string {
  const src = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  return [...src.matchAll(/this\.line\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]).join('\n');
}

function checkStage3dTextureUpload(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const emitted = emittedLines();

  // 1. Both texture kinds must upload at uploadFromBitmapData time, i.e. while
  //    the source pixels are still alive. AIR's contract is synchronous; away3d's
  //    MipmapGenerator disposes the scratch BitmapData one line after uploading
  //    it, so a deferred (submit-time) upload reads `pixels == NULL` and the
  //    sampler is never bound. `BitmapData_dispose` NULLs the buffer (pin 2), and
  //    the sample app then renders its whole 3D pass invisible.
  check('BitmapData_dispose drops the pixel buffer (the reason eager/snapshot is mandatory)',
    /bd->pixels = NULL;/.test(emitted));
  check('Texture_uploadFromBitmapData uploads eagerly via as_s3d_texture_from_pixels',
    /o->gpu = as_s3d_texture_from_pixels\(o->ctx, o->width, o->height, \(const uint32_t\*\)bitmapData->pixels\);/.test(emitted));
  // A cube cannot be uploaded one face at a time into a single MTLTexture at
  // submit time, so its faces keep a PRIVATE copy of level 0's pixels instead.
  check('CubeTexture_uploadFromBitmapData snapshots the source pixels',
    /memcpy\(px, bitmapData->pixels, nb\);/.test(emitted));
  check('the cube face snapshot publishes the GC write barrier',
    /snap->pixels = \(void\*\)px; gc_write_barrier\(snap->pixels\);/.test(emitted));

  // 2. Mip levels above 0. The CUBE still ignores them (its chain is built on the
  //    GPU -- pins below); the 2D path now HONOURS them with AIR's measured
  //    region rule, see checkStage3dMipSemantics / stage3d/mip-drop.
  check('CubeTexture_uploadFromBitmapData keeps only mip level 0 (GPU builds the chain)',
    /if \(miplevel != 0\) return;/.test(emitted) && (emitted.match(/if \(miplevel != 0\) return;/g) ?? []).length === 1);

  // 3. The Metal cube face write. A cube face IS a texture slice, so the upload
  //    must go through the selector that takes bytesPerImage; sending the 2D
  //    `...mipmapLevel:withBytes:bytesPerRow:` form is an unrecognized selector
  //    (a hard NSInvalidArgumentException crash) rather than a no-op.
  const glue = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  const cubeFn = glue.slice(glue.indexOf('void* s3d_upload_cube_texture'));
  const cubeBody = cubeFn.slice(0, cubeFn.indexOf('\n}\n'));
  check('s3d_upload_cube_texture writes faces with bytesPerImage (slice variant)',
    /slice:\(NSUInteger\)face\s*\n\s*withBytes:argb\[face\] bytesPerRow:\(NSUInteger\)size \* 4 bytesPerImage:/.test(cubeBody));
  check('s3d_upload_cube_texture allocates a cube-typed MTLTexture',
    /textureCubeDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm/.test(cubeBody));
  // AGAL/Stage3D face order is +X,-X,+Y,-Y,+Z,-Z; the loop writes slice == the
  // incoming face index, so the buffer order the caller builds is the contract
  // (pinned here because a reorder would silently mirror the environment map).
  check('cube faces are written in incoming (AGAL) order',
    /for \(int face = 0; face < 6; face\+\+\)/.test(cubeBody));

  // 4. The cube must carry a FULL mip chain. AIR's BitmapCubeTexture uploads
  //    every level via MipmapGenerator.generateMipMaps, and away3d's AGAL asks
  //    for `<cube,linear,miplinear>`, so AIR's minified environment reflection is
  //    mip-filtered. A level-0-only cube made the torus's reflection alias into
  //    per-pixel hatching while the magnified skybox still looked fine -- exactly
  //    the symptom this pin exists to prevent coming back.
  check('cube texture is created mipmapped (full chain)',
    /size:\(NSUInteger\)size mipmapped:YES\]/.test(cubeBody));
  // The chain itself is built in s3d_generate_cube_mips (declared just above the
  // upload function), so assert the call site here and the blit in the file.
  check('the cube mip chain is generated with a blit',
    /s3d_generate_cube_mips\(c, tex\);/.test(cubeBody)
    && /\[blit generateMipmapsForTexture:tex\]/.test(glue));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

// AGAL sampler state: away3d and Starling NEVER call setSamplerStateAt (0 hits in
// either tree) -- they declare filter/wrap/mip in the AGAL `tex` flags and rely on
// the runtime honouring them. Measured on AIR 51.4.1 (temp/sampprobe):
// `<2d,linear,nomip>` vs `<2d,nearest,nomip>` render bilinear-grey vs pure texel
// colours, `miplinear` with tiled uv lands on the expected mip level
// (lod = log2(texels per pixel)), and setSamplerStateAt / setProgram are
// "last writer wins" in call order. Dropping the flags silently downgraded every
// program to the runtime's own default sampler, which only LOOKED right while
// that default happened to agree with away3d.
function checkStage3dAgalSamplerFlags(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  // The runtime preamble is the C text that every generated program embeds, so
  // the decoder is asserted on its definition signature (comments in runtime.ts
  // quote the same names, so a bare name match would pass from a comment).
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  check('as_agal_sampler_flags decodes used-mask + packed flags per sampler register',
    /static void as_agal_sampler_flags\(const unsigned char\* bytes, int len, unsigned int\* usedOut, unsigned int\* flagsOut\)/.test(runtime));
  // AGALMiniAssembler's SAMPLER_*_SHIFT bit fields. These four shifts are the
  // whole contract: filter 28, mipmap 24, repeat 20, dim 12.
  check('AGAL sampler token bit fields match AGALMiniAssembler (filter 28 / mip 24 / wrap 20)',
    /\(s2hi >> 28\) & 0x3u/.test(runtime) && /\(s2hi >> 24\) & 0x3u/.test(runtime) && /\(s2hi >> 20\) & 0x3u/.test(runtime));
  // AGAL says filter 1 = LINEAR; the Metal glue says filter 1 = NEAREST. Getting
  // this inversion wrong flips every texture between smooth and blocky.
  check('the AGAL linear bit is inverted into the backend encoding',
    /filter == 1 \? 0 : 1/.test(runtime));
  check('as_s3d_apply_agal_sampler_state writes the per-unit state via s3d_set_sampler_state_i',
    /static inline void as_s3d_apply_agal_sampler_state\(void\* ctx, unsigned int used, unsigned int flags\)/.test(runtime)
    && /s3d_set_sampler_state_i\(ctx, u,/.test(runtime));
  check('s3d_set_sampler_state_i is declared as extern in the runtime preamble',
    /extern void s3d_set_sampler_state_i\(void\* ctx, int unit, int filter, int wrap, int mip\);/.test(runtime));

  const emitted = emittedLines();
  check('Program3D_upload decodes the fragment program sampler flags',
    /as_agal_sampler_flags\(\(const unsigned char\*\)o->fragmentProgram->data, o->fragmentProgram->length, \(unsigned int\*\)&o->samplerUsed, \(unsigned int\*\)&o->samplerFlags\);/.test(emitted));
  // Applying the state at setProgram (not lazily at draw time) is what makes the
  // ordering against setSamplerStateAt come out as AIR's "last writer wins".
  check('Context3D_setProgram applies the program sampler state',
    /void Context3D_setProgram\(void\* _this, Program3D\* program\) \{ Context3D\* o = \(Context3D\*\)_this; o->program = program; gc_write_barrier\(\(void\*\)program\); if \(program != NULL\) as_s3d_apply_agal_sampler_state\(o->gpu, \(unsigned int\)program->samplerUsed, \(unsigned int\)program->samplerFlags\); \}/.test(emitted));

  // The glue side: ONE storage for the per-unit state, shared by the AGAL path
  // and setSamplerStateAt (they write the same Stage3D unit state, so the string
  // entry point must delegate rather than keep its own copy).
  const glue = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  const ifn = glue.slice(glue.indexOf('void s3d_set_sampler_state_i('));
  // Per STAGE rows: Stage3D has one register file shared by both stages, but Metal
  // numbers a native program's samplers per stage, so a vertex-only sampler and a
  // fragment-only sampler may both own unit 0. The AGAL entry point still writes
  // BOTH rows, because the AGAL register semantics are not stage-split.
  check('s3d_set_sampler_state_i records filter/wrap/mip on the unit',
    /c->samplerFilter\[st\]\[unit\] = filter;/.test(ifn) && /c->samplerMip\[st\]\[unit\] = mip;/.test(ifn)
    && /c->samplerStateSet\[st\]\[unit\] = 1;/.test(ifn)
    && /for \(int st = 0; st < 2; st\+\+\)/.test(ifn));
  const sfn = glue.slice(glue.indexOf('void s3d_set_sampler_state(void* ctx'));
  const sBody = sfn.slice(0, sfn.indexOf('\n}\n'));
  check('s3d_set_sampler_state (setSamplerStateAt) delegates to the same storage',
    /s3d_set_sampler_state_i\(ctx, unit, f, w, m\);/.test(sBody));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

// 2D mip semantics (阶段一百二十八, batch C) -- the rules are MEASURED, not
// guessed: temp/mipprobe drives `uploadFromBitmapData(bmd, level>0)` under adl
// (MIPPROBE-v2) and the same source under as-aot on native and web. Its 8 tests
// settle two questions that no example can reach (the examples suite runs
// manifest-free, so nothing in it ever uploads a level or samples a mip):
//
//   Q1 which texture drops a mip-filtered draw?
//      T2 createTexture(flag off) + level 0 only + <2d,nearest,miplinear> -> the
//      draw is DROPPED (readback = the clear colour). T3 is the same with the
//      create flag ON and drops identically, so the trigger is "no level > 0 was
//      ever uploaded", NOT the createTexture mipmapped flag. T1/T4/T7 (nomip)
//      draw normally from level 0.
//   Q2 what does a level > 0 upload actually copy when the source bitmap is
//      FULL SIZE (away3d's MipmapGenerator reuses one full-size scratch bitmap
//      and rescales each level into its top-left (W>>i)x(H>>i) rect)?
//      T5 (source = horizontal stripes grey(32r+16), level 1 read back at lod 1)
//      returns 16,48,80,112 = source rows 0..3 read with the SOURCE's stride:
//      the level takes the source's top-left lw x lh rectangle, NOT a tightly
//      packed copy and NOT a rescale of the whole bitmap. T6 (correctly sized
//      level bitmaps) returns exactly what was uploaded, so lod 1 really is
//      level 1.
// Three measurements agree line for line: adl == native Metal == web WebGL2 (only
// the driver marker differs).
function checkStage3dMipSemantics(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const emitted = emittedLines();
  const metal = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  const webgl = readFileSync(join(root, 'vendor', 'stage3d_webgl.cc'), 'utf8');

  // The emitted upload must hand the glue the level's rectangle AND the source's
  // row stride -- that stride is the whole point of the measured region rule.
  check('Texture_uploadFromBitmapData uploads level > 0 as the source\'s top-left lw x lh rect',
    /as_s3d_texture_upload_level\(o->ctx, o->gpu, \(int\)miplevel, lw, lh, \(const uint32_t\*\)bitmapData->pixels, bitmapData->width\);/.test(emitted));
  check('a level > 0 upload records o->mips = 1 (the "this texture has a chain" signal)',
    /o->mips = 1;/.test(emitted));
  check('a level 0 upload resets o->mips = 0 (the chain no longer matches the content)',
    /o->mips = 0;/.test(emitted));
  // 阶段三百二十：越界 level 从「静默 return」改成 AIR 的 #3674 —— adl 51.4.1 实测
  // （temp/s3dupload/ChainProbe.as）：4x4 的 level 2（1x1）成功，level 3 与 level 9
  // 都抛 ArgumentError #3674 "Miplevel too large."。检查也提到 gpu 检查之前，
  // 因为 AIR 没有惰性纹理句柄，答案不能取决于我方 GPU 状态。
  check('levels beyond max(w,h) are rejected with AIR #3674 (MTLTexture would fault on a missing level)',
    /if \(\(int\)miplevel >= nlv\) \{ as_s3d_mip_too_large\(\); return; \}/.test(emitted));
  // Layout: Context3D_submit reads a RectangleTexture through Texture*, so the
  // trailing field must exist in BOTH structs at the same offset.
  const symbols = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  check('Texture and RectangleTexture both carry the trailing mips field (shared layout)',
    /\['mips', txf\(\{ kind: 'int' \}\)\]/.test(symbols)
    && /\['mips', rtf\(\{ kind: 'int' \}\)\]/.test(symbols));

  // The bind must carry the flag, and the CUBE must claim a chain it actually has
  // (its upload builds one with a blit). These two lines are concatenations of a
  // literal and a loop variable, so they do not survive emittedLines(); assert on
  // the emit.ts source instead.
  const emitSrc = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  check('Context3D_submit forwards the 2D texture\'s mips flag to the bind',
    /as_s3d_bind_texture\(o->gpu, \$\{i\}, o->tex\$\{i\}->gpu, o->tex\$\{i\}->mips\)/.test(emitSrc));
  check('a bound cube advertises a chain (1)',
    /as_s3d_bind_texture\(o->gpu, ' \+ i \+ ', cube->gpu, 1\);/.test(emitSrc));

  // The drop rule itself, in BOTH glues -- and the two must agree literally, or a
  // scene would drop draws on one target and draw them on the other. In WebGL the
  // placement is load-bearing: GL samples an incomplete texture as BLACK, so the
  // drop has to be decided after the deferred clear (the frame still clears, as
  // AIR does) and before the program is bound.
  // Metal reads the FRAGMENT stage's row: the drop rule follows the sampling stage,
  // and a native program's units are numbered per stage.
  const dropMetal = 'c->samplerStateSet[S3D_STAGE_FS][i] && c->samplerMip[S3D_STAGE_FS][i] != 0 && c->texHasMips[S3D_STAGE_FS][i] == 0';
  const drop = 'c->samplerStateSet[i] && c->samplerMip[i] != 0 && c->texHasMips[i] == 0';
  check('Metal glue drops the draw on a mip-filtered unit with no chain',
    metal.includes(dropMetal) && /asc_tr_mipdrop\+\+/.test(metal));
  check('Metal glue still consumes the pending colour clear in the dropped-draw pass',
    /loadAction = MTLLoadActionClear/.test(metal.slice(metal.indexOf('asc_tr_mipdrop'))));
  check('WebGL glue drops the draw on the same rule (byte-identical condition)',
    webgl.includes(drop) && /S3D mip-drop/.test(webgl));
  // Scoped to s3d_draw: `glUseProgram(c->prog)` also appears in the native layout
  // function, and a whole-file indexOf would compare the drop against THAT bind.
  const drawFn = webgl.slice(webgl.indexOf('int s3d_draw(void* ctx, int numTriangles)'));
  check('WebGL drop is decided after the deferred clear and before the program is bound',
    drawFn.indexOf('S3D mip-drop') > drawFn.indexOf('if (c->clearPending) {')
    && drawFn.indexOf('S3D mip-drop') < drawFn.indexOf('glUseProgram(c->prog)'));
  // Both glues must clear the flag when a unit is unbound (a stale flag would let
  // a later mip-filtered draw of a chainless texture go through).
  check('Metal glue clears the chain flag when the texture is destroyed/unbound',
    /texHasMips\[st\]\[i\] = 0/.test(metal));
  check('WebGL glue clears the chain flag when the texture is destroyed/unbound',
    /texHasMips\[i\] = 0/.test(webgl));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

// Depth-stencil state cache (阶段一百二十八, batch A). Before it, every draw
// rebuilt and re-assigned a MTLDepthStencilState (one device object per draw at
// ~2160 draws/frame in Basic_SkyBox -- pure per-frame garbage). The cache keyed
// on (write, compare) turns that into one object per distinct state; the trace
// counter asc_tr_dss shows the miss count, and "slots own the +1, c->dss is
// borrowed" is the ownership rule that keeps the LRU from double-releasing.
function checkStage3dDssCache(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const metal = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  check('the depth-stencil cache is keyed on (write, compare) with a bounded LRU',
    /#define S3D_MAX_DSS 16/.test(metal) && /static void s3d_select_dss\(S3DContext\* c\)/.test(metal)
    && /S3DDssVariant;/.test(metal));
  check('a cache hit does not re-create the device object (miss counter only on build)',
    /asc_tr_dss\+\+/.test(metal));
  check('the cache key is a copied string (the caller\'s buffer is transient)',
    /s3d_key_str/.test(metal) && /depthCompare/.test(metal));
  check('the cache is released with the context',
    /for \(int i = 0; i < S3D_MAX_DSS; i\+\+\)/.test(metal));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

// The D3D12 program pool (阶段四百零七). nyc-m36 keeps 35 programs live in one
// frame -- 24-31 native materials plus the AGAL programs the same frame still
// draws with (the unlit sky/billboards) -- and the pool used to hold 16. The LRU
// then evicted the entire set every frame, so s3d_compile re-ran DXC and
// s3d_select_pso re-created the pipeline 35 times per frame: measured 1.5 fps
// against 59.9 for the same scene in pure AGAL, and meshes whose program slot was
// recycled mid-frame dropped out of the picture (the "building that is not
// there"). The cap is memory (each slot is ~4.3 KB of PSO-variant cache), not
// time, so it must stay comfortably above a real scene's live program count.
function checkStage3dProgramPool(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const d3d = readFileSync(join(root, 'vendor', 'stage3d_d3d.cc'), 'utf8');
  const m = d3d.match(/#define S3D_MAX_PROGRAMS (\d+)/);
  check('the program pool is declared once', m != null);
  check('the program pool holds the whole island city (>= 256 live programs; batch 28)',
    m != null && parseInt(m[1], 10) >= 256);
  // The eviction path must stay an LRU rather than a refusal, and the compile
  // cache must key on both identity AND source hash (Program3D.upload can hand the
  // same slot new bytecode).
  check('eviction picks the oldest stamp instead of failing the draw',
    /if \(c->nprogs < S3D_MAX_PROGRAMS\)/.test(d3d)
    && /\.stamp < c->progs\[idx\]\.stamp\) idx = i;/.test(d3d));
  check('a compile-cache hit requires the same source hash',
    /\.srcHash == h && c->progs\[idx\]\.vs != NULL/.test(d3d));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/program-pool', checkStage3dProgramPool);
registerGroup('stage3d/texture-upload', checkStage3dTextureUpload);
registerGroup('stage3d/mip-semantics', checkStage3dMipSemantics);
registerGroup('stage3d/dss-cache', checkStage3dDssCache);
registerGroup('stage3d/agal-sampler-flags', checkStage3dAgalSamplerFlags);

// Pins the one-queue rule that keeps the Stage3D offscreen target safe to
// composite. The 2D side composites that target by *reading* a texture the 3D
// side *writes* on the next frame (generated ASC_window_render: flush ->
// composite -> present), and Metal only tracks resource hazards within a single
// MTLCommandQueue. On two queues the composite's read raced the following
// frame's write, so the composite landed the previous frame's finished skybox
// plus the current frame's half-written torus pass: the ring came out sliced
// along a straight tile boundary with background showing through. Measured on
// Basic_SkyBox by burst-capturing the window: the ring was cut in 11 of 25
// consecutive frames, and in 0 of 150 once both sides shared one queue. These
// checks are the only guard -- no examples/ entry links Metal at all.
function checkStage3dQueueSharing(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const metal = readFileSync(join(root, 'vendor', 'metal_glue.mm'), 'utf8');
  const glue = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');

  // 1. The shared queue exists, is created once, and is the process's only one.
  const acc = metal.slice(metal.indexOf('id<MTLCommandQueue> sk_mtl_shared_queue(void) {'));
  const accBody = acc.slice(0, acc.indexOf('\n}\n'));
  check('metal_glue exposes a process-wide shared MTLCommandQueue accessor',
    accBody.length > 0 && /if \(g_shared_queue == nil\)/.test(accBody)
    && /g_shared_queue = \[d newCommandQueue\];/.test(accBody));
  check('the shared queue is retained for the process lifetime (not released on window teardown)',
    !/\[g_shared_queue release\]/.test(metal));

  // 2. Ganesh must run on that queue too, otherwise there are two queues again.
  check('sk_mtl_init adopts the shared queue instead of creating a private one',
    /g_queue = sk_mtl_shared_queue\(\);/.test(metal)
    && !/g_queue = \[g_device newCommandQueue\]/.test(metal));
  // Tearing the queue down when the last window closes would leave a still-live
  // Stage3D context holding it, and the next window would get a different one.
  const destroy = metal.slice(metal.indexOf('void sk_mtl_destroy(int win_id) {'));
  const destroyBody = destroy.slice(0, destroy.indexOf('\n}\n'));
  check('sk_mtl_destroy drops its queue handle without releasing the shared queue',
    /g_queue = nil;/.test(destroyBody) && !/\[g_queue release\]/.test(destroyBody));

  // 3. The Stage3D side must join that queue. The accessor is looked up with
  //    dlsym, NOT declared `weak_import`: a headless Stage3D build links
  //    stage3d_glue.mm without metal_glue.mm, and a weak_import reference is
  //    still an undefined symbol to the modern macOS linker -- the headless link
  //    failed outright (2026-10-09, "Undefined symbols: _sk_mtl_shared_queue",
  //    which is what examples/stage83.build.json does). dlsym resolves to NULL
  //    at runtime instead, keeping the documented fallback.
  check('stage3d_glue looks the shared-queue accessor up at runtime (dlsym)',
    /dlsym\(RTLD_DEFAULT, "sk_mtl_shared_queue"\)/.test(glue));
  const create = glue.slice(glue.indexOf('void* s3d_create(int width, int height) {'));
  const createBody = create.slice(0, create.indexOf('\n}\n'));
  check('s3d_create adopts the shared queue when the symbol is present',
    /SkMtlSharedQueueFn sharedFn = sk_mtl_shared_queue_lookup\(\);/.test(createBody)
    && /\(sharedFn != NULL\) \? sharedFn\(\) : nil/.test(createBody));
  check('s3d_create only falls back to a private queue when there is nothing to share with',
    /c->queue = \(sharedQueue != nil\) \? \[sharedQueue retain\] : \[device newCommandQueue\];/.test(createBody));
  // The adopted queue is +1 on the context so s3d_destroy's release stays balanced.
  check('the adopted queue is retained so s3d_destroy balances it',
    /if \(c->queue != nil\) \[c->queue release\];/.test(glue));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/gpu-queue-sharing', checkStage3dQueueSharing);
// AGAL operand slots: every instruction occupies a FIXED 24-byte slot
// ([opcode:4][dest:4][src1:8][src2:8]) and AGALMiniAssembler writes the dest slot
// even for OP_NO_DEST opcodes -- for a first operand that is a source it emits
// four zero bytes and then the real token (AGALMiniAssembler.as, the `if (j==0)
// writeUnsignedInt(0)` branch). The decoder used to skip that slot only when the
// opcode actually had a destination, which shifted every operand of
// kil/ife/ine/ifg/ifl four bytes early.
//
// The visible damage: away3d's EnvMapMethod generates `kil temp2.w` ("if alpha is
// not 1 (mock texture) kil output"), whose correct guard is the cube sample's
// alpha minus 0.5. Misread, the operand decoded as varying v0 with an xxxx
// swizzle, so the shader discarded every fragment whose transformed NORMAL had
// x < 0 -- a cut along the plane x=0. Basic_SkyBox's torus is centred on that
// plane, so half the ring disappeared behind a perfectly vertical edge at the
// screen centre (and it read as "missing at some rotation angles", because which
// surface normals face -x changes as the torus turns). Measured on the offscreen
// target in temp/ringdiag (ASC_DUMP_TEX/ASC_DRAWLOG probes, since removed): one
// 1600-triangle torus draw in one render pass, geometry a clean R=150/r=60 torus,
// yet the target showed the discards and not the skybox. Fixing the slot offset
// turns the guard into `if (ft4.wwww.x < 0.0)`, which is never taken for a real
// cube map (alpha 1 -> 0.5).
function checkStage3dAgalOperandSlots(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  // A literal '\n}\n' probe matches NOTHING in this CRLF checkout, which silently
  // reduced every body below to the signature's first two characters (so the two
  // checks further down asserted against "st" and failed for the wrong reason).
  const bodyOf = (sig: string): string => {
    const i = runtime.indexOf(sig);
    if (i < 0) return '';
    const m = /\r?\n\}\r?\n/.exec(runtime.slice(i));
    return m == null ? '' : runtime.slice(i, i + m.index);
  };

  // Both slot walkers: the dest slot is consumed unconditionally, and the old
  // `if (hasDst) pos += 4;` form -- the bug -- is gone.
  for (const sig of ['static void as_agal_sampler_flags(',
                     'static char* as_agal_translate(']) {
    const name = sig.split(' ').pop()!.replace('(', '');
    const body = bodyOf(sig);
    check(`${name} skips the always-present dest slot before reading src1`,
      body !== '' && /pos \+= 4;\r?\n\s*if \(hasSrc1\)/.test(body)
      && !/if \(hasDst\) pos \+= 4;/.test(body));
  }

  // The operand count comes from the opcode table, so the decoder must still
  // treat a no-dest opcode's operands as sources (1 for kil, 2 for ife/ine/ifg/ifl).
  check('OP_NO_DEST opcodes still count their operands as sources',
    /int hasDst = \(nreg >= 1\) && !agal_op_nodest\[op\];/.test(runtime)
    && /int hasSrc1 = nreg >= \(hasDst \? 2 : 1\);/.test(runtime)
    && /int hasSrc2 = nreg >= \(hasDst \? 3 : 2\);/.test(runtime));

  // kil compares the SWIZZLED operand: away3d writes `kil temp2.w`, so the guard
  // has to read the operand's own swizzle (w1) rather than a hard-coded .x.
  check('kil compares the swizzled operand (src1 expression keeps its own swizzle)',
    /agal_src_expr\(s1, t1, n1, w1, target\)/.test(runtime)
    && /if \(%s\.x < 0\.0\) %s;/.test(runtime));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/agal-operand-slots', checkStage3dAgalOperandSlots);

// nrm: what adl 51.4.1 ACTUALLY does, measured in temp/agalprobe (a Stage3D pixel
// probe run under adl AND under our own Metal build -- identical readbacks):
//   * nrm's divisor is |xyz| only. nrm of (3,4,0,7) reads back 0.6/0.8 in rgb,
//     i.e. divided by 5, not by |xyzw| = 8.6023.
//   * a masked nrm leaves the destination's w untouched; `nrm ft0, fc0` (mask that
//     includes w) is refused at upload with Error #3628, so w has no nrm value at
//     all.
// The translator used to normalize all four components ('normalize(ft0)') and to
// accept a w-masked destination -- two silent divergences from AIR.
function checkStage3dAgalNrm(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean) => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const bodyOf = (sig: string): string => {
    const i = runtime.indexOf(sig);
    if (i < 0) return '';
    const m = /\r?\n\}\r?\n/.exec(runtime.slice(i));
    return m == null ? '' : runtime.slice(i, i + m.index);
  };
  const body = bodyOf('static void agal_emit_body(');

  check('nrm normalizes the source .xyz, never all four components',
    /normalize\(%s\.xyz\)/.test(body) && !/normalize\(%s\)/.test(body));
  check('nrm re-widens its 3-component result before a component is picked',
    /%s\(normalize\(%s\.xyz\), 0\.0\)\.%c/.test(body));
  check('a swizzled nrm source is gathered by component (no double swizzle)',
    /%s\(normalize\(%s\(%s\.%c, %s\.%c, %s\.%c\)\), 0\.0\)\.%c/.test(body));
  check('nrm picks the DESTINATION component, not the source swizzle component',
    /normalize\(%s\.xyz\), 0\.0\)\.%c", v4, s1b, ch\)/.test(body));
  check('a w-masked nrm is refused with adl\'s Error #3628',
    /if \(op == 0x0e && \(dmask & 0x8\)\)/.test(body)
    && /nrm must not write w \(adl rejects the program with Error #3628/.test(runtime));
  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/agal-nrm', checkStage3dAgalNrm);

// AGAL version ceiling. asaot3d assembles with AGAL 4 and asks for the
// `enhanced` Context3D profile, because that is the only profile AIR 51.4.1
// accepts v4 under (measured matrix: enhanced takes v2/v3/v4, standardExtended
// v2/v3, standard v2, baseline/baselineExtended none). The translator's header
// check used to stop at 3 and rejected those programs with "AGAL: unsupported
// version" before decoding a single instruction.
//
// The instruction budget matters for the same reason: v4 programs are longer
// (the assembler may need an extra `mov` per constant-only operand), and a cap
// that is too low reports a bogus "too many instructions" on a program AIR
// compiles happily.
function checkStage3dAgalVersions(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');

  check('the AGAL header accepts versions 1..4 (v4 is the enhanced-profile ceiling)',
    /if \(version < 1 \|\| version > 4\)/.test(runtime));
  check('anything above v4 is still rejected, not silently decoded',
    !/version > 5/.test(runtime));
  check('the instruction budget is 400 (v4 programs are longer than v3 ones)',
    /agal_instr ins\[400\]/.test(runtime) && /if \(n >= 400\)/.test(runtime)
    && !/agal_instr ins\[200\]/.test(runtime));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/agal-versions', checkStage3dAgalVersions);

// Reading a temporary register before writing it is an UPLOAD ERROR on adl, not a
// zero read: measured in temp/agalprobe (upload.txt, plus bytes2.txt which feeds
// Adobe's own AGALMiniAssembler output, so this is not an artefact of our hand
// encoding) -- Error #3647 for a whole register, #3648 for a single component.
// Translating such a program would put an uninitialised local in the MSL/GLSL/HLSL
// we emit, i.e. undefined behaviour.
function checkStage3dAgalTempWrites(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean) => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const bodyOf = (sig: string): string => {
    const i = runtime.indexOf(sig);
    if (i < 0) return '';
    const m = /\r?\n\}\r?\n/.exec(runtime.slice(i));
    return m == null ? '' : runtime.slice(i, i + m.index);
  };
  const body = bodyOf('static const char* agal_check_temp_writes(');

  check('the write-tracking validator exists and is called before emitting',
    body !== '' && /agal_check_temp_writes\(ins, n\)/.test(runtime));
  check('it tracks a component mask per register (not just "written")',
    /wrote\[num\] & need\) == need/.test(body) && /wrote\[num\] \|= \(unsigned\)\(\(I->dst >> 16\) & 0xFu\)/.test(body));
  check('the components a read touches come from the source swizzle',
    /unsigned swz = \(lo >> 24\) & 0xFFu;/.test(body)
    && /need \|= 1u << \(\(swz >> \(2 \* c\)\) & 3u\)/.test(body));
  check('a tex/tld sampler slot is not mistaken for a register read',
    /j == 1 && \(op == 0x28 \|\| op == 0x2e\)/.test(body));
  check('the refusal names AIR\'s own error numbers',
    /read before it is written \(adl rejects the program with Error #3647\/#3648\)/.test(body));
  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/agal-temp-writes', checkStage3dAgalTempWrites);

// Writing the destination one component at a time is only safe when no source
// operand aliases it. AGAL reads ALL sources before writing the destination, so
// 'mul ft1.xyz, ft0.xyz, ft1.xxxx' must scale by the OLD ft1.x; the per-component
// expansion would otherwise feed the freshly written ft1.x into y and z.
//
// This was not a theoretical hole: the mirror-metal environment sphere in
// asaot3d (apps/cubeface-m25) rendered every cube texel as (r*r, g*r, b*r) under
// AOT -- green/blue faces came out black -- while adl was correct, because adl
// executes real AGAL and never goes through this emitter. It reaches MSL, GLSL
// and HLSL alike, since all three share agal_emit_body.
function checkStage3dAgalWriteMaskAlias(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean) => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const bodyOf = (sig: string): string => {
    const i = runtime.indexOf(sig);
    if (i < 0) return '';
    const m = /\r?\n\}\r?\n/.exec(runtime.slice(i));
    return m == null ? '' : runtime.slice(i, i + m.index);
  };
  const body = bodyOf('static void agal_emit_body(');

  check('a clobber test decides when a source alias actually matters',
    /static int agal_mask_clobber\(unsigned swz, int dmask\)/.test(runtime)
    && /if \(r < \(unsigned\)c && \(dmask & \(1u << r\)\)\) return 1;/.test(runtime));
  check('the snapshot copies the whole register before the write-mask expansion',
    /static void agal_snap_src\(as_json_buf\* b, const char\* v4, char\* tmp, int\* seq, const char\* name\)/.test(runtime)
    && /sprintf\(tmp, "as_agal_s%d", \(\*seq\)\+\+\)/.test(runtime));
  check('the copy uses the target-specific vec4 spelling (GLSL target 1)',
    /const char\* v4 = target == 1 \? "vec4" : "float4";/.test(body)
    && /agal_snap_src\(b, v4, snap, &snap_seq, s1b\)/.test(body));
  check('both source operands are snapshotted, before the per-component loop',
    /strcpy\(s1b, snap\); agal_src_expr_named\(s1, snap, w1\);/.test(body)
    && /strcpy\(s2b, snap\); agal_src_expr_named\(s2, snap, w2\);/.test(body)
    && body.indexOf('agal_snap_src(b, v4, snap, &snap_seq, s2b)') < body.indexOf('for (int c = 0; c < 4; c++) {'));
  check('the full-vector arms (crs/dp3/dp4/nrm) are rebound too, not just the swizzled ones',
    /static void agal_src_expr_named\(char\* out, const char\* reg, unsigned swz\)/.test(runtime));
  check('the matrix path snapshots its vector operand (rows are written one per statement)',
    /if \(dname\[0\] && hasSrc1 && strcmp\(s1b, dname\) == 0\) \{\s*char snap\[40\];\s*agal_snap_src/.test(body));
  check('snapshot names reset per body so the emitted text stays deterministic',
    /int snap_seq = 0;/.test(body) && /snap_seq/.test(runtime));
  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/agal-write-mask-alias', checkStage3dAgalWriteMaskAlias);

// Flush policy: the frame boundary commits WITHOUT waiting, the CPU-readback
// paths wait.
//
// Batching a frame's draws into one command buffer (stage 104) left a single
// synchronisation point per frame -- commit + waitUntilCompleted -- whose whole
// cost was the round trip: measured wait 0.93 ms/frame against 0.34 ms of
// whole-frame GPU work on an 8.33 ms (120 Hz) budget. Sharing Skia's command
// queue (stage 114) removed the reason for it: a CPU wait is only needed to make
// the writes visible to the CPU, while the thing that actually observes the
// target on the frame path is the GPU-side composite, and Metal orders command
// buffers of one queue by submission and inserts the dependency barrier for the
// tracked target. Skia's own composite already relies on exactly that (it
// commits with no wait). So the wait is kept for the paths that genuinely read
// the pixels back (readbackFromBitmapData, resize, destroy) and dropped from
// present()/the pre-composite flush.
function checkStage3dFlushPolicy(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const glue = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));
  const emitted = emittedLines();

  // One implementation, two policies: the wait is the only difference.
  check('both flush flavours share one commit path, the wait being the only difference',
    /static void s3d_flush_impl\(void\* ctx, int wait\)/.test(glue)
    && /\[cb commit\];\n\s*if \(wait\) \[cb waitUntilCompleted\];/.test(glue)
    && /void s3d_flush\(void\* ctx\) \{ s3d_flush_impl\(ctx, 1\); \}/.test(glue)
    && /void s3d_flush_async\(void\* ctx\) \{ s3d_flush_impl\(ctx, 0\); \}/.test(glue));

  // The sync flavour must survive, and only on the paths where the CPU reads the
  // target: readback, readback_render (BitmapData.draw), resize, destroy. A
  // wait-free draw path is the point; a wait-free READBACK would be a bug.
  const syncSites = [...glue.matchAll(/^\s+s3d_flush\(ctx\);\s*(?:\/\/.*)?$/gm)].length;
  check('the commit+wait flavour is used only by the CPU readback/resize/destroy paths',
    syncSites === 4
    && /int s3d_readback\(void\* ctx, uint8_t\* out\)[\s\S]{0,400}?s3d_flush\(ctx\);/.test(glue)
    && /int s3d_readback_render\(void\* ctx, uint8_t\* out\)[\s\S]{0,400}?s3d_flush\(ctx\);/.test(glue)
    && /int s3d_resize\(void\* ctx, int width, int height\)[\s\S]{0,600}?s3d_flush\(ctx\);/.test(glue)
    && /void s3d_destroy\(void\* ctx\)[\s\S]{0,600}?s3d_flush\(ctx\);/.test(glue));
  const drawBody = glue.slice(glue.indexOf('int s3d_draw(void* ctx, int numTriangles)'));
  check('s3d_draw never flushes (the batch is retired once at the frame boundary)',
    !/^\s+s3d_flush(?:_async)?\(ctx\);/m.test(drawBody.slice(0, drawBody.indexOf('\n}\n') + 3)));

  // The generated C: present() and the pre-composite flush are commit-only, and
  // nothing emits the waiting flavour any more.
  check('Context3D_present commits without waiting',
    /as_s3d_flush_async\(o->gpu\);/.test(emitted) && !/as_s3d_flush\(o->gpu\);/.test(emitted));
  check('ASC_window_render retires the batch before compositing, without waiting',
    /as_s3d_flush_all_async\(\);/.test(emitted) && !/as_s3d_flush_all\(\);/.test(emitted));
  check('the wrappers compile to nothing without a Stage3D backend',
    /static inline void as_s3d_flush_async\(void\* ctx\) \{\n#ifdef ASC_RENDER_STAGE3D\n    s3d_flush_async\(ctx\);\n#else\n    \(void\)ctx;\n#endif\n\}/.test(runtime)
    && /static inline void as_s3d_flush_all_async\(void\) \{\n#ifdef ASC_RENDER_STAGE3D\n    s3d_flush_all_async\(\);\n#endif\n\}/.test(runtime));

  // The GPU-time probe has to survive the split: an async commit has no completed
  // buffer to time, so it banks one and reads its interval at the next commit.
  check('the async flush still reports GPU time (banks the buffer it cannot time yet)',
    /asc_dbg_acc_commit \+= t_done - t0;/.test(glue)
    && /if \(asc_dbg_prev\.status == MTLCommandBufferStatusCompleted\)/.test(glue));

  // ABI parity: the web backend has no batch, so both flavours are glFlush().
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  for (const sig of ['void s3d_flush(void* ctx)', 'void s3d_flush_async(void* ctx)',
                     'void s3d_flush_all(void)', 'void s3d_flush_all_async(void)']) {
    check(`stage3d_webgl keeps the ABI: ${sig.split('(')[0]}`,
      new RegExp(sig.replace(/[()*]/g, '\\$&') + ' \\{\\n(?:  \\(void\\)ctx;\\n)?  glFlush\\(\\);\\n\\}').test(webgl));
  }

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

function checkStage3dWebglAbiCoverage(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const webgl = readFileSync(join(root, 'vendor', 'stage3d_webgl.cc'), 'utf8');

  // The seam rule: runtime.ts is the one place that spells a bare `s3d_*` call
  // (the bodies of the `as_s3d_*` wrappers), and each target links exactly ONE
  // glue. So every symbol named there must exist in the WebGL glue too. This is
  // the check that would have caught the CubeTexture gap: the away3d-core and
  // air-starling-demo web builds both died at link time with "undefined symbol:
  // s3d_upload_cube_texture / s3d_set_sampler_state_i" — the emitted C called
  // them, the Metal glue defined them, the WebGL glue simply never did, and a
  // stale-artifact page then reported it as "stuck at the loading screen".
  const referenced = new Set([...stripNativeGate(stripTsComments(runtime)).matchAll(/\b(s3d_\w+)\s*\(/g)].map((m) => m[1]));
  const definedWeb = new Set([...webgl.matchAll(/^[A-Za-z_][\w \t\*]*\b(s3d_\w+)\s*\(/gm)].map((m) => m[1]));
  const missing = [...referenced].filter((n) => !definedWeb.has(n)).sort();
  check(`every s3d_* symbol the runtime calls is defined in the WebGL glue (missing: ${missing.join(', ') || 'none'})`,
    missing.length === 0 && referenced.size > 30);

  // Named explicitly as well, so the check keeps its teeth if the runtime ever
  // stops spelling these calls in the wrapper bodies.
  check('the WebGL glue defines the CubeTexture upload entry point',
    /^void\* s3d_upload_cube_texture\(void\* ctx, int unit, int size, const uint32_t\* const\* argb\)/m.test(webgl));
  check('the WebGL glue defines the AGAL sampler-state entry point',
    /^void s3d_set_sampler_state_i\(void\* ctx, int unit, int filter, int wrap, int mip\)/m.test(webgl));

  // A sampled cube unit must be bound as GL_TEXTURE_CUBE_MAP, and GL cannot be
  // asked what target a texture object has — hence the glue-side registry. An
  // empty unit has to clear BOTH targets, or a stale cube binding is what a 2D
  // sampler reads next (that is the observed failure mode, not a missing bind).
  check('the glue tracks each texture target itself (GL cannot report it)',
    /static void s3d_record_target\(S3DContext\* c, GLuint tex, int cube\)/.test(webgl)
    && /static GLenum s3d_tex_gltarget\(S3DContext\* c, GLuint tex\)/.test(webgl));
  check('an unused unit clears both the 2D and the cube binding',
    /glBindTexture\(GL_TEXTURE_2D, 0\)[\s\S]{0,200}?glBindTexture\(GL_TEXTURE_CUBE_MAP, 0\)/.test(webgl));

  // glClear honours the GL write masks, a Metal loadAction=Clear does not. A
  // pass that left depthWrite off (depth compare never on) therefore used to
  // skip the NEXT frame's deferred depth clear: the previous frame's depth kept
  // the skybox (z=1.0) and every later draw out, and the torus silhouette stayed
  // as a black disc. Force all three masks on for the clear.
  const draw = webgl.slice(webgl.indexOf('int s3d_draw(void* ctx, int numTriangles)'));
  check('the deferred clear forces the write masks on first (GL masks gate glClear)',
    /(?:[^\{]|\{[^{}]*\}){0,200}glDepthMask\(GL_TRUE\);[\s\S]{0,200}?glColorMask\(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE\);[\s\S]{0,200}?glStencilMask\(0xFF\);[\s\S]{0,200}?glClear\(bits\);/.test(draw));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

// Program-cache pin: a Stage3D scene may switch Program3D between draws, and the
// compiled program must be BOUND, not recompiled. away3d's Basic_SkyBox draws its
// torus and its skybox alternately, so the emitter's depth-1 guard
// (`o->program != o->gpuProgram`) fires on every draw — before this fix that
// recompiled both MSL programs AND rebuilt both MTLRenderPipelineStates per draw
// (measured: 8,000 compiles + 8,000 pipelines in 8,000 draws). Each build hands
// Metal a fresh MTLVertexDescriptor, which the driver's pipeline cache keeps, so
// the process grew ~62 MB/min of MALLOC_SMALL and never levelled off. AIR behaves
// the way the fix does: Program3D.upload compiles once, setProgram binds.
function checkStage3dProgramCache(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const glue = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  const webgl = readFileSync(join(root, 'vendor', 'stage3d_webgl.cc'), 'utf8');
  const emitted = emittedLines();

  // The two halves of the seam: the generated C names the Program3D (the cache
  // key), and the runtime wrapper forwards it to the glue.
  check('the emitter hands the Program3D identity to the backend as the cache key',
    /as_s3d_compile\(o->gpu, \(void\*\)o->program, vs, fs, errbuf, \(int\)sizeof\(errbuf\)\)/.test(emitted));
  check('the runtime wrapper forwards the key (and still compiles to nothing without Stage3D)',
    /return s3d_compile\(ctx, key, vs, fs, errbuf, errbuf_size\);/.test(runtime)
    && /static inline int as_s3d_compile\(void\* ctx, void\* key, const char\* vs, const char\* fs, char\* errbuf, int errbuf_size\)/.test(runtime));

  // Both backends share one shape: a bounded, LRU-stamped cache of compiled
  // programs keyed by the Program3D identity, with the live program moved in/out
  // of a slot on a switch (exactly one place owns each function/program).
  const backends: [string, string][] = [['Metal', glue], ['WebGL', webgl]];
  for (const [name, src] of backends) {
    check(`${name}: s3d_compile takes the Program3D key`, /int s3d_compile\(void\* ctx, void\* key, /.test(src));
    // Stage 502: WebGL2 and Metal were still at 16 while the web build of nyc-m36
    // held 94 live programs in one frame (55 native materials + 39 mirrored AGAL
    // materials). An LRU smaller than the live set does not degrade, it thrashes:
    // 1754 glCreateProgram / 3508 glCompileShader in ~5 s against 1960 draws, 65% of
    // the CPU profile in getShaderParameter/getProgramParameter and 2.7 fps. At 128
    // the same page ran at 60 fps. Stage 509/510 added the island batches ("132
    // native materials"): the live set passed 128 again and the web build fell back
    // to 1.8 fps with 2864 glLinkProgram in ~10 s; both arms are now 512.
    const poolCap = /#define S3D_MAX_PROGRAMS (\d+)/.exec(src);
    check(`${name}: the program pool holds the whole island scene (>= 512 live programs; batch 32)`,
      poolCap != null && parseInt(poolCap[1], 10) >= 512 && /s3d_prog_stash\(/.test(src) && /s3d_prog_load\(/.test(src)
      && /S3DProgramCache progs\[S3D_MAX_PROGRAMS\];/.test(src));
    check(`${name}: a repeat of the same source is a BIND, not a recompile`,
      /cached >= 0 && c->progs\[cached\]\.srcHash == srchash/.test(src)
      && /if \(c->progKey != key\) \{ s3d_prog_stash\(c\); s3d_prog_load\(c, cached\); return 1; \}/.test(src));
    check(`${name}: the slot's identity includes the SOURCE, so a re-uploaded program recompiles`,
      /s3d_src_hash\(/.test(src) && /unsigned long long srcHash;/.test(src));
    check(`${name}: teardown releases every cached program (no leak on context destroy)`,
      /for \(int i = 0; i < c->nprogs; i\+\+\) s3d_prog_release\(&c->progs\[i\]\);/.test(src));
    // wasm32 (and LLP64) make `unsigned long` 32 bits, so the FNV constants
    // overflowed there — the whole web build failed on the too-large literal.
    check(`${name}: the source hash stays 64-bit on wasm32 (ULL, not UL)`,
      /unsigned long long h = 1469598103934665603ULL;/.test(src) && !/1469598103934665603UL;/.test(src));
  }

  // The ORDER is what makes it a fix: the cache decision has to be reached before
  // the first driver compile in the body, or the program is rebuilt anyway.
  const metalHead = glue.slice(glue.indexOf('int s3d_compile(void* ctx, void* key,'), glue.indexOf('newLibraryWithSource'));
  check('Metal settles the cache hit BEFORE reaching the MSL compiler',
    metalHead.length > 0 && /return 1;/.test(metalHead) && /s3d_prog_load\(c, cached\)/.test(metalHead));
  const webglHead = webgl.slice(webgl.indexOf('int s3d_compile(void* ctx, void* key,'), webgl.indexOf('GLuint vs = glCreateShader'));
  check('WebGL settles the cache hit BEFORE creating a shader object',
    webglHead.length > 0 && /return 1;/.test(webglHead) && /s3d_prog_load\(c, cached\)/.test(webglHead));

  // The probe that evidenced the bug lives on as the cheap way to re-check it:
  // with AS_S3D_TRACE=1, make_pso must track the number of PROGRAMS, not the
  // number of draws. That ratio is the whole regression in one line.
  check('the AS_S3D_TRACE probe reports draws against pipeline builds',
    /getenv\("AS_S3D_TRACE"\)/.test(glue)
    && /"TRACE draw=%ld compile=%ld full=%ld make_pso=%ld pso_miss=%ld/.test(glue));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/flush-policy', checkStage3dFlushPolicy);
registerGroup('stage3d/webgl-abi', checkStage3dWebglAbiCoverage);
registerGroup('stage3d/program-cache', checkStage3dProgramCache);
// AGAL -> HLSL (stage 131): the third translation target, i.e. the prerequisite for
// a Windows/D3D12 Stage3D backend. The groups above pin the slot walk and the
// sampler flags; this one pins that target 2 is a genuine third dialect.
//
// What is actually being guarded. as_agal_translate is ONE implementation
// parameterised by `target`, and the arms of its shared emitters used to be written
// as "if (target == 0) ... else ..." where the else meant GLSL. Adding a third
// target therefore risks the opposite of a missing feature: an HLSL shader quietly
// carrying a GLSL identifier (as_outColor, gl_Position, mix(), greaterThanEqual()).
// That is the "compiles but the result is wrong" failure AGENTS.md 2.5 forbids, and
// no example can catch it -- examples/ runs in pure-C mode, with no GPU and no D3D
// compiler anywhere near it.
//
// So the proof is split deliberately:
//   - examples/stage80.as asserts the emitted text for every instruction class in
//     all three dialects, and that the MSL/GLSL text is unchanged;
//   - temp/hlslcheck compiles every generated HLSL shader with Microsoft's fxc
//     (d3dcompiler_47, vs_4_0/ps_4_0). The two rules marked "fxc" below were found
//     only by that run and are pinned here so they cannot regress without a GPU.
function checkStage3dAgalHlsl(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  // Line endings are normalised first: the checkout is CRLF on Windows and LF in
  // CI, and a pattern that only matches one of them is a false failure, not a
  // finding (the same trap the operand-slot group documents).
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8').replace(/\r\n/g, '\n');
  const airApp = readFileSync(join(root, 'src', 'air-app.ts'), 'utf8').replace(/\r\n/g, '\n');
  const emitted = emittedLines();
  // Whole-line comments quote the very spellings under test, so commentary is
  // removed before any check that asserts a spelling is ABSENT.
  const noComments = (s: string): string => s.replace(/^[ \t]*\/\/.*$/gm, '');
  const region = (from: string, to: string): string => {
    const i = runtime.indexOf(from);
    const j = i < 0 ? -1 : runtime.indexOf(to, i);
    return i >= 0 && j > i ? runtime.slice(i, j) : '';
  };

  // ---- target selection ------------------------------------------------------
  // An explicit three-way ladder, with 2 tested before 1: a build that mentions
  // only GLSL must keep meaning GLSL, and one that mentions neither keeps meaning
  // MSL (so a build that never touches Stage3D is byte-identical to before).
  check('ASC_S3D_HLSL selects target 2, ahead of the GLSL arm and the MSL fallback',
    /#ifdef ASC_S3D_HLSL\n#define ASC_AGAL_TARGET 2\n#elif defined\(ASC_S3D_GLSL\)\n#define ASC_AGAL_TARGET 1\n#else\n#define ASC_AGAL_TARGET 0\n#endif/.test(runtime));
  // The AS3-facing bridge has to name "hlsl" explicitly; anything unrecognised
  // still falls back to MSL (that fallback is asserted in examples/stage80.as).
  check('AGALTranslator.translate maps the "hlsl" target string to 2',
    emitted.includes('strcmp(target, "hlsl") == 0) ? 2 : 0'));
  // driverInfo is compile-time selected and the order of the arms is load-bearing:
  // a Windows Stage3D build defines ASC_S3D_HLSL *and* ASC_RENDER_STAGE3D, so a D3D
  // arm placed after the Metal one would report "Metal (Stage3D)" on Windows.
  const diStart = emitted.indexOf('#if defined(ASC_S3D_GLSL)');
  const diEnd = emitted.indexOf('#endif', diStart);
  const di = diStart >= 0 && diEnd > diStart ? emitted.slice(diStart, diEnd) : '';
  check('driverInfo has a D3D arm before the Metal arm',
    di.includes('#elif defined(ASC_S3D_HLSL)') && di.includes('Direct3D12')
    && di.indexOf('#elif defined(ASC_S3D_HLSL)') < di.indexOf('#elif defined(ASC_RENDER_STAGE3D)'));

  // ---- dialect isolation -----------------------------------------------------
  // Every GLSL built-in must sit inside an explicit "if (target == 1)" test. A bare
  // 'else' emitting one is precisely how a two-way arm becomes a wrong third target.
  // Leading whitespace is allowed inside the literal ("  gl_FragDepth = od.x;"),
  // and `as_outColor` is the GLSL arm's own fragment output (ES 3.00 has no
  // gl_FragColor), so it belongs in the same isolation check.
  const glslLines = noComments(runtime).split('\n').filter((l) => /"\s*(gl_Position|as_outColor|gl_FragDepth)/.test(l));
  // Two legitimate homes for a GL built-in: a line that carries its own
  // "target == 1" test, or the body of the GLSL branch (which IS the test).
  const glslBranch = region('// ---- GLSL ES 3.00', '// ---- HLSL (Direct3D shader model 4+)');
  const inGlslBranch = (l: string): boolean => glslBranch.includes(l.trim());
  check('every GLSL built-in is emitted only under an explicit target == 1 test',
    glslLines.length >= 3 && glslLines.every((l) => l.includes('target == 1') || inGlslBranch(l)));
  const msl = region('// ---- MSL ----', '// ---- GLSL ES 3.00');
  const hlsl = region('// ---- HLSL (Direct3D shader model 4+) ----', 'char* out = as_str_alloc(b.len + 1);');
  check('the MSL branch carries no D3D or GL spelling',
    msl.length > 500 && !/SV_|cbuffer|TEXCOORD|\.Sample\(|gl_Position|as_outColor/.test(noComments(msl)));
  check('the HLSL branch carries no GL or Metal spelling',
    hlsl.length > 1500 && !/"gl_|metal_stdlib|\[\[stage_in\]\]|\.sample\(/.test(noComments(hlsl)));
  check('the HLSL vertex stage does not flip clip-space Y (D3D is top-down like AS3)',
    !/"gl_Position\.y = -/.test(noComments(hlsl)) && hlsl.includes('output.position = op;'));

  // ---- the shared register/instruction emitters -----------------------------
  // These are the exact branches that had to grow a third arm; each one is pinned so
  // a revert to the two-way form is a test failure rather than a wrong shader.
  check('the HLSL register names are all three-way',
    runtime.includes('else if (target == 2) sprintf(out, "input.a%d", num);')
    && runtime.includes('else if (agal_is_frag && target == 2) sprintf(out, "input.v%d", num);')
    // MRT（阶段四百五十四）：ocN 在 MSL/HLSL 共用保留寄存器号的臂，GLSL 单独映射
    // as_outColorN（旧 pin 的 target==2 限定是 MRT 落地前的两档形态）。
    && runtime.includes('else if (num != 0) sprintf(out, "oc%d", num);')
    && runtime.includes('if (target == 1 && num != 0) sprintf(out, "as_outColor%d", num);')
    // `iid` is a system value on D3D/Metal and, on the GLSL target, an int
    // gl_InstanceID that this arm does not broadcast to the register's float4: HLSL
    // and MSL get the uint broadcast, and the GLSL target never reaches this name
    // because as_agal_translate refuses the program first (pinned below).
    && runtime.includes('else strcpy(out, "float4(iid, iid, iid, iid)");'));
  // The refusals that replaced the undeclared-register spellings. A program that
  // reads `iid` must either get a real system value or a CLEAR error -- never a
  // shader the driver cannot compile.
  check('iid is refused on the GLSL target and in fragment programs',
    runtime.includes('"AGAL: iid is not available on the GLSL target yet')
    && runtime.includes('"AGAL: iid is readable only in a vertex program"'));
  // Both od arms must hand the depth slot a COMPONENT of the four-component local:
  // the write mask can be 0xF (whole register) or a per-component subset, so a
  // scalar local cannot hold what the emitter writes.
  check('od is a float4/vec4 local on every target, with the depth slot fed from .x',
    runtime.includes('if (hasOd) as_json_buf_append_cstr(&b, "  float4 od;')
    && runtime.includes('fso.depth = od.x;') && runtime.includes('output.depth = od.x;')
    && runtime.includes('gl_FragDepth = od.x;'));
  check('the HLSL instruction spellings are all three-way',
    runtime.includes('(target == 2) ? "frac" : "fract"')
    && runtime.includes('(target == 2) ? "ddx"')
    && runtime.includes('(target == 2) ? "ddy"')
    && runtime.includes('rsqrt(%s)') && runtime.includes('saturate(%s)')
    && runtime.includes('.Sample(smp%d,'));

  // ---- the HLSL dialect shape ------------------------------------------------
  check('HLSL binds the D3D system values it needs',
    hlsl.includes(': SV_Position') && hlsl.includes(': SV_Target%d')
    && hlsl.includes(': SV_Depth') && hlsl.includes(': SV_InstanceID'));
  // The VS float4 `position : SV_Position` field must be declared AFTER the varyings,
  // and this one is a pure D3D12 linkage rule rather than a style choice: fxc numbers
  // a stage struct's registers in declaration order, and D3D12 matches the VS output
  // to the PS input by semantic name+index AND by that register number. With
  // SV_Position first, VSOut's TEXCOORD0 sat at register 1 while FSIn's sat at 0, and
  // CreateGraphicsPipelineState failed with "Vertex Shader - Pixel Shader linkage
  // error: Signatures between stages are incompatible". Walking AGAL_V ascending on
  // both sides lines the two sequences up. MSL/GLSL are order-insensitive, so only
  // the HLSL arm carries this.
  check('HLSL declares the varyings before SV_Position (fxc register order)',
    hlsl.indexOf(': SV_Position') > hlsl.indexOf('varying%d : TEXCOORD%d')
    && hlsl.indexOf('varying%d : TEXCOORD%d') >= 0);
  check('HLSL constants live in cbuffers bound at b0',
    hlsl.includes('cbuffer VCBuf : register(b0)') && hlsl.includes('cbuffer FCBuf : register(b0)'));
  check('HLSL declares one texture and one sampler per sampled register',
    hlsl.includes(': register(t%d)') && hlsl.includes(': register(s%d)')
    && hlsl.includes('Texture2D<float4>') && hlsl.includes('TextureCube<float4>'));

  // ---- the two rules only fxc could teach ------------------------------------
  // fxc rejects EVERY scalar-splat numeric constructor at vs_4_0/ps_4_0: both
  // float4(dot(a, b)) and even float4(1.0) fail with X3014 "incorrect number of
  // arguments to numeric-type constructor", with or without
  // D3DCOMPILE_ENABLE_STRICTNESS (ps_6_0/DXC accepts it). A scalar dot product
  // therefore splats through HLSL's scalar swizzle instead.
  check('fxc: a scalar dot product splats with .xxxx, never float4(scalar)',
    runtime.includes('dot(%s.xyz, %s.xyz).xxxx') && runtime.includes('dot(%s, %s).xxxx')
    && !noComments(runtime).includes('float4(dot('));
  // fxc also rejects an EMPTY struct, so a stage-input struct may only be declared
  // when the program genuinely reads an attribute/varying -- and the entry signature
  // has to follow (a shader with no inputs takes no parameter at all).
  check('fxc: the vertex stage-input struct is guarded by actual attribute use',
    hlsl.includes('int hasVA = 0; for (int i = 0; i < 256; i++) if (agal_is_used(AGAL_VA, i)) { hasVA = 1; break; }')
    && hlsl.includes('if (hasVA) as_json_buf_append_cstr(&b, "VSIn input");')
    && hlsl.indexOf('"struct VSIn {') > hlsl.indexOf('if (hasVA) {'));
  check('fxc: the fragment stage-input struct is guarded by actual varying use',
    hlsl.includes('int hasV = 0;')
    && hlsl.includes('hasV ? "FSOut fs_main(FSIn input)') && hlsl.includes('"FSOut fs_main() {')
    && hlsl.indexOf('"struct FSIn {') > hlsl.indexOf('if (hasV) {'));

  // ---- the Windows backend is wired, and the wiring is what used to be refused ---
  // Until stage3d_d3d.cc existed, --air-app on Windows had to REFUSE a Stage3D app:
  // linking stage3d_glue.mm there cannot compile, and leaving every as_s3d_* a no-op
  // meant a black stage (the silent-wrong-result case). The refusal is gone, so the
  // pin moves to the wiring it was replaced by -- a Windows build must take the D3D
  // branch, which means the D3D glue, the HLSL dialect and the three D3D libs, and
  // never the Metal glue/frameworks.
  check('a Windows Stage3D build compiles the D3D glue with the HLSL dialect',
    /if \(onWin\) \{[\s\S]{0,400}?stage3d_d3d\.cc[\s\S]{0,400}?ASC_S3D_HLSL=1[\s\S]{0,600}?stage3d_glue\.mm/.test(airApp)
    && airApp.includes("'d3d12', 'dxgi', 'd3dcompiler'"));
  check('the Windows Stage3D refusal is gone (the translator AND the backend exist now)',
    !/if \(onWin\) \{\n\s*throw new AirAppError\(/.test(airApp)
    && !airApp.includes('has not been written'));
  check('the web branch still selects GLSL for stage3d_webgl.cc',
    airApp.includes("defines.push('ASC_S3D_GLSL=1')") && airApp.includes('stage3d_webgl.cc'));
  // A new target must not soften "we cannot translate this": an untranslatable
  // opcode stays a hard error on all three, never a silently dropped instruction.
  check('an untranslatable opcode still names all three targets in its diagnostic',
    runtime.includes('is not translated to MSL/GLSL/HLSL yet'));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/agal-hlsl', checkStage3dAgalHlsl);

// Windows/Direct3D 12 backend pins (vendor/stage3d_d3d.cc + vendor/d3d_glue.cc).
//
// The D3D backend is a SECOND full implementation of the same s3d_* ABI, so it earns
// the same seam check the WebGL glue has: runtime.ts is the only place that spells a
// bare `s3d_*` call, and each target links exactly ONE glue, so every symbol named
// there must exist here too. A gap is not a soft failure -- it is the Windows link
// error "undefined symbol: s3d_..." (which is exactly how the WebGL cube-texture gap
// announced itself on the web target), or a silently black stage.
function checkStage3dD3dGlue(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const d3d = readFileSync(join(root, 'vendor', 'stage3d_d3d.cc'), 'utf8');
  const glue = readFileSync(join(root, 'vendor', 'd3d_glue.cc'), 'utf8');
  const emitSrc = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const airApp = readFileSync(join(root, 'src', 'air-app.ts'), 'utf8');
  const referenced = new Set([...stripNativeGate(stripTsComments(runtime)).matchAll(/\b(s3d_\w+)\s*\(/g)].map((m) => m[1]));
  const definedD3d = new Set([...d3d.matchAll(/^[A-Za-z_][\w \t\*]*\b(s3d_\w+)\s*\(/gm)].map((m) => m[1]));
  const missing = [...referenced].filter((n) => !definedD3d.has(n)).sort();
  check(`every s3d_* symbol the runtime calls is defined in the D3D glue (missing: ${missing.join(', ') || 'none'})`,
    missing.length === 0 && referenced.size > 30);

  // The window backend's device/queue must be shared, not duplicated: Stage3D submits
  // on the SAME D3D12 queue Ganesh composites on, which is what turns "submitted
  // earlier" into "the GPU already has the pixels" with no CPU wait (the D3D
  // counterpart of stage3d_glue.mm's sk_mtl_shared_queue). It is looked up by NAME
  // through the loaded module -- not linked -- because a Stage3D-only build may omit
  // the window glue entirely and a hard reference would then be an unresolved
  // external in every such build.
  check('the D3D glue exports the shared device/queue for Stage3D to join',
    /__declspec\(dllexport\)[^\n]*\bsk_d3d_shared_queue\s*\(/.test(glue)
    && /__declspec\(dllexport\)[^\n]*\bsk_d3d_shared_device\s*\(/.test(glue));

  // EP-D：纹理上传必须先退休 open batch。s3d_wait_idle 只等「已提交」的工作，而 open
  // batch 的 draw 已记录未提交——上传覆盖它们采样的纹理会让那些 draw 在最终提交时采到
  // 新内容（RT 多 pass slot 复用的间歇假红：p3 9-layer parity 5/8 红 ⇒ 退休后 8/8 绿）。
  // 按函数边界提取 body（固定字符窗会随 body 增长静默丢断言，EP-C 教训）。
  const upBody = (name: string): string => {
    let i = d3d.indexOf(name);
    if (i < 0) return '';
    // A forward declaration has no body, and a name may now be declared before it is
    // defined (s3d_upload_region_bpp is, because its 8-bit wrapper calls it). Walk past
    // any declaration to the definition -- the occurrence whose signature ends in '{'.
    const brace = d3d.indexOf('{', i);
    const semi = d3d.indexOf(';', i);
    if (semi >= 0 && (brace < 0 || semi < brace)) {
      const k = d3d.indexOf(name, semi);
      if (k >= 0) i = k;
    }
    const j = d3d.indexOf('\nstatic ', i + name.length);
    return d3d.slice(i, j < 0 ? d3d.length : j);
  };
  // The 8-bit path moved into s3d_upload_region_bpp when the stride became a parameter
  // (stage 479); the wrapper only forwards, so the invariant belongs to the real body.
  for (const fn of ['static int s3d_upload_region_bpp(', 'static int s3d_upload_region_half(']) {
    const body = upBody(fn);
    const ib = body.indexOf('s3d_batch_end(c, 1)');
    const ir = body.indexOf('c->upAlloc->Reset()');
    check(`${fn.slice(11, -1)} retires the open batch before overwriting the texture`,
      ib >= 0 && ir >= 0 && ib < ir);
  }
  check('Stage3D looks the shared device/queue up by name with a loud private fallback',
    d3d.includes('sk_d3d_shared_queue') && d3d.includes('sk_d3d_shared_device')
    && /GetProcAddress/.test(d3d)
    && /no shared D3D12|private device|its own device/.test(d3d));

  // ---- THE OWNERSHIP PIN ------------------------------------------------------
  // Skia's D3D backend has no Borrow/Adopt notion: GrD3DTextureResourceInfo's
  // fResource is a gr_cp, and its bare-pointer constructor ADOPTS the pointer WITHOUT
  // AddRef while the destructor still Releases it. Wrapping a BORROWED resource with
  // that constructor therefore eats the owner's only reference: the Stage3D render
  // target was freed as sk_gpu_draw_texture returned, and the next allocation
  // recycled its address. Measured, per-frame: frame 1's composite saw
  // desc(dim=3 TEXTURE2D fmt=87 1000x600) and drew; frame 2's GetDesc() on the SAME
  // pointer reported a 144-byte vertex BUFFER (dim=1 fmt=0 w=144), so
  // sk_gpu_draw_texture refused it -- "unsupported render target (dxgi format 0, 1
  // samples); nothing was drawn" -- and the Stage3D frame never reached the window.
  // It looked intermittent only because a just-released driver object often still
  // reads back valid until the allocator hands its block out again.
  // retain() is the balanced recipe (AddRef into the struct; its dtor releases that
  // reference), and is exactly what Skia's own tools/window/win/D3D12WindowContext_win.cpp
  // does with `info.fResource = fBuffers[i]` (gr_cp copy-assignment AddRefs).
  check('the D3D window glue never wraps a borrowed resource with the adopting constructor',
    !/GrD3DTextureResourceInfo\s+\w+\s*\(\s*(?!nullptr)/.test(stripComments(glue)));
  check('both D3D wrap sites retain() their resource instead of adopting it',
    (stripComments(glue).match(/\.retain\(/g) || []).length >= 2
    && /draw_texture/.test(glue));
  check('the ownership contract is documented where it bit (GrD3DTypes.h / retain)',
    glue.includes('borrowed') || glue.includes('BORROW'));

  // The composite condition: a GPU backend that renders INTO a texture (Metal, D3D12)
  // composites that texture into the window's canvas, while the CPU backend
  // (ASC_RENDER_GPU) owns a pixel buffer and instead draws it in the `#elif` arm.
  // Handing a pixel backend into the texture-composite arm would pass a uint8_t*
  // where an ID3D12Resource* is expected.
  check('the composite arm is gated on the two texture-rendering backends only',
    emitSrc.includes('#if defined(ASC_RENDER_METAL) || defined(ASC_RENDER_D3D)')
    && emitSrc.includes('#elif defined(ASC_RENDER_GPU)'));
  check('present()/the pre-composite flush arm also covers the D3D texture path',
    emitSrc.includes('#if defined(ASC_RENDER_METAL) || defined(ASC_RENDER_D3D) || defined(ASC_RENDER_GPU)'));
  check('the D3D glue implements the composite entry point the generated C calls',
    /void sk_gpu_draw_texture\(void\* canvas, void\* d3dTexture, int w, int h,/.test(glue));

  // ---- THE CONSTANT-REGION PIN ---------------------------------------------------
  // D3D12 reads a root CBV when the GPU EXECUTES the command list (end of frame),
  // while the generated C re-uploads the whole register file immediately before every
  // drawTriangles (Context3D_submit). One constant buffer per frame slot therefore made
  // every draw read the LAST upload's matrix: measured on examples/air-starling-demo,
  // all 12 menu buttons were transformed by the final button's mvp (11 left the screen),
  // while Metal -- whose setVertexBytes copies the values inline -- never saw it. Each
  // upload now owns a REGION inside the slot's buffer and a draw binds the region of the
  // last upload; every part below is load-bearing (dropping one reproduces the bug).
  const bodyOfIn = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const m = /\r?\n\}\r?\n/.exec(src.slice(i));
    return m == null ? '' : src.slice(i, i + m.index);
  };
  const region = /#define S3D_CB_REGION (\d+)/.exec(d3d);
  check(`the constant region is a whole number of float4 (${region == null ? 'missing' : 'S3D_CB_REGION=' + region[1]})`,
    region != null && Number(region[1]) > 0 && Number(region[1]) % 256 === 0);
  check('each frame slot holds S3D_DRAWS_PER_FRAME constant regions',
    /#define S3D_CB_BYTES \(S3D_CB_REGION \* S3D_DRAWS_PER_FRAME\)/.test(d3d));
  // 512 regions (one per s3d_upload_constants call, both stages counted) ran out on
  // nyc-m36 once it reached 86 static meshes; 1024 ran out again when batch 28 added
  // the whole-island cells (~35 visible extra meshes drawn in the reflection, shadow
  // and main passes). The floor moves with the scene: >= 2048 now.
  const drawsPerFrame = /#define S3D_DRAWS_PER_FRAME (\d+)/.exec(d3d);
  check(`the per-frame constant-region budget fits the island city in three passes (${drawsPerFrame == null ? 'missing' : 'S3D_DRAWS_PER_FRAME=' + drawsPerFrame[1]})`,
    drawsPerFrame != null && Number(drawsPerFrame[1]) >= 2048);

  const upload = bodyOfIn(d3d, 'int s3d_upload_constants(');
  check('an upload advances the per-stage cursor and remembers its region',
    upload !== '' && /UINT\* cur = isFragment \? &c->cbCurF : &c->cbCurV;/.test(upload)
    && /\*cur = off \+ \(UINT\)S3D_CB_REGION;/.test(upload)
    && /if \(isFragment\) c->cbOffF = off; else c->cbOffV = off;/.test(upload));
  check('an oversize register file is refused loudly, never truncated',
    /if \(need > S3D_CB_REGION\)/.test(upload)
    && /constants need %u bytes, one region holds %u/.test(upload));
  check('running out of regions in one frame warns instead of silently wrapping',
    /constant regions exhausted/.test(upload) && /\*cur = 0;/.test(upload));
  check('the CPU waits the slot before writing into one of its regions',
    /s3d_wait_slot\(c, slot\);/.test(upload));
  check('a draw binds the region the last upload left on each stage',
    /SetGraphicsRootConstantBufferView\(0,\s*vcb->GetGPUVirtualAddress\(\) \+ c->cbOffV\)/.test(d3d)
    && /SetGraphicsRootConstantBufferView\(1,\s*fcb->GetGPUVirtualAddress\(\) \+ c->cbOffF\)/.test(d3d));

  // The cursor reset lives in batch_end, NOT batch_begin: the FIRST upload of a frame
  // precedes anything opening the batch, so a reset there discarded the region that
  // upload had just written and left draws 0 and 1 sharing region 0 (measured in the
  // per-draw dump: cbV=0 on BOTH draw 0 and draw 1).
  const batchEnd = bodyOfIn(d3d, 'static void s3d_batch_end(');
  const batchBegin = bodyOfIn(d3d, 'static int s3d_batch_begin(');
  check('the constant-region cursor is rewound in batch_end',
    /c->cbCurV = c->cbCurF = 0;/.test(batchEnd));
  check('batch_begin leaves the constant-region cursor alone',
    batchBegin !== '' && !/cbCurV|cbCurF|cbOffV|cbOffF/.test(batchBegin));

  // ---- THE DEFERRED-RELEASE PIN --------------------------------------------------
  // A D3D12 resource handed to s3d_defer_release while a batch is being RECORDED is
  // already bound by that batch's earlier draws, and its submission has not happened
  // yet -- so the last SIGNALLED fence value says nothing about it. Recording fenceNext
  // there released the resource out from under the GPU: measured on
  // examples/air-starling-demo after a scene switch, 171 of 171 releases happened with
  // a batch open, the recycled memory became the NEXT texture's storage, one text quad
  // sampled another text's pixels and the device was removed (Present: 0x887A0005).
  // ONE bug, TWO symptoms -- they must not be debugged separately. All three parts
  // below are load-bearing.
  const defer = bodyOfIn(d3d, 'static void s3d_defer_release(');
  check('a release deferred while a batch is open is parked on fence 0 (tie it to the NEXT submission)',
    /c->rel\[c->nrel\]\.fence = c->listOpen \? 0 : c->fenceNext;/.test(defer)
    && /next submission/.test(defer) && /listOpen/.test(defer));
  check('both drain loops skip entries parked on fence 0 and keep them queued',
    (d3d.match(/c->rel\[i\]\.fence != 0 && c->rel\[i\]\.fence <= done/g) || []).length === 2
    && (d3d.match(/c->rel\[i\]\.fence <= done/g) || []).length === 2
    && (d3d.match(/else c->rel\[w\+\+\] = c->rel\[i\];/g) || []).length === 2);
  check('batch_end stamps every parked entry with the fence THAT submission signed',
    /const uint64_t v = \+\+c->fenceNext;/.test(batchEnd)
    && batchEnd.indexOf('ExecuteCommandLists') < batchEnd.indexOf('c->rel[i].fence = v;')
    && batchEnd.indexOf('const uint64_t v = ++c->fenceNext;') < batchEnd.indexOf('c->rel[i].fence = v;')
    && /for \(int i = 0; i < c->nrel; i\+\+\) if \(c->rel\[i\]\.fence == 0\) c->rel\[i\]\.fence = v;/.test(batchEnd));

  // The rule is worth a doc line where it bit, because the symptom (a text quad showing
  // another text) points at the TEXTURE path, not at the release path.
  const win32Doc = readFileSync(join(root, 'docs', 'zh-cn', 'win32.md'), 'utf8');
  check('win32.md 3.6 records the release-lifetime rule and the measurement',
    /### 3\.6 [^\n]*延迟释放/.test(win32Doc)
    && /下一次提交/.test(win32Doc)
    && /171/.test(win32Doc) && /listOpen/.test(win32Doc));

  // ---- THE BLEND-MODE PINS -------------------------------------------------------
  // Starling's Blend Modes scene drives DisplayObject.blendMode -> BlendMode.activate()
  // -> Context3D.setBlendFactors(), and "switching does nothing" was THREE independent
  // defects, each measured against adl 51.4.1 on examples/air-starling-demo (pixel
  // difference vs adl: multiply 13.7% -> 3.5%, screen 10.6% -> 2.0%, add 10.2% -> 1.7%,
  // erase 13.8% -> 1.9%, none 62.4% -> 3.8%, with the untouched "normal" mode staying
  // at 3.7% as the control):
  //   a) the PSO key carried only "is blending on", so the first factor pair a program
  //      was drawn with (Starling's normal) was reused for every later mode;
  //   b) D3D12 rejects a *_COLOR factor in an ALPHA slot, so multiply/screen built NO
  //      pipeline and every draw of those modes was dropped;
  //   c) the window composite used the default kSrcOver while AIR presents the Stage3D
  //      back buffer with its alpha IGNORED (erase drew a WHITE silhouette, adl black).
  const mtl = readFileSync(join(root, 'vendor', 'metal_glue.mm'), 'utf8');
  const gl = readFileSync(join(root, 'vendor', 'skia_glue.cc'), 'utf8');
  const pso = bodyOfIn(d3d, 'static ID3D12PipelineState* s3d_select_pso(');
  check('the PSO key carries the blend FACTOR PAIR, not just "is blending on"',
    pso !== ''
    // ... and the target's pixel format, which a later stage added as another field:
    // Metal/D3D12 bake the color-attachment format into the pipeline object, so it
    // belongs in the key exactly like the blend pair does.
    && /\|\%d\|\%s\|\%s\|\%x\|\%d\|\%d"/.test(pso)
    && /\(int\)\(c->blendSource != NULL \|\| c->blendDest != NULL\),/.test(pso)
    && /c->blendSource \? c->blendSource : ""/.test(pso)
    && /c->blendDest \? c->blendDest : ""/.test(pso));
  // The depth attachment's format is baked into the PSO too: createDepthTexture can
  // make a D32_FLOAT/D16 attachment for an offscreen pass, and a hardcoded D24 here
  // mismatches that view and D3D12 removes the device (INVALID_CALL). The key must
  // carry it exactly like the color-attachment format (rtfFmt) does.
  check('the PSO DSVFormat follows the bound depth attachment, not a hardcoded D24',
    /const int dsvFmt = \(dsTex != NULL\) \? \(int\)dsTex->format : \(int\)DXGI_FORMAT_D24_UNORM_S8_UINT;/.test(pso)
    && /pd\.DSVFormat = dsNeeded \? \(DXGI_FORMAT\)dsvFmt : DXGI_FORMAT_UNKNOWN;/.test(pso));
  const alphaOf = bodyOfIn(d3d, 'static D3D12_BLEND s3d_blend_factor_alpha(');
  check('a *_COLOR blend factor is translated to its alpha twin for the alpha slots',
    alphaOf !== ''
    && /D3D12_BLEND_SRC_COLOR\) return D3D12_BLEND_SRC_ALPHA;/.test(alphaOf)
    && /D3D12_BLEND_INV_SRC_COLOR\) return D3D12_BLEND_INV_SRC_ALPHA;/.test(alphaOf)
    && /D3D12_BLEND_DEST_COLOR\) return D3D12_BLEND_DEST_ALPHA;/.test(alphaOf)
    && /D3D12_BLEND_INV_DEST_COLOR\) return D3D12_BLEND_INV_DEST_ALPHA;/.test(alphaOf)
    && /return b;/.test(alphaOf));
  check('both alpha slots go through that translation, never the raw colour factor',
    /rt->SrcBlendAlpha = s3d_blend_factor_alpha\(sf\);/.test(d3d)
    && /rt->DestBlendAlpha = s3d_blend_factor_alpha\(df\);/.test(d3d)
    && !/rt->SrcBlendAlpha = sf;/.test(stripComments(d3d))
    && !/rt->DestBlendAlpha = df;/.test(stripComments(d3d)));
  check('all four Stage3D composite paths draw with kSrc (AIR ignores the back buffer alpha)',
    /paint\.setBlendMode\(SkBlendMode::kSrc\);/.test(glue)
    && /drawImageRect\(img, dst, SkSamplingOptions\(SkFilterMode::kLinear, SkMipmapMode::kNone\), &paint\)/.test(glue)
    && (stripComments(mtl).match(/setBlendMode\(SkBlendMode::kSrc\)/g) || []).length === 1
    && /drawImageRect\(img\.get\(\), dst, SkSamplingOptions\(\), &paint\)/.test(mtl)
    && (stripComments(gl).match(/setBlendMode\(SkBlendMode::kSrc\)/g) || []).length === 2
    && /drawImageRect\(img\.get\(\), dst, SkSamplingOptions\(\), &paint\)/.test(gl)
    && /drawImageRect\(image\.get\(\), dst, SkSamplingOptions\(\), &paint\)/.test(gl));
  check('no Stage3D composite path is left on the default SrcOver paint',
    !/drawImageRect\(img\.get\(\), dst, SkSamplingOptions\(\)\);/.test(stripComments(mtl))
    && !/drawImageRect\(img\.get\(\), dst, SkSamplingOptions\(\)\);/.test(stripComments(gl))
    && !/drawImageRect\(image\.get\(\), dst, SkSamplingOptions\(\)\);/.test(stripComments(gl)));

  // The rule is worth a doc line where it bit: the symptom ("switching has no effect")
  // points at the AS3 blend-mode plumbing, not at three separate backend states.
  const display3dDoc = readFileSync(join(root, 'docs', 'zh-cn', 'display3d.md'), 'utf8');
  check('display3d.md 10.6 records all three blend-mode causes and the adl numbers',
    /### 10\.6 [^\n]*混合模式/.test(display3dDoc)
    && /blendSource\|blendDest/.test(display3dDoc)
    && /12\.93%/.test(display3dDoc) && /13\.68%/.test(display3dDoc)
    && /kSrcOver/.test(display3dDoc) && /s3d_blend_factor_alpha/.test(display3dDoc));

  // ---- THE UPLOAD-HEAP POOL PIN --------------------------------------------------
  // s3d_make_upload used to build a fresh committed UPLOAD resource on EVERY call
  // (CreateCommittedResource + Map + memcpy + Unmap, the old one deferred-released),
  // and at examples/air-starling-demo's ~66k objects that is 20-27 uploads and 4-5 MB
  // per frame. ASC_VB_PROBE measured the fixed cost at ~100 us per upload REGARDLESS of
  // size (64 boot-time 0.5 KiB uploads = 7.55 ms), i.e. 4.4-6.5 ms of a 16.7 ms frame:
  // the benchmark plateaued at 67,728 and pools to 147,488. Metal never pays it -- its
  // upload is a replaceRegion into a persistent buffer.
  //
  // Every part below is load-bearing, and one of them is not a performance bug but a
  // RENDERING bug: with no `listOpen` guard on the stamp, the immediate list (texture
  // uploads) cleared every pending flag while a batch was still open, so the first
  // frame's 12 menu-button uploads all landed in ONE buffer and 11 of the 12 buttons
  // vanished for the rest of the run -- while the benchmark number looked BETTER
  // (150,992). A rendering regression hides much better than a performance one.
  const poolNew = bodyOfIn(d3d, 'static S3DUploadBuf* s3d_ubuf_new(');
  const poolGet = bodyOfIn(d3d, 'static S3DUploadBuf* s3d_acquire_upload(');
  const uploadV = bodyOfIn(d3d, 'int s3d_upload_vertex(');
  const uploadI = bodyOfIn(d3d, 'int s3d_upload_index(');
  const destroy = bodyOfIn(d3d, 'void s3d_destroy(void* ctx) {');
  const ubufMax = /#define S3D_UBUF_MAX (\d+)/.exec(d3d);
  check('an upload buffer is created once, permanently mapped, and pooled',
    ubufMax != null && Number(ubufMax[1]) >= 16
    && poolNew !== '' && /b->map = map;/.test(poolNew) && /b->fence = 0;/.test(poolNew)
    && /could not be created/.test(poolNew) && /could not be mapped/.test(poolNew));
  check('a pooled buffer is only handed out when the GPU is provably done with it',
    poolGet !== '' && /GetCompletedValue\(\)/.test(poolGet)
    && /b->pending \|\| b->bytes < bytes/.test(poolGet)
    && /if \(b->fence != 0 && b->fence > done\) continue;/.test(poolGet));
  check('a buffer still bound to a stream or the index stage is never handed out',
    /static int s3d_ubuf_bound\(S3DContext\* c, ID3D12Resource\* res\) \{/.test(d3d)
    && /c->streams\[i\]\.buf == res/.test(d3d) && /return c->indexBuffer == res;/.test(d3d)
    && /s3d_ubuf_bound\(c, b->res\)\) continue;/.test(poolGet));
  check('the upload paths convert straight into the pool, with no per-call malloc',
    uploadV !== '' && uploadV.includes('s3d_acquire_upload(c,') && uploadV.includes('b->map')
    && /float\* dst = \(float\*\)b->map;/.test(uploadV) && !/CreateCommittedResource/.test(uploadV)
    && uploadI !== '' && /memcpy\(b->map, data, nbytes\);/.test(uploadI));
  check('a buffer replaced while a batch is open is re-marked for that batch',
    /static void s3d_mark_batch_ref\(S3DContext\* c, int ub\) \{/.test(d3d)
    && /c->ubuf\[ub\]\.pending = 1;/.test(d3d)
    && (d3d.match(/s3d_mark_batch_ref\(c, c->streams\[stream\]\.ub\);/g) || []).length === 1
    && (d3d.match(/s3d_mark_batch_ref\(c, c->indexUb\);/g) || []).length === 2);  // upload_index + the cache fallback
  check('the stamp refuses to make an open batch\'s buffers reclaimable',
    /static void s3d_stamp_uploads\(S3DContext\* c, uint64_t v\) \{\r?\n  if \(c->listOpen\) return;\r?\n  for \(int i = 0; i < c->nubuf; i\+\+\)/.test(d3d)
    && /next 12 button uploads all landed in ONE buffer/.test(d3d));
  check('the pool is bounded and reports saturation instead of dropping an upload',
    /upload pool saturated/.test(poolGet) && /s3d_wait_idle\(c\);/.test(poolGet)
    && /e->res->Release\(\);/.test(poolGet));
  check('teardown releases the pool and never the borrowed stream/index buffers',
    destroy !== ''
    && /for \(int i = 0; i < c->nubuf; i\+\+\) if \(c->ubuf\[i\]\.res\) c->ubuf\[i\]\.res->Release\(\);/.test(destroy)
    && !/indexBuffer->Release\(\)|streams\[i\]\.buf->Release\(\)/.test(destroy));
  check('win32.md 3.10 records the pool, the measured plateau and the stamp guard',
    /### 3\.10 [^\n]*上传/.test(win32Doc)
    && /67,728 → 147,488 对象/.test(win32Doc)
    && /s3d_stamp_uploads/.test(win32Doc) && /listOpen/.test(win32Doc));

  // ---- THE UNIFORM-BLOCK PIN (D3D12 arm, 2026-12-11) ----------------------------
  // The shim pins explicit blocks to register(b8+i) and the reflection reports that SAME
  // register as the slot, so the backend binds root CBVs by register. Three things here
  // are load-bearing and none of them is a style choice: the new root parameters are
  // APPENDED (indices 0..3 must not move, every existing draw depends on them); the region
  // covers the REFLECTED extent (a short payload would otherwise leave the tail reading
  // the previous region); and an undeclared register is REFUSED (an unwritten cbuffer
  // reads zeros, which looks exactly like a shader bug).
  check('explicit blocks get their own root CBVs at b8..b15, appended after the four existing parameters',
    /D3D12_ROOT_PARAMETER p\[4 \+ 2 \* S3D_MAX_BLOCKS \+ 2\] = \{\};/.test(d3d)
    && /d\.NumParameters = 4 \+ 2 \* S3D_MAX_BLOCKS \+ 2;/.test(d3d)
    && /pv->Descriptor\.ShaderRegister = S3D_BLOCK_REG_BASE \+ i;/.test(d3d)
    && /pf->ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;/.test(d3d));
  check('a block upload is versioned per draw and covers the REFLECTED extent, not just the payload',
    /const UINT need = s3d_align256\(\(UINT\)nbytes > declBytes \? \(UINT\)nbytes : declBytes\);/.test(d3d)
    && /memset\(base \+ off, 0, need\);/.test(d3d)
    && /s3d_wait_slot\(c, fslot\);/.test(d3d));
  check('an undeclared block register is refused, never silently left unbound',
    /the current program's %s stage declares no cbuffer at b%d/.test(d3d)
    && /register b%d is outside the b%d\.\.b%d window this backend binds/.test(d3d)
    && !/D3D12 native uniform blocks are not implemented/.test(d3d));
  check('a declared block nothing uploaded binds the always-zero buffer, not the region of another draw',
    /c->blockSet\[st\]\[idx\] && bb != NULL && c->blockProg\[st\]\[idx\] == \(void\*\)live/.test(d3d)
    && /c->zeroBuf != NULL \? c->zeroBuf->GetGPUVirtualAddress\(\) : 0/.test(d3d));

  const d3dLf = d3d.replace(/\r\n/g, '\n');
  const bEndStart = d3dLf.indexOf('static void s3d_batch_end(S3DContext* c, int wait) {');
  const bEndBody = bEndStart >= 0 ? d3dLf.slice(bEndStart, d3dLf.indexOf('\n}\n', bEndStart)) : '';
  const exIdx = bEndBody.indexOf('c->queue->ExecuteCommandLists(1, lists);');
  const pBefore = bEndBody.indexOf('s3d_pace_before_submit(c);');
  const pAfter = bEndBody.indexOf('s3d_pace_after_submit(c);');
  check('s3d_batch_end paces the shared queue before and after ExecuteCommandLists',
    exIdx > 0 && pBefore > 0 && pBefore < exIdx && pAfter > exIdx);
  const pFnS = d3dLf.indexOf('static void s3d_pace_before_submit(S3DContext* c) {');
  const pFnA = d3dLf.indexOf('static void s3d_pace_after_submit(S3DContext* c) {');
  const pFnB = pFnA >= 0 ? pFnA + d3dLf.slice(pFnA).indexOf('static void s3d_batch_end') : 0;
  check('Stage3D queue pacing signals after submit and waits on the previous unwaited fence (bounded 2000 ms)',
    pFnS > 0 && pFnA > pFnS && pFnB > pFnA
    && d3dLf.slice(pFnS, pFnA).includes('WaitForSingleObjectEx(s_s3d_pace_event, 2000, FALSE)')
    && d3dLf.slice(pFnS, pFnA).includes('s_s3d_pace_fence->GetCompletedValue() < s_s3d_pace_unwaited')
    && !d3dLf.slice(pFnS, pFnA).includes('Signal(')
    && d3dLf.slice(pFnA, pFnB).includes('c->queue->Signal(s_s3d_pace_fence, ++s_s3d_pace_last_sig)'));
  check('s3d_free_texture unbinds native and classic texture slots on all contexts before free',
    /s3d_unbind_texture_everywhere\(t\);\n[\s\S]{0,320}free\(t\);/.test(d3dLf)
    && /for \(int st = 0; st < 2; st\+\+\) if \(c->nativeTex\[st\]\[i\] == t\) c->nativeTex\[st\]\[i\] = NULL;/.test(d3dLf)
    && /if \(c->nativeColors\[i\] == t\) c->nativeColors\[i\] = NULL;/.test(d3dLf)
    && /if \(c->nativeDepth == t\) c->nativeDepth = NULL;/.test(d3dLf)
    && /if \(c->rtDepths\[i\] == t\) c->rtDepths\[i\] = NULL;/.test(d3dLf));
  check('s3d_batch_end keeps the explicit wait=1 GPU drain (s3d_flush / readback contract)',
    bEndBody.includes('if (wait) s3d_wait_idle(c);'));
  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/d3d-glue', checkStage3dD3dGlue);

// Stage3D.requestContext3D(context3DRenderMode, profile) — the AIR contract for the two
// argument form, measured against adl 51.4.1 (temp/adlprof/run-all.js + run-modes.js on a
// descriptor whose <renderMode> lives inside <initialWindow>).
//
// Why a structural pin and not just examples/stage3d-profile.as: the example proves the
// behaviour of ONE call sequence, but what keeps breaking is the *contract* — the
// parameter existing at all, the two values being validated in AIR's order with AIR's
// words, and the reported profile staying honest. Any one of those regressing makes an
// AIR-legal app fail at runtime: Starling's profile ladder calls this with two arguments
// through Function.apply, so a missing parameter surfaces as #1063 inside its retry loop.
function checkStage3dRequestContextProfile(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const emitted = emittedLines();

  // 1. Two parameters, in AIR's order and with AIR's names.
  check('requestContext3D takes (renderMode, profile), not a single argument',
    emitted.includes('void Stage3D_requestContext3D(void* _this, char* renderMode, char* profile) {'));

  // 2. renderMode is validated BEFORE profile — adl reports the renderMode error for a
  //    call where both values are wrong. Comparing the two indices makes this a pin about
  //    ORDER rather than about the two checks merely existing.
  const iMode = emitted.indexOf('Parameter renderMode must be one of the accepted values.');
  const iProf = emitted.indexOf('Parameter profile must be one of the accepted values.');
  check('both arguments are validated synchronously with AIR\'s exact #2008 text',
    iMode > 0 && iProf > iMode
    && emitted.includes('if (renderMode == NULL || (strcmp(renderMode, "auto") && strcmp(renderMode, "software")))')
    && emitted.includes('as_throw(ArgumentError_new((char*)"Error #2008: Parameter renderMode must be one of the accepted values.", 2008));')
    && emitted.includes('as_throw(ArgumentError_new((char*)"Error #2008: Parameter profile must be one of the accepted values.", 2008));'));

  // 3. The accepted profile set is exactly AIR's seven rungs — no more, no less.
  const body = emitted.slice(emitted.indexOf('static bool as_s3d_profile_ok'),
                            emitted.indexOf('void Stage3D_requestContext3D'));
  const accepted = [...body.matchAll(/!strcmp\(p, "([^"]+)"\)/g)].map((m) => m[1]).sort();
  check('all seven Context3DProfile strings are accepted (enhanced included)',
    accepted.join(',') ===
      'baseline,baselineConstrained,baselineExtended,enhanced,standard,standardConstrained,standardExtended');
  check('a NULL profile is rejected instead of reaching strcmp',
    /if \(p == NULL\) return false;/.test(body));

  // 4. Validation precedes context creation, so a bad call leaves stage3D.context3D null
  //    — exactly what adl prints ("final context3D=null").
  const iCreate = emitted.indexOf('if (o->context3d == NULL) { o->context3d = Context3D_new();', iProf);
  check('validation precedes context creation (a bad argument leaves context3D null)',
    iProf > 0 && iCreate > iProf);

  // 5. The reported profile is the highest rung this build can honour, derived from the
  //    SAME backend query that enforces #3683 — never an echo of the request. AIR echoes
  //    because its D3D11/GL backends satisfy all seven rungs; Starling branches on the
  //    READ-BACK value (Painter.get_profile), so echoing "enhanced" would push it onto a
  //    4096-texture + double-buffered path on a backend that may not be able to serve it.
  const iProfile = emitted.indexOf('char* Context3D_get_profile');
  const profileBody = emitted.slice(iProfile, emitted.indexOf('Context3D_get_totalGPUMemory', iProfile));
  check('context3D.profile is derived from the backend ceiling, never echoed',
    iProfile > 0
    && profileBody.includes('as_s3d_max_texture_size() >= 4096 ? "baselineExtended" : "baseline"')
    && !profileBody.includes('return (char*)"baseline";'));
  // MRT（阶段四百五十四）：GPU 构建的声明升到 standard*，且与半浮点/MRT 能力门
  // 共用同一个 as_s3d_profile_standard()——承诺与限制不得漂移。
  check('MRT: GPU builds claim standard* from the same capability gate as half-float RT',
    profileBody.includes('if (as_s3d_profile_standard()) return (char*)(as_s3d_max_texture_size() >= 4096 ? "standard" : "standardConstrained");'));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/request-context-profile', checkStage3dRequestContextProfile);

// Texture-size validation. Every number and message below is a measurement against
// adl 51.4.1 (temp/adlprof/, PROBE_MODE=edge and PROBE_MODE=ign), not an inference
// from the docs:
//   createTexture      0/negative -> #3681, non-pow2 -> #3682, > ceiling -> #3683
//   createCubeTexture  0/negative -> #3681, non-pow2 -> #3682, > 1024 -> #3705
//   createRectangle*   0/negative -> #3681, no pow2 rule, > ceiling -> #3766
// The ceiling is 2048 at baseline and 4096 from baselineExtended up, and it is the
// same query the profile report is derived from, so the claim and the limit cannot
// drift apart.
//
// Context3D.ignoreResourceLimits (AIR 50.0+) lifts the CEILING paths only. Measured:
// #3681 and #3682 keep throwing with the flag on, and the beyond-ceiling failure
// changes from ArgumentError #3683/#3705/#3766 to Error #3684.
function checkStage3dTextureLimits(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const emitted = emittedLines();
  const i2d = emitted.indexOf('static void as_tex_check_2d');
  const body2d = emitted.slice(i2d, emitted.indexOf('static void as_tex_check_cube'));

  // 1. The ORDER of the checks is observable: a 4097 request reports "not a power of
  //    two", and 0 reports "size is zero". Pinning the relative indices makes this a
  //    statement about order, not about the three messages merely existing.
  const iZero = body2d.indexOf('Error #3681: Texture size is zero.');
  const iPow = body2d.indexOf('Error #3682: Texture size not a power of two.');
  const iBig = body2d.indexOf('Error #3683: Texture too big');
  check('#3681 (zero) before #3682 (pow2) before #3683 (ceiling)',
    i2d > 0 && iZero > 0 && iPow > iZero && iBig > iPow);

  // 2. The ceiling is the profile ceiling, not a hard-coded 2048/4096 decision made
  //    here: it must come from as_s3d_max_texture_size(), i.e. the backend.
  check('the 2D ceiling is derived from the backend query',
    body2d.includes('int m = as_tex_ceiling();')
    && emitted.includes('static int as_tex_ceiling(void) { return as_s3d_max_texture_size() >= 4096 ? 4096 : 2048; }'));

  // 3. Both legal ceilings exist with AIR's verbatim text. The message quotes the
  //    LIMIT, so a 4097 request still says "max is 4096x4096".
  check('both ceiling messages are AIR-verbatim (2048 and 4096 variants)',
    body2d.includes('"Error #3683: Texture too big (max is 2048x2048)."')
    && body2d.includes('"Error #3683: Texture too big (max is 4096x4096)."'));

  // 4. Cube maps do NOT scale with the profile: 1024 at every rung up to enhanced.
  const iCube = emitted.indexOf('static void as_tex_check_cube');
  const bodyCube = emitted.slice(iCube, emitted.indexOf('static void as_tex_check_rect'));
  check('cube maps stay capped at 1024 on every profile (#3705)',
    iCube > 0 && bodyCube.includes('if (size > 1024)')
    && bodyCube.includes('Error #3705: Cubemap texture too big (max is 1024x1024).')
    && !bodyCube.includes('as_tex_ceiling()'));

  // 5. RectangleTexture has no power-of-two rule — 4097 is "too big", not "not pow2".
  const iRect = emitted.indexOf('static void as_tex_check_rect');
  const bodyRect = emitted.slice(iRect, emitted.indexOf('Texture* Context3D_createTexture'));
  check('RectangleTexture has a ceiling but no power-of-two rule (#3766)',
    iRect > 0 && bodyRect.includes('Error #3766: RectangleTexture too big')
    && !bodyRect.includes('Error #3682')
    && bodyRect.includes('as_tex_ceiling()'));

  // 6. Each factory runs its validator before allocating anything, so a rejected call
  //    leaves no half-built texture behind (adl leaves context3D untouched too).
  const iCreate = emitted.indexOf('Texture* Context3D_createTexture');
  check('all three factories validate before allocating',
    iCreate > 0
    // Scoped to iCreate on purpose: Context3DNative_createTexture (E6) also allocates a
    // Texture* and appears earlier in emit.ts, so a bare indexOf would compare across
    // two different factories.
    && emitted.indexOf('as_tex_check_2d(ctx, width, height);') > iCreate
    && emitted.indexOf('as_tex_check_2d(ctx, width, height);') < emitted.indexOf('Texture* t = Texture_new();', iCreate)
    && emitted.indexOf('as_tex_check_cube(ctx->ignoreResourceLimits, size);') < emitted.indexOf('CubeTexture* t = CubeTexture_new();')
    && emitted.indexOf('as_tex_check_rect(ctx, width, height);') < emitted.indexOf('RectangleTexture* t = RectangleTexture_new();'));

  // 7. ignoreResourceLimits does not switch validation off: the zero and pow2 checks
  //    have to sit ABOVE the flag branch, and the flag must be the context field (a
  //    compile-time constant would let a caller's setter be ignored).
  check('zero/pow2 checks precede the ignoreResourceLimits branch',
    iZero > 0 && iPow > iZero
    && body2d.indexOf('ctx->ignoreResourceLimits') > iPow
    && bodyRect.indexOf('ctx->ignoreResourceLimits') > 0);

  // 8. With the flag set the CEILING does not move: AIR keeps enforcing the profile's
  //    2048/4096 after the bypass and only changes the error (#3683 -> #3684), measured
  //    at both rungs (temp/adlprof PROBE_MODE=ign). So the flag-on arm must compare
  //    against as_tex_ceiling(), NOT against as_s3d_max_texture_size(): allocating a
  //    16384x16384 "because the limit was lifted" would be more permissive than AIR on
  //    exactly the input its documentation warns about.
  const iFlag = body2d.indexOf('if (ctx != NULL && ctx->ignoreResourceLimits)');
  const ignore2d = body2d.slice(iFlag, body2d.indexOf('return;', iFlag));
  check('flag-on 2D ceiling stays the profile ceiling, only the error type changes',
    iFlag > 0 && ignore2d.includes('int m = as_tex_ceiling();')
    && ignore2d.includes('as_tex_alloc_failed();')
    && !ignore2d.includes('as_s3d_max_texture_size()'));

  // 9. #3684 is an Error (not an ArgumentError) with AIR's verbatim text, and it is
  //    the answer from all three validators once the flag is on.
  check('#3684 is an Error with AIR text, reachable from all three validators',
    emitted.includes('static void as_tex_alloc_failed(void) {')
    && emitted.includes('as_throw(Error_new((char*)"Error #3684: Texture creation failed. Internal error.", 3684));')
    && body2d.includes('as_tex_alloc_failed();')
    && bodyCube.includes('as_tex_alloc_failed();')
    && bodyRect.includes('as_tex_alloc_failed();'));

  // 10. Cube maps keep AIR's 1024 hard cap even with the flag (measured: cube(2048)
  //     still fails, only the error type changes), so the device query must NOT appear
  //     in the cube validator.
  check('cube keeps 1024 even with the flag, error type becomes #3684',
    bodyCube.includes('if (ignoreLimits) as_tex_alloc_failed();')
    && bodyCube.includes('else as_throw(ArgumentError_new((char*)"Error #3705')
    && !bodyCube.includes('as_s3d_max_texture_size()'));

  // 11. The no-backend fallback stays 4096 ON PURPOSE. AIR's software render mode is
  //     locked to baseline (requesting baselineExtended/enhanced answers #3702, and even
  //     the context it does hand out rejects 4096 with #3683 "max is 2048x2048"), so this
  //     is a documented divergence registered as enhancement E17 -- see display3d.md
  //     §9.14. Pinned here because "4096 looks like a typo next to AIR's 2048" is exactly
  //     the kind of line a future reader will want to "fix", and doing so would silently
  //     drop every no-backend build to baseline.
  //     Source is runtime.ts, not emittedLines(): emittedLines() scans emit.ts only, and
  //     this helper lives in the runtime preamble.
  const runtimeSrc = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const iMax = runtimeSrc.indexOf('static inline int as_s3d_max_texture_size(void) {');
  const bodyMax = runtimeSrc.slice(iMax, runtimeSrc.indexOf('static inline void* as_s3d_create_render_texture'));
  check('a build with no GPU backend answers 4096 on purpose (E17), a real backend is asked',
    iMax > 0
    && bodyMax.includes('#ifdef ASC_RENDER_STAGE3D')
    && bodyMax.includes('return s3d_max_texture_size();')
    && bodyMax.includes('return 4096;'));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/texture-size-limits', checkStage3dTextureLimits);
// uploadFromVector / uploadFromByteArray 的边界契约（阶段三百二十）。
//
// 这四个入口以前是「能拷多少拷多少，拷不到就静默返回」——与 AIR 抛 RangeError 相反，
// 且 startVertex/startIndex 为负时目标指针会走到缓冲区之前，即一次越界写（与
// BitmapData.setPixels 的越界读同族）。契约全部来自 adl 51.4.1 实测
// （temp/s3dupload/：89 条用例逐行对齐 + ChainProbe 的 mip 链）：
//
//   data == null                TypeError      #2007 "Parameter data must be non-null."
//   尺寸 / 下标越界              RangeError     #3669 "Bad input size."
//   miplevel 超出 mip 链         ArgumentError  #3674 "Miplevel too large."
//
// 两条容易写错、且注释里必须留下痕迹的语义：
//   * uploadFromVector 的源从 data[0] 读，startVertex/startIndex 只决定**写到哪**
//     （实测：只有 1 个顶点的 Vector，start=1/n=1 也能成功）；
//   * Vector 的长度对照 numVertices，不是 startVertex + numVertices（实测：
//     2 个元素的 Vector，start=1/count=2 成功）。
function checkStage3dUploadBounds(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const emitted = emittedLines();
  const body = (name: string, next: string): string => {
    const i = emitted.indexOf(name);
    if (i < 0) return '';
    const j = emitted.indexOf(next, i);
    return emitted.slice(i, j < 0 ? undefined : j);
  };

  // 1. 一套错误铸造器，三处文案与 errorID 必须逐字对齐 AIR。
  check('#2007 null-data helper carries AIR text and id',
    emitted.includes('static void as_s3d_null_data(void) {')
    && emitted.includes('as_throw(TypeError_new((char*)"Error #2007: Parameter data must be non-null.", 2007))'));
  check('#3669 bad-input helper carries AIR text and id',
    emitted.includes('static void as_s3d_bad_input(void) {')
    && emitted.includes('as_throw(RangeError_new((char*)"Error #3669: Bad input size.", 3669))'));
  check('#3674 mip-level helper carries AIR text and id',
    emitted.includes('static void as_s3d_mip_too_large(void) {')
    && emitted.includes('as_throw(ArgumentError_new((char*)"Error #3674: Miplevel too large.", 3674))'));

  // 2. 校验的是 createVertexBuffer3D/createIndexBuffer3D 给的尺寸，不是本次上传的
  //    长度 —— uploadFromByteArray 会把 numVertices/numIndices 覆盖成上传的那一段。
  const symbolsSrc = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  check('VertexBuffer3D keeps a separate capacity field',
    symbolsSrc.includes("['capacity', vbf({ kind: 'int' })]"));
  check('IndexBuffer3D keeps a separate capacity field',
    symbolsSrc.includes("['capacity', ibf({ kind: 'int' })]"));
  check('ctors zero the capacity',
    emitted.includes('o->numVertices = 0; o->capacity = 0;')
    && emitted.includes('o->numIndices = 0; o->capacity = 0;'));
  check('createVertexBuffer/createIndexBuffer record the capacity',
    emitted.includes('b->numVertices = numVertices; b->capacity = numVertices; b->data32PerVertex = data32PerVertex;')
    && emitted.includes('b->numIndices = numIndices; b->capacity = numIndices;'));

  // 3. 四个入口都必须先判 null（实测 null 优先于其它一切拒绝原因：null+mip=9 报 #2007）。
  const vbBa = body('void VertexBuffer3D_uploadFromByteArray(', 'void VertexBuffer3D_dispose(');
  const vbVec = body('void VertexBuffer3D_uploadFromVector(', 'void VertexBuffer3D_uploadFromByteArray(');
  const ibBa = body('void IndexBuffer3D_uploadFromByteArray(', 'CubeTexture_');
  const ibVec = body('void IndexBuffer3D_uploadFromVector(', 'void IndexBuffer3D_uploadFromByteArray(');
  const texBa = body('void Texture_uploadFromByteArray(', 'void Texture_uploadFromBitmapData(');
  const texHelper = body('static const uint32_t* as_tex_argb_from_byte_array(', 'void Texture_uploadFromByteArray(');

  for (const [label, b] of [
    ['VertexBuffer3D.uploadFromByteArray', vbBa],
    ['VertexBuffer3D.uploadFromVector', vbVec],
    ['IndexBuffer3D.uploadFromByteArray', ibBa],
    ['IndexBuffer3D.uploadFromVector', ibVec],
    ['Texture.uploadFromByteArray', texBa],
    ['as_tex_argb_from_byte_array', texHelper],
  ] as const) {
    check(`${label} rejects null data with #2007`, b.includes('as_s3d_null_data();'));
  }

  // 4. 尺寸校验：-1 / 越界 / 差一个字节都必须同一条 #3669，且不再有「截断到可用长度」。
  check('VB byte-array upload validates the offset, the capacity window and the byte count',
    vbBa.includes('off >= data->length') && vbBa.includes('as_s3d_bad_input();')
    && vbBa.includes('startVertex > o->capacity - numVertices')
    && vbBa.includes('numVertices * (long long)stride * 4LL > (long long)(data->length - off)'));
  check('IB byte-array upload validates the same three things at 2 bytes/index',
    ibBa.includes('off >= data->length')
    && ibBa.includes('startIndex > o->capacity - numIndices')
    && ibBa.includes('numIndices * 2LL > (long long)(data->length - off)'));
  check('no upload entry point silently clamps to the available bytes any more',
    !/maxCount/.test(emitted) && !emitted.includes('if (count > maxCount) count = maxCount;'));

  // 5. 源与目标是两件事：源自偏移/数组头部连续读，startVertex 只决定写到哪。
  //    「从 data[startVertex*stride] 读」既是越界读也是与 AIR 不符的形状。
  check('uploadFromByteArray reads the source contiguously from the offset',
    vbBa.includes('const unsigned char* src = (const unsigned char*)data->data + off;')
    && vbBa.includes('unsigned* out = dst + (size_t)startVertex * (size_t)stride;'));
  check('uploadFromVector reads the source from data[0], not data[startVertex*stride]',
    vbVec.includes('const double* src = data->data;')
    && !vbVec.includes('data->data + (size_t)startVertex * (size_t)stride')
    && ibVec.includes('o->data->data[startIndex + i] = data->data[i];'));
  check('uploadFromVector compares the VECTOR length with the count alone',
    vbVec.includes('(long long)numVertices * (long long)stride > (long long)data->length')
    && ibVec.includes('(long long)numIndices > (long long)data->length'));

  // 6. Texture：miplevel 是真实现的（旧代码把 level>0 直接报 unsupported），
  //    链长按 max(w,h)，级别尺寸决定字节数，超链 #3674。非 mipmapped 纹理照样接受
  //    level>0（实测），所以这守卫不能挂在 mips 标志上。
  check('Texture.uploadFromByteArray honours miplevel instead of reporting it unsupported',
    !emitted.includes('Texture.uploadFromByteArray (mip level > 0)')
    && texBa.includes('int dim = o->width > o->height ? o->width : o->height;')
    && texBa.includes('while (dim > 1) { dim >>= 1; nlv++; }')
    && texBa.includes('as_s3d_mip_too_large();'));
  check('the mip level dimensions drive the byte-count check',
    texBa.includes('int lw = o->width >> lv; if (lw < 1) lw = 1;')
    && texBa.includes('int lh = o->height >> lv; if (lh < 1) lh = 1;')
    && texBa.includes('as_tex_argb_from_byte_array(data, byteArrayOffset, lw, lh, o->format, &sw)'));
  check('a short ByteArray is #3669, not the old #2004 "parameters is invalid"',
    texHelper.includes('as_s3d_bad_input();')
    && !texHelper.includes('Error #2004'));
  // 目标字指针必须能安全解引用：非 4 字节对齐的偏移走逐字节装配（IB 实测接受 off=1，
  // 纹理同理），否则 uint32_t* 解引用是 UB。
  // 阶段三百五十一 把这一支拆成了 per-format 解码（565 四舍五入、4444 ×17、DXT），
  // 但 bgra 的原地快路径仍在，且仍带同样的两条守卫。
  check('the in-place texel fast path is guarded by alignment and host byte order',
    texHelper.includes('if (strcmp(format, "bgra") == 0) {')
    && texHelper.includes('if ((off & 3u) == 0u && as_host_little()) return (const uint32_t*)src;')
    && texHelper.includes('unsigned b0 = src[i*4], b1 = src[i*4+1], b2 = src[i*4+2], b3 = src[i*4+3];')
    && texHelper.includes('out[i] = (b3 << 24) | (b2 << 16) | (b1 << 8) | b0;'));

  // 7. data.endian 被刻意忽略：参考文档要求小端 ByteArray，adl 却接受 bigEndian 且
  //    按小端读 —— 尊重该标志会字节翻转 AIR 原样透传的数据。
  check('ByteArray.endian is deliberately ignored (AIR reads the bytes as little-endian)',
    !vbBa.includes('as_ba_little(') && !ibBa.includes('as_ba_little(')
    && vbBa.includes('if (as_host_little()) {') && ibBa.includes("(unsigned int)src[i*2+1] << 8"));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/upload-bounds', checkStage3dUploadBounds);


// clear() is not immediate in the Metal backend: it is recorded and attached as
// the loadAction of the NEXT draw's render pass. That is invisible for the
// ordinary "clear then draw" shape, but AIR also honours a clear that no draw
// follows -- and the shadow prepass is exactly that shape whenever the scene has
// a castShadow light and no castShadow mesh.
//
// Measured on asaot3d/apps/shadow-m13 (identical sources): the shadow map stayed
// at a fresh private texture's zeros, the packed [0,1] depth decoded as 0.0 =
// "nearer than any fragment", and the whole shadow frustum was judged occluded.
// Ground 11.8/255 on AOT against 31.8/255 on AIR for the same frame. Clearing to
// depth 1 (farthest) is what makes "nothing cast" mean "no shadow"; examples/
// stage347.as pins the behaviour end to end on a GPU, this pins the seam.
function checkStage3dPendingClear(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean) => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };
  const glue = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  const bodyOf = (sig: string): string => {
    const i = glue.indexOf(sig);
    if (i < 0) return '';
    const m = /\r?\n\}\r?\n/.exec(glue.slice(i));
    return m == null ? '' : glue.slice(i, i + m.index);
  };
  const body = bodyOf('static void s3d_apply_pending_clear(S3DContext* c) {');

  check('a zero-draw pass exists for a clear that no draw consumes', body !== '');
  check('the flags are consumed before any early return (no leak into a later pass)',
    /c->clearPending = 0; c->clearColor = 0; c->clearDepth = 0; c->clearStencil = 0;/.test(body)
    && body.indexOf('c->clearPending = 0;') < body.indexOf('if (c->queue == nil) return;'));
  check('all three faces are driven by their own flag',
    /loadAction = wantColor \? MTLLoadActionClear : MTLLoadActionLoad/.test(body)
    && /loadAction = wantDepth \? MTLLoadActionClear : MTLLoadActionLoad/.test(body)
    && /loadAction = wantStencil \? MTLLoadActionClear : MTLLoadActionLoad/.test(body));
  // The depth pick grew a multisample rung (a native offscreen pass clears the
  // companion, not the app-visible texture, see docs §6.10), so this asserts the
  // FIRST branch rather than the whole expression: the override's own depth is still
  // what an offscreen pass clears.
  check('an offscreen target and its own depth/stencil are the ones cleared',
    /c->renderOverride != nil \? c->renderOverride : c->target/.test(body)
    && /c->renderOverride != nil \? c->rtDepthStencil/.test(body));
  check('a multisampled on-screen pass resolves, or the visible surface keeps nothing',
    /MTLStoreActionMultisampleResolve/.test(body) && /c->msaaResolvePending = 0;/.test(body));
  check('it is flushed when the render target changes (before the next pass binds it)',
    /if \(\(id<MTLTexture>\)tex != c->renderOverride\) s3d_apply_pending_clear\(c\);/.test(glue));
  check('it is flushed at frame end for an offscreen target still bound',
    /if \(c->renderOverride != nil\) s3d_apply_pending_clear\(c\);/.test(glue));
  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/pending-clear-no-draw', checkStage3dPendingClear);

// `Context3D.drawToBitmapData` must never write outside the destination bitmap.
//
// This is the one defect in this file that cost a heap corruption rather than a
// wrong pixel: the loop walked the whole BACK BUFFER (960x600 in the m32 ocean)
// while indexing a destination-sized buffer (256x256), writing ~1.1 MB past the
// end. Nothing showed up at the readback itself -- the pixels that were read back
// were correct -- and the crash landed in Metal (`MTLResourceListAddResource`,
// "method cache corrupted") ONE FRAME LATER, which reads as a driver bug. It had
// been latent since the first readback probe, because every probe read back and
// then exited before the heap damage could be used.
function checkStage3dDrawToBitmapBounds(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean) => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const emitted = emittedLines();
  const i = emitted.indexOf('void Context3D_drawToBitmapData(');
  const body = i < 0 ? '' : emitted.slice(i, i + 2000);
  check('drawToBitmapData is emitted', body !== '');

  // 1. The copy dimensions are the intersection, measured against the bitmap.
  check('the copy width/height are clamped to the destination bitmap',
    /int cw = o->backBufferWidth < destination->width \? o->backBufferWidth : destination->width;/.test(body)
    && /int ch = o->backBufferHeight < destination->height \? o->backBufferHeight : destination->height;/.test(body));

  // 2. The destination index is destination-strided. The bug was exactly this:
  //    a back-buffer-strided `idx` reused as the destination offset.
  check('the destination is written with its own stride',
    /\[y \* destination->width \+ x\] =/.test(body));

  // 3. Both loops must walk the clamped counts -- a `y < o->backBufferHeight`
  //    loop with a clamped body would still leave the last rows unwritten, and a
  //    `y < o->backBufferHeight` loop with a destination index is the overflow.
  check('both loops walk the clamped counts, not the back buffer size',
    /for \(int y = 0; y < ch; y\+\+\)/.test(body) && /for \(int x = 0; x < cw; x\+\+\)/.test(body)
    && !/for \(int y = 0; y < o->backBufferHeight/.test(body));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/draw-to-bitmap-bounds', checkStage3dDrawToBitmapBounds);

// A depth-only texture must never reach Metal's stencil slot.
//
// Two independent failures came out of this, and both are silent:
//   * pipeline validation aborts the whole PSO with
//     "stencilAttachmentPixelFormat MTLPixelFormatDepth32Float is not stencil
//      renderable" (loud, but it kills the draw);
//   * worse, a pipeline that validates will still drop the DEPTH ATTACHMENT when
//     the pass puts a depth-only texture on the stencil slot too -- geometry then
//     renders with no depth testing at all and nothing reports anything.
// Both the PSO and every render pass therefore key the stencil slot off
// `MTLPixelFormatDepth32Float_Stencil8` (the one packed format the context uses
// for its own depth/stencil).
function checkStage3dDepthOnlyStencil(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean) => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };
  const glue = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');

  check('the pipeline descriptor nulls the stencil format for a depth-only format',
    /pd\.stencilAttachmentPixelFormat = \(dfmt == MTLPixelFormatDepth32Float_Stencil8\)/.test(glue)
    && /MTLPixelFormatInvalid/.test(glue));

  // Exactly two render-pass builders assign the stencil slot (s3d_apply_pending_clear
  // and the main s3d_pass); both must be guarded.
  const assigns = [...glue.matchAll(/rp\.stencilAttachment\.texture = ds;/g)];
  const guards = [...glue.matchAll(/if \(ds\.pixelFormat == MTLPixelFormatDepth32Float_Stencil8\) \{/g)];
  check('every stencil-attachment assignment is guarded by the packed-format test',
    assigns.length > 0 && guards.length >= assigns.length);

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/depth-only-stencil', checkStage3dDepthOnlyStencil);

// AGAL's `exp` and `log` are BASE 2, i.e. 2^x and log2(x) -- not the natural
// pair. Measured on adl 51.4.1 (temp/agalprobe/Exp.as, same source on adl and on
// the AOT build): exp(-1) reads back 0x7F = 0.498 = 2^-1 and log(2) reads back
// 0xFF = 1.0 = log2(2), on BOTH runtimes.
//
// That equality is why the mistake could hide: asaot3d's AGALRenderer folded a
// base change into its EnvBRDF constant (-9.28 * ln2 = -6.4324) and left a
// log2(e) factor out of FogExp2, and because both backends run the same AGAL the
// error was invisible in AOT/AIR comparison -- it only showed against three.js.
// The translator already emits exp2/log2; this group keeps it that way.
function checkStage3dAgalExpLogBase2(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean) => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');

  check('the opcode table still puts log at 0x0c and exp at 0x0d',
    /"mov","add","sub","mul","div","rcp","min","max","frc","sqt","rsq","pow","log","exp"/.test(runtime));
  check('the full-vector arm emits log2/exp2',
    /else if \(op == 0x0c\) sprintf\(rhs, "log2\(%s\)"/.test(runtime)
    && /else if \(op == 0x0d\) sprintf\(rhs, "exp2\(%s\)"/.test(runtime));
  check('the swizzled arm emits log2/exp2',
    /else if \(op == 0x0c\) sprintf\(rhs, "log2\(%s\.%c\)"/.test(runtime)
    && /else if \(op == 0x0d\) sprintf\(rhs, "exp2\(%s\.%c\)"/.test(runtime));
  check('neither opcode falls through to a natural exp/log spelling',
    !/sprintf\(rhs, "exp\(/.test(runtime) && !/sprintf\(rhs, "log\(/.test(runtime));

  // The example is the end-to-end half: 0.5, 0.0625, 1.0 and log2(1.5)=0.585
  // land on 127, 16, 255 and 149 of 255, far from the natural-exp answers
  // (94, 4, 177, 103).
  const ex = join(root, 'examples', 'stage348.as');
  let src = '';
  try { src = readFileSync(ex, 'utf8'); } catch { /* reported by the check below */ }
  check('examples/stage348.as pins the four discriminator values',
    src !== '' && /near8\(e1, 127\)/.test(src) && /near8\(e4, 16\)/.test(src)
    && /near8\(l2, 255\)/.test(src) && /near8\(l15, 149\)/.test(src));
  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/agal-exp-log-base2', checkStage3dAgalExpLogBase2);

// The six Context3DTextureFormat constants and the per-format rules (stage 348).
//
// A constant TABLE is the kind of thing no example can catch on its own: an app
// reads `Context3DTextureFormat.BGR_PACKED`, hands the string to createTexture and
// the resulting byte-per-texel stride silently changes. Ours had four deviations
// from AIR 51.4.1 -- a missing RGBA_HALF_FLOAT, an invented RGBA ("rgba", which
// AIR rejects with #2008), and BGR_PACKED/BGRA_PACKED missing their trailing
// 565/4444 -- all measured in temp/texfmt/README.md §1.
function checkStage3dTextureFormats(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const symbols = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const emitted = emittedLines();
  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const metal = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  const d3d = readFileSync(join(root, 'vendor', 'stage3d_d3d.cc'), 'utf8');
  const gl = readFileSync(join(root, 'vendor', 'stage3d_webgl.cc'), 'utf8');

  // 1. The table itself: exactly six constants, AIR's exact string values.
  const table = /constClass\('Context3DTextureFormat', \{([^}]*)\}\)/.exec(symbols)?.[1] ?? '';
  check('Context3DTextureFormat is the six AIR constants with AIR values',
    table.includes("BGRA: 'bgra'") && table.includes("BGR_PACKED: 'bgrPacked565'")
    && table.includes("BGRA_PACKED: 'bgraPacked4444'") && table.includes("COMPRESSED: 'compressed'")
    && table.includes("COMPRESSED_ALPHA: 'compressedAlpha'") && table.includes("RGBA_HALF_FLOAT: 'rgbaHalfFloat'"));
  check('there is no RGBA constant (AIR rejects the format string "rgba" with #2008)',
    !/\bRGBA:/.test(table));
  check('the known-format table rejects a bare "rgba"',
    /strcmp\(f, "bgra"\) == 0/.test(emitted) && !/strcmp\(f, "rgba"\) == 0/.test(emitted));

  // 2. Check ORDER, which is observable: format -> size -> per-format rules. A
  //    0x0 request with an unknown format reports #2008, not #3681, and a gated
  //    format (rgbaHalfFloat on baseline) is not asked about until the SIZE is legal
  //    -- measured, temp/texfmt/Gate.as: half 0x0 -> #3681, half 3x3 -> #3682,
  //    half 8192 -> #3683, only half 2x2 -> #3759.
  const create = emitted.slice(emitted.indexOf('Texture* Context3D_createTexture('));
  check('createTexture validates the format before the size',
    create.indexOf('as_tex_check_known_format(format);') >= 0
    && create.indexOf('as_tex_check_known_format(format);') < create.indexOf('as_tex_check_2d(ctx, width, height);'));
  check('createTexture runs the per-format rules after the size checks',
    create.indexOf('as_tex_check_2d(ctx, width, height);') < create.indexOf('as_tex_check_format_rules(format, width, height);'));
  check('the compressed minimum is #3745 with AIR\'s text',
    /Error #3745: Compressed texture size is too small\. The minimum size for compressed textures is 4x4\./.test(emitted));
  check('a profile-rejected format is #3759 with AIR\'s text',
    /Error #3759: The selected texture format is not valid in this profile\./.test(emitted));

  // 3. The profile claim and the #3759 gate must read ONE switch, or the app can
  //    create a format the profile it was told about does not allow.
  check('the profile getter and the half-float gate share as_s3d_profile_standard',
    /if \(as_s3d_profile_standard\(\)\) return \(char\*\)\(as_s3d_max_texture_size\(\) >= 4096 \? "standard" : "standardConstrained"\);/.test(emitted)
    && /as_tex_fmt_half\(format\) && !as_s3d_profile_standard\(\)/.test(emitted));

  // 4. Half float is a 16-bit channel everywhere, never narrowed on upload.
  check('rgbaHalfFloat uploads through the 16-bit seam',
    /as_s3d_texture_from_pixels_half\(o->ctx, o->width, o->height, hp\)/.test(emitted));
  check('render textures pass the format to the backend',
    /as_s3d_create_render_texture_fmt\(ctx->gpu, width, height, as_tex_fmt_half\(format\) \? 1 : 0\)/.test(emitted));
  check('the runtime declares the half upload and render-target seams',
    /extern void\* s3d_texture_from_pixels_half\(void\* ctx, int width, int height, const void\* rgba\)/.test(runtime)
    && /extern void\* s3d_create_render_texture_fmt\(void\* ctx, int width, int height, int isHalf\)/.test(runtime));

  // 5. Each backend keeps a half-float surface AND selects its pipeline on it:
  //    Metal/D3D12 bake the attachment format into the pipeline object, so a
  //    draw into RGBA16F on a pipeline built for BGRA8 is rejected outright.
  // (E6 阶段三百五十三) The key widened from `isHalf` to `fmtKey` + `ncolor` when float
  // render targets grew past RGBA16F: an RGBA32F draw used to hit the RGBA16F pipeline
  // (Metal then rejects the pass outright), and MRT needs the count in the key because
  // one BGRA8 attachment and two of them are different pipeline objects.
  check('Metal creates RGBA16F surfaces and keys the pipeline on the attachment format',
    /MTLPixelFormatRGBA16Float/.test(metal)
    && /c->bvars\[i\]\.fmtKey == fmtKey && c->bvars\[i\]\.ncolor == ncolor/.test(metal)
    && /c->bvars\[idx\]\.fmtKey = fmtKey;/.test(metal)
    && /c->bvars\[idx\]\.ncolor = ncolor;/.test(metal));
  // (E6/M5 阶段四百零六) The key widened again, from the half/8-bit boolean to the
  // target's FULL DXGI format: the native channel can create a render target in any
  // format (R32G32B32A32_FLOAT, R32_FLOAT...), and CreateGraphicsPipelineState fails
  // outright -- not warns -- when RTVFormats[0] disagrees with the bound view.
  check('D3D12 uses R16G16B16A16_FLOAT and keys the PSO on the target format',
    /DXGI_FORMAT_R16G16B16A16_FLOAT/.test(d3d)
    && /const int rtfFmt = \(tgt != NULL\) \? \(int\)tgt->format : 0;/.test(d3d)
    && /pd\.RTVFormats\[0\] = \(rtfFmt != 0\) \? \(DXGI_FORMAT\)rtfFmt : DXGI_FORMAT_B8G8R8A8_UNORM;/.test(d3d));
  check('WebGL creates GL_RGBA16F and narrows the readback',
    /GL_RGBA16F/.test(gl) && /s3d_readback_half/.test(gl));
  check('every backend exports the same three new entry points',
    [metal, d3d, gl].every((s) => s.includes('s3d_texture_from_pixels_half')
      && s.includes('s3d_create_render_texture_fmt') && s.includes('s3d_max_texture_memory')));

  // 6. ignoreResourceLimits does NOT raise a ceiling: AIR keeps enforcing the
  //    profile's after the bypass and only changes the error (#3683 -> #3684).
  const check2d = emitted.slice(emitted.indexOf('static void as_tex_check_2d'));
  const flagArm = check2d.slice(check2d.indexOf('ignoreResourceLimits'), check2d.indexOf('ignoreResourceLimits') + 200);
  check('the bypass arm still compares against as_tex_ceiling()',
    /int m = as_tex_ceiling\(\);/.test(flagArm) && /as_tex_alloc_failed\(\);/.test(flagArm));
  check('a single-allocation byte budget pre-check runs on every create path',
    (emitted.match(/as_tex_check_budget\(format, (width|size), (height|size)\);/g) ?? []).length >= 2
    && /if \(need > as_s3d_max_texture_memory\(\)\) as_tex_alloc_failed\(\);/.test(emitted));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/texture-formats', checkStage3dTextureFormats);

// AGAL4 vertex texture fetch ('tld' in a vertex program). Every expectation here
// is measured on adl 51.4.1 (temp/vtfprobe): the stage/version gates and their
// AIR numbers, the shared sampler unit space, and the three backend bindings that
// have to follow the vertex stage rather than the fragment one.
function checkStage3dVertexTexture(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const emitted = emittedLines();
  const metal = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  const d3d = readFileSync(join(root, 'vendor', 'stage3d_d3d.cc'), 'utf8');
  const gl = readFileSync(join(root, 'vendor', 'stage3d_webgl.cc'), 'utf8');

  // 1. Stage rules. AIR keeps two families apart: tex/kil/ddx/ddy are fragment
  //    only (#3622), tld is vertex only (#3803) and needs AGAL4 (#3805).
  check('a vertex program using tex/kil/ddx/ddy is refused with #3622',
    /if \(!isFragment && \(op == 0x28 \|\| op == 0x27 \|\| op == 0x1a \|\| op == 0x1b\)\)/.test(runtime)
    && /agal_validation_fail\(3622, reason, n \+ 1\)/.test(runtime));
  check('the #3622 reason names the opcode the way AIR does',
    /"Opcode %s only allowed in fragment programs"/.test(runtime));
  check('tld in a fragment program is refused with #3803',
    /if \(isFragment && op == 0x2e\) \{[\s\S]{0,200}?agal_validation_fail\(3803,/.test(runtime));
  check('tld below AGAL4 is refused with #3805 and AIR\u2019s wording (no token suffix)',
    /agal_validation_fail_plain\(3805, "Vertex Texture Fetch is supported in Agal version 4 and above\."\)/.test(runtime)
    && !/agal_validation_fail\(3805,/.test(runtime));

  // 2. Translation: the vertex entry point of every target has to declare the
  //    texture AND the sampler (Metal requires state for every [[sampler(N)]]).
  check('MSL vertex entry declares the texture for a vertex tld',
    /%s fs%d \[\[texture\(%d\)\]\]/.test(runtime));
  check('MSL vertex entry declares the sampler state for a vertex tld',
    /sampler smp%d \[\[sampler\(%d\)\]\]/.test(runtime));
  check('the MSL sampler/texture parameters are emitted for the vertex stage',
    /agal_is_used\(AGAL_FS, i\)\).*\[\[texture\(%d\)\]\]/.test(runtime));
  check('GLSL declares sampler uniforms for the vertex stage too (no isFragment gate)',
    !/if \(isFragment\) for \(int i = 0; i < 256; i\+\+\) if \(agal_is_used\(AGAL_FS/.test(runtime)
    && /uniform %s fs%d;/.test(runtime));
  check('the tld arm samples with an explicit LOD on all three targets',
    /sample\(smp%d, %s%s, level\(%d\.0\)\)/.test(runtime)
    && /SampleLevel\(smp%d, %s%s, %d\.0\)/.test(runtime)
    && /"textureLod"/.test(runtime));

  // 3. Backends. Metal keeps texture/sampler tables per STAGE, D3D12 gates them
  //    by root-parameter visibility, WebGL shares one unit space (nothing to do).
  check('Metal binds the vertex texture and sampler stages as well',
    /setVertexTexture:c->textures\[S3D_STAGE_VS\]\[i\] atIndex:i/.test(metal)
    && /setVertexSamplerState:smpV? atIndex:i/.test(metal));
  // 阶段四百七十八：ALL 表没有了。D3D12 拒绝 VERTEX-only 的 register 范围与
  // ALL-visible 的在同一 register 上重叠，所以 SRV 表按阶段拆成 p[2]/p[3]，AGAL 臂
  // 对两张绑同一个块（= Stage3D 的共享索引空间）；AGAL4 的顶点 tld 读的是
  // VERTEX-visible 的那张，仍然读得到。
  check('D3D12 splits the SRV table per stage and has no ALL table',
    !/p\[2\]\.ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;/.test(d3d)
    && !/p\[3\]\.ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;/.test(d3d)
    && /p\[2\]\.ShaderVisibility = D3D12_SHADER_VISIBILITY_VERTEX;/.test(d3d)
    && /p\[3\]\.ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;/.test(d3d));
  check('D3D12 binds the same block to both stages on the AGAL arm',
    /SetGraphicsRootDescriptorTable\(S3D_ROOT_SRV_VS, c->lastSrvTable\);/.test(d3d)
    && /SetGraphicsRootDescriptorTable\(S3D_ROOT_SRV_FS, c->lastSrvTable\);/.test(d3d)
    && /SetGraphicsRootDescriptorTable\(S3D_ROOT_SMP_VS, c->lastSmpTable\);/.test(d3d)
    && /SetGraphicsRootDescriptorTable\(S3D_ROOT_SMP_FS, c->lastSmpTable\);/.test(d3d));
  check('D3D12 gives the native channel its own per-stage texture and sampler blocks',
    /S3DTexture\* nativeTex\[2\]\[S3D_MAX_TEX\];/.test(d3d)
    && /SetGraphicsRootDescriptorTable\(S3D_ROOT_SRV_VS, c->lastNativeSrv\[0\]\);/.test(d3d)
    && /SetGraphicsRootDescriptorTable\(S3D_ROOT_SRV_FS, c->lastNativeSrv\[1\]\);/.test(d3d)
    && /SetGraphicsRootDescriptorTable\(S3D_ROOT_SMP_VS, c->lastNativeSmp\[0\]\);/.test(d3d)
    && /SetGraphicsRootDescriptorTable\(S3D_ROOT_SMP_FS, c->lastNativeSmp\[1\]\);/.test(d3d));
  // M38 (asaot3d): the D3D12 seam was still on AGAL’s eight texture registers while
  // Metal has always had 16, so ocean-m34’s water program (10 samplers) could not bind
  // its reflection (t8) or its shore map (t9): s3d_native_bind_texture refused, and
  // CreateGraphicsPipelineState then failed, so the pass drew nothing. The table is 16
  // now and the sampler heap keeps its 2048-descriptor budget by halving the state cache.
  check('D3D12 gives the native channel 16 texture units within the sampler-heap budget',
    /#define S3D_MAX_TEX 16/.test(d3d)
    && /#define S3D_MAX_SMPLCFG 64/.test(d3d)
    && /static_assert\(S3D_MAX_SMPLCFG \* 2 \* S3D_MAX_TEX <= 2048/.test(d3d)
    && /#define S3D_MAX_TEX 16/.test(metal));
  // 阶段四百七十九：非 BGRA8 的 mip 链。读回与上传的 stride 按 bpp 参数化（此前两处都
  // 硬编码 4 字节/像素，半浮点会按一半步长读写），filter 走浮点；BGRA8 的整数路径原样
  // 保留，因为现有示例量的就是它的截断舍入。
  check('D3D12 mip generation covers the non-BGRA8 formats in float',
    /static int s3d_mip_format\(DXGI_FORMAT f, int\* bpp, int\* kind, int\* comps\)/.test(d3d)
    && /case DXGI_FORMAT_R16G16B16A16_FLOAT:\r?\n\s*\*bpp = 8; \*kind = S3D_MIP_F16; \*comps = 4; return 1;/.test(d3d)
    && /static void s3d_generate_mips_generic\(S3DContext\* c, S3DTexture\* t, int bpp, int kind,/.test(d3d)
    && /acc\[ch\] \*= 0\.25f;/.test(d3d));
  check('D3D12 parameterises the readback and upload stride by bytes per pixel',
    /static int s3d_readback_into_bpp\(S3DContext\* c, S3DTexture\* src, uint8_t\* out, int bpp\)/.test(d3d)
    && /static int s3d_upload_region_bpp\(S3DContext\* c, S3DTexture\* t, int subres,/.test(d3d)
    && /const UINT rowPitch = s3d_align256\(\(UINT\)w \* \(UINT\)bpp\);/.test(d3d));
  // 8 位链不能被浮点改写：把 acc 换成 float 会移动它的舍入，现有示例量的就是那个舍入。
  check('D3D12 keeps the 8-bit BGRA8 mip path on its original integer accumulate',
    /uint32_t acc\[4\] = \{0, 0, 0, 0\};/.test(d3d)
    && /q\[0\] = \(uint8_t\)\(acc\[0\] \/ 4\);/.test(d3d));
  // 阶段四百七十九顺带修的根因：原生通道的 mipfilter 只比较 "nearest"/"linear"，而
  // Context3DMipFilter 的值是 "mipnone"/"mipnearest"/"miplinear" —— 任何 mip 过滤都被
  // 静默降级成 MIPNONE，D3D12 把它表达为 MaxLOD = 0，显式 textureLod 被 clamp 到 level 0。
  check('the native channel parses the Context3DMipFilter spellings',
    /strcmp\(mip, "mipnearest"\) == 0 \|\| strcmp\(mip, "nearest"\) == 0/.test(emitted)
    && /strcmp\(mip, "miplinear"\) == 0 \|\| strcmp\(mip, "linear"\) == 0/.test(emitted));

  check('D3D12 keeps the two per-stage cbuffers stage-specific',
    /p\[0\]\.ShaderVisibility = D3D12_SHADER_VISIBILITY_VERTEX;/.test(d3d)
    && /p\[1\]\.ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;/.test(d3d));
  check('WebGL keeps one shared unit space for both stages',
    /snprintf\(name, sizeof\(name\), "fs%d", i\);/.test(gl));

  // 4. Upload-time validation and the program cache. AIR throws from upload, and
  //    a re-upload into an already drawn Program3D must recompile.
  const upload = emitted.slice(emitted.indexOf('void Program3D_upload('));
  check('Program3D.upload validates the pair and throws AIR\u2019s numbered error',
    /as_agal_validate_pair\(/.test(upload) && /as_throw\(Error_new\(\(char\*\)as_agal_errmsg, as_agal_errid\)\);/.test(upload));
  check('a mismatched stage version is #3757 with AIR\u2019s wording',
    /Vertex and fragment program need to have the same version\./.test(runtime) && /as_agal_errid = 3757;/.test(runtime));
  check('the vertex program\u2019s sampler flags are decoded too (shared unit space)',
    /as_agal_sampler_flags\(\(const unsigned char\*\)o->vertexProgram->data/.test(upload));
  check('a re-upload invalidates the cached GPU program',
    /o->uploadSerial\+\+;/.test(upload)
    && /o->programGpuSerial != o->program->uploadSerial/.test(emitted));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/vertex-texture', checkStage3dVertexTexture);

// 阶段四百三十六: Stage3D 的上屏合成不再是**进程级单例**。
//
// 这条缺口在示例层抓不住：修复前两个 Context3D 各自渲染完全正常（后端一直是
// per-context 的 s3d_live[]），坏的只是「把哪张表面贴到哪个窗口」这一层，而 AS3 没有
// 回读窗口像素的 API —— 所以必须钉生成的 C 的形状。全部断言都读 emit.ts 的
// `this.line(...)` 产物（emit.ts 的注释里同时写着修复前/后的写法，直接搜源码会假阳）。
function checkStage3dMultiWindowSurface(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };

  const emitted = emittedLines();
  const symbols = readNorm(join(root, 'src', 'symbols.ts'));

  // 1. 进程级表面状态必须彻底消失。任何 ASC_stage3d_* 全局都会让「最后 present 的
  //    那张」重新变成全进程共享，即本阶段修的 bug 原样回来。
  check('no process-wide Stage3D composite state is left',
    !/ASC_stage3d_(?:lw|lh|tex|pixels|ready|serial)\b/.test(emitted));

  // 2. 表面挂在**窗口**上，且每个 Stage3D 视口一格（AIR 桌面 4 个，adl 实测
  //    stage3Ds.length==4）——不是进程级、也不是每窗单格。
  check('every window carries one Stage3D surface slot per viewport',
    /#define ASC_S3D_MAX_VIEWPORTS 4/.test(emitted)
    && /\} ASCS3DSlot;/.test(emitted)
    && /ASCS3DSlot s3d\[ASC_S3D_MAX_VIEWPORTS\];/.test(emitted));

  // 3. 窗口的帧序列在快照比较里带上「这一帧的表面序列」——否则 A 窗 present 后 B 窗
  //    会命中 present-skip，屏幕上停在 B 的旧表面。
  check('the Present-skip fingerprint includes the per-window surface serial',
    /w->render_s3d_serial == w->s3d_serial/.test(emitted)
    && /w->render_s3d_serial = w->s3d_serial;/.test(emitted));

  // 4. Context3D 有回指 Stage3D 的指针（这也是 present 能说出「我属于哪个窗口」的唯一链路：
  //    Context3D -> Stage3D -> Stage(`_owner`) -> 窗口号）。
  check('Context3D keeps a back-pointer to the Stage3D that created it',
    /\['_stage3d', c3f/.test(symbols)
    && /o->context3d->_stage3d = o; gc_write_barrier/.test(emitted));
  check('the back-pointer chain ends at the owning window id',
    /static int as_s3d_win_id\(Context3D\* o\)/.test(emitted)
    && /as_stage_window_id\(\(Stage\*\)o->_stage3d->_owner\)/.test(emitted));

  // 5. configureBackBuffer 的设备倍率取**所属窗口**的，不再读全局 ASC_win_scale。
  const cfg = emitted.slice(emitted.indexOf('void Context3D_configureBackBuffer('));
  const cfgBody = cfg.slice(0, cfg.indexOf('void Context3D_clear('));
  check('configureBackBuffer takes the device-pixel factor from the owning window',
    /as_s3d_scale_of\(o\)/.test(cfgBody) && !/ASC_win_scale/.test(cfgBody));

  // 6. back buffer 的**舞台坐标尺寸**记在 context 上（configureBackBuffer 常常早于窗口
  //    创建：脚本先 configure 再 showWindow，写窗口会静默丢掉尺寸，合成时是 0x0 ——
  //    主窗全白、副窗正常就是这么来的）。
  check('configureBackBuffer records the stage-unit size on the context',
    /o->bbLW = \(int\)width; o->bbLH = \(int\)height;/.test(cfgBody)
    && /\['bbLW', c3f/.test(symbols) && /\['bbLH', c3f/.test(symbols));

  // 7. present() 把这一帧交给**所属窗口**。
  const present = emitted.slice(emitted.indexOf('void Context3D_present('));
  check('present() publishes into the owning window only',
    /as_s3d_publish\(o, w, h\)/.test(present.slice(0, 800))
    && /ASCWin\* wn = ASC_w\(as_s3d_win_id\(o\)\);/.test(present));

  // 8. publish 用 context 上的舞台尺寸回填**所属视口槽**（修复 6 的时序问题）。
  check('publish() copies the stage-unit footprint from the context onto the viewport slot',
    /sl->lw = o->bbLW; sl->lh = o->bbLH;/.test(present));

  // 9/10/11. 合成器按**索引序**遍历本窗口全部视口（[0] 底 [3] 顶，adl 实测重叠区
  //     纯绿不混合），每格读对应 Stage3D.x/y、被 visible 门控、每帧重读。
  const composite = emitted.slice(emitted.indexOf('Stage3D* _s3 = as_vector_Stage3D_get(w->stage->stage3ds, _si);'));
  check('the compositor loops every viewport in index order (bottom to top)',
    /for \(int _si = 0; _si < ASC_S3D_MAX_VIEWPORTS; _si\+\+\)/.test(emitted)
    && /ASCS3DSlot\* _sl = &w->s3d\[_si\];/.test(emitted));
  check('the compositor re-reads x/y/visible from each viewport\u2019s Stage3D every frame',
    /_s3x = _s3->x; _s3y = _s3->y; _s3vis = _s3->visible \? 1 : 0;/.test(composite));
  check('the GPU composite draws each viewport surface at its Stage3D.x/y',
    /as_skia_gpu_draw_texture\(canvas, _sl->tex, _sl->w, _sl->h, _s3x, _s3y, \(double\)_sl->lw, \(double\)_sl->lh\);/.test(emitted));
  check('Stage3D.visible gates the composite on every backend',
    (emitted.match(/&& _s3vis\) \{/g) ?? []).length >= 3);

  // 12. Stage3D.x/y 的合法区间与 AIR 的报错（adl 51.4.1 实测：±8191 收、8192 抛 #2006，
  //     文案就是这一句）。
  check('Stage3D.x/y reject out-of-range values with AIR\u2019s ArgumentError #2006',
    /static void as_s3d_check_pos\(double v\)/.test(emitted)
    && /if \(!\(v >= -8191\.0 && v <= 8191\.0\)\)/.test(emitted)
    && /ArgumentError_new\(\(char\*\)"Error #2006: The supplied index is out of bounds\."/.test(emitted)
    && /as_s3d_check_pos\(value\); o->x = value;/.test(emitted)
    && /as_s3d_check_pos\(value\); o->y = value;/.test(emitted));

  // 13. 裁剪矩形用**这个 context** 的倍率，同样不能读窗口/全局。
  check('setScissorRectangle scales by this context\u2019s own back-buffer factor',
    /double sc = \(o->bbScale > 0\.0\) \? o->bbScale : 1\.0;/.test(emitted));

  // 14. 关窗要回收**每个视口**的回读缓冲（CPU 路径的 malloc），并把表面标成不可用。
  check('closing a window releases every viewport\u2019s Stage3D readback buffer',
    /for \(int _si = 0; _si < ASC_S3D_MAX_VIEWPORTS; _si\+\+\) \{ if \(w->s3d\[_si\]\.pixels != NULL\) \{ free\(w->s3d\[_si\]\.pixels\); w->s3d\[_si\]\.pixels = NULL; \} w->s3d\[_si\]\.tex = NULL; w->s3d\[_si\]\.ready = 0; \}/.test(emitted));

  // 15. 这块内存不是 GC 对象的（borrowed 后端纹理 / 窗口自己的 malloc），标了就崩。
  check('the Stage3D surface slots are not treated as GC roots',
    !/gc_mark[^;]*s3d\[/.test(emitted));

  // 16. stage3Ds 懒建 4 个视口（不是 1 个），各带 _index（= 表面槽 = 合成层）。
  check('Stage_get_stage3Ds lazily creates four indexed viewports',
    /for \(int _i = 0; _i < ASC_S3D_MAX_VIEWPORTS; _i\+\+\) \{ Stage3D\* _s3 = Stage3D_new\(\); _s3->_owner = s; _s3->_slot = _i;/.test(emitted)
    && /\['_slot', \{ type: \{ kind: 'int' \}/.test(symbols));

  // 17. publish/set_logical 按 Context3D 的 Stage3D._index 选槽（as_s3d_slot_of）。
  check('publish and configure route to the slot named by Stage3D._index',
    /static int as_s3d_slot_of\(Context3D\* o\)/.test(emitted)
    && /int i = o->_stage3d->_slot;/.test(emitted)
    && /ASCS3DSlot\* sl = &wn->s3d\[as_s3d_slot_of\(o\)\];/.test(emitted));

  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/multiwindow-surface', checkStage3dMultiWindowSurface);

// G-B（CutPilot 零拷贝轮）：VideoTexture 零拷贝接缝的源级钉。能力是平台门控的
// （D3D12 直采 Y/UV 双平面；Metal/WebGL 恒回 0 走上传路），examples/ 在 macOS 全量
// 回归里只能跑到 stub 分支 ⇒ 行为钉住在 CutPilot 套件（gb-fs 算术钉 / p3 / walk
// zc-parity maxDiff=0）；这里钉接缝契约本身：签名跨后端一致、bind 落地计数、
// borrowed 纹理不参与 device-lost 重建、上屏帧精确匹配、seek/play 时钟锚带基点。
function checkStage3dVideoZcSeam(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log('PASS  [stage3d] ' + label); }
    else { bad.push(label); console.log('FAIL  [stage3d] ' + label); }
  };
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const symbols = readNorm(join(root, 'src', 'symbols.ts'));
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));
  const vglue = readNorm(join(root, 'vendor', 'video_glue.c'));
  const vd3d = readNorm(join(root, 'vendor', 'video_d3d.cc'));

  check('runtime declares the s3d_bind_video extern with the shared signature',
    /extern int s3d_bind_video\(void\* ctx, int unit, int ns, void\*\* gpuY, void\*\* gpuUV,/.test(runtime));
  check('submit binds Y at unit and UV at unit+1 and counts the landing (binds++)',
    /as_s3d_bind_texture\(o->gpu, \$\{i \+ 1\}, vgpuUV, 0\)/.test(emit) && /vt->binds\+\+;/.test(emit));
  check('VideoTexture.binds is a public int field (app-side landing proof)',
    /\['binds', \{ type: \{ kind: 'int' \}, init: null, visibility: 'public', owner: 'VideoTexture'/.test(symbols));
  check('WebGL falls back to uploads', /int s3d_bind_video\([^{}]+\)\s*\{[^}]*return 0;/.test(webgl));
  check('Metal binds both planes of the presented frame',
    metal.includes('zc(ns, &planes[0], &planes[1]') &&
    metal.includes('s3d_bind_texture(c, unit + i, planes[i], 0)') &&
    vglue.includes('sk_video_mtl_latest(presented_img, y, uv'));
  // MAC 对齐：as_video_zc_latest 住 video_glue.c，无视频的 Stage3D 示例（s3d-mrt）不链它。
  // 必须 dlsym 查（weak_import 对现代 macOS ld 仍是未定义符号⇒链接失败），NULL 时上传回退。
  check('Metal zc symbol is dlsym-looked-up (non-video Stage3D links survive)',
    metal.includes('dlsym(RTLD_DEFAULT, "as_video_zc_latest")') &&
    metal.includes('AsVideoZcLatestFn zc = as_video_zc_latest_lookup();'));
  check('D3D12 borrowed textures skip device-lost revive (next bind re-borrows)',
    /if \(t->borrowed\) return 1;/.test(d3d) && /S3DTexture yT, uvT;/.test(d3d));
  check('zero-copy picks the PRESENTED frame slot, never the FIFO latest',
    /s->slots\[k\]\.img == presented_img/.test(vd3d) && /if \(pick < 0\) return 0;/.test(vd3d));
  check('the release callback clears slot->img (address reuse cannot fake a match)',
    /slot->img = nullptr;/.test(vd3d) || /slot->img = NULL;/.test(vd3d));
  check('seek anchors the media clock at the seek base (no frozen decode)',
    /v->clock0_ms = now_ms - seconds \* 1000\.0;/.test(vglue));
  check('play anchors the media clock at the current media position',
    /v->clock0_ms = now_ms - \(v->has_video \? v->frame_pts :/.test(vglue));
  check('in-advance seek re-anchor also carries the base',
    /v->clock0_ms = now_ms - v->seek_to \* 1000\.0;/.test(vglue));
  check('Windows name lookup needs dllexport on as_video_zc_latest',
    /AS_ZC_EXPORT/.test(vglue) && /__declspec\(dllexport\)/.test(vglue));
  console.log('     [stage3d] ' + ok + ' check(s) passed');
  return bad;
}

registerGroup('stage3d/video-zc-seam', checkStage3dVideoZcSeam);

// E 增强：解码游标顺帧接缝（stepFrame/frameTime）——导出顺帧路免逐帧 seek 的地基。
// 行为钉在 examples/video-headless.as（36 帧单调 + EOF + 墙钟无关）；这里钉源级契约：
// 暂停语义（游标模式未来帧全入队，逐帧不漏不跳）与无视频构建的同签名 stub。
registerGroup('video/decode-cursor', () => {
  const sym = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const emit = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const rt = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const glue = readFileSync(join(root, 'vendor', 'video_glue.c'), 'utf8');
  const out: string[] = [];
  const ck = (name: string, cond: boolean): void => { if (!cond) out.push(name); };
  ck('symbols stepFrame', sym.includes("['stepFrame', nsm({ kind: 'number' }, [])]"));
  ck('symbols frameTime getter', sym.includes("['frameTime', { returnType: { kind: 'number' }, params: [], owner: 'NetStream'"));
  ck('emit stepFrame thunk', emit.includes('double NetStream_stepFrame(void* _this)') && emit.includes('as_video_step(o->_ns_hv, as_skia_gr_context(), as_now_ms())'));
  ck('emit frameTime reads decoder', emit.includes('double NetStream_get_frameTime(void* _this)') && emit.includes('as_video_time(o->_ns_hv)'));
  ck('runtime extern', rt.includes('extern double as_video_step(int id, void* grctx, double now_ms);'));
  ck('runtime no-video stub', rt.includes('static double as_video_step(int id, void* grctx, double now_ms) { (void)id; (void)grctx; (void)now_ms; return -1.0; }'));
  ck('glue step pauses (cursor mode)', glue.includes('if (v->paused_at_ms == 0) as_video_set_paused(id, 1, now_ms);'));
  ck('glue step defined', glue.includes('double as_video_step(int id, void* grctx, double now_ms)'));
  ck('glue step EOF -1', glue.includes('if (v->qn == 0) return -1.0;'));
  ck('glue cursor mode queues all', glue.includes('if (!v->cursor_mode && pts <= now_s + 0.001)'));
  ck('glue step pops min pts (B-frame order)', glue.includes('if (v->qpts[i] < v->qpts[mi]) mi = i;'));
  ck('glue resume clears cursor mode', glue.includes('v->cursor_mode = 0;   // E:'));
  return out;
});

// MRT（阶段四百五十四 / v0.4.454）：setRenderToTexture 第 5 参 colorOutputIndex。
// 语义全部来自 adl 51.4.1 实测（temp/mrtprobe/air/oracle-*.txt）：范围检查先于
// profile 检查；≥2 slot 活跃时回 backbuffer 报 #3728；活跃 slot 数超过程序输出数
// ⇒ 整笔 draw 静默丢弃但 clear 仍生效。行为钉在 examples/s3d-mrt.as（D3D12 像素级）；
// 这里钉源级契约：错误门顺序/文案、三档翻译器 ocN 映射、三后端 skip 规则与能力门。
registerGroup('stage3d/mrt-attachments', () => {
  const sym = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  const emit = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  const rt = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  const d3d = readFileSync(join(root, 'vendor', 'stage3d_d3d.cc'), 'utf8');
  const mtl = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  const web = readFileSync(join(root, 'vendor', 'stage3d_webgl.cc'), 'utf8');
  const out: string[] = [];
  const ck = (name: string, cond: boolean): void => { if (!cond) out.push(name); };
  // 入口形状：AIR 的真实签名是第 5 参，不是独立的 setRenderTargets。
  ck('symbols: colorOutputIndex is the 5th param, default 0',
    sym.includes("{ name: 'colorOutputIndex', type: 'int', defaultValue: { kind: 'Num', value: 0, isInt: true }, isRest: false },"));
  // 错误门顺序：#3770 范围检查必须在 #3779 profile 检查之前（adl 实测）。
  const iSrt = emit.indexOf('void Context3D_setRenderToTexture');
  const srtBody = emit.slice(iSrt, emit.indexOf('void Context3D_setRenderToBackBuffer', iSrt));
  ck('emit: #3770 range gate precedes #3779 profile gate',
    srtBody.indexOf('Error #3770: ColorOutputIndex must be in the range [0..3].') > 0
    && srtBody.indexOf('Error #3770') < srtBody.indexOf('Error #3779'));
  ck('emit: #3779 fires only for index>0 on a non-standard build',
    srtBody.includes('colorOutputIndex > 0 && !as_s3d_profile_standard()'));
  ck('emit: routes through the per-slot seam',
    srtBody.includes('as_s3d_set_render_target_at(o->gpu, (tex2d != NULL) ? tex2d->gpu : NULL, enableDepthAndStencil ? 1 : 0, colorOutputIndex);'));
  const iBb = emit.indexOf('void Context3D_setRenderToBackBuffer');
  const bbBody = emit.slice(iBb, iBb + 2000);
  ck('emit: #3728 only when >=2 slots active (single slot may return to backbuffer)',
    bbBody.includes('if (as_s3d_rt_active_count(((Context3D*)_this)->gpu) > 1)')
    && bbBody.includes('Error #3728: When rendering to multiple textures slot 0 must be active. When rendering to the back buffer all render to texture slots must be disabled.'));
  // 能力单点门：profile 声明与 #3759/#3779 共用同一谓词。
  ck('runtime/emit: profile_standard = half-RT AND MRT capability',
    emit.includes('static bool as_s3d_profile_standard(void) {')
    && emit.includes('return as_s3d_supports_half_rt() != 0 && as_s3d_supports_mrt() != 0;'));
  ck('runtime: seam externs + non-Stage3D stubs exist',
    rt.includes('extern void s3d_set_render_target_at(void* ctx, void* tex, int enableDepthAndStencil, int colorIndex);')
    && rt.includes('extern int s3d_rt_active_count(void* ctx);')
    && rt.includes('extern int s3d_supports_mrt(void);')
    && rt.includes('extern int s3d_supports_half_rt(void);'));
  // 三档翻译器的 ocN 映射（MSL [[color(N)]] / GLSL location=N / HLSL SV_TargetN）。
  ck('translator: MSL FSOut carries [[color(N)]] for oc1..3',
    rt.includes('float4 color%d [[color(%d)]]'));
  ck('translator: GLSL emits layout(location = N) outs',
    rt.includes('layout(location = %d) out vec4 as_outColor%d;'));
  ck('translator: HLSL emits SV_TargetN members',
    rt.includes('float4 color%d : SV_Target%d;'));
  // 三后端：程序输出数反推 + AIR 的静默丢弃规则 + 能力声明。
  ck('d3d: ncolor parsed from SV_Target, skip rule after clear',
    d3d.includes('static int s3d_fs_ncolor(const char* src)')
    && d3d.includes('if (!c->nativeMode && c->rtCount > pr->ncolor) return 0;'));
  ck('d3d: PSO bakes attachment count + per-slot formats',
    d3d.includes('int nrt = c->nativeMode ? (c->nativeNColor > 0 ? c->nativeNColor : 1)')
    && d3d.includes('pd.RTVFormats[i] = (rtfFmts[i] != 0) ? (DXGI_FORMAT)rtfFmts[i] : DXGI_FORMAT_UNKNOWN;')
    && d3d.includes('c->list->OMSetRenderTargets(wn, rtvs, FALSE, NULL);'));
  ck('d3d: claims both capabilities',
    d3d.includes('int s3d_supports_mrt(void) { return 1; }')
    && d3d.includes('int s3d_supports_half_rt(void) { return 1; }'));
  ck('metal: ncolor travels with the program cache, skip applies pending clear first',
    mtl.includes('static int s3d_msl_ncolor(const char* src)')
    && mtl.includes('e->ncolor = c->agalNColor;')
    && mtl.includes('if (!c->nativeMode && c->rtCount > c->agalNColor) { s3d_apply_pending_clear(c); return 0; }'));
  ck('metal: claims both capabilities',
    mtl.includes('int s3d_supports_mrt(void) { return 1; }')
    && mtl.includes('int s3d_supports_half_rt(void) { return 1; }'));
  ck('webgl: combined FBO uses glDrawBuffers, skip rule after deferred clear',
    web.includes('glDrawBuffers(hi, bufs);')
    && web.includes('glDrawBuffers(c->overrideRt->ncolors, bufs);')
    && web.includes('if (!c->nativeMode && c->rtCount > c->agalNColor) return 0;'));
  ck('webgl: MRT core, half-RT gated on the extension actually enabled',
    web.includes('int s3d_supports_mrt(void) { return 1; }')
    && web.includes('int s3d_supports_half_rt(void) { return g_webgl_half_rt; }'));
  // 原生通道的 MRT：D3D12 不再拒绝多输出程序，且绑定整组附件。
  ck('d3d: native target set binds every attachment, upload accepts ncolor>1',
    d3d.includes('S3DTexture* nativeColors[8];')
    && d3d.includes('c->nativeColors[i] = (i < n) ? (S3DTexture*)colors[i] : NULL;')
    && d3d.includes('isNativeSet = (c->nativeMode && c->nativeNColor > 0 && c->nativeColors[0] != NULL)')
    && !d3d.includes('this backend binds one colour attachment'));
  // 程序输出数与目标数是两个量：三后端都各写各的，draw 门按原生通道的方向判。
  ck('metal/webgl/d3d: program output count is its own field',
    mtl.includes('int nativeProgNColor;') && mtl.includes('c->nativeProgNColor = ncolor;')
    && web.includes('int nativeProgNColor;') && web.includes('c->nativeProgNColor = ncolor;')
    && d3d.includes('int nativeProgNColor;') && d3d.includes('c->nativeProgNColor = ncolor;'));
  ck('metal/webgl/d3d: an output with no attachment drops the draw and says so',
    mtl.includes('if (c->nativeMode && c->nativeProgNColor > c->nativeNColor) {')
    && web.includes('if (c->nativeMode && c->nativeProgNColor > c->nativeNColor) {')
    && d3d.includes('if (c->nativeMode && c->nativeProgNColor > c->nativeNColor) {'));
  // Metal 的变体键必须带附件 1..7 的格式：PSO 烘的是全部附件，只带附件 0 会命中
  // 旧管线并被 Metal 拒掉整笔 draw。
  ck('metal: native variant key carries attachments 1..7',
    mtl.includes('unsigned int fmtRest[7];')
    && mtl.includes('for (int k = 1; k < 8; k++) fmtRest[k - 1] = (unsigned int)c->nativeColorFmt[k];')
    && mtl.includes('if (c->bvars[i].fmtRest[k] != fmtRest[k]) { sameRest = 0; break; }'));
  // 原生通道上限 8；AGAL 臂的 [0..3] 是 adl 51.4.1 实测的 AIR 语义，不得跟着抬。
  ck('emit: native setRenderTargets takes 8, AGAL keeps AIR range [0..3]',
    emit.includes('Context3DNative.setRenderTargets: at most 8 colour attachments')
    && emit.includes('Error #3770: ColorOutputIndex must be in the range [0..3].')
    && mtl.includes('id<MTLTexture> rtSlots[4];')
    && d3d.includes('S3DTexture* rtSlots[4];')
    && web.includes('GLuint rtSlots[4];'));
  return out;
});

// ---- the comment stripper every "must appear exactly N times" pin reads through ----
//
// A stripper that eats code turns those pins into vacuous ones without a word, and it
// did: a `/*` inside a `//` comment opened a block comment that ran to the next `*/`
// (409 lines of vendor/skia_glue.cc once Lottie added `const char* /*json*/`), so the
// kSrc count went red AND the two negative assertions beside it were blind to anything
// inside the hole. These cases pin the contract the pins depend on.
// ---- performance pins: the D3D12 hot-path fixes found by probing nyc-m36 / ocean-m34
// (阶段四百九十五). Each item replaced a per-pass or per-draw cost that was MEASURED
// with engine-side probes (timers in a copy of the generated C, ASC_FRAME_STATS for
// the result):
//   * a render-target switch called s3d_batch_end(c, 1) -- close, submit and WAIT the
//     open batch -- so a pass ping-pong paid a GPU round trip per pass (the ocean's
//     72 FFT passes a frame). s3d_bind_target already records the RT<->PSR
//     transitions in list order; only CPU readers/writers (readback, texture upload)
//     may retire a batch.
//   * D3DReflect + the native layout resolve ran on every native useProgram (54-64 us
//     per call); both are properties of the compiled program, so they live in
//     S3DNativeProg, reached once through S3DProg::native (c->nr), and the compile
//     fast path memoises the FNV hash by the caller's source pointers.
//   * generateMipmaps read the chain back to the CPU and paid one blocking submit per
//     level: 8 chains x 256x256 RGBA16F = 23-33 ms/frame on the ocean. Colour render
//     targets downsample on the GPU now (one fullscreen bilinear blit per level).
//   * every draw re-de-interleaved and re-uploaded every bound vertex stream (7.4 ms
//     per pass on nyc-m36). The backend keeps the de-interleaved GPU copy per
//     (VertexBuffer3D, binding, uploadSerial); a repeat bind is a rebind, not an upload.
export function checkStage3dPerfHotPaths(): string[] {
  const bad: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (!cond) bad.push(label); };
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const symbols = readNorm(join(root, 'src', 'symbols.ts'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));
  const bodyOf = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const j = src.indexOf('\n}', i + sig.length);
    return j < 0 ? src.slice(i) : src.slice(i, j + 2);
  };

  // 1. a render-target switch records the switch; it does not retire the batch.
  const rt = stripComments(bodyOf(d3d, 'void s3d_set_render_target(void* ctx, void* tex, int enableDepthAndStencil) {'));
  const rtAt = stripComments(bodyOf(d3d, 'void s3d_set_render_target_at(void* ctx, void* tex, int enableDepthAndStencil, int colorIndex) {'));
  ok(rt !== '' && !/s3d_batch_end\(/.test(rt) && !/s3d_wait_idle\(/.test(rt),
    's3d_set_render_target records the switch without retiring or waiting the open batch');
  ok(rtAt !== '' && !/s3d_batch_end\(/.test(rtAt),
    's3d_set_render_target_at records the switch without retiring the open batch');

  // 2. native reflection + layout are cached on the compiled program.
  const nuse = bodyOf(d3d, 'int s3d_native_use(void* ctx, const char* vs, const char* fs, int ncolor,');
  ok(/struct S3DNativeProg \{/.test(d3d) && /S3DNativeProg\* native;/.test(d3d)
    && nuse.includes('pr->native == NULL') && nuse.includes('pr->native = np;')
    && nuse.includes('c->nr = pr->native;') && nuse.includes('s3d_native_reflect_stage(np, pr->vs, 0)')
    && /np->resolved = 1;/.test(d3d),
    'the native reflection and layout resolve once per compiled program (S3DNativeProg)');
  ok(/e->srcVsPtr == vs_hlsl && e->srcFsPtr == fs_hlsl/.test(d3d),
    's3d_compile memoises the source hash by the caller-owned source pointers');

  // 3. GPU mip generation for colour render targets.
  const gm = bodyOf(d3d, 'void s3d_generate_mips(void* ctx, void* tex) {');
  const gmg = bodyOf(d3d, 'static int s3d_generate_mips_gpu(S3DContext* c, S3DTexture* t) {');
  ok(gmg !== '' && gmg.includes('DrawInstanced(3, 1, 0, 0)') && gmg.includes('s3d_run_immediate(c)')
    && /s3d_blit_ensure\(c, t->format\)/.test(gmg) && /static int s3d_blit_ensure\(/.test(d3d)
    && /S3D_BLIT_HLSL/.test(d3d),
    'colour render targets build their mip chain on the GPU (one fullscreen blit per level)');
  ok(gm.includes('s3d_generate_mips_gpu(c, t)'),
    's3d_generate_mips routes colour render targets through the GPU path');

  // 4. the per-(buffer, binding, serial) vertex stream cache.
  const bind = bodyOf(d3d, 'int s3d_bind_vertex_words(void* ctx, int stream, const void* key, unsigned serial,');
  ok(bind !== '' && /#define S3D_VBC_SLOTS (\d+)/.test(d3d) && Number(/#define S3D_VBC_SLOTS (\d+)/.exec(d3d)![1]) >= 1024
    && bind.includes('const unsigned home =') && bind.includes('for (unsigned k = 0; k < 16; k++)')
    && /c2->serial == serial/.test(bind) && bind.includes('s3d_defer_release(c, (IUnknown*)e->res)'),
    'the D3D12 stream cache probes linearly and keys on the buffer serial');
  ok(/c->vbc\[i\]\.pending/.test(d3d) && /free\(c->vbc\)/.test(d3d)
    && /c->vbc = \(S3DVBEntry\*\)calloc\(S3D_VBC_SLOTS/.test(d3d),
    "the stream cache follows the pool's submit/fence stamping and is freed at teardown");
  ok(emit.includes('as_s3d_bind_vertex_words(o->gpu, ${i}, (const void*)o->vb${i}, o->vb${i}->uploadSerial')
    && emit.includes("this.line('o->uploadSerial = ++as_vb_upload_serial;');")
    && !emit.includes('s3d_submit_scratch_get'),
    'the emitter binds streams through as_s3d_bind_vertex_words and bumps uploadSerial on upload');
  ok(/\['uploadSerial', vbf\(\{ kind: 'int' \}\)\]/.test(symbols),
    'VertexBuffer3D carries the uploadSerial field the emitter passes');
  ok(/extern int s3d_bind_vertex_words\(/.test(runtime) && /static inline int as_s3d_bind_vertex_words\(/.test(runtime),
    'runtime.ts declares the s3d_bind_vertex_words seam and its wrapper');
  ok(webgl.includes('int s3d_bind_vertex_words(void* ctx, int stream, const void* key, unsigned serial,')
    && webgl.includes('s3d_gl_stream_f32') && metal.includes('int s3d_bind_vertex_words(void* ctx, int stream, const void* key, unsigned serial,')
    && metal.includes('s3d_stream_upload_f32'),
    'the WebGL2 and Metal arms implement s3d_bind_vertex_words too (seam parity)');
  // 5. the index buffer cache (same key rules as the stream cache).
  const ibc = bodyOf(d3d, 'int s3d_bind_index_words(void* ctx, const void* key, unsigned serial,');
  ok(ibc !== '' && /#define S3D_IBC_SLOTS (\d+)/.test(d3d) && ibc.includes('c2->serial == serial')
    && ibc.includes('s3d_defer_release(c, (IUnknown*)e->res)') && /S3DIBEntry\* ibc;/.test(d3d)
    && /c->ibc\[i\]\.pending/.test(d3d) && /free\(c->ibc\)/.test(d3d),
    'the D3D12 index cache keys on buffer identity + serial, stamps pendings and frees at teardown');
  // 4b. batch-32 performance round: the stream/index caches keep a per-frame-slot
  // entry and wait on the EXACT fence of the submit that last read it (waiting for
  // the slot's latest fence let the CPU overwrite a mapped upload buffer the GPU
  // was still reading -> intermittent DEVICE_HUNG 0x887a0006). Never a full idle.
  ok(bind.includes('e->slot == (unsigned)c->slot') && bind.includes('c2->slot = (unsigned)c->slot')
    && bind.includes('SetEventOnCompletion(e->fence, c->fenceEvent)')
    && !/if \(reuse\) s3d_wait_idle\(c\);/.test(bind),
    'the D3D12 vertex cache reuses the frame-slot entry and waits on that submit\'s exact fence, not an idle');
  ok(ibc.includes('e->slot == (unsigned)c->slot') && ibc.includes('c2->slot = (unsigned)c->slot')
    && ibc.includes('SetEventOnCompletion(e->fence, c->fenceEvent)')
    && !/s3d_wait_idle\(c\); \/\* DIAG \*\//.test(d3d),
    'the D3D12 index cache waits on the exact stamped fence and no diagnostic idle remains');
  ok(/unsigned slot;\s*\/\/ frame-in-flight ring slot owning this upload buffer/.test(d3d)
    && /#define S3D_VBC_SLOTS (\d+)/.test(d3d) && Number(/#define S3D_VBC_SLOTS (\d+)/.exec(d3d)![1]) >= 8192
    && /#define S3D_IBC_SLOTS (\d+)/.test(d3d) && Number(/#define S3D_IBC_SLOTS (\d+)/.exec(d3d)![1]) >= 2048,
    'the vertex/index cache tables are sized for the whole-city bind set and ring entries');
  ok(bind.includes('if (words == NULL)') && bind.includes('c->streams[stream].buf = NULL;')
    && bind.includes('c->streams[stream].ub = -1;')
    && bind.includes('} else if (offset == 0 && stride == components) {') && bind.includes('memcpy(dst, &words[(size_t)sv'),
    'Stage3D unbind clears the bound stream; contiguous dynamic streams take the bulk-copy fast path');
  // 4c. O(1) native uniform lookup (varIdx) and the generated-C name -> slot cache.
  ok(/short varIdx\[2\]\[S3D_MAX_NRV\];/.test(d3d) && /memset\(np->varIdx, -1, sizeof np->varIdx\);/.test(d3d)
    && /const short vi = np->varIdx\[st\]\[slot\];/.test(d3d),
    'native uniform slot lookup goes through varIdx[stage][slot] with a linear fallback');
  ok(emit.includes('#define AS_SHADER_UCACHE_SIZE') && emit.includes('typedef struct { NativeProgram3D* p; int tag;')
    && emit.includes('static AsShaderUCacheEntry* as_shader_ucache_get')
    && emit.includes('as_shader_ucache_get(p, name, 0)') && emit.includes('as_shader_ucache_get(p, name, 1)')
    && emit.includes('o->uTag = ++_uTagNext;')
    && /\['uTag', \{ type: \{ kind: 'int' \}/.test(symbols),
    'NativeProgram3D carries a uTag and generated C caches uniform/texture name -> slot by (program, uTag, name)');
  ok(bodyOf(d3d, 'int s3d_upload_index(void* ctx, const uint32_t* data, int numIndices) {')
       .includes('if (s3d_env("ASC_S3D_DUMP")) {\n    unsigned mx = 0;\n    for (int q = 0; q < numIndices; q++) if (data[q] > mx) mx = data[q];'),
    's3d_upload_index scans the index array only for the ASC_S3D_DUMP debug print');
  ok(emit.includes('as_s3d_bind_index_words(o->gpu, (const void*)indexBuffer, indexBuffer->uploadSerial')
    && emit.includes("this.line('static unsigned as_ib_upload_serial = 0;');")
    && (emit.split("this.line('o->uploadSerial = ++as_ib_upload_serial;');").length - 1) === 2,
    'IndexBuffer3D carries uploadSerial, bumped by both upload methods; submit binds through the cache');
  ok(/\['uploadSerial', ibf\(\{ kind: 'int' \}\)\]/.test(symbols)
    && /extern int s3d_bind_index_words\(/.test(runtime)
    && /static inline int as_s3d_bind_index_words\(/.test(runtime),
    'IndexBuffer3D.uploadSerial is declared and runtime.ts wires as_s3d_bind_index_words');
  // 6. per-(w,h) render-override depth cache (nyc-m36 alternates a 2048x2048 shadow
  // target and a half-res reflection target: recreating the depth target per switch
  // cost 3.2-4.0 ms a frame before this).
  const srt = bodyOf(d3d, 'void s3d_set_render_target(void* ctx, void* tex, int enableDepthAndStencil) {');
  ok(srt !== '' && /#define S3D_RT_DEPTH_SLOTS (\d+)/.test(d3d)
    && srt.includes('for (int i = 0; i < c->nRtDepths; i++)')
    && srt.includes('c->rtDepthSize[i][0] == t->width && c->rtDepthSize[i][1] == t->height')
    && srt.includes('c->rtDepths[c->nRtDepths] = pick;')
    && srt.includes('s3d_free_texture(c, c->rtDepth);')
    && /for \(int i = 0; i < c->nRtDepths; i\+\+\) s3d_free_texture\(c, c->rtDepths\[i\]\);/.test(d3d),
    'the D3D12 render-override depth target is cached per (w,h), recycles the bound slot when full and frees every entry at teardown');
  ok(webgl.includes('int s3d_bind_index_words(void* ctx, const void* key, unsigned serial,')
    && metal.includes('int s3d_bind_index_words(void* ctx, const void* key, unsigned serial,'),
    'the WebGL2 and Metal arms implement s3d_bind_index_words too (seam parity)');
  // 7. bytes4 bounds: stride/offset count 32-bit WORDS and a bytes4 attribute is
  // ONE word (its four normalized bytes arrive as four float components). Testing
  // `offset + components` with components=4 rejected Starling's colour stream at
  // the end of the interleaved layout (position 2 + texCoords 2 + color 1: stride
  // 5, offset 4 -> 4+4 > 5): the bind returned 0 silently and the tinted program
  // lost its a2 attribute ("Vertex attribute a2(2) is missing from the vertex
  // descriptor", stage 508). All three arms share one rule.
  for (const [name, src] of [['stage3d_d3d.cc', d3d], ['stage3d_glue.mm', metal], ['stage3d_webgl.cc', webgl]] as const) {
    ok(/const int wordsNeeded = bytes4 \? 1 : components;\s*\n\s*if \(offset \+ wordsNeeded > stride\) return 0;/.test(src)
      && !/if \(bytes4\) components = 4;\s*\n\s*if \(offset \+ components > stride\) return 0;/.test(src),
      name + ': the bytes4 bind check must count words (bytes4 is one 32-bit word), not 4 components');
  }
  return bad;
}
registerGroup('stage3d/perf-hot-paths', checkStage3dPerfHotPaths);
// --------------------------------------------------------------------------
// E6 instancing (阶段 497): a vertex stream can advance once per INSTANCE
// (divisor) instead of once per vertex. The instance COUNT already existed
// (drawTrianglesInstanced -> s3d_set_instance_count); these pins hold the new
// per-stream step rate end to end: seam function in all three arms, the PSO key
// and input layout on D3D12, the Context3DNative methods and their runtime
// wrappers. Without the divisor a per-instance buffer is read per vertex and
// every instance collapses into the first row.
export function checkStage3dInstancing(): string[] {
  const bad: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (!cond) bad.push(label); };
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const symbols = readNorm(join(root, 'src', 'symbols.ts'));
  const bodyOf = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const j = src.indexOf('\n}', i + sig.length);
    return j < 0 ? src.slice(i) : src.slice(i, j + 2);
  };

  // 1. D3D12: per-stream divisor -> PER_INSTANCE_DATA in the input layout, folded
  //    into the PSO key, set through the seam, normalised to 1.
  const pso = stripComments(bodyOf(d3d, 'static ID3D12PipelineState* s3d_select_pso(S3DContext* c, S3DProg* pr) {'));
  ok(pso !== '' && pso.includes('if (c->streams[i].divisor > 0) divSig |= (1u << i);')
    && pso.includes('"|dv%02x"') && pso.includes('strcpy(sk + l, dv)'),
    's3d_select_pso folds the per-instance stream mask into the PSO key');
  ok(pso.includes('if (c->streams[i].divisor > 0) {')
    && pso.includes('D3D12_INPUT_CLASSIFICATION_PER_INSTANCE_DATA')
    && pso.includes('elems[nelem].InstanceDataStepRate = 1;'),
    'a stream with a divisor lands in the input layout as PER_INSTANCE_DATA step rate 1');
  ok(/int divisor;\s*\/\/|int divisor;/m.test(bodyOf(d3d, 'typedef struct {\n  ID3D12Resource* buf;     // UPLOAD heap'))
    && /\} S3DStream;/.test(d3d),
    'S3DStream carries the divisor field');
  const ddiv = stripComments(bodyOf(d3d, 'void s3d_set_vertex_divisor(void* ctx, int stream, int divisor) {'));
  ok(ddiv !== '' && ddiv.includes('stream >= S3D_MAX_STREAMS') && ddiv.includes('divisor > 0 ? 1 : 0'),
    'D3D12 s3d_set_vertex_divisor normalises the divisor to 0/1 and bounds-checks the stream');

  // 2. WebGL2 + Metal arms implement the same seam (parity).
  ok(/int divisor\[S3D_MAX_ATTR\];/.test(webgl)
    && webgl.includes('glVertexAttribDivisor((GLuint)i, (GLuint)(c->divisor[i] > 0 ? 1 : 0));')
    && webgl.includes('void s3d_set_vertex_divisor(void* ctx, int stream, int divisor) {'),
    'WebGL2 applies glVertexAttribDivisor per stream in s3d_draw');
  const mdiv = stripComments(bodyOf(metal, 'void s3d_set_vertex_divisor(void* ctx, int stream, int divisor) {'));
  ok(metal.includes('vd.layouts[bi].stepFunction = MTLVertexStepFunctionPerInstance;')
    && mdiv !== '' && !mdiv.includes('s3d_clear_variants(c)')
    && /s3d_vertex_sig\(/.test(metal) && /c->bvars\[i\]\.vertSig == vertSig/.test(metal)
    && metal.includes('c->bvars[0].vertSig = s3d_vertex_sig(c);'),
    'Metal builds PER_INSTANCE vertex layouts and keys pipeline variants on the divisor signature (no cache wipe)');

  // 3. AS side: Context3DNative methods, the emitted C bodies and the class table.
  ok(emit.includes("this.line('void Context3DNative_setVertexDivisor(void* _this, int index, int divisor) {');")
    && emit.includes("this.line('as_s3d_set_vertex_divisor(self->context->gpu, index, divisor);');"),
    'Context3DNative_setVertexDivisor forwards to as_s3d_set_vertex_divisor');
  ok(emit.includes("this.line('void Context3DNative_drawTrianglesInstanced(void* _this, NativeProgram3D* p, IndexBuffer3D* indexBuffer, int firstIndex, int numTriangles, int numInstances) {');")
    && emit.includes("this.line('Context3D_submit_ex(self->context, indexBuffer, numTriangles, numInstances, 1);');"),
    'Context3DNative_drawTrianglesInstanced submits through Context3D_submit_ex with numInstances');
  ok(/extern void s3d_set_vertex_divisor\(void\* ctx, int stream, int divisor\);/.test(runtime)
    && /static inline void as_s3d_set_vertex_divisor\(void\* ctx, int stream, int divisor\) \{/.test(runtime),
    'runtime.ts declares s3d_set_vertex_divisor and its wrapper');
  ok(/\['drawTrianglesInstanced', im\(\{ kind: 'void' \}, \[p\('program', 'NativeProgram3D'\).*p\('numInstances', 'int'/.test(symbols)
    && /\['setVertexDivisor', im\(\{ kind: 'void' \}, \[p\('index', 'int'\), p\('divisor', 'int'\)\]\)\],/.test(symbols),
    'symbols.ts registers drawTrianglesInstanced and setVertexDivisor on Context3DNative');
  return bad;
}
registerGroup('stage3d/instancing', checkStage3dInstancing);

// --------------------------------------------------------------------------
// The D3D12 content-keyed stage compile cache (阶段 497). s3d_compile caches by
// the caller's program IDENTITY; the native channel owns one program per
// material per renderer, so the same 10.9 KB fragment text was compiled 47 times
// at ~55 ms each (2.6 s of nyc-m36 startup). The stage compiler output depends
// only on (text, entry, profile), so fxc blobs are cached by content.
export function checkStage3dStageCompileCache(): string[] {
  const bad: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (!cond) bad.push(label); };
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));
  const stage = stripComments(d3d.slice(d3d.indexOf('static int s3d_compile_stage('),
    d3d.indexOf('int s3d_compile(void* ctx, void* key, const char* vs_hlsl, const char* fs_hlsl,')));

  ok(/#define S3D_STAGE_CACHE (\d+)/.test(d3d) && Number(/#define S3D_STAGE_CACHE (\d+)/.exec(d3d)![1]) >= 16
    && /S3DStageCacheEntry stageCache\[S3D_STAGE_CACHE\];/.test(d3d)
    && /int stageCacheN;/.test(d3d),
    'the D3D12 context carries a content-keyed stage cache table');
  ok(stage.includes('static int s3d_compile_stage(S3DContext* c, const char* src,')
    && stage.includes('c->stageCache[i].hash != h || c->stageCache[i].ps != isPs')
    && stage.includes('hit->AddRef();') && stage.includes('blob->AddRef();')
    && stage.indexOf('hit->AddRef();') < stage.indexOf('D3DCompile('),
    'a repeat compile is served before D3DCompile and the cache holds its own reference');
  ok(d3d.includes('if (!s3d_compile_stage(c, vs_hlsl, "vs_main", "vs_5_1", &pr->vs, errbuf, errbuf_size)) {')
    && d3d.includes('if (!s3d_compile_stage(c, fs_hlsl, "fs_main", "ps_5_1", &pr->ps, errbuf, errbuf_size)) {'),
    'both program stages go through the cache (per-stage key includes vs/ps)');
  ok(/for \(int i = 0; i < c->stageCacheN; i\+\+\) if \(c->stageCache\[i\]\.blob\) c->stageCache\[i\]\.blob->Release\(\);/.test(d3d),
    's3d_destroy releases the cached blobs');
  return bad;
}
registerGroup('stage3d/stage-compile-cache', checkStage3dStageCompileCache);

export function checkCommentStripper(): string[] {
  const bad: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (!cond) bad.push(label); };

  // A `/*` inside a line comment must not open a block comment.
  const hole = stripComments([
    '// decode *width/*height receive',
    'int kept_one;',
    '/* a real block comment */',
    'int kept_two;',
  ].join('\n'));
  ok(/int kept_one;/.test(hole) && /int kept_two;/.test(hole),
    'a /* inside a // comment must not swallow the code after it');
  ok(!/decode/.test(hole), 'the line comment itself must be gone');

  // A `//` inside a string literal is not a comment.
  const url = stripComments('const char* u = "http://example.com/a"; int kept_three;');
  ok(/http:\/\/example\.com\/a/.test(url) && /int kept_three;/.test(url),
    'a // inside a string literal must not cut the line');

  // An escaped quote must not end the string early.
  const esc = stripComments('const char* s = "a\\"b // not a comment"; int kept_four;');
  ok(/int kept_four;/.test(esc), 'an escaped quote must not end the string literal');

  // Line structure survives, so `\n`-anchored regexes and line numbers still mean the
  // same thing after stripping.
  const before = 'int a;\n/* one\ntwo\nthree */\nint b;';
  const after = stripComments(before);
  ok(after.split('\n').length === before.split('\n').length,
    'stripping must keep the line count (a block comment keeps its newlines)');

  // ...and the TypeScript variant used for src/runtime.ts closes the same hazard.
  const ts = stripTsComments('// *outx/*outy answer\nint kept_five;');
  ok(/int kept_five;/.test(ts), 'stripTsComments must strip line comments before block comments');
  return bad;
}

registerGroup('stage3d/comment-stripper', checkCommentStripper);

// Stage 502: the WebGL2 arm's stream/index cache. The D3D12 arm has carried one since
// its VB cache; this arm used to de-interleave and re-upload every stream on every
// draw. Measured on the web build of apps/nyc-m36 after the program pool was raised:
// 36% of the frame in __memcpy inside s3d_bind_vertex_words, 12% in glBufferData (141k
// glBufferData per ~10 s against ~24k draws), 37 fps. With the cache: 60 fps.
//
// What must not come back: the uncached per-draw upload behind a `(void)key` cast, a
// cache entry that does not key on the content serial (a re-uploaded buffer would read
// stale bytes), or cached buffers that the uncached path's scratch upload overwrites.
function checkStage3dWebglStreamCache(): string[] {
  const bad: string[] = [];
  let ok = 0;
  const check = (label: string, cond: boolean): void => {
    if (cond) { ok++; console.log(`PASS  [stage3d] ${label}`); }
    else { bad.push(label); console.log(`FAIL  [stage3d] ${label}`); }
  };
  const webgl = readFileSync(join(root, 'vendor', 'stage3d_webgl.cc'), 'utf8').replace(/\r\n/g, '\n');
  const body = (name: string): string => {
    const i = webgl.indexOf(`int ${name}(void* ctx`);
    return i < 0 ? '' : webgl.slice(i, webgl.indexOf('\n}', i) + 2);
  };
  const vb = body('s3d_bind_vertex_words');
  const ib = body('s3d_bind_index_words');
  check('both bind seams exist', vb.length > 0 && ib.length > 0);
  check('the stream bind no longer discards the cache key',
    !/\(void\)key;/.test(vb) && /#define S3D_VBC_SLOTS \d+/.test(webgl) && /S3DWebVbc/.test(webgl));
  check('the stream bind keys on identity + binding signature + content serial',
    /e2->key == key/.test(vb) && /e2->serial == serial/.test(vb) && /e2->stride == stride/.test(vb));
  check('a serial change re-uploads into the same buffer (a dynamic stream does not leak slots)',
    /e = e2;\s*\/\/ same binding, new contents/.test(vb));
  check('the index bind is cached too',
    !/\(void\)key;/.test(ib) && /#define S3D_IBC_SLOTS \d+/.test(webgl) && /S3DWebIbc/.test(webgl)
    && /e2->serial == serial/.test(ib));
  check('uncached uploads go to their own scratch buffers, not into c->vbo[] / c->ibo',
    /c->vboScratch\[stream\]/.test(webgl) && /c->iboScratch/.test(webgl)
    && !/glBindBuffer\(GL_ARRAY_BUFFER, c->vbo\[stream\]\)/.test(webgl)
    && /c->vbo\[stream\] = c->vboScratch\[stream\];/.test(webgl)
    && /c->ibo = c->iboScratch;/.test(webgl));
  check('teardown frees the scratch buffers and every cached GL buffer',
    /glDeleteBuffers\(1, &c->vboScratch\[i\]\)/.test(webgl)
    && /glDeleteBuffers\(1, &c->iboScratch\)/.test(webgl)
    && /glDeleteBuffers\(1, &c->vbc\[i\]\.vbo\)/.test(webgl)
    && /glDeleteBuffers\(1, &c->ibc\[i\]\.ibo\)/.test(webgl));
  // Metal carries the same cache (stage 509 closed the gap this test used to record).
  // Measured on apps/nyc-m36 macOS/Metal: 39% of the main thread was in
  // s3d_bind_vertex_words (de-interleave + newBufferWithBytes per draw) at 40 fps
  // once the program pool and divisor-keyed variants were fixed; with the cache 58 fps.
  const metal = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  check('the Metal arm carries the same stream/index cache keyed on the content serial',
    /#define S3D_VBC_SLOTS \d+/.test(metal) && /typedef struct S3DVBCEntry/.test(metal)
    && !/\(void\)key; \(void\)serial;   \/\/ no caching on this arm/.test(metal)
    && /e->key == key/.test(metal) && /e->serial == serial/.test(metal)
    && /#define S3D_IBC_SLOTS \d+/.test(metal) && /typedef struct S3DIBCEntry/.test(metal)
    && /for \(int i = 0; i < S3D_VBC_SLOTS; i\+\+\) if \(c->vbc\[i\]\.buf != nil\)/.test(metal)
    && /c->streams\[stream\]\.fromCache = 1;/.test(metal));
  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
}

registerGroup('stage3d/webgl-stream-cache', checkStage3dWebglStreamCache);

// --------------------------------------------------------------------------
// Stage 510: WebGL2 native hot path. The web build of nyc-m36 went 1.8 -> 60 fps
// (vsync-capped) after these four fixes: per-program native layout tables, the
// pointer compile fast path, the offscreen FBO cache, and the renderer's typed
// uniform plan on the asaot3d side (pinned there / by verify-web, not here).
registerGroup('stage3d/webgl-native-hotpath', () => {
  const bad: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (!cond) bad.push(label); };
  const webgl = readFileSync(join(root, 'vendor', 'stage3d_webgl.cc'), 'utf8');
  const bodyOf = (src: string, sig: string): string => {
    const i = src.indexOf(sig);
    if (i < 0) return '';
    const j = src.indexOf('\n}', i + sig.length);
    return j < 0 ? src.slice(i) : src.slice(i, j + 2);
  };
  // 1. compile pointer fast path (ported from the Metal arm): the slot stores the
  //    translated source pointers, and the cache probe runs before the FNV hash.
  ok(/const char\* srcVs;/.test(webgl) && /const char\* srcFs;/.test(webgl)
    && /const char\* progVs;/.test(webgl) && /const char\* progFs;/.test(webgl)
    && webgl.includes('vs_glsl == c->progs[cached].srcVs && fs_glsl == c->progs[cached].srcFs')
    && webgl.includes('e->srcVs = c->progVs;') && webgl.includes('c->progVs = e->srcVs;'),
    'the web program cache stores the translated source pointers and a switch is a pointer hit');
  const comp = bodyOf(webgl, 'int s3d_compile(void* ctx, void* key, const char* vs_glsl, const char* fs_glsl, char* errbuf, int errbuf_size) {');
  const ptr = comp.indexOf('vs_glsl == c->progs[cached].srcVs');
  const hash = comp.indexOf('s3d_src_hash(vs_glsl, fs_glsl)');
  ok(ptr > 0 && hash > ptr,
    'the WebGL pointer cache probe runs BEFORE the source hash');
  // 2. per-program native layout tables: resolved once per program, carried with
  //    the cache slot, and replayed on a switch instead of glGetUniformLocation.
  ok(/int nLoc\[2\]\[S3D_MAX_NATIVE_UNIFORM\];/.test(webgl)
    && /int nBlockIndex\[2\]\[S3D_MAX_NATIVE_BLOCK\];/.test(webgl)
    && /int nLayoutValid;/.test(webgl)
    && /if \(c->nativeLayoutValid && c->nativeLayoutProg == c->prog && c->nativeLayoutHash == h\) return;/.test(webgl)
    && webgl.includes('e->nLayoutValid = 1;') && webgl.includes('c->nativeLayoutValid = 1;'),
    'native GL uniform locations are cached per program in S3DProgramCache and replayed on a switch');
  const stash = bodyOf(webgl, 'static void s3d_prog_stash(S3DContext* c) {');
  const load = bodyOf(webgl, 'static void s3d_prog_load(S3DContext* c, int idx) {');
  ok(stash.includes('memcpy(e->nLoc, c->nativeLoc, sizeof(e->nLoc));')
    && load.includes('memcpy(c->nativeLoc, e->nLoc, sizeof(e->nLoc));')
    && webgl.includes('c->nativeLayoutValid = 0;'),
    'stash/load carry the per-program layout tables and a recompile invalidates them');
  // 3. offscreen FBO cache: no per-switch glCheckFramebufferStatus sync.
  ok(/#define S3D_RT_CACHE 8/.test(webgl) && /S3DRt\* rtCache\[S3D_RT_CACHE\];/.test(webgl)
    && /c->rtCache\[c->rtCacheN\+\+\] = rt;/.test(webgl)
    && /for \(int i = 0; i < c->rtCacheN; i\+\+\) s3d_rt_discard\(c->rtCache\[i\]\);/.test(webgl),
    'the web render-override FBOs are cached per (slots,w,h,isHalf) and freed at destroy');
  const rt = bodyOf(webgl, 'void s3d_set_render_target_at(void* ctx, void* tex, int enableDepthAndStencil, int colorIndex) {');
  const miss = rt.indexOf('S3DRt* rt = s3d_rt_for');
  const check = rt.indexOf('GLenum st = glCheckFramebufferStatus', miss);
  ok(miss > 0 && check > miss && rt.includes('r->ncolors != hi || r->width != w || r->height != h || r->isHalf != isHalf'),
    'set_render_target_at reuses a cached FBO and only checks completeness when creating a new one');
  ok(webgl.includes('if (c->overrideRt == r) c->overrideRt = NULL;') && webgl.includes('s3d_rt_discard(r);'),
    'destroying a render texture drops every FBO cache entry that referenced it');
  console.log(`     [stage3d] ${ok} check(s) passed`);
  return bad;
});