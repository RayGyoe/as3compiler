// stage3d_glue.mm — the Objective-C++ -> C bridge for Stage3D's raw Metal
// pipeline (flash.display3D). Unlike metal_glue.mm (which wraps Skia's Ganesh
// backend for the 2D display list), this file owns the *programmable* GPU
// triangle pipeline: MTLBuffer vertex/index buffers, MTLTexture 2D textures,
// MTLLibrary (MSL compiled from AGAL bytecode), MTLRenderPipelineDescriptor +
// MTLDepthStencilState, and a MTLRenderPassDescriptor that renders into an
// offscreen MTLTexture so pixels can be read back (drawToBitmapData / tests).
//
// It is offscreen-first: it renders into an offscreen render target and exposes
// a flat extern "C" API for the generated C to call. Compositing that render
// target with Skia's 2D surface into a single CAMetalLayer drawable is the stage
// 82 P2 follow-up, whose missing half was the *shared* command queue (see the
// weak declaration of sk_mtl_shared_queue below); the offscreen path here is the
// testable core that stage 82's acceptance ("assert the triangle's pixels") and
// stage 83's drawToBitmapData both build on.

#import <Metal/Metal.h>
#include <cstdio>
#include <cfloat>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <cstdlib>
#include <ctime>

extern "C" {

// The process-wide MTLCommandQueue shared with Skia's Ganesh backend, defined in
// metal_glue.mm. Adopting it is what makes the offscreen target safe to hand to
// the 2D composite: Stage3D writes the target while Skia reads it (the composite
// of frame N samples the texture frame N+1 renders into), and Metal only tracks
// resource hazards within one queue. On two queues the read raced the next
// frame's write and the composite landed a half-written torus pass -- the ring
// cut along a straight tile boundary.
//
// Looked up with dlsym rather than declared `weak_import`, because the build has
// to *link* both ways: with metal_glue (windowed app, share the queue) and
// without it (headless Stage3D build -- examples/stage83.build.json, which links
// this file alone and has no Ganesh to race with). A weak_import reference is
// still an undefined symbol to the modern macOS linker, so the headless link
// failed outright ("Undefined symbols: _sk_mtl_shared_queue", 2026-10-09);
// dlsym resolves to NULL at runtime when nothing defines it, which is exactly
// the documented fallback.
//
// A dlsym hit is NOT free: RTLD_DEFAULT searches the DYNAMIC symbol table, and a
// main executable keeps its own globals out of it unless the link asks otherwise
// (ld64 -export_dynamic). It was never asked -- so the lookup returned NULL in
// every build, the two-queue fallback ran in the windowed app too, and the race
// above came back as "画面闪烁消失" on examples/air-starling-demo: with the queues
// split, a measured 51 of 82 benchmark frames composited the target right after
// its background pass and showed NO objects (sky and 2D overlay only), which is
// the flicker. build.ts's exportDynamicFlags() now passes the flag for every
// Stage3D build; keep it there, and keep the unit pin that guards it.
#include <dlfcn.h>
typedef id<MTLCommandQueue> (*SkMtlSharedQueueFn)(void);
static SkMtlSharedQueueFn sk_mtl_shared_queue_lookup(void) {
  static SkMtlSharedQueueFn cached = NULL;
  static bool probed = false;
  if (!probed) { probed = true; cached = (SkMtlSharedQueueFn)dlsym(RTLD_DEFAULT, "sk_mtl_shared_queue"); }
  return cached;
}

// ---- draw cost probe (ASC_S3D_STATS=1) ----
// Answers "is this frame CPU-bound or GPU-bound?" with numbers rather than
// guesses: per draw it records the CPU time spent encoding, the wall time
// blocked in -waitUntilCompleted (GPU latency, which is *serialized* with the
// next frame's CPU work — see s3d_draw), and Metal's own
// GPUStartTime/GPUEndTime delta (the true GPU execution time). Printed every
// 240 draws together with elapsed time, so the draw rate can be compared with
// metal_glue.mm's sk_stats frame rate to derive draws/frame and ms/frame.
static double asc_dbg_now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1.0e6;
}
static int asc_s3d_stats(void) {
  static int on = -1;
  if (on < 0) on = (getenv("ASC_S3D_STATS") != NULL) ? 1 : 0;
  return on;
}
// Debug probe: dump the translated MSL and every draw's state (depth/cull/blend/
// streams/per-unit sampler) to stderr. Cached so the hot draw path never calls
// getenv per draw.
static int asc_s3d_dump(void) {
  static int on = -1;
  if (on < 0) on = (getenv("ASC_S3D_DUMP") != NULL) ? 1 : 0;
  return on;
}

// Per-frame entry-point counters, printed every 60 draws when AS_S3D_TRACE is
// set. This is the probe that found the program-cache bug: make_pso and compile
// read 1-per-draw before the fix, which is what grew the process ~62 MB/min.
// They must now track the number of PROGRAMS (compile may still run once per
// draw -- that is a cache lookup -- but make_pso must not). See
// test/unit/stage3d.ts, unit group stage3d/program-cache.
static int asc_s3d_trace(void) {
  static int on = -1;
  if (on < 0) on = (getenv("AS_S3D_TRACE") != NULL) ? 1 : 0;
  return on;
}
static long asc_tr_draw = 0, asc_tr_compile = 0, asc_tr_full = 0, asc_tr_pso = 0, asc_tr_psomiss = 0,
            asc_tr_dss = 0, asc_tr_smpmiss = 0, asc_tr_bindtex = 0, asc_tr_cube = 0,
            asc_tr_smpseti = 0, asc_tr_rt = 0, asc_tr_uptex = 0, asc_tr_mipbuild = 0,
            asc_tr_mipdrop = 0;
static void asc_tr_report(void) {
  if (!asc_s3d_trace()) return;
  static long frame = 0;
  if (++frame % 60) return;
  fprintf(stderr, "TRACE draw=%ld compile=%ld full=%ld make_pso=%ld pso_miss=%ld dss=%ld smp_miss=%ld bindtex=%ld cube=%ld smpseti=%ld rt=%ld uptex=%ld mipbuild=%ld mipdrop=%ld\n",
    asc_tr_draw, asc_tr_compile, asc_tr_full, asc_tr_pso, asc_tr_psomiss, asc_tr_dss,
    asc_tr_smpmiss, asc_tr_bindtex, asc_tr_cube, asc_tr_smpseti, asc_tr_rt, asc_tr_uptex,
    asc_tr_mipbuild, asc_tr_mipdrop);
}

// Probe accumulators shared by s3d_draw (encode cost) and the flushes (GPU,
// wait and commit cost). With per-frame batching the two costs land in different
// places: the encode happens per draw, while the submission happens once per
// batch -- so cpu= is normalized per draw and gpu=/wait=/commit= per batch (see
// s3d_flush_impl). wait= only counts the commit+wait path (readback/resize) and
// commit= only the commit-only path (present/window loop); a program does one or
// the other, not both, so at most one of the two is non-zero.
static double asc_dbg_acc_cpu = 0;    // encode ms, summed over draws
static double asc_dbg_acc_tri = 0;    // triangles, summed over draws
static long asc_dbg_acc_n = 0;        // draws since the last report
static long asc_dbg_tot_n = 0;        // draws since start
static double asc_dbg_t_first = 0;    // wall clock of the first draw
static double asc_dbg_acc_wait = 0;   // commit+wait ms, summed over batches
static double asc_dbg_acc_commit = 0; // commit-only ms, summed over batches
static double asc_dbg_acc_gpu = 0;    // GPU execution ms, summed over batches
static long asc_dbg_acc_b = 0;        // batches since the last report
static id<MTLCommandBuffer> asc_dbg_prev = nil;  // last async batch, for gpu= (see s3d_flush_impl)

// ---- opaque context ----
// One context owns a device, queue, offscreen render target, the current
// pipeline, and the bound resources. The generated C holds an opaque `void*`
// (never dereferenced) and passes it back on every call.
struct S3DContext;

// Vertex stream layout: each setVertexBufferAt(i, buffer, offset, format)
// becomes one attribute i fed from MTLBuffer index i. `components` is 1..4
// (FLOAT_1..FLOAT_4); Metal fills the missing .zw components with 0 and .w with
// 1, matching AGAL's float4 register semantics.
struct S3DStream {
  id<MTLBuffer> buffer;
  int components;   // 1..4
  int numVertices;
  // 1 when `buffer` is BORROWED from the stream cache (s3d_bind_vertex_words):
  // the cache owns the +1 and the context must not release it as a stream upload.
  int fromCache;
  // E6 instancing: > 0 -> MTLVertexStepFunctionPerInstance (stepRate 1) in the
  // pipeline's vertex descriptor. Set by s3d_set_vertex_divisor, which also clears
  // the cached pipeline variants so the descriptor is rebuilt.
  int divisor;
};

// Persistent GPU stream cache for s3d_bind_vertex_words. WHY: without it every
// draw re-de-interleaved its attribute and allocated a fresh MTLBuffer
// (release + newBufferWithBytes) -- measured on apps/nyc-m36 as ~40% of the main
// thread (~22 ms/frame on the D3D12 arm had the same defect before its cache).
// The de-interleaved float buffers are immutable per content serial, so a static
// VertexBuffer3D uploads once and every later draw just rebinds the MTLBuffer.
// Keyed by VertexBuffer3D pointer + binding signature (stream, stride, word
// offset, components, bytes4, startVertex, numVertices); `serial` is the buffer's
// content serial (VertexBuffer3D.uploadFromVector/ByteArray bumps it), so a
// re-uploaded buffer misses and a fresh object at a recycled address (serial 0 or
// a different serial) can never hit stale bytes. Open addressing with a 16-slot
// probe window: entries are replaced in place, never removed, so no chain breaks.
#define S3D_VBC_SLOTS 8192
typedef struct S3DVBCEntry {
  id<MTLBuffer> buf;
  const void* key;
  unsigned serial;
  int stream, stride, offset, components, bytes4, sv, nv;
  int used;
} S3DVBCEntry;

// Index-buffer cache for s3d_bind_index_words: same per-draw release +
// newBufferWithBytes that the stream cache replaces. Keyed by IndexBuffer3D
// pointer + numIndices, content-checked by serial.
#define S3D_IBC_SLOTS 1024
typedef struct S3DIBCEntry {
  id<MTLBuffer> buf;
  const void* key;
  unsigned serial;
  int numIndices;
  int used;
} S3DIBCEntry;

// Metal bakes the blend state into MTLRenderPipelineState (there is no per-draw
// blend-factor call, unlike GL), but Stage3D is a state machine: setBlendFactors
// may change between two draws that share one Program3D. The context therefore
// keeps the compiled vertex/fragment functions alive and caches one pipeline per
// blend-factor pair, selected when a draw is encoded (s3d_select_pso). Without
// this the factors only took effect if they had been set before the program's
// first draw: Starling's Blend Modes demo cycled its label while the image never
// changed.
//
// The color write mask (setColorMask) is baked the same way: Metal's only knob is
// MTLRenderPipelineDescriptor.writeMask (no encoder-level equivalent, unlike GL),
// so it joins the variant key. away3d's DepthRenderer draws its depth-only
// prepass with all four channels masked off and then restores them, which
// otherwise would have written the prepass into the color target.
#define S3D_MAX_BLEND_VARIANTS 16

// One cached pipeline: the blend-factor names ("" for both = blending disabled),
// the color write mask, plus the state built for them, LRU-stamped.
typedef struct {
  char sf[32];
  char df[32];
  unsigned int writeMask;   // MTLColorWriteMask bits baked into this pipeline
  int samples;              // MTLRenderPipelineDescriptor.rasterSampleCount
  int isHalf;               // color attachment is RGBA16F instead of BGRA8
  // Colour-attachment-0 pixel format, as a comparable key. The AGAL path only
  // ever had two possibilities (BGRA8 / RGBA16F), which isHalf already encoded; a
  // native program can name RGBA32F, R32F, R16F... so the format has to join the
  // key on its own (MTLPixelFormat is small, +1000 keeps it clear of the AGAL ids).
  unsigned int fmtKey;
  // Attachments 1..7 of a native program. fmtKey only carries attachment 0, yet
  // s3d_make_pso bakes EVERY attachment's format into the pipeline, so two target
  // sets differing only above attachment 0 would otherwise share one pipeline and
  // Metal would refuse the pass. Explicit slots rather than a hash: a collision
  // here is a silently wrong pipeline, not a cache miss.
  unsigned int fmtRest[7];
  int ncolor;               // number of colour attachments the pipeline declares
  // Vertex-draw signature baked into the pipeline: per stream, 3 bits of attribute
  // components + 1 bit of step class (per-vertex vs per-instance), packed 4 bits per
  // stream. s3d_make_pso builds the MTLVertexDescriptor from the streams bound at
  // draw time, so an instanced draw and a per-vertex draw of the SAME program need
  // different pipelines. It used to wipe the variant cache on every divisor change
  // (s3d_set_vertex_divisor -> s3d_clear_variants), which apps/nyc-m36 hit on every
  // instanced/static switch: measured 19,008 full PSO rebuilds in 53,280 draws.
  unsigned int vertSig;
  id<MTLRenderPipelineState> pso;
  unsigned long stamp;
} S3DBlendVariant;

// Depth/stencil state follows the same rule, and NEEDS a cache more than the
// blend variants do: Stage3D lets a scene alternate depth state between two
// consecutive draws, and away3d does exactly that -- its chromed torus draws
// with depth=(less, write on) and its skybox with depth=(lessEqual, write off),
// so the value-dedup in s3d_set_depth ("only mark dirty when a value actually
// changes") fires on EVERY draw of that scene. Rebuilding then hands the driver a
// fresh MTLDepthStencilState per draw (measured dss=8039 across 8040 draws,
// while make_pso stayed at 2 because the pipeline cache already worked).
// Cache one state per tuple instead, LRU-bounded like the other caches.
//
// The key covers exactly what is baked into the object: depth compare/write and
// the five stencil fields plus the read/write masks. It deliberately EXCLUDES
// the stencil reference value -- Stage3D applies that per draw on the encoder
// (setStencilReferenceValue), it is not part of the state object.
#define S3D_MAX_DSS 16

typedef struct {
  int depthWrite;
  char depthCompare[32];
  char stencilFace[16];
  char stencilCompare[32];
  char bothPass[32];
  char depthFail[32];
  char dpFail[32];
  unsigned int readMask, writeMask;
  id<MTLDepthStencilState> state;
  unsigned long stamp;
} S3DDssVariant;

// One compiled program: the MSL-derived functions plus the blend variants built
// from them. Stage3D lets a scene switch Program3D between draws (away3d's
// SkyBox alternates its torus material and its skybox material on EVERY frame),
// and compiling MSL is a *driver* operation, not a cheap bind: Metal compiles
// the source, and each newRenderPipelineStateWithDescriptor: hands it a fresh
// MTLVertexDescriptor that its pipeline cache keeps. Compiling once per draw
// measured 8,000 compiles in 8,000 draws and grew the process ~62 MB/min. The
// compiled program is therefore cached per Program3D identity and merely
// SELECTED on a switch (s3d_use_program / s3d_compile), like AIR's program bind.
//
// 16 -> 128 (stage 501) -> 512 (stage 509): same LRU-size bug the D3D12 arm fixed
// at 96 and the WebGL2 arm measured at 2.7 fps with 16. On macOS/Metal, apps/nyc-m36
// keeps 138 distinct live programs (55 native lit materials + 39 mirrored AGAL
// materials + shadow/reflection/probe/sky passes); at 128 the LRU walk evicted the
// entry the next draw needed, so a full MSL compile + PSO create ran on ~24% of
// draws (AS_S3D_TRACE: full=12748 / draw=53280, 11 fps). 512 leaves room for the
// whole live set plus the one-off programs a render-to-texture pass adds; the table
// is a static array (each slot ~2 KB of variant cache), ~1 MB per context, paid
// once regardless of program count.
#define S3D_MAX_PROGRAMS 512

typedef struct {
  void* key;                // Program3D identity (never cleared: the slot's name)
  unsigned long long srcHash;    // hash of the MSL this slot was compiled from
  // The source POINTERS the slot was compiled from (see s3d_compile's fast path).
  // Both are the caller's strings (NativeProgram3D.translatedVertex/Fragment, or
  // an AGAL translation), unchanged for the lifetime of the program object.
  const char* vsText;
  const char* fsText;
  id<MTLFunction> vfn;      // owned by the slot while it is STASHED (see s3d_prog_stash)
  id<MTLFunction> ffn;
  S3DBlendVariant bvars[S3D_MAX_BLEND_VARIANTS];  // pipelines built for this program
  int nbvars;
  int ncolor;               // MRT：该片元程序的输出数（stash/load 随迁）
  unsigned long stamp;      // LRU stamp (updated on stash/load/compile)
} S3DProgramCache;

// Fragment sampler units. AGAL programs declare fs0..fs7 (Stage3D's eight texture
// registers) and the draw path binds all eight unconditionally, because a program may
// sample fs3 without ever touching fs0. The NATIVE channel has no such register file --
// its samplers are named, and the reflection hands each one an index -- so it is not
// limited to eight: an FFT ocean surface reads three displacement atlases, four slope
// atlases, the opaque scene and the planar reflection in one pass. 16 is what the
// hardware comfortably provides (Metal allows 31) and what our binding loops are written
// for; the AGAL path keeps using only the first eight.
#define S3D_MAX_TEX 16
// ---- E6 native uniform staging (Context3DNative) ----
//
// A native program's loose uniforms are folded by shader_compiler.cc
// (pack_msl_loose_uniforms) into ONE constant buffer per stage:
//
//   constant s3dLooseUniforms& s3dLooseBuffer [[buffer(0)]]
//
// whose members sit at `slot * 256` bytes, with a per-uniform alias at the top of
// the entry point. WHY: Metal's buffer argument table has 31 entries (indices
// 0..30), and giving each loose uniform its own [[buffer(N)]] made any shader
// with more than 31 of them uncompilable -- apps/nyc-m36's lit fragment shader
// declares 35 (tone mapping + shadow + fog + reflection probe), and macOS/Metal
// rejected the program every frame ("'buffer' attribute parameter is out of
// bounds: must be between 0 and 30"). Uniform blocks the compiler renumbers
// above buffer(0), so the packed buffer and the blocks never share an index.
//
// The host stages one slot per loose uniform here until the draw binds the whole
// (maxSlot+1) * 256 region at buffer(0): setVertexBytes/setFragmentBytes when the
// region is <= 4 KB (Metal's setBytes limit, and it copies into the command
// buffer), otherwise a fresh MTLBuffer (newBufferWithBytes, so an in-flight GPU
// read is never overwritten in place -- the same rule the vertex-stream upload
// follows). Slots are REFLECTION indices (dense 0..N-1), no longer Metal buffer
// indices, so the 31-entry table no longer bounds them.
//
// Caps are ENFORCED, never clamped: s3d_native_uniform returns 0 with a message
// and the AS3 layer turns that into an exception (AGENTS.md §0 -- a half-uploaded
// uniform is a wrong picture with no symptom).
// Mirror of ASC_SHADER_KIND_UNIFORM (shader_compiler.h).
#define S3D_KIND_UNIFORM 1
#define S3D_MAX_NATIVE_UNIFORM 64
#define S3D_MAX_NATIVE_PAYLOAD 256
// Uniform blocks per stage. A block lives at its reflected buffer index (the
// compiler places blocks above the packed loose-uniform buffer, starting at 1);
// the table is indexed by that reflected index.
#define S3D_MAX_NATIVE_BLOCK 16
// The stage numbers used by `asc_shader_program` reflection and therefore by
// Context3DNative_bindTexture: 0 = vertex, 1 = fragment (shader_compiler.cc
// `stage == 0 ? SpvExecutionModelVertex : ...`). The per-stage texture rows below are
// indexed by THIS enum, not by "the order the draw happens to bind them", because the
// bind arrives from the C side with the compiler's number and translating in two
// places is how a fragment sampler ends up on the vertex stage and reads black.
#define S3D_STAGE_VS 0
#define S3D_STAGE_FS 1

// Multisample companions for OFFSCREEN targets (see s3d_set_target_samples).
//
// Two different MSAA stories live in this backend and they must not be confused:
//
//  * ON-SCREEN (M10, ASC_S3D_MSAA): the drawable has no resolve target the app can
//    name, so the context owns one multisample pair (msaaColor/msaaDepthStencil) and
//    resolves it into c->target once per frame in s3d_flush. Default 1 = the exact
//    AIR path.
//  * OFFSCREEN (this table): a render target is a texture the app SAMPLES, so the
//    multisample surface has to be a separate texture that resolves back into the
//    app's own texture. The app names the level per target through
//    Context3DNative.setRenderTargetSamples, because "anti-alias this scene colour"
//    and "do not touch my FFT atlas" are both expressible and only the caller knows
//    which is which. A companion is allocated on request and released when the level
//    goes back to 1 or the target is disposed.
//
// `dirty` means "the multisample texture holds samples that are not in dest yet".
// Draws into the target only mark it; the resolve is encoded lazily -- right before
// something reads dest (a sampler bind, a mip build, a readback, the Skia composite)
// or once at the frame boundary -- because a resolve is a full target's worth of
// bandwidth and doing it per draw would multiply it by the pass count.
#define S3D_MAX_MSAA_TARGETS 32

typedef struct {
  id<MTLTexture> dest;      // the app-visible texture (sampleCount 1, CPU/sampler side)
  id<MTLTexture> msaa;      // the multisample surface passes actually render into
  int samples;
  int dirty;
} S3DRttMsaa;

// One compiled compute program (M43): the MTLComputePipelineState built from the
// MSL `kernel void compute_main`, keyed by the translated text (pointer + hash).
// S3D_MAX_CPROGS is small on purpose -- a title has a handful of kernels.
#define S3D_MAX_CPROGS 16
#define S3D_MAX_CSLOTS 32     // [[texture(n)]] / [[buffer(n)]] index space of one kernel
typedef struct {
  int used;
  const void* key;             // the translated compute text the caller owns
  unsigned long long hash;
  id<MTLComputePipelineState> pso;
  unsigned long stamp;
} S3DComputeProg;

struct S3DContext {
  id<MTLDevice> device;
  id<MTLCommandQueue> queue;
  id<MTLTexture> target;          // offscreen render target (BGRA8Unorm)
  id<MTLTexture> renderOverride;  // render-to-texture target (nil = back buffer)
  // MRT（阶段四百五十四）：slot 表，renderOverride 恒等于 rtSlots[0]。
  id<MTLTexture> rtSlots[4];
  int rtCount;
  int agalNColor;               // 当前 AGAL 程序声明的 [[color(N)]] 最大+1
  id<MTLTexture> depthStencil;    // depth32+stencil8 attachment (nil unless ASC_RENDER_DEPTH_STENCIL)
  // Depth/stencil for render-to-texture passes. The back-buffer attachment above
  // is sized to the window; a render pass requires the depth attachment to match
  // the color attachment, so an offscreen render target needs its own
  // same-size surface. Allocated lazily in s3d_set_render_target and kept until
  // the render target size changes.
  id<MTLTexture> rtDepthStencil;
  int rtDepthStencilW, rtDepthStencilH;
  // MSAA (opt-in, ASC_S3D_MSAA=2|4). On-screen passes render into msaaColor /
  // msaaDepthStencil (sampleCount = msaaCount) and resolve into `target`; a
  // render-to-texture pass ignores both (see s3d_pass_samples). msaaCount == 1
  // means the plain AIR-equivalent path.
  id<MTLTexture> msaaColor;
  id<MTLTexture> msaaDepthStencil;
  int msaaCount;
  int msaaResolvePending;   // an on-screen multisample pass was encoded this frame
  // Offscreen multisample companions (see S3DRttMsaa). Keyed by the app's own
  // texture, so depth and colour share one table: the rule "this target resolves
  // into itself" is the same for both, only the attachment slot differs.
  S3DRttMsaa mst[S3D_MAX_MSAA_TARGETS];
  int nmst;
  int width, height;
  // current pipeline (one of the cached blend variants below)
  id<MTLRenderPipelineState> pso;
  // Program kept alive for the blend variants: the last compiled functions plus
  // one pipeline per blend-factor pair seen for them.
  // The LIVE program: borrowed from the cache slot named c->progKey (see
  // s3d_prog_load), or owned here while key == NULL. s3d_prog_stash hands this
  // state back to its slot before any switch, so exactly one place owns it.
  id<MTLFunction> vfn;
  id<MTLFunction> ffn;
  S3DBlendVariant bvars[S3D_MAX_BLEND_VARIANTS];
  int nbvars;
  unsigned long bstamp;
  // Compiled-program cache (see S3DProgramCache).
  S3DProgramCache progs[S3D_MAX_PROGRAMS];
  int nprogs;
  void* progKey;            // identity of the live program (NULL = not cached)
  unsigned long long progHash;   // source hash of the live program
  const char* progVs;       // source pointers of the live program (fast-path hit)
  const char* progFs;
  unsigned long progstamp;  // LRU source for the slots
  // bound resources
  S3DStream streams[8];
  int numStreams;
  id<MTLBuffer> indexBuffer;
  int numIndices;
  // 1 when indexBuffer is BORROWED from the index cache (s3d_bind_index_words).
  int indexFromCache;
  // Persistent stream / index caches (see S3DVBCEntry / S3DIBCEntry below).
  struct S3DVBCEntry* vbc;
  struct S3DIBCEntry* ibc;
  int nibc;
  id<MTLBuffer> vc;               // vertex constants (float4 array)
  id<MTLBuffer> fc;               // fragment constants (float4 array)
  // Textures are indexed PER STAGE. Stage3D has one texture register file shared by
  // both stages (fs0..fs7 with 'tld' reaching them from a vertex program), which is
  // what the AGAL path binds -- s3d_bind_texture writes both rows. A NATIVE program's
  // samplers are named and SPIRV-Cross numbers them per stage, so a vertex-only
  // sampler and a fragment-only sampler can both be unit 0 legitimately; sharing one
  // row made whichever bound last win and the other stage sample the wrong texture.
  id<MTLTexture> videoPlanes[S3D_MAX_TEX];  // retained across draws until replaced
  id<MTLTexture> textures[2][S3D_MAX_TEX];  // [S3D_STAGE_*] -> units (0 = vertex, 1 = fragment)
  // clear color / blend
  float clearR, clearG, clearB, clearA;
  // Stage3D clear(red,green,blue,alpha,depth,stencil,mask) also carries the
  // VALUES written to the depth and stencil attachments. Starling clears the
  // stencil to Painter.DEFAULT_STENCIL_VALUE (127), NOT 0: its mask passes
  // compare EQUAL against the current reference and then increment, so a
  // stencil cleared to 0 would make the very first mask pass fail and every
  // masked object vanish.
  float clearDepthValue;
  unsigned int clearStencilValue;
  const char* blendSource;   // AS3 blend-factor name (e.g. "one"), NULL = off
  const char* blendDest;     // AS3 blend-factor name (e.g. "oneMinusSourceAlpha")
  int instanceCount;               // 1 unless drawTrianglesInstanced set it
  // ---- E6 native shader (Context3DNative; see docs/zh-cn/native-shader.md) ----
  // `nativeMode` says the LIVE program came from Context3DNative rather than from
  // AGAL. It changes three things in s3d_draw: the vc/fc constant arrays are not
  // bound (a native program's uniforms have their own [[buffer(N)]] slots and
  // buffer(0) would collide), uniforms come from nativeUniform, and the pass may
  // have more than one colour attachment.
  int nativeMode;
  int compilingNative;          // one-shot: the next s3d_compile is the native path's
  int nativeNColor;                // colour attachments the live native target set has bound
  int nativeMipLevel;              // E-G2: mip level of nativeColor attachments (0 = level 0)
  int nativeProgNColor;            // colour attachments the live native program writes
  // A native program's pipeline can only be built once its vertex streams are
  // known, and a program is USED (s3d_native_use) long before the first draw binds
  // them: the engine sets the program, then setVertexBufferAt, then draws. Building
  // the pipeline at use time therefore described ZERO attributes and Metal rejected
  // it with "Vertex attribute aPos(0) is missing from the vertex descriptor"
  // (apps/shader-m30). AGAL never hit this because its pipeline is built lazily on
  // the first draw; native mode now defers the same way.
  int nativePsoPending;
  int nativeColorFmt[8];           // MTLPixelFormat of each (0 = BGRA8Unorm)
  id<MTLTexture> nativeColor[8];   // explicit attachments; [0] nil = normal target
  id<MTLTexture> nativeDepth;      // explicit depth attachment, nil = the usual one
  unsigned char nativeUniform[2][S3D_MAX_NATIVE_UNIFORM][S3D_MAX_NATIVE_PAYLOAD];  // by stage, by binding slot
  unsigned char nativeUniformSet[2][S3D_MAX_NATIVE_UNIFORM];
  // Loose uniforms of the LIVE native program, per stage: how many packed slots
  // the program's `s3dLooseUniforms` struct covers (from s3d_native_layout), and
  // the >4KB backup buffer for the packed region (nil while setBytes suffices).
  id<MTLBuffer> nativeLoose[2];
  int nativeLooseSlots[2];
  int nativeLooseDirty[2];
  // Uniform BLOCKS (`layout(std140) uniform Block {...}`), by stage and by the
  // [[buffer(N)]] index SPIRV-Cross gave them. A block is an MTLBuffer rather than
  // setVertexBytes/setFragmentBytes because its size is the author's, not ours: a
  // 400-byte camera block must not be squeezed into the fixed uniform payload.
  id<MTLBuffer> nativeBlock[2][S3D_MAX_NATIVE_BLOCK];
  int nativeBlockBytes[2][S3D_MAX_NATIVE_BLOCK];
  int clearPending;                // set by s3d_clear, consumed by the next s3d_draw
  // Per-attachment clear flags for the next draw (Stage3D's clear() takes a
  // Context3DClearMask: COLOR=1/DEPTH=2/STENCIL=4). Each applies to exactly one
  // draw; afterwards the render pass loads instead of clearing.
  int clearColor, clearDepth, clearStencil;
  // Depth test / culling (Stage3D state machine, applied when the draw is encoded).
  int depthWrite;                  // setDepthTest's depthMask
  const char* depthCompare;        // Context3DCompareMode name, NULL = "always"
  const char* cullMode;            // Context3DTriangleFace name, NULL = no culling
  // Stencil: compare mode + the three actions (both-pass / depth-fail /
  // depth-pass-stencil-fail) + reference and masks. Starling's masking drives
  // this state: draw the mask shape with INCREMENT_SATURATE (compare ALWAYS) to
  // stamp it into the stencil, then draw the masked content with compare EQUAL
  // against the incremented reference value.
  const char* stencilFace;
  const char* stencilCompare;
  const char* stencilBothPass;
  const char* stencilDepthFail;
  const char* stencilDepthPassStencilFail;
  unsigned int stencilRef, stencilReadMask, stencilWriteMask;
  // Scissor rectangle in DEVICE pixels (setScissorRectangle is in stage units;
  // the C side scales it by backBufferWidth/logicalWidth before forwarding).
  int scissorOn, scissorX, scissorY, scissorW, scissorH;
  // setColorMask: which channels the following draws may write (1 = write).
  // Metal has no encoder-level colorWriteMask, so it is baked into the pipeline
  // variant (see S3DBlendVariant.writeMask); away3d renders its depth-only
  // prepass with all four channels masked off and then restores them.
  int colorMaskR, colorMaskG, colorMaskB, colorMaskA;
  // Sampler state per texture unit (setSamplerStateAt): filter/wrap/mip as small
  // enums, resolved to a cached MTLSamplerState when a draw is encoded. The
  // generated MSL declares one sampler per sampled texture register
  // (smpN [[sampler(N)]]), so each unit's state is bound at its own index (see
  // s3d_draw).
  // Sampler STATE is per (stage, unit) even though Stage3D's register file is not.
  // Metal keeps sampler tables per stage, and SPIRV-Cross numbers native samplers per
  // stage, so a fragment program's sampler 0 and a vertex program's sampler 0 are two
  // different samplers that happen to share a number: an FFT ocean surface reads
  // repeat-wrapped displacement atlases in the vertex program and a clamp-wrapped
  // screen texture at sampler 0 in the fragment program. One row for both silently
  // gave one of them the other's wrap mode. AGAL's setSamplerStateAt still writes
  // BOTH rows (one register file, per Stage3D semantics); only native programs, which
  // know their stage, can differ.
  int samplerFilter[2][S3D_MAX_TEX];  // 0 = linear, 1 = nearest
  int samplerWrap[2][S3D_MAX_TEX];    // 0 = clamp, 1 = repeat
  int samplerMip[2][S3D_MAX_TEX];     // 0 = none, 1 = nearest, 2 = linear
  int samplerStateSet[2][S3D_MAX_TEX];// whether a state was set for this stage+unit
  // Highest unit touched since the last reset, +1. s3d_draw binds at least 8
  // units (every AGAL program's fs0..fs7) and no more than needed: a native
  // program may legitimately declare more samplers than AGAL's eight registers
  // (an FFT ocean surface reads 3 displacement atlases, 4 slope atlases, the
  // opaque scene and the reflection), and binding 16 sampler states per draw
  // for the AGAL path would be pure waste.
  int texUnitsUsed[2];
  // Whether the texture bound at each unit actually owns a mip chain. Reported
  // by s3d_bind_texture (the AS texture knows: it built the chain when the app
  // supplied a mip level > 0), and consulted by s3d_draw to reproduce AIR's
  // "mip-filtered sample on a chainless texture drops the draw" rule.
  int texHasMips[2][S3D_MAX_TEX];
  id<MTLSamplerState> samplerCache[2][2][3];  // [filter][wrap][mip]
  id<MTLDepthStencilState> dss;    // BORROWED from a dssv[] slot (see below)
  int dssDirty;                    // (re)select before the next draw
  // Keyed depth/stencil cache. c->dss is borrowed from one of these slots, so
  // the slots own the +1 and s3d_destroy releases them there -- releasing c->dss
  // separately would be a double free.
  S3DDssVariant dssv[S3D_MAX_DSS];
  int ndss;
  unsigned long dssstamp;
  // Fragment samplers. The AGAL->MSL translator declares one shared sampler per
  // program by default, and the encoder MUST bind a sampler state at every index
  // the shader declares — leaving one unbound made Metal reject the whole draw
  // ("missing Sampler binding at index 0 for smp[0]"), which is why
  // 3D-transformed sprites (Sprite 3D's cube) never appeared. Linear
  // min/mag/mip with clamp-to-edge matches Starling's default texture smoothing.
  id<MTLSamplerState> samplerLinear;
  id<MTLSamplerState> samplerNearest;
  // ---- per-frame command batching ----
  // Stage3D makes every drawTriangles a separate render pass, and this backend
  // used to commit + waitUntilCompleted for each one. That serialized the CPU
  // against the GPU: measured 0.04 ms of GPU work against ~0.5 ms of pure
  // round-trip latency per draw, i.e. a scene issuing 5 draws/frame threw away
  // ~2.5 ms/frame (a third of a 120 Hz budget) waiting. A batch holds ONE
  // command buffer open across every draw of a frame; the per-draw encoders are
  // appended to it and the batch is committed once at the frame boundary
  // (s3d_flush), so the CPU encodes the whole frame while the GPU executes it
  // and blocks at most once per frame instead of once per draw.
  //
  // Deferring the wait is safe because every upload creates a NEW MTLBuffer /
  // MTLTexture (newBufferWithBytes / newTextureWithDescriptor) instead of
  // mutating one in place, and a command buffer retains every resource its
  // encoders reference until it completes — so releasing the context's own +1
  // during the frame cannot free memory the GPU still reads.
  id<MTLCommandBuffer> batch;      // open command buffer (nil = nothing pending)
  // ---- compute channel (M43, asaot3d/docs/gpu-compute-design.md) ----
  id<MTLComputePipelineState> cpso;   // live compute pipeline (retained by a cprogs slot)
  const void* cprogKey;               // the translated text the live program was built from
  unsigned long long cprogHash;
  unsigned char cuniform[S3D_MAX_CSLOTS][S3D_MAX_NATIVE_PAYLOAD];  // by [[buffer(n)]] index
  unsigned char cuniformSet[S3D_MAX_CSLOTS];
  id<MTLTexture> ctex[S3D_MAX_CSLOTS];  // storage images by [[texture(n)]] index
  id<MTLBuffer> cbuf[S3D_MAX_CSLOTS];   // read-only storage buffers by [[buffer(n)]] index
  int cbufLen[S3D_MAX_CSLOTS];
  S3DComputeProg cprogs[S3D_MAX_CPROGS];
  int ncprogs;
  unsigned long cprogstamp;
};

// Blend-variant pipeline cache (defined with the blend-factor mapping further
// down, but needed by the lifecycle/compile/draw entry points): every helper
// bakes the blend state into an MTLRenderPipelineState, since Metal has no
// per-draw blend-factor call.
static void s3d_factor_key(char* dst, const char* name);
static id<MTLRenderPipelineState> s3d_make_pso(S3DContext* c, const char* blendSource, const char* blendDest, unsigned int writeMask, int samples, int isHalf, NSError** err);
static void s3d_clear_variants(S3DContext* c);
static void s3d_prog_release(S3DProgramCache* e);
static void s3d_prog_stash(S3DContext* c);
static void s3d_prog_load(S3DContext* c, int idx);
static void s3d_select_pso(S3DContext* c);

// ---- lifecycle ----

// Allocate (or reallocate) the depth32float+stencil8 attachment. Only present
// when the build manifest sets ASC_RENDER_DEPTH_STENCIL (the AIR
// <depthAndStencil>true</depthAndStencil> flag). Depth/stencil is GPU-only —
// never read back to the CPU — so it uses private storage (the fastest on
// Apple Silicon) unlike the BGRA8 target which is shared for readback.
static id<MTLTexture> s3d_make_depth_stencil(id<MTLDevice> device, int width, int height) {
  MTLTextureDescriptor* td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatDepth32Float_Stencil8
      width:width height:height mipmapped:NO];
  td.usage = MTLTextureUsageRenderTarget;
  td.storageMode = MTLStorageModePrivate;
  return [device newTextureWithDescriptor:td];
}

// ---- MSAA (M10 of asaot3d) ------------------------------------------------//
// AIR's Stage3D has no anti-aliasing knob at all, so this is an OPT-IN
// divergence: ASC_S3D_MSAA=2|4 turns on multisampling for ON-SCREEN passes, and
// the default (unset or 1) keeps the exact single-sample path AIR renders.
// Render-to-texture passes (renderOverride -- shadow maps, drawToBitmapData)
// always stay single-sample: their textures are created sampleCount 1 and Metal
// requires every attachment of a pass to match.
//
// The multisample colour buffer resolves into c->target at the end of every
// pass, so the CPU readback / compositing paths see ordinary resolved pixels.
static int s3d_msaa_from_env(void) {
  const char* v = getenv("ASC_S3D_MSAA");
  if (v == NULL || v[0] == '\0') return 1;
  int n = atoi(v);
  if (n == 2 || n == 4) return n;
  return 1;
}

// Allocate (or reallocate) the multisample colour + depth pair. `n <= 1`
// releases both and leaves the context single-sample.
static void s3d_alloc_msaa(S3DContext* c, int w, int h) {
  if (c->msaaColor != nil) { [c->msaaColor release]; c->msaaColor = nil; }
  if (c->msaaDepthStencil != nil) { [c->msaaDepthStencil release]; c->msaaDepthStencil = nil; }
  if (c->msaaCount <= 1 || w <= 0 || h <= 0) return;
#ifdef ASC_RENDER_DEPTH_STENCIL
  MTLTextureDescriptor* cd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
      width:w height:h mipmapped:NO];
  cd.textureType = MTLTextureType2DMultisample;
  cd.sampleCount = (NSUInteger)c->msaaCount;
  cd.usage = MTLTextureUsageRenderTarget;
  // Private storage: the resolved image lands in c->target (Shared, CPU
  // readable); the multisample buffer itself is never read back.
  cd.storageMode = MTLStorageModePrivate;
  c->msaaColor = [c->device newTextureWithDescriptor:cd];

  MTLTextureDescriptor* dd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatDepth32Float_Stencil8
      width:w height:h mipmapped:NO];
  dd.textureType = MTLTextureType2DMultisample;
  dd.sampleCount = (NSUInteger)c->msaaCount;
  dd.usage = MTLTextureUsageRenderTarget;
  dd.storageMode = MTLStorageModePrivate;
  c->msaaDepthStencil = [c->device newTextureWithDescriptor:dd];
#else
  (void)c;
#endif
}

// ---- offscreen multisample companions (see S3DRttMsaa) --------------------

static int s3d_is_depth_format(MTLPixelFormat f) {
  return f == MTLPixelFormatDepth32Float || f == MTLPixelFormatDepth32Float_Stencil8
      || f == MTLPixelFormatDepth16Unorm;
}

static S3DRttMsaa* s3d_msaa_find(S3DContext* c, id<MTLTexture> dest) {
  if (dest == nil) return NULL;
  for (int i = 0; i < c->nmst; i++) if (c->mst[i].dest == dest) return &c->mst[i];
  return NULL;
}

// Drop a slot's multisample surface (never the app's texture: that one is owned by
// Texture->gpu and freed by s3d_destroy_texture).
static void s3d_msaa_clear_slot(S3DRttMsaa* s) {
  if (s->msaa != nil) [s->msaa release];
  s->msaa = nil;
  s->dest = nil;
  s->samples = 0;
  s->dirty = 0;
}

// Give `dest` a multisample surface of `samples` samples. Returns the slot, or NULL
// when the device refuses that sample count / format (reported: a level the device
// cannot honour must never look like it was applied).
static S3DRttMsaa* s3d_msaa_attach(S3DContext* c, id<MTLTexture> dest, int samples) {
  if (dest == nil || samples <= 1) return NULL;
  if (![c->device supportsTextureSampleCount:(NSUInteger)samples]) {
    fprintf(stderr, "stage3d_glue: %d samples is not supported by this Metal device; "
            "the render target stays single-sample\n", samples);
    return NULL;
  }
  S3DRttMsaa* s = s3d_msaa_find(c, dest);
  if (s == NULL) {
    if (c->nmst >= S3D_MAX_MSAA_TARGETS) {
      fprintf(stderr, "stage3d_glue: at most %d multisampled render targets are tracked; "
              "this target stays single-sample\n", S3D_MAX_MSAA_TARGETS);
      return NULL;
    }
    s = &c->mst[c->nmst++];
    s->dest = dest;
    s->msaa = nil;
    s->samples = 0;
    s->dirty = 0;
  }
  if (s->msaa != nil && s->samples == samples) return s;
  if (s->msaa != nil) { [s->msaa release]; s->msaa = nil; }
  s->samples = 0;
  s->dirty = 0;
  // A multisample texture is never mipmapped and never CPU-visible: only the resolve
  // destination is sampled, and the samples live in tile/device memory.
  MTLTextureDescriptor* d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:dest.pixelFormat
      width:dest.width height:dest.height mipmapped:NO];
  d.textureType = MTLTextureType2DMultisample;
  d.sampleCount = (NSUInteger)samples;
  d.usage = MTLTextureUsageRenderTarget;
  d.storageMode = MTLStorageModePrivate;
  id<MTLTexture> m = [c->device newTextureWithDescriptor:d];
  if (m == nil) {
    fprintf(stderr, "stage3d_glue: could not allocate a %dx%d %d-sample companion "
            "(format %lu); the target stays single-sample\n",
            (int)dest.width, (int)dest.height, samples, (unsigned long)dest.pixelFormat);
    return NULL;
  }
  s->msaa = m;
  s->samples = samples;
  return s;
}

// Encode the resolve of one target into the frame's batch. Metal has no blit
// resolve: the only way to express one is a render pass whose attachment is the
// multisample texture and whose store action resolves it. The pass draws nothing,
// so loadAction=Load is required -- the resolve reads what earlier passes stored.
static void s3d_msaa_resolve_slot(S3DContext* c, S3DRttMsaa* s) {
  if (s == NULL || s->msaa == nil || !s->dirty) return;
  if (c->batch == nil) c->batch = [[c->queue commandBuffer] retain];
  if (c->batch == nil) return;
  @autoreleasepool {
    MTLRenderPassDescriptor* rp = [MTLRenderPassDescriptor renderPassDescriptor];
    if (s3d_is_depth_format(s->dest.pixelFormat)) {
      rp.depthAttachment.texture = s->msaa;
      rp.depthAttachment.loadAction = MTLLoadActionLoad;
      rp.depthAttachment.storeAction = MTLStoreActionMultisampleResolve;
      rp.depthAttachment.resolveTexture = s->dest;
    } else {
      rp.colorAttachments[0].texture = s->msaa;
      rp.colorAttachments[0].loadAction = MTLLoadActionLoad;
      rp.colorAttachments[0].storeAction = MTLStoreActionMultisampleResolve;
      rp.colorAttachments[0].resolveTexture = s->dest;
    }
    id<MTLRenderCommandEncoder> e = [c->batch renderCommandEncoderWithDescriptor:rp];
    if (e != nil) [e endEncoding];
  }
  s->dirty = 0;
}

// Resolve one texture if it has uncommitted samples. Called right before anything
// READS the texture, so the reader sees resolved pixels in the same command buffer.
static void s3d_msaa_resolve_texture(S3DContext* c, id<MTLTexture> tex) {
  if (tex == nil) return;
  s3d_msaa_resolve_slot(c, s3d_msaa_find(c, tex));
}

// Settle every target at a frame boundary, so the next frame's first read (and any
// CPU readback / Skia composite) sees the last frame's samples.
static void s3d_msaa_resolve_all(S3DContext* c) {
  for (int i = 0; i < c->nmst; i++) s3d_msaa_resolve_slot(c, &c->mst[i]);
}

// The sample count the NEXT encoded pass will use.
//
// Three cases, in this order: an offscreen target the app asked to multisample
// (per-target companions), an on-screen pass (the context's own pair), everything
// else single-sample. A per-target pass is only multisampled when EVERY attachment
// it writes can be: Metal requires one sample count for the whole pass, so a
// mismatched depth or MRT slot would make the pass invalid rather than partly
// resolved. The validation is repeated from s3d_draw's descriptor builder by
// construction -- both call THIS function -- so the pipeline's rasterSampleCount
// can never disagree with the attachments it is about to be used with.
static int s3d_pass_samples(S3DContext* c) {
  if (c->nativeMode && c->nativeColor[0] != nil) {
    S3DRttMsaa* s0 = s3d_msaa_find(c, c->nativeColor[0]);
    if (s0 == NULL) return 1;
    const int n = s0->samples;
    for (int i = 1; i < c->nativeNColor && i < 8; i++) {
      S3DRttMsaa* si = s3d_msaa_find(c, c->nativeColor[i]);
      if (si == NULL || si->samples != n) return 1;
    }
    if (c->nativeDepth != nil) {
      S3DRttMsaa* sd = s3d_msaa_find(c, c->nativeDepth);
      if (sd == NULL || sd->samples != n) return 1;
    }
    return n;
  }
  if (c->renderOverride != nil) return 1;
  if (c->msaaColor == nil || c->msaaDepthStencil == nil) return 1;
  return c->msaaCount;
}

// Apply a still-pending clear to the CURRENT target with a zero-draw render pass.
//
// Stage3D's clear() is not immediate: s3d_clear only records the values, and the
// pass that performs the clear is the NEXT draw's (loadAction = Clear) so that
// Starling's "one clear, thousands of draws" model does not re-clear per draw.
// That is fine as long as something is drawn -- but a clear followed by ZERO
// draws never gets a pass at all, and the target then keeps whatever the driver
// left in a freshly allocated private texture (all zeros). AIR applies clear() to
// the bound target regardless of what follows, so the two diverge exactly on the
// empty pass. Measured consequence (asaot3d apps/shadow-m13, identical sources):
// a shadow-casting directional light with NO shadow caster in the scene leaves
// the shadow map at zeros, the packed [0,1] depth decodes as 0.0 = "nearer than
// any fragment", and the whole shadow frustum is judged occluded -- ground
// 11.8/255 on AOT vs 31.8/255 on AIR for the same frame. Clearing the map to 1
// (farthest) is what makes "nothing cast" mean "no shadow".
//
// The pass is emitted in-order into the frame's batch, so it lands before any
// draw that samples the target (the submission order of one command buffer).
static void s3d_apply_pending_clear(S3DContext* c) {
  if (!c->clearPending) return;
  const int wantColor = c->clearColor;
  const int wantDepth = c->clearDepth;
  const int wantStencil = c->clearStencil;
  // Consume the flags first: everything below may return early, and a stale
  // pending clear would then leak into an unrelated later pass.
  c->clearPending = 0; c->clearColor = 0; c->clearDepth = 0; c->clearStencil = 0;
  if (c->queue == nil) return;
  if (!wantColor && !wantDepth && !wantStencil) return;
  @autoreleasepool {
    if (c->batch == nil) c->batch = [[c->queue commandBuffer] retain];
    if (c->batch == nil) return;
    MTLRenderPassDescriptor* rp = [MTLRenderPassDescriptor renderPassDescriptor];
    // An offscreen pass is single-sample unless its target asked otherwise; an
    // on-screen one may be multisampled, in which case the clear has to land in the
    // multisample buffer AND resolve down so the visible surface keeps the colour
    // (the same shape as the mip-drop path in s3d_draw).
    const int msaa = s3d_pass_samples(c);
    id<MTLTexture> a0 = (c->nativeMode && c->nativeColor[0] != nil) ? c->nativeColor[0]
                     : (c->renderOverride != nil ? c->renderOverride : c->target);
    S3DRttMsaa* slot = (msaa > 1 && c->nativeMode) ? s3d_msaa_find(c, a0) : NULL;
    if (slot != NULL) {
      // The clear lands in the companion and resolves into the app's texture in the
      // same pass: a cleared target with no draw after it must still be cleared, and
      // that is exactly the case this function exists for (see its header).
      rp.colorAttachments[0].texture = slot->msaa;
      rp.colorAttachments[0].resolveTexture = a0;
      rp.colorAttachments[0].storeAction = MTLStoreActionMultisampleResolve;
      slot->dirty = 0;
    } else if (msaa > 1) {
      rp.colorAttachments[0].texture = c->msaaColor;
      rp.colorAttachments[0].resolveTexture = c->target;
      rp.colorAttachments[0].storeAction = MTLStoreActionMultisampleResolve;
      c->msaaResolvePending = 0;
    } else {
      rp.colorAttachments[0].texture = a0;
      rp.colorAttachments[0].storeAction = MTLStoreActionStore;
    }
    rp.colorAttachments[0].loadAction = wantColor ? MTLLoadActionClear : MTLLoadActionLoad;
    rp.colorAttachments[0].clearColor = MTLClearColorMake((double)c->clearR, (double)c->clearG, (double)c->clearB, (double)c->clearA);
    // MRT：clear 作用于全部活跃附件（adl 实测）。
    for (int ai = 1; ai < c->rtCount && ai < 4; ai++) {
      rp.colorAttachments[ai].texture = c->rtSlots[ai];
      rp.colorAttachments[ai].loadAction = wantColor ? MTLLoadActionClear : MTLLoadActionLoad;
      rp.colorAttachments[ai].clearColor = MTLClearColorMake((double)c->clearR, (double)c->clearG, (double)c->clearB, (double)c->clearA);
      rp.colorAttachments[ai].storeAction = MTLStoreActionStore;
    }
    id<MTLTexture> ds = c->renderOverride != nil ? c->rtDepthStencil
                        : (msaa > 1 ? c->msaaDepthStencil : c->depthStencil);
    if (c->nativeMode && c->nativeDepth != nil) {
      ds = c->nativeDepth;
      S3DRttMsaa* dslot = slot != NULL ? s3d_msaa_find(c, c->nativeDepth) : NULL;
      if (dslot != NULL) { ds = dslot->msaa; dslot->dirty = 1; }
    }
    if (ds != nil && (wantDepth || wantStencil)) {
      rp.depthAttachment.texture = ds;
      rp.depthAttachment.loadAction = wantDepth ? MTLLoadActionClear : MTLLoadActionLoad;
      rp.depthAttachment.clearDepth = (double)c->clearDepthValue;
      rp.depthAttachment.storeAction = MTLStoreActionStore;
      // The stencil slot mirrors the pipeline (see s3d_make_pso): a depth-only
      // texture -- which an offscreen render target may well carry -- declared on
      // both slots makes Metal drop the depth attachment entirely. The context's
      // own depth/stencil is packed, so this only ever skips a foreign depth-only
      // target; it is the same guard the native pass uses.
      if (ds.pixelFormat == MTLPixelFormatDepth32Float_Stencil8) {
        rp.stencilAttachment.texture = ds;
        rp.stencilAttachment.loadAction = wantStencil ? MTLLoadActionClear : MTLLoadActionLoad;
        rp.stencilAttachment.clearStencil = (uint32_t)c->clearStencilValue;
        rp.stencilAttachment.storeAction = MTLStoreActionStore;
      }
    }
    id<MTLRenderCommandEncoder> e = [c->batch renderCommandEncoderWithDescriptor:rp];
    if (e != nil) [e endEncoding];
  }
}


// Create a fragment sampler state (linear or nearest); clamp-to-edge addressing
// and a full 0..maxLod range (a texture uploaded without mipmaps clamps to
// level 0 automatically).
static id<MTLSamplerState> s3d_make_sampler(id<MTLDevice> device, bool linear) {
  MTLSamplerDescriptor* sd = [[MTLSamplerDescriptor alloc] init];
  sd.minFilter = linear ? MTLSamplerMinMagFilterLinear : MTLSamplerMinMagFilterNearest;
  sd.magFilter = linear ? MTLSamplerMinMagFilterLinear : MTLSamplerMinMagFilterNearest;
  sd.mipFilter = linear ? MTLSamplerMipFilterLinear : MTLSamplerMipFilterNearest;
  sd.sAddressMode = MTLSamplerAddressModeClampToEdge;
  sd.tAddressMode = MTLSamplerAddressModeClampToEdge;
  sd.lodMinClamp = 0.0f;
  sd.lodMaxClamp = FLT_MAX;
  id<MTLSamplerState> st = [device newSamplerStateWithDescriptor:sd];
  [sd release];
  return st;
}

// ---- Stage3D state -> Metal enums ------------------------------------------
//
// Stage3D exposes its state through AS3 enum *strings* (Context3DCompareMode,
// Context3DStencilAction, Context3DTriangleFace, Context3DWrapMode,
// Context3DTextureFilter, Context3DMipFilter). The string values below are the
// ones the port emits (verified against adl) — e.g. "lessEqual",
// "incrementSaturate", "frontAndBack", "mipnearest".
static MTLCompareFunction s3d_compare(const char* name) {
  if (name == NULL) return MTLCompareFunctionAlways;
  if (!strcmp(name, "never")) { return MTLCompareFunctionNever; }
  if (!strcmp(name, "less")) { return MTLCompareFunctionLess; }
  if (!strcmp(name, "equal")) { return MTLCompareFunctionEqual; }
  if (!strcmp(name, "lessEqual")) { return MTLCompareFunctionLessEqual; }
  if (!strcmp(name, "greater")) { return MTLCompareFunctionGreater; }
  if (!strcmp(name, "notEqual")) { return MTLCompareFunctionNotEqual; }
  if (!strcmp(name, "greaterEqual")) { return MTLCompareFunctionGreaterEqual; }
  return MTLCompareFunctionAlways;
}

static MTLStencilOperation s3d_stencil_op(const char* name) {
  if (name == NULL) return MTLStencilOperationKeep;
  if (!strcmp(name, "keep")) { return MTLStencilOperationKeep; }
  if (!strcmp(name, "zero")) { return MTLStencilOperationZero; }
  if (!strcmp(name, "replace")) { return MTLStencilOperationReplace; }
  // Stage3D's SET writes the reference value like REPLACE; Metal has no separate
  // SET op, so both map to Replace.
  if (!strcmp(name, "set")) { return MTLStencilOperationReplace; }
  if (!strcmp(name, "incrementSaturate")) { return MTLStencilOperationIncrementClamp; }
  if (!strcmp(name, "decrementSaturate")) { return MTLStencilOperationDecrementClamp; }
  if (!strcmp(name, "invert")) { return MTLStencilOperationInvert; }
  if (!strcmp(name, "incrementWrap")) { return MTLStencilOperationIncrementWrap; }
  if (!strcmp(name, "decrementWrap")) { return MTLStencilOperationDecrementWrap; }
  return MTLStencilOperationKeep;
}

// Rebuild the cached MTLDepthStencilState from the recorded Stage3D state.
// Metal needs one even when there is no stencil test, otherwise the depth
// compare/write state would be undefined (and a pipeline with a depth attachment
// would fail validation).
// Copy a (possibly NULL) state name into a fixed key buffer. The recorded
// pointers are caller-owned and may be transient, so the cache key owns its copy
// -- the previous design kept the raw pointer in c->depthCompare and compared it
// with strcmp, which worked only because the generated C happens to pass string
// literals.
static void s3d_key_str(char* dst, size_t cap, const char* s) {
  if (s == NULL) { dst[0] = '\0'; return; }
  size_t n = strlen(s);
  if (n >= cap) n = cap - 1;
  memcpy(dst, s, n);
  dst[n] = '\0';
}

// Select (or build, on first use) the depth/stencil state matching what is
// recorded on the context. Mirrors s3d_select_pso: a state setter between two
// draws now lands on a cached object instead of allocating a driver object.
static void s3d_select_dss(S3DContext* c) {
  char dc[32], sf[16], sc[32], bp[32], df[32], dp[32];
  s3d_key_str(dc, sizeof dc, c->depthCompare);
  s3d_key_str(sf, sizeof sf, c->stencilFace);
  s3d_key_str(sc, sizeof sc, c->stencilCompare);
  s3d_key_str(bp, sizeof bp, c->stencilBothPass);
  s3d_key_str(df, sizeof df, c->stencilDepthFail);
  s3d_key_str(dp, sizeof dp, c->stencilDepthPassStencilFail);
  int dw = c->depthWrite ? 1 : 0;
  for (int i = 0; i < c->ndss; i++) {
    S3DDssVariant* v = &c->dssv[i];
    if (v->depthWrite == dw && strcmp(v->depthCompare, dc) == 0 &&
        strcmp(v->stencilFace, sf) == 0 && strcmp(v->stencilCompare, sc) == 0 &&
        strcmp(v->bothPass, bp) == 0 && strcmp(v->depthFail, df) == 0 &&
        strcmp(v->dpFail, dp) == 0 &&
        v->readMask == c->stencilReadMask && v->writeMask == c->stencilWriteMask) {
      v->stamp = ++c->dssstamp;
      c->dss = v->state;
      c->dssDirty = 0;
      return;
    }
  }
  asc_tr_dss++;
  MTLDepthStencilDescriptor* dd = [[MTLDepthStencilDescriptor alloc] init];
  dd.depthCompareFunction = s3d_compare(c->depthCompare);
  dd.depthWriteEnabled = c->depthWrite ? YES : NO;
  if (c->stencilCompare != NULL) {
    MTLStencilDescriptor* sd = [[MTLStencilDescriptor alloc] init];
    sd.stencilCompareFunction = s3d_compare(c->stencilCompare);
    sd.depthStencilPassOperation = s3d_stencil_op(c->stencilBothPass);
    sd.depthFailureOperation = s3d_stencil_op(c->stencilDepthFail);
    sd.stencilFailureOperation = s3d_stencil_op(c->stencilDepthPassStencilFail);
    sd.readMask = c->stencilReadMask;
    sd.writeMask = c->stencilWriteMask;
    // Stage3D selects the face being tested/culled; Metal keeps separate front
    // and back stencil descriptors, so mirror the same state onto the selected
    // face(s). "frontAndBack" (Starling's masking) drives both.
    bool useFront = true, useBack = true;
    if (c->stencilFace != NULL && !strcmp(c->stencilFace, "front")) useBack = false;
    else if (c->stencilFace != NULL && !strcmp(c->stencilFace, "back")) useFront = false;
    if (useFront) dd.frontFaceStencil = sd;
    if (useBack) dd.backFaceStencil = sd;
    [sd release];
  }
  id<MTLDepthStencilState> ns = [c->device newDepthStencilStateWithDescriptor:dd];
  [dd release];
  if (ns == nil) {
    // Keep the previously bound state rather than dropping to "no depth test":
    // a wrong-but-defined depth compare beats an unbounded draw, and the caller
    // gets the same loud-ish signal as the pipeline path below.
    fprintf(stderr, "stage3d_glue: depth/stencil state create failed\n");
    c->dssDirty = 0;
    return;
  }
  int idx;
  if (c->ndss < S3D_MAX_DSS) {
    idx = c->ndss++;
  } else {
    // Cache full: evict the least recently used tuple. away3d/Starling use a
    // handful of depth/stencil combinations, so this only guards a pathological
    // program.
    idx = 0;
    for (int i = 1; i < c->ndss; i++) if (c->dssv[i].stamp < c->dssv[idx].stamp) idx = i;
    if (c->dssv[idx].state != nil) [c->dssv[idx].state release];
  }
  S3DDssVariant* v = &c->dssv[idx];
  v->depthWrite = dw;
  memcpy(v->depthCompare, dc, sizeof dc);
  memcpy(v->stencilFace, sf, sizeof sf);
  memcpy(v->stencilCompare, sc, sizeof sc);
  memcpy(v->bothPass, bp, sizeof bp);
  memcpy(v->depthFail, df, sizeof df);
  memcpy(v->dpFail, dp, sizeof dp);
  v->readMask = c->stencilReadMask;
  v->writeMask = c->stencilWriteMask;
  v->state = ns;
  v->stamp = ++c->dssstamp;
  c->dss = ns;
  c->dssDirty = 0;
}

// Cached sampler state for one (filter, wrap, mip) combination.
static id<MTLSamplerState> s3d_sampler_for(S3DContext* c, int filter, int wrap, int mip) {
  if (filter < 0 || filter > 1) filter = 0;
  if (wrap < 0 || wrap > 1) wrap = 0;
  if (mip < 0 || mip > 2) mip = 0;
  if (c->samplerCache[filter][wrap][mip] != nil) return c->samplerCache[filter][wrap][mip];
  MTLSamplerDescriptor* sd = [[MTLSamplerDescriptor alloc] init];
  sd.minFilter = filter == 1 ? MTLSamplerMinMagFilterNearest : MTLSamplerMinMagFilterLinear;
  sd.magFilter = filter == 1 ? MTLSamplerMinMagFilterNearest : MTLSamplerMinMagFilterLinear;
  sd.mipFilter = mip == 0 ? MTLSamplerMipFilterNotMipmapped
               : (mip == 1 ? MTLSamplerMipFilterNearest : MTLSamplerMipFilterLinear);
  MTLSamplerAddressMode mode = wrap == 1 ? MTLSamplerAddressModeRepeat : MTLSamplerAddressModeClampToEdge;
  sd.sAddressMode = mode;
  sd.tAddressMode = mode;
  sd.lodMinClamp = 0.0f;
  sd.lodMaxClamp = FLT_MAX;
  id<MTLSamplerState> st = [c->device newSamplerStateWithDescriptor:sd];
  [sd release];
  asc_tr_smpmiss++;
  c->samplerCache[filter][wrap][mip] = st;
  return st;
}

// Live contexts. `s3d_destroy_texture` releases an MTLTexture whose +1 is owned
// by the AS texture object, but a context may still hold it BORROWED in a
// sampler slot or as the render override (e.g. Starling uploaded a new bitmap
// into the same AS texture, or disposed a filter helper texture while it was
// still the last-bound sampler). Binding a released MTLTexture crashes inside
// -[AGXG...FamilyRenderContext setFragmentTexture:atIndex:] (objc_retain on a
// dangling pointer, EXC_BAD_ACCESS). So every context registers itself and a
// destroyed texture scrubs itself out of every binding first.
#define S3D_MAX_CTX 4
static S3DContext* s3d_live[S3D_MAX_CTX];
static int s3d_live_n = 0;

static void s3d_register_ctx(S3DContext* c) {
  if (s3d_live_n < S3D_MAX_CTX) s3d_live[s3d_live_n++] = c;
}
static void s3d_unregister_ctx(S3DContext* c) {
  for (int i = 0; i < s3d_live_n; i++)
    if (s3d_live[i] == c) { s3d_live[i] = s3d_live[--s3d_live_n]; return; }
}
static void s3d_unbind_texture_everywhere(id<MTLTexture> t) {
  if (t == nil) return;
  for (int k = 0; k < s3d_live_n; k++) {
    S3DContext* c = s3d_live[k];
    for (int st = 0; st < 2; st++)
      for (int i = 0; i < S3D_MAX_TEX; i++)
        if (c->textures[st][i] == t) { c->textures[st][i] = nil; c->texHasMips[st][i] = 0; }
    if (c->renderOverride == t) c->renderOverride = nil;
    for (int i = 0; i < 4; i++) if (c->rtSlots[i] == t) c->rtSlots[i] = nil;
    for (int i = 0; i < S3D_MAX_CSLOTS; i++) if (c->ctex[i] == t) c->ctex[i] = nil;
  }
}

// Commit the pending per-frame batch. `wait` = also block the CPU until the GPU
// finished it. No-op when no draws were batched since the last flush.
//
// Two flavours, because only one of them has to wait:
//
//   s3d_flush (wait=1)   -- before anything READS the target with the CPU: a
//   getBytes readback, or a resize/destroy that swaps the target out from under
//   a still-writing GPU. AIR's "readback returns what was drawn" needs it.
//   s3d_flush_async (0)  -- the frame boundary (present / the window loop). It
//   only has to make the target's writes VISIBLE TO THE GPU COMPOSITOR, and that
//   no longer needs a CPU round trip: since stage 114 the batch runs on the same
//   MTLCommandQueue as Skia's compositor (sk_mtl_shared_queue), and Metal
//   serializes the command buffers of one queue by submission order while
//   inserting the dependency barriers for the target (which keeps the default
//   tracked hazard mode). So the composite command buffer -- submitted later,
//   same queue -- cannot sample the target before these writes land. Waiting
//   here cost a measured ~0.6 ms of the ~0.93 ms/frame flush (vs ~0.34 ms of
//   whole-frame GPU work on an 8.33 ms budget, ~7% of the frame).
//
// Skia's own side already composes exactly this way: sk_mtl_end_frame commits
// its composite buffer with no wait at all.
static void s3d_flush_impl(void* ctx, int wait) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  // An offscreen target still bound at the frame boundary has to be settled here
  // too: an app may clear a render-to-texture target, issue no draw into it and
  // never call setRenderToBackBuffer before the frame ends. (The on-screen case
  // is left alone deliberately -- the back buffer is presented from a draw, and
  // injecting a clear pass into a draw-less frame is a separate question.)
  if (c->renderOverride != nil) s3d_apply_pending_clear(c);
  // Settle every offscreen target that took samples this frame. Deferring past this
  // point would leave the resolve owed to the NEXT frame, and a target that is only
  // written once (a bake, a reflection probe) would then be sampled stale.
  s3d_msaa_resolve_all(c);
  id<MTLCommandBuffer> cb = c->batch;
  if (cb == nil) return;
  c->batch = nil;
  const int dbg = asc_s3d_stats();
  const double t0 = dbg ? asc_dbg_now_ms() : 0.0;
  // MSAA: resolve the multisample colour buffer into the CPU-visible target
  // once per frame. Metal expresses a resolve only as a render-pass store
  // action (there is no blit resolve), so this is a zero-draw pass whose only
  // effect is the resolve at endEncoding. loadAction=Load is required: the
  // resolve reads the attachment's stored content, so the pass must load it
  // rather than start with undefined tile memory.
  if (c->msaaColor != nil && c->msaaResolvePending) {
    @autoreleasepool {
      MTLRenderPassDescriptor* rpd = [MTLRenderPassDescriptor renderPassDescriptor];
      rpd.colorAttachments[0].texture = c->msaaColor;
      rpd.colorAttachments[0].loadAction = MTLLoadActionLoad;
      rpd.colorAttachments[0].resolveTexture = c->target;
      rpd.colorAttachments[0].storeAction = MTLStoreActionMultisampleResolve;
      id<MTLRenderCommandEncoder> renc = [cb renderCommandEncoderWithDescriptor:rpd];
      if (renc != nil) [renc endEncoding];
    }
    c->msaaResolvePending = 0;
  }
  // Same autorelease-pool wrap as before: commit may autorelease driver objects
  // and the C++ SDL loop has no pool of its own (the air-native leak).
  @autoreleasepool {
  [cb commit];
  if (wait) [cb waitUntilCompleted];
  if (dbg) {
    const double t_done = asc_dbg_now_ms();
    if (wait) {
      asc_dbg_acc_gpu += (cb.GPUEndTime - cb.GPUStartTime) * 1000.0;
      asc_dbg_acc_wait += t_done - t0;
    } else {
      asc_dbg_acc_commit += t_done - t0;
      // An async commit has nothing to time the GPU with yet, so bank this
      // buffer and read its GPU interval at the NEXT commit -- by then it has
      // finished (and if it has not, the CPU is running ahead of the GPU, which
      // is the point of not waiting). Keeps gpu= reportable after the split.
      if (asc_dbg_prev != nil) {
        if (asc_dbg_prev.status == MTLCommandBufferStatusCompleted)
          asc_dbg_acc_gpu += (asc_dbg_prev.GPUEndTime - asc_dbg_prev.GPUStartTime) * 1000.0;
        [asc_dbg_prev release];
      }
      asc_dbg_prev = [cb retain];
    }
    asc_dbg_acc_b++;
    if (asc_dbg_acc_n >= 240) {
      const double elapsed = (t_done - asc_dbg_t_first) / 1000.0;
      fprintf(stderr,
              "s3d_stats t=%.1fs draws=%ld draws/s=%.1f tri/draw=%.0f "
              "cpu=%.2fms gpu=%.2fms wait=%.2fms commit=%.2fms per-batch draws/batch=%.1f\n",
              elapsed, asc_dbg_tot_n, elapsed > 0.0 ? (double)asc_dbg_tot_n / elapsed : 0.0,
              asc_dbg_acc_tri / (double)asc_dbg_acc_n,
              asc_dbg_acc_cpu / (double)asc_dbg_acc_n,
              asc_dbg_acc_b > 0 ? asc_dbg_acc_gpu / (double)asc_dbg_acc_b : 0.0,
              asc_dbg_acc_b > 0 ? asc_dbg_acc_wait / (double)asc_dbg_acc_b : 0.0,
              asc_dbg_acc_b > 0 ? asc_dbg_acc_commit / (double)asc_dbg_acc_b : 0.0,
              asc_dbg_acc_b > 0 ? (double)asc_dbg_acc_n / (double)asc_dbg_acc_b : 0.0);
      fflush(stderr);
      asc_dbg_acc_cpu = asc_dbg_acc_tri = asc_dbg_acc_wait = 0;
      asc_dbg_acc_commit = asc_dbg_acc_gpu = 0;
      asc_dbg_acc_n = 0;
      asc_dbg_acc_b = 0;
    }
  }
  }  // @autoreleasepool
  [cb release];  // the +1 we took when the batch was opened
}

// Commit + wait: the readback / resize / destroy path (see s3d_flush_impl).
void s3d_flush(void* ctx) { s3d_flush_impl(ctx, 1); }

// Commit only: present() and the window loop, where the shared queue's ordering
// already protects the compositor's read (see s3d_flush_impl).
void s3d_flush_async(void* ctx) { s3d_flush_impl(ctx, 0); }

// Retire every live context's pending batch before Skia starts compositing a
// frame, so a draw issued from ANY callback (ENTER_FRAME, a mouse handler, a
// timer) is in the queue ahead of the composite, whatever issued it. Async, for
// the reason above; the CPU-visible readback paths still call s3d_flush.
void s3d_flush_all_async(void) {
  for (int i = 0; i < s3d_live_n; i++) s3d_flush_async(s3d_live[i]);
}

// Commit + wait for every live context (the CPU is about to read the targets).
void s3d_flush_all(void) {
  for (int i = 0; i < s3d_live_n; i++) s3d_flush(s3d_live[i]);
}

void* s3d_create(int width, int height) {
  id<MTLDevice> device = MTLCreateSystemDefaultDevice();
  if (device == nil) { fprintf(stderr, "stage3d_glue: no Metal device\n"); return NULL; }
  S3DContext* c = new S3DContext();
  c->device = device;
  c->agalNColor = 1;   // 无程序时单输出（MRT skip 规则的默认）
  // The back buffer IS one colour attachment of the native channel. s3d_native_set_targets
  // writes this field, but a program that never calls setRenderTargets/setBackBuffer draws
  // straight to the back buffer and would leave it 0 -- and the native draw gate
  // (nativeProgNColor > nativeNColor) would then drop every draw of a 1-output program,
  // which is a black frame with no other symptom (measured: apps/shader-m30 after stage 477).
  c->nativeNColor = 1;
  // Share Skia's queue when it exists (see the weak declaration above); fall back
  // to a private one only in a build with no Ganesh to race with. Either way the
  // context holds a +1 that s3d_destroy releases.
  SkMtlSharedQueueFn sharedFn = sk_mtl_shared_queue_lookup();
  id<MTLCommandQueue> sharedQueue = (sharedFn != NULL) ? sharedFn() : nil;
  c->queue = (sharedQueue != nil) ? [sharedQueue retain] : [device newCommandQueue];
  c->width = width > 0 ? width : 1;
  c->height = height > 0 ? height : 1;
  c->target = nil;
  c->renderOverride = nil;
  for (int i = 0; i < 4; i++) c->rtSlots[i] = nil;
  for (int s = 0; s < 2; s++) {
    for (int i = 0; i < S3D_MAX_NATIVE_BLOCK; i++) { c->nativeBlock[s][i] = nil; c->nativeBlockBytes[s][i] = 0; }
    c->nativeLoose[s] = nil;
    c->nativeLooseSlots[s] = 0;
    c->nativeLooseDirty[s] = 0;
  }
  c->rtCount = 0;
  c->depthStencil = nil;
  c->rtDepthStencil = nil;
  c->rtDepthStencilW = 0; c->rtDepthStencilH = 0;
  c->pso = nil;
  c->vfn = nil;
  c->ffn = nil;
  c->nbvars = 0;
  c->bstamp = 0;
  for (int i = 0; i < S3D_MAX_BLEND_VARIANTS; i++) { c->bvars[i].pso = nil; c->bvars[i].sf[0] = '\0'; c->bvars[i].df[0] = '\0'; c->bvars[i].writeMask = 0; c->bvars[i].samples = 0; c->bvars[i].stamp = 0; }
  c->numStreams = 0;
  c->indexBuffer = nil;
  c->numIndices = 0;
  c->indexFromCache = 0;
  c->vbc = NULL;
  c->ibc = NULL;
  c->nibc = 0;
  c->vc = nil;
  c->fc = nil;
  for (int i = 0; i < 8; i++) { c->streams[i].buffer = nil; c->streams[i].components = 0; c->streams[i].numVertices = 0; }
  for (int st = 0; st < 2; st++)
    for (int i = 0; i < S3D_MAX_TEX; i++) { c->textures[st][i] = nil; c->texHasMips[st][i] = 0; }
  c->texUnitsUsed[0] = 0; c->texUnitsUsed[1] = 0;
  c->clearR = c->clearG = c->clearB = 0.0f; c->clearA = 1.0f;
  c->blendSource = NULL;
  c->blendDest = NULL;
  c->instanceCount = 1;
  c->clearPending = 1;  // first draw must clear the (fresh) target
  c->clearColor = 1; c->clearDepth = 1; c->clearStencil = 1;
  c->clearDepthValue = 1.0f;
  c->clearStencilValue = 0;
  c->depthWrite = 0;
  c->depthCompare = NULL;
  c->cullMode = NULL;
  c->colorMaskR = 1; c->colorMaskG = 1; c->colorMaskB = 1; c->colorMaskA = 1;
  c->stencilFace = NULL;
  c->stencilCompare = NULL;
  c->stencilBothPass = NULL;
  c->stencilDepthFail = NULL;
  c->stencilDepthPassStencilFail = NULL;
  c->stencilRef = 0;
  c->stencilReadMask = 0xFF;
  c->stencilWriteMask = 0xFF;
  c->scissorOn = 0; c->scissorX = c->scissorY = c->scissorW = c->scissorH = 0;
  for (int st = 0; st < 2; st++) for (int i = 0; i < S3D_MAX_TEX; i++) {
    c->samplerFilter[st][i] = 0; c->samplerWrap[st][i] = 0; c->samplerMip[st][i] = 0; c->samplerStateSet[st][i] = 0;
  }
  for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) for (int k = 0; k < 3; k++) c->samplerCache[i][j][k] = nil;
  c->dss = nil;
  c->dssDirty = 1;
  c->ndss = 0;
  c->dssstamp = 0;
  for (int i = 0; i < S3D_MAX_DSS; i++) { c->dssv[i].state = nil; c->dssv[i].depthWrite = 0; c->dssv[i].depthCompare[0] = '\0'; c->dssv[i].stencilFace[0] = '\0'; c->dssv[i].stencilCompare[0] = '\0'; c->dssv[i].bothPass[0] = '\0'; c->dssv[i].depthFail[0] = '\0'; c->dssv[i].dpFail[0] = '\0'; c->dssv[i].readMask = 0; c->dssv[i].writeMask = 0; c->dssv[i].stamp = 0; }
  c->samplerLinear = s3d_make_sampler(device, true);
  c->samplerNearest = s3d_make_sampler(device, false);
  c->batch = nil;
  // Offscreen render target (BGRA8Unorm, the same format as CAMetalLayer so the
  // eventual compositing step is a straight blit). ShaderRead usage is required
  // by drawToBitmapData's readback and by render-to-texture (stage 83).
  MTLTextureDescriptor* td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
      width:c->width height:c->height mipmapped:NO];
  td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  // Shared storage (not the private default): the offscreen target is read back
  // to the CPU every frame (s3d_readback_render). A private-storage texture makes
  // getBytes do an internal GPU->CPU blit each call, allocating one blit command
  // buffer + blit context per frame that the driver never returns to the pool —
  // the residual shmup leak (AGXG14XFamilyBlitContext × 1/frame). Shared storage
  // (unified memory on Apple Silicon) makes getBytes a direct memcpy, no blit.
  td.storageMode = MTLStorageModeShared;
  c->target = [device newTextureWithDescriptor:td];
  if (c->target == nil) { fprintf(stderr, "stage3d_glue: failed to create render target\n"); delete c; return NULL; }
#ifdef ASC_RENDER_DEPTH_STENCIL
  c->depthStencil = s3d_make_depth_stencil(device, c->width, c->height);
  if (c->depthStencil == nil) { fprintf(stderr, "stage3d_glue: failed to create depth/stencil target\n"); }
#endif
  // MSAA is opt-in (ASC_S3D_MSAA=2|4). Allocated here so a resize only has to
  // reallocate, never re-read the environment.
  c->msaaColor = nil;
  c->msaaDepthStencil = nil;
  c->msaaCount = s3d_msaa_from_env();
  s3d_alloc_msaa(c, c->width, c->height);
  if (c->msaaCount > 1) {
    // One-line startup trace: the only observable handle for "MSAA is on".
    // Probes use it to prove the multisample path was actually taken.
    fprintf(stderr, "stage3d_glue: MSAA %dx (%s)\n", c->msaaCount,
            (c->msaaColor != nil && c->msaaDepthStencil != nil) ? "allocated" : "FAILED to allocate");
  }
  s3d_register_ctx(c);
  return (void*)c;
}

void s3d_destroy(void* ctx) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  // Finish any in-flight batch before tearing the context down, otherwise the
  // uncommitted encoders would be dropped (and the draws with them).
  s3d_flush(ctx);
  s3d_unregister_ctx(c);
  for (int i = 0; i < S3D_MAX_TEX; i++) [c->videoPlanes[i] release];
  // MRC: release every retained resource the context owns. device/queue/target
  // and the vertex/index/constant buffers are +1 (from create/init and uploads).
  // c->textures[i] and c->renderOverride are BORROWED references (their +1 is
  // owned by the Texture->gpu handle and released by s3d_destroy_texture), so do
  // NOT release them here — that would double-free.
  for (int i = 0; i < 8; i++) {
    if (c->streams[i].buffer != nil && !c->streams[i].fromCache) [c->streams[i].buffer release];
  }
  if (c->indexBuffer != nil && !c->indexFromCache) [c->indexBuffer release];
  if (c->vbc != NULL) {
    for (int i = 0; i < S3D_VBC_SLOTS; i++) if (c->vbc[i].buf != nil) [c->vbc[i].buf release];
    free(c->vbc);
    c->vbc = NULL;
  }
  if (c->ibc != NULL) {
    for (int i = 0; i < c->nibc; i++) if (c->ibc[i].buf != nil) [c->ibc[i].buf release];
    free(c->ibc);
    c->ibc = NULL;
    c->nibc = 0;
  }
  if (c->vc != nil) [c->vc release];
  if (c->fc != nil) [c->fc release];
  for (int s = 0; s < 2; s++) {
    if (c->nativeLoose[s] != nil) { [c->nativeLoose[s] release]; c->nativeLoose[s] = nil; }
    for (int i = 0; i < S3D_MAX_NATIVE_BLOCK; i++)
      if (c->nativeBlock[s][i] != nil) { [c->nativeBlock[s][i] release]; c->nativeBlock[s][i] = nil; }
  }
  // Releases every cached blend variant, including the bound c->pso, the live
  // program's functions, and every stashed program in the cache.
  s3d_clear_variants(c);
  if (c->vfn != nil) [c->vfn release];
  if (c->ffn != nil) [c->ffn release];
  c->vfn = nil; c->ffn = nil; c->progKey = NULL;
  for (int i = 0; i < c->nprogs; i++) s3d_prog_release(&c->progs[i]);
  c->nprogs = 0;
  // M43 compute: the cached pipelines and the storage buffers bound to the live one.
  c->cpso = nil;
  for (int i = 0; i < c->ncprogs; i++) if (c->cprogs[i].pso != nil) [c->cprogs[i].pso release];
  c->ncprogs = 0;
  for (int i = 0; i < S3D_MAX_CSLOTS; i++) { if (c->cbuf[i] != nil) [c->cbuf[i] release]; c->cbuf[i] = nil; c->ctex[i] = nil; }
  if (c->target != nil) [c->target release];
  if (c->depthStencil != nil) [c->depthStencil release];
  if (c->rtDepthStencil != nil) [c->rtDepthStencil release];
  if (c->msaaColor != nil) [c->msaaColor release];
  if (c->msaaDepthStencil != nil) [c->msaaDepthStencil release];
  for (int i = 0; i < c->nmst; i++) s3d_msaa_clear_slot(&c->mst[i]);
  c->nmst = 0;
  if (c->samplerLinear != nil) [c->samplerLinear release];
  if (c->samplerNearest != nil) [c->samplerNearest release];
  for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) for (int k = 0; k < 3; k++)
    if (c->samplerCache[i][j][k] != nil) [c->samplerCache[i][j][k] release];
  // c->dss is borrowed from a slot, so only the slots release -- releasing it
  // here as well would be a double free.
  for (int i = 0; i < c->ndss; i++) if (c->dssv[i].state != nil) [c->dssv[i].state release];
  c->ndss = 0;
  c->dss = nil;
  if (c->queue != nil) [c->queue release];
  if (c->device != nil) [c->device release];
  delete c;
}

// Resize the offscreen render target (drawToBitmapData + window resize path).
int s3d_resize(void* ctx, int width, int height) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (width <= 0 || height <= 0) return 0;
  if (width == c->width && height == c->height) return 1;
  // Retire the pending batch first: it targets the texture we are about to
  // replace, and a resize is a frame boundary in practice anyway.
  s3d_flush(ctx);
  c->width = width; c->height = height;
  MTLTextureDescriptor* td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
      width:c->width height:c->height mipmapped:NO];
  td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  td.storageMode = MTLStorageModeShared;
  if (c->target != nil) [c->target release];
  c->target = [c->device newTextureWithDescriptor:td];
#ifdef ASC_RENDER_DEPTH_STENCIL
  if (c->depthStencil != nil) [c->depthStencil release];
  c->depthStencil = s3d_make_depth_stencil(c->device, c->width, c->height);
#endif
  // The multisample pair is size-coupled to the target, so it is rebuilt too.
  s3d_alloc_msaa(c, c->width, c->height);
  return c->target != nil ? 1 : 0;
}

// ---- buffers ----

// Give stream `stream` a Metal buffer holding `numVertices * components` floats.
static int s3d_stream_upload_f32(S3DContext* c, int stream, const float* floats,
                                 int numVertices, int components) {
  size_t n = (size_t)numVertices * (size_t)components;
  // MRC: release the previous frame's buffer before overwriting the pointer,
  // otherwise every upload leaks one full vertex buffer (this ran every frame).
  if (c->streams[stream].buffer != nil && !c->streams[stream].fromCache) [c->streams[stream].buffer release];
  c->streams[stream].buffer = [c->device newBufferWithBytes:floats length:n * sizeof(float) options:0];
  c->streams[stream].fromCache = 0;
  c->streams[stream].components = components;
  c->streams[stream].numVertices = numVertices;
  if (stream + 1 > c->numStreams) c->numStreams = stream + 1;
  return c->streams[stream].buffer != nil ? 1 : 0;
}

// Upload a vertex stream. `data` is `numVertices * components` doubles (AS3
// Vector.<Number> holds doubles); converted to float32 on the Metal side. `stream`
// is the attribute index (0..7). Returns 1 on success.
int s3d_upload_vertex(void* ctx, int stream, const double* data, int numVertices, int components) {
  if (ctx == NULL || stream < 0 || stream > 7) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (components < 1 || components > 4 || numVertices <= 0) return 0;
  size_t n = (size_t)numVertices * (size_t)components;
  float* tmp = (float*)malloc(n * sizeof(float));
  if (tmp == NULL) return 0;
  for (size_t i = 0; i < n; i++) tmp[i] = (float)data[i];
  int ok = s3d_stream_upload_f32(c, stream, tmp, numVertices, components);
  free(tmp);
  return ok;
}

// Seam parity with the D3D12 arm: bind a stream from the interleaved 32-bit words of
// a VertexBuffer3D (see stage3d_d3d.cc for the persistent per-(buffer, binding) GPU
// cache). On Metal this de-interleaves straight into floats -- no double round trip --
// and uploads per draw, which is the behaviour before the D3D12 cache existed.
int s3d_bind_vertex_words(void* ctx, int stream, const void* key, unsigned serial,
                          const uint32_t* words, int stride, int offset, int components,
                          int bytes4, int startVertex, int numVertices) {
  if (ctx == NULL || stream < 0 || stream > 7) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (words == NULL || stride <= 0 || offset < 0 || components < 1 || components > 4 ||
      startVertex < 0 || numVertices <= 0)
    return 0;
  // bytes4 is ONE 32-bit word (four normalized bytes) in the interleaved buffer,
  // but it feeds FOUR float components: `stride` and `offset` count 32-bit words,
  // so the bounds test has to use the word count. Counting components (4) here
  // rejected Starling's color stream at the tail of the vertex layout
  // (position 2 + texCoords 2 + color 1: stride 5, offset 4 -> 4+4 > 5), the
  // bind silently returned 0 and the tinted program lost its a2 attribute.
  const int wordsNeeded = bytes4 ? 1 : components;
  if (offset + wordsNeeded > stride) return 0;
  if (bytes4) components = 4;
  // Stream cache lookup (see S3DVBCEntry). `key` is the VertexBuffer3D identity:
  // the AS3 layer passes it so a re-bind of unchanged content is a pointer lookup.
  if (key != NULL) {
    if (c->vbc == NULL) c->vbc = (S3DVBCEntry*)calloc(S3D_VBC_SLOTS, sizeof(S3DVBCEntry));
    if (c->vbc != NULL) {
      unsigned long long h = 1469598103934665603ULL;
      h = (h ^ (unsigned long long)(uintptr_t)key) * 1099511628211ULL;
      h = (h ^ (unsigned long long)(unsigned)(stream * 131 + offset * 17 +
                                             components * 5 + bytes4)) * 1099511628211ULL;
      h = (h ^ (unsigned long long)(unsigned)(stride * 1000003 + startVertex * 7 + numVertices)) * 1099511628211ULL;
      const unsigned home = (unsigned)((h >> 20) ^ h) & (S3D_VBC_SLOTS - 1);
      S3DVBCEntry* empty = NULL;
      for (unsigned k = 0; k < 16; k++) {
        S3DVBCEntry* e = &c->vbc[(home + k) & (S3D_VBC_SLOTS - 1)];
        if (!e->used) { empty = e; break; }
        if (e->buf != nil && e->key == key && e->stream == stream && e->stride == stride &&
            e->offset == offset && e->components == components && e->bytes4 == bytes4 &&
            e->sv == startVertex && e->nv == numVertices) {
          if (e->serial == serial) {
            // Hit: same bytes, same binding. Rebinding is all the draw needs.
            c->streams[stream].buffer = e->buf;
            c->streams[stream].fromCache = 1;
            c->streams[stream].components = components;
            c->streams[stream].numVertices = numVertices;
            if (stream + 1 > c->numStreams) c->numStreams = stream + 1;
            return 1;
          }
          empty = e;   // same binding, new content: replace this entry below
          break;
        }
      }
      if (empty != NULL) {
        size_t n = (size_t)numVertices * (size_t)components;
        float* tmp = (float*)malloc(n * sizeof(float));
        if (tmp != NULL) {
          if (bytes4) {
            for (int v = 0; v < numVertices; v++) {
              unsigned w = words[(size_t)(startVertex + v) * (size_t)stride + (size_t)offset];
              tmp[v * 4 + 0] = (float)(w & 0xFFu) / 255.0f;
              tmp[v * 4 + 1] = (float)((w >> 8) & 0xFFu) / 255.0f;
              tmp[v * 4 + 2] = (float)((w >> 16) & 0xFFu) / 255.0f;
              tmp[v * 4 + 3] = (float)((w >> 24) & 0xFFu) / 255.0f;
            }
          } else {
            for (int v = 0; v < numVertices; v++)
              for (int k = 0; k < components; k++)
                memcpy(&tmp[v * components + k],
                       &words[(size_t)(startVertex + v) * (size_t)stride + (size_t)offset + (size_t)k], 4);
          }
          id<MTLBuffer> nb = [c->device newBufferWithBytes:tmp length:n * sizeof(float) options:0];
          free(tmp);
          if (nb != nil) {
            if (empty->buf != nil) [empty->buf release];
            empty->buf = nb;
            empty->key = key;
            empty->serial = serial;
            empty->stream = stream;
            empty->stride = stride;
            empty->offset = offset;
            empty->components = components;
            empty->bytes4 = bytes4;
            empty->sv = startVertex;
            empty->nv = numVertices;
            empty->used = 1;
            c->streams[stream].buffer = nb;
            c->streams[stream].fromCache = 1;
            c->streams[stream].components = components;
            c->streams[stream].numVertices = numVertices;
            if (stream + 1 > c->numStreams) c->numStreams = stream + 1;
            return 1;
          }
        }
      }
    }
  }
  // Uncached fallback (no key, or no free probe slot): upload per draw as before.
  size_t n = (size_t)numVertices * (size_t)components;
  float* tmp = (float*)malloc(n * sizeof(float));
  if (tmp == NULL) return 0;
  if (bytes4) {
    for (int v = 0; v < numVertices; v++) {
      unsigned w = words[(size_t)(startVertex + v) * (size_t)stride + (size_t)offset];
      tmp[v * 4 + 0] = (float)(w & 0xFFu) / 255.0f;
      tmp[v * 4 + 1] = (float)((w >> 8) & 0xFFu) / 255.0f;
      tmp[v * 4 + 2] = (float)((w >> 16) & 0xFFu) / 255.0f;
      tmp[v * 4 + 3] = (float)((w >> 24) & 0xFFu) / 255.0f;
    }
  } else {
    for (int v = 0; v < numVertices; v++)
      for (int k = 0; k < components; k++)
        memcpy(&tmp[v * components + k],
               &words[(size_t)(startVertex + v) * (size_t)stride + (size_t)offset + (size_t)k], 4);
  }
  int ok = s3d_stream_upload_f32(c, stream, tmp, numVertices, components);
  free(tmp);
  return ok;
}

// Upload the index buffer (uint32 indices).
int s3d_upload_index(void* ctx, const uint32_t* data, int numIndices) {
  if (ctx == NULL || numIndices <= 0) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (c->indexBuffer != nil && !c->indexFromCache) [c->indexBuffer release];
  c->indexBuffer = [c->device newBufferWithBytes:data length:(size_t)numIndices * sizeof(uint32_t) options:0];
  c->indexFromCache = 0;
  c->numIndices = numIndices;
  return c->indexBuffer != nil ? 1 : 0;
}

// Index-buffer seam with the D3D12 backend's cache key (buffer identity + content
// serial). This arm has no cache: it uploads through s3d_upload_index exactly as
// before, so the ABI matches and both arms draw the same bytes.
int s3d_bind_index_words(void* ctx, const void* key, unsigned serial,
                         const uint32_t* data, int numIndices) {
  if (ctx == NULL || data == NULL || numIndices <= 0) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (key != NULL) {
    if (c->ibc == NULL) {
      c->ibc = (S3DIBCEntry*)calloc(S3D_IBC_SLOTS, sizeof(S3DIBCEntry));
      if (c->ibc != NULL) c->nibc = S3D_IBC_SLOTS;
    }
    if (c->ibc != NULL) {
      unsigned long long h = 1469598103934665603ULL;
      h = (h ^ (unsigned long long)(uintptr_t)key) * 1099511628211ULL;
      h = (h ^ (unsigned long long)(unsigned)numIndices) * 1099511628211ULL;
      const unsigned home = (unsigned)((h >> 20) ^ h) & (S3D_IBC_SLOTS - 1);
      S3DIBCEntry* empty = NULL;
      for (unsigned k = 0; k < 16; k++) {
        S3DIBCEntry* e = &c->ibc[(home + k) & (S3D_IBC_SLOTS - 1)];
        if (!e->used) { empty = e; break; }
        if (e->buf != nil && e->key == key && e->numIndices == numIndices) {
          if (e->serial == serial) {
            c->indexBuffer = e->buf;
            c->indexFromCache = 1;
            c->numIndices = numIndices;
            return 1;
          }
          empty = e;
          break;
        }
      }
      if (empty != NULL) {
        id<MTLBuffer> nb = [c->device newBufferWithBytes:data length:(size_t)numIndices * sizeof(uint32_t) options:0];
        if (nb != nil) {
          if (empty->buf != nil) [empty->buf release];
          empty->buf = nb;
          empty->key = key;
          empty->serial = serial;
          empty->numIndices = numIndices;
          empty->used = 1;
          c->indexBuffer = nb;
          c->indexFromCache = 1;
          c->numIndices = numIndices;
          return 1;
        }
      }
    }
  }
  return s3d_upload_index(ctx, data, numIndices);
}

// Upload float4 constants: `isFragment ? fc : vc`, `count` doubles total (AS3
// Vector.<Number>); converted to float32 here.
int s3d_upload_constants(void* ctx, int isFragment, const double* data, int count) {
  if (ctx == NULL || count <= 0) return 0;
  S3DContext* c = (S3DContext*)ctx;
  id<MTLBuffer>* slot = isFragment ? &c->fc : &c->vc;
  float* tmp = (float*)malloc((size_t)count * sizeof(float));
  for (int i = 0; i < count; i++) tmp[i] = (float)data[i];
  if (*slot != nil) [*slot release];
  *slot = [c->device newBufferWithBytes:tmp length:(size_t)count * sizeof(float) options:0];
  free(tmp);
  return *slot != nil ? 1 : 0;
}

// Upload a 2D texture. `argb` is the runtime's straight-ARGB (0xAARRGGBB) uint32
// buffer (BitmapData.pixels). On a little-endian host that buffer's bytes are
// already B,G,R,A -- exactly MTLPixelFormatBGRA8Unorm's layout -- so the upload
// is a straight copy with no per-pixel pass. A big-endian host would read A,R,G,B
// and needs the explicit swizzle below (no such target exists today; kept so the
// byte-order rule is stated at the boundary rather than assumed).
//
// Returns the MTLTexture handle (owned +1 by the caller, released via
// s3d_destroy_texture) so the caller can cache it and bind on later frames
// instead of re-uploading the same sprite sheet every frame. It does NOT touch
// c->textures[unit]: the binding is the caller's job (s3d_bind_texture at draw
// time), which is what lets an upload happen before anything is drawn.
void* s3d_texture_from_pixels(void* ctx, int width, int height, const uint32_t* argb) {
  if (ctx == NULL || width <= 0 || height <= 0 || argb == NULL) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  // mipmapped:YES even though most textures stay level-0-only: a Metal texture's
  // descriptor is immutable, so a chain can only be created together with the
  // texture. The cost is 4/3 of the base image in VRAM (Starling atlases pay it
  // whether or not they ever sample a mip); the alternative -- recreating the
  // texture when a level > 0 arrives -- would need the level-0 pixels, which
  // Starling has already disposed by then.
  MTLTextureDescriptor* td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
      width:width height:height mipmapped:YES];
  td.usage = MTLTextureUsageShaderRead;
  id<MTLTexture> tex = [c->device newTextureWithDescriptor:td];
  if (tex == nil) return NULL;
#if defined(__BYTE_ORDER__) && (__BYTE_ORDER__ == __ORDER_BIG_ENDIAN__)
  size_t n = (size_t)width * (size_t)height;
  uint8_t* bgra = (uint8_t*)malloc(n * 4);
  if (bgra == NULL) { [tex release]; return NULL; }
  for (size_t i = 0; i < n; i++) {
    uint32_t p = argb[i];
    bgra[i * 4 + 0] = (uint8_t)(p & 0xFF);         // B
    bgra[i * 4 + 1] = (uint8_t)((p >> 8) & 0xFF);  // G
    bgra[i * 4 + 2] = (uint8_t)((p >> 16) & 0xFF); // R
    bgra[i * 4 + 3] = (uint8_t)((p >> 24) & 0xFF); // A
  }
  [tex replaceRegion:MTLRegionMake2D(0, 0, width, height) mipmapLevel:0
      withBytes:bgra bytesPerRow:width * 4];
  free(bgra);
#else
  // Little-endian: a 0xAARRGGBB word in memory already reads B,G,R,A, which is
  // what BGRA8Unorm wants -- hand Metal the runtime buffer directly.
  [tex replaceRegion:MTLRegionMake2D(0, 0, width, height) mipmapLevel:0
      withBytes:argb bytesPerRow:width * 4];
#endif
  return (void*)tex;  // caller owns the +1
}

// Upload an rgbaHalfFloat texture. `rgba` is width*height texels of four 16-bit
// half floats (R,G,B,A) in host byte order -- the ByteArray's own bytes, because
// narrowing to 8 bits here would destroy the values above 1.0 that are the format's
// only reason to exist. Same ownership contract as s3d_texture_from_pixels: the
// caller owns the +1 and releases it with s3d_destroy_texture.
void* s3d_texture_from_pixels_half(void* ctx, int width, int height, const void* rgba) {
  if (ctx == NULL || width <= 0 || height <= 0 || rgba == NULL) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  MTLTextureDescriptor* td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA16Float
      width:width height:height mipmapped:NO];
  td.usage = MTLTextureUsageShaderRead;
  id<MTLTexture> tex = [c->device newTextureWithDescriptor:td];
  if (tex == nil) return NULL;
  // RGBA16Float is 8 bytes per texel and has the SAME channel order as the payload
  // (no BGRA equivalent exists for float formats), so this is a straight copy.
  [tex replaceRegion:MTLRegionMake2D(0, 0, width, height) mipmapLevel:0
      withBytes:rgba bytesPerRow:(NSUInteger)width * 8];
  return (void*)tex;  // caller owns the +1
}

// Upload pixels AND bind them as fragment sampler fs{unit} in one step. Only
// correct when the draw that samples fs{unit} is the very next thing that
// happens; the sequential-upload-then-draw path in Context3D_submit uses it.
void* s3d_upload_texture(void* ctx, int unit, int width, int height, const uint32_t* argb) {
  asc_tr_uptex++;
  if (ctx == NULL || unit < 0 || unit >= S3D_MAX_TEX) return NULL;
  void* tex = s3d_texture_from_pixels(ctx, width, height, argb);
  if (tex != NULL) {
    S3DContext* c = (S3DContext*)ctx;
    for (int st = 0; st < 2; st++) {
      c->textures[st][unit] = (id<MTLTexture>)tex;  // borrowed; caller owns the +1
      // Freshly uploaded level 0 only: no chain yet, so a mip-filtered sample on
      // it must drop the draw like AIR does (s3d_draw).
      c->texHasMips[st][unit] = 0;
    }
  }
  return tex;
}

// Upload ONE mip level (level > 0) from the top-left lw x lh rectangle of a
// source whose row stride is srcW pixels.
//
// The REGION rule is measured, not assumed (temp/mipprobe, adl 51.4.1, T5): the
// level gets the source's top-left corner, read with the SOURCE's row stride.
// The probe's source is horizontal stripes grey(32r+16) and level 1 read back as
// 16,48,80,112 -- exactly source rows 0..3 -- while the two alternatives predict
// 16,16,48,48 (tightly packed first lw*lh pixels) and 32,96,160,224 (whole-source
// rescale). This is what makes away3d's MipmapGenerator work: it re-uses ONE
// full-size scratch bitmap, re-scaling level i into that bitmap's top-left
// (W>>i)x(H>>i) rectangle before upload (MipmapGenerator.as).
//
// The texture is created mipmapped:YES so the levels already exist; this only
// writes one of them, synchronously (a Shared-storage CPU write -- no command
// buffer, so nothing needs ordering against the frame's draw batch).
void s3d_texture_upload_level(void* ctx, void* tex, int level, int lw, int lh, const uint32_t* src, int srcW) {
  if (ctx == NULL || tex == NULL || src == NULL) return;
  if (level <= 0 || lw <= 0 || lh <= 0 || srcW < lw) return;
  id<MTLTexture> t = (id<MTLTexture>)tex;
  if (level >= (int)t.mipmapLevelCount) return;
  asc_tr_mipbuild++;
#if defined(__BYTE_ORDER__) && (__BYTE_ORDER__ == __ORDER_BIG_ENDIAN__)
  // A 0xAARRGGBB word in memory reads B,G,R,A on little-endian only; on a
  // big-endian host the region must be re-packed before it can be handed over
  // (same rule as s3d_texture_from_pixels' level-0 upload).
  size_t n = (size_t)lw * (size_t)lh;
  uint8_t* bgra = (uint8_t*)malloc(n * 4);
  if (bgra == NULL) return;
  for (int y = 0; y < lh; y++) {
    for (int x = 0; x < lw; x++) {
      uint32_t p = src[(size_t)y * (size_t)srcW + (size_t)x];
      uint8_t* d = bgra + ((size_t)y * (size_t)lw + (size_t)x) * 4;
      d[0] = (uint8_t)(p & 0xFF);
      d[1] = (uint8_t)((p >> 8) & 0xFF);
      d[2] = (uint8_t)((p >> 16) & 0xFF);
      d[3] = (uint8_t)((p >> 24) & 0xFF);
    }
  }
  [t replaceRegion:MTLRegionMake2D(0, 0, (NSUInteger)lw, (NSUInteger)lh) mipmapLevel:(NSUInteger)level
      withBytes:bgra bytesPerRow:(NSUInteger)lw * 4];
  free(bgra);
#else
  [t replaceRegion:MTLRegionMake2D(0, 0, (NSUInteger)lw, (NSUInteger)lh) mipmapLevel:(NSUInteger)level
      withBytes:src bytesPerRow:(NSUInteger)srcW * 4];
#endif
}

// Same as s3d_upload_texture but for a cube map: the six faces arrive as six
// ARGB buffers (AGAL/Stage3D order: +X, -X, +Y, -Y, +Z, -Z) in ONE
// MTLTextureTypeCube, so the sampler declared `texturecube<float>` by the AGAL
// translator can sample it. `size` is the face edge (cube faces are square).
//
// The texture gets a FULL MIP CHAIN, like AIR's. away3d uploads every level of
// a BitmapCubeTexture (BitmapCubeTexture.as -> MipmapGenerator.generateMipMaps
// -> CubeTexture.uploadFromBitmapData(mipmap, side, i++)), and away3d never
// calls setSamplerStateAt, so the env-map reflection is minified with
// Stage3D's default sampler state -- which therefore selects mip levels. A
// level-0-only cube made the *skybox* look right (it magnifies the cube, one
// texel spread over several pixels) while every MINIFIED sample -- the chrome
// torus's environment reflection -- aliased into per-pixel noise, because a
// 512-texel environment map squeezed into a few hundred pixels of ring has no
// level to fall back to. Metal builds the chain from level 0 itself (the same
// box-filtered content the CPU-side generator produced), which keeps this
// independent of the deferred-upload ordering that forced level-0-only (see
// CubeTexture_uploadFromBitmapData in emit.ts).
//
// Shared S3DContext mip generator state: `tex` must outlive the blit, and the
// source level 0 of all six faces must already be filled -- call this once,
// after the face loop.
static void s3d_generate_cube_mips(S3DContext* c, id<MTLTexture> tex) {
  // The mip chain is built with a blit pass on the context's own queue, so it
  // is ordered before the frame's draw batch (same queue, FIFO) whatever
  // command buffer that batch ends up in. Wait on completion: the texture is
  // sampled this frame, and this runs once per asset upload, not per frame.
  id<MTLCommandBuffer> cb = [c->queue commandBuffer];
  id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
  [blit generateMipmapsForTexture:tex];
  [blit endEncoding];
  [cb commit];
  [cb waitUntilCompleted];
}

void* s3d_upload_cube_texture(void* ctx, int unit, int size, const uint32_t* const* argb) {
  asc_tr_cube++;
  if (ctx == NULL || unit < 0 || unit >= S3D_MAX_TEX || size <= 0 || argb == NULL) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  MTLTextureDescriptor* td = [MTLTextureDescriptor textureCubeDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
      size:(NSUInteger)size mipmapped:YES];
  td.usage = MTLTextureUsageShaderRead;
  id<MTLTexture> tex = [c->device newTextureWithDescriptor:td];
  if (tex == nil) return NULL;
  for (int face = 0; face < 6; face++) {
    if (argb[face] == NULL) { [tex release]; return NULL; }
    // Little-endian: a 0xAARRGGBB word in memory already reads B,G,R,A for
    // BGRA8Unorm, exactly like the 2D upload (see s3d_texture_from_pixels).
    // A cube face is a texture *slice*, so the upload must use the slice
    // variant that also takes bytesPerImage — the 2D `...mipmapLevel:withBytes:
    // bytesPerRow:` selector does not exist on a cube texture (sending it is an
    // unrecognized selector, i.e. a hard crash, not a driver no-op).
    [tex replaceRegion:MTLRegionMake2D(0, 0, size, size) mipmapLevel:0 slice:(NSUInteger)face
        withBytes:argb[face] bytesPerRow:(NSUInteger)size * 4 bytesPerImage:(NSUInteger)size * 4 * (NSUInteger)size];
  }
  s3d_generate_cube_mips(c, tex);
  for (int st = 0; st < 2; st++) {
    c->textures[st][unit] = tex;  // borrowed; caller owns the +1
    c->texHasMips[st][unit] = 1;  // cube maps always carry a chain (built just above)
  }
  return (void*)tex;
}

// ---- program ----

// Vertex streams bind at MTLBuffer indices STREAM_BASE..STREAM_BASE+7. Buffer
// index 0 is reserved for the vertex-constant array (vc, `[[buffer(0)]]` in the
// generated MSL); Metal's `[[attribute(i)]]` resolves its buffer through the
// vertex descriptor's `bufferIndex`, so attribute i reads buffer STREAM_BASE+i
// without colliding with the constants. This mirrors the demo shaders that read
// va0/va1 while also using vc0..vc3.
//
// 23, not 8. The eight stream slots and the native uniforms share ONE argument
// table of 31 entries (0..30), so the base is what decides how many native vertex
// uniforms exist: at 8 a program with nine loose vertex uniforms had its ninth
// uniform silently overwritten by stream 0. 23 leaves 0..22 for native vertex
// uniforms and 23..30 for the streams.
#define S3D_STREAM_BASE 23

// Map an AGAL vertex-buffer component count to a Metal vertex format. Metal
// fetches 1/2/3 floats and expands the float4 register with (0,0,1) padding,
// which is exactly how AGAL's vaN float4 is defined.
static MTLVertexFormat s3d_vformat(int components) {
  switch (components) {
    case 1: return MTLVertexFormatFloat;
    case 2: return MTLVertexFormatFloat2;
    case 3: return MTLVertexFormatFloat3;
    case 4: return MTLVertexFormatFloat4;
    default: return MTLVertexFormatFloat4;
  }
}

// Map an AS3 Context3DBlendFactor name (the constClass string value, e.g.
// "one" / "oneMinusSourceAlpha") to the Metal blend factor. Unknown/NULL falls
// back to ONE so the common premultiplied (ONE, ONE_MINUS_SOURCE_ALPHA) path is
// the safe default.
static MTLBlendFactor s3d_blend_factor(const char* name) {
  if (name == NULL) return MTLBlendFactorOne;
  if (strcmp(name, "zero") == 0) return MTLBlendFactorZero;
  if (strcmp(name, "one") == 0) return MTLBlendFactorOne;
  if (strcmp(name, "sourceColor") == 0) return MTLBlendFactorSourceColor;
  if (strcmp(name, "oneMinusSourceColor") == 0) return MTLBlendFactorOneMinusSourceColor;
  if (strcmp(name, "sourceAlpha") == 0) return MTLBlendFactorSourceAlpha;
  if (strcmp(name, "oneMinusSourceAlpha") == 0) return MTLBlendFactorOneMinusSourceAlpha;
  if (strcmp(name, "destinationColor") == 0) return MTLBlendFactorDestinationColor;
  if (strcmp(name, "oneMinusDestinationColor") == 0) return MTLBlendFactorOneMinusDestinationColor;
  if (strcmp(name, "destinationAlpha") == 0) return MTLBlendFactorDestinationAlpha;
  if (strcmp(name, "oneMinusDestinationAlpha") == 0) return MTLBlendFactorOneMinusDestinationAlpha;
  return MTLBlendFactorOne;
}

// Copy a blend-factor name into a variant key; NULL (blending off) becomes "".
static void s3d_factor_key(char* dst, const char* name) {
  if (name == NULL) { dst[0] = '\0'; return; }
  snprintf(dst, 32, "%s", name);
}

// Build one render pipeline for the current program (c->vfn/c->ffn + the vertex
// streams and attachments bound on the context) with the given blend factors
// (both NULL = blending disabled). Only the blend state varies between variants,
// so this is the single place a pipeline state is created. Returns nil on
// failure; *err receives the Metal error.
static id<MTLRenderPipelineState> s3d_make_pso(S3DContext* c, const char* blendSource,
                                              const char* blendDest, unsigned int writeMask,
                                              int samples, int isHalf, NSError** err) {
  MTLRenderPipelineDescriptor* pd = [[MTLRenderPipelineDescriptor alloc] init];
  pd.vertexFunction = c->vfn;
  pd.fragmentFunction = c->ffn;
  // The engine declares MSAA only for the pipelines it draws on-screen with,
  // so the count is part of the pipeline identity (see S3DBlendVariant.samples).
  if (samples < 1) samples = 1;
  pd.rasterSampleCount = (NSUInteger)samples;
  // The color-attachment pixel format is part of the pipeline object, so a draw
  // into a Context3DTextureFormat.RGBA_HALF_FLOAT render target needs a pipeline
  // built for RGBA16F (see s3d_target_is_half). Metal rejects a pass whose
  // attachment format does not match the pipeline's.
  // A native program declares its own colour-attachment formats (float targets, MRT),
  // so the pipeline is built from the context in that case instead of from isHalf.
  int nc = 1;
  MTLPixelFormat fmt0 = isHalf ? MTLPixelFormatRGBA16Float : MTLPixelFormatBGRA8Unorm;
  if (c->nativeMode) {
    nc = c->nativeNColor > 0 ? c->nativeNColor : 1;
    if (nc > 8) nc = 8;
    if (c->nativeColorFmt[0] != 0) fmt0 = (MTLPixelFormat)c->nativeColorFmt[0];
  } else if (c->rtCount > 1) {
    // MRT（AGAL 路）：附件数与逐 slot 格式同 native 路一样烘进 PSO。
    nc = c->rtCount > 4 ? 4 : c->rtCount;
  }
  for (int ai = 0; ai < nc; ai++) {
    MTLPixelFormat f = ai == 0 ? fmt0
        : (c->nativeMode ? (MTLPixelFormat)c->nativeColorFmt[ai]
                         : (c->rtSlots[ai] != nil ? c->rtSlots[ai].pixelFormat : MTLPixelFormatInvalid));
    pd.colorAttachments[ai].pixelFormat = f;
    pd.colorAttachments[ai].writeMask = writeMask;
    pd.colorAttachments[ai].blendingEnabled = NO;
  }
  // Color write mask (setColorMask). Metal bakes it into the pipeline, so the
  // caller passes the mask recorded by the last setColorMask -- MTLClearMaskAll
  // when all four channels are writable, which is also the descriptor default.
  // (writeMask is applied per attachment in the loop above.)
  // Depth/stencil: only when the manifest allocated the attachment
  // (ASC_RENDER_DEPTH_STENCIL). The pipeline must declare the depth/stencil pixel
  // format or the render pass's depth attachment would be ignored; depth test /
  // stencil ops themselves are driven by Context3D_setDepthTest/setStencilActions
  // (stage 87) and land on the encoder in s3d_draw below.
  if (c->nativeMode ? (c->nativeDepth != nil) : (c->depthStencil != nil)) {
    // A native pass may bring its own depth texture (a sampled depth attachment is
    // the whole point of createDepthTexture), so its format wins over the fixed
    // back-buffer D32S8.
    //
    // The stencil slot must follow the DEPTH format's own capability, not copy it:
    // Metal aborts the pipeline with "stencilAttachmentPixelFormat
    // MTLPixelFormatDepth32Float is not stencil renderable" when a depth-only
    // texture (DEPTH_32F / DEPTH_16, no stencil channel) is declared as both.
    // Leaving the stencil format Invalid is what makes a depth-only attachment
    // legal; a packed D32S8 texture keeps both.
    MTLPixelFormat dfmt = MTLPixelFormatDepth32Float_Stencil8;
    if (c->nativeMode && c->nativeDepth != nil) dfmt = c->nativeDepth.pixelFormat;
    pd.depthAttachmentPixelFormat = dfmt;
    pd.stencilAttachmentPixelFormat = (dfmt == MTLPixelFormatDepth32Float_Stencil8)
        ? MTLPixelFormatDepth32Float_Stencil8 : MTLPixelFormatInvalid;
  }
  // Blending defaults to off; setBlendFactors turns it on. Stage3D's initial
  // state is (ONE, ZERO), which is exactly "no blending".
  if (blendSource != NULL || blendDest != NULL) {
    MTLBlendFactor sf = s3d_blend_factor(blendSource);
    MTLBlendFactor df = s3d_blend_factor(blendDest);
    for (int ai = 0; ai < nc; ai++) {
      pd.colorAttachments[ai].blendingEnabled = YES;
      pd.colorAttachments[ai].sourceRGBBlendFactor = sf;
      pd.colorAttachments[ai].destinationRGBBlendFactor = df;
      pd.colorAttachments[ai].sourceAlphaBlendFactor = sf;
      pd.colorAttachments[ai].destinationAlphaBlendFactor = df;
      pd.colorAttachments[ai].rgbBlendOperation = MTLBlendOperationAdd;
      pd.colorAttachments[ai].alphaBlendOperation = MTLBlendOperationAdd;
    }
  }

  // Vertex descriptor: one layout per stream, stride = components * 4 bytes.
  MTLVertexDescriptor* vd = [MTLVertexDescriptor vertexDescriptor];
  for (int i = 0; i < c->numStreams && i < 8; i++) {
    if (c->streams[i].components <= 0) continue;
    int bi = S3D_STREAM_BASE + i;
    vd.attributes[i].format = s3d_vformat(c->streams[i].components);
    vd.attributes[i].offset = 0;
    vd.attributes[i].bufferIndex = bi;
    vd.layouts[bi].stride = c->streams[i].components * sizeof(float);
    if (c->streams[i].divisor > 0) {
      // E6 instancing: one row per instance.
      vd.layouts[bi].stepFunction = MTLVertexStepFunctionPerInstance;
      vd.layouts[bi].stepRate = 1;
    } else {
      vd.layouts[bi].stepFunction = MTLVertexStepFunctionPerVertex;
      vd.layouts[bi].stepRate = 1;
    }
  }
  pd.vertexDescriptor = vd;

  asc_tr_pso++;
  id<MTLRenderPipelineState> pso = [c->device newRenderPipelineStateWithDescriptor:pd error:err];
  [pd release];
  return pso;
}

// Drop every cached blend variant (program change / context destruction). The
// bound pipeline is one of them, so it is cleared as well; the caller assigns a
// fresh one right after.
static void s3d_clear_variants(S3DContext* c) {
  for (int i = 0; i < c->nbvars; i++) {
    if (c->bvars[i].pso != nil) [c->bvars[i].pso release];
    c->bvars[i].pso = nil;
    c->bvars[i].sf[0] = '\0';
    c->bvars[i].df[0] = '\0';
    c->bvars[i].writeMask = 0;
    c->bvars[i].samples = 0;
  }
  c->nbvars = 0;
  c->pso = nil;
}

// MTLColorWriteMask bits for the mask recorded on the context (all four channels
// by default, which s3d_create sets).
static unsigned int s3d_color_mask_bits(const S3DContext* c) {
  unsigned int m = 0;
  if (c->colorMaskR) m |= MTLColorWriteMaskRed;
  if (c->colorMaskG) m |= MTLColorWriteMaskGreen;
  if (c->colorMaskB) m |= MTLColorWriteMaskBlue;
  if (c->colorMaskA) m |= MTLColorWriteMaskAlpha;
  return m;
}

// Whether the NEXT encoded draw lands on a half-float (RGBA16F) color attachment.
// Only a render-to-texture target can be one: the back buffer is always BGRA8.
static int s3d_target_is_half(S3DContext* c) {
  if (c->renderOverride == nil) return 0;
  return c->renderOverride.pixelFormat == MTLPixelFormatRGBA16Float ? 1 : 0;
}

// The vertex-descriptor half of the pipeline identity (see S3DBlendVariant.vertSig).
static unsigned int s3d_vertex_sig(const S3DContext* c) {
  unsigned int sig = 0;
  for (int i = 0; i < 8 && i < c->numStreams; i++) {
    unsigned int comp = c->streams[i].components > 0 ? (unsigned int)c->streams[i].components : 0u;
    if (comp > 7u) comp = 7u;
    sig |= (comp & 7u) << (i * 4);
    if (c->streams[i].divisor > 0) sig |= 1u << (i * 4 + 3);
  }
  return sig;
}

// Select the pipeline whose baked blend + color-write state matches what is
// currently recorded on the context, building and caching it on first use. Called
// once per encoded draw: a setBlendFactors or setColorMask between two draws
// (same program) now takes effect instead of being silently ignored.
static void s3d_select_pso(S3DContext* c) {
  if (c->vfn == nil || c->ffn == nil) return;
  char sf[32], df[32];
  s3d_factor_key(sf, c->blendSource);
  s3d_factor_key(df, c->blendDest);
  unsigned int wm = s3d_color_mask_bits(c);
  int samples = s3d_pass_samples(c);
  int isHalf = s3d_target_is_half(c);
  unsigned int vertSig = s3d_vertex_sig(c);
  // A native program's attachment formats are part of the pipeline identity for the
  // same reason isHalf is: Metal rejects a pass whose attachment format differs from
  // the pipeline's. AGAL only ever had two formats, so it keeps the cheap key.
  unsigned int fmtKey = isHalf ? 4u : 0u;
  int ncolor = 1;
  unsigned int fmtRest[7];
  for (int k = 0; k < 7; k++) fmtRest[k] = 0;
  if (c->nativeMode) {
    fmtKey = 1000u + (unsigned int)(c->nativeColorFmt[0] != 0 ? c->nativeColorFmt[0] : (int)MTLPixelFormatBGRA8Unorm);
    ncolor = c->nativeNColor > 0 ? (c->nativeNColor > 8 ? 8 : c->nativeNColor) : 1;
    for (int k = 1; k < 8; k++) fmtRest[k - 1] = (unsigned int)c->nativeColorFmt[k];
  } else if (c->rtCount > 1) {
    // MRT：附件数 + 逐 slot 半浮点位图进变体键（AGAL slot 只有 BGRA8/RGBA16F）。
    ncolor = c->rtCount > 4 ? 4 : c->rtCount;
    unsigned int hb = 0;
    for (int i = 0; i < ncolor; i++)
      if (c->rtSlots[i] != nil && c->rtSlots[i].pixelFormat == MTLPixelFormatRGBA16Float) hb |= 1u << i;
    fmtKey = 2000u + hb;
  }
  for (int i = 0; i < c->nbvars; i++) {
    if (strcmp(c->bvars[i].sf, sf) == 0 && strcmp(c->bvars[i].df, df) == 0 &&
        c->bvars[i].writeMask == wm && c->bvars[i].samples == samples &&
        c->bvars[i].fmtKey == fmtKey && c->bvars[i].ncolor == ncolor &&
        c->bvars[i].vertSig == vertSig) {
      int sameRest = 1;
      for (int k = 0; k < 7; k++) {
        if (c->bvars[i].fmtRest[k] != fmtRest[k]) { sameRest = 0; break; }
      }
      if (!sameRest) continue;
      c->bvars[i].stamp = ++c->bstamp;
      c->pso = c->bvars[i].pso;
      return;
    }
  }
  asc_tr_psomiss++;
  NSError* err = nil;
  id<MTLRenderPipelineState> pso = s3d_make_pso(c, c->blendSource, c->blendDest, wm, samples, isHalf, &err);
  if (pso == nil) {
    fprintf(stderr, "stage3d_glue: blend variant pipeline failed: %s\n", [[err localizedDescription] UTF8String]);
    return;  // keep the previous pipeline: a wrong blend beats no draw at all
  }
  int idx;
  if (c->nbvars < S3D_MAX_BLEND_VARIANTS) {
    idx = c->nbvars++;
  } else {
    // Cache full: evict the least recently used variant. Starling registers fewer
    // than a dozen blend modes; away3d adds a handful of color-mask combinations
    // (all-on / all-off), so this only guards a pathological program.
    idx = 0;
    for (int i = 1; i < c->nbvars; i++) if (c->bvars[i].stamp < c->bvars[idx].stamp) idx = i;
    if (c->bvars[idx].pso != nil) [c->bvars[idx].pso release];
  }
  s3d_factor_key(c->bvars[idx].sf, c->blendSource);
  s3d_factor_key(c->bvars[idx].df, c->blendDest);
  c->bvars[idx].writeMask = wm;
  c->bvars[idx].samples = samples;
  c->bvars[idx].fmtKey = fmtKey;
  for (int k = 0; k < 7; k++) c->bvars[idx].fmtRest[k] = fmtRest[k];
  c->bvars[idx].ncolor = ncolor;
  c->bvars[idx].vertSig = vertSig;
  c->bvars[idx].pso = pso;
  c->bvars[idx].stamp = ++c->bstamp;
  c->pso = pso;
}

// Release everything a cache slot owns (its functions and every blend-variant
// pipeline built from them). The slot's KEY is deliberately left in place: it is
// how an emptied slot is still found on the next switch to that program.
static void s3d_prog_release(S3DProgramCache* e) {
  if (e->vfn != nil) { [e->vfn release]; e->vfn = nil; }
  if (e->ffn != nil) { [e->ffn release]; e->ffn = nil; }
  for (int i = 0; i < e->nbvars; i++) {
    if (e->bvars[i].pso != nil) [e->bvars[i].pso release];
    e->bvars[i].pso = nil;
    e->bvars[i].sf[0] = '\0';
    e->bvars[i].df[0] = '\0';
    e->bvars[i].writeMask = 0;
    e->bvars[i].samples = 0;
  }
  e->nbvars = 0;
}

// Move the LIVE program (c->vfn/c->ffn + its blend variants) into the cache slot
// named c->progKey so a later switch back to it is a pointer lookup instead of a
// Metal recompile. Ownership MOVES: the live slots are emptied afterwards, so at
// any moment exactly one place owns each function/pipeline. A full table evicts
// the least recently used slot (never the one being stashed: it is refreshed).
// No-op when the live program is unkeyed (key == NULL).
static void s3d_prog_stash(S3DContext* c) {
  if (c->progKey == NULL) return;
  int idx = -1;
  for (int i = 0; i < c->nprogs; i++) if (c->progs[i].key == c->progKey) { idx = i; break; }
  if (idx < 0) {
    if (c->nprogs < S3D_MAX_PROGRAMS) {
      idx = c->nprogs++;
      c->progs[idx].key = c->progKey;
      c->progs[idx].vfn = nil;
      c->progs[idx].ffn = nil;
      c->progs[idx].nbvars = 0;
    } else {
      idx = 0;
      for (int i = 1; i < c->nprogs; i++) if (c->progs[i].stamp < c->progs[idx].stamp) idx = i;
      s3d_prog_release(&c->progs[idx]);
      c->progs[idx].key = c->progKey;
    }
  } else {
    // The slot still holds an older copy of this program's state (a recompile of
    // the same Program3D): drop it, the live state replaces it below.
    s3d_prog_release(&c->progs[idx]);
  }
  S3DProgramCache* e = &c->progs[idx];
  e->vfn = c->vfn;
  e->ffn = c->ffn;
  memcpy(e->bvars, c->bvars, sizeof(e->bvars));
  e->nbvars = c->nbvars;
  e->ncolor = c->agalNColor;
  e->srcHash = c->progHash;
  e->vsText = c->progVs;
  e->fsText = c->progFs;
  e->stamp = ++c->progstamp;
  c->vfn = nil;
  c->ffn = nil;
  c->progVs = NULL;
  c->progFs = NULL;
  c->nbvars = 0;
  memset(c->bvars, 0, sizeof(c->bvars));
  c->pso = nil;   // the bound pipeline was one of the variants just moved
  c->progKey = NULL;
}

// Move a cached program's state back into the live slots. The slot keeps its key
// (so it is still findable) and gives up ownership of the resources.
static void s3d_prog_load(S3DContext* c, int idx) {
  S3DProgramCache* e = &c->progs[idx];
  c->vfn = e->vfn;
  c->ffn = e->ffn;
  memcpy(c->bvars, e->bvars, sizeof(c->bvars));
  c->nbvars = e->nbvars;
  c->agalNColor = e->ncolor;
  e->vfn = nil;
  e->ffn = nil;
  e->nbvars = 0;
  memset(e->bvars, 0, sizeof(e->bvars));
  // Re-selected from the restored variants by the next s3d_draw.
  c->pso = nil;
  c->progKey = e->key;
  c->progHash = e->srcHash;
  c->progVs = e->vsText;
  c->progFs = e->fsText;
  e->stamp = ++c->progstamp;
}

// FNV-1a over both shader sources: the cache slot's content check. The Program3D
// pointer alone is not enough — Stage3D lets the SAME Program3D be re-uploaded
// with new bytecode (Program3D.upload), which produces different MSL that must be
// recompiled instead of silently reusing the stale pipeline.
static unsigned long long s3d_src_hash(const char* vs, const char* fs) {
  unsigned long long h = 1469598103934665603ULL;
  for (const char* p = vs; p != NULL && *p != '\0'; p++) { h ^= (unsigned char)*p; h *= 1099511628211ULL; }
  h ^= 0xFFUL; h *= 1099511628211ULL;   // separator: vs and fs must not be confusable
  for (const char* p = fs; p != NULL && *p != '\0'; p++) { h ^= (unsigned char)*p; h *= 1099511628211ULL; }
  return h;
}

// Compile vertex + fragment MSL into the program's functions and build the
// pipeline for the blend factors in effect right now. `key` is the Program3D
// identity the caller wants current (NULL = compile without caching).
// Returns 1 on success, 0 on failure (errbuf receives a truncated message).
// MRT：片元 MSL 里最大的 [[color(N)]]+1（翻译器保证 color0 恒在）。
static int s3d_msl_ncolor(const char* src) {
  int n = 1;
  if (src == NULL) return n;
  for (const char* p = src; (p = strstr(p, "[[color(")) != NULL; p += 8) {
    if (p[8] >= '0' && p[8] <= '7') { int k = p[8] - '0' + 1; if (k > n) n = k; }
  }
  return n;
}

int s3d_compile(void* ctx, void* key, const char* vs_msl, const char* fs_msl, char* errbuf, int errbuf_size) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  // Any program switch leaves the other channel: the native uniform model (named
  // uniforms) and the AGAL one (a 256-register file) are not interchangeable, and a
  // draw that mixed them would read whatever the other channel last staged. The
  // native path sets nativeMode BEFORE compiling because the seeded pipeline below
  // reads it, so it says so through a one-shot flag.
  if (!c->compilingNative) c->nativeMode = 0;
  c->compilingNative = 0;
  asc_tr_compile++;
  // away3d alternates its two materials on every frame, so this entry point runs
  // on nearly every draw. A program whose source is already compiled is merely
  // SELECTED here (see S3DProgramCache) — only new MSL reaches the Metal
  // compiler, exactly like AIR's program bind.
  //
  // Fast path before the source hash: hashing both translated sources (tens of
  // KB on a scene like nyc-m36) on EVERY draw cost 35% of the main thread once
  // the stream cache was in place. A native program's translated text is a pair
  // of immutable strings owned by its NativeProgram3D (a re-upload makes a new
  // object -> new pointers), and an AGAL program is only re-translated into new
  // strings when it is re-uploaded, so equal (key, vs, fs) pointers mean equal
  // content. Any other shape falls through to the FNV check below.
  if (key != NULL && key == c->progKey && vs_msl == c->progVs && fs_msl == c->progFs) return 1;
  if (key != NULL) {
    int cached = -1;
    for (int i = 0; i < c->nprogs; i++) if (c->progs[i].key == key) { cached = i; break; }
    if (cached >= 0 && vs_msl == c->progs[cached].vsText && fs_msl == c->progs[cached].fsText) {
      if (c->progKey == key && vs_msl == c->progVs && fs_msl == c->progFs) return 1;
      if (c->progKey != key) { s3d_prog_stash(c); s3d_prog_load(c, cached); return 1; }
    }
  }
  const unsigned long long srchash = s3d_src_hash(vs_msl, fs_msl);
  if (key != NULL) {
    int cached = -1;
    for (int i = 0; i < c->nprogs; i++) if (c->progs[i].key == key) { cached = i; break; }
    if (cached >= 0 && c->progs[cached].srcHash == srchash) {
      // Already compiled from exactly this source: bind it instead of rebuilding.
      if (c->progKey == key && c->progHash == srchash) return 1;
      if (c->progKey != key) { s3d_prog_stash(c); s3d_prog_load(c, cached); return 1; }
    }
    // Preserve whatever program is live, then drop a stale copy of THIS one.
    // (Re-find it afterwards: the stash may have evicted that very slot.)
    s3d_prog_stash(c);
    for (int i = 0; i < c->nprogs; i++) if (c->progs[i].key == key) { s3d_prog_release(&c->progs[i]); break; }
  } else {
    // No identity to cache under: the previous program is unreachable.
    s3d_clear_variants(c);
    if (c->vfn != nil) { [c->vfn release]; c->vfn = nil; }
    if (c->ffn != nil) { [c->ffn release]; c->ffn = nil; }
  }
  if (asc_s3d_dump()) {
    fprintf(stderr, "=== MSL VERTEX ===\n%s\n=== MSL FRAGMENT ===\n%s\n=== END MSL ===\n", vs_msl, fs_msl);
  }
  NSError* err = nil;
  asc_tr_full++;
  id<MTLLibrary> vlib = [c->device newLibraryWithSource:[NSString stringWithUTF8String:vs_msl] options:nil error:&err];
  if (vlib == nil) {
    fprintf(stderr, "stage3d_glue: MSL(vertex) compile failed: %s\n", [[err localizedDescription] UTF8String]);
    if (errbuf && errbuf_size > 0) snprintf(errbuf, errbuf_size, "MSL(vertex): %s", [[err localizedDescription] UTF8String]);
    return 0;
  }
  id<MTLFunction> vfn = [vlib newFunctionWithName:@"vs_main"];
  if (vfn == nil) {
    if (errbuf && errbuf_size > 0) snprintf(errbuf, errbuf_size, "MSL: no vs_main");
    [vlib release];   // MRC: nothing else kept it
    return 0;
  }

  id<MTLLibrary> flib = [c->device newLibraryWithSource:[NSString stringWithUTF8String:fs_msl] options:nil error:&err];
  if (flib == nil) {
    fprintf(stderr, "stage3d_glue: MSL(fragment) compile failed: %s\n", [[err localizedDescription] UTF8String]);
    if (errbuf && errbuf_size > 0) snprintf(errbuf, errbuf_size, "MSL(fragment): %s", [[err localizedDescription] UTF8String]);
    [vfn release];
    [vlib release];
    return 0;
  }
  id<MTLFunction> ffn = [flib newFunctionWithName:@"fs_main"];
  if (ffn == nil) {
    if (errbuf && errbuf_size > 0) snprintf(errbuf, errbuf_size, "MSL: no fs_main");
    [vfn release];
    [vlib release];
    [flib release];
    return 0;
  }

  // The live slots are already empty: the code above either restored this
  // program from the cache or moved the previous one into its slot.
  c->vfn = vfn;
  c->ffn = ffn;
  c->agalNColor = s3d_msl_ncolor(fs_msl);
  // MRC: the libraries are +1 and no longer needed once the functions are
  // created; the functions themselves stay retained on the context so a later
  // setBlendFactors can build another variant of the same program.
  [vlib release];
  [flib release];

  // The functions are live; the PIPELINE deliberately is not. A native program's
  // vertex descriptor comes from the streams bound at draw time (the engine does
  // setProgram -> setVertexBufferAt -> draw), so building it here described zero
  // attributes and Metal rejected a perfectly good program with "Vertex attribute
  // aPos(0) is missing from the vertex descriptor" (apps/shader-m30). Deferring is
  // what AGAL has always done; native mode now matches. nativePsoPending is cleared
  // by s3d_draw, which is also where a build failure is reported with the program's
  // own error text instead of a bare pipeline error.
  s3d_clear_variants(c);
  c->pso = nil;
  c->nativePsoPending = 1;
  // Record the live program's identity + source hash, so the next switch away
  // stashes it under the right slot and a re-upload is detected.
  c->progKey = key;
  c->progHash = srchash;
  c->progVs = vs_msl;
  c->progFs = fs_msl;
  for (int i = 0; i < c->nprogs; i++) if (c->progs[i].key == key) { c->progs[i].stamp = ++c->progstamp; break; }
  return 1;
}

// ---- render ----

void s3d_clear(void* ctx, float r, float g, float b, float a, float depth, unsigned int stencil, int maskBits) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->clearR = r; c->clearG = g; c->clearB = b; c->clearA = a;
  c->clearDepthValue = depth;
  c->clearStencilValue = stencil & 0xFFu;
  // Stage3D's clear() is NOT an immediate clear; it records the color and the
  // next drawTriangles applies it as the render pass load action. Starling calls
  // clear() once per frame, then issues many drawTriangles — so each draw must
  // NOT re-clear (that would erase every prior batch). Defer via these flags.
  // The Context3DClearMask bits (COLOR=1/DEPTH=2/STENCIL=4) select which
  // attachments are cleared. Starling clears all three once per frame, writing
  // DEFAULT_STENCIL_VALUE (127) into the stencil so the first mask pass's
  // EQUAL comparison succeeds (see clearStencilValue above).
  c->clearPending = 1;
  c->clearColor = (maskBits & 1) ? 1 : 0;
  c->clearDepth = (maskBits & 2) ? 1 : 0;
  c->clearStencil = (maskBits & 4) ? 1 : 0;
}

// The setters below are called by Starling before EVERY batch, usually with the
// same values, so they return early when nothing changed and otherwise mark the
// depth/stencil selection dirty. The select itself is a CACHE LOOKUP
// (s3d_select_dss), not a build: alternating the state between draws is cheap now.
// (The early return alone was not enough -- away3d alternates depth state on
// every draw, so "changed" was true every time and each draw allocated a driver
// object; see S3DDssVariant.)
static int s3d_streq(const char* a, const char* b) {
  if (a == b) return 1;
  if (a == NULL || b == NULL) return 0;
  return strcmp(a, b) == 0;
}

void s3d_set_depth(void* ctx, int depthMask, const char* compareMode) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  if (c->depthWrite == depthMask && s3d_streq(c->depthCompare, compareMode)) return;
  c->depthWrite = depthMask;
  c->depthCompare = compareMode;
  c->dssDirty = 1;
}

void s3d_set_cull(void* ctx, const char* face) {
  if (ctx == NULL) return;
  ((S3DContext*)ctx)->cullMode = face;
}

// setColorMask: record the per-channel write mask used by the next draw
// (Stage3D's set-state-then-drawTriangles order). It is baked into the pipeline
// variant, so nothing is applied here -- s3d_select_pso picks/creates the
// matching pipeline when the draw is encoded.
void s3d_set_color_mask(void* ctx, int r, int g, int b, int a) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->colorMaskR = r ? 1 : 0;
  c->colorMaskG = g ? 1 : 0;
  c->colorMaskB = b ? 1 : 0;
  c->colorMaskA = a ? 1 : 0;
}

void s3d_set_stencil(void* ctx, const char* face, const char* compare, const char* bothPass, const char* depthFail, const char* dpFail) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  if (s3d_streq(c->stencilFace, face) && s3d_streq(c->stencilCompare, compare) &&
      s3d_streq(c->stencilBothPass, bothPass) && s3d_streq(c->stencilDepthFail, depthFail) &&
      s3d_streq(c->stencilDepthPassStencilFail, dpFail)) return;
  c->stencilFace = face;
  c->stencilCompare = compare;
  c->stencilBothPass = bothPass;
  c->stencilDepthFail = depthFail;
  c->stencilDepthPassStencilFail = dpFail;
  c->dssDirty = 1;
}

void s3d_set_stencil_ref(void* ctx, unsigned int ref, unsigned int readMask, unsigned int writeMask) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->stencilRef = ref & 0xFFu;
  // Stage3D's read/write mask have 8-bit defaults; a caller passing 0 means
  // "unset" in practice (Starling never passes masks), so keep 0xFF for that.
  unsigned int rm = (readMask != 0) ? (readMask & 0xFFu) : c->stencilReadMask;
  unsigned int wm = (writeMask != 0) ? (writeMask & 0xFFu) : c->stencilWriteMask;
  // The reference value is read per draw (setStencilReferenceValue on the
  // encoder), so only the masks need to invalidate the cached state.
  if (rm != c->stencilReadMask || wm != c->stencilWriteMask) {
    c->stencilReadMask = rm;
    c->stencilWriteMask = wm;
    c->dssDirty = 1;
  }
}

void s3d_set_sampler_state_i(void* ctx, int unit, int filter, int wrap, int mip) {
  asc_tr_smpseti++;
  if (ctx == NULL) return;
  if (unit < 0 || unit >= S3D_MAX_TEX) return;
  { S3DContext* tc = (S3DContext*)ctx;
    if (unit + 1 > tc->texUnitsUsed[0]) tc->texUnitsUsed[0] = unit + 1;
    if (unit + 1 > tc->texUnitsUsed[1]) tc->texUnitsUsed[1] = unit + 1; }
  S3DContext* c = (S3DContext*)ctx;
  if (filter < 0 || filter > 1) filter = 0;
  if (wrap < 0 || wrap > 1) wrap = 0;
  if (mip < 0 || mip > 2) mip = 0;
  for (int st = 0; st < 2; st++) {
    c->samplerFilter[st][unit] = filter;
    c->samplerWrap[st][unit] = wrap;
    c->samplerMip[st][unit] = mip;
    c->samplerStateSet[st][unit] = 1;
  }
}

// Native programs name a stage with their sampler, so their state is written to one
// row only (see the field comment). `stage` is the compiler's: 0 = vertex, 1 = fragment.
void s3d_native_set_sampler_state(void* ctx, int stage, int unit, int filter, int wrap, int mip) {
  if (ctx == NULL) return;
  if (stage < 0 || stage > 1) stage = S3D_STAGE_FS;
  if (unit < 0 || unit >= S3D_MAX_TEX) return;
  if (filter < 0 || filter > 1) filter = 0;
  if (wrap < 0 || wrap > 1) wrap = 0;
  if (mip < 0 || mip > 2) mip = 0;
  S3DContext* c = (S3DContext*)ctx;
  c->samplerFilter[stage][unit] = filter;
  c->samplerWrap[stage][unit] = wrap;
  c->samplerMip[stage][unit] = mip;
  c->samplerStateSet[stage][unit] = 1;
}

// setSamplerStateAt(unit, wrap, filter, mipfilter): the AS3 side passes enum
// *strings*, which decode to the same ints s3d_set_sampler_state_i takes. Stage3D
// keeps ONE per-unit sampler state, written by both this call and the AGAL `tex`
// flags of the bound program, so "last writer wins" -- which is why the AGAL
// path (s3d_set_sampler_state_i, called from Context3D_setProgram) and this path
// must share the same storage.
void s3d_set_sampler_state(void* ctx, int unit, const char* wrap, const char* filter, const char* mipfilter) {
  int f = (filter != NULL && !strcmp(filter, "nearest")) ? 1 : 0;
  int w = (wrap != NULL && !strcmp(wrap, "repeat")) ? 1 : 0;
  int m = 0;
  if (mipfilter != NULL) {
    if (!strcmp(mipfilter, "mipnearest")) m = 1;
    else if (!strcmp(mipfilter, "miplinear")) m = 2;
  }
  s3d_set_sampler_state_i(ctx, unit, f, w, m);
}

void s3d_set_scissor(void* ctx, int on, int x, int y, int w, int h) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->scissorOn = on;
  c->scissorX = x; c->scissorY = y; c->scissorW = w; c->scissorH = h;
}

// Record the blend factors for the following draws. Metal bakes the blend state
// into the pipeline, so the factors are honored by selecting (or lazily building)
// the matching variant when the next draw is encoded — Stage3D's set-state-then-
// drawTriangles order, with no recompile of the MSL itself.
void s3d_set_blend(void* ctx, const char* sourceFactor, const char* destFactor) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->blendSource = sourceFactor;
  c->blendDest = destFactor;
}

// Instance count for the next draw (drawTrianglesInstanced). 0 clamps to 1.
void s3d_set_instance_count(void* ctx, int n) {
  if (ctx == NULL) return;
  ((S3DContext*)ctx)->instanceCount = n > 0 ? n : 1;
}

// E6 instancing: per-stream step rate (0 = per vertex, > 0 = per instance).
// Metal bakes the descriptor's step function into the pipeline, so the divisor
// signature is part of the variant key (S3DBlendVariant.vertSig): a change simply
// selects another cached pipeline, and alternating instanced and static draws of
// one program (apps/nyc-m36: pedestrians and cars) keep both pipelines cached.
// The setter is a no-op when the stream already carries the asked-for class.
void s3d_set_vertex_divisor(void* ctx, int stream, int divisor) {
  if (ctx == NULL) return;
  if (stream < 0 || stream >= 8) return;
  S3DContext* c = (S3DContext*)ctx;
  int want = divisor > 0 ? 1 : 0;
  if (c->streams[stream].divisor == want) return;
  c->streams[stream].divisor = want;
}

// Encode one draw into the frame's batch: append a render pass (clear on the
// first draw after clear(), load afterwards) with the bound index/vertex
// streams and pipeline. The batch is committed + waited ONCE per frame by
// s3d_flush — see the `batch` field for why waiting per draw was costing
// ~0.5 ms of round-trip latency each. This is still a clear/draw/present-per-
// frame model: the render target is only valid after the frame's flush.
int s3d_draw(void* ctx, int numTriangles) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  asc_tr_draw++;
  asc_tr_report();
  const int dbg = asc_s3d_stats();
  const double t_dbg0 = dbg ? asc_dbg_now_ms() : 0.0;
  // The program's functions must exist (compile ran) and geometry must be bound.
  if (c->vfn == nil || c->numStreams == 0) return 0;
  // Deferred native pipeline (see S3DContext.nativePsoPending): NOW the streams are
  // bound, so the descriptor describes the author's attributes. A failure here is
  // the program's problem, stated once and then never retried -- a per-frame rebuild
  // of a doomed pipeline would flood stderr at 120 Hz.
  if (c->nativePsoPending) {
    c->nativePsoPending = 0;
    NSError* perr = nil;
    const int pendSamples = s3d_pass_samples(c);
    id<MTLRenderPipelineState> pso = s3d_make_pso(c, c->blendSource, c->blendDest,
                                                  s3d_color_mask_bits(c), pendSamples,
                                                  s3d_target_is_half(c), &perr);
    if (pso == nil) {
      fprintf(stderr, "stage3d_glue: native pipeline create failed: %s\n",
              perr != nil ? [[perr localizedDescription] UTF8String] : "(no error)");
      c->vfn = nil;
      c->ffn = nil;
      return 0;
    }
    // Seed the one variant that matches the current state, so the selection below
    // is a hit and the seeded object is the one that gets used.
    s3d_factor_key(c->bvars[0].sf, c->blendSource);
    s3d_factor_key(c->bvars[0].df, c->blendDest);
    c->bvars[0].writeMask = s3d_color_mask_bits(c);
    c->bvars[0].samples = pendSamples;
    c->bvars[0].isHalf = s3d_target_is_half(c);
    c->bvars[0].fmtKey = 1000u + (unsigned int)(c->nativeColorFmt[0] != 0 ? c->nativeColorFmt[0] : (int)MTLPixelFormatBGRA8Unorm);
    for (int k = 0; k < 7; k++) c->bvars[0].fmtRest[k] = (unsigned int)c->nativeColorFmt[k + 1];
    c->bvars[0].ncolor = c->nativeNColor > 0 ? (c->nativeNColor > 8 ? 8 : c->nativeNColor) : 1;
    c->bvars[0].vertSig = s3d_vertex_sig(c);
    c->bvars[0].pso = pso;
    c->bvars[0].stamp = ++c->bstamp;
    c->nbvars = 1;
    c->pso = pso;
  }
  // AIR fidelity: a mip-filtered sampler (miplinear/mipnearest) on a texture
  // that has NO mip chain makes AIR drop the entire draw -- the target keeps
  // whatever was there (measured in temp/sampprobe A6: a 2x2 level-0-only
  // texture read back as the clear colour, while the same texture with
  // <2d,linear,nomip> drew normally). Sampling level 0 with a clamped
  // derivative instead would be a silent divergence in the opposite direction:
  // it renders an aliased image where AIR renders nothing.
  for (int i = 0; i < S3D_MAX_TEX; i++) {
    if (c->samplerStateSet[S3D_STAGE_FS][i] && c->samplerMip[S3D_STAGE_FS][i] != 0 && c->texHasMips[S3D_STAGE_FS][i] == 0 && c->textures[S3D_STAGE_FS][i] != nil) {
      asc_tr_mipdrop++;
      if (asc_s3d_dump())
        fprintf(stderr, "S3D mip-drop: unit %d asks for mipmaps but the bound texture has no chain (AIR drops the draw)\n", i);
      // AIR still clears the frame it dropped into (the A6 probe read back the
      // clear colour), so consume the pending COLOUR clear here instead of
      // letting the frame keep the previous frame's pixels when every draw in it
      // is dropped. Depth/stencil need no handling: they are only attached to a
      // pass that actually draws.
      if (c->clearPending && c->clearColor) {
        @autoreleasepool {
          if (c->batch == nil) c->batch = [[c->queue commandBuffer] retain];
          if (c->batch != nil) {
            const int msaaClear = s3d_pass_samples(c);
            MTLRenderPassDescriptor* drp = [MTLRenderPassDescriptor renderPassDescriptor];
            if (msaaClear > 1) {
              // Clear the multisample buffer (the real surface these draws land
              // in) and resolve it down so the frame keeps the clear colour.
              drp.colorAttachments[0].texture = c->msaaColor;
              drp.colorAttachments[0].resolveTexture = c->target;
              drp.colorAttachments[0].storeAction = MTLStoreActionMultisampleResolve;
              c->msaaResolvePending = 0;
            } else {
              drp.colorAttachments[0].texture = c->renderOverride != nil ? c->renderOverride : c->target;
              drp.colorAttachments[0].storeAction = MTLStoreActionStore;
            }
            drp.colorAttachments[0].loadAction = MTLLoadActionClear;
            drp.colorAttachments[0].clearColor = MTLClearColorMake((double)c->clearR, (double)c->clearG, (double)c->clearB, (double)c->clearA);
            for (int ai = 1; ai < c->rtCount && ai < 4; ai++) {
              drp.colorAttachments[ai].texture = c->rtSlots[ai];
              drp.colorAttachments[ai].loadAction = MTLLoadActionClear;
              drp.colorAttachments[ai].clearColor = MTLClearColorMake((double)c->clearR, (double)c->clearG, (double)c->clearB, (double)c->clearA);
              drp.colorAttachments[ai].storeAction = MTLStoreActionStore;
            }
            id<MTLRenderCommandEncoder> e = [c->batch renderCommandEncoderWithDescriptor:drp];
            if (e != nil) [e endEncoding];
            c->clearPending = 0;
          }
        }
      }
      return 0;
    }
  }
  // Bind the pipeline whose baked blend state matches the current blend factors;
  // this is what makes setBlendFactors observable after the program was compiled.
  s3d_select_pso(c);
  if (c->pso == nil) return 0;
  // AIR 实测（temp/mrtprobe/air）：活跃 slot 数超过程序输出数 ⇒ 整笔 draw 静默
  // 丢弃，clear 仍生效（先 settle pending clear 再退）。
  if (!c->nativeMode && c->rtCount > c->agalNColor) { s3d_apply_pending_clear(c); return 0; }
  // Native channel, opposite direction: an output with no attachment behind it makes
  // Metal refuse the whole pass, so name the mismatch instead of letting the draw
  // vanish. Binding MORE targets than the program writes stays legal here -- each
  // native attachment loads and stores on its own, so an unwritten slot keeps its
  // contents (a G-buffer pass that fills only part of the set).
  if (c->nativeMode && c->nativeProgNColor > c->nativeNColor) {
    fprintf(stderr, "stage3d_glue: native program writes %d colour attachments but the "
                    "target set binds %d; the draw is dropped\n",
            c->nativeProgNColor, c->nativeNColor);
    s3d_apply_pending_clear(c);
    return 0;
  }
  if (asc_s3d_dump()) {
    int ntex = 0; for (int i = 0; i < S3D_MAX_TEX; i++) if (c->samplerStateSet[S3D_STAGE_FS][i]) ntex++;
    fprintf(stderr, "S3DDRAW tris=%d streams=%d depth=(%s,w=%d) cull=%s blend=(%s,%s) cmask=%d%d%d%d samplers=%d\n",
      numTriangles, c->numStreams,
      c->depthCompare ? c->depthCompare : "null", c->depthWrite,
      c->cullMode ? c->cullMode : "null",
      c->blendSource ? c->blendSource : "null", c->blendDest ? c->blendDest : "null",
      c->colorMaskR, c->colorMaskG, c->colorMaskB, c->colorMaskA, ntex);
    for (int i = 0; i < 8; i++) {
      if (c->streams[i].buffer != nil)
        fprintf(stderr, "   stream[%d] comp=%d nv=%d\n", i, c->streams[i].components, c->streams[i].numVertices);
      if (c->samplerStateSet[S3D_STAGE_FS][i])
        fprintf(stderr, "   sampler[%d] filter=%d wrap=%d mip=%d\n", i,
                c->samplerFilter[S3D_STAGE_FS][i], c->samplerWrap[S3D_STAGE_FS][i], c->samplerMip[S3D_STAGE_FS][i]);
    }
  }
  // The command buffer / render pass descriptor / render encoder returned by
  // these factory methods are autoreleased (not +1). The C++ SDL main loop has
  // no autorelease pool, so without an explicit @autoreleasepool they would
  // accumulate for the whole run (the air-native slow leak). Drain per frame.
  @autoreleasepool {
  // Open the frame's batch on the first draw; every later draw in the same
  // frame appends to it (the +1 we take here is released by s3d_flush).
  if (c->batch == nil) c->batch = [[c->queue commandBuffer] retain];
  if (c->batch == nil) return 0;
  id<MTLCommandBuffer> cb = c->batch;
  MTLRenderPassDescriptor* rp = [MTLRenderPassDescriptor renderPassDescriptor];
  // MSAA (ASC_S3D_MSAA): an ON-SCREEN pass renders into the multisample colour
  // buffer. It is NOT resolved here: one encoder per draw means a per-draw
  // resolve would blit the whole target hundreds of times a frame. The resolve
  // happens once, in a zero-draw pass at s3d_flush, so the multisample texture
  // simply accumulates like the single-sample target does.
  const int msaa = s3d_pass_samples(c);
  // Which mechanism is in play: a per-target companion (native offscreen pass), the
  // context's on-screen pair, or neither. s3d_pass_samples has already validated that
  // every attachment of the pass has a companion with this sample count, so the
  // descriptor below can use them unconditionally.
  const int msaaRtt = (msaa > 1 && c->nativeMode && c->nativeColor[0] != nil && c->nativeMipLevel == 0);
  if (msaa > 1 && !msaaRtt) {
    rp.colorAttachments[0].texture = c->msaaColor;
    rp.colorAttachments[0].storeAction = MTLStoreActionStore;
    c->msaaResolvePending = 1;
  } else if (!msaaRtt) {
    // A native pass's first attachment is whatever setRenderTargets landed in
    // nativeColor[0]; without one the draw goes to the Context3D render target or
    // the drawable, exactly like the AGAL path.
    id<MTLTexture> a0 = (c->nativeMode && c->nativeColor[0] != nil) ? c->nativeColor[0]
                     : (c->renderOverride != nil ? c->renderOverride : c->target);
    rp.colorAttachments[0].texture = a0;
    rp.colorAttachments[0].storeAction = MTLStoreActionStore;
    if (c->nativeMode && c->nativeColor[0] != nil) rp.colorAttachments[0].level = (NSUInteger)c->nativeMipLevel;
  }
  // Only the first draw after a clear() clears; subsequent draws accumulate onto
  // the same render target (Starling's clear-then-many-drawTriangles model).
  rp.colorAttachments[0].loadAction = (c->clearPending && c->clearColor) ? MTLLoadActionClear : MTLLoadActionLoad;
  rp.colorAttachments[0].clearColor = MTLClearColorMake((double)c->clearR, (double)c->clearG, (double)c->clearB, (double)c->clearA);
  // MRT (E6 only): a native program can write several colour attachments, which is
  // exactly what an FFT ocean needs (displacement + derivatives in one pass).
  // Attachment 0 is the pass target set above (setRenderTargets puts its first
  // texture there); 1..n-1 come from nativeColor and are LOADED, never cleared --
  // Stage3D has one clear colour and it belongs to attachment 0.
  if (msaaRtt) {
    // Every attachment renders into its own companion and accumulates there; the
    // resolve into the app's texture happens on first read (s3d_msaa_resolve_texture)
    // or at the frame boundary, never per draw.
    for (int ai = 0; ai < c->nativeNColor && ai < 8; ai++) {
      S3DRttMsaa* s = s3d_msaa_find(c, c->nativeColor[ai]);
      rp.colorAttachments[ai].texture = s->msaa;
      rp.colorAttachments[ai].storeAction = MTLStoreActionStore;
      if (ai > 0) rp.colorAttachments[ai].loadAction = MTLLoadActionLoad;
      s->dirty = 1;
    }
  } else if (c->nativeMode && c->nativeNColor > 1) {
    int nn = c->nativeNColor > 8 ? 8 : c->nativeNColor;
    for (int ai = 1; ai < nn; ai++) {
      rp.colorAttachments[ai].texture = c->nativeColor[ai];
      rp.colorAttachments[ai].level = (NSUInteger)c->nativeMipLevel;
      rp.colorAttachments[ai].loadAction = MTLLoadActionLoad;
      rp.colorAttachments[ai].storeAction = MTLStoreActionStore;
    }
  } else if (!c->nativeMode && c->rtCount > 1) {
    // MRT（AGAL 路）：高 slot 与 slot0 同清同累（AIR 一个 clear 色作用于全部附件）。
    for (int ai = 1; ai < c->rtCount && ai < 4; ai++) {
      rp.colorAttachments[ai].texture = c->rtSlots[ai];
      rp.colorAttachments[ai].loadAction = (c->clearPending && c->clearColor) ? MTLLoadActionClear : MTLLoadActionLoad;
      rp.colorAttachments[ai].clearColor = MTLClearColorMake((double)c->clearR, (double)c->clearG, (double)c->clearB, (double)c->clearA);
      rp.colorAttachments[ai].storeAction = MTLStoreActionStore;
    }
  }

  // Depth/stencil are only attached when the draw actually needs them. The
  // attachment is a 1280x2160 D32S8 texture (~22 MB): a per-draw Load+Store of it
  // costs ~44 MB, and Starling issues tens of thousands of draws per second —
  // attaching it unconditionally made a masked scene so slow that CAMetalLayer's
  // three drawables starved and the window froze on the previous frame.
  // Not attaching a pass neither reads nor writes the texture, so a mask written
  // by an earlier attached pass survives untouched and the mask state is correct.
  int dsNeeded = (c->depthCompare != NULL && strcmp(c->depthCompare, "always") != 0)
              || (c->stencilCompare != NULL && strcmp(c->stencilCompare, "always") != 0)
              || (c->stencilBothPass != NULL && strcmp(c->stencilBothPass, "keep") != 0);
  // ...but a pending DEPTH/STENCIL clear is itself a reason to attach: the load
  // action below is what performs that clear, and clearPending is consumed by
  // this pass whether or not the attachment exists. Without this, a first draw
  // that does not test depth (depthCompare == "always": a full-screen background
  // quad, a blit) silently dropped the frame's depth clear -- the buffer then
  // kept the previous frame's depth, so a farther opaque surface drawn later in
  // the frame was rejected by depth from a frame it was not part of (asaot3d M20:
  // a translucent panel's depth hid the backdrop it was supposed to blend with,
  // and only appeared to work once the panel stopped writing depth).
  if (c->clearPending && (c->clearDepth || c->clearStencil)) dsNeeded = 1;
  // A native pass that brought its own depth texture always attaches it: the whole
  // reason to create one is to sample it afterwards, so a LOAD/STORE of it is the
  // point, not an optimization target.
  if (c->nativeMode && c->nativeDepth != nil) dsNeeded = 1;
  // Depth/stencil comes from the back-buffer surface for on-screen passes and
  // from the render target's own same-size surface for offscreen passes (Metal
  // requires matching attachment sizes). With MSAA the depth buffer must be
  // multisampled as well, so it swaps to the companion texture.
  id<MTLTexture> ds = (c->renderOverride != nil) ? c->rtDepthStencil
                    : (msaa > 1 ? c->msaaDepthStencil : c->depthStencil);
  if (c->nativeMode && c->nativeDepth != nil) {
    ds = c->nativeDepth;
    // A multisampled pass needs a multisampled depth attachment (one sample count per
    // pass), and the resolve is only owed to an app that samples the depth texture --
    // which is a different question from writing it, so it is tracked per slot.
    if (msaaRtt) {
      S3DRttMsaa* dslot = s3d_msaa_find(c, c->nativeDepth);
      if (dslot != nil) { ds = dslot->msaa; dslot->dirty = 1; }
    }
  }
  // A native pass that brought its OWN colour attachment but no depth texture must
  // not inherit the window's depth buffer. Metal requires every attachment in a
  // pass to be the same size, so pairing a 64x64 (or 256x1024) render target with
  // the 640x480 back-buffer depth makes the pass invalid: measured here, the draw
  // then only lands inside the intersection of the two -- the top rows of a tall
  // atlas came back as zeros and an offscreen scene walk produced nothing at all,
  // with no Metal error because validation was off. A pass that needs depth
  // passes its own createDepthTexture(...) through setRenderTargets.
  if (c->nativeMode && c->nativeColor[0] != nil && c->nativeDepth == nil) {
    ds = nil;
    dsNeeded = 0;
  }
  if (ds != nil && dsNeeded) {
    rp.depthAttachment.texture = ds;
    rp.depthAttachment.loadAction = (c->clearPending && c->clearDepth) ? MTLLoadActionClear : MTLLoadActionLoad;
    rp.depthAttachment.clearDepth = (double)c->clearDepthValue;
    rp.depthAttachment.storeAction = MTLStoreActionStore;
    // The stencil slot mirrors the pipeline: it is only filled when the texture
    // actually has a stencil channel. A depth-only texture (DEPTH_32F/DEPTH_16)
    // declared on both slots makes Metal drop the depth attachment -- the render
    // came out with no depth testing at all, which cost a debugging round here.
    if (ds.pixelFormat == MTLPixelFormatDepth32Float_Stencil8) {
      rp.stencilAttachment.texture = ds;
      rp.stencilAttachment.loadAction = (c->clearPending && c->clearStencil) ? MTLLoadActionClear : MTLLoadActionLoad;
      rp.stencilAttachment.clearStencil = (uint32_t)c->clearStencilValue;
      rp.stencilAttachment.storeAction = MTLStoreActionStore;
    }
  }
  c->clearPending = 0;
  c->clearColor = 0; c->clearDepth = 0; c->clearStencil = 0;

  id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
  [enc setRenderPipelineState:c->pso];
  // Stage3D's clip space is Y-down while Metal's is Y-up; the geometry therefore
  // arrives with the opposite winding, so a triangle that Stage3D considers
  // front-facing is clockwise here. Declare that once for every draw, otherwise
  // cullMode=Back would cull exactly the faces Starling wants to keep (the
  // Sprite 3D cube vanished entirely because of it).
  [enc setFrontFacingWinding:MTLWindingClockwise];
  // NOTE: the color write mask is NOT set here -- Metal has no encoder-level
  // colorWriteMask, it lives in MTLRenderPipelineDescriptor.writeMask, so it is
  // baked into the pipeline variant selected by s3d_select_pso above.

  // Culling: Context3DTriangleFace -> MTLCullMode. "frontAndBack" is Stage3D's
  // "do not cull" default (Starling renders with it), not GL's cull-everything.
  if (c->cullMode != NULL && !strcmp(c->cullMode, "back")) [enc setCullMode:MTLCullModeBack];
  else if (c->cullMode != NULL && !strcmp(c->cullMode, "front")) [enc setCullMode:MTLCullModeFront];
  else [enc setCullMode:MTLCullModeNone];
  // Depth test / stencil test state (rebuilt only when the recorded state
  // changed) plus the stencil reference value Starling walks while masking.
  if (c->dssDirty || c->dss == nil) s3d_select_dss(c);
  if (c->dss != nil) [enc setDepthStencilState:c->dss];
  if (c->stencilCompare != NULL) [enc setStencilReferenceValue:c->stencilRef];
  // Scissor rectangle (Stage3D clips with setScissorRectangle; Starling uses it
  // for rectangular masks and TextField viewports). Clamp into the target —
  // Metal rejects a rect outside the attachment.
  if (c->scissorOn) {
    int rw = c->renderOverride != nil ? (int)c->renderOverride.width : c->width;
    int rh = c->renderOverride != nil ? (int)c->renderOverride.height : c->height;
    if (c->nativeMode && c->nativeColor[0] != nil && c->nativeMipLevel > 0) {
      rw = (int)(c->nativeColor[0].width >> c->nativeMipLevel); if (rw < 1) rw = 1;
      rh = (int)(c->nativeColor[0].height >> c->nativeMipLevel); if (rh < 1) rh = 1;
    }
    int x = c->scissorX, y = c->scissorY, w = c->scissorW, h = c->scissorH;
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x > rw) x = rw;
    if (y > rh) y = rh;
    if (w < 0) w = 0;
    if (h < 0) h = 0;
    if (x + w > rw) w = rw - x;
    if (y + h > rh) h = rh - y;
    MTLScissorRect sr; sr.x = x; sr.y = y; sr.width = (NSUInteger)w; sr.height = (NSUInteger)h;
    [enc setScissorRect:sr];
  }
  // Metal default viewport uses texture level-0 dimensions even when attachment .level > 0;
  // set it explicitly for native attachments (mip 0: identical to default).
  if (c->nativeMode && c->nativeColor[0] != nil && rp.colorAttachments[0].texture != nil) {
    NSUInteger ml = (NSUInteger)c->nativeMipLevel;
    NSUInteger lw = rp.colorAttachments[0].texture.width >> ml; if (lw < 1) lw = 1;
    NSUInteger lh = rp.colorAttachments[0].texture.height >> ml; if (lh < 1) lh = 1;
    MTLViewport vpv = { 0.0, 0.0, (double)lw, (double)lh, 0.0, 1.0 };
    [enc setViewport:vpv];
  }
  // Constant arrays vs native uniform buffers. They occupy the SAME index space in
  // Metal ([[buffer(0)]]) but are two different models: AGAL packs every vertex
  // constant into one array at buffer(0), while a native program gets one buffer per
  // uniform at its own reflected index. Binding both would silently overwrite the
  // native program's first uniform, so exactly one of the two runs.
  if (c->nativeMode) {
    // Loose uniforms: one packed buffer per stage at buffer(0). The compiler's
    // pack_msl_loose_uniforms puts slot s at byte s*256 of the struct, so the
    // whole staged region is uploaded in one bind.
    for (int s = 0; s < 2; s++) {
      int slots = c->nativeLooseSlots[s];
      if (slots <= 0) continue;
      if (slots > S3D_MAX_NATIVE_UNIFORM) slots = S3D_MAX_NATIVE_UNIFORM;
      NSUInteger len = (NSUInteger)slots * S3D_MAX_NATIVE_PAYLOAD;
      if (len <= 4096) {
        // setBytes copies the bytes into the command buffer (Metal's limit is
        // 4 KB), so nothing outlives this encode and no MTLBuffer is needed.
        if (s == S3D_STAGE_VS) [enc setVertexBytes:&c->nativeUniform[s][0][0] length:len atIndex:0];
        else [enc setFragmentBytes:&c->nativeUniform[s][0][0] length:len atIndex:0];
      } else {
        if (c->nativeLooseDirty[s] || c->nativeLoose[s] == nil) {
          id<MTLBuffer> b = [c->device newBufferWithBytes:&c->nativeUniform[s][0][0]
                                                   length:len
                                                  options:MTLResourceStorageModeShared];
          if (b != nil) {
            if (c->nativeLoose[s] != nil) [c->nativeLoose[s] release];
            c->nativeLoose[s] = b;
            c->nativeLooseDirty[s] = 0;
          }
        }
        if (c->nativeLoose[s] != nil) {
          if (s == S3D_STAGE_VS) [enc setVertexBuffer:c->nativeLoose[s] offset:0 atIndex:0];
          else [enc setFragmentBuffer:c->nativeLoose[s] offset:0 atIndex:0];
        }
      }
    }
    // Uniform blocks are real buffers, bound at the index the cross-compiler gave
    // them. A block that was never uploaded stays unbound and Metal then fails the
    // draw loudly rather than reading a stale one -- which is the right trade for a
    // shader whose camera would otherwise come from the previous pass.
    for (int i = 0; i < S3D_MAX_NATIVE_BLOCK; i++) {
      if (c->nativeBlock[0][i] != nil && i < S3D_STREAM_BASE)
        [enc setVertexBuffer:c->nativeBlock[0][i] offset:0 atIndex:i];
      if (c->nativeBlock[1][i] != nil)
        [enc setFragmentBuffer:c->nativeBlock[1][i] offset:0 atIndex:i];
    }
  } else {
    if (c->vc != nil) [enc setVertexBuffer:c->vc offset:0 atIndex:0];
    if (c->fc != nil) [enc setFragmentBuffer:c->fc offset:0 atIndex:0];
  }
  // Vertex streams: attribute i reads MTLBuffer S3D_STREAM_BASE+i (buffer 0 is
  // the vertex-constant array vc).
  for (int i = 0; i < c->numStreams && i < 8; i++) {
    if (c->streams[i].buffer != nil) [enc setVertexBuffer:c->streams[i].buffer offset:0 atIndex:(S3D_STREAM_BASE + i)];
  }
  // Fragment textures fs0..fs7 -> texture(0..7). Without this binding Metal fails
  // the draw ("missing Texture binding at index 0 for fs0[0]") and nothing is
  // rasterized — the Sprite 3D cube rendered as an empty scene because of it.
  int nfrag = c->texUnitsUsed[S3D_STAGE_FS] > 8 ? c->texUnitsUsed[S3D_STAGE_FS] : 8;
  int nvert = c->texUnitsUsed[S3D_STAGE_VS] > 8 ? c->texUnitsUsed[S3D_STAGE_VS] : 8;
  for (int i = 0; i < nfrag; i++) {
    if (c->textures[S3D_STAGE_FS][i] != nil) [enc setFragmentTexture:c->textures[S3D_STAGE_FS][i] atIndex:i];
  }
  // One sampler state per unit: the fragment program declares smpN [[sampler(N)]]
  // for each fsN it samples (the AGAL translator emits one per register), and
  // Metal rejects the draw when a declared sampler index has no state bound
  // ("missing Sampler binding at index N"). Each unit's state comes from the
  // AGAL `tex` flags of the bound program (s3d_set_sampler_state_i, applied by
  // Context3D_setProgram) or from an explicit setSamplerStateAt, whichever ran
  // last -- that is the only sampler state away3d and Starling ever provide.
  // All 8 indices must be bound because a program may sample fs3 without ever
  // touching fs0 -- before this, only the lowest bound unit's state could be
  // observed, so per-unit REPEAT/NEAREST was silently ignored in multi-texture
  // programs. The linear default below is unreachable for any program that
  // samples at all.
  for (int i = 0; i < (nfrag > nvert ? nfrag : nvert); i++) {
    id<MTLSamplerState> smpF = nil;
    if (c->samplerStateSet[S3D_STAGE_FS][i])
      smpF = s3d_sampler_for(c, c->samplerFilter[S3D_STAGE_FS][i], c->samplerWrap[S3D_STAGE_FS][i], c->samplerMip[S3D_STAGE_FS][i]);
    if (smpF == nil) smpF = (c->samplerLinear != nil ? c->samplerLinear : c->samplerNearest);
    [enc setFragmentSamplerState:smpF atIndex:i];
    // AGAL4 vertex texture fetch: 'tld' in a VERTEX program reads the same unit
    // index, but Metal keeps texture/sampler tables PER STAGE, so the vertex
    // encoder needs its own binding or the draw dies with "missing Texture
    // binding at index N for fsN". The same values are used verbatim: Stage3D
    // has one sampler state per unit, shared by both stages (measured on
    // adl 51.4.1 -- setTextureAt(1, t) feeds 'tld ..., vs1' and the unused-sampler
    // check counts that unit as used). Binding an index the vertex entry point
    // does not declare is legal in Metal, so this is unconditional; the cost is
    // 8+8 ObjC calls per draw against a per-frame command buffer.
    if (i < nvert && c->textures[S3D_STAGE_VS][i] != nil) [enc setVertexTexture:c->textures[S3D_STAGE_VS][i] atIndex:i];
    id<MTLSamplerState> smpV = nil;
    if (c->samplerStateSet[S3D_STAGE_VS][i])
      smpV = s3d_sampler_for(c, c->samplerFilter[S3D_STAGE_VS][i], c->samplerWrap[S3D_STAGE_VS][i], c->samplerMip[S3D_STAGE_VS][i]);
    if (smpV == nil) smpV = (c->samplerNearest != nil ? c->samplerNearest : c->samplerLinear);
    [enc setVertexSamplerState:smpV atIndex:i];
  }

  if (c->indexBuffer != nil) {
    [enc drawIndexedPrimitives:MTLPrimitiveTypeTriangle indexCount:numTriangles * 3
        indexType:MTLIndexTypeUInt32 indexBuffer:c->indexBuffer indexBufferOffset:0
        instanceCount:c->instanceCount];
  } else {
    int vcount = 0;
    for (int i = 0; i < c->numStreams && i < 8; i++) if (c->streams[i].numVertices > vcount) vcount = c->streams[i].numVertices;
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:numTriangles * 3
        instanceCount:c->instanceCount];
  }
  [enc endEncoding];
  const double t_dbg_enc = dbg ? asc_dbg_now_ms() : 0.0;
  // NO commit/wait here: the batch is submitted once per frame by s3d_flush.
  if (dbg) {
    if (asc_dbg_t_first == 0.0) asc_dbg_t_first = t_dbg0;
    asc_dbg_acc_cpu += t_dbg_enc - t_dbg0;
    asc_dbg_acc_tri += numTriangles;
    asc_dbg_acc_n++;
    asc_dbg_tot_n++;
  }
  }  // @autoreleasepool
  return 1;
}

// Read back the render target into a tightly packed BGRA8 buffer (width*height*4).
// Returns 1 on success.
int s3d_readback(void* ctx, uint8_t* out) {
  if (ctx == NULL || out == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  // The CPU is about to read the target, so the frame's GPU writes must be
  // complete first (the old per-draw wait gave this for free).
  s3d_flush(ctx);
  // getBytes on a render target synchronizes with the GPU and may internally
  // create an autoreleased blit command buffer/encoder. With no pool in the C++
  // SDL loop that would leak one command buffer per frame (the shmup residual
  // leak), so drain it here like s3d_draw does.
  @autoreleasepool {
  [c->target getBytes:out bytesPerRow:c->width * 4
      fromRegion:MTLRegionMake2D(0, 0, c->width, c->height) mipmapLevel:0];
  }
  return 1;
}

int s3d_width(void* ctx) { return ctx ? ((S3DContext*)ctx)->width : 0; }
int s3d_height(void* ctx) { return ctx ? ((S3DContext*)ctx)->height : 0; }

// Largest 2D texture edge this backend can allocate. Every Metal GPU family macOS
// supports reports 16384 (MTLDevice.maxTextureWidth), so the value is a property of
// the platform, not of the individual device. The generated C reads it to decide both
// the Context3D profile it reports and the #3683 "Texture too big" ceiling -- the
// profile claim and the enforced limit must never disagree.
int s3d_max_texture_size(void) { return 16384; }

// Bytes of texture this backend will attempt in ONE allocation: the device's
// recommended working set (how much the OS lets this process keep resident), read
// from the live device so a small integrated GPU answers less than a discrete one.
// The generated C uses it only as a pre-check for a single texture; a device with
// an unknown budget falls back to 2 GiB, which is above every realistic texture and
// still stops a 16384x16384x8 B = 2 GiB half-float request from being attempted.
double s3d_max_texture_memory(void) {
  // Any live context will do: every context of one process shares the device.
  if (s3d_live_n > 0 && s3d_live[0]->device != nil) {
    NSUInteger ws = s3d_live[0]->device.recommendedMaxWorkingSetSize;
    if (ws > 0) return (double)ws;
  }
  return 2147483648.0;
}

// ---- render-to-texture (stage 83) ----
// A render-target texture (optimizeForRenderToTexture=true) is an MTLTexture with
// both RenderTarget and ShaderRead usage: drawTriangles renders into it when it is
// the current render override, and setTextureAt can later sample it as fsN.
void* s3d_create_render_texture_fmt(void* ctx, int width, int height, int isHalf);

void* s3d_create_render_texture(void* ctx, int width, int height) {
  return s3d_create_render_texture_fmt(ctx, width, height, 0);
}

// isHalf != 0 allocates RGBA16F for Context3DTextureFormat.RGBA_HALF_FLOAT. The
// sampling side needs no change (AGAL's texture2d<float> reads any float format);
// the DRAWING side does, and it is handled by the pipeline cache: a Metal pipeline
// object carries the color-attachment pixel format, so s3d_select_pso keys on it
// (see s3d_target_is_half).
void* s3d_create_render_texture_fmt(void* ctx, int width, int height, int isHalf) {
  if (ctx == NULL || width <= 0 || height <= 0) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  MTLTextureDescriptor* td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:(isHalf ? MTLPixelFormatRGBA16Float : MTLPixelFormatBGRA8Unorm)
      width:width height:height mipmapped:NO];
  td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
  id<MTLTexture> tex = [c->device newTextureWithDescriptor:td];
  // `newTextureWithDescriptor:` is a "new" method, so it already returns +1.
  // No extra retain here (that would leak) — the caller owns this +1 and must
  // balance it with s3d_destroy_texture (MRR, not ARC).
  return (void*)tex;
}

// Bind the render override. tex == NULL restores the back-buffer target.
void s3d_set_render_target(void* ctx, void* tex, int enableDepthAndStencil) {
  asc_tr_rt++;
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  // A clear() that no draw consumed belongs to the target that was bound when it
  // was issued, not to the one being bound now, so settle it before switching
  // away (no-op when the target is unchanged: same-texture re-binds must not
  // punch a clear pass into the middle of a draw sequence).
  if ((id<MTLTexture>)tex != c->renderOverride) s3d_apply_pending_clear(c);
  if (tex != NULL) {
    id<MTLTexture> t = (id<MTLTexture>)tex;
    if ((t.usage & MTLTextureUsageRenderTarget) == 0) {
      fprintf(stderr, "stage3d_glue: setRenderToTexture: texture %lux%lu has no render-target usage (0x%lx) -- pass ignored (usage must include MTLTextureUsageRenderTarget)\n",
              (unsigned long)t.width, (unsigned long)t.height, (unsigned long)t.usage);
      return;
    }
    // An offscreen pass needs a depth/stencil surface of the render target's own
    // size: Metal rejects a render pass whose depth attachment differs in size
    // from the color attachment (which would silently drop the whole pass and
    // leave the texture holding stale memory). Size-cached so a per-frame filter
    // does not reallocate it.
    if (enableDepthAndStencil) {
      int w = (int)t.width, h = (int)t.height;
      if (c->rtDepthStencil == nil || c->rtDepthStencilW != w || c->rtDepthStencilH != h) {
        if (c->rtDepthStencil != nil) [c->rtDepthStencil release];
        c->rtDepthStencil = s3d_make_depth_stencil(c->device, w, h);
        c->rtDepthStencilW = w; c->rtDepthStencilH = h;
      }
    }
  }
  c->renderOverride = (id<MTLTexture>)tex;
  c->rtSlots[0] = (id<MTLTexture>)tex;
  int hi = 0;
  for (int i = 0; i < 4; i++) if (c->rtSlots[i] != nil) hi = i + 1;
  c->rtCount = hi;
  // Detach any Context3DNative set: native draws and clears check nativeColor[0].
  for (int i = 0; i < 8; i++) { c->nativeColor[i] = nil; c->nativeColorFmt[i] = 0; }
  c->nativeDepth = nil;
  c->nativeMipLevel = 0;
  c->nativeNColor = hi > 0 ? hi : 1;
}

// MRT（阶段四百五十四）：第 5 参 colorOutputIndex 的 slot 表入口（同 D3D 口径）。
void s3d_set_render_target_at(void* ctx, void* tex, int enableDepthAndStencil, int colorIndex) {
  if (ctx == NULL) return;
  if (colorIndex < 0 || colorIndex > 3) return;
  S3DContext* c = (S3DContext*)ctx;
  if (colorIndex == 0) { s3d_set_render_target(ctx, tex, enableDepthAndStencil); return; }
  if (tex != NULL) {
    id<MTLTexture> t = (id<MTLTexture>)tex;
    if ((t.usage & MTLTextureUsageRenderTarget) == 0) {
      fprintf(stderr, "stage3d_glue: setRenderToTexture(slot %d): texture has no render-target usage -- pass ignored\n", colorIndex);
      return;
    }
  }
  if (c->rtSlots[colorIndex] != (id<MTLTexture>)tex) s3d_apply_pending_clear(c);
  for (int i = 0; i < 8; i++) { c->nativeColor[i] = nil; c->nativeColorFmt[i] = 0; }
  c->nativeDepth = nil;
  c->nativeMipLevel = 0;
  c->rtSlots[colorIndex] = (id<MTLTexture>)tex;
  int hi = 0;
  for (int i = 0; i < 4; i++) if (c->rtSlots[i] != nil) hi = i + 1;
  c->rtCount = hi;
  c->nativeNColor = hi > 0 ? hi : 1;
}

int s3d_rt_active_count(void* ctx) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  int n = 0;
  for (int i = 0; i < 4; i++) if (c->rtSlots[i] != nil) n++;
  return n;
}

int s3d_supports_mrt(void) { return 1; }
int s3d_supports_half_rt(void) { return 1; }

// Bind an existing render-target texture as a fragment sampler fs{unit} (no
// ARGB pixel upload — the texture already holds rendered content).
int s3d_bind_texture(void* ctx, int unit, void* tex, int hasChain) {
  asc_tr_bindtex++;
  if (ctx == NULL || unit < 0 || unit >= S3D_MAX_TEX || tex == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  // The texture may be a target a previous pass rendered into with multisampling.
  // Settle it HERE, before the draw that samples it is encoded: same command buffer,
  // so the resolve is guaranteed to run first.
  s3d_msaa_resolve_texture(c, (id<MTLTexture>)tex);
  for (int st = 0; st < 2; st++) {
    c->textures[st][unit] = (id<MTLTexture>)tex;
    c->texHasMips[st][unit] = hasChain ? 1 : 0;
    if (unit + 1 > c->texUnitsUsed[st]) c->texUnitsUsed[st] = unit + 1;
  }
  return 1;
}

// as_video_zc_latest 住在 video_glue.c（仅视频构建链接）。用 dlsym 而非 weak_import：
// 现代 macOS ld 对 weak_import 未定义符号仍报 Undefined symbols（同 sk_mtl_shared_queue
// 的记载，2026-10-09）——无视频的 Stage3D 示例（examples/s3d-mrt）只链 stage3d_glue.mm
// 会直接链接失败。dlsym 在没定义时回 NULL ⇒ s3d_bind_video 回 0（上传回退）。
// 视频构建里该符号由 build.ts exportDynamicFlags 以 -exported_symbol 导出供 RTLD_DEFAULT 命中。
typedef int (*AsVideoZcLatestFn)(int, void**, void**, int*, int*, int*, int*, unsigned long long*);
static AsVideoZcLatestFn as_video_zc_latest_lookup(void) {
  static AsVideoZcLatestFn cached = NULL;
  static bool probed = false;
  if (!probed) { probed = true; cached = (AsVideoZcLatestFn)dlsym(RTLD_DEFAULT, "as_video_zc_latest"); }
  return cached;
}

int s3d_bind_video(void* ctx, int unit, int ns, void** gpuY, void** gpuUV,
                   int* wOut, int* hOut, int* csOut, int* epochOut) {
  AsVideoZcLatestFn zc = as_video_zc_latest_lookup();
  if (!ctx || !gpuY || !gpuUV || unit < 0 || unit >= S3D_MAX_TEX - 1 || !zc) return 0;
  S3DContext* c = (S3DContext*)ctx;
  void* planes[2] = {};
  unsigned long long epoch = 0;
  if (!zc(ns, &planes[0], &planes[1], wOut, hOut, NULL, csOut, &epoch)) return 0;
  if ([(id<MTLTexture>)planes[0] device] != c->device) return 0;
  for (int i = 0; i < 2; i++) {
    id<MTLTexture> plane = [(id<MTLTexture>)planes[i] retain];
    [c->videoPlanes[unit + i] release];
    c->videoPlanes[unit + i] = plane;
    s3d_bind_texture(c, unit + i, planes[i], 0);
  }
  *gpuY = planes[0];
  *gpuUV = planes[1];
  if (epochOut) *epochOut = (int)epoch;
  return 1;
}

// Expose the current render target (render override if set, else back buffer) as
// an opaque MTLTexture handle for direct GPU→GPU compositing by the Skia Metal
// backend. The caller BORROWS it — ownership stays with the context — so the
// composite path samples the live texture each frame without a CPU readback.
void* s3d_get_render_target(void* ctx) {
  if (ctx == NULL) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  // The compositor reads the texture directly, so any pending multisample samples
  // must be resolved first. (The frame boundary usually did it; this covers a caller
  // that composites without flushing.)
  id<MTLTexture> src = c->renderOverride != nil ? c->renderOverride : c->target;
  s3d_msaa_resolve_texture(c, src);
  // Debug probe (ASC_S3D_TRACE=1): which texture the compositor is handed, and
  // whether the back buffer actually holds drawn pixels (the render-to-texture
  // override, if set, is a DIFFERENT texture and may be untouched).
  if (getenv("ASC_S3D_TRACE") != NULL) {
    static int n = 0;
    if (n++ < 6) {
      uint32_t tb[2] = { 0, 0 }, to[2] = { 0, 0 };
      if (c->target != nil) [c->target getBytes:tb bytesPerRow:8 fromRegion:MTLRegionMake2D(100, 100, 2, 1) mipmapLevel:0];
      if (c->renderOverride != nil) [c->renderOverride getBytes:to bytesPerRow:8 fromRegion:MTLRegionMake2D(100, 100, 2, 1) mipmapLevel:0];
      fprintf(stderr, "get_render_target: src=%p target=%p backbuf=%08x,%08x override=%p overridepx=%08x,%08x\n",
              (void*)src, (void*)c->target, tb[0], tb[1], (void*)c->renderOverride, to[0], to[1]);
      fflush(stderr);
    }
  }
  return (void*)src;
}

// Read back the current render target (render override if set, else back buffer).
// IEEE 754 binary16 -> double. Written out instead of using a library call so the
// conversion is identical on every SDK, including denormals and Inf/NaN.
static double s3d_half_to_float(uint16_t h) {
  const int sign = (h >> 15) & 1;
  const int exp = (h >> 10) & 0x1F;
  const int man = h & 0x3FF;
  double v;
  if (exp == 0) v = (double)man / 1024.0 * ldexp(1.0, -14);
  else if (exp == 31) v = (man == 0) ? INFINITY : NAN;
  else v = (1.0 + (double)man / 1024.0) * ldexp(1.0, exp - 15);
  return sign ? -v : v;
}

int s3d_readback_render(void* ctx, uint8_t* out) {
  if (ctx == NULL || out == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  s3d_flush(ctx);  // see s3d_readback: the readback needs the GPU writes complete
  id<MTLTexture> src = c->renderOverride != nil ? c->renderOverride : c->target;
  // Same autorelease-pool wrap as s3d_readback: getBytes may allocate an
  // autoreleased blit command buffer each frame (see the shmup residual leak).
  @autoreleasepool {
  if (src.pixelFormat == MTLPixelFormatRGBA16Float) {
    // A half-float render target is 8 bytes per texel; the caller's buffer is
    // BGRA8 (Context3D.drawToBitmapData's contract), so the samples are narrowed
    // here -- clamping to [0,1] like AIR does, since an 8-bit surface cannot hold
    // an HDR value.
    const NSUInteger n = src.width * src.height;
    uint16_t* tmp = (uint16_t*)malloc(n * 4 * sizeof(uint16_t));
    if (tmp == NULL) return 0;
    [src getBytes:tmp bytesPerRow:(NSUInteger)src.width * 8
        fromRegion:MTLRegionMake2D(0, 0, src.width, src.height) mipmapLevel:0];
    for (NSUInteger i = 0; i < n; i++) {
      double r = s3d_half_to_float(tmp[i * 4 + 0]);
      double g = s3d_half_to_float(tmp[i * 4 + 1]);
      double b = s3d_half_to_float(tmp[i * 4 + 2]);
      double a = s3d_half_to_float(tmp[i * 4 + 3]);
      if (r < 0.0) r = 0.0; if (r > 1.0) r = 1.0;
      if (g < 0.0) g = 0.0; if (g > 1.0) g = 1.0;
      if (b < 0.0) b = 0.0; if (b > 1.0) b = 1.0;
      if (a < 0.0) a = 0.0; if (a > 1.0) a = 1.0;
      out[i * 4 + 0] = (uint8_t)(b * 255.0 + 0.5);  // BGRA8 byte order
      out[i * 4 + 1] = (uint8_t)(g * 255.0 + 0.5);
      out[i * 4 + 2] = (uint8_t)(r * 255.0 + 0.5);
      out[i * 4 + 3] = (uint8_t)(a * 255.0 + 0.5);
    }
    free(tmp);
    return 1;
  }
  [src getBytes:out bytesPerRow:(NSUInteger)src.width * 4
      fromRegion:MTLRegionMake2D(0, 0, src.width, src.height) mipmapLevel:0];
  }
  return 1;
}

// ============================ E6 native shader ============================
// A Context3DNative program is compiled from text the caller already cross-compiled
// (vendor/shader_compiler.cc turned GLSL ES 3.00 into this backend's language), so
// this file only has to make the resulting functions drawable. It reuses s3d_compile
// for the MTLLibrary creation and the program cache: the only new state is the
// attachment formats/pointers and the per-uniform byte buffers.

// Format id -> MTLPixelFormat. The ids are the C face of the AS3 constants on
// Context3DNative (see as_shader_format_id in emit.ts); 0 is the AIR default.
static MTLPixelFormat s3d_fmt_from_id(int id) {
  switch (id) {
    case 0:  return MTLPixelFormatBGRA8Unorm;
    case 1:  return MTLPixelFormatRGBA32Float;
    case 2:  return MTLPixelFormatR32Float;
    case 3:  return MTLPixelFormatRG32Float;
    case 4:  return MTLPixelFormatRGBA16Float;
    case 5:  return MTLPixelFormatR16Float;
    case 6:  return MTLPixelFormatRG16Float;
    case 7:  return MTLPixelFormatRG11B10Float;
    case 8:  return MTLPixelFormatR8Unorm;
    case 9:  return MTLPixelFormatDepth32Float;
    case 10: return MTLPixelFormatDepth16Unorm;
    default: return MTLPixelFormatInvalid;
  }
}

void* s3d_create_texture_fmt(void* ctx, int width, int height, int fmtId, int renderable, int mipmapped) {
  if (ctx == NULL || width <= 0 || height <= 0) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  MTLPixelFormat fmt = s3d_fmt_from_id(fmtId);
  if (fmt == MTLPixelFormatInvalid) return NULL;
  MTLTextureDescriptor* d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:fmt
      width:(NSUInteger)width height:(NSUInteger)height mipmapped:(mipmapped ? YES : NO)];
  if (d == nil) return NULL;
  const int isDepth = (fmtId == 9 || fmtId == 10);
  if (renderable) {
    d.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead | (isDepth ? 0 : MTLTextureUsageShaderWrite);
    d.storageMode = MTLStorageModePrivate;
  } else {
    d.usage = MTLTextureUsageShaderRead | (isDepth ? 0 : MTLTextureUsageShaderWrite);
  }
  id<MTLTexture> t = [c->device newTextureWithDescriptor:d];
  if (t == nil) return NULL;
  // Metal leaves a new texture's contents UNDEFINED; D3D12 zero-initialises a committed
  // resource. The difference is invisible until a pass binds MORE targets than its
  // program writes (native MRT, stage 477): the unwritten attachment "keeps its
  // contents", which on Metal meant whatever the driver happened to leave there --
  // measured 0xff00ff against D3D12's 0x000000, which is what examples/s3d-native-mrt.as
  // #4 pins. Clear level 0 through a real render pass, then propagate it down a mip
  // chain so a mip-filtered sampler cannot read an unwritten level either.
  // Only renderable colour textures are settled: a depth texture's contents come from
  // the depth clear, and a texture that is only ever sampled is the app's to upload
  // (Metal cannot blit-fill one -- `-fillTexture:range:value:` is not implemented by
  // the AGX driver and throws NSInvalidArgumentException).
  if (renderable && !isDepth) {
    id<MTLCommandBuffer> cb = [c->queue commandBuffer];
    if (cb != nil) {
      MTLRenderPassDescriptor* rp = [MTLRenderPassDescriptor renderPassDescriptor];
      rp.colorAttachments[0].texture = t;
      rp.colorAttachments[0].loadAction = MTLLoadActionClear;
      rp.colorAttachments[0].storeAction = MTLStoreActionStore;
      rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 0.0);
      id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
      [enc endEncoding];
      if (t.mipmapLevelCount > 1) {
        id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
        [blit generateMipmapsForTexture:t];
        [blit endEncoding];
      }
      [cb commit];   // same queue as every later pass, so ordering alone is enough
    }
  }
  return (void*)t;
}

// Context3DNative.setRenderTargetSamples: choose the multisample level of ONE
// offscreen target, in place.
//
// WHY PER TARGET AND NOT A CONTEXT KNOB. The ocean needs anti-aliased scene colour
// and exactly one sample on its FFT atlases, its 32x32 metering grid and its 1x1
// exposure state: multisampling averages SUBPIXEL COVERAGE, so a full-screen quad
// (every GPU-data pass) has no edges to average and would pay 4x the memory and a
// resolve per pass for a bit-identical result. The caller knows which target is
// which; a global level would have to be re-litigated by hand in every pass list.
//
// The app's texture keeps sampleCount 1 and stays the thing it samples; the level
// only decides whether passes render into a companion and resolve into it. Level 1
// releases the companion. Returns 1 when the level is in force, 0 when the device
// refused it (reported: a level that silently did nothing would be a fake control).
int s3d_set_target_samples(void* ctx, void* tex, int samples) {
  if (ctx == NULL || tex == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  id<MTLTexture> t = (id<MTLTexture>)tex;
  if ((t.usage & MTLTextureUsageRenderTarget) == 0) {
    fprintf(stderr, "stage3d_glue: setRenderTargetSamples: texture %lux%lu has no "
            "render-target usage, so it can never be drawn into (level ignored)\n",
            (unsigned long)t.width, (unsigned long)t.height);
    return 0;
  }
  S3DRttMsaa* cur = s3d_msaa_find(c, t);
  if (samples <= 1) {
    if (cur != NULL) {
      // Settle what the companion still holds before it is thrown away, so the last
      // frame drawn at the old level survives the change.
      s3d_msaa_resolve_slot(c, cur);
      s3d_msaa_clear_slot(cur);
    }
    return 1;
  }
  if (cur != NULL && cur->samples == samples) return 1;
  if (cur != NULL) s3d_msaa_resolve_slot(c, cur);
  return s3d_msaa_attach(c, t, samples) != NULL ? 1 : 0;
}

// Build the mip chain of a GPU-written target.
//
// WHY THIS CANNOT BE DONE AT UPLOAD TIME: an environment map is uploaded, so its
// chain can be built once (s3d_generate_cube_mips). A RENDER TARGET's level 0 does
// not exist until the pass that writes it, and the ocean re-derives it every frame;
// the chain therefore has to be built on the GPU, after the draw, on the same
// queue. Order is guaranteed by FIFO on that queue, so no explicit sync is needed
// beyond the one wait the caller's own frame boundary already implies.
void s3d_generate_mips(void* ctx, void* tex) {
  if (ctx == NULL || tex == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  id<MTLTexture> t = (id<MTLTexture>)tex;
  if (t.mipmapLevelCount <= 1) return;
  // The chain is built from level 0, so a target that still owes a multisample
  // resolve has to settle first -- and both go into the frame's batch, in order.
  // (A separate command buffer here used to run BEFORE the draws that filled the
  // texture, because the frame's batch is only committed at the boundary: the mip
  // chain then described the previous frame. Encoding into the batch is both
  // correct and free.)
  s3d_msaa_resolve_texture(c, t);
  if (c->batch == nil) c->batch = [[c->queue commandBuffer] retain];
  id<MTLCommandBuffer> cb = c->batch;
  if (cb == nil) return;
  id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
  [blit generateMipmapsForTexture:t];
  [blit endEncoding];
}

int s3d_native_use(void* ctx, const char* vs, const char* fs, int ncolor, char* err, int errcap) {
  if (ctx == NULL || vs == NULL || fs == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (ncolor > 8) {
    // Refused, not clamped: a program that writes a ninth attachment would draw a
    // picture missing an output the author believes it set (AGENTS.md 1.5).
    const char* msg = "a native program may declare at most 8 colour attachments";
    if (err && errcap > 0) snprintf(err, errcap, "stage3d_glue: %s (got %d)", msg, ncolor);
    fprintf(stderr, "stage3d_glue: native program: %s (got %d)\n", msg, ncolor);
    return 0;
  }
  if (ncolor < 1) ncolor = 1;
  // The uniform slots belong to the program that was current, not to this one.
  // Zero the staged bytes of every slot the previous program had set: with the
  // packed loose-uniform buffer a slot the new program never sets is still part
  // of its struct, and must read 0 (the WebGL2 / D3D12 default for an unset
  // uniform) rather than the previous program's camera.
  for (int s = 0; s < 2; s++) {
    for (int i = 0; i < S3D_MAX_NATIVE_UNIFORM; i++)
      if (c->nativeUniformSet[s][i]) memset(c->nativeUniform[s][i], 0, S3D_MAX_NATIVE_PAYLOAD);
  }
  memset(c->nativeUniformSet, 0, sizeof(c->nativeUniformSet));
  // Same for blocks, and for a stronger reason: a stale block buffer left at
  // buffer(2) would be bound under a program whose buffer(2) is a LOOSE uniform, so
  // the new program would read the old program's camera. Releasing here makes the
  // bind set exactly what the new program uploaded.
  for (int s = 0; s < 2; s++) {
    for (int i = 0; i < S3D_MAX_NATIVE_BLOCK; i++) {
      if (c->nativeBlock[s][i] != nil) { [c->nativeBlock[s][i] release]; c->nativeBlock[s][i] = nil; }
      c->nativeBlockBytes[s][i] = 0;
    }
    c->nativeLooseSlots[s] = 0;   // s3d_native_layout publishes the new program's count
    c->nativeLooseDirty[s] = 1;
  }
  c->nativeMode = 1;
  c->compilingNative = 1;
  c->nativeProgNColor = ncolor;
  // The program's identity for the compile cache is the translated vertex text the
  // caller owns: GC never moves it and one NativeProgram3D has exactly one.
  if (!s3d_compile(ctx, (void*)vs, vs, fs, err, errcap)) {
    // Leave nativeMode set: the caller throws on the 0 return, and a half-configured
    // context that then falls back to AGAL would draw with the wrong uniform model.
    return 0;
  }
  return 1;
}

// How many native uniform slots (reflection indices) one stage may use. Slots are
// members of the single packed buffer the compiler emits (buffer(0)), not Metal
// buffer indices, so both stages share the host table's size.
static int s3d_native_uniform_cap(int stage) {
  (void)stage;
  return S3D_MAX_NATIVE_UNIFORM;
}

int s3d_native_uniform(void* ctx, int stage, int slot, const float* f, int nfloats,
                       char* err, int errcap) {
  if (ctx == NULL || f == NULL || nfloats <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "native uniform: no context, no payload, or an empty payload");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  if (stage != S3D_STAGE_VS && stage != S3D_STAGE_FS) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "native uniform: stage %d is neither 0 (vertex) nor 1 (fragment)", stage);
    return 0;
  }
  int cap = s3d_native_uniform_cap(stage);
  if (slot < 0 || slot >= cap) {
    // Reported, never dropped: this is the write that used to vanish and leave the
    // shader reading 0 (or, on the vertex stage, reading a vertex stream).
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform slot %d is outside the %s stage's 0..%d range (the host stages at most "
               "%d loose uniforms per stage in the packed buffer)",
               slot, stage == S3D_STAGE_VS ? "vertex" : "fragment", cap - 1, S3D_MAX_NATIVE_UNIFORM);
    }
    return 0;
  }
  int n = nfloats * 4;
  if (n > S3D_MAX_NATIVE_PAYLOAD) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform slot %d needs %d bytes (%d floats) but one slot stages at most %d "
               "(%d floats); split the array or use a uniform block",
               slot, n, nfloats, S3D_MAX_NATIVE_PAYLOAD, S3D_MAX_NATIVE_PAYLOAD / 4);
    }
    return 0;
  }
  memcpy(c->nativeUniform[stage][slot], f, (size_t)n);
  c->nativeUniformSet[stage][slot] = 1;
  c->nativeLooseDirty[stage] = 1;
  return 1;
}

// A uniform block arrives as raw std140 bytes and is staged into an MTLBuffer owned by
// the context, keyed by (stage, buffer index). The buffer is allocated at the block's
// own extent rounded up to 16 (Metal's struct alignment), never at a fixed payload
// size, so a large camera/tile block costs what it costs and nothing is truncated.
int s3d_native_block(void* ctx, int stage, int slot, const void* bytes, int nbytes, char* err, int errcap) {
  if (ctx == NULL || bytes == NULL || nbytes <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "native block: no context, no payload, or an empty payload");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  if (stage != S3D_STAGE_VS && stage != S3D_STAGE_FS) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "native block: stage %d is neither 0 (vertex) nor 1 (fragment)", stage);
    return 0;
  }
  int cap = s3d_native_uniform_cap(stage);
  if (slot < 0 || slot >= cap || slot >= S3D_MAX_NATIVE_BLOCK) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native block slot %d is outside the %s stage's 0..%d range (Metal's 31-entry buffer "
               "table caps it at 30, and this channel stages at most %d blocks per stage)",
               slot, stage == S3D_STAGE_VS ? "vertex" : "fragment", cap - 1, S3D_MAX_NATIVE_BLOCK);
    }
    return 0;
  }
  int len = (nbytes + 15) & ~15;  // Metal rounds a struct's size up to its alignment
  id<MTLBuffer> buf = c->nativeBlock[stage][slot];
  if (buf == nil || (int)[buf length] < len) {
    id<MTLBuffer> nb = [c->device newBufferWithLength:(NSUInteger)len options:MTLResourceStorageModeShared];
    if (nb == nil) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "native block slot %d: the device refused a %d-byte buffer", slot, len);
      return 0;
    }
    if (c->nativeBlock[stage][slot] != nil) [c->nativeBlock[stage][slot] release];
    c->nativeBlock[stage][slot] = nb;
    buf = nb;
  }
  memset([buf contents], 0, (size_t)len);
  memcpy([buf contents], bytes, (size_t)nbytes);
  c->nativeBlockBytes[stage][slot] = nbytes;
  return 1;
}

void s3d_native_bind_texture(void* ctx, int stage, int slot, void* tex) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  if (slot < 0 || slot >= S3D_MAX_TEX) {
    // Beyond the units the draw path binds. Report instead of dropping the bind: a
    // shader sampling an out-of-range unit would otherwise read black forever. It used
    // to print only under ASC_S3D_DUMP and say "0..7" while the bound is S3D_MAX_TEX
    // (16) -- i.e. the one case where the author needs the message never got it.
    static int warned = 0;
    if (!warned) {
      warned = 1;
      fprintf(stderr, "stage3d_glue: native texture unit %d is outside 0..%d (not bound)\n",
              slot, S3D_MAX_TEX - 1);
    }
    return;
  }
  // `stage` is the compiler's: 0 = vertex, 1 = fragment.
  if (stage < 0 || stage > 1) stage = S3D_STAGE_FS;
  s3d_msaa_resolve_texture(c, (id<MTLTexture>)tex);
  c->textures[stage][slot] = (id<MTLTexture>)tex;
  // Ask the texture, do not track it: a native target may be created mipmapped and
  // its chain generated after the pass that fills level 0, so a flag set at bind time
  // would be wrong either way. mipmapLevelCount is the authority s3d_draw's AIR-faithful
  // "mip filter on a texture without a chain drops the draw" gate needs.
  c->texHasMips[stage][slot] = (((id<MTLTexture>)tex).mipmapLevelCount > 1) ? 1 : 0;
  if (slot + 1 > c->texUnitsUsed[stage]) c->texUnitsUsed[stage] = slot + 1;
  // A native sampler's filter/wrap comes from the Metal sampler state bound at the
  // same index. The AGAL path derives that from the program's `tex` flags; a native
  // program has none, so give the unit the linear default unless setSamplerStateAt
  // already configured it (the draw path then keeps that state).
  if (!c->samplerStateSet[stage][slot]) {
    c->samplerFilter[stage][slot] = 0;   // 0 == linear in the backend filter encoding
    c->samplerWrap[stage][slot] = 0;     // clamp
    c->samplerMip[stage][slot] = 0;
    c->samplerStateSet[stage][slot] = 1;
  }
}

// The reflected name->slot table, handed over once per program bind (the generated C
// calls this right after s3d_native_use). Metal resolves uniforms by the packed
// buffer index the compiler wrote into the MSL, not by name; what this arm needs is
// the EXTENT of that packed buffer: the highest loose-uniform slot of the live
// program per stage, +1, which is how many 256-byte slots the draw must bind at
// buffer(0). (Compute programs publish stage 2 and are ignored here; the compute
// channel has its own cuniform table.)
void s3d_native_layout(void* ctx, const char* const* names, const int* kinds,
                       const int* stages, const int* slots, const int* base_types,
                       const int* components, const int* sizes, int count) {
  (void)names; (void)base_types; (void)components; (void)sizes;
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  int maxslots[2] = { 0, 0 };
  for (int i = 0; i < count; i++) {
    if (kinds == NULL || stages == NULL || slots == NULL) break;
    if (kinds[i] != S3D_KIND_UNIFORM) continue;
    int st = stages[i];
    if (st != S3D_STAGE_VS && st != S3D_STAGE_FS) continue;
    if (slots[i] + 1 > maxslots[st]) maxslots[st] = slots[i] + 1;
  }
  for (int s = 0; s < 2; s++) {
    if (maxslots[s] > S3D_MAX_NATIVE_UNIFORM) maxslots[s] = S3D_MAX_NATIVE_UNIFORM;
    c->nativeLooseSlots[s] = maxslots[s];
    c->nativeLooseDirty[s] = 1;
  }
}

int s3d_native_set_targets_mip(void* ctx, void** colors, int ncolors, void* depth, int mipLevel,
                               char* err, int errcap) {
  if (err != NULL && errcap > 0) err[0] = 0;
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  int n = (colors != NULL) ? ncolors : 0;
  if (n < 0 || n > 8 || mipLevel < 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "invalid colour count %d or mipLevel %d", n, mipLevel);
    return 0;
  }
  if (mipLevel > 0 && (n == 0 || s3d_pass_samples(c) > 1)) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "mipLevel > 0 requires non-empty colour attachments on a single-sampled pass");
    return 0;
  }
  int mw = 0, mh = 0;
  for (int i = 0; i < n; i++) {
    id<MTLTexture> t = (id<MTLTexture>)colors[i];
    if (t == nil || mipLevel >= (int)t.mipmapLevelCount) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "colour attachment %d does not have mip level %d", i, mipLevel);
      return 0;
    }
    int lw = (int)(t.width >> mipLevel); if (lw < 1) lw = 1;
    int lh = (int)(t.height >> mipLevel); if (lh < 1) lh = 1;
    if (i == 0) { mw = lw; mh = lh; }
    else if (lw != mw || lh != mh) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "colour attachment %d mip level size differs from attachment 0", i);
      return 0;
    }
  }
  id<MTLTexture> dt = (id<MTLTexture>)depth;
  if (dt != nil && n > 0 && ((int)dt.width != mw || (int)dt.height != mh)) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "depth texture level-0 size must match colour attachments at mipLevel %d (%dx%d)", mipLevel, mw, mh);
    return 0;
  }
  c->nativeMipLevel = mipLevel;
  for (int i = 0; i < 8; i++) {
    c->nativeColor[i] = (colors != NULL && i < n) ? (id<MTLTexture>)colors[i] : nil;
    c->nativeColorFmt[i] = 0;
  }
  c->nativeDepth = dt;
  c->nativeNColor = n > 0 ? n : 1;
  for (int i = 0; i < n; i++) {
    if (c->nativeColor[i] != nil) c->nativeColorFmt[i] = (int)c->nativeColor[i].pixelFormat;
  }
  return 1;
}

void s3d_native_set_targets(void* ctx, void** colors, int ncolors, void* depth) {
  (void)s3d_native_set_targets_mip(ctx, colors, ncolors, depth, 0, NULL, 0);
}

int s3d_texture_mip_count(void* ctx, void* tex) {
  (void)ctx;
  if (tex == NULL) return 1;
  return (int)((id<MTLTexture>)tex).mipmapLevelCount;
}

// E-G3: in-place level-0 update via a blit encoder on the context's current command buffer
// (or a fresh one on the same queue). Queue/encoder order guarantees earlier draws into the
// texture run before the copy and later render passes read the updated texels -- no fence wait.
int s3d_upload_texture_region(void* ctx, void* tex, int x, int y, int w, int h, int fmtId,
                              const void* src, char* err, int errcap) {
  if (err != NULL && errcap > 0) err[0] = 0;
  static const int bppTab[9] = { 4, 16, 4, 8, 8, 2, 4, 4, 1 };
  if (ctx == NULL || tex == NULL || src == NULL || x < 0 || y < 0 || w <= 0 || h <= 0 ||
      fmtId < 0 || fmtId > 8 || fmtId == 7) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "invalid arguments or format id %d for uploadTextureRegion", fmtId);
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  id<MTLTexture> t = (id<MTLTexture>)tex;
  if (x + w > (int)t.width || y + h > (int)t.height) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "rect (%d,%d %dx%d) exceeds texture (%dx%d)", x, y, w, h, (int)t.width, (int)t.height);
    return 0;
  }
  const int bpp = bppTab[fmtId];
  id<MTLBuffer> buf = [c->device newBufferWithBytes:src length:(NSUInteger)(w * bpp * h)
                                            options:MTLResourceStorageModeShared];
  if (buf == nil) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "Metal staging buffer allocation failed");
    return 0;
  }
  int ownCb = 0;
  id<MTLCommandBuffer> cb = c->batch;
  if (cb == nil) { cb = [c->queue commandBuffer]; ownCb = 1; }
  if (cb == nil) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "Metal command buffer unavailable");
    return 0;
  }
  id<MTLBlitCommandEncoder> bl = [cb blitCommandEncoder];
  [bl copyFromBuffer:buf sourceOffset:0 sourceBytesPerRow:(NSUInteger)(w * bpp)
      sourceBytesPerImage:(NSUInteger)(w * bpp * h) sourceSize:MTLSizeMake((NSUInteger)w, (NSUInteger)h, 1)
      toTexture:t destinationSlice:0 destinationLevel:0 destinationOrigin:MTLOriginMake((NSUInteger)x, (NSUInteger)y, 0)];
  [bl endEncoding];
  if (ownCb) [cb commit];
  return 1;
}

// ---- compute channel (M43, asaot3d/docs/gpu-compute-design.md) --------------
//
// Metal's compute route is three objects: an MTLComputePipelineState built from the
// MSL `kernel void compute_main`, an MTLComputeCommandEncoder appended to the
// frame's command buffer (so a dispatch is queue-ordered between the draws encoded
// before and after it -- Metal tracks texture hazards across encoders on one
// queue), and a threadgroup launch. The threadgroup size comes from the shader's
// layout(local_size_*) (the shim reported it back, the emitted C passes it here),
// the group counts from the caller.
//
// Resource table: SPIRV-Cross puts loose uniforms, storage buffers and storage
// images at automatic [[buffer(n)]] / [[texture(n)]] indices -- the same ones
// reflect_msl_compute reads back, so the AS3 side's reflected slot IS the index
// to bind at. Source-aligned with the D3D12 arm; this host has no macOS toolchain
// to run it (docs/gpu-compute-design.md, D-7).

int s3d_compute_available(void* ctx) {
  (void)ctx;
  return 1;
}

int s3d_compute_use(void* ctx, const char* cs_src, char* err, int errcap) {
  if (ctx == NULL || cs_src == NULL) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute use: no context or no source");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  unsigned long long h = 1469598103934665603ULL;
  for (const char* p = cs_src; *p; p++) { h ^= (unsigned char)*p; h *= 1099511628211ULL; }
  for (int i = 0; i < c->ncprogs; i++) {
    S3DComputeProg* e = &c->cprogs[i];
    if (e->used && e->hash == h) {
      if (c->cpso != e->pso || c->cprogKey != cs_src) {
        c->cpso = e->pso;
        c->cprogKey = cs_src;
        c->cprogHash = h;
        memset(c->cuniform, 0, sizeof c->cuniform);
        memset(c->cuniformSet, 0, sizeof c->cuniformSet);
        for (int s = 0; s < S3D_MAX_CSLOTS; s++) {
          c->ctex[s] = nil;
          c->cbuf[s] = nil;
          c->cbufLen[s] = 0;
        }
      }
      e->key = cs_src;
      e->stamp = ++c->cprogstamp;
      return 1;
    }
  }
  int idx = -1;
  for (int i = 0; i < c->ncprogs; i++) if (!c->cprogs[i].used) { idx = i; break; }
  if (idx < 0) {
    if (c->ncprogs < S3D_MAX_CPROGS) idx = c->ncprogs++;
    else {
      idx = 0;
      for (int i = 1; i < c->ncprogs; i++) if (c->cprogs[i].stamp < c->cprogs[idx].stamp) idx = i;
      if (c->cprogs[idx].pso != nil) [c->cprogs[idx].pso release];
      c->cprogs[idx].pso = nil;
      c->cprogs[idx].used = 0;
    }
  }
  NSError* e = nil;
  id<MTLLibrary> lib = [c->device newLibraryWithSource:[NSString stringWithUTF8String:cs_src] options:nil error:&e];
  if (lib == nil) {
    fprintf(stderr, "stage3d_glue: compute MSL compile failed: %s\n", [[e localizedDescription] UTF8String]);
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "MSL(compute): %s", [[e localizedDescription] UTF8String]);
    return 0;
  }
  id<MTLFunction> fn = [lib newFunctionWithName:@"compute_main"];
  if (fn == nil) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "MSL: no compute_main");
    [lib release];
    return 0;
  }
  id<MTLComputePipelineState> pso = [c->device newComputePipelineStateWithFunction:fn error:&e];
  [fn release];
  [lib release];
  if (pso == nil) {
    fprintf(stderr, "stage3d_glue: compute pipeline failed: %s\n", [[e localizedDescription] UTF8String]);
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute pipeline: %s", [[e localizedDescription] UTF8String]);
    return 0;
  }
  S3DComputeProg* ne = &c->cprogs[idx];
  ne->used = 1;
  ne->key = cs_src;
  ne->hash = h;
  ne->pso = pso;
  ne->stamp = ++c->cprogstamp;
  c->cpso = pso;
  c->cprogKey = cs_src;
  c->cprogHash = h;
  memset(c->cuniform, 0, sizeof c->cuniform);
  memset(c->cuniformSet, 0, sizeof c->cuniformSet);
  for (int s = 0; s < S3D_MAX_CSLOTS; s++) { c->ctex[s] = nil; c->cbuf[s] = nil; c->cbufLen[s] = 0; }
  return 1;
}

int s3d_compute_uniform(void* ctx, int slot, const float* f, int nfloats, char* err, int errcap) {
  if (ctx == NULL || f == NULL || nfloats <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute uniform: no context, no payload, or an empty payload");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  if (slot < 0 || slot >= S3D_MAX_CSLOTS) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute uniform slot %d is outside this backend's 0..%d range", slot, S3D_MAX_CSLOTS - 1);
    return 0;
  }
  int n = nfloats * 4;
  if (n > S3D_MAX_NATIVE_PAYLOAD) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute uniform slot %d needs %d bytes but one slot stages at most %d", slot, n, S3D_MAX_NATIVE_PAYLOAD);
    return 0;
  }
  memcpy(c->cuniform[slot], f, (size_t)n);
  c->cuniformSet[slot] = 1;
  return 1;
}

void s3d_compute_bind_storage_texture(void* ctx, int slot, void* tex) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  if (slot < 0 || slot >= S3D_MAX_CSLOTS) {
    fprintf(stderr, "stage3d_glue: compute storage image index %d is outside 0..%d; not bound\n", slot, S3D_MAX_CSLOTS - 1);
    return;
  }
  c->ctex[slot] = (id<MTLTexture>)tex;
}

int s3d_compute_bind_storage_buffer(void* ctx, int slot, const void* bytes, int nbytes, char* err, int errcap) {
  if (ctx == NULL || bytes == NULL || nbytes <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute storage buffer: no context, no payload, or an empty payload");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  if (slot < 0 || slot >= S3D_MAX_CSLOTS) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute storage buffer index %d is outside this backend's 0..%d range", slot, S3D_MAX_CSLOTS - 1);
    return 0;
  }
  id<MTLBuffer> b = [c->device newBufferWithBytes:bytes length:(NSUInteger)nbytes options:MTLResourceStorageModeShared];
  if (b == nil) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute storage buffer %d: the device refused a %d-byte buffer", slot, nbytes);
    return 0;
  }
  if (c->cbuf[slot] != nil) [c->cbuf[slot] release];
  c->cbuf[slot] = b;
  c->cbufLen[slot] = nbytes;
  return 1;
}

int s3d_compute_dispatch(void* ctx, int gx, int gy, int gz, int lx, int ly, int lz, char* err, int errcap) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (gx <= 0 || gy <= 0 || gz <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: group counts must all be >= 1 (got %d x %d x %d)", gx, gy, gz);
    return 0;
  }
  if (c->cpso == nil) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: no compute program is live");
    return 0;
  }
  if (lx < 1) lx = 1;
  if (ly < 1) ly = 1;
  if (lz < 1) lz = 1;
  if (c->batch == nil) c->batch = [[c->queue commandBuffer] retain];
  if (c->batch == nil) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: no command buffer");
    return 0;
  }
  id<MTLComputeCommandEncoder> enc = [c->batch computeCommandEncoder];
  if (enc == nil) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: computeCommandEncoder returned nil");
    return 0;
  }
  [enc setComputePipelineState:c->cpso];
  for (int i = 0; i < S3D_MAX_CSLOTS; i++) {
    if (c->cuniformSet[i]) [enc setBytes:&c->cuniform[i][0] length:(NSUInteger)S3D_MAX_NATIVE_PAYLOAD atIndex:(NSUInteger)i];
    if (c->cbuf[i] != nil) [enc setBuffer:c->cbuf[i] offset:0 atIndex:(NSUInteger)i];
    if (c->ctex[i] != nil) [enc setTexture:c->ctex[i] atIndex:(NSUInteger)i];
  }
  [enc dispatchThreadgroups:MTLSizeMake((NSUInteger)gx, (NSUInteger)gy, (NSUInteger)gz)
        threadsPerThreadgroup:MTLSizeMake((NSUInteger)lx, (NSUInteger)ly, (NSUInteger)lz)];
  [enc endEncoding];
  return 1;
}

void s3d_destroy_texture(void* tex) {
  if (tex == NULL) return;
  // A multisample companion is only meaningful while its app texture exists. The
  // registry is per-context, so every live context is asked to forget the pair.
  for (int ci = 0; ci < s3d_live_n; ci++) {
    S3DContext* lc = s3d_live[ci];
    S3DRttMsaa* slot = s3d_msaa_find(lc, (id<MTLTexture>)tex);
    if (slot != NULL) s3d_msaa_clear_slot(slot);
  }
  // Drop every borrowed binding first: a released texture left in a sampler slot
  // or as the render override would crash the next draw (see the live-context
  // registry above).
  s3d_unbind_texture_everywhere((id<MTLTexture>)tex);
  [(id<MTLTexture>)tex release];
}

}  // extern "C"
