// Unit checks: E6 native shader passthrough (--features native-shader).
//
// The example suite runs `examples/native-shader-probe.as`, which pins the RUNTIME
// half of the channel (translation, reflection, the error surface). What an example
// cannot assert is the GATE: that a default build has no such class at all. That is
// the property the whole design rests on -- the absence is what makes
// `getDefinitionByName` answer #1065 the way adl does -- so it is pinned here.
//
//   node --test --test-name-pattern='native-shader/' test/unit/*.ts

import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { parse } from '../../src/parser.ts';
import { generateC } from '../../src/codegen.ts';
import { RUNTIME_PREAMBLE } from '../../src/runtime.ts';
import { knownFeatures, validateFeatures, applyFeatureDeps, defaultBuildConfig } from '../../src/build.ts';
import { registerGroup, dir, root, readNorm } from '../harness.ts';

// A program that names the gated class in TYPE position. AS3 answers that at compile
// time (#1046), which is why the default build must refuse it rather than emit a
// reference to a struct it never declared.
const SRC_TYPED = `
package {
  import flash.display3D.Context3DNative;
  public class Probe {
    public function Probe() { var n:Context3DNative = null; }
  }
}
`;

export function checkNativeShader(): string[] {
  const fails: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (!cond) fails.push(label); };

  // ---- the gate exists and is spelled the same everywhere ----
  ok(knownFeatures().includes('native-shader'), 'native-shader must be a known feature');
  // BOTH targets carry the channel, for two different reasons: native cross-compiles
  // GLSL ES 3.00 to MSL/HLSL with the vendored glslang + SPIRV-Cross pair, while WebGL2
  // compiles the author's source as written and reflects it with the driver. What must
  // stay true is the *build input* split: a wasm link line must not carry the host
  // archives (emcc would reject Mach-O/ELF objects) and must not add the shim.
  validateFeatures(['native-shader'], 'native');   // must not throw
  validateFeatures(['native-shader'], 'wasm');     // must not throw either: no archives needed
  const wasmCfg = applyFeatureDeps({ ...defaultBuildConfig(), target: 'wasm', features: ['native-shader'] });
  ok(wasmCfg.sources.every((s2) => !s2.endsWith('shader_compiler.cc')),
    'a wasm build must not compile the native cross-compiler shim');
  ok(wasmCfg.linkLibs.length === 0 && wasmCfg.linkPaths.length === 0,
    'a wasm build must not link the host glslang/SPIRV-Cross archives');
  // Native keeps the archives: the feature owns its dependency (the first shader-m30
  // build compiled and then died at link on _asc_shader_translate).
  let nativeCfgOk = true;
  try {
    const nat = applyFeatureDeps({ ...defaultBuildConfig(), features: ['native-shader'] });
    nativeCfgOk = nat.sources.some((s2) => s2.endsWith('shader_compiler.cc'));
  } catch {
    nativeCfgOk = true;   // no vendored archives on this machine: the loud error is correct
  }
  ok(nativeCfgOk, 'a native build must keep the cross-compiler shim on the compile line');

  // ---- DEFAULT build: the classes do not exist ----
  const symbolsOff = new (Object.getPrototypeOf({}).constructor)() as never;   // unused placeholder
  void symbolsOff;
  const prog = parse(SRC_TYPED);
  let threw = false;
  try { generateC(prog, [], [], undefined, [], undefined, undefined, [], []); } catch (e) {
    threw = true;
    const msg = String((e as Error).message ?? e);
    ok(msg.includes('1046') || /Context3DNative/.test(msg), `default-build error must name the class or the AIR code, got: ${msg}`);
  }
  ok(threw, 'a default build must refuse a reference to Context3DNative');

  // ---- --features native-shader: the class is emitted, behind the macro ----
  const withFeature = generateC(prog, [], [], undefined, [], undefined, undefined, [], ['native-shader']).c;
  ok(withFeature.includes('#if ASC_HAS_NATIVE_SHADER'), 'the native bodies must sit inside #if ASC_HAS_NATIVE_SHADER');
  ok(withFeature.includes('Context3DNative_uploadProgram'), 'uploadProgram body must be emitted with the feature on');
  ok(withFeature.includes('NativeProgram3D_findSlot'), 'the reflection lookup must be emitted with the feature on');
  ok(withFeature.includes('Context3DNative_isAvailable_static'), 'isAvailable must be a STATIC method (the _static suffix)');
  // MRT + float targets are the enhancement itself; the pipeline has to be told how
  // many attachments the program writes.
  ok(withFeature.includes('p->colorAttachments = sp.color_attachments'), 'MRT: the reflected attachment count must reach NativeProgram3D');
  ok(withFeature.includes('#define ASC_HAS_NATIVE_SHADER 1'), 'the macro is derived from ASC_USE_NATIVE_SHADER');

  // ---- and the default build still names none of it ----
  const plain = generateC(parse(SRC_TYPED.replace(/import[^\n]*\n/, '').replace(/var n:Context3DNative = null;/, 'var n:int = 0;')), [], [], undefined, [], undefined, undefined, [], []).c;
  ok(!plain.includes('Context3DNative_uploadProgram'), 'a default build must not emit the native bodies');
  ok(plain.includes('#define ASC_HAS_NATIVE_SHADER 0'), 'a default build resolves the macro to 0');
  // The AIR six constants must be untouched by the enhancement (layer 1 vs layer 2,
  // docs/zh-cn/native-shader.md §6.1).
  const symbolsSrc = readNorm(join(dir, '..', 'src', 'symbols.ts'));
  ok(/constClass\('Context3DTextureFormat'[^\n]*BGRA: 'bgra'/.test(symbolsSrc), 'Context3DTextureFormat must keep AIR\'s six values verbatim');
  ok(!/Context3DTextureFormat[^\n]*RGBA32F/.test(symbolsSrc), 'float formats must NOT be added to Context3DTextureFormat (no constant-existence probe in AS3)');
  // The runtime half is opt-in all the way down: a default preamble must not name the
  // shim, or every build would need glslang on the link line.
  ok(RUNTIME_PREAMBLE.includes('#if defined(ASC_USE_NATIVE_SHADER)'), 'the runtime must gate the channel on ASC_USE_NATIVE_SHADER');
  const gate = RUNTIME_PREAMBLE.indexOf('#if ASC_HAS_NATIVE_SHADER');
  const decl = RUNTIME_PREAMBLE.indexOf('extern int asc_shader_translate');
  ok(gate >= 0 && decl > gate, 'asc_shader_translate must be declared only inside the ASC_HAS_NATIVE_SHADER gate');

  // M6: the wiring that only breaks at link or run time (see the block below).
  fails.push(...checkNativeShaderBuildInputs());

  return fails;
}

registerGroup('native-shader/', checkNativeShader);
// ---- M6: the engine side (asaot3d) and the build inputs a feature owns ----
//
// These pin the four links that only fail at RUN or LINK time, i.e. exactly the
// ones a compile-only test cannot see. Each was found by apps/shader-m30 and each
// failed silently or with a message that named the wrong component:
//
//   1. `--features native-shader` must add the vendored shim + archives itself.
//      Without it the C compiles and the LINK dies on `_asc_shader_translate`.
//   2. Context3DNative/NativeProgram3D must carry a reflectFqn, or
//      getDefinitionByName misses and a native build quietly behaves like a
//      default one (the "silent downgrade" §0 forbids).
//   3. The five s3d_native_* entry points must be DECLARED in the preamble.
//      Undeclared is not benign in C99: it is `call to undeclared function`.
//   4. A native draw goes through Context3D_submit_ex, the same sync point an AGAL
//      draw uses; calling s3d_draw directly skips the vertex-upload step and the
//      glue returns on `numStreams == 0` without drawing anything. It must pass
//      `keepTextures = 1`: the AGAL branch of that function rebinds t0..t7 from the
//      AGAL program's sampler table, which would overwrite the samplers the native
//      draw just bound (the mip-drop bug). The 5th argument is the back face
//      override (culling is applied by the caller's state).
const INDEX_SRC = readFileSync(join(root, 'src', 'index.ts'), 'utf8');

export function checkNativeShaderBuildInputs(): string[] {
  const bad: string[] = [];
  const build = readFileSync(join(root, 'src', 'build.ts'), 'utf8');
  if (!build.includes('export function applyFeatureDeps')) bad.push('build.ts: no applyFeatureDeps');
  if (!build.includes("SHADER_FEATURE = 'native-shader'")) bad.push("build.ts: the feature id is not named once");
  if (!build.includes("link-order.txt")) bad.push('build.ts: archive order must come from link-order.txt');
  if (!INDEX_SRC.includes('applyFeatureDeps(cfg)')) bad.push('index.ts: applyFeatureDeps is never applied');
  // The shim is a sibling of skia_glue.cc, not under vendor/shader/.
  if (!build.includes("resolve(shaderVendorParent(), 'shader_compiler.cc')")) {
    bad.push('build.ts: the shim path must be vendor/shader_compiler.cc');
  }

  const symbols = readFileSync(join(root, 'src', 'symbols.ts'), 'utf8');
  for (const fqn of ['flash.display3D::Context3DNative', 'flash.display3D::NativeProgram3D']) {
    if (!symbols.includes(`reflectFqn: '${fqn}'`)) {
      bad.push(`symbols.ts: ${fqn} has no reflectFqn (getDefinitionByName cannot find it)`);
    }
  }

  const runtime = readFileSync(join(root, 'src', 'runtime.ts'), 'utf8');
  for (const fn of ['s3d_native_use', 's3d_native_uniform', 's3d_native_bind_texture',
                    's3d_native_set_targets', 's3d_create_texture_fmt']) {
    if (!runtime.includes(`extern `) || !new RegExp(`extern [a-z]+\\*? ?${fn}\\(`).test(runtime)) {
      bad.push(`runtime.ts: ${fn} is called but not declared (C99 rejects implicit declarations)`);
    }
  }

  const emit = readFileSync(join(root, 'src', 'emit.ts'), 'utf8');
  if (!emit.includes('Context3D_submit_ex(self->context, indexBuffer, numTriangles, 1, 1)')) {
    bad.push('emit.ts: the native draw must go through Context3D_submit_ex(..., keepTextures=1) '
             + '(vertex uploads live there, and the AGAL t0..t7 rebind must stay off)');
  }
  if (!emit.includes('Context3DNative_fromContext_static')) {
    bad.push('emit.ts: Context3DNative needs the fromContext factory (a Class value is not constructible)');
  }

  // ---- M34: offscreen MSAA is a per-target API, and it has to survive the same
  // three-link chain the other native entry points do (symbol -> emit -> extern).
  // A missing extern is a C99 hard error; a missing symbol entry means the AS3 side
  // cannot name the method at all, which shows up as a compile error in the demo,
  // not here. Both are cheap to pin by name.
  if (!/\['setRenderTargetSamples',[^\]]*TextureBase[^\]]*'samples', 'int'/.test(symbols)) {
    bad.push('symbols.ts: Context3DNative.setRenderTargetSamples is missing from the method surface');
  }
  if (!runtime.includes('extern int s3d_set_target_samples(')) {
    bad.push('runtime.ts: s3d_set_target_samples is not declared');
  }
  if (!runtime.includes('as_s3d_set_target_samples')) {
    bad.push('runtime.ts: the AS wrapper as_s3d_set_target_samples is missing');
  }
  if (!emit.includes('Context3DNative_setRenderTargetSamples')) {
    bad.push('emit.ts: the setRenderTargetSamples body is not emitted');
  }
  // 8x is accepted by the channel but must still be a listed level: the check is what
  // makes an unsupported request fail loudly instead of silently staying at 1 sample.
  if (!/n != 1 && n != 2 && n != 4 && n != 8/.test(emit)) {
    bad.push('emit.ts: setRenderTargetSamples must validate the level (1/2/4/8)');
  }
  // The deferred pipeline: a native program's vertex descriptor comes from the
  // streams bound at draw time, so s3d_native_use must NOT build one.
  const glue = readFileSync(join(root, 'vendor', 'stage3d_glue.mm'), 'utf8');
  if (!glue.includes('nativePsoPending')) bad.push('stage3d_glue.mm: the native pipeline must be built at draw time');
  // The lazy resolve is what keeps a multisample companion invisible to the app: drop
  // it and every read samples the stale single-sample destination.
  for (const site of ['s3d_msaa_resolve_texture', 's3d_msaa_resolve_all', 'S3D_MAX_MSAA_TARGETS']) {
    if (!glue.includes(site)) bad.push(`stage3d_glue.mm: ${site} is missing (per-target MSAA, docs/zh-cn/native-shader.md §6.10)`);
  }
  return bad;
}

// ---- the uniform channel must REFUSE what it cannot carry, never drop it ----
//
// A native program's loose uniforms are staged per (stage, slot) and bound at draw
// time. Metal and WebGL used to clamp silently: any slot past 15 was dropped (and on
// Metal's vertex stage slots 8..15 were not merely dropped but OVERWRITTEN, because
// the vertex streams share the same 31-entry buffer table from S3D_STREAM_BASE), and a
// payload past 64 bytes was truncated. The D3D arm had already been raised to 64 slots
// after a 20-uniform shader silently lost four of them; the other two never were.
//
// These pins are the contract, not the numbers: what must not come back is a `void`
// entry point that returns on an out-of-range slot.
export function checkNativeShaderUniformLimits(): string[] {
  const bad: string[] = [];
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));

  if (!/extern int s3d_native_uniform\(void\* ctx, int stage, int slot, const float\* f, int nfloats,\s*char\* err, int errcap\);/.test(runtime)) {
    bad.push('runtime.ts: s3d_native_uniform must be declared as `extern int ...(..., char* err, int errcap)`');
  }
  if (!/static inline int as_s3d_native_uniform\(/.test(runtime)) {
    bad.push('runtime.ts: as_s3d_native_uniform must return the backend verdict (it was void)');
  }
  for (const [name, src] of [['stage3d_glue.mm', metal], ['stage3d_webgl.cc', webgl], ['stage3d_d3d.cc', d3d]] as const) {
    if (!/int s3d_native_uniform\(void\* ctx, int stage, int slot, const float\* f, int nfloats,\s*char\* err, int errcap\)/.test(src)) {
      bad.push(`${name}: s3d_native_uniform must return int and take an error buffer`);
    }
    if (/slot > 15\) return;/.test(src)) {
      bad.push(`${name}: the silent "slot > 15 -> return" drop is back`);
    }
  }

  // Metal: the vertex stage's uniforms must stay below the vertex-stream range.
  if (!/#define S3D_STREAM_BASE 23/.test(metal)) {
    bad.push('stage3d_glue.mm: S3D_STREAM_BASE must leave room for native vertex uniforms (23)');
  }
  if (!/static int s3d_native_uniform_cap\(int stage\)/.test(metal)) {
    bad.push('stage3d_glue.mm: the per-stage uniform cap must be a function of the stage');
  }
  for (const name of ['S3D_MAX_NATIVE_UNIFORM', 'S3D_MAX_NATIVE_PAYLOAD']) {
    if (!new RegExp(`#define ${name} `).test(metal)) bad.push(`stage3d_glue.mm: ${name} is missing`);
    if (!new RegExp(`#define ${name} `).test(webgl)) bad.push(`stage3d_webgl.cc: ${name} is missing`);
  }
  // Batch 38 (v0.4.501): D3D12 and WebGL2 native uniform tables both hold 128 slots.
  // Deferred lighting (PMREM + DFG + heightmap + 2-cascade PCSS + shade map) reaches
  // 66 $Globals variables / 84 layout slots; 64 silently truncated the tail on both.
  // varIdx indexes np->var by value, so it must stay wide enough for 128 entries.
  if (!/#define S3D_MAX_NATIVE_UNIFORM 128\b/.test(webgl)) {
    bad.push('stage3d_webgl.cc: S3D_MAX_NATIVE_UNIFORM must be 128 (two-cascade deferred lighting exceeds 64 fragment uniforms)');
  }
  if (!/#define S3D_MAX_NRV 128\b/.test(d3d) || !/#define S3D_MAX_NVAR 128\b/.test(d3d)) {
    bad.push('stage3d_d3d.cc: S3D_MAX_NRV and S3D_MAX_NVAR must be 128 (the web table mirrors it)');
  }
  if (!/short varIdx\[2\]\[S3D_MAX_NRV\];/.test(d3d)) {
    bad.push('stage3d_d3d.cc: varIdx must be short so indices up to 127 fit with headroom');
  }

  // The AS3 layer turns both refusals into exceptions.
  if (!/int cap = words > 4 \? words : 4;/.test(emit)) {
    bad.push('emit.ts: setUniform must compare the payload against the REFLECTED capacity');
  }
  if (!/if \(!as_s3d_native_uniform\(self->context->gpu, stage, slot, f, nf, err, \(int\)sizeof\(err\)\)\)/.test(emit)) {
    bad.push('emit.ts: setUniform must throw when the backend refuses the uniform');
  }
  if (!/at most 64 floats/.test(emit) || !/at most 64 integers/.test(emit)) {
    bad.push('emit.ts: setUniformFloats/Ints must carry the raised 64-word ceiling');
  }
  return bad;
}

registerGroup('native-shader/uniform-limits', checkNativeShaderUniformLimits);

// P2: uniform blocks. Three properties, all of them about NOT being silent:
//   * the cross-compiler reflects a block as its OWN kind with a BYTE size, so a block
//     can never be fed through the four-word loose-uniform path;
//   * Context3DNative.setUniformBlock exists, takes the author's std140 bytes and
//     throws (rather than truncating) when the payload cannot fill the block;
//   * every backend answers the seam -- Metal, WebGL2 and D3D12 all stage the bytes, and
//     a block the program does not declare is REFUSED with a message instead of leaving
//     a cbuffer unwritten (which reads zeros and looks exactly like a shader bug).
export function checkNativeShaderUniformBlocks(): string[] {
  const bad: string[] = [];
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const shim = readNorm(join(root, 'vendor', 'shader_compiler.cc'));
  const header = readNorm(join(root, 'vendor', 'shader_compiler.h'));
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));

  if (!/#define ASC_SHADER_KIND_BLOCK 4/.test(header)) bad.push('shader_compiler.h: ASC_SHADER_KIND_BLOCK 4 is missing');
  if (!/#define ASC_SHADER_KIND_BLOCK 4/.test(runtime)) bad.push('runtime.ts: the pure-C mirror of ASC_SHADER_KIND_BLOCK is missing');
  if (!/int block_bytes\(spvc_compiler comp, spvc_type_id type_id\)/.test(shim)) {
    bad.push('shader_compiler.cc: block reflection must ask the cross-compiler for the block BYTE size');
  }
  // Both reflection paths must use the block kind; a block reported as UNIFORM would be
  // uploaded through setUniformFloats into its first four bytes.
  const blockKindUses = shim.match(/ASC_SHADER_KIND_BLOCK, /g) ?? [];
  if (blockKindUses.length < 2) {
    bad.push(`shader_compiler.cc: both the MSL and the HLSL reflection must report blocks as ASC_SHADER_KIND_BLOCK (found ${blockKindUses.length})`);
  }

  if (!/extern int s3d_native_block\(void\* ctx, int stage, int slot, const void\* bytes, int nbytes,\s*char\* err, int errcap\);/.test(runtime)) {
    bad.push('runtime.ts: s3d_native_block must be declared with its error buffer');
  }
  if (!/static inline int as_s3d_native_block\(/.test(runtime)) {
    bad.push('runtime.ts: as_s3d_native_block must return the backend verdict');
  }
  for (const [name, src] of [['stage3d_glue.mm', metal], ['stage3d_webgl.cc', webgl], ['stage3d_d3d.cc', d3d]] as const) {
    // `\s*` between the payload and the error buffer: the ABI is what this pins, and a
    // backend is free to wrap the signature (the runtime.ts declaration above already
    // allows it).
    if (!/int s3d_native_block\(void\* ctx, int stage, int slot, const void\* bytes, int nbytes,\s*char\* err, int errcap\)/.test(src)) {
      bad.push(`${name}: s3d_native_block must exist with the same ABI`);
    }
  }
  if (!/newBufferWithLength/.test(metal) || !/glBindBufferBase\(GL_UNIFORM_BUFFER/.test(webgl)) {
    bad.push('Metal must stage a block in an MTLBuffer and WebGL2 must bind it to a UBO binding point');
  }
  if (!/glUniformBlockBinding\(/.test(webgl)) {
    bad.push('stage3d_webgl.cc: the layout pass must map a block to its UBO binding point');
  }
  // D3D12 binds blocks through root CBVs at b8..b15 (pinned in stage3d.ts), so the old
  // "not implemented" refusal is gone on purpose. What must survive is the OTHER half of
  // that rule: a register the current program does not declare, and one outside the
  // window, are still reported instead of being accepted and left unwritten.
  if (!/the current program's %s stage declares no cbuffer at b%d/.test(d3d)
      || !/register b%d is outside the b%d\.\.b%d window this backend binds/.test(d3d)) {
    bad.push('stage3d_d3d.cc: a block the program does not declare must be reported, not silently accepted');
  }

  if (!/static int as_shader_find_block\(/.test(emit)) bad.push('emit.ts: setUniformBlock needs a block-only reflection lookup');
  if (!/void Context3DNative_setUniformBlock\(void\* _this, NativeProgram3D\* p, char\* name, ByteArray\* data\)/.test(emit)) {
    bad.push('emit.ts: Context3DNative_setUniformBlock must take the author\'s bytes as a ByteArray');
  }
  if (!/data->length < bbytes\[stage\]/.test(emit)) {
    bad.push('emit.ts: a payload shorter than the reflected block must be rejected, not zero-padded');
  }
  if (!/as_s3d_native_block\(self->context->gpu, stage, bslot\[stage\], data->data, bbytes\[stage\], err, \(int\)sizeof\(err\)\)/.test(emit)) {
    bad.push('emit.ts: setUniformBlock must upload exactly the reflected extent and throw on refusal');
  }
  // The block must be resolved BEFORE the context is touched, so a wrong name and a
  // short payload are answerable on a build with no GPU (the compiler-side probe).
  if (!/int bslot\[2\] = \{ -1, -1 \};/.test(emit) || !/if \(nfound == 0\)/.test(emit)) {
    bad.push('emit.ts: setUniformBlock must resolve the block first and report an unknown name');
  }
  return bad;
}

registerGroup('native-shader/uniform-blocks', checkNativeShaderUniformBlocks);

// Stage 477 split the two colour counts apart (nativeProgNColor / nativeNColor) and
// added a draw gate that drops a draw whose program writes more attachments than the
// target set binds. Two properties follow from that gate, and neither is visible in a
// screenshot until it is wrong:
//   * the back buffer IS one attachment, so a program that never calls
//     setRenderTargets/setBackBuffer must still start from nativeNColor == 1. A
//     zero-initialised field made the gate drop EVERY draw of a 1-output program --
//     a black frame with no other symptom (measured in apps/shader-m30 on Metal and
//     WebGL2, and later in apps/nyc-m36 on D3D12 too: its back-buffer branch lives
//     in s3d_native_set_targets, which a program that never calls it never runs, so
//     stage 493 added the same init to stage3d_d3d.cc's s3d_create);
//   * "binding more targets than the program writes keeps their contents" has to mean
//     the same thing on every backend, which needs a new texture to start from a
//     defined value: Metal leaves it UNDEFINED while D3D12 zero-initialises a
//     committed resource (measured 0xff00ff against 0x000000, examples/s3d-native-mrt.as #4).
export function checkNativeShaderTargetInit(): string[] {
  const bad: string[] = [];
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));

  for (const [name, src] of [
    ['stage3d_glue.mm', metal], ['stage3d_webgl.cc', webgl], ['stage3d_d3d.cc', d3d],
  ] as const) {
    const create = src.slice(src.indexOf('void* s3d_create('));
    const createBody = create.slice(0, create.indexOf('\n}\n'));
    if (!/c->nativeNColor = 1;/.test(createBody)) {
      bad.push(`${name}: s3d_create must start nativeNColor at 1 (the back buffer is one attachment)`);
    }
    // The gate itself must stay: without it an output with no attachment behind it is
    // dropped by the driver without a word.
    if (!/c->nativeMode && c->nativeProgNColor > c->nativeNColor/.test(src)) {
      bad.push(`${name}: the native draw gate must still refuse a program that writes more attachments than are bound`);
    }
  }

  // Metal only: a renderable colour texture starts from a defined value, and a mip
  // chain must not leave its upper levels unwritten.
  const createTex = metal.slice(metal.indexOf('void* s3d_create_texture_fmt('));
  const createTexBody = createTex.slice(0, createTex.indexOf('\n}\n'));
  if (!/if \(renderable && !isDepth\)/.test(createTexBody)
      || !/MTLLoadActionClear/.test(createTexBody)
      || !/generateMipmapsForTexture:t/.test(createTexBody)) {
    bad.push('stage3d_glue.mm: a new renderable colour texture must be cleared (and its mip chain propagated) so an unwritten attachment reads the same as on D3D12');
  }
  return bad;
}

registerGroup('native-shader/target-init', checkNativeShaderTargetInit);

// ---- the WebGL2 TU must not use a gated function outside its gate ----
//
// 阶段四百八十一: vendor/stage3d_webgl.cc keeps the whole s3d_native_* seam inside
// `#ifdef ASC_USE_NATIVE_SHADER`, but the two draw-path call sites
// (s3d_apply_native_uniforms / s3d_bind_native_textures) sat OUTSIDE it. `--air-app`
// pushes this TU for every web Stage3D program, and a build without
// `--features native-shader` never defines the macro -- so the DEFAULT web Stage3D
// build did not compile at all (`use of undeclared identifier`, measured with emcc on
// examples/shmup-stage3d: 2 errors, exit=1). Nothing caught it: every build that
// reaches the native arm defines the macro, and no unit compiles this file.
//
// The pin is structural rather than a regex pair: it walks the preprocessor stack and
// asserts that a function DEFINED under a guard is only USED under that same guard, so
// a third site added the same way is caught too. Only this TU is read -- the Metal arm
// carries no such guard at all (there is no ASC_USE_NATIVE_SHADER in
// vendor/stage3d_glue.mm), so there is nothing there to be inconsistent with.
interface GateUse { line: number; name: string; used: string[]; defined: string[] }

function scanGateUses(src: string): {
  defs: Map<string, string[]>;
  violations: GateUse[];
  nativeModeSet: { line: number; guards: string[] }[];
} {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const stack: { names: string[]; on: boolean }[] = [];
  const active = (): string[] => stack.filter((e) => e.on).flatMap((e) => e.names);
  const defs = new Map<string, string[]>();
  const uses: { line: number; name: string; used: string[] }[] = [];
  const nativeModeSet: { line: number; guards: string[] }[] = [];
  const DEF = /^(?:static\s+)?(?:inline\s+)?[A-Za-z_][\w:<>*&\s]*?\b(s3d_\w+)\s*\(/;
  const CALL = /\b(s3d_\w+)\s*\(/g;
  // A guard counts as POSITIVE only when every term must hold (a single `defined(X)` or
  // `&&`). `!defined(X)` and `||` are left out on purpose: this pin asks "is this
  // function compiled only when X is defined", and neither form says that.
  const cond = (text: string): { names: string[]; on: boolean } => {
    const names = [...text.matchAll(/defined\s*\(\s*(\w+)\s*\)/g)].map((m) => m[1]);
    return { names, on: names.length > 0 && !/\|\||!\s*defined/.test(text) };
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    let m: RegExpExecArray | null;
    if ((m = /^#ifdef\s+(\w+)/.exec(t)) !== null) { stack.push({ names: [m[1]], on: true }); continue; }
    if ((m = /^#ifndef\s+(\w+)/.exec(t)) !== null) { stack.push({ names: [m[1]], on: false }); continue; }
    if (/^#if\b/.test(t)) { stack.push(cond(t)); continue; }
    if (/^#elif\b/.test(t)) { stack.pop(); stack.push(cond(t)); continue; }
    if (/^#else\b/.test(t)) {
      if (stack.length > 0) stack[stack.length - 1].on = !stack[stack.length - 1].on;
      continue;
    }
    if (/^#endif\b/.test(t)) { stack.pop(); continue; }
    const d = DEF.exec(raw);
    if (d !== null) defs.set(d[1], active());
    CALL.lastIndex = 0;
    let c: RegExpExecArray | null;
    while ((c = CALL.exec(raw)) !== null) {
      // The definition itself is not a use.
      if (d !== null && c[1] === d[1] && c.index === raw.indexOf(d[1])) continue;
      uses.push({ line: i + 1, name: c[1], used: active() });
    }
    if (/c->nativeMode\s*=\s*1\s*;/.test(raw)) nativeModeSet.push({ line: i + 1, guards: active() });
  }
  const violations: GateUse[] = [];
  for (const u of uses) {
    const defined = defs.get(u.name);
    if (defined === undefined || defined.length === 0) continue;
    if (!defined.every((g) => u.used.includes(g))) violations.push({ ...u, defined });
  }
  return { defs, violations, nativeModeSet };
}

export function checkNativeShaderWebglGate(): string[] {
  const bad: string[] = [];
  const src = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const { defs, violations, nativeModeSet } = scanGateUses(src);

  for (const v of violations) {
    bad.push(`stage3d_webgl.cc:${v.line}: ${v.name}() is defined under [${v.defined.join(', ')}] but used under [${v.used.join(', ')}] -- a build that does not define the guard will not compile`);
  }

  // The two sites this stage fixed must be visible to the scanner at all, or the pin
  // above is vacuous for the exact case it exists for.
  for (const name of ['s3d_apply_native_uniforms', 's3d_bind_native_textures']) {
    const g = defs.get(name);
    if (g === undefined) bad.push(`stage3d_webgl.cc: the scanner must see a definition of ${name}() (the pin would be vacuous otherwise)`);
    else if (!g.includes('ASC_USE_NATIVE_SHADER')) bad.push(`stage3d_webgl.cc: ${name}() must stay inside #ifdef ASC_USE_NATIVE_SHADER`);
  }

  // Gating the call sites is only behaviour-preserving because nativeMode cannot be 1
  // without the macro. If that ever stops being true the gate silently changes what a
  // default build draws, so the premise is pinned too.
  if (nativeModeSet.length === 0) bad.push('stage3d_webgl.cc: expected at least one `c->nativeMode = 1;` (the premise of the gate)');
  for (const s of nativeModeSet) {
    if (!s.guards.includes('ASC_USE_NATIVE_SHADER')) {
      bad.push(`stage3d_webgl.cc:${s.line}: nativeMode is set to 1 outside #ifdef ASC_USE_NATIVE_SHADER, so gating the draw-path call sites would change what a default build draws`);
    }
  }

  // Self-test: a pin that cannot fail is not a pin.
  const badSrc = scanGateUses([
    '#ifdef ASC_USE_NATIVE_SHADER',
    'static void s3d_gated_helper(void) {',
    '}',
    '#endif',
    'void s3d_draw(void) {',
    '  s3d_gated_helper();',
    '}',
  ].join('\n'));
  if (badSrc.violations.length !== 1 || badSrc.violations[0].name !== 's3d_gated_helper') {
    bad.push('webgl-gate self-test: an ungated use of a gated function must be reported exactly once');
  }
  const goodSrc = scanGateUses([
    '#ifdef ASC_USE_NATIVE_SHADER',
    'static void s3d_gated_helper(void) {',
    '}',
    'void s3d_draw(void) {',
    '  s3d_gated_helper();',
    '}',
    '#endif',
  ].join('\n'));
  if (goodSrc.violations.length !== 0) {
    bad.push('webgl-gate self-test: a use inside the same guard must not be reported');
  }
  return bad;
}

registerGroup('native-shader/webgl-gate', checkNativeShaderWebglGate);

// WebGL2 orientation: the native arm must carry the SAME clip-space Y negation the
// AGAL arm's GLSL does.
//
// GL stores a render-target row 0 at the bottom while AS3 (and Metal, and D3D12) put
// it at the TOP, so every render target on this backend is laid out top-down only
// because the vertex stage negates clip-space Y: the AGAL translator emits that line
// (src/runtime.ts), and the back buffer Skia borrows as kTopLeft_GrSurfaceOrigin
// (skia_glue.cc's sk_gl_draw_texture) depends on it.
//
// The native arm compiles the AUTHOR's GLSL ES 3.00 as written, written for the
// Metal/D3D12 arms where NDC +Y already is the top row. Without the injection the
// whole 3D layer renders mirrored on the web build -- measured on apps/nyc-m36 (the
// window texture's top band landed at the bottom of every pane while the Skia panel
// over it stayed upright), and gl_FragCoord.y ran the other way. An earlier attempt
// compensated with glFrontFace(GL_CW) for native draws; that fixed the winding and
// gl_FrontFacing only, never the orientation.
function webglOrientationIssues(web: string, runtime: string, guards: Map<string, string[]>): string[] {
  const bad: string[] = [];
  // 1. The AGAL arm's line is the reference. If it ever moves, the native injector has
  //    to be re-derived, or the two arms disagree about which way is up.
  if (!runtime.includes('gl_Position.y = -gl_Position.y;')) {
    bad.push('src/runtime.ts: the AGAL GLSL vertex stage no longer negates clip-space Y -- the native arm mirrors that line, so the two must change together');
  }
  // 2. The injector exists, inside the feature guard, and appends a wrapper that calls
  //    the renamed author entry point and then negates.
  if (!/static char\*\s+s3d_flip_clip_y\s*\(/.test(web)) {
    bad.push('stage3d_webgl.cc: s3d_flip_clip_y() is missing -- the native vertex source would compile as written and render upside down on WebGL2');
  }
  if (!web.includes('void main() { s3d_user_main(); gl_Position.y = -gl_Position.y; }')) {
    bad.push('stage3d_webgl.cc: the injected wrapper is missing or no longer negates gl_Position.y');
  }
  if (/void main\(\)\s*\{\s*main\(\)\s*;/.test(web)) {
    bad.push('stage3d_webgl.cc: the injected wrapper calls main() again instead of the renamed body');
  }
  const g = guards.get('s3d_flip_clip_y');
  if (g !== undefined && !g.includes('ASC_USE_NATIVE_SHADER')) {
    bad.push('stage3d_webgl.cc: s3d_flip_clip_y() must stay inside #ifdef ASC_USE_NATIVE_SHADER (it is only called from the channel)');
  }
  // 3. It is wired into the reflect step, before the vertex shader is compiled -- that
  //    text is what s3d_native_use re-compiles verbatim and what getTranslatedSource
  //    reports, so the flip cannot live anywhere downstream.
  const refAt = web.indexOf('int s3d_native_reflect(');
  const useAt = web.indexOf('int s3d_native_use(');
  if (refAt < 0) {
    bad.push('stage3d_webgl.cc: s3d_native_reflect() not found');
  } else {
    const body = web.slice(refAt, useAt > refAt ? useAt : web.length);
    const callAt = body.indexOf('s3d_flip_clip_y(v3)');
    const compileAt = body.indexOf('s3d_compile_stage(GL_VERTEX_SHADER');
    if (callAt < 0) bad.push('stage3d_webgl.cc: s3d_native_reflect() never calls s3d_flip_clip_y(-- the flip is defined but never applied)');
    else if (compileAt >= 0 && callAt > compileAt) bad.push('stage3d_webgl.cc: s3d_flip_clip_y() must run before the vertex shader is compiled');
  }
  // 4. Front faces are GL's default CCW for BOTH arms now: the flipped native winding
  //    is the AGAL arm's, and the old per-arm special case would cull the wrong side.
  if (!web.includes('glFrontFace(GL_CCW);')) {
    bad.push('stage3d_webgl.cc: glFrontFace(GL_CCW) is missing -- both arms negate clip-space Y, so both want CCW front faces');
  }
  if (/glFrontFace\s*\(\s*c->nativeMode/.test(web)) {
    bad.push('stage3d_webgl.cc: glFrontFace is conditional on nativeMode again -- with the Y flip injected into the native vertex source the winding already matches the AGAL arm');
  }
  return bad;
}

export function checkNativeShaderWebglOrientation(): string[] {
  const bad: string[] = [];
  const web = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const { defs } = scanGateUses(web);
  for (const m of webglOrientationIssues(web, runtime, defs)) bad.push(m);

  // Self-test: the pin must be able to fail, and a source that satisfies it must pass.
  const goodWeb = [
    '#ifdef ASC_USE_NATIVE_SHADER',
    'static char* s3d_flip_clip_y(const char* src) {',
    '  static const char kPost[] = "\\nvoid main() { s3d_user_main(); gl_Position.y = -gl_Position.y; }\\n";',
    '  return 0;',
    '}',
    'int s3d_native_reflect(void* ctx, const char* vs) {',
    '  char* v3 = s3d_flip_clip_y(v3);',
    '  s3d_compile_stage(GL_VERTEX_SHADER, v3);',
    '}',
    'int s3d_native_use(void* ctx) { return s3d_compile(ctx, 0, 0, 0, 0, 0); }',
    'void s3d_draw(void* ctx) { glFrontFace(GL_CCW); }',
    '#endif',
  ].join('\n');
  const goodRuntime = 'gl_Position.y = -gl_Position.y;';
  const goodGuards = scanGateUses(goodWeb).defs;
  if (webglOrientationIssues(goodWeb, goodRuntime, goodGuards).length !== 0) {
    bad.push('webgl-orientation self-test: a source that carries the flip must pass the pin');
  }
  const noCall = goodWeb.replace('  char* v3 = s3d_flip_clip_y(v3);\n', '');
  if (webglOrientationIssues(noCall, goodRuntime, scanGateUses(noCall).defs).length === 0) {
    bad.push('webgl-orientation self-test: removing the s3d_flip_clip_y() call from s3d_native_reflect must be reported');
  }
  const cw = goodWeb.replace('glFrontFace(GL_CCW);', 'glFrontFace(c->nativeMode ? GL_CW : GL_CCW);');
  if (webglOrientationIssues(cw, goodRuntime, scanGateUses(cw).defs).length === 0) {
    bad.push('webgl-orientation self-test: the old nativeMode ? GL_CW : GL_CCW special case must be reported');
  }
  const noAgal = webglOrientationIssues(goodWeb, '', goodGuards);
  if (!noAgal.some((m) => m.startsWith('src/runtime.ts'))) {
    bad.push('webgl-orientation self-test: losing the AGAL arm line must be reported');
  }
  return bad;
}

registerGroup('native-shader/webgl-orientation', checkNativeShaderWebglOrientation);

// ---- M43 GPU compute: the seam, the gate, and the three backend arms ----
//
// The compute channel is the one enhancement whose ABSENCE has to be loud: WebGL2
// has no compute stage at all, so the contract is (1) the AS3 surface exists only
// inside the native-shader gate, (2) the six s3d_compute_* entry points exist on
// every backend, and WebGL2 answers available = 0 + a refusal message, (3) a
// compute program cannot be drawn or textured, and (4) the D3D12 arm really
// dispatches (cs_5_1, a compute root signature, every descriptor slot valid).
// Runtime behaviour (dispatch, readback, refusals) is pinned by
// asaot3d/apps/compute-m43 (A0-E8) and by ocean-m34's compute-FFT A/B.
export function checkNativeShaderCompute(): string[] {
  const bad: string[] = [];
  const header = readNorm(join(root, 'vendor', 'shader_compiler.h'));
  const shc = readNorm(join(root, 'vendor', 'shader_compiler.cc'));
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const symbols = readNorm(join(root, 'src', 'symbols.ts'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));

  // (1) M1: the cross-compiler's compute entry and the two storage kinds.
  if (!header.includes('#define ASC_SHADER_KIND_STORAGE_IMAGE 5')) bad.push('shader_compiler.h: ASC_SHADER_KIND_STORAGE_IMAGE must stay 5');
  if (!header.includes('#define ASC_SHADER_KIND_STORAGE_BUFFER 6')) bad.push('shader_compiler.h: ASC_SHADER_KIND_STORAGE_BUFFER must stay 6');
  if (!header.includes('asc_shader_translate_compute(')) bad.push('shader_compiler.h: asc_shader_translate_compute is missing');
  if (!header.includes('asc_shader_compute_free(')) bad.push('shader_compiler.h: asc_shader_compute_free is missing');
  if (!header.includes('int local_size[3];')) bad.push('shader_compiler.h: the reflection must carry local_size[3]');
  if (!shc.includes('asc_shader_translate_compute(')) bad.push('shader_compiler.cc: asc_shader_translate_compute is not defined');
  if (!shc.includes('compute_main')) bad.push('shader_compiler.cc: the compute entry must be renamed compute_main');

  // (2) M2: the AS3 surface + the C seam, both behind the gate.
  for (const m of ['isComputeSupported', 'uploadComputeProgram', 'bindStorageTexture', 'bindStorageBuffer']) {
    if (!symbols.includes("'" + m + "'")) bad.push('symbols.ts: Context3DNative.' + m + ' is missing from the method surface');
  }
  if (!/\['dispatch', im\(/.test(symbols)) bad.push('symbols.ts: Context3DNative.dispatch is missing (or is not an instance method)');
  for (const f of ['translatedCompute', 'isCompute', 'localSizeX', 'localSizeY', 'localSizeZ']) {
    if (!symbols.includes("['" + f + "',")) bad.push('symbols.ts: NativeProgram3D.' + f + ' is missing');
  }
  if (!runtime.includes('#define ASC_SHADER_KIND_STORAGE_IMAGE 5')) bad.push('runtime.ts: ASC_SHADER_KIND_STORAGE_IMAGE must mirror the shim header');
  if (!runtime.includes('#define ASC_SHADER_KIND_STORAGE_BUFFER 6')) bad.push('runtime.ts: ASC_SHADER_KIND_STORAGE_BUFFER must mirror the shim header');
  if (!/extern int asc_shader_translate_compute\(/.test(runtime)) bad.push('runtime.ts: asc_shader_translate_compute must be declared');
  for (const fn of ['s3d_compute_available', 's3d_compute_use', 's3d_compute_uniform', 's3d_compute_bind_storage_texture',
                    's3d_compute_bind_storage_buffer', 's3d_compute_dispatch']) {
    if (!new RegExp('extern (int|void) ' + fn + '\\(').test(runtime)) bad.push('runtime.ts: ' + fn + ' must be declared');
    if (!runtime.includes('as_' + fn)) bad.push('runtime.ts: the AS wrapper as_' + fn + ' is missing');
  }
  // The WebGL2 arm must REFUSE at translate time instead of shipping an empty program.
  if (!/WebGL2 has no compute stage/.test(runtime)) bad.push('runtime.ts: the WebGL2 compute refusal message is missing');

  // (3) the gate: the helpers live inside ASC_HAS_NATIVE_SHADER, the C bodies
  // behind ASC_HAS_NATIVE_SHADER too, and the default build names none of them.
  const gateAt = runtime.indexOf('#if ASC_HAS_NATIVE_SHADER');
  const computeAt = runtime.indexOf('extern int s3d_compute_available');
  if (gateAt < 0 || computeAt < gateAt) bad.push('runtime.ts: the compute externs must sit inside the ASC_HAS_NATIVE_SHADER gate');
  const srcCompute = [
    'package {',
    '  import flash.display3D.Context3DNative;',
    '  import flash.display3D.NativeProgram3D;',
    '  public class Probe {',
    '    public function Probe(c:Context3DNative, p:NativeProgram3D) {',
    '      if (Context3DNative.isComputeSupported()) { c.dispatch(p, 2, 2, 1); }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const plainProg = parse(SRC_TYPED.replace(/import[^\n]*\n/, '').replace(/var n:Context3DNative = null;/, 'var n:int = 0;'));
  const plainC = generateC(plainProg, [], [], undefined, [], undefined, undefined, [], []).c;
  if (/Context3DNative_uploadComputeProgram|Context3DNative_dispatch|Context3DNative_bindStorageTexture|as_shader_ensure_compute/.test(plainC)) {
    bad.push('a default build must not emit any compute body (the runtime preamble text stays behind #if ASC_HAS_NATIVE_SHADER)');
  }
  // The feature build emits the bodies — and only under the #if ASC_HAS_NATIVE_SHADER guard,
  // because a default build would otherwise reference functions it never declares.
  const featureC = generateC(parse(srcCompute), [], [], undefined, [], undefined, undefined, [], ['native-shader']).c;
  for (const name of ['Context3DNative_isComputeSupported_static', 'Context3DNative_uploadComputeProgram',
                      'Context3DNative_bindStorageTexture', 'Context3DNative_bindStorageBuffer',
                      'Context3DNative_dispatch', 'as_shader_ensure_compute']) {
    if (!featureC.includes(name)) bad.push('emit.ts: ' + name + ' is not emitted with --features native-shader');
  }
  // A compute program is never a graphics program: useProgram / draw / bindTexture refuse.
  if (!/a compute program is bound by dispatch\(program, \.\.\.\), not useProgram/.test(emit)) {
    bad.push('emit.ts: useProgram on a compute program must throw ArgumentError 2004');
  }
  if (!/a compute program cannot be drawn/.test(emit)) bad.push('emit.ts: drawTriangles must refuse a compute program');
  if (!/a compute program has no samplers/.test(emit)) bad.push('emit.ts: bindTexture must refuse a compute program');

  // (4) the three backend arms: same six symbols everywhere; D3D12 and Metal real,
  // WebGL2 an explicit refusal (available = 0).
  for (const [name, src] of [['stage3d_d3d.cc', d3d], ['stage3d_glue.mm', metal], ['stage3d_webgl.cc', webgl]] as const) {
    for (const fn of ['s3d_compute_available', 's3d_compute_use', 's3d_compute_uniform', 's3d_compute_bind_storage_texture',
                      's3d_compute_bind_storage_buffer', 's3d_compute_dispatch']) {
      if (!new RegExp('(int|void) ' + fn + '\\(').test(src)) bad.push(name + ': ' + fn + ' is missing');
    }
  }
  if (!d3d.includes('cs_5_1')) bad.push('stage3d_d3d.cc: the compute PSO target must be cs_5_1 (the shim emits register spaces)');
  if (!d3d.includes('computeRootSig')) bad.push('stage3d_d3d.cc: the compute root signature is missing');
  if (!d3d.includes('uavDummy')) bad.push('stage3d_d3d.cc: unused UAV slots must be filled with a valid view (a NULL view removes the device)');
  if (!metal.includes('newComputePipelineStateWithFunction')) bad.push('stage3d_glue.mm: the Metal compute pipeline is missing');
  // The compute cache keys hold the caller's `const char* cs_src`, so they must be
  // `const void*` -- the same type the D3D12 arm uses. A plain `void*` is a C++ error
  // in `e->key = cs_src` / `c->cprogKey = cs_src`, and the Metal arm only notices it
  // when the translation unit is really compiled: stage 499 shipped both fields as
  // `void*` and every macOS build that touched Stage3D failed until stage 507.
  if (!/const void\* key;\s*\/\/ the translated compute text/.test(metal)) {
    bad.push('stage3d_glue.mm: S3DComputeProg.key must be `const void*` (s3d_compute_use stores the caller\'s const char*)');
  }
  if (!/const void\* cprogKey;/.test(metal)) {
    bad.push('stage3d_glue.mm: S3DContext.cprogKey must be `const void*` (s3d_compute_use stores the caller\'s const char*)');
  }
  if (!/compute shaders are not available in WebGL2/.test(webgl)) bad.push('stage3d_webgl.cc: the WebGL2 compute refusal message is missing');
  if (!/int s3d_compute_available\(void\* ctx\) \{\s*[^}]*return 0;/.test(webgl)) bad.push('stage3d_webgl.cc: s3d_compute_available must answer 0');
  // The emitted compute-upload body calls asc_shader_compute_free on both return paths,
  // translation or not -- so the wasm link needs the definition even though the GL arm
  // never calls the translator. (Measured: a web build of renderstate-m19 failed with
  // `undefined symbol: asc_shader_compute_free` before the stub existed.)
  if (!/void asc_shader_compute_free\(asc_shader_compute_program\* p\)/.test(webgl)) {
    bad.push('stage3d_webgl.cc: asc_shader_compute_free must be defined (the emitted compute upload calls it unconditionally; without it every wasm link fails)');
  }
  // ...and asc_shader_translate_compute must NOT be: the GL arm refuses compute in
  // runtime.ts (#ifdef ASC_S3D_GLSL) instead of calling the cross-compiler.
  if (/int asc_shader_translate_compute\(/.test(webgl)) {
    bad.push('stage3d_webgl.cc: asc_shader_translate_compute must not be defined on the GL arm (runtime.ts refuses compute inside ASC_S3D_GLSL)');
  }

  return bad;
}

registerGroup('native-shader/compute', checkNativeShaderCompute);

// ---- Stage 516 (nyc-m36 batch 34): E-G1 FBO pool + E-G2 mip render + E-G3 region upload ----

function fnSlice(src: string, signature: string): string {
  const a = src.indexOf(signature);
  if (a < 0) return '';
  const ob = src.indexOf('{', a);
  if (ob < 0) return '';
  let depth = 0;
  for (let i = ob; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(a, i + 1); }
  }
  return '';
}

export function checkNativeMipRegion(): string[] {
  const bad: string[] = [];
  const symbols = readNorm(join(root, 'src', 'symbols.ts'));
  const runtime = readNorm(join(root, 'src', 'runtime.ts'));
  const emit = readNorm(join(root, 'src', 'emit.ts'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));

  if (!/\['setRenderTargets',[\s\S]{0,220}'mipLevel', 'int', \{ kind: 'Num', value: 0, isInt: true \}/.test(symbols)) {
    bad.push('symbols.ts: setRenderTargets must take default mipLevel: int = 0');
  }
  if (!/\['uploadTextureRegion',[\s\S]{0,400}p\('offset', 'uint'/.test(symbols)) {
    bad.push('symbols.ts: uploadTextureRegion(tex, x, y, w, h, data, offset = 0) missing');
  }

  const src = [
    'package {',
    '  import flash.display3D.Context3DNative;',
    '  import flash.display3D.textures.TextureBase;',
    '  import flash.utils.ByteArray;',
    '  public class Probe {',
    '    public function Probe(n:Context3DNative, t:TextureBase, b:ByteArray) {',
    '      n.setRenderTargets([t]);',
    '      n.setRenderTargets([t], t);',
    '      n.setRenderTargets([t], t, 2);',
    '      n.setRenderTargets([t], null, 3);',
    '      n.uploadTextureRegion(t, 1, 2, 4, 4, b);',
    '      n.uploadTextureRegion(t, 0, 0, 2, 2, b, 64);',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const c = generateC(parse(src), [], [], undefined, [], undefined, undefined, [], ['native-shader']).c;
  const rtCalls = c.split('\n').filter((l) => l.trim().startsWith('(Context3DNative_setRenderTargets('));
  if (rtCalls.length !== 4) bad.push('expected 4 setRenderTargets call sites in generated C, got ' + rtCalls.length);
  if (rtCalls.filter((l) => /, 0\)\);$/.test(l)).length !== 2) bad.push('2-arg and 1-arg setRenderTargets must default mipLevel to 0: ' + rtCalls.join(' | '));
  if (!rtCalls.some((l) => /, 2\)\);$/.test(l)) || !rtCalls.some((l) => /, 3\)\);$/.test(l))) {
    bad.push('explicit mipLevel 2 / 3 must reach C call: ' + rtCalls.join(' | '));
  }
  const upCalls = c.split('\n').filter((l) => l.trim().startsWith('(Context3DNative_uploadTextureRegion('));
  if (upCalls.length !== 2) bad.push('expected 2 uploadTextureRegion call sites, got ' + upCalls.length);
  if (!c.includes('void Context3DNative_uploadTextureRegion(void* _this, TextureBase* tex, int x, int y, int w, int h, ByteArray* data, unsigned int offset)')) {
    bad.push('emit.ts: uploadTextureRegion C signature mismatch');
  }
  if (!d3d.includes('mipState')) bad.push('D3D12 per-mip state missing');

  // runtime.ts bridge: externs + inline wrappers
  for (const fn of ['s3d_native_set_targets_mip', 's3d_texture_mip_count', 's3d_upload_texture_region']) {
    const short = fn.replace(/^s3d_/, '');
    if (!new RegExp('extern [a-z]+ \\*?' + fn + '\\(').test(runtime) && !runtime.includes('extern int ' + fn + '(')) {
      bad.push('runtime.ts: missing extern for ' + fn);
    }
    if (!runtime.includes('as_s3d_' + short)) bad.push('runtime.ts: missing as_s3d_ wrapper for ' + fn);
  }

  for (const [name, srcTxt] of [['stage3d_webgl.cc', webgl], ['stage3d_d3d.cc', d3d], ['stage3d_glue.mm', metal]] as const) {
    for (const fn of ['s3d_native_set_targets_mip', 's3d_texture_mip_count', 's3d_upload_texture_region']) {
      if (!srcTxt.includes('int ' + fn + '(')) bad.push(name + ': must define int ' + fn);
    }
  }

  // E-G1 WebGL2: pool 64, mipLevel in key and glFramebufferTexture2D, LRU never blindly deletes slot 0.
  if (!webgl.includes('#define S3D_MAX_NATIVE_TARGETS 64')) bad.push('E-G1: WebGL S3D_MAX_NATIVE_TARGETS must be 64');
  if (!webgl.includes('e->ncolors != ncolors || e->depth != depth || e->mipLevel != mipLevel')) {
    bad.push('E-G1/E-G2: WebGL FBO lookup key must include mipLevel');
  }
  const wgCreate = fnSlice(webgl, 'static S3DNativeTarget* s3d_native_target_find_or_create(');
  if (!wgCreate.includes('colors[i], mipLevel)')) bad.push('E-G2: WebGL glFramebufferTexture2D must attach mipLevel');
  if (wgCreate.includes('nativeTargets[0]')) bad.push('E-G1: pool eviction must never touch nativeTargets[0] by index');
  if (!wgCreate.includes('e == c->nativeTarget') || !wgCreate.includes('e->lastUsed < victim->lastUsed')) {
    bad.push('E-G1: pool full eviction must be LRU and skip the currently bound target');
  }
  const wgUp = fnSlice(webgl, 'int s3d_upload_texture_region(');
  if (!wgUp.includes('glTexSubImage2D(') || !wgUp.includes('sk_gr_reset_context()') || wgUp.includes('glDeleteTextures') || wgUp.includes('glTexImage2D')) {
    bad.push('E-G3: WebGL uploadTextureRegion must update in place via glTexSubImage2D without reallocating');
  }

  // E-G2 D3D12: per-subresource barriers only inside bind_target/batch_end restore, cached MipSlice RTV, viewport mip dims.
  const dBind = fnSlice(d3d, 'static int s3d_bind_target(');
  if (dBind.includes('D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES')) bad.push('E-G2: D3D s3d_bind_target must use subresource-scoped barriers, not ALL_SUBRESOURCES');
  if (!dBind.includes('mip == c->boundMip') || !dBind.includes('s3d_rtv_for_mip(c, want[i], mip)')) {
    bad.push('E-G2: D3D s3d_bind_target must key on mip and bind mip RTVs');
  }
  const dRtv = fnSlice(d3d, 'static int s3d_rtv_for_mip(');
  if (!dRtv.includes('rd.Texture2D.MipSlice = (UINT)mip;') || !dRtv.includes('t->mipRtv[mip] = slot;')) {
    bad.push('E-G2: D3D RTV cache must create MipSlice=mip and cache it');
  }
  if (!d3d.includes('bt->mipState[bm]') || !d3d.includes('vp.Width = (float)tw;') || !d3d.includes('s3d_rtv_for_mip(c, t, drawMip)')) {
    bad.push('E-G2/E-G5: D3D draw must clear and set viewport/scissor for the mip level dimensions');
  }
  if (!d3d.includes('D3DCOMPILE_FP_CONTRACT_OFF')) bad.push('D3DCompile must pass D3DCOMPILE_FP_CONTRACT_OFF');
  const dUp = fnSlice(d3d, 'int s3d_upload_texture_region(');
  if (!dUp.includes('s3d_align256') || !dUp.includes('L->CopyTextureRegion(&dst, (UINT)x, (UINT)y, 0, &srcL, NULL)') || !dUp.includes('s3d_defer_release(c, (IUnknown*)up)') || dUp.includes('s3d_free_texture') || dUp.includes('s3d_make_texture')) {
    bad.push('E-G3: D3D uploadTextureRegion must be an in-place aligned CopyTextureRegion with deferred release, not a texture rebuild');
  }

  // Metal mip + region upload pins.
  if (!metal.includes('rp.colorAttachments[0].level = (NSUInteger)c->nativeMipLevel') || !metal.includes('[enc setViewport:vpv]')) {
    bad.push('E-G2/E-G5: Metal native mip pass must set attachment level and explicit mip-size viewport');
  }
  const mUp = fnSlice(metal, 'int s3d_upload_texture_region(');
  if (!mUp.includes('copyFromBuffer:buf') || !mUp.includes('toTexture:t')) bad.push('E-G3: Metal uploadTextureRegion must use an in-place blit copy');
  if (!d3d.includes('#define S3D_MAX_RTV 1024') || !d3d.includes('#define S3D_MAX_DSV 1024')) bad.push('D3D RTV/DSV descriptor pools must have headroom for mip + deferred pipelines');
  return bad;
}

registerGroup('native-shader/mip-region', checkNativeMipRegion);

function checkNativeUniformWidth(): string[] {
  const bad: string[] = [];
  const web = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const fn = fnSlice(web, 'static void s3d_apply_native_uniforms(');
  if (!fn.includes('int uSize = c->nativeSize[stage][slot]') || !fn.includes('int n = uSize > 1 ? staged / comps : 1;') || !fn.includes('if (n > uSize) n = uSize;') || !fn.includes('int nm = uSize > 1 ? staged / comps : 1;')) {
    bad.push('WebGL native uniforms: non-array uniforms must be uploaded with element count 1 (ignore 4-word Metal/D3D padding); array counts capped by nativeSize');
  }
  return bad;
}

registerGroup('native-shader/uniform-width', checkNativeUniformWidth);

function checkNativeWebSamplerMip(): string[] {
  const bad: string[] = [];
  const web = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const fn = fnSlice(web, 'static void s3d_set_native_tex_params(');
  if (!fn.includes('glTexParameterf(target, GL_TEXTURE_MAX_LOD, 0.0f)') || !fn.includes('m == 0 || (m == 1 && !hasMips)') || !fn.includes('GL_LINEAR_MIPMAP_NEAREST') || !fn.includes('c->rtTex[i].mips > 1')) {
    bad.push('WebGL native samplers: MIPNONE must set MAX_LOD=0 and MIPNEAREST on 1-level textures must fall back to non-mipmap MIN_FILTER (no incomplete black textures)');
  }
  const bindFn = fnSlice(web, 'static void s3d_bind_native_textures(');
  if (!bindFn.includes('s3d_set_native_tex_params(c, tgt, tex, f, w, m)')) bad.push('s3d_bind_native_textures must use native mip-aware sampler params');
  return bad;
}

registerGroup('native-shader/web-sampler-mip', checkNativeWebSamplerMip);

function checkNativeDepthSrvAndMrtClear(): string[] {
  const bad: string[] = [];
  const d3 = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));
  const srv = fnSlice(d3, 'static void s3d_write_srv(');
  if (!srv.includes('if (t->isDepth) {') || !srv.includes('sd.Format = DXGI_FORMAT_R32_FLOAT') || !srv.includes('sd.Format = DXGI_FORMAT_R24_UNORM_X8_TYPELESS')) {
    bad.push('D3D12 native SRV: depth textures must override SRV format (D32_FLOAT -> R32_FLOAT, D24 -> R24_UNORM_X8_TYPELESS) for shader depth reads');
  }
  const cStart = d3.indexOf('if (c->clearPending && c->clearColor) {');
  const cBlock = cStart >= 0 ? d3.slice(cStart, cStart + 1300) : '';
  if (!cBlock.includes('c->nativeMode && c->nativeNColor > 0') || !cBlock.includes('s3d_rtv_for_mip(c, ct, drawMip)')) {
    bad.push('D3D12 native MRT clear: clear() must ClearRenderTargetView every nativeColors attachment, not only nativeColors[0]');
  }
  return bad;
}

registerGroup('native-shader/depth-srv-mrt-clear', checkNativeDepthSrvAndMrtClear);

export function checkNativeStage3dTargetDetach(): string[] {
  const bad: string[] = [];
  const d3d = readNorm(join(root, 'vendor', 'stage3d_d3d.cc'));
  const webgl = readNorm(join(root, 'vendor', 'stage3d_webgl.cc'));
  const metal = readNorm(join(root, 'vendor', 'stage3d_glue.mm'));

  // D3D12: Stage3D switch clears nativeColors/nativeDepth, native set writes them AFTER.
  const d3sIdx = d3d.indexOf('void s3d_set_render_target(void* ctx, void* tex, int enableDepthAndStencil) {');
  const d3Set = d3sIdx >= 0 ? d3d.slice(d3sIdx, d3sIdx + 3500) : '';
  if (!/c->nativeColors\[i\] = NULL/.test(d3Set) || !/c->nativeDepth = NULL/.test(d3Set)) {
    bad.push('stage3d_d3d.cc: s3d_set_render_target must clear nativeColors and nativeDepth so native draws do not hijack back to the old native set');
  }
  const d3nIdx = d3d.indexOf('int s3d_native_set_targets_mip(void* ctx');
  const d3Nat = d3nIdx >= 0 ? d3d.slice(d3nIdx, d3nIdx + 4000) : '';
  const d3CallIdx = d3Nat.lastIndexOf('s3d_set_render_target(ctx, colors[0]');
  const d3AssignIdx = d3Nat.lastIndexOf('c->nativeColors[i] = (i < n)');
  if (!(d3CallIdx >= 0 && d3AssignIdx > d3CallIdx)) {
    bad.push('stage3d_d3d.cc: s3d_native_set_targets_mip must assign nativeColors AFTER s3d_set_render_target (which now detaches the native set)');
  }

  // WebGL2: Stage3D switch nulls nativeTarget (FBO selection checks nativeMode && nativeTarget).
  const wIdx = webgl.indexOf('void s3d_set_render_target_at(void* ctx, void* tex, int enableDepthAndStencil, int colorIndex) {');
  const wSet = wIdx >= 0 ? webgl.slice(wIdx, wIdx + 2500) : '';
  if (!/c->nativeTarget = NULL;/.test(wSet)) {
    bad.push('stage3d_webgl.cc: s3d_set_render_target_at must clear nativeTarget on Stage3D target switches');
  }

  // Metal: native pass setup checks nativeColor[0] != nil; Stage3D switch must nil it.
  const mIdx = metal.indexOf('void s3d_set_render_target(void* ctx, void* tex, int enableDepthAndStencil) {');
  const mSet = mIdx >= 0 ? metal.slice(mIdx, mIdx + 3500) : '';
  if (!/c->nativeColor\[i\] = nil/.test(mSet) || !/c->nativeDepth = nil/.test(mSet)) {
    bad.push('stage3d_glue.mm: s3d_set_render_target must nil nativeColor and nativeDepth on Stage3D target switches');
  }
  return bad;
}

registerGroup('native-shader/stage3d-target-detach', checkNativeStage3dTargetDetach);
