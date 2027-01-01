// stage3d_d3d.cc — the Windows/Direct3D 12 counterpart of stage3d_glue.mm (Metal)
// and stage3d_webgl.cc (WebGL2): the backend behind the flat extern "C" `s3d_*`
// ABI that the generated C's Context3D state machine calls into.
//
// WHAT IT RENDERS
// Stage3D's Context3D is an OFFSCREEN render target; the 2D display list is
// composited on top of it by Skia (d3d_glue.cc) once per frame. So this file owns
// a BGRA8 render target of its own rather than the swapchain back buffer, and the
// frame's pixels reach the window through `s3d_get_render_target` -> the generated
// C's `as_skia_gpu_draw_texture` -> sk_gpu_draw_texture in d3d_glue.cc. That is the
// same division of labour as Metal's MTLTexture hand-off, and it is what keeps
// Context3D.present() free of any CPU readback.
//
// THE TWO THINGS D3D12 MAKES DIFFERENT FROM METAL
//   1. There is no MTLDepthStencilState object: depth/stencil state lives INSIDE
//      the pipeline state. Stage3D's setDepthTest/setStencilActions are settable
//      between two draws that share one Program3D (Starling alternates depth state
//      on every batch), so the pipeline cache below is keyed on the WHOLE draw
//      state -- program, the blend-FACTOR PAIR (not merely "blending on": see
//      s3d_select_pso), colour mask, depth, stencil, culling, vertex layout and
//      whether a depth attachment is bound. S3D_MAX_PSOVAR bounds it, LRU-evicted.
//   2. There is no render pass either: clears are explicit command-list calls and
//      resource states must be transitioned by hand. The state machine below keeps
//      ONE invariant that both sides of the seam rely on: at the end of every
//      frame's command list the current render target is left in
//      D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE, which is exactly the state
//      d3d_glue.cc's sk_gpu_draw_texture assumes when it wraps that resource (and
//      the state Skia's own D3D12 backend believes a freshly borrowed texture to
//      be in).
//
// QUEUE SHARING
// The batch of draws is submitted to SKIA'S command queue (d3d_glue.cc's
// g_queue), looked up by name so this file still links in a build without the
// window backend. That is the same reason metal_glue.mm hands out
// sk_mtl_shared_queue: the composite is submitted to the same queue later in the
// frame, and a queue serializes its submissions, so `s3d_flush_async` needs no CPU
// wait -- the GPU orders the composite's read after these writes by itself.
//
// SHADERS
// AGAL is translated to HLSL by runtime.ts's `as_agal_translate` (target 2,
// selected by ASC_S3D_HLSL) and handed here as source text: `vs_main(VSIn)` /
// `fs_main(FSIn)` with `cbuffer VCBuf : register(b0)`, `Texture2D<float4> fsN :
// register(tN)` and `SamplerState smpN : register(sN)`. The root signature below
// is built to match exactly that. Compiled with fxc (D3DCompile) at vs_5_1/ps_5_1
// -- the profile Skia's own D3D12 backend uses on this device class.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
// getenv/strncpy are the only "insecure" CRT calls below; the CRTs mark them
// deprecated as a warning-as-error trap, not because they are wrong here.
#define _CRT_SECURE_NO_WARNINGS
#include <windows.h>
#include <d3d12.h>
#include <d3d12shader.h>
#include <dxgi1_4.h>
#include <d3dcompiler.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>

// The rest of the file is the C end of the ABI: the generated C declares these as
// plain `void s3d_create(...)` et al. (no name mangling), and this is a C++
// translation unit, so every definition below needs C linkage. Opening the block
// before the standard headers instead is an error -- MSVC's <cstdlib> overloads
// `abs` inside its own namespace, which `extern "C"` forbids ("conflicting types
// for 'abs'"). Without the block the defect is a link error naming the s3d_*
// symbol (measured: `_s3d_create`, `_s3d_resize`, `_s3d_clear`, `_s3d_flush_async`,
// `_s3d_width`, `_s3d_height` -- every one of them referenced by the demo).
extern "C" {

// Window / texture / frame limits. The per-context tables mirror
// stage3d_glue.mm's; the stream/texture counts are Stage3D's own 8.
#define S3D_MAX_CTX 4
#define S3D_MAX_STREAMS 8
// M38 (asaot3d): the FFT ocean's surface program declares 10 fragment samplers
// (displacement x3, slopes x4, opaque, reflection, shore map). 8 was already one
// short for M34's water pass: its reflection sat at t8, s3d_native_bind_texture
// refused the bind and CreateGraphicsPipelineState then failed outright, so the
// pass drew nothing. Metal has always used 16 units (stage3d_glue.mm
// S3D_MAX_TEX = 16); the D3D12 seam now matches it (see S3D_MAX_SMPLCFG for the
// sampler-heap budget that follows from the larger table).
#define S3D_MAX_TEX 16
#define S3D_MAX_VIDEO 8   // G-B：同时 attach 的 VideoTexture 流数（桥接条目）
// Command allocators cannot be reset while a command list using them is in
// flight, so the frame is triple-buffered: the batch opened for frame N reuses the
// slot frame N-3 used, and only once that slot's fence has been reached.
#define S3D_FRAMES_IN_FLIGHT 3
// Draws per frame whose bound-texture descriptors the per-frame arena holds. A
// draw that binds the same textures and sampler states as the draw before it
// reuses the previous block, so this only bounds texture-SWITCHING draws (a
// Starling painter issues far fewer than this).
//
// The SAME count is the per-frame budget of constant-region uploads (see
// s3d_upload_constants: one region per s3d_upload_constants call, both stages
// counted, and a pass that draws the scene once burns two uploads per draw).
// 512 was enough for the AGAL-era starling painter and for nyc-m36 up to batch
// 18 (57 static meshes), but the city is drawn in the main pass, again in the
// planar reflection and once more for the shadow casters: after batch 19 (86
// static meshes, 79 materials) one frame needed more than 512 uploads and the
// seam printed `constant regions exhausted (512 uploads in one frame)` -- every
// draw past the budget re-reads region 0's contents, i.e. stale constants. A
// real 80-mesh scene in two passes is the normal case for a 3D app, not an
// outlier, so the budget doubles: 1024 regions = 4 MB per stage per frame slot
// (3 slots x 2 stages = 24 MB), descriptors 16384 -> 32768 per frame slot.
// Batch 28 (nyc-m36 whole-island layer): the island adds up to ~35 visible
// chunk meshes on top of the 93 static city meshes, and every mesh is drawn up
// to three times per frame (planar reflection, shadow pass, main pass) with two
// s3d_upload_constants calls per draw -- 1024 regions overflowed again on the
// first frame the island appeared, so the budget doubles once more: 2048
// regions = 8 MB per stage per frame slot (3 slots x 2 stages = 48 MB), and
// descriptors scale with it to 65536 per frame slot.
#define S3D_DRAWS_PER_FRAME 2048
#define S3D_DESCS_PER_FRAME (S3D_DRAWS_PER_FRAME * S3D_MAX_TEX * 2)
// nyc-m36 measured 35 programs live in one frame (31 native materials + the AGAL
// programs the same frame still uses). With the old cap of 16 the LRU evicted the
// whole set every frame: s3d_compile then re-ran DXC and s3d_select_pso rebuilt the
// pipeline 35 times per frame -- measured as `comp` growing by exactly 35 per frame
// and 1.5 fps against 59.9 for the same scene in pure AGAL. The pool is a static
// array of S3DProg (each ~4.3 KB of PSO-variant cache), so this cap is memory, not
// time: 256 slots is ~1.1 MB per context and costs nothing until programs exist.
// 256 (was 96): the whole-island layer (batch 28) raises the native material count
// to 90 ShaderMaterials plus the internal sky/shadow/reflection programs; at 96 the
// LRU began evicting + recompiling live programs every frame (p50 37 ms instead of
// 20 ms) and a slightly larger set hung D3D12 (0x887a0006). Batch 28 also raised
// S3D_DRAWS_PER_FRAME above.
#define S3D_MAX_PROGRAMS 256
#define S3D_MAX_PSOVAR 16
#define S3D_MAX_RTV 1024   // mip-level RTV views share the same non-shader-visible heap
#define S3D_MAX_DSV 1024   // deferred pipelines create many depth attachments; non-shader-visible heap
#define S3D_RT_DEPTH_SLOTS 4
// Sampler descriptor blocks: ONE immutable 2*S3D_MAX_TEX-descriptor block per
// distinct state vector -- descriptors 0..15 are the AGAL arm's shared table
// (and the native vertex stage), 16..31 are the native fragment stage. 64 x 32
// = 2048 is exactly D3D12_MAX_SHADER_VISIBLE_SAMPLER_HEAP_SIZE, the hard
// ceiling a D3D12 sampler heap may not exceed (a 12288-descriptor heap is
// E_INVALIDARG, not a warning), which is why the distinct-state cache halves
// rather than the block doubling. It was 128 x 16 with the old 8-unit table: the
// budget did not grow, so the number of cached state vectors halved. A vector is
// the whole per-unit filter/wrap/mip table at the moment of a draw, and sampler
// state is sticky per (stage, unit), so a frame produces a handful of vectors,
// not one per material; 64 of them is still ample.
#define S3D_MAX_SMPLCFG 64
// The two must fit one D3D12 sampler heap exactly (see the comment above).
static_assert(S3D_MAX_SMPLCFG * 2 * S3D_MAX_TEX <= 2048, "sampler heap exceeds D3D12 limit");
// Root parameters of the native channel's per-stage tables, appended after the
// four the AGAL/loose-uniform path uses and the 2xS3D_MAX_BLOCKS block CBVs.
// Root parameters 2/3 are the SRV tables, one per stage; the sampler tables follow
// the block CBVs. A VERTEX-only range may not overlap an ALL-visible one on the same
// register (D3D12 rejects the signature), so there is no ALL table: the AGAL arm
// binds the SAME block to both stages, which is Stage3D's shared index space.
#define S3D_ROOT_SRV_VS 2
#define S3D_ROOT_SRV_FS 3
#define S3D_ROOT_SMP_VS (4 + 2 * S3D_MAX_BLOCKS + 0)
#define S3D_ROOT_SMP_FS (4 + 2 * S3D_MAX_BLOCKS + 1)
#define S3D_RELEASE_QUEUE 4096
// Constant registers are versioned PER DRAW. The generated C re-uploads the whole
// register file immediately before every drawTriangles (Context3D_submit), but a
// D3D12 command list reads its constant buffers only when the GPU EXECUTES it --
// at the end of the frame, after every upload of that frame has landed. One shared
// buffer per frame slot therefore makes every draw in the frame read the LAST
// upload's matrix: measured on examples/air-starling-demo, all 12 menu buttons were
// transformed by the last button's mvp, so only that one landed where it belonged
// (and the previous button's label was squashed by another TextField's scale).
// Metal is immune because setVertexBytes copies the values inline into the command
// buffer, which is why this only ever showed up on the D3D12 backend. Each upload
// gets its own region instead, and a draw binds the region of the last upload.
// 4096 bytes = 256 float4 registers: the largest cbuffer the HLSL translator can
// declare (runtime.ts sizes vc[]/fc[] from the program's highest AGAL register), so
// a region is always at least as large as the range its shader may read.
#define S3D_CB_REGION 4096
#define S3D_CB_BYTES (S3D_CB_REGION * S3D_DRAWS_PER_FRAME)
// Explicit uniform blocks (`layout(std140) uniform Block`). The HLSL shim pins them to
// register(b8+i, space0) so they can never collide with the loose uniforms that share
// `$Globals` at b0 (shader_compiler.cc, HLSL_UBO_REGISTER_BASE), and the reflection
// reports that SAME register as the block's slot -- so a slot here is a b-register.
#define S3D_BLOCK_REG_BASE 8
#define S3D_MAX_BLOCKS 8                 // per stage, the count the Metal arm stages
#define S3D_BLOCK_BYTES (1024 * 1024)    // per frame slot; bump-allocated per upload
#define S3D_KEY_CAP 256
// Native channel tables. 24 declared slots is well beyond what the shim emits (the
// ocean's biggest program has 11) and 64 `$Globals` variables per stage likewise.
// Native slot table. 64, not 24: the table is one entry per (name, kind, stage) of a
// whole PAIR -- attributes, the vertex stage's auto matrices, every loose uniform of
// both stages and every sampler. The city's lit material is 3 + 3 + 20 + 2 = 28, so
// a 24-entry table silently dropped the last four (`uFogNear`, `uFogFar`,
// `uFogColor`, `uExposure`) and the frame came out fogged to black: the offsets were
// never resolved, the staged block kept its zeros, and smoothstep(0, 0, depth) is 1
// everywhere. It matches S3D_MAX_NRV, the D3DReflect side of the same table.
#define S3D_MAX_NVAR 128
#define S3D_MAX_NRV 128

// ---- compute channel (M43, asaot3d/docs/gpu-compute-design.md) --------------
// Storage images per compute program (HLSL register u0..u3), read-only storage
// buffers (t0..t3), compiled compute programs kept in the content-keyed cache,
// and the compute root signature's three root parameter indices. The root
// signature holds a CBV for `$Globals` (b0), ONE descriptor table for the typed
// UAVs (u0..) and ONE for the read-only buffers (t0..) -- typed UAVs CANNOT be
// root descriptors in D3D12 (root descriptors are for buffers only), which is
// why the table lives in the existing CBV_SRV_UAV heap instead.
#define S3D_MAX_CIMG 4
#define S3D_MAX_CSBUF 4
#define S3D_MAX_CPROGS 16
#define S3D_CROOT_CB 0
#define S3D_CROOT_UAV 1
#define S3D_CROOT_SRV 2
// Mirror of ASC_SHADER_KIND_STORAGE_IMAGE / _BUFFER (shader_compiler.h).
#define S3D_KIND_STORAGE_IMAGE 5
#define S3D_KIND_STORAGE_BUFFER 6

// The live-program slots: `live` is one of these, an index into progs[], or
// S3D_LIVE_KEYLESS for a program compiled with no Program3D identity to cache
// under (Program3D.upload always passes one in practice).
#define S3D_LIVE_NONE (-2)
#define S3D_LIVE_KEYLESS (-1)

// ---- the shared D3D12 backend (defined in d3d_glue.cc) ---------------------
// Looked up by NAME rather than linked: a headless Stage3D build (renderMode cpu,
// no window GPU backend) does not link d3d_glue.cc at all, and a hard reference
// would then be an unresolved external. Same discipline as stage3d_glue.mm's
// dlsym(RTLD_DEFAULT, "sk_mtl_shared_queue"); on Windows the two functions are
// __declspec(dllexport) so GetProcAddress can find them in the executable's own
// export table (a PE has no RTLD_DEFAULT equivalent).
typedef ID3D12Device* (*SkD3DDeviceFn)(void);
typedef ID3D12CommandQueue* (*SkD3DQueueFn)(void);

static void* s3d_lookup_export(const char* name) {
  HMODULE m = GetModuleHandleA(NULL);
  if (m == NULL) return NULL;
  return (void*)GetProcAddress(m, name);
}

// ---- debug probes (mirror stage3d_glue.mm's) -------------------------------
static int s3d_env(const char* name) {
  // Both answers are cached, keyed by the probe string's pointer: every caller passes
  // a literal. A MISS used to call getenv() again on every probe, and the CRT walks
  // the whole environment block per call -- the native channel probes ASC_S3D_DUMP on
  // every uniform upload, draw and program bind.
  static const char* seen[16];
  static int val[16];
  static int seen_n = 0;
  for (int i = 0; i < seen_n; i++) if (seen[i] == name) return val[i];
  const int v = getenv(name) != NULL ? 1 : 0;
  if (seen_n < 16) { seen[seen_n] = name; val[seen_n] = v; seen_n++; }
  return v;
}
static double s3d_now_ms(void) {
  LARGE_INTEGER f, c;
  QueryPerformanceFrequency(&f);
  QueryPerformanceCounter(&c);
  return (double)c.QuadPart * 1000.0 / (double)f.QuadPart;
}

// Every backend-creation failure reports itself. They used to `return 0` silently,
// which made a broken backend indistinguishable from a working one: s3d_create
// returns NULL, the generated C stores NULL in `o->gpu`, and every later call
// no-ops -- a black stage with no diagnostic at all (measured in
// temp/s3dprobe.cc, which is how this was found). AGENTS.md 2.5 forbids that.
static int s3d_init_fail(const char* what, HRESULT hr) {
  fprintf(stderr, "stage3d_d3d: init failed at %s (0x%08lx)\n", what, (unsigned long)hr);
  fflush(stderr);
  return 0;
}

// ---- opaque handles --------------------------------------------------------

struct S3DContext;

// One GPU texture. `void*` in the ABI, always one of these. Unlike a Metal
// MTLTexture (which describes itself), a D3D12 resource carries no usable
// bookkeeping, so the handle owns the format, the current resource state and the
// descriptor slots.
typedef struct {
  ID3D12Resource* res;
  struct S3DContext* owner;   // whose RTV/DSV slots and deferred-release queue hold it
  D3D12_RESOURCE_STATES state;
  int borrowed;   // G-B：borrowed 解码器平面，不拥有/不重建
  DXGI_FORMAT format;
  int width, height;
  int mips;       // mip levels the RESOURCE has (a D3D12 descriptor is immutable)
  int hasChain;   // the app supplied (or we generated) a level > 0
  int faces;      // 1, or 6 for a cube
  int isRT;       // RENDER_TARGET flag + an RTV slot
  int rtvSlot;
  int isDepth;    // DSV slot
  int dsvSlot;
  int uav;        // ALLOW_UNORDERED_ACCESS (every Context3DNative texture)
  // E-G2 (stage 516): per-mip resource state so rendering into mip k never barriers
  // unrelated subresources. StateBefore/After of whole-resource transitions keep
  // every entry synced through s3d_tex_state_all.
  D3D12_RESOURCE_STATES mipState[32];
  int mipRtv[32];   // cached extra RTV descriptor slots per mip (-1 = none; mip 0 uses rtvSlot)
} S3DTexture;

static void s3d_tex_state_all(S3DTexture* t, D3D12_RESOURCE_STATES st) {
  if (t == NULL) return;
  t->state = st;
  for (int k = 0; k < 32; k++) t->mipState[k] = st;
}

// G-B：VideoTexture 零拷贝桥接条目（定义先于 S3DContext：ctx 内嵌数组）。
struct S3DVideoBridge {
  int ns;
  S3DTexture yT, uvT;   // BORROWED：生命周期归 video_d3d 槽环
  UINT64 epoch;
  int w, h;
};

// One cached pipeline: the full draw state as a string key plus the PSO built from
// it. See the file header for why the key is the whole state, not just the blend.
typedef struct {
  char key[S3D_KEY_CAP];
  ID3D12PipelineState* pso;
  unsigned long stamp;
} S3DPsoVar;

// Per-program native reflection (defined after the reflection row types below): the
// named-slot layout plus D3DReflect's view of each stage's `$Globals`.
struct S3DNativeProg;

// One compiled program: the fxc bytecode of its two stages plus the pipeline
// variants built from them. A program switch is a pointer lookup here, not a
// recompile -- the generated C calls s3d_compile on every submit.
typedef struct {
  int used;
  void* key;                    // Program3D identity (the cache slot name)
  unsigned long long srcHash;   // hash of the HLSL this slot was compiled from
  // The source POINTERS the hash was taken from: a repeat call with the same pair
  // cannot have different text (the caller owns immutable strings), so the FNV pass
  // over both shaders is skipped (measured ~5 us per native bind).
  const char* srcVsPtr;
  const char* srcFsPtr;
  S3DNativeProg* native;        // NULL until the native channel first uses the program
  ID3DBlob* vs;
  ID3DBlob* ps;
  // MRT（阶段四百五十四）：片元声明的最大 SV_TargetN+1。AIR 实测：活跃 slot 数
  // 超过程序输出数时整笔 draw 被静默丢弃（clear 仍生效）。
  int ncolor;
  S3DPsoVar pso[S3D_MAX_PSOVAR];
  int npso;
  unsigned long stamp;
} S3DProg;

// One declared slot as the shader compiler reported it (asc_shader_binding).
// `kind` is ASC_SHADER_BINDING_UNIFORM (1), SAMPLER (2) or ATTRIBUTE (3).
typedef struct {
  char name[64];
  int kind;
  int stage;    // 0 vertex, 1 fragment
  int slot;     // uniform: the compiler's enum slot; sampler: the tN/sN register
  UINT offset;  // uniform: byte offset inside `$Globals`, filled by the reflection
  UINT bytes;
  int found;
} S3DNativeVar;

// One variable of `$Globals` as D3DReflect sees it. The offset is the AUTHORITY:
// HLSL packs a cbuffer by its own rules (a float3 is followed by a float, matrix
// rows are 16-byte aligned), so a hand-computed offset reads the wrong lanes
// without failing to compile.
typedef struct {
  char name[48];
  UINT offset;
  UINT bytes;
} S3DNativeRVar;

// One explicit uniform block as D3DReflect sees it. `reg` is the authority for the
// root parameter a draw binds: the shim's assumption and fxc's output must agree, and
// this table is where a disagreement becomes a refusal instead of an unbound parameter
// (which reads zeros and looks exactly like a shader bug).
typedef struct {
  char name[64];
  UINT reg;
  UINT bytes;
} S3DNativeBlock;

// Per-program native reflection. It is a property of the compiled program, but it
// used to be recomputed inside every useProgram: two D3DReflect passes (~50 us of
// the ~60 us a native draw spent in useProgram) plus a strcmp resolve pass. Cached
// here, one entry per S3DProg, and the context's nr points at the live program's.
struct S3DNativeProg {
  S3DNativeRVar rv[2][S3D_MAX_NRV];    // D3DReflect's view of each stage's `$Globals`
  int rvn[2];
  S3DNativeBlock blk[2][S3D_MAX_BLOCKS];  // explicit uniform blocks this program declares
  int blkn[2];
  UINT globalsSize[2];
  S3DNativeVar var[S3D_MAX_NVAR];      // slots the caller declared for this program
  int nvar;
  short varIdx[2][S3D_MAX_NRV];  // (stage, slot) -> var[] index, -1 when unused
  int layout;                          // the caller's layout has been declared
  int resolved;                        // var[].offset/bytes resolved against rv[]
  // M43: 1 when this reflection belongs to a compute program. A compute program
  // has ONE stage (the shim reports its bindings with stage = 2), so its
  // `$Globals` lives in rv[0]/globalsSize[0] and s3d_native_layout maps the
  // stage-2 entries to stage 0 for the offset lookup.
  int isCompute;
};

// One compiled compute program (M43): the cs_5_0 bytecode, the pipeline built
// from the compute root signature and the D3DReflect view of its `$Globals`.
// Keyed by the translated compute source text's CONTENT hash (a pointer
// identity check is the fast path, exactly like s3d_compile's graphics cache).
typedef struct {
  int used;
  const void* key;           // the translated compute text the caller owns
  unsigned long long hash;
  ID3DBlob* cs;
  ID3D12PipelineState* pso;
  S3DNativeProg* native;
  unsigned long stamp;
} S3DCProg;

// One read-only storage buffer pending on the compute channel: an UPLOAD-heap
// resource bound as an SRV. Rewritten in place only once the submission that may
// still read it has completed (same rule as the vertex upload pool).
typedef struct {
  ID3D12Resource* res;
  void* map;
  UINT cap;                 // committed byte capacity (256-aligned)
  UINT size;                // the payload's logical length
  uint64_t fence;
  int pending;
} S3DStorageBuf;

typedef struct {
  ID3D12Resource* buf;     // UPLOAD heap: written by the CPU, read by the IA
  int ub;                  // which pooled buffer owns `buf` (see S3DUploadBuf)
  int components;          // 1..4
  int numVertices;
  // E6 instancing: > 0 binds this stream as D3D12_INPUT_CLASSIFICATION_PER_INSTANCE_DATA
  // (one row per instance, not per vertex). Set by s3d_set_vertex_divisor and read
  // by both the PSO input layout and the PSO key, so an instanced draw and a plain
  // draw of the same program never share a pipeline.
  int divisor;
} S3DStream;

// Upload buffers are POOLED, never created per upload. A D3D12 committed resource
// costs ~100 us of driver/kernel time to make -- measured on
// examples/air-starling-demo, where 64 boot-time uploads took 7.55 ms regardless of
// size -- while the generated C re-uploads its vertex and index buffers on every
// CHANGED frame (20..27 uploads per frame at 66 k objects, 4.4..6.5 ms of a 16.7 ms
// frame, essentially all of it inside CreateCommittedResource). Metal never pays
// this: its upload is a replaceRegion into a persistent buffer (stage3d_glue.mm).
// An UPLOAD-heap resource may stay mapped for its whole life, so the pool hands out
// the smallest FREE entry that fits and writes in place, creating a resource only
// when nothing is free.
//
// "Free" is decided by the fence of the submission that last referenced the buffer
// (stamped in s3d_stamp_uploads at submit time), never by CPU bookkeeping alone: a
// buffer the GPU may still read must not be overwritten. Two further rules keep the
// batch being RECORDED safe, which is what makes this correct rather than merely fast:
//   - a buffer currently bound to a stream (or to the index stage) is never handed
//     out again -- the open batch has already referenced its GPU virtual address;
//   - a buffer REPLACED while a batch is open is re-marked pending for the same
//     reason (s3d_mark_batch_ref).
#define S3D_UBUF_MAX 1024
typedef struct {
  ID3D12Resource* res;
  void* map;              // permanently mapped: legal for UPLOAD heap, and it removes
                          // a Map/Unmap round trip from every upload
  UINT bytes;             // committed capacity
  uint64_t fence;         // submission that may still read it (0 = none ever did)
  int pending;            // written since the last submit, so not stamped yet
} S3DUploadBuf;

// One cached GPU stream (s3d_bind_vertex_words): the de-interleaved float copy of ONE
// attribute of ONE VertexBuffer3D. The per-draw upload this replaces converted ~62k
// attribute values per native mesh on nyc-m36 (53 meshes x 3 passes = ~22 ms/frame);
// a static buffer now uploads once and every later draw just rebinds the buffer.
// Keyed by the VertexBuffer3D pointer + the binding signature (stream, stride, word
// offset, component count, bytes4, startVertex, numVertices); serial is the
// buffer's content serial, stamped by VertexBuffer3D.uploadFromVector/ByteArray, so
// a re-uploaded buffer misses and a fresh object at a recycled address (serial 0
// or a different serial) can never hit a stale entry.
// Sized for the whole-city bind set (~2k distinct streams, plus per-frame-ring
// entries for dynamic streams); at 2048 the open-addressed probe windows were
// nearly full and lookups walked chains at 3+ us each.
#define S3D_VBC_SLOTS 16384
typedef struct {
  ID3D12Resource* res;    // UPLOAD-heap buffer, permanently mapped
  void* map;
  UINT cap;               // committed byte capacity
  uint64_t fence;         // submission that may still read it (last stamped)
  int pending;            // bound/written since the last submit, so not rewritable
  int used;
  const void* key;        // VertexBuffer3D*
  unsigned serial;
  unsigned slot;          // frame-in-flight ring slot owning this upload buffer
  int stream, stride, offset, components, bytes4, sv, nv;
} S3DVBEntry;

// One cached GPU index buffer (s3d_bind_index_words). s3d_upload_index copied the
// whole index array into a pooled upload buffer on EVERY draw (10-23 us per draw on
// nyc-m36, 159 draws a frame) -- the same per-draw re-upload the stream cache above
// removed for vertices. Keyed by (IndexBuffer3D*, numIndices) with the buffer's
// content serial: same serial is a rebind, a changed serial rewrites the slot in
// place (a fresh buffer + defer-release only while the previous batch may read it).
#define S3D_IBC_SLOTS 4096
typedef struct {
  ID3D12Resource* res;
  void* map;
  UINT cap;
  uint64_t fence;
  int pending;
  int used;
  const void* key;        // IndexBuffer3D*
  unsigned serial;
  unsigned slot;          // frame-in-flight ring slot owning this upload buffer
  int numIndices;
} S3DIBEntry;

// Deferred release: a resource handed to the GPU is not freed when the CPU
// replaces it (the generated C re-uploads its vertex buffer on every submit),
// only once the fence says every submission that could reference it completed.
typedef struct {
  IUnknown* obj;
  uint64_t fence;
} S3DRelease;

// Compiled-stage cache (阶段 497): fxc output depends only on the source text, the
// entry point and the profile, but the native channel asks for the same text once
// per material per renderer (47 identical ps_5_1 compiles on nyc-m36 = 2.6 s of
// startup). One entry per distinct (text, profile); the cache holds one reference
// and every program that reuses an entry AddRefs it.
#define S3D_STAGE_CACHE 32
typedef struct {
  unsigned long long hash;
  int ps;                          // 1 = ps_5_1, 0 = vs_5_1
  ID3DBlob* blob;
} S3DStageCacheEntry;

typedef struct S3DContext {
  ID3D12Device* device;            // borrowed from d3d_glue.cc, or owned (headless)
  ID3D12CommandQueue* queue;       // borrowed, or owned
  int ownsBackend;

  // --- command submission (triple-buffered) ---
  ID3D12CommandAllocator* alloc[S3D_FRAMES_IN_FLIGHT];
  ID3D12GraphicsCommandList* list;
  ID3D12Fence* fence;
  HANDLE fenceEvent;
  uint64_t fenceValues[S3D_FRAMES_IN_FLIGHT];
  uint64_t fenceNext;
  int slot;                        // the slot the NEXT batch will use
  int listOpen;                    // a batch is being recorded
  // Immediate (blocking) work -- texture uploads, readbacks, resize -- gets its
  // own allocator/list so it can never reset the allocator an open batch uses.
  ID3D12CommandAllocator* upAlloc;
  ID3D12GraphicsCommandList* upList;

  ID3D12RootSignature* rootSig;
  ID3D12DescriptorHeap* srvHeap;   // CBV_SRV_UAV, per-frame arenas
  ID3D12DescriptorHeap* smpHeap;   // SAMPLER, one immutable block per distinct state
  ID3D12DescriptorHeap* rtvHeap;
  ID3D12DescriptorHeap* dsvHeap;
  UINT srvInc, smpInc, rtvInc, dsvInc;
  // GPU mip-chain generation (s3d_generate_mips_gpu): a fullscreen bilinear downsample
  // pass with its own root signature (one SRV table + a static linear sampler), one
  // pipeline per target format, and a private RTV heap holding one descriptor per mip
  // level -- a single reusable descriptor would be overwritten before the GPU reads
  // it, because all levels of a chain are recorded in ONE command list.
  ID3D12RootSignature* blitSig;
  ID3DBlob* blitVs;
  ID3DBlob* blitPs;
  ID3D12PipelineState* blitPso[8];
  DXGI_FORMAT blitFmt[8];
  int nblitPso;
  ID3D12DescriptorHeap* blitRtvHeap;
  UINT blitRtvInc;
  UINT srvCursor;                  // SRV arena cursor
  UINT srvSlotBase;                // ... and the current frame slot's arena base
  // Sampler blocks are cached PER DISTINCT SAMPLER STATE, not per frame slot: a
  // D3D12 sampler heap tops out at D3D12_MAX_SHADER_VISIBLE_SAMPLER_HEAP_SIZE
  // (2048) descriptors -- a per-frame arena of 4096 x 3 slots fails outright with
  // E_INVALIDARG (measured, temp/s3dprobe.cc). Immutable blocks also remove the
  // cross-frame hazard the SRV arena handles with its slot fences: the block a
  // submitted frame points at is never rewritten.
  unsigned long long smpCfgKey[S3D_MAX_SMPLCFG];
  UINT smpCfgBase[S3D_MAX_SMPLCFG];
  int smpCfgN;
  int rtvUsed[S3D_MAX_RTV];
  int dsvUsed[S3D_MAX_DSV];

  // --- render targets ---
  S3DTexture* target;              // offscreen back buffer (BGRA8, RENDER_TARGET)
  S3DTexture* renderOverride;      // render-to-texture target (NULL = back buffer)
  // MRT slot 表：renderOverride 恒等于 rtSlots[0]（既有读回/barrier 路径不变）。
  S3DTexture* rtSlots[4];
  int rtCount;                     // 最高活跃 slot+1（0 = backbuffer）
  S3DTexture* depth;               // depth/stencil for `target`
  S3DTexture* rtDepth;             // depth/stencil for `renderOverride`
  int rtDepthW, rtDepthH;
  // Depth/stencil targets cached per (w,h). The nyc scene renders a 2048x2048
  // shadow map and a half-res planar reflection every frame; recreating the depth
  // resource + DSV on each size change cost 3.2-4.0 ms per shadow pass (measured),
  // so a switch now looks the matching entry up instead.
  S3DTexture* rtDepths[S3D_RT_DEPTH_SLOTS];
  int rtDepthSize[S3D_RT_DEPTH_SLOTS][2];
  int nRtDepths;
  S3DTexture* dummy;               // 1x1 stand-in for unbound sampler units
  // --- G-B video zero-copy bridge ---
  S3DVideoBridge vbridge[S3D_MAX_VIDEO];
  int nvbridge;
  int width, height;

  // --- current render state (Stage3D is a state machine) ---
  int live;                        // S3D_LIVE_*, or an index into progs[]
  // --- native shader channel (Context3DNative) ---
  // A native program IS an ordinary S3DProg: s3d_compile keys and caches it exactly
  // like an AGAL program, and s3d_select_pso builds its pipeline from the same draw
  // state. These fields carry the part AGAL's fixed register file used to give for
  // free -- where each NAMED uniform sits inside the implicit `$Globals` cbuffer,
  // plus the staged copy of that block per stage.
  int nativeMode;
  int nativeMipLevel;               // E-G2: mip level of the bound native colour target set
  int nativeNColor;                 // colour attachments the live native target set has bound
  int nativeProgNColor;             // colour attachments the live native program writes
  S3DTexture* nativeColors[8];      // the bound set; [0] is what s3d_set_render_target also gets
  S3DTexture* nativeDepth;          // the caller's depth attachment, NULL = private D24S8 / none
  // The LIVE native program's cached reflection (named slots, D3DReflect's
  // `$Globals` layout per stage, the blocks it declares). NULL when no native
  // program has been used on this context.
  S3DNativeProg* nr;
  unsigned char nstage[2][S3D_CB_REGION];  // CPU staging of each stage's `$Globals`
  // ---- explicit uniform blocks (b8..b15 per stage) ----
  UINT blockOff[2][S3D_MAX_BLOCKS];        // region holding the CURRENT draw's payload
  int blockSet[2][S3D_MAX_BLOCKS];         // uploaded for this frame, for THIS program
  void* blockProg[2][S3D_MAX_BLOCKS];      // which program the upload was made for
  ID3D12Resource* bcBuf[S3D_FRAMES_IN_FLIGHT];
  void* bcMap[S3D_FRAMES_IN_FLIGHT];
  UINT bcSlotBytes[S3D_FRAMES_IN_FLIGHT];
  UINT bcCur;                              // bump cursor into bcBuf (per frame)
  ID3D12Resource* zeroBuf;                 // bound for a declared block nothing uploaded
  // ---- compute channel (M43) ----
  ID3D12RootSignature* computeRootSig;
  S3DTexture* uavDummy;                    // 1x1 rgba32f UAV target for unused table slots
  S3DCProg cprogs[S3D_MAX_CPROGS];
  int ncprogs;
  int computeLive;                         // index into cprogs, -1 = none
  int typedUavLoad;                        // D3D12_OPTIONS.TypedUAVLoadAdditionalFormats
  unsigned char cstage[S3D_CB_REGION];     // CPU staging of the compute `$Globals`
  S3DTexture* computeTex[S3D_MAX_CIMG];    // bound storage images by u-slot
  S3DStorageBuf computeBuf[S3D_MAX_CSBUF]; // bound read-only storage buffers by t-slot
  int computeBufUsed[S3D_MAX_CSBUF];
  unsigned long cprogstamp;
  S3DProg progs[S3D_MAX_PROGRAMS];
  int nprogs;
  S3DProg keyless;
  S3DStageCacheEntry stageCache[S3D_STAGE_CACHE];
  int stageCacheN;                 // entries used (append-only, cleared by s3d_destroy)
  unsigned long progstamp;
  S3DTexture* boundRT;             // render target currently bound on the list
  S3DTexture* boundRTs[8];         // MRT：本 batch 绑定的全部 color attachment
  int boundN;
  int boundMips[8];                  // mip level each boundRTs[i] entry was bound at
  int boundMip;                    // mip of the current bound target set
  int boundDs;                     // whether a DSV is bound with it

  S3DStream streams[S3D_MAX_STREAMS];
  int numStreams;
  ID3D12Resource* indexBuffer;
  int numIndices;
  int indexBytes;
  int indexUb;                     // which pooled buffer owns indexBuffer
  S3DVBEntry* vbc;                 // persistent stream cache (s3d_bind_vertex_words)
  S3DIBEntry* ibc;                 // persistent index cache (s3d_bind_index_words)
  S3DUploadBuf ubuf[S3D_UBUF_MAX];
  int nubuf;                       // entries ever handed out (a freed one keeps its slot)
  ID3D12Resource* vcBuf[S3D_FRAMES_IN_FLIGHT];
  ID3D12Resource* fcBuf[S3D_FRAMES_IN_FLIGHT];
  void* vcMap[S3D_FRAMES_IN_FLIGHT];
  void* fcMap[S3D_FRAMES_IN_FLIGHT];
  UINT vcBytes, fcBytes;           // slot sizes (256-aligned, grown on demand)
  UINT cbOffV, cbOffF;             // region of the CURRENT draw inside vcBuf/fcBuf
  UINT cbCurV, cbCurF;             // bump cursor into vcBuf/fcBuf (per batch)
  S3DTexture* textures[S3D_MAX_TEX];
  // Native channel: one texture + sampler state PER STAGE. The shared table above
  // is Stage3D's texture-unit model and stays for the AGAL arm.
  S3DTexture* nativeTex[2][S3D_MAX_TEX];
  int nativeSmpFilter[2][S3D_MAX_TEX];
  int nativeSmpWrap[2][S3D_MAX_TEX];
  int nativeSmpMip[2][S3D_MAX_TEX];
  int nativeSmpSet[2][S3D_MAX_TEX];

  float clearR, clearG, clearB, clearA;
  float clearDepthValue;
  unsigned int clearStencilValue;
  const char* blendSource;
  const char* blendDest;
  int instanceCount;
  int clearPending, clearColor, clearDepth, clearStencil;
  int depthWrite;
  const char* depthCompare;
  const char* cullMode;
  const char* stencilFace;
  const char* stencilCompare;
  const char* stencilBothPass;
  const char* stencilDepthFail;
  const char* stencilDepthPassStencilFail;
  unsigned int stencilRef, stencilReadMask, stencilWriteMask;
  int scissorOn, scissorX, scissorY, scissorW, scissorH;
  int colorMaskR, colorMaskG, colorMaskB, colorMaskA;
  int samplerFilter[S3D_MAX_TEX];
  int samplerWrap[S3D_MAX_TEX];
  int samplerMip[S3D_MAX_TEX];
  int samplerStateSet[S3D_MAX_TEX];
  int texHasMips[S3D_MAX_TEX];
  // Descriptor-block reuse for the per-draw texture/sampler tables: a draw whose
  // bindings equal the previous draw's re-issues no descriptors.
  unsigned long long lastDescKey;
  D3D12_GPU_DESCRIPTOR_HANDLE lastSrvTable;
  D3D12_GPU_DESCRIPTOR_HANDLE lastSmpTable;
  unsigned long long lastNativeDescKey;
  D3D12_GPU_DESCRIPTOR_HANDLE lastNativeSrv[2];
  D3D12_GPU_DESCRIPTOR_HANDLE lastNativeSmp[2];

  ID3D12Resource* rbBuf;           // readback staging (grown on demand)
  UINT rbBytes, rbRowPitch;

  S3DRelease rel[S3D_RELEASE_QUEUE];
  int nrel;

  long statDraws, statFrames, statCompiles, statPsos;
  double statT0;
} S3DContext;

// Defined with the upload pool far below; s3d_batch_end / s3d_run_immediate need it
// to tie a frame's uploaded buffers to the submission that first references them.
static void s3d_stamp_uploads(S3DContext* c, uint64_t v);

static S3DContext* s3d_live[S3D_MAX_CTX];
static int s3d_live_n = 0;

static void s3d_register_ctx(S3DContext* c) {
  if (s3d_live_n < S3D_MAX_CTX) s3d_live[s3d_live_n++] = c;
}
static void s3d_unregister_ctx(S3DContext* c) {
  for (int i = 0; i < s3d_live_n; i++)
    if (s3d_live[i] == c) { s3d_live[i] = s3d_live[--s3d_live_n]; return; }
}
// Drop every BORROWED binding of `t`: a destroyed texture left in a sampler slot or
// as the render override would crash the next draw (an immediate device-removed,
// not a soft failure). Same rule as stage3d_glue.mm's s3d_unbind_texture_everywhere.
static void s3d_unbind_texture_everywhere(S3DTexture* t) {
  if (t == NULL) return;
  for (int k = 0; k < s3d_live_n; k++) {
    S3DContext* c = s3d_live[k];
    for (int i = 0; i < S3D_MAX_TEX; i++) {
      if (c->textures[i] == t) { c->textures[i] = NULL; c->texHasMips[i] = 0; }
      // Context3DNative stage bindings are separate from the AGAL c->textures[]
      // vector: disposing a native-sampled texture must clear both or the next
      // native draw dereferences freed S3DTexture in s3d_write_srv/CreateShaderResourceView.
      for (int st = 0; st < 2; st++) if (c->nativeTex[st][i] == t) c->nativeTex[st][i] = NULL;
    }
    for (int i = 0; i < S3D_MAX_CIMG; i++) if (c->computeTex[i] == t) c->computeTex[i] = NULL;
    if (c->renderOverride == t) c->renderOverride = NULL;
    if (c->boundRT == t) c->boundRT = NULL;
    for (int i = 0; i < 4; i++) {
      if (c->rtSlots[i] == t) c->rtSlots[i] = NULL;
      if (c->rtDepths[i] == t) c->rtDepths[i] = NULL;
    }
    for (int i = 0; i < 8; i++) {
      if (c->nativeColors[i] == t) c->nativeColors[i] = NULL;
      if (c->boundRTs[i] == t) c->boundRTs[i] = NULL;
    }
    if (c->nativeDepth == t) c->nativeDepth = NULL;
    if (c->depth == t) c->depth = NULL;
    if (c->rtDepth == t) c->rtDepth = NULL;
    if (c->target == t) c->target = NULL;
  }
}

// ---- small helpers ---------------------------------------------------------
static void s3d_key_str(char* dst, size_t cap, const char* s) {
  if (s == NULL) { dst[0] = '\0'; return; }
  size_t n = strlen(s);
  if (n >= cap) n = cap - 1;
  memcpy(dst, s, n);
  dst[n] = '\0';
}
static int s3d_streq(const char* a, const char* b) {
  if (a == b) return 1;
  if (a == NULL || b == NULL) return 0;
  return strcmp(a, b) == 0;
}
static UINT s3d_align256(UINT n) { return (n + 255u) & ~255u; }
// Stage3D's clip space and D3D12's NDC are both Y-up and Z 0..1 (the AS3
// projection matrix already carries the screen flip), so no shader flip is applied
// -- matching stage3d_glue.mm, which likewise does none for MSL (only the GLSL ES
// target flips gl_Position.y). Front faces are therefore CLOCKWISE, exactly what
// MTLWindingClockwise declares on the Metal side.
static D3D12_RASTERIZER_DESC s3d_raster_desc(const char* cullMode) {
  D3D12_RASTERIZER_DESC r = {};
  r.FillMode = D3D12_FILL_MODE_SOLID;
  if (cullMode != NULL && strcmp(cullMode, "back") == 0) r.CullMode = D3D12_CULL_MODE_BACK;
  else if (cullMode != NULL && strcmp(cullMode, "front") == 0) r.CullMode = D3D12_CULL_MODE_FRONT;
  else r.CullMode = D3D12_CULL_MODE_NONE;   // "frontAndBack" = do not cull
  r.FrontCounterClockwise = FALSE;
  r.DepthBias = D3D12_DEFAULT_DEPTH_BIAS;
  r.DepthBiasClamp = D3D12_DEFAULT_DEPTH_BIAS_CLAMP;
  r.SlopeScaledDepthBias = D3D12_DEFAULT_SLOPE_SCALED_DEPTH_BIAS;
  r.DepthClipEnable = TRUE;
  // NOTE: unlike D3D11 there is no ScissorEnable field -- a D3D12 rasterizer ALWAYS
  // honours the scissor rect. Stage3D's setScissorRectangle is per-draw state, so a
  // disabled scissor is expressed as a full-target rect at draw time instead (which
  // is exactly what "no scissor" means).
  r.MultisampleEnable = FALSE;
  r.AntialiasedLineEnable = FALSE;
  return r;
}

static void s3d_defer_release(S3DContext* c, IUnknown* o) {
  if (o == NULL) return;
  if (s3d_env("ASC_S3D_LIFE")) fprintf(stderr, "s3d(life) defer %p fence=%llu\n", (void*)o, (unsigned long long)c->fenceNext);
  if (c->fence == NULL) { o->Release(); return; }
  if (c->nrel >= S3D_RELEASE_QUEUE) {
    // Bounded. Draining here is safe: everything still pending simply stays
    // referenced by the GPU, and the queue only fills for an app that replaces
    // hundreds of resources between two frames.
    const uint64_t done = c->fence->GetCompletedValue();
    int w = 0;
    for (int i = 0; i < c->nrel; i++) {
      // fence 0 = parked on the open batch (see s3d_defer_release); not releasable yet.
      if (c->rel[i].fence != 0 && c->rel[i].fence <= done) { c->rel[i].obj->Release(); }
      else c->rel[w++] = c->rel[i];
    }
    c->nrel = w;
    if (c->nrel >= S3D_RELEASE_QUEUE) { o->Release(); return; }
  }
  c->rel[c->nrel].obj = o;
  // A resource disposed WHILE A BATCH IS STILL BEING RECORDED may already be bound by
  // that batch's earlier draws, and its submission has not happened yet -- so the last
  // signalled value (fenceNext) says nothing about it. Such an entry is parked on fence
  // 0, meaning "tie me to the next submission", and s3d_batch_end stamps it with the
  // value that submission signs. Releasing it on fenceNext instead let the GPU sample
  // memory D3D12 had already handed to the NEXT texture: measured on the Starling demo
  // (device removed + a text quad showing another text's pixels after a scene switch,
  // where 171 of 171 releases happened with a batch still open).
  c->rel[c->nrel].fence = c->listOpen ? 0 : c->fenceNext;
  c->nrel++;
}
static void s3d_drain_releases(S3DContext* c) {
  if (c->fence == NULL) return;
  const uint64_t done = c->fence->GetCompletedValue();
  int w = 0;
  for (int i = 0; i < c->nrel; i++) {
    // fence 0 = parked on the open batch (see s3d_defer_release); not releasable yet.
    if (c->rel[i].fence != 0 && c->rel[i].fence <= done) { c->rel[i].obj->Release(); }
    else c->rel[w++] = c->rel[i];
  }
  c->nrel = w;
}

// ---- wait / submit ---------------------------------------------------------

// Block until every submitted command list has completed. Used by the paths that
// READ a GPU resource on the CPU (readback), by the uploads that overwrite a
// resource an in-flight batch may still sample, and by teardown/resize.
static void s3d_wait_idle(S3DContext* c) {
  if (c->queue == NULL || c->fence == NULL) return;
  const uint64_t v = ++c->fenceNext;
  if (FAILED(c->queue->Signal(c->fence, v))) return;
  if (c->fence->GetCompletedValue() < v) {
    if (SUCCEEDED(c->fence->SetEventOnCompletion(v, c->fenceEvent)))
      WaitForSingleObjectEx(c->fenceEvent, INFINITE, FALSE);
  }
  s3d_drain_releases(c);
}

// Wait for the frame slot that is about to be reused. Called both when a batch
// takes the slot's allocator and when the CPU overwrites the slot's constant
// buffer -- the latter happens BEFORE the batch opens (the generated C uploads
// constants between the state setters and drawTriangles), so the wait cannot be
// left to batch begin alone or the GPU could still be reading the CB.
static void s3d_wait_slot(S3DContext* c, int slot) {
  if (c->fence == NULL || slot < 0 || slot >= S3D_FRAMES_IN_FLIGHT) return;
  if (c->fenceValues[slot] != 0 && c->fence->GetCompletedValue() < c->fenceValues[slot]) {
    if (SUCCEEDED(c->fence->SetEventOnCompletion(c->fenceValues[slot], c->fenceEvent)))
      WaitForSingleObjectEx(c->fenceEvent, INFINITE, FALSE);
  }
}

// Open the batch: take the next frame slot, wait for its previous submission,
// reset its allocator and start recording. Called by the first draw of a batch.
static int s3d_batch_begin(S3DContext* c) {
  if (c->listOpen) return 1;
  if (c->list == NULL || c->device == NULL || c->queue == NULL || c->alloc[c->slot] == NULL) return 0;
  s3d_drain_releases(c);
  const int idx = c->slot;
  s3d_wait_slot(c, idx);
  if (FAILED(c->alloc[idx]->Reset())) return 0;
  if (FAILED(c->list->Reset(c->alloc[idx], NULL))) return 0;
  c->srvSlotBase = (UINT)idx * S3D_DESCS_PER_FRAME;
  c->srvCursor = c->srvSlotBase;
  c->lastSrvTable.ptr = 0;
  c->lastSmpTable.ptr = 0;
  c->lastDescKey = 0;
  // Native SRV/sampler tables cache GPU descriptor handles pointing into THIS
  // batch's descriptor ring slice (srvCursor resets to srvSlotBase per batch).
  // Keeping them across batches reused a stale block that later batches (or
  // compute/mipgen s3d_srv_block_n calls) could overwrite later, handing this
  // batch another draw's SRVs. Rebind from current nativeTex once per batch.
  c->lastNativeDescKey = 0;
  c->lastNativeSrv[0].ptr = 0;
  c->lastNativeSrv[1].ptr = 0;
  c->lastNativeSmp[0].ptr = 0;
  c->lastNativeSmp[1].ptr = 0;
  c->boundRT = NULL;
  c->boundN = 0;
  c->boundMip = 0;
  for (int i = 0; i < 8; i++) { c->boundRTs[i] = NULL; c->boundMips[i] = 0; }
  c->boundDs = -1;
  c->listOpen = 1;
  c->statFrames++;
  if (c->statT0 == 0.0) c->statT0 = s3d_now_ms();
  return 1;
}

// Close, submit and (optionally) wait. The render target is left in
// PIXEL_SHADER_RESOURCE -- the invariant sk_gpu_draw_texture relies on.
// Adjacent command lists on one D3D12 direct queue can overlap GPU execution on
// some drivers (measured on NVIDIA Ada: 0x887a0006 DEVICE_HUNG with DRED
// PageFaultVA=0 once a long native-only Stage3D batch shares g_queue with Skia
// composite lists without the classic AGAL pass splitting batches mid-frame).
// Keep at most ONE uncompleted submission from Stage3D on the shared queue:
// s3d_pace_before_submit waits for the previous submission's fence, and
// s3d_pace_after_submit signals the new one AFTER ExecuteCommandLists. Waiting
// on the PREVIOUS submission lets the GPU execute while the CPU records, avoiding
// a per-frame full pipeline drain. The 2000 ms bound prevents deadlock on device loss.
static ID3D12Fence* s_s3d_pace_fence = NULL;
static HANDLE s_s3d_pace_event = NULL;
static ID3D12Device* s_s3d_pace_dev = NULL;
static UINT64 s_s3d_pace_last_sig = 0;
static UINT64 s_s3d_pace_unwaited = 0;

static void s3d_pace_before_submit(S3DContext* c) {
  if (c->queue == NULL || c->device == NULL) return;
  if (s_s3d_pace_dev != c->device) {
    if (s_s3d_pace_event != NULL) { CloseHandle(s_s3d_pace_event); s_s3d_pace_event = NULL; }
    if (s_s3d_pace_fence != NULL) { s_s3d_pace_fence->Release(); s_s3d_pace_fence = NULL; }
    s_s3d_pace_dev = c->device;
    s_s3d_pace_last_sig = 0;
    s_s3d_pace_unwaited = 0;
  }
  if (s_s3d_pace_fence == NULL) {
    ID3D12Fence* f = NULL;
    if (FAILED(c->device->CreateFence(0, D3D12_FENCE_FLAG_NONE, __uuidof(ID3D12Fence), (void**)&f)) || f == NULL) return;
    s_s3d_pace_event = CreateEventA(NULL, FALSE, FALSE, NULL);
    if (s_s3d_pace_event == NULL) { f->Release(); return; }
    s_s3d_pace_fence = f;
  }
  if (s_s3d_pace_unwaited != 0 && s_s3d_pace_fence->GetCompletedValue() < s_s3d_pace_unwaited) {
    if (SUCCEEDED(s_s3d_pace_fence->SetEventOnCompletion(s_s3d_pace_unwaited, s_s3d_pace_event)))
      WaitForSingleObjectEx(s_s3d_pace_event, 2000, FALSE);
  }
}

static void s3d_pace_after_submit(S3DContext* c) {
  if (s_s3d_pace_fence == NULL || c->queue == NULL) return;
  c->queue->Signal(s_s3d_pace_fence, ++s_s3d_pace_last_sig);
  s_s3d_pace_unwaited = s_s3d_pace_last_sig;
}

static void s3d_batch_end(S3DContext* c, int wait) {
  if (!c->listOpen) { if (wait) s3d_wait_idle(c); return; }
  // Restore each colour attachment mip subresource back to PSR (E-G2).
  for (int i = 0; i < c->boundN; i++) {
    S3DTexture* bt = c->boundRTs[i];
    if (bt != NULL) {
      const int bm = c->boundMips[i];
      if (bm >= 0 && bm < 32 && bt->mipState[bm] == D3D12_RESOURCE_STATE_RENDER_TARGET) {
        D3D12_RESOURCE_BARRIER b = {};
        b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
        b.Transition.pResource = bt->res;
        b.Transition.Subresource = (UINT)bm;
        b.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
        b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
        c->list->ResourceBarrier(1, &b);
        bt->mipState[bm] = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
      }
      bt->state = bt->mipState[0];
    }
    c->boundRTs[i] = NULL;
    c->boundMips[i] = 0;
  }
  c->boundN = 0;
  c->boundMip = 0;
  c->boundRT = NULL;
  const int idx = c->slot;
  c->listOpen = 0;
  c->boundRT = NULL;
  c->boundDs = -1;
  // Constant regions are handed out from the start of the slot's buffer, and this
  // is where that start is established -- NOT in batch_begin: the FIRST draw of a
  // frame uploads its constants before anything opens the batch, so a reset there
  // discards the region that upload just wrote and leaves the frame's first two
  // draws sharing one region (measured in the per-draw dump: cbV=0 on BOTH draw 0
  // and draw 1, so draw 0 rendered with draw 1's matrix). The wait in
  // s3d_batch_begin is what makes it safe to overwrite the regions the GPU read
  // from this slot's previous frame.
  c->cbCurV = c->cbCurF = 0;
  c->cbOffV = c->cbOffF = 0;
  // Block regions are handed out the same way, and the "uploaded" flags die with the
  // frame: an offset from the previous frame now holds whatever the bump cursor handed
  // out since, so reusing it would bind a stranger's bytes instead of zeros.
  c->bcCur = 0;
  memset(c->blockSet, 0, sizeof c->blockSet);
  if (FAILED(c->list->Close())) return;
  ID3D12CommandList* lists[1] = { (ID3D12CommandList*)c->list };
  s3d_pace_before_submit(c);
  c->queue->ExecuteCommandLists(1, lists);
  s3d_pace_after_submit(c);
  const uint64_t v = ++c->fenceNext;
  c->queue->Signal(c->fence, v);
  c->fenceValues[idx] = v;
  // Stamp the entries parked by s3d_defer_release: they were disposed while THIS batch
  // was being recorded, so this submission is the first fence that can prove the GPU is
  // finished with them.
  for (int i = 0; i < c->nrel; i++) if (c->rel[i].fence == 0) c->rel[i].fence = v;
  // ... and the same submission is what makes this frame's pooled upload buffers
  // reclaimable (s3d_acquire_upload refuses any buffer the GPU may still read).
  s3d_stamp_uploads(c, v);
  // The next batch gets the next slot. Only the LAST batch of a frame is submitted
  // before the composite, so the target's final state is PIXEL_SHADER_RESOURCE
  // whichever batch wrote it.
  c->slot = (idx + 1) % S3D_FRAMES_IN_FLIGHT;
  if (wait) s3d_wait_idle(c);
  if (s3d_env("ASC_S3D_STATS") && c->statT0 != 0.0 && (c->statFrames % 600) == 0) {
    const double el = (s3d_now_ms() - c->statT0) / 1000.0;
    fprintf(stderr, "s3d_stats(d3d): %.1fs %ld frames (%.1f fps) %ld draws %ld pso %ld compiles\n",
            el, c->statFrames, el > 0.0 ? (double)c->statFrames / el : 0.0,
            c->statDraws, c->statPsos, c->statCompiles);
    fflush(stderr);
  }
}

// Run the immediate list (not the frame batch) and block: texture uploads and
// readbacks both need a settled GPU, and both use this path.
static int s3d_run_immediate(S3DContext* c) {
  if (FAILED(c->upList->Close())) return 0;
  ID3D12CommandList* lists[1] = { (ID3D12CommandList*)c->upList };
  c->queue->ExecuteCommandLists(1, lists);
  s3d_wait_idle(c);
  // The immediate list is not what reads a vertex/index upload, but it IS a submit:
  // stamping here keeps the pool's bookkeeping in step when an upload happens with no
  // batch open (s3d_wait_idle just signalled c->fenceNext).
  if (c->fence != NULL) s3d_stamp_uploads(c, c->fenceNext);
  return 1;
}

// ---- descriptor heaps ------------------------------------------------------

static int s3d_make_heaps(S3DContext* c) {
  D3D12_DESCRIPTOR_HEAP_DESC h = {};
  h.Type = D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV;
  h.NumDescriptors = S3D_DESCS_PER_FRAME * S3D_FRAMES_IN_FLIGHT;
  h.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE;
  HRESULT hr = c->device->CreateDescriptorHeap(&h, __uuidof(ID3D12DescriptorHeap), (void**)&c->srvHeap);
  if (FAILED(hr)) return s3d_init_fail("CreateDescriptorHeap(CBV_SRV_UAV)", hr);
  h.Type = D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER;
  h.NumDescriptors = S3D_MAX_SMPLCFG * 2 * S3D_MAX_TEX;
  hr = c->device->CreateDescriptorHeap(&h, __uuidof(ID3D12DescriptorHeap), (void**)&c->smpHeap);
  if (FAILED(hr)) return s3d_init_fail("CreateDescriptorHeap(SAMPLER)", hr);
  h.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
  h.NumDescriptors = S3D_MAX_RTV;
  h.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_NONE;
  hr = c->device->CreateDescriptorHeap(&h, __uuidof(ID3D12DescriptorHeap), (void**)&c->rtvHeap);
  if (FAILED(hr)) return s3d_init_fail("CreateDescriptorHeap(RTV)", hr);
  h.Type = D3D12_DESCRIPTOR_HEAP_TYPE_DSV;
  h.NumDescriptors = S3D_MAX_DSV;
  hr = c->device->CreateDescriptorHeap(&h, __uuidof(ID3D12DescriptorHeap), (void**)&c->dsvHeap);
  if (FAILED(hr)) return s3d_init_fail("CreateDescriptorHeap(DSV)", hr);
  c->srvInc = c->device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
  c->smpInc = c->device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER);
  c->rtvInc = c->device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_RTV);
  c->dsvInc = c->device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_DSV);
  return 1;
}
static int s3d_take_rtv(S3DContext* c) {
  for (int i = 0; i < S3D_MAX_RTV; i++) if (!c->rtvUsed[i]) { c->rtvUsed[i] = 1; return i; }
  return -1;
}
static int s3d_take_dsv(S3DContext* c) {
  for (int i = 0; i < S3D_MAX_DSV; i++) if (!c->dsvUsed[i]) { c->dsvUsed[i] = 1; return i; }
  return -1;
}
static void s3d_release_rtv(S3DContext* c, int i) { if (i >= 0 && i < S3D_MAX_RTV) c->rtvUsed[i] = 0; }
static void s3d_release_dsv(S3DContext* c, int i) { if (i >= 0 && i < S3D_MAX_DSV) c->dsvUsed[i] = 0; }
static D3D12_CPU_DESCRIPTOR_HANDLE s3d_rtv_cpu(S3DContext* c, int slot) {
  D3D12_CPU_DESCRIPTOR_HANDLE h = c->rtvHeap->GetCPUDescriptorHandleForHeapStart();
  h.ptr += (SIZE_T)slot * c->rtvInc;
  return h;
}
// E-G2: RTV slot for (texture, mip), cached per texture so switching a mip chain's
// levels every frame allocates zero descriptors after the first pass per level.
// Returns -1 when mip is outside the resource's allocated chain or pool is full.
static int s3d_rtv_for_mip(S3DContext* c, S3DTexture* t, int mip) {
  if (t == NULL || c == NULL) return -1;
  if (mip <= 0) return t->rtvSlot;
  if (mip >= t->mips || mip >= 32) return -1;
  if (t->mipRtv[mip] < 0) {
    int slot = s3d_take_rtv(c);
    if (slot < 0) return -1;
    D3D12_RENDER_TARGET_VIEW_DESC rd = {};
    rd.Format = t->format;
    rd.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2D;
    rd.Texture2D.MipSlice = (UINT)mip;
    rd.Texture2D.PlaneSlice = 0;
    c->device->CreateRenderTargetView(t->res, &rd, s3d_rtv_cpu(c, slot));
    t->mipRtv[mip] = slot;
  }
  return t->mipRtv[mip];
}
static D3D12_CPU_DESCRIPTOR_HANDLE s3d_dsv_cpu(S3DContext* c, int slot) {
  D3D12_CPU_DESCRIPTOR_HANDLE h = c->dsvHeap->GetCPUDescriptorHandleForHeapStart();
  h.ptr += (SIZE_T)slot * c->dsvInc;
  return h;
}

// ---- root signature --------------------------------------------------------

static int s3d_make_root_sig(S3DContext* c) {
  D3D12_DESCRIPTOR_RANGE ranges[2] = {};
  ranges[0].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
  ranges[0].NumDescriptors = S3D_MAX_TEX;
  ranges[0].BaseShaderRegister = 0;
  ranges[0].RegisterSpace = 0;
  ranges[0].OffsetInDescriptorsFromTableStart = 0;
  ranges[1].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SAMPLER;
  ranges[1].NumDescriptors = S3D_MAX_TEX;
  ranges[1].BaseShaderRegister = 0;
  ranges[1].RegisterSpace = 0;
  ranges[1].OffsetInDescriptorsFromTableStart = 0;

  D3D12_ROOT_PARAMETER p[4 + 2 * S3D_MAX_BLOCKS + 2] = {};
  // The translator emits `cbuffer VCBuf : register(b0)` in the vertex stage and
  // `cbuffer FCBuf : register(b0)` in the fragment stage: the SAME register b0 on
  // both, which D3D12 accepts only because the two parameters declare disjoint
  // shader visibility.
  p[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
  p[0].Descriptor.ShaderRegister = 0;
  p[0].Descriptor.RegisterSpace = 0;
  p[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_VERTEX;
  p[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
  p[1].Descriptor.ShaderRegister = 0;
  p[1].Descriptor.RegisterSpace = 0;
  p[1].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
  p[2].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
  p[2].DescriptorTable.NumDescriptorRanges = 1;
  p[2].DescriptorTable.pDescriptorRanges = &ranges[0];
  // One SRV table per stage. AGAL4's vertex texture fetch ('tld') samples
  // register(tN) from the vertex shader, so the vertex table has to be
  // VERTEX-visible; a VERTEX-only range may not overlap an ALL-visible one on the
  // same register, so there is no ALL table. The AGAL arm binds the same block to
  // both stages, which is Stage3D's shared index space, while the native channel
  // binds two different blocks -- a vertex t0 and a fragment t0 are different
  // textures there (Context3DNative.setSamplerStateAtStage).
  p[2].ShaderVisibility = D3D12_SHADER_VISIBILITY_VERTEX;
  p[3].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
  p[3].DescriptorTable.NumDescriptorRanges = 1;
  p[3].DescriptorTable.pDescriptorRanges = &ranges[0];
  p[3].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

  // Explicit uniform blocks: one root CBV per register per stage, appended AFTER the
  // four parameters the AGAL/native loose-uniform path uses so their indices (0..3)
  // never move. The two stages get disjoint visibility for the same reason b0 does:
  // HLSL declares the same register in both stages and D3D12 accepts that only because
  // the two parameters do not overlap.
  for (int i = 0; i < S3D_MAX_BLOCKS; i++) {
    D3D12_ROOT_PARAMETER* pv = &p[4 + i];
    pv->ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
    pv->Descriptor.ShaderRegister = S3D_BLOCK_REG_BASE + i;
    pv->Descriptor.RegisterSpace = 0;
    pv->ShaderVisibility = D3D12_SHADER_VISIBILITY_VERTEX;
    D3D12_ROOT_PARAMETER* pf = &p[4 + S3D_MAX_BLOCKS + i];
    pf->ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
    pf->Descriptor.ShaderRegister = S3D_BLOCK_REG_BASE + i;
    pf->Descriptor.RegisterSpace = 0;
    pf->ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
  }

  // Sampler tables, one per stage, appended after the block CBVs so the four
  // parameters the AGAL/loose-uniform path uses and the block registers never move.
  D3D12_DESCRIPTOR_RANGE sranges[2] = {};
  for (int k = 0; k < 2; k++) {
    sranges[k].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SAMPLER;
    sranges[k].NumDescriptors = S3D_MAX_TEX;
    sranges[k].BaseShaderRegister = 0;
    sranges[k].RegisterSpace = 0;
    sranges[k].OffsetInDescriptorsFromTableStart = 0;
    D3D12_ROOT_PARAMETER* pn = &p[S3D_ROOT_SMP_VS + k];
    pn->ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    pn->DescriptorTable.NumDescriptorRanges = 1;
    pn->DescriptorTable.pDescriptorRanges = &sranges[k];
    pn->ShaderVisibility = (k == 0) ? D3D12_SHADER_VISIBILITY_VERTEX
                                    : D3D12_SHADER_VISIBILITY_PIXEL;
  }

  D3D12_ROOT_SIGNATURE_DESC d = {};
  d.NumParameters = 4 + 2 * S3D_MAX_BLOCKS + 2;
  d.pParameters = p;
  d.Flags = D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT;

  ID3DBlob* blob = NULL;
  ID3DBlob* err = NULL;
  HRESULT hr = D3D12SerializeRootSignature(&d, D3D_ROOT_SIGNATURE_VERSION_1, &blob, &err);
  if (FAILED(hr) || blob == NULL) {
    fprintf(stderr, "stage3d_d3d: SerializeRootSignature failed: %s\n",
            err ? (const char*)err->GetBufferPointer() : "(no message)");
    if (err) err->Release();
    return 0;
  }
  hr = c->device->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(),
                                      __uuidof(ID3D12RootSignature), (void**)&c->rootSig);
  blob->Release();
  if (err) err->Release();
  if (FAILED(hr)) {
    fprintf(stderr, "stage3d_d3d: CreateRootSignature failed: 0x%08lx\n", (unsigned long)hr);
    return 0;
  }
  return 1;
}

// ---- compute root signature (M43) ------------------------------------------
// Three root parameters, in this order:
//   [0] CBV b0    -- the compute program's `$Globals` (the shim emits loose uniforms
//                    there, exactly as it does for a vertex/fragment program)
//   [1] UAV table -- typed storage images u0..u3. MUST be a descriptor table: D3D12
//                    allows root descriptors for buffers only, never typed UAVs.
//   [2] SRV table -- read-only ByteAddressBuffers t0..t3
// FLAG_NONE (no input assembler). A compute PSO built against this signature cannot
// be set on the graphics path and vice versa -- that separation is the point.
static int s3d_make_compute_root_sig(S3DContext* c) {
  D3D12_DESCRIPTOR_RANGE rng[2] = {};
  rng[0].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_UAV;
  rng[0].NumDescriptors = S3D_MAX_CIMG;
  rng[0].BaseShaderRegister = 0;      // u0
  rng[0].RegisterSpace = 0;
  rng[0].OffsetInDescriptorsFromTableStart = 0;
  rng[1].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
  rng[1].NumDescriptors = S3D_MAX_CSBUF;
  rng[1].BaseShaderRegister = 0;      // t0
  rng[1].RegisterSpace = 0;
  rng[1].OffsetInDescriptorsFromTableStart = 0;

  D3D12_ROOT_PARAMETER p[3] = {};
  p[S3D_CROOT_CB].ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
  p[S3D_CROOT_CB].Descriptor.ShaderRegister = 0;   // b0
  p[S3D_CROOT_CB].Descriptor.RegisterSpace = 0;
  p[S3D_CROOT_CB].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;
  p[S3D_CROOT_UAV].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
  p[S3D_CROOT_UAV].DescriptorTable.NumDescriptorRanges = 1;
  p[S3D_CROOT_UAV].DescriptorTable.pDescriptorRanges = &rng[0];
  p[S3D_CROOT_UAV].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;
  p[S3D_CROOT_SRV].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
  p[S3D_CROOT_SRV].DescriptorTable.NumDescriptorRanges = 1;
  p[S3D_CROOT_SRV].DescriptorTable.pDescriptorRanges = &rng[1];
  p[S3D_CROOT_SRV].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;

  D3D12_ROOT_SIGNATURE_DESC d = {};
  d.NumParameters = 3;
  d.pParameters = p;
  d.Flags = D3D12_ROOT_SIGNATURE_FLAG_NONE;

  ID3DBlob* blob = NULL;
  ID3DBlob* err = NULL;
  HRESULT hr = D3D12SerializeRootSignature(&d, D3D_ROOT_SIGNATURE_VERSION_1, &blob, &err);
  if (FAILED(hr) || blob == NULL) {
    fprintf(stderr, "stage3d_d3d: SerializeRootSignature(compute) failed: %s\n",
            err ? (const char*)err->GetBufferPointer() : "(no message)");
    if (err) err->Release();
    return 0;
  }
  hr = c->device->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(),
                                      __uuidof(ID3D12RootSignature), (void**)&c->computeRootSig);
  blob->Release();
  if (err) err->Release();
  if (FAILED(hr)) {
    fprintf(stderr, "stage3d_d3d: CreateRootSignature(compute) failed: 0x%08lx\n", (unsigned long)hr);
    return 0;
  }
  // Reading a typed UAV (imageLoad on rgba32f) needs this optional feature; writing
  // does not. Queried once here so a read-capable kernel can say so up front instead
  // of reading zeros on an old device.
  D3D12_FEATURE_DATA_D3D12_OPTIONS opts = {};
  c->typedUavLoad = SUCCEEDED(c->device->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS, &opts, sizeof opts))
                        && opts.TypedUAVLoadAdditionalFormats;
  return 1;
}

// ---- textures --------------------------------------------------------------

// `forced` overrides the historic two-format choice (BGRA8 / RGBA16F / D24S8): the
// native channel can ask for any DXGI format (a float FFT atlas, R32F, R8...), and
// the format is part of the RESOURCE descriptor, so it cannot be changed later.
// DXGI_FORMAT_UNKNOWN keeps every pre-existing caller's behaviour.
static S3DTexture* s3d_make_texture_fmt(S3DContext* c, int w, int h, int mips, int faces,
                                        int isRT, int isDepth, int fmtHalf,
                                        DXGI_FORMAT forced, int uav) {
  if (w <= 0 || h <= 0) return NULL;
  if (mips < 1) mips = 1;
  if (faces != 6) faces = 1;
  S3DTexture* t = (S3DTexture*)calloc(1, sizeof(S3DTexture));
  if (t == NULL) return NULL;
  t->width = w;
  t->height = h;
  t->mips = mips;
  t->faces = faces;
  t->owner = c;
  t->rtvSlot = -1;
  t->dsvSlot = -1;
  t->uav = (uav && !isDepth) ? 1 : 0;
  // fmtHalf selects the RGBA16F surface used by Context3DTextureFormat.RGBA_HALF_FLOAT
  // (sampler-only and render-target alike). The format is part of the RESOURCE
  // descriptor -- immutable -- so it cannot be changed after creation; the drawing
  // side picks it up through the PSO key (s3d_select_pso).
  t->format = forced != DXGI_FORMAT_UNKNOWN
                  ? forced
                  : (isDepth ? DXGI_FORMAT_D24_UNORM_S8_UINT
                             : (fmtHalf ? DXGI_FORMAT_R16G16B16A16_FLOAT
                                        : DXGI_FORMAT_B8G8R8A8_UNORM));

  D3D12_RESOURCE_DESC d = {};
  d.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  d.Width = (UINT64)w;
  d.Height = (UINT)h;
  d.DepthOrArraySize = (UINT16)faces;
  d.MipLevels = (UINT16)mips;
  d.Format = t->format;
  d.SampleDesc.Count = 1;
  d.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  d.Flags = isDepth ? D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL
                    : (D3D12_RESOURCE_FLAGS)((isRT ? D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET : 0u)
                       | (t->uav ? D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS : 0u));

  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  D3D12_CLEAR_VALUE cv = {};
  D3D12_CLEAR_VALUE* cvp = NULL;
  if (isDepth) {
    cv.Format = t->format;   // D3D12: the clear value's format must match the resource's
    cv.DepthStencil.Depth = 1.0f;
    cv.DepthStencil.Stencil = 0;
    cvp = &cv;
  } else if (isRT) {
    cv.Format = t->format;
    cvp = &cv;
  }
  // COMMON is the legal "unknown" starting state: the first use of this texture
  // (an upload, or binding it as a render target) transitions it explicitly.
  s3d_tex_state_all(t, D3D12_RESOURCE_STATE_COMMON);
  for (int k = 0; k < 32; k++) t->mipRtv[k] = -1;
  const HRESULT hr = c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &d,
                                                        D3D12_RESOURCE_STATE_COMMON, cvp,
                                                        __uuidof(ID3D12Resource), (void**)&t->res);
  if (FAILED(hr) || t->res == NULL) {
    fprintf(stderr, "stage3d_d3d: CreateCommittedResource(%dx%d, mips=%d, faces=%d) failed: 0x%08lx\n",
            w, h, mips, faces, (unsigned long)hr);
    free(t);
    return NULL;
  }
  if (isRT) {
    D3D12_RENDER_TARGET_VIEW_DESC rd = {};
    rd.Format = t->format;
    rd.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2D;
    rd.Texture2D.MipSlice = 0;
    rd.Texture2D.PlaneSlice = 0;
    t->rtvSlot = s3d_take_rtv(c);
    if (t->rtvSlot < 0) {
      fprintf(stderr, "stage3d_d3d: out of RTV descriptors (%d)\n", S3D_MAX_RTV);
    } else {
      c->device->CreateRenderTargetView(t->res, &rd, s3d_rtv_cpu(c, t->rtvSlot));
      t->isRT = 1;
    }
  }
  if (isDepth) {
    D3D12_DEPTH_STENCIL_VIEW_DESC dd = {};
    dd.Format = t->format;
    dd.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2D;
    dd.Texture2D.MipSlice = 0;
    t->dsvSlot = s3d_take_dsv(c);
    if (t->dsvSlot < 0) {
      fprintf(stderr, "stage3d_d3d: out of DSV descriptors (%d)\n", S3D_MAX_DSV);
    } else {
      c->device->CreateDepthStencilView(t->res, &dd, s3d_dsv_cpu(c, t->dsvSlot));
      t->isDepth = 1;
    }
  }
  return t;
}

// Historic 7-argument form: an 8-bit BGRA surface, which is what every caller
// except the rgbaHalfFloat paths wants.
static S3DTexture* s3d_make_texture(S3DContext* c, int w, int h, int mips, int faces,
                                    int isRT, int isDepth) {
  return s3d_make_texture_fmt(c, w, h, mips, faces, isRT, isDepth, 0, DXGI_FORMAT_UNKNOWN, 0);
}

// A texture object outlives a shared-device rebuild at the AS3 level. Revive its
// GPU resource lazily on the next bind/upload; the CPU-side contents are gone, as
// they are after AIR's context loss, but no call may submit the old resource.
static int s3d_revive_texture(S3DContext* c, S3DTexture* t) {
  if (t->borrowed) return 1;   // G-B：解码器平面每帧刷新，device-lost 后由下一帧 bind 恢复
  if (c == NULL || t == NULL || c->device == NULL) return 0;
  ID3D12Device* owner = NULL;
  const HRESULT hr = t->res != NULL ? t->res->GetDevice(__uuidof(ID3D12Device), (void**)&owner) : E_FAIL;
  if (owner != NULL) owner->Release();
  if (SUCCEEDED(hr) && owner == c->device) return 1;
  S3DTexture* fresh = s3d_make_texture_fmt(c, t->width, t->height, t->mips, t->faces,
                                          t->isRT, t->isDepth,
                                          t->format == DXGI_FORMAT_R16G16B16A16_FLOAT,
                                          t->format, t->uav);
  if (fresh == NULL) return 0;
  for (int k = 1; k < 32; k++) { if (t->mipRtv[k] >= 0) s3d_release_rtv(c, t->mipRtv[k]); }
  for (int k = 0; k < 32; k++) t->mipRtv[k] = -1;
  t->res = fresh->res;
  t->owner = c;
  s3d_tex_state_all(t, fresh->state);
  t->rtvSlot = fresh->rtvSlot;
  t->dsvSlot = fresh->dsvSlot;
  t->uav = fresh->uav;
  free(fresh);
  return 1;
}

static void s3d_free_texture(S3DContext* c, S3DTexture* t) {
  if (t == NULL) return;
  if (s3d_env("ASC_S3D_LIFE")) fprintf(stderr, "s3d(life) free_texture t=%p res=%p\n", (void*)t, (void*)t->res);
  // Single choke point: free(t) must never leave a dangling borrowed S3DTexture*
  // in any live context (nativeTex, nativeColors/nativeDepth, rtSlots, depth caches).
  s3d_unbind_texture_everywhere(t);
  s3d_release_rtv(c, t->rtvSlot);
  for (int k = 1; k < 32; k++) if (t->mipRtv[k] >= 0) s3d_release_rtv(c, t->mipRtv[k]);
  s3d_release_dsv(c, t->dsvSlot);
  // The resource may still be referenced by an in-flight submission.
  s3d_defer_release(c, (IUnknown*)t->res);
  free(t);
}

// Copy a CPU ARGB buffer into one subresource of a texture. ARGB
// (BitmapData.pixels, 0xAARRGGBB) has B,G,R,A byte order on a little-endian host,
// which is exactly DXGI_FORMAT_B8G8R8A8_UNORM's layout, so an upload is a row copy
// with only the pitch changing (D3D12 requires a 256-byte aligned row pitch).
// `srcW` is the source row stride in PIXELS (>= w).
static int s3d_upload_region_bpp(S3DContext* c, S3DTexture* t, int subres,
                                 int w, int h, const void* src, int srcW, int bpp);

static int s3d_upload_region(S3DContext* c, S3DTexture* t, int subres,
                             int w, int h, const uint32_t* src, int srcW) {
  return s3d_upload_region_bpp(c, t, subres, w, h, src, srcW, 4);
}

// The stride is a parameter because the 8-bit callers are not the only ones: a mip
// chain for a half-float target copies 8 bytes per pixel. The wrapper above keeps
// upload_texture / upload_level / cube faces on the 4-byte shape they always had.
static int s3d_upload_region_bpp(S3DContext* c, S3DTexture* t, int subres,
                                 int w, int h, const void* src, int srcW, int bpp) {
  if (t == NULL || src == NULL || w <= 0 || h <= 0 || srcW < w || bpp <= 0) return 0;
  if (!s3d_revive_texture(c, t)) return 0;
  const UINT rowPitch = s3d_align256((UINT)w * (UINT)bpp);
  const UINT bytes = rowPitch * (UINT)h;

  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC bd = {};
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = bytes;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource* up = NULL;
  if (FAILED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                __uuidof(ID3D12Resource), (void**)&up)))
    return 0;
  void* map = NULL;
  D3D12_RANGE rr = { 0, 0 };
  if (FAILED(up->Map(0, &rr, &map)) || map == NULL) { up->Release(); return 0; }
  for (int j = 0; j < h; j++) {
    memcpy((uint8_t*)map + (size_t)j * rowPitch,
           (const uint8_t*)src + (size_t)j * (size_t)srcW * (size_t)bpp,
           (size_t)w * (size_t)bpp);
  }
  up->Unmap(0, NULL);

  // Retire the open batch BEFORE overwriting the texture: s3d_wait_idle only waits
  // for SUBMITTED work, and the open batch's draws are recorded but not submitted --
  // they would sample the overwritten content when the batch finally submits (the
  // RT multi-pass slot-reuse flake: p3 "rt 9-layer ping-pong parity" red 5/8 runs,
  // green 8/8 with this retirement; measured 2026-11-28).
  s3d_batch_end(c, 1);
  if (FAILED(c->upAlloc->Reset())) { up->Release(); return 0; }
  if (FAILED(c->upList->Reset(c->upAlloc, NULL))) { up->Release(); return 0; }
  // The upload writes a resource an in-flight batch may still sample, so the GPU
  // has to be settled first: s3d_run_immediate waits, and the wait must happen
  // BEFORE the copy is recorded (a barrier out of a state a live batch has yet to
  // leave would corrupt it).
  s3d_wait_idle(c);
  if (t->state != D3D12_RESOURCE_STATE_COPY_DEST) {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = t->res;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = t->state;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_COPY_DEST;
    c->upList->ResourceBarrier(1, &b);
    s3d_tex_state_all(t, D3D12_RESOURCE_STATE_COPY_DEST);
  }
  D3D12_TEXTURE_COPY_LOCATION dst = {};
  dst.pResource = t->res;
  dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
  dst.SubresourceIndex = (UINT)subres;
  D3D12_TEXTURE_COPY_LOCATION srcL = {};
  srcL.pResource = up;
  srcL.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
  srcL.PlacedFootprint.Offset = 0;
  srcL.PlacedFootprint.Footprint.Format = t->format;
  srcL.PlacedFootprint.Footprint.Width = (UINT)w;
  srcL.PlacedFootprint.Footprint.Height = (UINT)h;
  srcL.PlacedFootprint.Footprint.Depth = 1;
  srcL.PlacedFootprint.Footprint.RowPitch = rowPitch;
  c->upList->CopyTextureRegion(&dst, 0, 0, 0, &srcL, NULL);
  {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = t->res;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    c->upList->ResourceBarrier(1, &b);
    s3d_tex_state_all(t, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  }
  const int ok = s3d_run_immediate(c);
  up->Release();
  return ok;
}

// CPU box-filter mip generation for cube maps. Metal builds the chain with
// generateMipmapsForTexture (a GPU blit); D3D12 has no such API call, and a cube
// sampled with mip filtering while carrying NO chain would take AIR's
// drop-the-draw rule -- so the chain is built here, with the same straight 2x2
// average AIR's own MipmapGenerator uses (MipmapGenerator.as). Runs once per cube
// upload, at load time.
static void s3d_cube_mips(uint32_t* levels[16], int nlv, int size) {
  for (int l = 1; l < nlv; l++) {
    const int pw = size >> (l - 1);
    const int cw = size >> l;
    const uint32_t* prev = levels[l - 1];
    uint32_t* cur = levels[l];
    for (int y = 0; y < cw; y++) {
      for (int x = 0; x < cw; x++) {
        unsigned a = 0, r = 0, g = 0, b = 0;
        for (int dy = 0; dy < 2; dy++) {
          for (int dx = 0; dx < 2; dx++) {
            const int px = x * 2 + dx, py = y * 2 + dy;
            uint32_t p = 0;
            if (px < pw && py < pw) p = prev[(size_t)py * (size_t)pw + (size_t)px];
            a += (p >> 24) & 0xFFu;
            r += (p >> 16) & 0xFFu;
            g += (p >> 8) & 0xFFu;
            b += p & 0xFFu;
          }
        }
        cur[(size_t)y * (size_t)cw + (size_t)x] =
            ((a / 4u) << 24) | ((r / 4u) << 16) | ((g / 4u) << 8) | (b / 4u);
      }
    }
  }
}

// ---- state -> D3D12 --------------------------------------------------------
// Stage3D exposes its state through AS3 enum *strings* (Context3DCompareMode,
// Context3DStencilAction, Context3DTriangleFace, Context3DBlendFactor); the string
// values handled below are the ones Context3D's setters forward (verified against
// adl on the Metal side) -- e.g. "lessEqual", "incrementSaturate",
// "frontAndBack", "oneMinusSourceAlpha".
static D3D12_COMPARISON_FUNC s3d_compare(const char* name) {
  if (name == NULL) return D3D12_COMPARISON_FUNC_ALWAYS;
  if (!strcmp(name, "never")) return D3D12_COMPARISON_FUNC_NEVER;
  if (!strcmp(name, "less")) return D3D12_COMPARISON_FUNC_LESS;
  if (!strcmp(name, "equal")) return D3D12_COMPARISON_FUNC_EQUAL;
  if (!strcmp(name, "lessEqual")) return D3D12_COMPARISON_FUNC_LESS_EQUAL;
  if (!strcmp(name, "greater")) return D3D12_COMPARISON_FUNC_GREATER;
  if (!strcmp(name, "notEqual")) return D3D12_COMPARISON_FUNC_NOT_EQUAL;
  if (!strcmp(name, "greaterEqual")) return D3D12_COMPARISON_FUNC_GREATER_EQUAL;
  return D3D12_COMPARISON_FUNC_ALWAYS;
}
static D3D12_STENCIL_OP s3d_stencil_op(const char* name) {
  if (name == NULL) return D3D12_STENCIL_OP_KEEP;
  if (!strcmp(name, "keep")) return D3D12_STENCIL_OP_KEEP;
  if (!strcmp(name, "zero")) return D3D12_STENCIL_OP_ZERO;
  if (!strcmp(name, "replace")) return D3D12_STENCIL_OP_REPLACE;
  // Stage3D's SET writes the reference value, which is exactly REPLACE.
  if (!strcmp(name, "set")) return D3D12_STENCIL_OP_REPLACE;
  if (!strcmp(name, "incrementSaturate")) return D3D12_STENCIL_OP_INCR_SAT;
  if (!strcmp(name, "decrementSaturate")) return D3D12_STENCIL_OP_DECR_SAT;
  if (!strcmp(name, "invert")) return D3D12_STENCIL_OP_INVERT;
  if (!strcmp(name, "incrementWrap")) return D3D12_STENCIL_OP_INCR;
  if (!strcmp(name, "decrementWrap")) return D3D12_STENCIL_OP_DECR;
  return D3D12_STENCIL_OP_KEEP;
}
static D3D12_BLEND s3d_blend_factor(const char* name) {
  if (name == NULL) return D3D12_BLEND_ONE;
  if (!strcmp(name, "zero")) return D3D12_BLEND_ZERO;
  if (!strcmp(name, "one")) return D3D12_BLEND_ONE;
  if (!strcmp(name, "sourceColor")) return D3D12_BLEND_SRC_COLOR;
  if (!strcmp(name, "oneMinusSourceColor")) return D3D12_BLEND_INV_SRC_COLOR;
  if (!strcmp(name, "sourceAlpha")) return D3D12_BLEND_SRC_ALPHA;
  if (!strcmp(name, "oneMinusSourceAlpha")) return D3D12_BLEND_INV_SRC_ALPHA;
  if (!strcmp(name, "destinationColor")) return D3D12_BLEND_DEST_COLOR;
  if (!strcmp(name, "oneMinusDestinationColor")) return D3D12_BLEND_INV_DEST_COLOR;
  if (!strcmp(name, "destinationAlpha")) return D3D12_BLEND_DEST_ALPHA;
  if (!strcmp(name, "oneMinusDestinationAlpha")) return D3D12_BLEND_INV_DEST_ALPHA;
  return D3D12_BLEND_ONE;
}
// Translate a colour blend factor to its alpha twin, for the ALPHA slots of the
// blend state. D3D12 (like D3D11) forbids a *_COLOR factor there: the alpha blend
// unit can only reach the alpha channels, so "destinationColor" in an alpha slot is
// an invalid enum and CreateGraphicsPipelineState rejects the WHOLE pipeline with
// E_INVALIDARG (0x80070057). The debug layer says so explicitly:
//   "SrcBlendAlpha[0] is trying to use a D3D11_BLEND value (0x9) that manipulates
//    color, which is invalid"
// Stage3D has ONE factor pair for both channels, so the translation is the only
// way to express the same blend on D3D12 -- and it is semantically required, not
// just a workaround: ERASE (ZERO / ONE_MINUS_SOURCE_ALPHA) only erases when the
// alpha of the erased texel actually reaches 0 instead of keeping the
// destination's (Starling erases a RenderTexture this way).
static D3D12_BLEND s3d_blend_factor_alpha(D3D12_BLEND b) {
  if (b == D3D12_BLEND_SRC_COLOR) return D3D12_BLEND_SRC_ALPHA;
  if (b == D3D12_BLEND_INV_SRC_COLOR) return D3D12_BLEND_INV_SRC_ALPHA;
  if (b == D3D12_BLEND_DEST_COLOR) return D3D12_BLEND_DEST_ALPHA;
  if (b == D3D12_BLEND_INV_DEST_COLOR) return D3D12_BLEND_INV_DEST_ALPHA;
  return b;
}
static UINT s3d_write_mask_bits(const S3DContext* c) {
  UINT m = 0;
  if (c->colorMaskR) m |= D3D12_COLOR_WRITE_ENABLE_RED;
  if (c->colorMaskG) m |= D3D12_COLOR_WRITE_ENABLE_GREEN;
  if (c->colorMaskB) m |= D3D12_COLOR_WRITE_ENABLE_BLUE;
  if (c->colorMaskA) m |= D3D12_COLOR_WRITE_ENABLE_ALPHA;
  return m;
}
// Whether the draw needs a depth/stencil attachment at all. Attaching one costs a
// full D24S8 load/store, and Stage3D issues tens of thousands of draws per second,
// so a draw whose state can neither read nor write it gets a pipeline without it
// (mirrors stage3d_glue.mm's dsNeeded). A missing depth texture (no
// <depthAndStencil> in the descriptor, so ASC_RENDER_DEPTH_STENCIL is off) makes
// every draw such a draw: D3D12 forbids depth testing against no attachment.
static int s3d_ds_needed(const S3DContext* c) {
  if (c->depth == NULL && c->rtDepth == NULL) return 0;
  if (c->depthCompare != NULL && strcmp(c->depthCompare, "always") != 0) return 1;
  if (c->stencilCompare != NULL && strcmp(c->stencilCompare, "always") != 0) return 1;
  if (c->stencilBothPass != NULL && strcmp(c->stencilBothPass, "keep") != 0) return 1;
  return 0;
}

// ---- programs & pipelines --------------------------------------------------

static S3DProg* s3d_live_prog(S3DContext* c) {
  if (c->live == S3D_LIVE_KEYLESS) return &c->keyless;
  if (c->live >= 0 && c->live < c->nprogs) return &c->progs[c->live];
  return NULL;
}

// MRT：片元源里最大的 SV_TargetN+1（翻译器保证 oc0 恒在）。
static int s3d_fs_ncolor(const char* src) {
  int n = 1;
  if (src == NULL) return n;
  for (const char* p = src; (p = strstr(p, "SV_Target")) != NULL; p += 9) {
    if (p[9] >= '0' && p[9] <= '7') { int k = p[9] - '0' + 1; if (k > n) n = k; }
  }
  return n;
}

static void s3d_prog_release(S3DProg* e) {
  if (e->vs) { e->vs->Release(); e->vs = NULL; }
  if (e->ps) { e->ps->Release(); e->ps = NULL; }
  for (int i = 0; i < e->npso; i++) {
    if (e->pso[i].pso) e->pso[i].pso->Release();
    e->pso[i].pso = NULL;
  }
  e->npso = 0;
  if (e->native != NULL) { free(e->native); e->native = NULL; }
  e->srcVsPtr = NULL;
  e->srcFsPtr = NULL;
}

// s3d_select_pso needs the current render target -- its pixel format is baked into
// the PSO -- so the accessor is declared before the pipeline cache. The definition
// stays with the render-target binding code further down.
static S3DTexture* s3d_cur_target(S3DContext* c);

// Defined with the native channel further down; every native draw stages its
// `$Globals` through it before the pipeline is picked.
static int s3d_native_upload_globals(S3DContext* c);
// Defined next to s3d_native_block (it is created lazily on the first program that
// declares a block) but used by the draw, which comes first in the file.
static int s3d_ensure_zero_buf(S3DContext* c);

// Build (or fetch) the pipeline for the state currently recorded on the context.
// The key is the WHOLE draw state -- see the file header for why D3D12 needs this
// where Metal had a separate MTLDepthStencilState.
//
// The blend part of the key is the FACTOR PAIR, not "blending on/off": D3D12,
// like Metal and unlike GL, has no per-draw blend-factor call, so the pair is
// baked into the pipeline state and a *changed* pair needs a *new* pipeline. The
// key used to carry only (blendSource != NULL || blendDest != NULL), so the first
// pair a program was ever drawn with -- Starling's "normal", ONE /
// ONE_MINUS_SOURCE_ALPHA, which the frame's background establishes -- was reused
// for every later pair. Measured on examples/air-starling-demo's Blend Modes
// scene: five "Switch Mode" presses moved 0.3% of the pixels and every one of
// them was the label (the image never changed) -- the very symptom stage3d_glue.mm
// records for Metal in its own header.
static ID3D12PipelineState* s3d_select_pso(S3DContext* c, S3DProg* pr) {
  if (c->device == NULL) return NULL;
  const int dsNeeded = s3d_ds_needed(c);
  unsigned streamSig = 0;
  unsigned divSig = 0;
  for (int i = 0; i < S3D_MAX_STREAMS; i++) {
    streamSig |= (unsigned)((c->streams[i].components & 7) << (i * 3));
    if (c->streams[i].divisor > 0) divSig |= (1u << i);
  }

  // The render target's pixel format is baked into the PSO (RTVFormats[0]), so a
  // draw into an RGBA16F (Context3DTextureFormat.RGBA_HALF_FLOAT) target needs its
  // own pipeline; D3D12 fails the draw outright on a mismatch.
  // The RT's FULL DXGI format, not a half/8-bit boolean: the native channel can
  // create a render target in any format (R32G32B32A32_FLOAT, R32_FLOAT...), and
  // CreateGraphicsPipelineState fails outright when RTVFormats[0] disagrees with
  // the view the pass binds.
  const S3DTexture* tgt = s3d_cur_target(c);
  const int rtfFmt = (tgt != NULL) ? (int)tgt->format : 0;
  // MRT（阶段四百五十四）：附件数与逐 slot 格式都烘进 PSO。程序输出数超过
  // 绑定数时 PSO 仍须声明够（多余输出丢弃）；绑定数超过输出数时 draw 被丢
  // （AIR 实测，见 s3d_draw）。
  int nrt = c->nativeMode ? (c->nativeNColor > 0 ? c->nativeNColor : 1)
                          : (c->rtCount > 0 ? c->rtCount : 1);
  if (pr != NULL && pr->ncolor > nrt) nrt = pr->ncolor;
  int rtfFmts[8];
  for (int i = 0; i < 8; i++) {
    const S3DTexture* st = c->nativeMode ? ((i < c->nativeNColor) ? c->nativeColors[i] : NULL)
                                         : ((i < c->rtCount) ? c->rtSlots[i] : NULL);
    rtfFmts[i] = (st != NULL) ? (int)st->format : 0;
  }
  // The depth attachment's format is baked into the PSO too (DSVFormat). The
  // back buffer's depth is D24_UNORM_S8_UINT, but createDepthTexture can make a
  // D32_FLOAT / D16_UNORM attachment for an offscreen pass; a hardcoded D24 here
  // mismatches that view and D3D12 removes the device (INVALID_CALL). Mirror the
  // depth selection the draw itself uses (s3d_encode_draw: rtDepth when an RT is
  // bound, else the back buffer depth).
  const S3DTexture* dsTex = dsNeeded
      ? ((c->nativeMode && c->nativeDepth != NULL) ? c->nativeDepth
         : (c->renderOverride != NULL ? c->rtDepth : c->depth))
      : NULL;
  const int dsvFmt = (dsTex != NULL) ? (int)dsTex->format : (int)DXGI_FORMAT_D24_UNORM_S8_UINT;

  char sk[S3D_KEY_CAP];
  snprintf(sk, sizeof sk,
           "%016llx|%x|%d|%s|%s|%s|%s|%s|%s|%d|%d|%d|%s|%d|%s|%s|%x|%d|%d",
           (unsigned long long)(pr ? pr->srcHash : 0),
           s3d_write_mask_bits(c),
           c->depthWrite ? 1 : 0,
           c->depthCompare ? c->depthCompare : "",
           c->stencilFace ? c->stencilFace : "",
           c->stencilCompare ? c->stencilCompare : "",
           c->stencilBothPass ? c->stencilBothPass : "",
           c->stencilDepthFail ? c->stencilDepthFail : "",
           c->stencilDepthPassStencilFail ? c->stencilDepthPassStencilFail : "",
           (int)c->stencilReadMask, (int)c->stencilWriteMask,
           dsNeeded,
           c->cullMode ? c->cullMode : "",
           // Both: the boolean still distinguishes "blending off" (NULL/NULL) from
           // an empty factor name, which maps to ONE/ONE (see s3d_blend_factor).
           (int)(c->blendSource != NULL || c->blendDest != NULL),
           c->blendSource ? c->blendSource : "",
           c->blendDest ? c->blendDest : "",
           streamSig,
           rtfFmt,
           dsvFmt);
  // MRT 扩展键：nrt + 逐 slot 格式 + 程序输出数（接在主键后，旧键前缀不变）。
  {
    char mk[192];
    snprintf(mk, sizeof mk, "|mrt%d|%d|%d|%d|%d|%d|%d|%d|%d", nrt,
             rtfFmts[1], rtfFmts[2], rtfFmts[3], rtfFmts[4], rtfFmts[5], rtfFmts[6], rtfFmts[7],
             pr ? pr->ncolor : 1);
    size_t l = strlen(sk);
    if (l + strlen(mk) < sizeof sk) strcpy(sk + l, mk);
  }
  // E6 instancing: which stream slots are PER_INSTANCE_DATA is baked into the
  // pipeline's input layout, so it joins the key as its own suffix (the 24 bits of
  // streamSig are full).
  {
    char dv[16];
    snprintf(dv, sizeof dv, "|dv%02x", divSig);
    size_t l = strlen(sk);
    if (l + strlen(dv) < sizeof sk) strcpy(sk + l, dv);
  }

  for (int i = 0; i < pr->npso; i++) {
    if (strcmp(pr->pso[i].key, sk) == 0) {
      pr->pso[i].stamp = ++c->progstamp;
      return pr->pso[i].pso;
    }
  }

  D3D12_GRAPHICS_PIPELINE_STATE_DESC pd = {};
  pd.pRootSignature = c->rootSig;
  pd.VS.pShaderBytecode = pr->vs->GetBufferPointer();
  pd.VS.BytecodeLength = pr->vs->GetBufferSize();
  pd.PS.pShaderBytecode = pr->ps->GetBufferPointer();
  pd.PS.BytecodeLength = pr->ps->GetBufferSize();
  pd.SampleMask = 0xFFFFFFFFu;

  pd.BlendState.AlphaToCoverageEnable = FALSE;
  pd.BlendState.IndependentBlendEnable = FALSE;
  D3D12_RENDER_TARGET_BLEND_DESC* rt = &pd.BlendState.RenderTarget[0];
  rt->RenderTargetWriteMask = (UINT8)s3d_write_mask_bits(c);
  rt->BlendOp = D3D12_BLEND_OP_ADD;
  rt->BlendOpAlpha = D3D12_BLEND_OP_ADD;
  rt->LogicOpEnable = FALSE;
  if (c->blendSource != NULL || c->blendDest != NULL) {
    const D3D12_BLEND sf = s3d_blend_factor(c->blendSource);
    const D3D12_BLEND df = s3d_blend_factor(c->blendDest);
    rt->BlendEnable = TRUE;
    rt->SrcBlend = sf;
    rt->DestBlend = df;
    // Stage3D has ONE factor pair for both channels -- the Metal backend hands the
    // same factor to both colour-attachment slots and Metal accepts that. D3D12
    // does NOT, so a colour factor must go through s3d_blend_factor_alpha here.
    // Measured failure without it (adl 51.4.1 as the oracle, named by the D3D12
    // debug layer): Starling's Multiply (destinationColor / oneMinusSourceAlpha) and
    // Screen (one / oneMinusSourceColor) modes built NO pipeline and therefore
    // dropped EVERY draw -- the Blend Modes demo cycled its label while the image
    // never changed at all.
    rt->SrcBlendAlpha = s3d_blend_factor_alpha(sf);
    rt->DestBlendAlpha = s3d_blend_factor_alpha(df);
  } else {
    // Stage3D's initial state is (ONE, ZERO) -- "no blending" expressed as a blend.
    rt->BlendEnable = FALSE;
    rt->SrcBlend = D3D12_BLEND_ONE;
    rt->DestBlend = D3D12_BLEND_ZERO;
    rt->SrcBlendAlpha = D3D12_BLEND_ONE;
    rt->DestBlendAlpha = D3D12_BLEND_ZERO;
  }

  pd.RasterizerState = s3d_raster_desc(c->cullMode);

  D3D12_DEPTH_STENCIL_DESC* ds = &pd.DepthStencilState;
  ds->DepthEnable = dsNeeded ? TRUE : FALSE;
  ds->DepthWriteMask = (dsNeeded && c->depthWrite) ? D3D12_DEPTH_WRITE_MASK_ALL
                                                  : D3D12_DEPTH_WRITE_MASK_ZERO;
  ds->DepthFunc = s3d_compare(c->depthCompare);
  ds->StencilEnable = (dsNeeded && c->stencilCompare != NULL) ? TRUE : FALSE;
  ds->StencilReadMask = (UINT8)(c->stencilReadMask & 0xFFu);
  ds->StencilWriteMask = (UINT8)(c->stencilWriteMask & 0xFFu);
  const D3D12_STENCIL_OP sFail = s3d_stencil_op(c->stencilDepthPassStencilFail);
  const D3D12_STENCIL_OP dpFail = s3d_stencil_op(c->stencilDepthFail);
  const D3D12_STENCIL_OP dPass = s3d_stencil_op(c->stencilBothPass);
  const D3D12_COMPARISON_FUNC sCmp = s3d_compare(c->stencilCompare);
  ds->FrontFace.StencilFunc = sCmp;
  ds->FrontFace.StencilFailOp = sFail;
  ds->FrontFace.StencilDepthFailOp = dpFail;
  ds->FrontFace.StencilPassOp = dPass;
  ds->BackFace = ds->FrontFace;
  // Context3DTriangleFace selects which face the stencil test touches; D3D12 has
  // separate front/back descriptors, so the unselected face keeps the pass-through
  // state ("always", KEEP) -- exactly how stage3d_glue.mm mirrors it onto both
  // faces. "frontAndBack" (Stage3D's default) leaves both faces identical.
  if (c->stencilFace != NULL && strcmp(c->stencilFace, "front") == 0) {
    ds->BackFace.StencilFunc = D3D12_COMPARISON_FUNC_ALWAYS;
    ds->BackFace.StencilPassOp = D3D12_STENCIL_OP_KEEP;
    ds->BackFace.StencilFailOp = D3D12_STENCIL_OP_KEEP;
    ds->BackFace.StencilDepthFailOp = D3D12_STENCIL_OP_KEEP;
  } else if (c->stencilFace != NULL && strcmp(c->stencilFace, "back") == 0) {
    ds->FrontFace.StencilFunc = D3D12_COMPARISON_FUNC_ALWAYS;
    ds->FrontFace.StencilPassOp = D3D12_STENCIL_OP_KEEP;
    ds->FrontFace.StencilFailOp = D3D12_STENCIL_OP_KEEP;
    ds->FrontFace.StencilDepthFailOp = D3D12_STENCIL_OP_KEEP;
  }

  // Input layout: attribute i at slot i, semantic "TEXCOORD" + INDEX i -- exactly
  // the `VSIn` the AGAL->HLSL translator emits (`float4 aN : TEXCOORDN`; HLSL reads
  // TEXCOORDN as the semantic name "TEXCOORD" with semantic index N). D3D12 REJECTS
  // the literal string "TEXCOORD0": "SemanticName string cannot end with a number.
  // Instead, use the number in the SemanticIndex field" -- CreateInputLayout returns
  // E_INVALIDARG (found with temp/psoprobe.cc + the D3D12 debug layer). A stream
  // with fewer than 4 components leaves the unused lanes at D3D's defaults
  // (z=0, w=1), which is AGAL's own float4 padding. Extra elements the shader
  // does not declare are legal and simply not fetched.
  static const char* const SEM = "TEXCOORD";
  D3D12_INPUT_ELEMENT_DESC elems[S3D_MAX_STREAMS];
  UINT nelem = 0;
  for (int i = 0; i < S3D_MAX_STREAMS; i++) {
    const int comp = c->streams[i].components;
    if (comp <= 0) continue;
    elems[nelem].SemanticName = SEM;
    elems[nelem].SemanticIndex = (UINT)i;
    switch (comp) {
      case 1: elems[nelem].Format = DXGI_FORMAT_R32_FLOAT; break;
      case 2: elems[nelem].Format = DXGI_FORMAT_R32G32_FLOAT; break;
      case 3: elems[nelem].Format = DXGI_FORMAT_R32G32B32_FLOAT; break;
      default: elems[nelem].Format = DXGI_FORMAT_R32G32B32A32_FLOAT; break;
    }
    elems[nelem].InputSlot = (UINT)i;
    elems[nelem].AlignedByteOffset = 0;
    if (c->streams[i].divisor > 0) {
      // E6 instancing: this stream advances once per instance.
      elems[nelem].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_INSTANCE_DATA;
      elems[nelem].InstanceDataStepRate = 1;
    } else {
      elems[nelem].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA;
      elems[nelem].InstanceDataStepRate = 0;
    }
    nelem++;
  }
  pd.InputLayout.pInputElementDescs = nelem ? elems : NULL;
  pd.InputLayout.NumElements = nelem;
  pd.IBStripCutValue = D3D12_INDEX_BUFFER_STRIP_CUT_VALUE_DISABLED;
  pd.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
  pd.NumRenderTargets = (UINT)nrt;
  pd.RTVFormats[0] = (rtfFmt != 0) ? (DXGI_FORMAT)rtfFmt : DXGI_FORMAT_B8G8R8A8_UNORM;
  for (int i = 1; i < nrt && i < 8; i++) {
    pd.RTVFormats[i] = (rtfFmts[i] != 0) ? (DXGI_FORMAT)rtfFmts[i] : DXGI_FORMAT_UNKNOWN;
  }
  pd.DSVFormat = dsNeeded ? (DXGI_FORMAT)dsvFmt : DXGI_FORMAT_UNKNOWN;
  pd.SampleDesc.Count = 1;
  pd.NodeMask = 0;
  pd.Flags = D3D12_PIPELINE_STATE_FLAG_NONE;

  ID3D12PipelineState* pso = NULL;
  const HRESULT hr = c->device->CreateGraphicsPipelineState(&pd, __uuidof(ID3D12PipelineState), (void**)&pso);
  if (FAILED(hr) || pso == NULL) {
    // A PSO that cannot be built means the draw cannot be encoded at all, so this
    // must be loud rather than a silent black frame.
    fprintf(stderr, "stage3d_d3d: CreateGraphicsPipelineState failed: 0x%08lx (key=%s)\n",
            (unsigned long)hr, sk);
    // With ASC_S3D_DEBUG=1 the debug layer is on; drain its info queue so the exact
    // rejected field (linkage / format / state) is named instead of a bare HRESULT.
    ID3D12InfoQueue* iq = NULL;
    if (SUCCEEDED(c->device->QueryInterface(__uuidof(ID3D12InfoQueue), (void**)&iq)) && iq != NULL) {
      const UINT64 n = iq->GetNumStoredMessages();
      for (UINT64 i = 0; i < n && i < 6; i++) {
        SIZE_T len = 0;
        iq->GetMessage(i, NULL, &len);
        if (len == 0) continue;
        D3D12_MESSAGE* m = (D3D12_MESSAGE*)malloc(len);
        if (m != NULL && SUCCEEDED(iq->GetMessage(i, m, &len)))
          fprintf(stderr, "  D3D12: %s\n", (const char*)m->pDescription);
        free(m);
      }
      iq->ClearStoredMessages();
      iq->Release();
    }
    fflush(stderr);
    return NULL;
  }
  c->statPsos++;
  int idx;
  if (pr->npso < S3D_MAX_PSOVAR) {
    idx = pr->npso++;
  } else {
    idx = 0;
    for (int i = 1; i < pr->npso; i++) if (pr->pso[i].stamp < pr->pso[idx].stamp) idx = i;
    if (pr->pso[idx].pso) pr->pso[idx].pso->Release();
  }
  s3d_key_str(pr->pso[idx].key, sizeof pr->pso[idx].key, sk);
  pr->pso[idx].pso = pso;
  pr->pso[idx].stamp = ++c->progstamp;
  return pso;
}

// ---- render target binding -------------------------------------------------

static S3DTexture* s3d_cur_target(S3DContext* c) {
  return c->renderOverride != NULL ? c->renderOverride : c->target;
}

// Make `t` the render target of the open command list: transition it in, bind its
// RTV (plus the DSV when the draw needs one) and remember it, so the barrier out is
// emitted exactly once at the batch's end.
static int s3d_bind_target(S3DContext* c, S3DTexture* t, int dsNeeded) {
  if (t == NULL) return 0;
  S3DTexture* want[8]; int wn = 0;
  const int isNativeSet = (c->nativeMode && c->nativeNColor > 0 && c->nativeColors[0] != NULL);
  if (isNativeSet) {
    for (int i = 0; i < c->nativeNColor; i++) want[wn++] = c->nativeColors[i];
  } else if (c->rtCount > 0 && c->rtSlots[0] != NULL) {
    for (int i = 0; i < c->rtCount; i++) want[wn++] = c->rtSlots[i];
  } else {
    want[wn++] = t;
  }
  const int mip = isNativeSet ? c->nativeMipLevel : 0;
  if (mip < 0 || mip >= 32) return 0;
  for (int i = 0; i < wn; i++) if (want[i] == NULL || mip >= want[i]->mips) return 0;
  int same = (wn == c->boundN && mip == c->boundMip);
  if (same) for (int i = 0; i < wn; i++) if (c->boundRTs[i] != want[i]) { same = 0; break; }
  if (!same) {
    // Leave previously bound mips in PSR (subresource-scoped barrier only).
    for (int i = 0; i < c->boundN; i++) {
      S3DTexture* bt = c->boundRTs[i];
      if (bt != NULL) {
        const int bm = c->boundMips[i];
        if (bm >= 0 && bm < 32 && bt->mipState[bm] == D3D12_RESOURCE_STATE_RENDER_TARGET) {
          D3D12_RESOURCE_BARRIER b = {};
          b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
          b.Transition.pResource = bt->res;
          b.Transition.Subresource = (UINT)bm;
          b.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
          b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
          c->list->ResourceBarrier(1, &b);
          bt->mipState[bm] = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
        }
        bt->state = bt->mipState[0];
      }
    }
    for (int i = 0; i < wn; i++) {
      S3DTexture* wt = want[i];
      if (wt == NULL || mip >= wt->mips) return 0;
      if (wt->mipState[mip] != D3D12_RESOURCE_STATE_RENDER_TARGET) {
        D3D12_RESOURCE_BARRIER b = {};
        b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
        b.Transition.pResource = wt->res;
        b.Transition.Subresource = (UINT)mip;
        b.Transition.StateBefore = wt->mipState[mip];
        b.Transition.StateAfter = D3D12_RESOURCE_STATE_RENDER_TARGET;
        c->list->ResourceBarrier(1, &b);
        wt->mipState[mip] = D3D12_RESOURCE_STATE_RENDER_TARGET;
      }
      wt->state = wt->mipState[0];
      c->boundRTs[i] = wt;
      c->boundMips[i] = mip;
    }
    c->boundN = wn;
    c->boundRT = want[0];
    c->boundMip = mip;
    c->boundDs = -1;
  }
  if (!same || c->boundDs != dsNeeded) {
    S3DTexture* ds = dsNeeded ? ((c->nativeMode && c->nativeDepth != NULL) ? c->nativeDepth
                                : (c->renderOverride != NULL ? c->rtDepth : c->depth)) : NULL;
    D3D12_CPU_DESCRIPTOR_HANDLE rtvs[8];
    for (int i = 0; i < wn; i++) {
      const int rslot = s3d_rtv_for_mip(c, want[i], mip);
      if (rslot < 0) {
        fprintf(stderr, "stage3d_d3d: no RTV for mip %d of attachment %d (out of RTV descriptors or level not allocated)\n", mip, i);
        fflush(stderr);
        return 0;
      }
      rtvs[i] = s3d_rtv_cpu(c, rslot);
    }
    if (ds != NULL && ds->dsvSlot >= 0) {
      D3D12_CPU_DESCRIPTOR_HANDLE dsv = s3d_dsv_cpu(c, ds->dsvSlot);
      c->list->OMSetRenderTargets(wn, rtvs, FALSE, &dsv);
      c->boundDs = 1;
    } else {
      c->list->OMSetRenderTargets(wn, rtvs, FALSE, NULL);
      c->boundDs = 0;
    }
  }
  return 1;
}

// ---- lifecycle -------------------------------------------------------------

// Create the process-wide command objects. The device and queue come from
// d3d_glue.cc when the window GPU backend is linked (so the composite and Stage3D
// share one queue), and are created here otherwise -- a headless app that only ever
// reads its render target back.
static int s3d_init_backend(S3DContext* c) {
  SkD3DDeviceFn devFn = (SkD3DDeviceFn)s3d_lookup_export("sk_d3d_shared_device");
  SkD3DQueueFn qFn = (SkD3DQueueFn)s3d_lookup_export("sk_d3d_shared_queue");
  if (devFn != NULL && qFn != NULL) {
    c->device = devFn();
    c->queue = qFn();
  }
  if (c->device == NULL || c->queue == NULL) {
    c->device = NULL;
    c->queue = NULL;
    IDXGIFactory4* factory = NULL;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory4), (void**)&factory)) || factory == NULL) {
      fprintf(stderr, "stage3d_d3d: no DXGI factory (and no shared D3D12 backend)\n");
      return 0;
    }
    IDXGIAdapter1* adapter = NULL;
    for (UINT i = 0;; i++) {
      IDXGIAdapter1* a = NULL;
      if (factory->EnumAdapters1(i, &a) == DXGI_ERROR_NOT_FOUND) break;
      if (a == NULL) break;
      if (SUCCEEDED(D3D12CreateDevice(a, D3D_FEATURE_LEVEL_11_0, __uuidof(ID3D12Device), NULL))) {
        adapter = a;
        break;
      }
      a->Release();
    }
    if (adapter == NULL) {
      fprintf(stderr, "stage3d_d3d: no adapter can create a Direct3D 12 device\n");
      factory->Release();
      return 0;
    }
    ID3D12Device* dev = NULL;
    if (SUCCEEDED(D3D12CreateDevice(adapter, D3D_FEATURE_LEVEL_11_0, __uuidof(ID3D12Device), (void**)&dev)) && dev != NULL) {
      D3D12_COMMAND_QUEUE_DESC qd = {};
      qd.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
      qd.Flags = D3D12_COMMAND_QUEUE_FLAG_NONE;
      ID3D12CommandQueue* q = NULL;
      if (FAILED(dev->CreateCommandQueue(&qd, __uuidof(ID3D12CommandQueue), (void**)&q))) q = NULL;
      if (q != NULL) {
        c->device = dev;
        c->queue = q;
        c->ownsBackend = 1;
      } else { dev->Release();
      }
    }
    adapter->Release();
    factory->Release();
    if (c->device == NULL) {
      fprintf(stderr, "stage3d_d3d: no Direct3D 12 device for Stage3D\n");
      return 0;
    }
    fprintf(stderr, "stage3d_d3d: no shared D3D12 backend found; created a PRIVATE device+queue "
                    "(frames will not composite on screen)\n");
    fflush(stderr);
  }

  for (int i = 0; i < S3D_FRAMES_IN_FLIGHT; i++) {
    const HRESULT hr = c->device->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT,
                                                         __uuidof(ID3D12CommandAllocator), (void**)&c->alloc[i]);
    if (FAILED(hr)) return s3d_init_fail("CreateCommandAllocator(frame slot)", hr);
  }
  HRESULT hr = c->device->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT,
                                                 __uuidof(ID3D12CommandAllocator), (void**)&c->upAlloc);
  if (FAILED(hr)) return s3d_init_fail("CreateCommandAllocator(upload)", hr);
  hr = c->device->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, c->upAlloc, NULL,
                                    __uuidof(ID3D12GraphicsCommandList), (void**)&c->upList);
  if (FAILED(hr)) return s3d_init_fail("CreateCommandList(upload)", hr);
  c->upList->Close();
  hr = c->device->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, c->alloc[0], NULL,
                                    __uuidof(ID3D12GraphicsCommandList), (void**)&c->list);
  if (FAILED(hr)) return s3d_init_fail("CreateCommandList(draw)", hr);
  c->list->Close();
  hr = c->device->CreateFence(0, D3D12_FENCE_FLAG_NONE, __uuidof(ID3D12Fence), (void**)&c->fence);
  if (FAILED(hr)) return s3d_init_fail("CreateFence", hr);
  c->fenceEvent = CreateEventA(NULL, FALSE, FALSE, NULL);
  if (c->fenceEvent == NULL) return s3d_init_fail("CreateEventA", (HRESULT)GetLastError());
  if (!s3d_make_heaps(c)) return 0;   // s3d_make_heaps reports its own failure
  if (!s3d_make_root_sig(c)) return 0;        // ... and so does s3d_make_root_sig
  return s3d_make_compute_root_sig(c);        // ... as does the compute signature
}

// Cleanup for the fatal paths inside s3d_create (defined below).
void s3d_destroy(void* ctx);
static void s3d_cprog_release(S3DCProg* cp);   // M43 compute program slot (defined with the compute channel)

static int s3d_ensure_cb(S3DContext* c, int slot, int isFragment, UINT need) {
  if (c->device == NULL) return 0;
  ID3D12Resource** slotRes = isFragment ? &c->fcBuf[slot] : &c->vcBuf[slot];
  void** slotMap = isFragment ? &c->fcMap[slot] : &c->vcMap[slot];
  const UINT have = isFragment ? c->fcBytes : c->vcBytes;
  if (*slotRes != NULL && have >= need) return 1;
  const UINT want = s3d_align256(need > S3D_CB_BYTES ? need : S3D_CB_BYTES);
  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC bd = {};
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = want;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource* nb = NULL;
  if (FAILED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                __uuidof(ID3D12Resource), (void**)&nb)))
    return 0;
  void* map = NULL;
  D3D12_RANGE rr = { 0, 0 };
  if (FAILED(nb->Map(0, &rr, &map)) || map == NULL) { nb->Release(); return 0; }
  if (*slotRes != NULL) s3d_defer_release(c, (IUnknown*)*slotRes);
  *slotRes = nb;
  *slotMap = map;
  if (isFragment) c->fcBytes = want; else c->vcBytes = want;
  return 1;
}

void* s3d_create(int width, int height) {
  S3DContext* c = (S3DContext*)calloc(1, sizeof(S3DContext));
  if (c == NULL) return NULL;
  c->width = width > 0 ? width : 1;
  c->height = height > 0 ? height : 1;
  c->live = S3D_LIVE_NONE;
  c->computeLive = -1;
  c->slot = 0;
  c->instanceCount = 1;
  c->clearR = c->clearG = c->clearB = 0.0f;
  c->clearA = 1.0f;
  c->clearPending = 1;   // first draw must clear the (fresh) target
  c->clearColor = 1;
  c->clearDepth = 1;
  c->clearStencil = 1;
  c->clearDepthValue = 1.0f;
  c->clearStencilValue = 0;
  c->stencilReadMask = 0xFF;
  c->stencilWriteMask = 0xFF;
  // Stage3D's initial state writes every colour channel: setColorMask is only
  // called by an app that wants to write less. Leaving this at calloc's 0 bakes
  // RenderTargetWriteMask = 0 into the pipeline, which D3D12 rejects outright
  // (CreateGraphicsPipelineState -> E_INVALIDARG, measured) -- where Metal's
  // MTLColorWriteMaskNone would have been legal but equally wrong.
  c->colorMaskR = 1;
  c->colorMaskG = 1;
  c->colorMaskB = 1;
  c->colorMaskA = 1;
  // The back buffer IS one colour attachment of the native channel.
  // s3d_native_set_targets writes this field, but that only runs when the app
  // actually calls it: a native program that draws straight to the back buffer
  // (the AGALRenderer setRenderToBackBuffer path, which is what nyc-m36 does) never
  // touches it and leaves calloc's 0. The draw gate in s3d_draw
  // (nativeProgNColor > nativeNColor) then drops EVERY draw of a 1-output
  // program -- the frame keeps only its clear colour, with one stderr line per
  // draw and nothing else (measured on apps/nyc-m36 on D3D12: the whole city
  // missing, 47749 lines of "the draw is dropped" in 20 s). Metal and WebGL2 got
  // this same init in stage 480; the D3D12 arm was assumed to be covered by its
  // back-buffer branch inside s3d_native_set_targets (native-shader.md 6.20).
  c->nativeNColor = 1;

  for (int i = 0; i < S3D_MAX_TEX; i++) {
    c->samplerFilter[i] = 0;
    c->samplerWrap[i] = 0;
    c->samplerMip[i] = 0;
  }
  if (!s3d_init_backend(c)) { fprintf(stderr, "stage3d_d3d: s3d_create(%d,%d) failed\n", width, height); fflush(stderr); free(c); return NULL; }

  c->target = s3d_make_texture(c, c->width, c->height, 1, 1, 1, 0);
  if (c->target == NULL) {
    fprintf(stderr, "stage3d_d3d: failed to create the render target\n");
    s3d_destroy((void*)c);
    return NULL;
  }
#ifdef ASC_RENDER_DEPTH_STENCIL
  // Mirrors stage3d_glue.mm: the depth/stencil surface exists only when the
  // descriptor asked for it (<depthAndStencil>), which is also what the GPU
  // backend's own depth attachment is keyed on.
  c->depth = s3d_make_texture(c, c->width, c->height, 1, 1, 0, 1);
  if (c->depth == NULL) fprintf(stderr, "stage3d_d3d: failed to create the depth/stencil target\n");
#endif
  // A 1x1 stand-in for sampler units that are not bound: every descriptor in a
  // bound table must be valid, and the shader only reads the units it declares.
  c->dummy = s3d_make_texture(c, 1, 1, 1, 1, 0, 0);

  // Establish the frame invariant for the fresh targets (and for the dummy, which
  // is never uploaded and would otherwise sit in COMMON): the target is handed to
  // sk_gpu_draw_texture as a PIXEL_SHADER_RESOURCE texture even before anything has
  // been drawn into it.
  if (SUCCEEDED(c->upAlloc->Reset()) && SUCCEEDED(c->upList->Reset(c->upAlloc, NULL))) {
    S3DTexture* firsts[3] = { c->target, c->depth, c->dummy };
    for (int i = 0; i < 3; i++) {
      if (firsts[i] == NULL) continue;
      D3D12_RESOURCE_BARRIER b = {};
      b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
      b.Transition.pResource = firsts[i]->res;
      b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
      b.Transition.StateBefore = firsts[i]->state;
      b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
      c->upList->ResourceBarrier(1, &b);
      s3d_tex_state_all(firsts[i], D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    }
    s3d_run_immediate(c);
  }
  for (int i = 0; i < S3D_FRAMES_IN_FLIGHT; i++) {
    s3d_ensure_cb(c, i, 0, S3D_CB_BYTES);
    s3d_ensure_cb(c, i, 1, S3D_CB_BYTES);
  }
  s3d_register_ctx(c);
  fprintf(stderr, "stage3d_d3d: context %dx%d ready (Direct3D 12)\n", c->width, c->height);
  fflush(stderr);
  return (void*)c;
}

// d3d_glue.cc calls these through GetProcAddress when the shared device dies and
// when its replacement is ready. Old COM objects are deliberately parked: the
// removed queue cannot retire them, and their CPU bookkeeping must not be used
// during the recovery window either.
__declspec(dllexport) void s3d_shared_device_lost(void) {
  for (int i = 0; i < s3d_live_n; i++) {
    S3DContext* c = s3d_live[i];
    if (c->ownsBackend) continue;
    c->listOpen = 0;
    c->device = NULL;
    c->queue = NULL;
    c->list = NULL;
    c->upList = NULL;
    c->fence = NULL;
  }
}

__declspec(dllexport) void s3d_shared_device_rebuilt(void) {
  for (int i = 0; i < s3d_live_n; i++) {
    S3DContext* c = s3d_live[i];
    if (c->ownsBackend) continue;
    S3DContext* fresh = (S3DContext*)s3d_create(c->width, c->height);
    if (fresh == NULL) continue;
    // Keep the address the generated Context3D holds, but replace every backend
    // object. s3d_create registered the temporary address; unregister that alias
    // after moving the state and reparenting its owned textures to the stable one.
    *c = *fresh;
    if (c->target != NULL) c->target->owner = c;
    if (c->depth != NULL) c->depth->owner = c;
    if (c->dummy != NULL) c->dummy->owner = c;
    s3d_unregister_ctx(fresh);
    free(fresh);
    fprintf(stderr, "stage3d_d3d: context rebound to the rebuilt device\n");
    fflush(stderr);
  }
}

void s3d_destroy(void* ctx) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  // Retire anything in flight before tearing the objects down: an unsubmitted
  // batch would be dropped, and its draws with it.
  s3d_batch_end(c, 1);
  s3d_unregister_ctx(c);

  // The stream and index buffers are BORROWED from the pool: releasing them here
  // would double-free (and leave dangling ubuf entries). The pool owns them all.
  for (int i = 0; i < c->nubuf; i++) if (c->ubuf[i].res) c->ubuf[i].res->Release();
  if (c->vbc != NULL) {
    for (int i = 0; i < S3D_VBC_SLOTS; i++) if (c->vbc[i].res) c->vbc[i].res->Release();
    free(c->vbc);
    c->vbc = NULL;
  }
  if (c->ibc != NULL) {
    for (int i = 0; i < S3D_IBC_SLOTS; i++) if (c->ibc[i].res) c->ibc[i].res->Release();
    free(c->ibc);
    c->ibc = NULL;
  }
  for (int i = 0; i < S3D_FRAMES_IN_FLIGHT; i++) {
    if (c->vcBuf[i]) c->vcBuf[i]->Release();
    if (c->fcBuf[i]) c->fcBuf[i]->Release();
    if (c->bcBuf[i]) c->bcBuf[i]->Release();
  }
  if (c->rbBuf) c->rbBuf->Release();
  if (c->zeroBuf) c->zeroBuf->Release();
  for (int i = 0; i < c->nprogs; i++) s3d_prog_release(&c->progs[i]);
  s3d_prog_release(&c->keyless);
  for (int i = 0; i < c->ncprogs; i++) s3d_cprog_release(&c->cprogs[i]);
  c->ncprogs = 0;
  for (int i = 0; i < S3D_MAX_CSBUF; i++) {
    if (c->computeBuf[i].res != NULL) {
      if (c->computeBuf[i].map) c->computeBuf[i].res->Unmap(0, NULL);
      c->computeBuf[i].res->Release();
      c->computeBuf[i].res = NULL;
    }
  }
  for (int i = 0; i < c->stageCacheN; i++) if (c->stageCache[i].blob) c->stageCache[i].blob->Release();
  c->stageCacheN = 0;
  s3d_free_texture(c, c->target);
  s3d_free_texture(c, c->depth);
  for (int i = 0; i < c->nRtDepths; i++) s3d_free_texture(c, c->rtDepths[i]);
  c->nRtDepths = 0;
  c->rtDepth = NULL;
  s3d_free_texture(c, c->dummy);
  if (c->uavDummy != NULL) { s3d_free_texture(c, c->uavDummy); c->uavDummy = NULL; }
  // c->renderOverride and c->textures[i] are BORROWED: their lifetime belongs to
  // the AS texture object (released by s3d_destroy_texture).
  s3d_wait_idle(c);
  for (int i = 0; i < c->nrel; i++) c->rel[i].obj->Release();
  c->nrel = 0;
  if (c->blitSig) c->blitSig->Release();
  if (c->blitVs) c->blitVs->Release();
  if (c->blitPs) c->blitPs->Release();
  for (int i = 0; i < c->nblitPso; i++) if (c->blitPso[i]) c->blitPso[i]->Release();
  if (c->blitRtvHeap) c->blitRtvHeap->Release();
  if (c->rootSig) c->rootSig->Release();
  if (c->computeRootSig) c->computeRootSig->Release();
  if (c->srvHeap) c->srvHeap->Release();
  if (c->smpHeap) c->smpHeap->Release();
  if (c->rtvHeap) c->rtvHeap->Release();
  if (c->dsvHeap) c->dsvHeap->Release();
  for (int i = 0; i < S3D_FRAMES_IN_FLIGHT; i++) if (c->alloc[i]) c->alloc[i]->Release();
  if (c->list) c->list->Release();
  if (c->upList) c->upList->Release();
  if (c->upAlloc) c->upAlloc->Release();
  if (c->fence) c->fence->Release();
  if (c->fenceEvent) CloseHandle(c->fenceEvent);
  if (c->ownsBackend) {
    if (c->queue) c->queue->Release();
    if (c->device) c->device->Release();
  }
  free(c);
}

int s3d_resize(void* ctx, int width, int height) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (width <= 0 || height <= 0) return 0;
  if (width == c->width && height == c->height) return 1;
  s3d_batch_end(c, 1);
  c->width = width;
  c->height = height;
  S3DTexture* old = c->target;
  c->target = s3d_make_texture(c, width, height, 1, 1, 1, 0);
  if (c->target == NULL) {
    c->target = old;
    return 0;
  }
#ifdef ASC_RENDER_DEPTH_STENCIL
  S3DTexture* oldD = c->depth;
  c->depth = s3d_make_texture(c, width, height, 1, 1, 0, 1);
  if (c->depth == NULL) c->depth = oldD;
  else s3d_free_texture(c, oldD);
#endif
  // Re-establish the invariant for the new target before anything samples it.
  if (SUCCEEDED(c->upAlloc->Reset()) && SUCCEEDED(c->upList->Reset(c->upAlloc, NULL))) {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = c->target->res;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = c->target->state;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    c->upList->ResourceBarrier(1, &b);
    s3d_tex_state_all(c->target, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    s3d_run_immediate(c);
  }
  s3d_unbind_texture_everywhere(old);
  s3d_free_texture(c, old);
  return 1;
}

// ---- buffers ---------------------------------------------------------------

// Allocate one pool entry of at least `bytes` capacity. Capacities are rounded to a
// POWER OF TWO: this workload grows monotonically (the benchmark's ring adds 16
// objects per frame), so an exact-size pool would find "nothing fits" on every single
// frame and re-create exactly the resource the pool exists to avoid creating. Waste is
// bounded by 2x on a 4 KB floor. A freed entry keeps its index so the `ub` fields in
// S3DStream stay valid.
static S3DUploadBuf* s3d_ubuf_new(S3DContext* c, UINT bytes) {
  if (c->device == NULL) return NULL;
  int slot = -1;
  for (int i = 0; i < c->nubuf; i++) if (c->ubuf[i].res == NULL) { slot = i; break; }
  if (slot < 0) {
    if (c->nubuf >= S3D_UBUF_MAX) return NULL;
    slot = c->nubuf++;
  }
  UINT cap = 4096;
  while (cap < bytes) {
    if (cap > 0x40000000u) { cap = bytes; break; }
    cap <<= 1;
  }
  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC bd = {};
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = cap;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource* res = NULL;
  if (FAILED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                __uuidof(ID3D12Resource), (void**)&res))) {
    // Never silent (AGENTS.md 2.5): a failure here silently drops a vertex or index
    // buffer and the affected draws read garbage.
    fprintf(stderr, "stage3d_d3d: upload buffer (%u bytes) could not be created\n", (unsigned)cap);
    fflush(stderr);
    return NULL;
  }
  void* map = NULL;
  D3D12_RANGE rr = { 0, 0 };
  if (FAILED(res->Map(0, &rr, &map)) || map == NULL) {
    fprintf(stderr, "stage3d_d3d: upload buffer (%u bytes) could not be mapped\n", (unsigned)cap);
    fflush(stderr);
    res->Release();
    return NULL;
  }
  S3DUploadBuf* b = &c->ubuf[slot];
  b->res = res;              // stays mapped forever: the pool writes through b->map
  b->map = map;
  b->bytes = cap;
  b->fence = 0;
  b->pending = 0;
  return b;
}

// A buffer the batch being recorded already points at (bound to a stream, or the index
// stage) must never be handed out again.
static int s3d_ubuf_bound(S3DContext* c, ID3D12Resource* res) {
  if (res == NULL) return 1;
  for (int i = 0; i < S3D_MAX_STREAMS; i++)
    if (c->streams[i].buf == res) return 1;
  return c->indexBuffer == res;
}

static S3DUploadBuf* s3d_acquire_upload(S3DContext* c, UINT bytes) {
  if (c->device == NULL || c->queue == NULL || c->fence == NULL) return NULL;
  if (bytes == 0) return NULL;
  const uint64_t done = c->fence != NULL ? c->fence->GetCompletedValue() : ~(uint64_t)0;
  S3DUploadBuf* best = NULL;
  for (int i = 0; i < c->nubuf; i++) {
    S3DUploadBuf* b = &c->ubuf[i];
    if (b->res == NULL || b->pending || b->bytes < bytes) continue;
    if (b->fence != 0 && b->fence > done) continue;
    if (s3d_ubuf_bound(c, b->res)) continue;
    if (best == NULL || b->bytes < best->bytes) best = b;   // smallest that fits
  }
  if (best != NULL) return best;
  int room = c->nubuf < S3D_UBUF_MAX;
  for (int i = 0; i < c->nubuf && !room; i++) if (c->ubuf[i].res == NULL) room = 1;
  if (room) return s3d_ubuf_new(c, bytes);   // ... which reports its own failure
  // Saturated. Retire everything already submitted and then drop the smallest entry
  // that is still too small for this request, so the pool is BOUNDED but also
  // self-cleaning: a workload whose buffers have grown past an older class would
  // otherwise sit on dead capacity for the rest of the run.
  s3d_wait_idle(c);
  if (c->fence != NULL) s3d_stamp_uploads(c, c->fenceNext);   // nothing is in flight now
  for (int i = 0; i < c->nubuf; i++) {
    S3DUploadBuf* e = &c->ubuf[i];
    if (e->res == NULL || e->pending || s3d_ubuf_bound(c, e->res)) continue;
    if (e->bytes >= bytes) return e;
  }
  for (int i = 0; i < c->nubuf; i++) {
    S3DUploadBuf* e = &c->ubuf[i];
    if (e->res == NULL || e->pending || s3d_ubuf_bound(c, e->res)) continue;
    if (e->bytes >= bytes) continue;
    e->res->Release();
    e->res = NULL;
    e->map = NULL;
    e->bytes = 0;
    e->pending = 0;
    e->fence = 0;
    return s3d_ubuf_new(c, bytes);
  }
  // Every entry is bound to a stream, a state no Stage3D program can reach: the
  // app holds S3D_MAX_STREAMS + 1 buffers at most. Report it, never fail silently.
  fprintf(stderr, "stage3d_d3d: upload pool saturated (%d buffers) for %u bytes\n",
          (int)S3D_UBUF_MAX, (unsigned)bytes);
  fflush(stderr);
  return NULL;
}

// Tie every buffer written since the last submit to the fence value that submission
// signed. Anything written before a submit is referenced by that submission (or a later
// one), so the value is always conservative -- and a buffer never referenced at all
// keeps fence 0, i.e. "the GPU has never seen me".
//
// NEVER stamps while a batch is open, which is what makes the rule above safe: a buffer
// written (or replaced) since the last submit is referenced by the OPEN batch, whose
// draws are recorded but NOT submitted, so no fence value can prove the GPU is finished
// with it. Stamping there hands the next upload a buffer whose contents the pending draw
// still reads. Measured on the Starling demo: the immediate list (texture uploads) stamped
// the first frame mid-batch, the next 12 button uploads all landed in ONE buffer, and 11
// of the 12 menu buttons vanished from every subsequent frame (Starling never re-uploads
// an unchanged QuadBatch, so the corrupted buffers survived the whole run).
static void s3d_stamp_uploads(S3DContext* c, uint64_t v) {
  if (c->listOpen) return;
  for (int i = 0; i < c->nubuf; i++)
    if (c->ubuf[i].pending) { c->ubuf[i].pending = 0; c->ubuf[i].fence = v; }
  // A cached stream bound by a submitted batch is only rewritable once THAT submission
  // completed, same rule as the pool above.
  if (c->vbc != NULL) {
    for (int i = 0; i < S3D_VBC_SLOTS; i++)
      if (c->vbc[i].pending) { c->vbc[i].pending = 0; c->vbc[i].fence = v; }
  }
  if (c->ibc != NULL) {
    for (int i = 0; i < S3D_IBC_SLOTS; i++)
      if (c->ibc[i].pending) { c->ibc[i].pending = 0; c->ibc[i].fence = v; }
  }
  // Compute storage buffers (M43): a buffer a submitted dispatch read is only
  // rewritable once THAT submission completed (see s3d_compute_bind_storage_buffer).
  for (int i = 0; i < S3D_MAX_CSBUF; i++)
    if (c->computeBuf[i].pending) { c->computeBuf[i].pending = 0; c->computeBuf[i].fence = v; }
}

// The batch being recorded already holds this buffer's GPU virtual address, so it is
// not reusable until that batch's fence lands.
static void s3d_mark_batch_ref(S3DContext* c, int ub) {
  if (ub >= 0 && ub < c->nubuf && c->ubuf[ub].res != NULL) c->ubuf[ub].pending = 1;
}

int s3d_upload_vertex(void* ctx, int stream, const double* data, int numVertices, int components) {
  if (ctx == NULL || stream < 0 || stream >= S3D_MAX_STREAMS) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (components < 1 || components > 4 || numVertices <= 0 || data == NULL) return 0;
  const size_t n = (size_t)numVertices * (size_t)components;
  // Convert straight into the pooled buffer. The old code malloc'd a float copy first,
  // and at megabytes of vertices per frame that malloc + memcpy was itself a visible
  // part of the frame.
  if (s3d_env("ASC_S3D_DUMP") && stream == 0 && components == 3) {
    static int pn = 0;
    if (pn < 40) {
      pn++;
      float lo[3] = { 1e30f, 1e30f, 1e30f }, hi[3] = { -1e30f, -1e30f, -1e30f };
      for (size_t q = 0; q < n; q += 3) {
        for (int k = 0; k < 3; k++) {
          const float v = (float)data[q + (size_t)k];
          if (v < lo[k]) lo[k] = v;
          if (v > hi[k]) hi[k] = v;
        }
      }
      fprintf(stderr, "S3DV nv=%d x[%.0f,%.0f] y[%.0f,%.0f] z[%.0f,%.0f]\n",
              numVertices, lo[0], hi[0], lo[1], hi[1], lo[2], hi[2]);
    }
  }
  S3DUploadBuf* b = s3d_acquire_upload(c, (UINT)(n * sizeof(float)));
  if (b == NULL) return 0;
  float* dst = (float*)b->map;
  for (size_t i = 0; i < n; i++) dst[i] = (float)data[i];
  b->pending = 1;
  if (c->listOpen && c->streams[stream].buf != NULL) s3d_mark_batch_ref(c, c->streams[stream].ub);
  c->streams[stream].buf = b->res;
  c->streams[stream].ub = (int)(b - c->ubuf);
  c->streams[stream].components = components;
  c->streams[stream].numVertices = numVertices;
  if (stream + 1 > c->numStreams) c->numStreams = stream + 1;
  return 1;
}

// Bind stream `stream` from an interleaved 32-bit-word vertex buffer WITHOUT
// re-uploading it when nothing changed. Called from Context3D_submit_ex for every
// bound VertexBuffer3D instead of the de-interleave-then-s3d_upload_vertex dance
// (which stays in the ABI for older generated C and is still the pooled fallback).
//   key    : VertexBuffer3D identity (pointer)
//   serial : VertexBuffer3D::uploadSerial (bumped by every uploadFromVector/ByteArray)
//   words  : o->raw->data (stride 32-bit words per vertex; floats or packed bytes4)
//   offset : word offset of this attribute, components 1..4, bytes4 -> 4
//   sv, nv : the uploaded window (startVertex / numVertices)
// Returns 1 when the stream is bound, 0 when the binding is rejected.
int s3d_bind_vertex_words(void* ctx, int stream, const void* key, unsigned serial,
                          const uint32_t* words, int stride, int offset, int components,
                          int bytes4, int sv, int nv) {
  if (ctx == NULL || stream < 0 || stream >= S3D_MAX_STREAMS) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (c->device == NULL || c->queue == NULL || c->fence == NULL) return 0;
  if (words == NULL) {
    // Stage3D unbind: the slot no longer feeds any draw. Clear the live pointer
    // (the cache entry keeps ownership of the upload resource).
    c->streams[stream].buf = NULL;
    c->streams[stream].ub = -1;
    c->streams[stream].components = 0;
    c->streams[stream].numVertices = 0;
    c->streams[stream].divisor = 0;
    return 1;
  }
  if (stride <= 0 || offset < 0 || components < 1 || components > 4 ||
      sv < 0 || nv <= 0)
    return 0;
  // bytes4 is ONE 32-bit word (four normalized bytes), not four words: `stride`
  // and `offset` count 32-bit words, so a color stream at the end of the
  // interleaved layout (Starling: position 2 + texCoords 2 + color 1: stride 5,
  // offset 4) must pass this test. Counting 4 components rejected it and the
  // draw silently lost the attribute.
  const int wordsNeeded = bytes4 ? 1 : components;
  if (offset + wordsNeeded > stride) return 0;
  if (bytes4) components = 4;
  const size_t n = (size_t)nv * (size_t)components;
  const UINT need = (UINT)(n * sizeof(float));
  const UINT cap = (need + 255u) & ~255u;
  if (c->vbc == NULL) c->vbc = (S3DVBEntry*)calloc(S3D_VBC_SLOTS, sizeof(S3DVBEntry));
  S3DVBEntry* e = NULL;
  if (c->vbc != NULL) {
    // Hash over the identity + binding signature, then linear probing: the first
    // empty slot in the window is the insertion target. Entries are never removed
    // (only replaced in place), so no probe chain is ever broken; a lookup scans the
    // whole window and stops only at an empty slot. A direct-mapped table thrashed
    // here: nyc-m36 has ~400 live streams and collided ~20% of its binds while most
    // slots sat empty.
    unsigned long long h = 1469598103934665603ULL;
    h = (h ^ (unsigned long long)(uintptr_t)key) * 1099511628211ULL;
    h = (h ^ (unsigned long long)(unsigned)(stream * 131 + offset * 17 +
                                            components * 5 + bytes4)) * 1099511628211ULL;
    h = (h ^ (unsigned long long)(unsigned)(stride * 1000003 + sv * 7 + nv)) * 1099511628211ULL;
    const unsigned home = (unsigned)((h >> 20) ^ h) & (S3D_VBC_SLOTS - 1);
    S3DVBEntry* empty = NULL;
    for (unsigned k = 0; k < 16; k++) {
      S3DVBEntry* c2 = &c->vbc[(home + k) & (S3D_VBC_SLOTS - 1)];
      if (!c2->used) { empty = c2; break; }
      if (c2->res != NULL && c2->key == key && c2->stream == stream &&
          c2->stride == stride && c2->offset == offset &&
          c2->components == components && c2->bytes4 == bytes4 && c2->sv == sv &&
          c2->nv == nv) {
        if (c2->serial == serial) {
          // Hit: same bytes, same binding. Rebinding is all a draw needs.
          c2->pending = 1;
          c2->slot = (unsigned)c->slot;   // keep slot == whose fence will be stamped
          c->streams[stream].buf = c2->res;
          c->streams[stream].ub = -1;
          c->streams[stream].components = components;
          c->streams[stream].numVertices = nv;
          if (stream + 1 > c->numStreams) c->numStreams = stream + 1;
          return 1;
        }
        // Same binding, new contents (a stream the app re-uploads every frame):
        // prefer the entry owned by THIS frame-in-flight slot. Its previous use was
        // three submissions ago, so the fence (or the slot wait below) has already
        // retired it; reusing it rewrites the mapped upload buffer in place instead
        // of allocating a fresh D3D12 resource + COM release every frame.
        if (c2->slot == (unsigned)c->slot) { e = c2; break; }
      }
    }
    if (e == NULL) {
      if (empty != NULL) e = empty;
      else {
        // Window full (the table is nearly full): reuse the home slot only when
        // nothing can still be reading its bytes; otherwise e stays NULL and the
        // pooled per-draw path below takes this bind.
        S3DVBEntry* c2 = &c->vbc[home];
        const uint64_t done0 = c->fence != NULL ? c->fence->GetCompletedValue() : 0;
        if (!c2->pending && (c2->fence == 0 || c2->fence <= done0)) e = c2;
      }
    }
  }
  // Miss: the entry is rewritten in place only when nothing can still be reading the
  // old bytes (not bound since the last submit and that submission completed);
  // otherwise a fresh buffer replaces it and the old one is deferred-released.
  // The current frame slot's previous submission was already waited for in
  // s3d_batch_begin, so a slot-matching entry is normally reusable here directly.
  if (e != NULL && e->used && e->res != NULL && e->cap >= need && !e->pending &&
      e->slot == (unsigned)c->slot && e->fence != 0 && c->fence != NULL &&
      c->fence->GetCompletedValue() < e->fence) {
    // Wait for the EXACT submission that last read this entry (its stamped fence),
    // not for the slot's latest fence. Rewriting the mapped upload buffer while that
    // submission still reads it intermittently killed the device (0x887a0006).
    if (c->fence->SetEventOnCompletion(e->fence, c->fenceEvent) == S_OK)
      WaitForSingleObjectEx(c->fenceEvent, INFINITE, FALSE);
  }
  const uint64_t done = c->fence != NULL ? c->fence->GetCompletedValue() : 0;
  const int reuse = e != NULL && e->used && e->res != NULL && e->cap >= need &&
                    !e->pending && (e->fence == 0 || e->fence <= done);
  ID3D12Resource* res = NULL;
  void* map = NULL;
  int own = 0;
  if (reuse) {
    res = e->res;
    map = e->map;
  }
  if (map == NULL && c->device != NULL) {
    D3D12_HEAP_PROPERTIES hp = {};
    hp.Type = D3D12_HEAP_TYPE_UPLOAD;
    D3D12_RESOURCE_DESC bd = {};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = cap;
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.SampleDesc.Count = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    ID3D12Resource* nr = NULL;
    void* nm = NULL;
    D3D12_RANGE rr = { 0, 0 };
    if (SUCCEEDED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                     D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                     __uuidof(ID3D12Resource), (void**)&nr)) &&
        nr != NULL && SUCCEEDED(nr->Map(0, &rr, &nm)) && nm != NULL) {
      res = nr;
      map = nm;
      own = 1;
    } else if (nr != NULL) {
      nr->Release();
    }
  }
  const int cached = map != NULL && e != NULL;
  int ub = -1;
  if (cached) {
    if (own) {
      if (e->used && e->res != NULL) s3d_defer_release(c, (IUnknown*)e->res);
      e->res = res;
      e->map = map;
      e->cap = cap;
      e->fence = 0;
    }
    e->used = 1;
    e->key = key;
    e->serial = serial;
    e->slot = (unsigned)c->slot;
    e->stream = stream;
    e->stride = stride;
    e->offset = offset;
    e->components = components;
    e->bytes4 = bytes4;
    e->sv = sv;
    e->nv = nv;
    e->pending = 1;
  } else {
    // Fallback: the pooled per-draw path (same bytes, same binding, no caching),
    // for an OOM or an unsupported device -- never a silently dropped draw.
    S3DUploadBuf* b = s3d_acquire_upload(c, need);
    if (b == NULL) return 0;
    res = b->res;
    map = b->map;
    ub = (int)(b - c->ubuf);
    b->pending = 1;
    int oldUb = c->streams[stream].ub;
    if (c->listOpen && c->streams[stream].buf != NULL && oldUb >= 0)
      s3d_mark_batch_ref(c, oldUb);
  }
  // De-interleave straight into the GPU copy: floats copy as raw words (the source
  // already holds float32), bytes4 expands each byte to [0,1] in RGBA lane order --
  // the exact conversion the emitter used to produce in doubles.
  float* dst = (float*)map;
  if (bytes4) {
    for (int v = 0; v < nv; v++) {
      unsigned w = words[(size_t)(sv + v) * (size_t)stride + (size_t)offset];
      dst[v * 4 + 0] = (float)(w & 0xFFu) / 255.0f;
      dst[v * 4 + 1] = (float)((w >> 8) & 0xFFu) / 255.0f;
      dst[v * 4 + 2] = (float)((w >> 16) & 0xFFu) / 255.0f;
      dst[v * 4 + 3] = (float)((w >> 24) & 0xFFu) / 255.0f;
    }
  } else if (offset == 0 && stride == components) {
    // Contiguous stream: one bulk copy. This is the common case for per-instance
    // attribute arrays, which are rewritten every frame.
    memcpy(dst, &words[(size_t)sv * (size_t)stride],
           (size_t)nv * (size_t)components * (size_t)sizeof(float));
  } else {
    for (int v = 0; v < nv; v++)
      memcpy(&dst[v * components],
             &words[(size_t)(sv + v) * (size_t)stride + (size_t)offset],
             (size_t)components * (size_t)sizeof(float));
  }
  c->streams[stream].buf = res;
  c->streams[stream].ub = ub;
  c->streams[stream].components = components;
  c->streams[stream].numVertices = nv;
  if (stream + 1 > c->numStreams) c->numStreams = stream + 1;
  return 1;
}

static unsigned s3d_dbg_max_index = 0;
static int s3d_dbg_num_indices = 0;
// Bind the index buffer WITHOUT re-uploading it when nothing changed. The cached GPU
// copy is keyed like the stream cache above (s3d_bind_vertex_words): buffer identity
// + content serial. Returns 1 when bound, 0 when rejected (the pool fallback inside
// still binds; 0 means nothing was bound).
int s3d_bind_index_words(void* ctx, const void* key, unsigned serial,
                         const uint32_t* data, int numIndices) {
  if (ctx == NULL || key == NULL || data == NULL || numIndices <= 0) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (c->device == NULL || c->queue == NULL || c->fence == NULL) return 0;
  if (s3d_env("ASC_S3D_DUMP")) {
    unsigned mx = 0;
    for (int q = 0; q < numIndices; q++) if (data[q] > mx) mx = data[q];
    s3d_dbg_max_index = mx; s3d_dbg_num_indices = numIndices;
  }
  const size_t nbytes = (size_t)numIndices * sizeof(uint32_t);
  const UINT cap = (UINT)((nbytes + 255u) & ~(size_t)255u);
  if (c->ibc == NULL) c->ibc = (S3DIBEntry*)calloc(S3D_IBC_SLOTS, sizeof(S3DIBEntry));
  S3DIBEntry* e = NULL;
  if (c->ibc != NULL) {
    unsigned long long h = 1469598103934665603ULL;
    h = (h ^ (unsigned long long)(uintptr_t)key) * 1099511628211ULL;
    const unsigned home = (unsigned)((h >> 20) ^ h) & (S3D_IBC_SLOTS - 1);
    S3DIBEntry* empty = NULL;
    for (unsigned k = 0; k < 16; k++) {
      S3DIBEntry* c2 = &c->ibc[(home + k) & (S3D_IBC_SLOTS - 1)];
      if (!c2->used) { empty = c2; break; }
      if (c2->res != NULL && c2->key == key && c2->numIndices == numIndices) {
        if (c2->serial == serial) {
          // Hit: same index words. Rebinding is all a draw needs.
          c2->pending = 1;
          c2->slot = (unsigned)c->slot;   // keep slot == whose fence will be stamped
          c->indexBuffer = c2->res;
          c->indexUb = -1;
          c->numIndices = numIndices;
          c->indexBytes = numIndices * 4;
          return 1;
        }
        // Same buffer, new contents: prefer the entry owned by this frame slot
        // (the same 3-slot ring as the vertex stream cache).
        if (c2->slot == (unsigned)c->slot) { e = c2; break; }
      }
    }
    if (e == NULL) {
      if (empty != NULL) e = empty;
      else {
        S3DIBEntry* c2 = &c->ibc[home];
        const uint64_t done0 = c->fence != NULL ? c->fence->GetCompletedValue() : 0;
        if (!c2->pending && (c2->fence == 0 || c2->fence <= done0)) e = c2;
      }
    }
  }
  if (e != NULL && e->used && e->res != NULL && e->cap >= cap && !e->pending &&
      e->slot == (unsigned)c->slot && e->fence != 0 && c->fence != NULL &&
      c->fence->GetCompletedValue() < e->fence) {
    if (c->fence->SetEventOnCompletion(e->fence, c->fenceEvent) == S_OK)
      WaitForSingleObjectEx(c->fenceEvent, INFINITE, FALSE);
  }
  const uint64_t done = c->fence != NULL ? c->fence->GetCompletedValue() : 0;
  const int reuse = e != NULL && e->used && e->res != NULL && e->cap >= cap &&
                    !e->pending && (e->fence == 0 || e->fence <= done);
  ID3D12Resource* res = NULL;
  void* map = NULL;
  int own = 0;
  if (reuse) {
    res = e->res;
    map = e->map;
  }
  if (map == NULL && c->device != NULL) {
    D3D12_HEAP_PROPERTIES hp = {};
    hp.Type = D3D12_HEAP_TYPE_UPLOAD;
    D3D12_RESOURCE_DESC bd = {};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = cap;
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.SampleDesc.Count = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    ID3D12Resource* nr = NULL;
    void* nm = NULL;
    D3D12_RANGE rr = { 0, 0 };
    if (SUCCEEDED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                     D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                     __uuidof(ID3D12Resource), (void**)&nr)) &&
        nr != NULL && SUCCEEDED(nr->Map(0, &rr, &nm)) && nm != NULL) {
      res = nr;
      map = nm;
      own = 1;
    } else if (nr != NULL) {
      nr->Release();
    }
  }
  const int cached = map != NULL && e != NULL;
  int ub = -1;
  if (cached) {
    if (own) {
      if (e->used && e->res != NULL && e->res != res) s3d_defer_release(c, (IUnknown*)e->res);
      e->res = res;
      e->map = map;
      e->cap = cap;
      e->fence = 0;
    }
    e->used = 1;
    e->key = key;
    e->serial = serial;
    e->slot = (unsigned)c->slot;
    e->numIndices = numIndices;
    e->pending = 1;
  } else {
    // Pooled per-draw fallback (same bytes, no caching), for an OOM or an
    // unsupported device -- never a silently dropped draw.
    S3DUploadBuf* b = s3d_acquire_upload(c, (UINT)nbytes);
    if (b == NULL) return 0;
    res = b->res;
    map = b->map;
    ub = (int)(b - c->ubuf);
    b->pending = 1;
    if (c->listOpen && c->indexBuffer != NULL && c->indexUb >= 0)
      s3d_mark_batch_ref(c, c->indexUb);
  }
  memcpy(map, data, nbytes);
  c->indexBuffer = res;
  c->indexUb = ub;
  c->numIndices = numIndices;
  c->indexBytes = numIndices * 4;
  return 1;
}

int s3d_upload_index(void* ctx, const uint32_t* data, int numIndices) {
  // The max-index scan that used to run here on every upload fed only the
  // ASC_S3D_DUMP print in s3d_draw: it walked the whole array (60k entries on the
  // big city chunks) inside every draw's submit. Computed only when that debug
  // dump is on.
  if (s3d_env("ASC_S3D_DUMP")) {
    unsigned mx = 0;
    for (int q = 0; q < numIndices; q++) if (data[q] > mx) mx = data[q];
    s3d_dbg_max_index = mx; s3d_dbg_num_indices = numIndices;
  }
  if (ctx == NULL || numIndices <= 0 || data == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  const size_t nbytes = (size_t)numIndices * sizeof(uint32_t);
  S3DUploadBuf* b = s3d_acquire_upload(c, (UINT)nbytes);
  if (b == NULL) return 0;
  memcpy(b->map, data, nbytes);
  b->pending = 1;
  if (c->listOpen && c->indexBuffer != NULL) s3d_mark_batch_ref(c, c->indexUb);
  c->indexBuffer = b->res;
  c->indexUb = (int)(b - c->ubuf);
  c->numIndices = numIndices;
  c->indexBytes = numIndices * 4;
  return 1;
}

int s3d_upload_constants(void* ctx, int isFragment, const double* data, int count) {
  if (ctx == NULL || count <= 0 || data == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (c->device == NULL || c->queue == NULL || c->fence == NULL) return 0;
  const UINT need = (UINT)count * 4u;
  if (need > S3D_CB_REGION) {
    // Loud, never silent (AGENTS.md 2.5): a file this large cannot fit one region,
    // and truncating it would hand the shader wrong constants. The AGAL constant
    // files are 256 registers, so this is unreachable with the generated C.
    fprintf(stderr, "stage3d_d3d: %s constants need %u bytes, one region holds %u\n",
            isFragment ? "fragment" : "vertex", need, (UINT)S3D_CB_REGION);
    fflush(stderr);
    return 0;
  }
  const int slot = c->slot;
  if (!s3d_ensure_cb(c, slot, isFragment, S3D_CB_BYTES)) return 0;
  UINT* cur = isFragment ? &c->cbCurF : &c->cbCurV;
  if (*cur + (UINT)S3D_CB_REGION > (UINT)S3D_CB_BYTES) {
    static int warned = 0;
    if (!warned) {
      warned = 1;
      fprintf(stderr, "stage3d_d3d: constant regions exhausted (%d uploads in one "
                      "frame) -- reusing the first region; the draws after this one "
                      "may read stale constants\n", S3D_DRAWS_PER_FRAME);
      fflush(stderr);
    }
    *cur = 0;
  }
  const UINT off = *cur;
  *cur = off + (UINT)S3D_CB_REGION;
  // The wait cannot be left to batch_begin: the FIRST upload of a frame happens
  // before anything opens the batch (the generated C uploads the register file
  // between the state setters and drawTriangles), so this is the only thing keeping
  // the CPU from overwriting a region the GPU may still be reading. For every later
  // upload of the same batch it is a no-op (the fence value is already satisfied).
  s3d_wait_slot(c, slot);
  float* dst = (float*)((char*)(isFragment ? c->fcMap[slot] : c->vcMap[slot]) + off);
  if (dst == NULL) return 0;
  const UINT n = need / 4u;
  for (UINT i = 0; i < n; i++) dst[i] = (float)data[i];
  if (isFragment) c->cbOffF = off; else c->cbOffV = off;
  return 1;
}

// ---- textures --------------------------------------------------------------

// Same as s3d_upload_region, for an RGBA16F surface: `src` is w*h texels of four
// half floats (8 bytes per texel) with the SAME channel order as the surface -- no
// swizzle, unlike the ARGB word the 8-bit path receives.
static int s3d_upload_region_half(S3DContext* c, S3DTexture* t, int w, int h, const void* src) {
  if (c == NULL || t == NULL || src == NULL || w <= 0 || h <= 0) return 0;
  if (!s3d_revive_texture(c, t)) return 0;
  const UINT rowPitch = s3d_align256((UINT)w * 8u);
  const UINT bytes = rowPitch * (UINT)h;

  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC bd = {};
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = bytes;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource* up = NULL;
  if (FAILED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                __uuidof(ID3D12Resource), (void**)&up)))
    return 0;
  void* map = NULL;
  D3D12_RANGE rr = { 0, 0 };
  if (FAILED(up->Map(0, &rr, &map)) || map == NULL) { up->Release(); return 0; }
  for (int j = 0; j < h; j++) {
    memcpy((uint8_t*)map + (size_t)j * rowPitch,
           (const uint8_t*)src + (size_t)j * (size_t)w * 8u,
           (size_t)w * 8u);
  }
  up->Unmap(0, NULL);

  s3d_batch_end(c, 1);   // same retirement as the BGRA path: open draws must not sample the overwrite
  if (FAILED(c->upAlloc->Reset())) { up->Release(); return 0; }
  if (FAILED(c->upList->Reset(c->upAlloc, NULL))) { up->Release(); return 0; }
  s3d_wait_idle(c);
  if (t->state != D3D12_RESOURCE_STATE_COPY_DEST) {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = t->res;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = t->state;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_COPY_DEST;
    c->upList->ResourceBarrier(1, &b);
    s3d_tex_state_all(t, D3D12_RESOURCE_STATE_COPY_DEST);
  }
  D3D12_TEXTURE_COPY_LOCATION dst = {};
  dst.pResource = t->res;
  dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
  dst.SubresourceIndex = 0;
  D3D12_TEXTURE_COPY_LOCATION srcLoc = {};
  srcLoc.pResource = up;
  srcLoc.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
  srcLoc.PlacedFootprint.Footprint.Format = t->format;
  srcLoc.PlacedFootprint.Offset = 0;
  srcLoc.PlacedFootprint.Footprint.Width = (UINT)w;
  srcLoc.PlacedFootprint.Footprint.Height = (UINT)h;
  srcLoc.PlacedFootprint.Footprint.Depth = 1;
  srcLoc.PlacedFootprint.Footprint.RowPitch = rowPitch;
  c->upList->CopyTextureRegion(&dst, 0, 0, 0, &srcLoc, NULL);
  {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = t->res;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    c->upList->ResourceBarrier(1, &b);
    s3d_tex_state_all(t, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  }
  const int ok = s3d_run_immediate(c);
  up->Release();
  return ok;
}

// Upload an rgbaHalfFloat texture (Context3DTextureFormat.RGBA_HALF_FLOAT).
void* s3d_texture_from_pixels_half(void* ctx, int width, int height, const void* rgba) {
  if (ctx == NULL || width <= 0 || height <= 0 || rgba == NULL) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  S3DTexture* t = s3d_make_texture_fmt(c, width, height, 1, 1, 0, 0, 1, DXGI_FORMAT_UNKNOWN, 0);
  if (t == NULL) return NULL;
  if (!s3d_upload_region_half(c, t, width, height, rgba)) {
    s3d_free_texture(c, t);
    return NULL;
  }
  t->hasChain = 0;
  return (void*)t;
}

// Upload pixels into a new texture and return its handle
void* s3d_texture_from_pixels(void* ctx, int width, int height, const uint32_t* argb) {
  if (ctx == NULL || width <= 0 || height <= 0 || argb == NULL) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  // The full mip chain is allocated up front: a D3D12 texture's descriptor is
  // immutable, so a level > 0 could otherwise never arrive later (which is how
  // away3d's MipmapGenerator uploads its chain, one level at a time). The cost is
  // 4/3 of the base image in VRAM, which Starling atlases pay whether or not they
  // ever sample a mip -- the same trade-off stage3d_glue.mm documents.
  int nlv = 1, dim = width > height ? width : height;
  while (dim > 1) { dim >>= 1; nlv++; }
  S3DTexture* t = s3d_make_texture(c, width, height, nlv, 1, 0, 0);
  if (t == NULL) return NULL;
  if (!s3d_upload_region(c, t, 0, width, height, argb, width)) {
    s3d_free_texture(c, t);
    return NULL;
  }
  t->hasChain = 0;   // freshly uploaded level 0 only
  if (s3d_env("ASC_S3D_DUMP")) {
    static int fn = 0;
    if (fn < 40) { fn++;
      fprintf(stderr, "S3DF p=%p w=%d h=%d mips=%d\n", (void*)t, width, height, t->mips); }
  }
  return (void*)t;
}

void* s3d_upload_texture(void* ctx, int unit, int width, int height, const uint32_t* argb) {
  if (ctx == NULL || unit < 0 || unit >= S3D_MAX_TEX) return NULL;
  void* tex = s3d_texture_from_pixels(ctx, width, height, argb);
  if (tex != NULL) {
    S3DContext* c = (S3DContext*)ctx;
    c->textures[unit] = (S3DTexture*)tex;   // borrowed; the caller owns the handle
    c->texHasMips[unit] = 0;
  }
  return tex;
}

void s3d_texture_upload_level(void* ctx, void* tex, int level, int lw, int lh,
                              const uint32_t* src, int srcW) {
  if (ctx == NULL || tex == NULL || src == NULL) return;
  if (level <= 0 || lw <= 0 || lh <= 0 || srcW < lw) return;
  S3DContext* c = (S3DContext*)ctx;
  S3DTexture* t = (S3DTexture*)tex;
  if (level >= t->mips) return;
  // The REGION rule is measured, not assumed (temp/mipprobe, adl 51.4.1, T5): the
  // level gets the source's TOP-LEFT lw x lh rectangle, read with the SOURCE's row
  // stride. The probe's source is horizontal stripes grey(32r+16) and level 1 read
  // back as 16,48,80,112 -- exactly source rows 0..3 -- while the two alternatives
  // predict 16,16,48,48 (tightly packed first lw*lh pixels) and 32,96,160,224
  // (whole-source rescale). This is what makes away3d's MipmapGenerator work: it
  // re-uses ONE full-size scratch bitmap, re-scaling level i into that bitmap's
  // top-left (W>>i)x(H>>i) rectangle before upload (MipmapGenerator.as).
  int okr = s3d_upload_region(c, t, level, lw, lh, src, srcW);
  if (s3d_env("ASC_S3D_DUMP")) {
    static int ln = 0;
    if (ln < 400) { ln++;
      fprintf(stderr, "S3DL p=%p lvl=%d lw=%d lh=%d mips=%d tw=%d ok=%d\n",
              (void*)t, level, lw, lh, t->mips, t->width, okr); }
  }
  if (okr) t->hasChain = 1;
}

void* s3d_upload_cube_texture(void* ctx, int unit, int size, const uint32_t* const* argb) {
  if (ctx == NULL || unit < 0 || unit >= S3D_MAX_TEX || size <= 0 || argb == NULL) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  int nlv = 1, dim = size;
  while (dim > 1) { dim >>= 1; nlv++; }
  if (nlv > 16) nlv = 16;
  S3DTexture* t = s3d_make_texture(c, size, size, nlv, 6, 0, 0);
  if (t == NULL) return NULL;
  uint32_t* levels[16] = {};
  for (int l = 0; l < nlv; l++) {
    const int d = size >> l;
    levels[l] = (uint32_t*)malloc(sizeof(uint32_t) * (size_t)d * (size_t)d);
    if (levels[l] == NULL) {
      for (int k = 0; k < l; k++) free(levels[k]);
      s3d_free_texture(c, t);
      return NULL;
    }
  }
  // AGAL/Stage3D face order is +X, -X, +Y, -Y, +Z, -Z, which is the slice order of
  // a D3D12 texture cube; subresource index = mip + slice * mipLevels.
  for (int face = 0; face < 6; face++) {
    if (argb[face] == NULL) {
      for (int l = 0; l < nlv; l++) free(levels[l]);
      s3d_free_texture(c, t);
      return NULL;
    }
    memcpy(levels[0], argb[face], sizeof(uint32_t) * (size_t)size * (size_t)size);
    s3d_cube_mips(levels, nlv, size);
    for (int l = 0; l < nlv; l++) {
      const int d = size >> l;
      if (!s3d_upload_region(c, t, l + face * nlv, d, d, levels[l], d)) {
        for (int k = 0; k < nlv; k++) free(levels[k]);
        s3d_free_texture(c, t);
        return NULL;
      }
    }
  }
  for (int l = 0; l < nlv; l++) free(levels[l]);
  t->hasChain = 1;         // the chain was built here
  c->textures[unit] = t;   // borrowed; the caller owns the handle
  c->texHasMips[unit] = 1;
  return (void*)t;
}

// ---- programs --------------------------------------------------------------

static int s3d_compile_stage(S3DContext* c, const char* src, const char* entry, const char* profile,
                             ID3DBlob** out, char* errbuf, int errbuf_size) {
  ID3DBlob* blob = NULL;
  ID3DBlob* errs = NULL;
  // 0 = vs, 1 = ps, 2 = cs (M43). The kind is both part of the cache key and the
  // discriminator: the same source text cannot be mistaken for another stage.
  const int isPs = (profile != NULL && profile[0] == 'p') ? 1 : ((profile != NULL && profile[0] == 'c') ? 2 : 0);
  unsigned long long h = 1469598103934665603ULL;
  for (const char* p = src; *p; p++) { h ^= (unsigned char)*p; h *= 1099511628211ULL; }
  h ^= (isPs == 1 ? 0x9E3779B97F4A7C15ULL : (isPs == 2 ? 0xC2B2AE3D27D4EB4FULL : 0ULL)) + 1ULL; h *= 1099511628211ULL;
  if (c != NULL) {
    for (int i = 0; i < c->stageCacheN; i++) {
      if (c->stageCache[i].hash != h || c->stageCache[i].ps != isPs) continue;
      ID3DBlob* hit = c->stageCache[i].blob;
      hit->AddRef();
      *out = hit;
      return 1;
    }
  }
  // D3DCOMPILE_FP_CONTRACT_OFF mirrors clang's -ffp-contract=off: shaders keep IEEE
  // mul/add rounding instead of fusing into FMA and changing observable results.
#ifdef D3DCOMPILE_FP_CONTRACT_OFF
  const UINT d3dcFlags = D3DCOMPILE_FP_CONTRACT_OFF;
#else
  const UINT d3dcFlags = 0;
#endif
  const HRESULT hr = D3DCompile(src, strlen(src), NULL, NULL, NULL, entry, profile, d3dcFlags, 0, &blob, &errs);
  if (FAILED(hr) || blob == NULL) {
    const char* msg = (errs != NULL) ? (const char*)errs->GetBufferPointer() : "(no message)";
    fprintf(stderr, "stage3d_d3d: %s compile failed: %s\n", profile, msg);
    fflush(stderr);
    if (errbuf && errbuf_size > 0) snprintf(errbuf, errbuf_size, "%s: %s", profile, msg);
    if (errs) errs->Release();
    if (blob) blob->Release();
    return 0;
  }
  if (errs) errs->Release();
  if (c != NULL && c->stageCacheN < S3D_STAGE_CACHE) {
    c->stageCache[c->stageCacheN].hash = h;
    c->stageCache[c->stageCacheN].ps = isPs;
    c->stageCache[c->stageCacheN].blob = blob;
    blob->AddRef();
    c->stageCacheN++;
  }
  *out = blob;
  return 1;
}

int s3d_compile(void* ctx, void* key, const char* vs_hlsl, const char* fs_hlsl,
                char* errbuf, int errbuf_size) {
  if (ctx == NULL || vs_hlsl == NULL || fs_hlsl == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  // Any program switch leaves the other channel: the native uniform model (named
  // `$Globals` slots) and the AGAL one (a 256-register file) are not interchangeable,
  // and a draw that mixed them would read whatever the other stage last staged.
  c->nativeMode = 0;
  c->nr = NULL;
  // Fast path: same key AND the same two source pointers as the cached compile. The
  // text is immutable for as long as the caller owns it, so neither the FNV pass nor
  // the SV_Target scan can answer anything new.
  if (key != NULL) {
    for (int i = 0; i < c->nprogs; i++) {
      S3DProg* e = &c->progs[i];
      if (!e->used || e->key != key) continue;
      if (e->vs != NULL && e->ps != NULL && e->srcVsPtr == vs_hlsl && e->srcFsPtr == fs_hlsl) {
        c->live = i;
        e->stamp = ++c->progstamp;
        return 1;
      }
      break;
    }
  }
  // FNV-1a over both sources: the Program3D pointer alone is not enough, because
  // Stage3D lets the SAME Program3D be re-uploaded with new bytecode
  // (Program3D.upload), which must recompile rather than silently reuse the stale
  // pipeline.
  unsigned long long h = 1469598103934665603ULL;
  for (const char* p = vs_hlsl; *p; p++) { h ^= (unsigned char)*p; h *= 1099511628211ULL; }
  h ^= 0xFFULL; h *= 1099511628211ULL;   // separator: vs and fs must not be confusable
  for (const char* p = fs_hlsl; *p; p++) { h ^= (unsigned char)*p; h *= 1099511628211ULL; }

  if (s3d_env("ASC_S3D_DUMP")) {
    fprintf(stderr, "=== HLSL VERTEX ===\n%s\n=== HLSL FRAGMENT ===\n%s\n=== END HLSL ===\n",
            vs_hlsl, fs_hlsl);
  }
  S3DProg* pr = NULL;
  const int ncol = s3d_fs_ncolor(fs_hlsl);
  if (key != NULL) {
    int idx = -1;
    for (int i = 0; i < c->nprogs; i++) if (c->progs[i].used && c->progs[i].key == key) { idx = i; break; }
    if (idx >= 0 && c->progs[idx].srcHash == h && c->progs[idx].vs != NULL && c->progs[idx].ps != NULL) {
      // Already compiled from exactly this source: bind it instead of rebuilding.
      c->live = idx;
      c->progs[idx].stamp = ++c->progstamp;
      c->progs[idx].ncolor = ncol;
      c->progs[idx].srcVsPtr = vs_hlsl;
      c->progs[idx].srcFsPtr = fs_hlsl;
      return 1;
    }
    if (idx < 0) {
      if (c->nprogs < S3D_MAX_PROGRAMS) {
        idx = c->nprogs++;
        memset(&c->progs[idx], 0, sizeof(S3DProg));
      } else {
        idx = 0;
        for (int i = 1; i < c->nprogs; i++) if (c->progs[i].stamp < c->progs[idx].stamp) idx = i;
      }
    }
    s3d_prog_release(&c->progs[idx]);
    c->progs[idx].used = 1;
    c->progs[idx].key = key;
    c->progs[idx].srcHash = h;
    c->progs[idx].srcVsPtr = vs_hlsl;
    c->progs[idx].srcFsPtr = fs_hlsl;
    c->progs[idx].stamp = ++c->progstamp;
    pr = &c->progs[idx];
    c->live = idx;
  } else {
    // No identity to cache under (NULL key): the previous keyless program is
    // unreachable, so it is released rather than kept alive.
    s3d_prog_release(&c->keyless);
    pr = &c->keyless;
    c->live = S3D_LIVE_KEYLESS;
  }

  pr->ncolor = ncol;
  c->statCompiles++;
  if (!s3d_compile_stage(c, vs_hlsl, "vs_main", "vs_5_1", &pr->vs, errbuf, errbuf_size)) {
    c->live = S3D_LIVE_NONE;
    return 0;
  }
  if (!s3d_compile_stage(c, fs_hlsl, "fs_main", "ps_5_1", &pr->ps, errbuf, errbuf_size)) {
    if (pr->vs) { pr->vs->Release(); pr->vs = NULL; }
    c->live = S3D_LIVE_NONE;
    return 0;
  }
  return 1;
}

// ---- render state ----------------------------------------------------------

void s3d_clear(void* ctx, float r, float g, float b, float a, float depth,
               unsigned int stencil, int maskBits) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->clearR = r; c->clearG = g; c->clearB = b; c->clearA = a;
  c->clearDepthValue = depth;
  c->clearStencilValue = stencil & 0xFFu;
  // Stage3D's clear() is NOT an immediate clear; it records the colour and the next
  // drawTriangles applies it. Starling clears once per frame and then issues many
  // draws, so a per-draw clear would erase every previous batch.
  // The Context3DClearMask bits (COLOR=1/DEPTH=2/STENCIL=4) select which
  // attachments are cleared.
  c->clearPending = 1;
  c->clearColor = (maskBits & 1) ? 1 : 0;
  c->clearDepth = (maskBits & 2) ? 1 : 0;
  c->clearStencil = (maskBits & 4) ? 1 : 0;
}

// The setters below are called before EVERY batch, usually with the same values, so
// they return early when nothing changed; the state itself is baked into the
// pipeline the next draw selects, not applied here.
void s3d_set_depth(void* ctx, int depthMask, const char* compareMode) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  if (c->depthWrite == depthMask && s3d_streq(c->depthCompare, compareMode)) return;
  c->depthWrite = depthMask;
  c->depthCompare = compareMode;
}
void s3d_set_cull(void* ctx, const char* face) {
  if (ctx == NULL) return;
  ((S3DContext*)ctx)->cullMode = face;
}
void s3d_set_color_mask(void* ctx, int r, int g, int b, int a) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->colorMaskR = r ? 1 : 0;
  c->colorMaskG = g ? 1 : 0;
  c->colorMaskB = b ? 1 : 0;
  c->colorMaskA = a ? 1 : 0;
}
void s3d_set_stencil(void* ctx, const char* face, const char* compare, const char* bothPass,
                     const char* depthFail, const char* dpFail) {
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
}
void s3d_set_stencil_ref(void* ctx, unsigned int ref, unsigned int readMask, unsigned int writeMask) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->stencilRef = ref & 0xFFu;
  // Stage3D's read/write masks default to 8 bits all-ones, and a caller passing 0
  // means "unset" in practice (Starling never passes masks), so 0 keeps the value.
  c->stencilReadMask = (readMask != 0) ? (readMask & 0xFFu) : c->stencilReadMask;
  c->stencilWriteMask = (writeMask != 0) ? (writeMask & 0xFFu) : c->stencilWriteMask;
}
void s3d_set_sampler_state_i(void* ctx, int unit, int filter, int wrap, int mip) {
  if (ctx == NULL || unit < 0 || unit >= S3D_MAX_TEX) return;
  S3DContext* c = (S3DContext*)ctx;
  if (filter < 0 || filter > 1) filter = 0;
  if (wrap < 0 || wrap > 1) wrap = 0;
  if (mip < 0 || mip > 2) mip = 0;
  c->samplerFilter[unit] = filter;
  c->samplerWrap[unit] = wrap;
  c->samplerMip[unit] = mip;
  c->samplerStateSet[unit] = 1;
}
// setSamplerStateAt(unit, wrap, filter, mipfilter): the AS3 side passes enum
// *strings*, which decode to the same ints s3d_set_sampler_state_i takes. Stage3D
// keeps ONE per-unit sampler state, written by both this call and the AGAL `tex`
// path (s3d_set_sampler_state_i, driven by Context3D_setProgram); they must share
// that storage -- whichever runs last wins, which is measured AIR behaviour
// (temp/sampprobe: a setSamplerStateAt after setProgram wins, one before loses).
void s3d_set_sampler_state(void* ctx, int unit, const char* wrap, const char* filter, const char* mipfilter) {
  int f = 0, w = 0, m = 0;
  if (filter != NULL && !strcmp(filter, "nearest")) f = 1;
  if (wrap != NULL && !strcmp(wrap, "repeat")) w = 1;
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
// Record the blend factors for the draws that follow. They take effect at the
// next draw, which selects the pipeline carrying this pair (s3d_select_pso) --
// Stage3D is a state machine and setBlendFactors may change between two draws
// that share one Program3D.
void s3d_set_blend(void* ctx, const char* sourceFactor, const char* destFactor) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  c->blendSource = sourceFactor;
  c->blendDest = destFactor;
}
void s3d_set_instance_count(void* ctx, int n) {
  if (ctx == NULL) return;
  ((S3DContext*)ctx)->instanceCount = n > 0 ? n : 1;
}
// E6 instancing: per-stream step rate. divisor 0 = one row per vertex (the
// Stage3D default); any divisor > 0 = one row per instance (D3D12 accepts only 1
// for per-instance data at feature level 11_0, so anything > 0 is normalised to 1).
// The PSO key reads streams[].divisor (s3d_select_pso), so a later draw with the
// other class picks a different pipeline instead of reusing a mismatched layout.
void s3d_set_vertex_divisor(void* ctx, int stream, int divisor) {
  if (ctx == NULL) return;
  if (stream < 0 || stream >= S3D_MAX_STREAMS) return;
  ((S3DContext*)ctx)->streams[stream].divisor = divisor > 0 ? 1 : 0;
}

// ---- descriptors -----------------------------------------------------------

static void s3d_write_srv(S3DContext* c, UINT index, S3DTexture* t) {
  D3D12_CPU_DESCRIPTOR_HANDLE h = c->srvHeap->GetCPUDescriptorHandleForHeapStart();
  h.ptr += (SIZE_T)index * c->srvInc;
  if (t == NULL) t = c->dummy;
  D3D12_SHADER_RESOURCE_VIEW_DESC sd = {};
  sd.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sd.Format = t->format;
  // Depth resources carry a DSV format (D32_FLOAT / D16_UNORM / D24_UNORM_S8_UINT),
  // which is illegal for CreateShaderResourceView: D3D12 returns E_INVALIDARG and
  // the descriptor slot stays zeroed/stale. Shader reads of depth32f/depth16 via
  // sampler2D must view the resource as the matching float R format instead.
  if (t->isDepth) {
    if (t->format == DXGI_FORMAT_D32_FLOAT) sd.Format = DXGI_FORMAT_R32_FLOAT;
    else if (t->format == DXGI_FORMAT_D16_UNORM) sd.Format = DXGI_FORMAT_R16_UNORM;
    else if (t->format == DXGI_FORMAT_D24_UNORM_S8_UINT) sd.Format = DXGI_FORMAT_R24_UNORM_X8_TYPELESS;
  }
  if (t->faces == 6) {
    sd.ViewDimension = D3D12_SRV_DIMENSION_TEXTURECUBE;
    sd.TextureCube.MipLevels = (UINT)-1;
    sd.TextureCube.MostDetailedMip = 0;
  } else {
    sd.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
    sd.Texture2D.MipLevels = (UINT)-1;
    sd.Texture2D.MostDetailedMip = 0;
    sd.Texture2D.PlaneSlice = 0;
  }
  c->device->CreateShaderResourceView(t->res, &sd, h);
}
static void s3d_write_sampler_state(S3DContext* c, UINT index, int filter, int wrap, int mip) {
  D3D12_CPU_DESCRIPTOR_HANDLE h = c->smpHeap->GetCPUDescriptorHandleForHeapStart();
  h.ptr += (SIZE_T)index * c->smpInc;
  D3D12_SAMPLER_DESC sd = {};
  // D3D12 has no "mip filtering off" filter enum the way Metal has
  // MTLSamplerMipFilterNotMipmapped, so MIPNONE (Stage3D's default, and what the
  // AGAL `tex` flags encode as 0) is expressed by clamping MaxLOD to 0: every
  // sample then comes from level 0 whatever the derivatives say. That is also what
  // keeps a chain-less texture from being sampled out of its unwritten levels.
  if (mip == 0) {
    sd.Filter = (filter == 1) ? D3D12_FILTER_MIN_MAG_MIP_POINT : D3D12_FILTER_MIN_MAG_MIP_LINEAR;
    sd.MaxLOD = 0.0f;
  } else if (mip == 1) {
    sd.Filter = (filter == 1) ? D3D12_FILTER_MIN_MAG_MIP_POINT : D3D12_FILTER_MIN_MAG_LINEAR_MIP_POINT;
    sd.MaxLOD = 3.402823466e+38f;   // FLT_MAX
  } else {
    sd.Filter = (filter == 1) ? D3D12_FILTER_MIN_MAG_POINT_MIP_LINEAR : D3D12_FILTER_MIN_MAG_MIP_LINEAR;
    sd.MaxLOD = 3.402823466e+38f;
  }
  sd.AddressU = sd.AddressV = sd.AddressW =
      (wrap == 1) ? D3D12_TEXTURE_ADDRESS_MODE_WRAP : D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
  sd.ComparisonFunc = D3D12_COMPARISON_FUNC_NEVER;
  sd.MinLOD = 0.0f;
  sd.MipLODBias = 0.0f;
  sd.MaxAnisotropy = 1;
  sd.BorderColor[0] = sd.BorderColor[1] = sd.BorderColor[2] = sd.BorderColor[3] = 0.0f;
  c->device->CreateSampler(&sd, h);
}

// One sampler descriptor for the shared table (AGAL arm, and the native vertex
// stage); the fragment stage reads its own per-stage state.
static void s3d_write_sampler(S3DContext* c, UINT index, int unit) {
  int filter = 0, wrap = 0, mip = 0;
  if (c->samplerStateSet[unit]) {
    filter = c->samplerFilter[unit];
    wrap = c->samplerWrap[unit];
    mip = c->samplerMip[unit];
  }
  s3d_write_sampler_state(c, index, filter, wrap, mip);
}
static void s3d_write_sampler_stage(S3DContext* c, UINT index, int stage, int unit) {
  int filter = 0, wrap = 0, mip = 0;
  if (c->nativeSmpSet[stage][unit]) {
    filter = c->nativeSmpFilter[stage][unit];
    wrap = c->nativeSmpWrap[stage][unit];
    mip = c->nativeSmpMip[stage][unit];
  }
  s3d_write_sampler_state(c, index, filter, wrap, mip);
}

// Allocate the next SRV / sampler descriptor block of the current frame slot.
static UINT s3d_srv_block_n(S3DContext* c, UINT n) {
  UINT base = c->srvCursor;
  if (base + n > c->srvSlotBase + S3D_DESCS_PER_FRAME) {
    static int warned = 0;
    if (!warned && s3d_env("ASC_S3D_DUMP")) {
      warned = 1;
      fprintf(stderr, "stage3d_d3d: descriptor arena full (%d texture-switching draws per "
                      "frame budget) -- reusing the frame's first block\n", S3D_DRAWS_PER_FRAME);
      fflush(stderr);
    }
    base = c->srvSlotBase;
  }
  c->srvCursor = base + n;
  return base;
}
static UINT s3d_srv_block(S3DContext* c) { return s3d_srv_block_n(c, S3D_MAX_TEX); }
static UINT s3d_smp_block(S3DContext* c, unsigned long long key) {
  for (int i = 0; i < c->smpCfgN; i++) if (c->smpCfgKey[i] == key) return c->smpCfgBase[i];
  if (c->smpCfgN >= S3D_MAX_SMPLCFG) {
    // Not silent (AGENTS.md 2.5): the heap cannot grow, so the draw is about to be
    // sampled with some other state's samplers. Unreachable in practice -- a frame
    // would have to use 256 different sampler-state vectors.
    static int warned = 0;
    if (!warned) {
      warned = 1;
      fprintf(stderr, "stage3d_d3d: sampler table cache full (%d distinct states) -- "
                      "reusing the first block; saved sampler state may be wrong\n",
              S3D_MAX_SMPLCFG);
      fflush(stderr);
    }
    return c->smpCfgBase[0];
  }
  const UINT base = (UINT)c->smpCfgN * 2 * S3D_MAX_TEX;
  for (int i = 0; i < S3D_MAX_TEX; i++) {
    if (c->nativeMode) {
      // Both halves carry the channel's own per-stage state: the AGAL arm's shared
      // vector says nothing about what a native program bound.
      s3d_write_sampler_stage(c, base + (UINT)i, 0, i);
      s3d_write_sampler_stage(c, base + (UINT)(S3D_MAX_TEX + i), 1, i);
    } else {
      s3d_write_sampler(c, base + (UINT)i, i);
    }
  }
  c->smpCfgKey[c->smpCfgN] = key;
  c->smpCfgBase[c->smpCfgN] = base;
  c->smpCfgN++;
  return base;
}

// ---- draw ------------------------------------------------------------------

// Encode one draw into the frame's batch. Clears are applied here, because
// Stage3D's clear() only records the values.
int s3d_draw(void* ctx, int numTriangles) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (c->device == NULL || c->list == NULL || c->queue == NULL || c->fence == NULL) return 0;
  if (numTriangles <= 0) return 0;

  // AIR fidelity: a mip-filtered sampler (miplinear/mipnearest) on a texture that
  // has NO mip chain makes AIR drop the entire draw -- the target keeps whatever was
  // there (measured in temp/sampprobe A6: a 2x2 level-0-only texture read back as
  // the clear colour, while the same texture with <2d,linear,nomip> drew normally).
  // Sampling level 0 with a clamped derivative instead would be a silent divergence
  // in the opposite direction: it renders an aliased image where AIR renders
  // nothing. Depth/stencil need no handling: they are only attached to a pass that
  // actually draws.
  for (int i = 0; i < S3D_MAX_TEX; i++) {
    if (c->samplerStateSet[i] && c->samplerMip[i] != 0 && c->texHasMips[i] == 0 &&
        c->textures[i] != NULL) {
      if (s3d_env("ASC_S3D_DUMP"))
        fprintf(stderr, "S3D(d3d) mip-drop: unit %d asks for mipmaps but the bound texture "
                        "has no chain (AIR drops the draw)\n", i);
      // AIR still clears the frame it dropped into (the A6 probe read back the clear
      // colour), so consume the pending COLOUR clear here instead of letting the
      // frame keep the previous frame's pixels when every draw in it is dropped.
      if (c->clearPending && c->clearColor && s3d_batch_begin(c)) {
        S3DTexture* t = s3d_cur_target(c);
        if (t != NULL && t->rtvSlot >= 0) {
          if (!s3d_bind_target(c, t, 0)) return 0;
          const float cc[4] = { c->clearR, c->clearG, c->clearB, c->clearA };
          c->list->ClearRenderTargetView(s3d_rtv_cpu(c, t->rtvSlot), cc, 0, NULL);
          for (int i = 1; i < c->rtCount; i++)
            if (c->rtSlots[i] != NULL && c->rtSlots[i]->rtvSlot >= 0)
              c->list->ClearRenderTargetView(s3d_rtv_cpu(c, c->rtSlots[i]->rtvSlot), cc, 0, NULL);
        }
        c->clearColor = 0;
        c->clearPending = 0;
      }
      return 0;
    }
  }

  S3DProg* pr = s3d_live_prog(c);
  if (pr == NULL || pr->vs == NULL || pr->ps == NULL) return 0;
  if (c->numStreams == 0) return 0;

  const int dsNeeded = s3d_ds_needed(c);
  // Native draws have no AGAL register file: their constants are the staged
  // `$Globals` block, copied into a fresh region of the same buffer the AGAL path
  // uses (see s3d_native_upload_globals).
  if (c->nativeMode && !s3d_native_upload_globals(c)) return 0;
  ID3D12PipelineState* pso = s3d_select_pso(c, pr);
  if (pso == NULL) return 0;
  if (!s3d_batch_begin(c)) return 0;

  S3DTexture* t = s3d_cur_target(c);
  if (t == NULL || t->rtvSlot < 0) return 0;
  const int drawMip = (c->nativeMode && c->nativeColors[0] != NULL) ? c->nativeMipLevel : 0;
  if (!s3d_bind_target(c, t, dsNeeded)) return 0;

  // Clear semantics, matching stage3d_glue.mm deliberately: the colour clear
  // applies to the first draw after clear() whatever the depth state is; the
  // depth/stencil clear is consumed by the first draw that actually ATTACHES the
  // depth buffer, so a scene whose first draw needs no depth still has depth
  // cleared before the first draw that does (AIR clears at clear() time, so this is
  // the reading that cannot lose the clear).
  if (c->clearPending && c->clearColor) {
    const float cc[4] = { c->clearR, c->clearG, c->clearB, c->clearA };
    if (c->nativeMode && c->nativeNColor > 0 && c->nativeColors[0] != NULL) {
      // Native MRT (Context3DNative.setRenderTargets): previously only colors[0]
      // (renderOverride t) was cleared and the rtSlots loop was skipped, leaving
      // G-buffer attachments 1..5 with stale pixels on background/sky texels.
      // Clear EVERY native colour attachment at the live mip level.
      for (int i = 0; i < c->nativeNColor; i++) {
        S3DTexture* ct = c->nativeColors[i];
        if (ct == NULL) continue;
        const int cr = s3d_rtv_for_mip(c, ct, drawMip);
        if (cr >= 0) c->list->ClearRenderTargetView(s3d_rtv_cpu(c, cr), cc, 0, NULL);
      }
    } else {
      c->list->ClearRenderTargetView(s3d_rtv_cpu(c, s3d_rtv_for_mip(c, t, drawMip)), cc, 0, NULL);
      // MRT：clear 作用于全部活跃附件（adl 实测：双 slot clear 蓝后单 oc draw
      // 被丢，rt1 保留蓝）。
      for (int i = 1; i < c->rtCount; i++)
        if (c->rtSlots[i] != NULL && c->rtSlots[i]->rtvSlot >= 0)
          c->list->ClearRenderTargetView(s3d_rtv_cpu(c, c->rtSlots[i]->rtvSlot), cc, 0, NULL);
    }
    c->clearColor = 0;
  }
  // AIR 实测（temp/mrtprobe/air）：活跃 slot 数超过程序输出数 ⇒ 整笔 draw 静默
  // 丢弃（clear 已生效）。放在 clear 消费之后，保证目标留下 clear 色。
  if (!c->nativeMode && c->rtCount > pr->ncolor) return 0;
  // Native channel, opposite direction (same reasoning as stage3d_glue.mm): an output
  // the target set has no attachment for cannot be written, so name the mismatch
  // instead of letting the draw vanish. Binding more targets than the program writes
  // stays legal -- each native attachment keeps its own contents.
  if (c->nativeMode && c->nativeProgNColor > c->nativeNColor) {
    fprintf(stderr, "stage3d_d3d: native program writes %d colour attachments but the "
                    "target set binds %d; the draw is dropped\n",
            c->nativeProgNColor, c->nativeNColor);
    fflush(stderr);
    return 0;
  }
  if (dsNeeded && (c->clearDepth || c->clearStencil)) {
    S3DTexture* ds = (c->nativeMode && c->nativeDepth != NULL) ? c->nativeDepth
                    : ((c->renderOverride != NULL) ? c->rtDepth : c->depth);
    if (ds != NULL && ds->dsvSlot >= 0) {
      UINT fl = 0;
      if (c->clearDepth) fl |= D3D12_CLEAR_FLAG_DEPTH;
      if (c->clearStencil) fl |= D3D12_CLEAR_FLAG_STENCIL;
      c->list->ClearDepthStencilView(s3d_dsv_cpu(c, ds->dsvSlot),
                                     (D3D12_CLEAR_FLAGS)fl, c->clearDepthValue,
                                     (UINT8)c->clearStencilValue, 0, NULL);
    }
    c->clearDepth = 0;
    c->clearStencil = 0;
  }
  if (!c->clearColor && !c->clearDepth && !c->clearStencil) c->clearPending = 0;

  if (s3d_env("ASC_S3D_DUMP")) {
    static int dn = 0;
    if (dn < 60) { dn++;
      fprintf(stderr, "S3DM nv0=%d comp0=%d nv1=%d ni=%d maxIdx=%u tris=%d\n",
              c->streams[0].numVertices, c->streams[0].components,
              c->streams[1].numVertices, s3d_dbg_num_indices,
              s3d_dbg_max_index, numTriangles); }
  }
  if (s3d_env("ASC_S3D_DUMP")) {
    fprintf(stderr, "S3DDRAW(d3d) nat=%d tris=%d streams=%d depth=(%s,w=%d) cull=%s blend=(%s,%s) "
                    "cmask=%d%d%d%d cbV=%u cbF=%u comp=%lu\n", c->nativeMode, numTriangles, c->numStreams,
            c->depthCompare ? c->depthCompare : "null", c->depthWrite,
            c->cullMode ? c->cullMode : "null",
            c->blendSource ? c->blendSource : "null",
            c->blendDest ? c->blendDest : "null",
            c->colorMaskR, c->colorMaskG, c->colorMaskB, c->colorMaskA,
            (unsigned)c->cbOffV, (unsigned)c->cbOffF,
            (unsigned long)c->statCompiles);
    fflush(stderr);
  }

  c->list->SetGraphicsRootSignature(c->rootSig);
  c->list->SetPipelineState(pso);

  int tw = t->width >> drawMip; if (tw < 1) tw = 1;
  int th = t->height >> drawMip; if (th < 1) th = 1;
  D3D12_VIEWPORT vp = {};
  vp.Width = (float)tw;
  vp.Height = (float)th;   // positive: no Y flip, like the Metal backend
  vp.MinDepth = 0.0f;
  vp.MaxDepth = 1.0f;
  D3D12_RECT sc = {};
  if (c->scissorOn) {
    int x = c->scissorX, y = c->scissorY, w = c->scissorW, h = c->scissorH;
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x > tw) x = tw;
    if (y > th) y = th;
    if (w < 0) w = 0;
    if (h < 0) h = 0;
    if (x + w > tw) w = tw - x;
    if (y + h > th) h = th - y;
    sc.left = x; sc.top = y; sc.right = x + w; sc.bottom = y + h;
  } else {
    sc.left = 0; sc.top = 0; sc.right = tw; sc.bottom = th;
  }
  c->list->RSSetViewports(1, &vp);
  c->list->RSSetScissorRects(1, &sc);

  c->list->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  // One binding call PER SLOT, so the slot number always equals the AGAL attribute
  // number: the generated C binds its streams by attribute index and the HLSL VSIn
  // declares TEXCOORD{i} at slot i, so gaps (stream 2 used, stream 1 not) must not
  // compact the array.
  UINT boundStreams = 0;
  for (int i = 0; i < S3D_MAX_STREAMS; i++) {
    if (c->streams[i].buf == NULL || c->streams[i].components <= 0) continue;
    D3D12_VERTEX_BUFFER_VIEW vb = {};
    vb.BufferLocation = c->streams[i].buf->GetGPUVirtualAddress();
    vb.SizeInBytes = (UINT)(c->streams[i].numVertices * c->streams[i].components * 4);
    vb.StrideInBytes = (UINT)(c->streams[i].components * 4);
    c->list->IASetVertexBuffers((UINT)i, 1, &vb);
    boundStreams++;
  }
  if (boundStreams == 0) return 0;
  if (c->indexBuffer != NULL) {
    D3D12_INDEX_BUFFER_VIEW ibv = {};
    ibv.BufferLocation = c->indexBuffer->GetGPUVirtualAddress();
    ibv.SizeInBytes = (UINT)c->indexBytes;
    ibv.Format = DXGI_FORMAT_R32_UINT;
    c->list->IASetIndexBuffer(&ibv);
  }

  // Texture + sampler tables. A draw whose bindings equal the previous draw's
  // reuses the previous block: without that, the arena would need one block per
  // draw of a frame and a Starling painter issues far more draws than the budget.
  // `smpKey` is the sampler half of the same state, and keys the immutable sampler
  // blocks (see smpCfgKey); it must NOT include textures, which change per draw and
  // would fill that 256-entry cache.
  ID3D12DescriptorHeap* heaps[2] = { c->srvHeap, c->smpHeap };
  c->list->SetDescriptorHeaps(2, heaps);
  if (c->nativeMode) {
    // Native channel: one SRV and one sampler table PER STAGE (see s3d_make_root_sig).
    // A vertex t0 and a fragment t0 are different textures here, which the shared
    // index space below cannot express. The sampler key is salted so a native state
    // vector can never hit a cache entry the AGAL arm wrote.
    unsigned long long nk = 1469598103934665603ULL;
    unsigned long long nsm = 1469598103934665603ULL ^ 0x4E4154495645ULL;
    for (int st2 = 0; st2 < 2; st2++) {
      for (int i = 0; i < S3D_MAX_TEX; i++) {
        nk ^= (unsigned long long)(uintptr_t)c->nativeTex[st2][i];
        nk *= 1099511628211ULL;
        const unsigned long long s = (unsigned long long)(c->nativeSmpSet[st2][i]
            ? (c->nativeSmpFilter[st2][i] * 9 + c->nativeSmpWrap[st2][i] * 3
               + c->nativeSmpMip[st2][i] + 1)
            : 0);
        nk ^= s;
        nk *= 1099511628211ULL;
        nsm ^= s;
        nsm *= 1099511628211ULL;
      }
    }
    if (c->lastNativeSrv[0].ptr == 0 || nk != c->lastNativeDescKey) {
      const UINT srvBase = s3d_srv_block_n(c, 2 * S3D_MAX_TEX);
      const UINT smpBase = s3d_smp_block(c, nsm);
      for (int st2 = 0; st2 < 2; st2++) {
        for (int i = 0; i < S3D_MAX_TEX; i++) {
          s3d_write_srv(c, srvBase + (UINT)(st2 * S3D_MAX_TEX + i), c->nativeTex[st2][i]);
        }
      }
      D3D12_GPU_DESCRIPTOR_HANDLE s0 = c->srvHeap->GetGPUDescriptorHandleForHeapStart();
      s0.ptr += (SIZE_T)srvBase * c->srvInc;
      D3D12_GPU_DESCRIPTOR_HANDLE p0 = c->smpHeap->GetGPUDescriptorHandleForHeapStart();
      p0.ptr += (SIZE_T)smpBase * c->smpInc;
      c->lastNativeSrv[0] = s0;
      c->lastNativeSrv[1] = s0;
      c->lastNativeSrv[1].ptr += (SIZE_T)S3D_MAX_TEX * c->srvInc;
      c->lastNativeSmp[0] = p0;
      c->lastNativeSmp[1] = p0;
      c->lastNativeSmp[1].ptr += (SIZE_T)S3D_MAX_TEX * c->smpInc;
      c->lastNativeDescKey = nk;
    }
    c->list->SetGraphicsRootDescriptorTable(S3D_ROOT_SRV_VS, c->lastNativeSrv[0]);
    c->list->SetGraphicsRootDescriptorTable(S3D_ROOT_SRV_FS, c->lastNativeSrv[1]);
    c->list->SetGraphicsRootDescriptorTable(S3D_ROOT_SMP_VS, c->lastNativeSmp[0]);
    c->list->SetGraphicsRootDescriptorTable(S3D_ROOT_SMP_FS, c->lastNativeSmp[1]);
  } else {
    unsigned long long dk = 1469598103934665603ULL;
    unsigned long long smpKey = 1469598103934665603ULL;
    for (int i = 0; i < S3D_MAX_TEX; i++) {
      dk ^= (unsigned long long)(uintptr_t)c->textures[i];
      dk *= 1099511628211ULL;
      const unsigned long long st = (unsigned long long)(c->samplerStateSet[i]
                                     ? (c->samplerFilter[i] * 9 + c->samplerWrap[i] * 3 + c->samplerMip[i] + 1)
                                     : 0);
      dk ^= st;
      dk *= 1099511628211ULL;
      smpKey ^= st;
      smpKey *= 1099511628211ULL;
    }
    if (c->lastSrvTable.ptr == 0 || dk != c->lastDescKey) {
      const UINT srvBase = s3d_srv_block(c);
      const UINT smpBase = s3d_smp_block(c, smpKey);
      for (int i = 0; i < S3D_MAX_TEX; i++) s3d_write_srv(c, srvBase + (UINT)i, c->textures[i]);
      D3D12_GPU_DESCRIPTOR_HANDLE st = c->srvHeap->GetGPUDescriptorHandleForHeapStart();
      st.ptr += (SIZE_T)srvBase * c->srvInc;
      D3D12_GPU_DESCRIPTOR_HANDLE pt = c->smpHeap->GetGPUDescriptorHandleForHeapStart();
      pt.ptr += (SIZE_T)smpBase * c->smpInc;
      c->lastSrvTable = st;
      c->lastSmpTable = pt;
      c->lastDescKey = dk;
    }
    // Same block to both stages: that IS Stage3D's shared index space.
    c->list->SetGraphicsRootDescriptorTable(S3D_ROOT_SRV_VS, c->lastSrvTable);
    c->list->SetGraphicsRootDescriptorTable(S3D_ROOT_SRV_FS, c->lastSrvTable);
    c->list->SetGraphicsRootDescriptorTable(S3D_ROOT_SMP_VS, c->lastSmpTable);
    c->list->SetGraphicsRootDescriptorTable(S3D_ROOT_SMP_FS, c->lastSmpTable);
  }

  // Constant buffers: the HLSL declares register(b0) in BOTH stages, so the two
  // root parameters carry the vertex and fragment register files respectively.
  // Each draw binds the region the LAST upload for that stage left its values in
  // (see S3D_CB_REGION): the region offsets are 4096-aligned, hence CBV-legal.
  ID3D12Resource* vcb = c->vcBuf[c->slot];
  ID3D12Resource* fcb = c->fcBuf[c->slot];
  if (vcb == NULL || fcb == NULL) return 0;
  c->list->SetGraphicsRootConstantBufferView(0, vcb->GetGPUVirtualAddress() + c->cbOffV);
  c->list->SetGraphicsRootConstantBufferView(1, fcb->GetGPUVirtualAddress() + c->cbOffF);

  // Explicit uniform blocks: bind exactly the registers the CURRENT program declares,
  // so an unused root parameter is never touched and a declared one is never left
  // unbound. An upload made for another program does not count -- that program's bytes
  // are a stranger to this shader, and the alternative is binding zeros.
  if (c->nr != NULL && (c->nr->blkn[0] > 0 || c->nr->blkn[1] > 0)) {
    const S3DProg* live = s3d_live_prog(c);
    ID3D12Resource* bb = c->bcBuf[c->slot];
    if (c->zeroBuf == NULL) s3d_ensure_zero_buf(c);
    const D3D12_GPU_VIRTUAL_ADDRESS zeroVa =
        c->zeroBuf != NULL ? c->zeroBuf->GetGPUVirtualAddress() : 0;
    for (int st = 0; st < 2; st++) {
      for (int k = 0; k < c->nr->blkn[st]; k++) {
        const int idx = (int)c->nr->blk[st][k].reg - S3D_BLOCK_REG_BASE;
        if (idx < 0 || idx >= S3D_MAX_BLOCKS) continue;
        const int rootIdx = 4 + (st == 0 ? 0 : S3D_MAX_BLOCKS) + idx;
        D3D12_GPU_VIRTUAL_ADDRESS va = zeroVa;
        if (c->blockSet[st][idx] && bb != NULL && c->blockProg[st][idx] == (void*)live)
          va = bb->GetGPUVirtualAddress() + c->blockOff[st][idx];
        if (va != 0) c->list->SetGraphicsRootConstantBufferView(rootIdx, va);
      }
    }
  }

  // Stage3D's stencil reference is per-draw state (setStencilReferenceValue): the
  // generated C walks it while stencilling, so it is re-set on every draw.
  if (c->stencilCompare != NULL) c->list->OMSetStencilRef(c->stencilRef);

  if (c->indexBuffer != NULL) {
    c->list->DrawIndexedInstanced((UINT)numTriangles * 3u, (UINT)c->instanceCount, 0, 0, 0);
  } else {
    c->list->DrawInstanced((UINT)numTriangles * 3u, (UINT)c->instanceCount, 0, 0);
  }
  c->statDraws++;
  return 1;
}

// ---- flush -----------------------------------------------------------------

void s3d_flush(void* ctx) {
  if (ctx == NULL) return;
  s3d_batch_end((S3DContext*)ctx, 1);
}
void s3d_flush_async(void* ctx) {
  if (ctx == NULL) return;
  // Commit only. The composite is submitted to the SAME queue later in the frame
  // (see the file header), so the GPU orders its read after these writes with no
  // CPU round trip; only the CPU-readback paths wait.
  s3d_batch_end((S3DContext*)ctx, 0);
}
void s3d_flush_all(void) {
  for (int i = 0; i < s3d_live_n; i++) s3d_flush(s3d_live[i]);
}
void s3d_flush_all_async(void) {
  for (int i = 0; i < s3d_live_n; i++) s3d_flush_async(s3d_live[i]);
}

// ---- native shader channel (Context3DNative, HLSL/D3D12) --------------------
//
// The native channel needs almost nothing the AGAL path does not already have: both
// hand the backend pre-compiled HLSL blobs (s3d_compile keys and caches them by
// Program3D identity), both declare stage inputs as TEXCOORD{slot} (s3d_select_pso),
// both read constants from register(b0) per stage (s3d_make_root_sig), and both draw
// through the same pipeline cache and constant-region bump allocator. What AGAL got
// for free is a fixed 256-register constant file whose lane numbers the compiler
// already knew.
//
// So the additions are exactly two:
//   * the byte offset of every NAMED uniform inside the implicit `$Globals` block,
//     answered by D3DReflect. Computing it by hand is not an option: HLSL packs a
//     cbuffer by its own rules (a float3 is followed by a float, matrix rows are
//     16-byte aligned), so a guessed offset compiles, samples the wrong lanes, and
//     reports nothing at all;
//   * one staged copy of that block per stage, memcpy'd into a fresh constant region
//     before each draw.
//
// Colour attachments: exactly one. The pipeline binds a single RTV, so a program
// declaring SV_Target1 could not be built at all -- s3d_native_use refuses such a
// program up front rather than failing later inside CreateGraphicsPipelineState.

// Defined with the render-target section further down the file, and needed here first.
void s3d_set_render_target(void* ctx, void* tex, int enableDepthAndStencil);
int s3d_bind_texture(void* ctx, int unit, void* tex, int hasChain);
static int s3d_readback_into_bpp(S3DContext* c, S3DTexture* src, uint8_t* out, int bpp);
static int s3d_readback_into(S3DContext* c, S3DTexture* src, uint8_t* out);

static void s3d_native_reflect_stage(S3DNativeProg* np, ID3DBlob* blob, int stage) {
  np->rvn[stage] = 0;
  np->blkn[stage] = 0;
  np->globalsSize[stage] = 0;
  if (blob == NULL) return;
  ID3D12ShaderReflection* refl = NULL;
  const HRESULT hr = D3DReflect(blob->GetBufferPointer(), blob->GetBufferSize(),
                                __uuidof(ID3D12ShaderReflection), (void**)&refl);
  if (FAILED(hr) || refl == NULL) {
    fprintf(stderr, "stage3d_d3d: D3DReflect failed for the %s stage (0x%08lx); native "
                    "uniforms cannot be located\n",
            stage == 0 ? "vertex" : "fragment", (unsigned long)hr);
    fflush(stderr);
    return;
  }
  D3D12_SHADER_DESC sd = {};
  refl->GetDesc(&sd);
  for (UINT i = 0; i < sd.ConstantBuffers; i++) {
    ID3D12ShaderReflectionConstantBuffer* cb = refl->GetConstantBufferByIndex(i);
    D3D12_SHADER_BUFFER_DESC bd = {};
    if (cb == NULL || FAILED(cb->GetDesc(&bd)) || bd.Name == NULL) continue;
    // Loose uniforms land in the compiler's implicit `$Globals`, which is the root
    // signature's b0 for that stage. An explicitly declared block would need its own
    // root parameter -- the shim lifts those to b8+ and this channel has no slot for
    // them, so they are reported instead of silently dropped.
    if (!s3d_streq(bd.Name, "$Globals")) {
      // An explicit block. Record the register fxc ACTUALLY bound it to: the shim pins
      // b8+i, and a draw binds exactly the parameters this table lists.
      D3D12_SHADER_INPUT_BIND_DESC ibd = {};
      UINT reg = 0;
      if (SUCCEEDED(refl->GetResourceBindingDescByName(bd.Name, &ibd)) &&
          ibd.Type == D3D_SIT_CBUFFER) {
        reg = ibd.BindPoint;
      }
      if (reg < (UINT)S3D_BLOCK_REG_BASE || reg >= (UINT)(S3D_BLOCK_REG_BASE + S3D_MAX_BLOCKS)) {
        fprintf(stderr, "stage3d_d3d: native %s stage declares cbuffer '%s' at b%u, outside the "
                        "b%d..b%d window this backend binds; it reads zeros\n",
                stage == 0 ? "vertex" : "fragment", bd.Name, (unsigned)reg,
                S3D_BLOCK_REG_BASE, S3D_BLOCK_REG_BASE + S3D_MAX_BLOCKS - 1);
        fflush(stderr);
        continue;
      }
      if (np->blkn[stage] >= S3D_MAX_BLOCKS) {
        fprintf(stderr, "stage3d_d3d: native %s stage declares more than %d uniform blocks\n",
                stage == 0 ? "vertex" : "fragment", S3D_MAX_BLOCKS);
        fflush(stderr);
        continue;
      }
      S3DNativeBlock* nb = &np->blk[stage][np->blkn[stage]++];
      snprintf(nb->name, sizeof nb->name, "%s", bd.Name);
      nb->reg = reg;
      nb->bytes = bd.Size;
      continue;
    }
    np->globalsSize[stage] = bd.Size;
    if (bd.Size > (UINT)S3D_CB_REGION) {
      fprintf(stderr, "stage3d_d3d: native %s stage `$Globals` is %u bytes but one constant "
                      "region holds %u -- uniforms past the limit read garbage\n",
              stage == 0 ? "vertex" : "fragment", (unsigned)bd.Size, (unsigned)S3D_CB_REGION);
      fflush(stderr);
    }
    for (UINT v = 0; v < bd.Variables && np->rvn[stage] < S3D_MAX_NRV; v++) {
      ID3D12ShaderReflectionVariable* rv = cb->GetVariableByIndex(v);
      D3D12_SHADER_VARIABLE_DESC vd = {};
      if (rv == NULL || FAILED(rv->GetDesc(&vd)) || vd.Name == NULL) continue;
      S3DNativeRVar* dst = &np->rv[stage][np->rvn[stage]++];
      snprintf(dst->name, sizeof dst->name, "%s", vd.Name);
      dst->offset = vd.StartOffset;
      dst->bytes = vd.Size;
    }
    if (bd.Variables > S3D_MAX_NRV) {
      fprintf(stderr, "stage3d_d3d: native %s stage `$Globals` has %u variables; the channel "
                      "tracks %d\n", stage == 0 ? "vertex" : "fragment",
              (unsigned)bd.Variables, S3D_MAX_NRV);
      fflush(stderr);
    }
  }
  refl->Release();
}

// Join the caller's declared slots with the reflected offsets. Runs once per
// program: both the layout and the reflection are properties of the program, so
// the result is cached in its S3DNativeProg.
static void s3d_native_resolve(S3DNativeProg* np) {
  for (int i = 0; i < np->nvar; i++) {
    S3DNativeVar* v = &np->var[i];
    v->found = 0;
    if (v->kind != 1) continue;
    const int st = (v->stage == 0) ? 0 : 1;
    for (int k = 0; k < np->rvn[st]; k++) {
      if (!s3d_streq(np->rv[st][k].name, v->name)) continue;
      v->offset = np->rv[st][k].offset;
      v->bytes = np->rv[st][k].bytes;
      v->found = 1;
      break;
    }
  }
  np->resolved = 1;
}

void s3d_native_layout(void* ctx, const char* const* names, const int* kinds,
                       const int* stages, const int* slots, const int* base_types,
                       const int* components, const int* sizes, int count) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  // base_types / components / sizes describe the GLSL types, which is what the
  // shim needs for its own ABI; the byte layout here comes from D3DReflect, so
  // those three are deliberately unused rather than a second source of truth.
  (void)base_types; (void)components; (void)sizes;
  S3DNativeProg* np = c->nr;
  if (np == NULL) return;
  // The emitted code declares the SAME layout after every useProgram of a program --
  // the table mirrors that program's reflection, and the reflection lives here, so a
  // second declaration for the same compiled program cannot differ. Skip it (and the
  // resolve strcmp pass it would redo).
  if (np->layout) return;
  // Called from the emitted code before EVERY draw, so this reports once: a
  // truncated table is a property of the program, not of the frame, and per-draw
  // fprintf+fflush on 31 materials measured 1.5 fps.
  if (count > S3D_MAX_NVAR) {
    static int warned = 0;
    if (!warned) {
      warned = 1;
      fprintf(stderr, "stage3d_d3d: native program declares %d slots; this backend tracks %d\n",
              count, S3D_MAX_NVAR);
      fflush(stderr);
    }
    count = S3D_MAX_NVAR;
  }
  np->nvar = 0;
  memset(np->varIdx, -1, sizeof np->varIdx);
  for (int i = 0; i < count; i++) {
    S3DNativeVar* v = &np->var[np->nvar++];
    memset(v, 0, sizeof *v);
    const char* nm = (names && names[i]) ? names[i] : "";
    size_t ln = strlen(nm);
    if (ln >= sizeof v->name) ln = sizeof v->name - 1;
    memcpy(v->name, nm, ln);
    v->name[ln] = 0;
    v->kind = kinds ? kinds[i] : 0;
    v->stage = (stages && stages[i] == 0) ? 0 : 1;
    // A compute program has ONE stage; the shim reports its bindings (including the
    // storage kinds 5/6) with stage 2, and they all live in rv[0]/globalsSize[0].
    if (np->isCompute) v->stage = 0;
    v->slot = slots ? slots[i] : 0;
    if (v->kind == 1 && v->slot >= 0 && v->slot < S3D_MAX_NRV)
      np->varIdx[v->stage == 0 ? 0 : 1][v->slot] = (signed char)(np->nvar - 1);
  }
  np->layout = 1;
  s3d_native_resolve(np);
}

int s3d_native_use(void* ctx, const char* vs, const char* fs, int ncolor,
                   char* err, int errcap) {
  if (ctx == NULL || vs == NULL || fs == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (ncolor > 8) {
    // Refused, not clamped: see stage3d_glue.mm for the same rule.
    const char* msg = "a native program may declare at most 8 colour attachments";
    if (err && errcap > 0) snprintf(err, errcap, "stage3d_d3d: %s (got %d)", msg, ncolor);
    fprintf(stderr, "stage3d_d3d: native program: %s (got %d)\n", msg, ncolor);
    fflush(stderr);
    return 0;
  }
  if (ncolor < 1) ncolor = 1;
  // Program identity for the compile cache is the translated vertex text the caller
  // owns (GC never moves it and one NativeProgram3D has exactly one), exactly as on
  // Metal. s3d_compile clears nativeMode, so it is set afterwards: a half-configured
  // context that then drew with the AGAL uniform model would read garbage lanes.
  if (!s3d_compile(ctx, (void*)vs, vs, fs, err, errcap)) {
    // Leave nativeMode set: the caller throws on the 0 return, and falling back to
    // AGAL would draw the previous program's semantics.
    c->nativeMode = 1;
    return 0;
  }
  c->nativeMode = 1;
  c->nativeProgNColor = ncolor;
  S3DProg* pr = s3d_live_prog(c);
  if (pr == NULL) {
    if (err && errcap > 0) snprintf(err, errcap, "stage3d_d3d: no live program after compile");
    return 0;
  }
  if (pr->native == NULL) {
    // First use of this compiled program: reflect both stages once and keep it.
    S3DNativeProg* np = (S3DNativeProg*)calloc(1, sizeof(S3DNativeProg));
    if (np == NULL) {
      if (err && errcap > 0) snprintf(err, errcap, "stage3d_d3d: out of memory caching the program reflection");
      return 0;
    }
    s3d_native_reflect_stage(np, pr->vs, 0);
    s3d_native_reflect_stage(np, pr->ps, 1);
    pr->native = np;
  }
  c->nr = pr->native;
  // A fresh program starts with a zeroed block: a uniform the caller never sets
  // reads zeros, exactly like AGAL's register file.
  memset(c->nstage, 0, sizeof c->nstage);
  if (s3d_env("ASC_S3D_DUMP")) {
    fprintf(stderr, "S3DNAT(d3d) globals=%u/%u slots=%d\n",
            (unsigned)c->nr->globalsSize[0], (unsigned)c->nr->globalsSize[1], c->nr->nvar);
    for (int i = 0; i < c->nr->nvar; i++)
      fprintf(stderr, "  %-24s kind=%d stage=%d slot=%d off=%u bytes=%u found=%d\n",
              c->nr->var[i].name, c->nr->var[i].kind, c->nr->var[i].stage, c->nr->var[i].slot,
              (unsigned)c->nr->var[i].offset, (unsigned)c->nr->var[i].bytes, c->nr->var[i].found);
    fflush(stderr);
  }
  return 1;
}

// Copy both staged blocks into the frame's constant buffer, one fresh region each.
// The AGAL bump allocator is shared on purpose: the two channels never draw at the
// same time, and one allocator means a region cannot be live for both.
static int s3d_native_upload_globals(S3DContext* c) {
  if (c->device == NULL || c->queue == NULL || c->fence == NULL) return 0;
  const int slot = c->slot;
  for (int st = 0; st < 2; st++) {
    const int isFrag = (st == 1);
    if (!s3d_ensure_cb(c, slot, isFrag, S3D_CB_BYTES)) return 0;
    UINT* cur = isFrag ? &c->cbCurF : &c->cbCurV;
    if (*cur + (UINT)S3D_CB_REGION > (UINT)S3D_CB_BYTES) {
      // Same wrap the AGAL path does, with the same consequence: the draws after it
      // may read a region an earlier draw of this frame wrote.
      static int warned = 0;
      if (!warned) {
        warned = 1;
        fprintf(stderr, "stage3d_d3d: constant regions exhausted (%d draws in one frame) -- "
                        "reusing the first region; later draws may read stale constants\n",
                S3D_DRAWS_PER_FRAME);
        fflush(stderr);
      }
      *cur = 0;
    }
    const UINT off = *cur;
    *cur = off + (UINT)S3D_CB_REGION;
    // The FIRST upload of a frame happens before anything opens the batch, so this
    // is the only thing keeping the CPU from overwriting a region the GPU may still
    // be reading (identical reasoning to s3d_upload_constants).
    s3d_wait_slot(c, slot);
    char* base = (char*)(isFrag ? c->fcMap[slot] : c->vcMap[slot]);
    if (base == NULL) return 0;
    // The whole region, not just the block: a lane the shader declares and the
    // caller never sets must read zero, not the previous draw's constants.
    memcpy(base + off, c->nstage[st], (size_t)S3D_CB_REGION);
    if (isFrag) c->cbOffF = off; else c->cbOffV = off;
    if (s3d_env("ASC_S3D_DUMP")) {
      const float* b = (const float*)c->nstage[st];
      if (!isFrag) {
        fprintf(stderr, "S3DNATUP vs off=%u", (unsigned)off);
        for (int q = 0; q < 48; q++) fprintf(stderr, " %g", b[q]);
        fprintf(stderr, "\n");
      } else {
      fprintf(stderr, "S3DNATUP %s off=%u", isFrag ? "fs" : "vs", (unsigned)off);
      for (int q = 0; q < 48; q++) fprintf(stderr, " %g", b[q]);
      fprintf(stderr, "\n");
      fflush(stderr);
      }
    }
  }
  return 1;
}

// The per-frame upload buffer every explicit block is copied into. One fresh region
// per upload, for the same reason `$Globals` gets one: D3D12 reads a constant buffer
// when it EXECUTES the command list, so a region rewritten between two recorded draws
// would hand the earlier draw the later draw's bytes.
static int s3d_ensure_block_buf(S3DContext* c, int slot, UINT need) {
  const UINT want = s3d_align256(need > (UINT)S3D_BLOCK_BYTES ? need : (UINT)S3D_BLOCK_BYTES);
  if (c->bcBuf[slot] != NULL && c->bcSlotBytes[slot] >= want) return 1;
  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC bd = {};
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = want;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource* nb = NULL;
  if (FAILED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                __uuidof(ID3D12Resource), (void**)&nb)))
    return 0;
  void* map = NULL;
  D3D12_RANGE rr = { 0, 0 };
  if (FAILED(nb->Map(0, &rr, &map)) || map == NULL) { nb->Release(); return 0; }
  if (c->bcBuf[slot] != NULL) s3d_defer_release(c, (IUnknown*)c->bcBuf[slot]);
  c->bcBuf[slot] = nb;
  c->bcMap[slot] = map;
  c->bcSlotBytes[slot] = want;
  return 1;
}

// A block the program declares but nothing uploaded must read ZEROS, not whatever the
// last draw left in its region, so one always-zero buffer exists to bind in that case.
static int s3d_ensure_zero_buf(S3DContext* c) {
  if (c->zeroBuf != NULL) return 1;
  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC bd = {};
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = 256;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource* nb = NULL;
  if (FAILED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                __uuidof(ID3D12Resource), (void**)&nb)))
    return 0;
  void* map = NULL;
  D3D12_RANGE rr = { 0, 0 };
  if (FAILED(nb->Map(0, &rr, &map)) || map == NULL) { nb->Release(); return 0; }
  memset(map, 0, 256);
  c->zeroBuf = nb;
  return 1;
}

// Uniform blocks (`layout(std140) uniform Block`). `slot` is the b-register the HLSL
// shim pinned the block to and the reflection reported (see S3D_BLOCK_REG_BASE), so the
// payload goes straight into the root CBV for that register at draw time. The bytes are
// the AUTHOR's std140 bytes, copied verbatim: HLSL emits one `packoffset(cN)` per member
// from the same std140 layout (measured on a vec4+mat4+float block: c0 / c1 / c5).
//
// REFUSED, never silently dropped: a block the current program does not declare, and a
// register outside this backend's window. A cbuffer that is never written makes the
// shader read zeros, which looks exactly like a shader bug.
int s3d_native_block(void* ctx, int stage, int slot, const void* bytes, int nbytes,
                     char* err, int errcap) {
  if (ctx == NULL || bytes == NULL || nbytes <= 0) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform block: no context, no payload, or an empty payload");
    }
    return 0;
  }
  if (stage != 0 && stage != 1) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform block: stage %d is neither 0 (vertex) nor 1 (fragment)", stage);
    }
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  const int idx = slot - S3D_BLOCK_REG_BASE;
  if (idx < 0 || idx >= S3D_MAX_BLOCKS) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform block: register b%d is outside the b%d..b%d window this backend binds",
               slot, S3D_BLOCK_REG_BASE, S3D_BLOCK_REG_BASE + S3D_MAX_BLOCKS - 1);
    }
    return 0;
  }
  // D3DReflect is the authority on what the CURRENT program reads: a register that is
  // not in its table cannot be bound to anything the shader uses. The engine calls
  // useProgram BEFORE the block uploads, so the live program is the one about to draw.
  UINT declBytes = 0;
  int declared = 0;
  const S3DNativeProg* np = c->nr;
  for (int k = 0; np != NULL && k < np->blkn[stage]; k++) {
    if (np->blk[stage][k].reg != (UINT)slot) continue;
    declBytes = np->blk[stage][k].bytes;
    declared = 1;
    break;
  }
  if (!declared) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform block: the current program's %s stage declares no cbuffer at b%d "
               "(a block is bound per program; upload it after the program is in use)",
               stage == 0 ? "vertex" : "fragment", slot);
    }
    return 0;
  }
  // The region must cover what HLSL DECLARED, not just what the caller supplied: a
  // shorter payload would leave the tail reading whatever the previous region held.
  const UINT need = s3d_align256((UINT)nbytes > declBytes ? (UINT)nbytes : declBytes);
  const int fslot = c->slot;
  if (!s3d_ensure_block_buf(c, fslot, need)) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform block: could not allocate a %u byte constant region", (unsigned)need);
    }
    return 0;
  }
  if (c->bcCur + need > c->bcSlotBytes[fslot]) {
    // Same wrap the `$Globals` allocator does, with the same consequence.
    static int warned = 0;
    if (!warned) {
      warned = 1;
      fprintf(stderr, "stage3d_d3d: uniform block regions exhausted -- reusing the first region; "
                      "later draws may read stale block data\n");
      fflush(stderr);
    }
    c->bcCur = 0;
  }
  const UINT off = c->bcCur;
  c->bcCur = off + need;
  // The first upload of a frame happens before the batch opens, so this is what keeps
  // the CPU from overwriting a region the GPU may still be reading.
  s3d_wait_slot(c, fslot);
  char* base = (char*)c->bcMap[fslot];
  if (base == NULL) return 0;
  memset(base + off, 0, need);
  memcpy(base + off, bytes, (size_t)nbytes);
  c->blockOff[stage][idx] = off;
  c->blockSet[stage][idx] = 1;
  c->blockProg[stage][idx] = (void*)s3d_live_prog(c);
  if (s3d_env("ASC_S3D_DUMP")) {
    fprintf(stderr, "S3DBLK %s b%d off=%u bytes=%d decl=%u\n", stage == 0 ? "vs" : "fs",
            slot, (unsigned)off, nbytes, (unsigned)declBytes);
    fflush(stderr);
  }
  return 1;
}

int s3d_native_uniform(void* ctx, int stage, int slot, const float* f, int nfloats,
                       char* err, int errcap) {
  if (ctx == NULL || f == NULL || nfloats <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "native uniform: no context, no payload, or an empty payload");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  const int st = (stage == 0) ? 0 : 1;
  if (stage != 0 && stage != 1) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "native uniform: stage %d is neither 0 (vertex) nor 1 (fragment)", stage);
    return 0;
  }
  if (slot < 0 || slot >= S3D_MAX_NRV) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform slot %d is outside this backend's 0..%d range (the reflected slot is "
               "a key here; D3DReflect answers the byte offset by NAME)",
               slot, S3D_MAX_NRV - 1);
    }
    return 0;
  }
  S3DNativeVar* v = NULL;
  S3DNativeProg* np = c->nr;
  if (np != NULL) {
    const short vi = np->varIdx[st][slot];
    if (vi >= 0 && vi < np->nvar && np->var[vi].kind == 1 &&
        np->var[vi].stage == st && np->var[vi].slot == slot)
      v = &np->var[vi];
    else {
      for (int i = 0; i < np->nvar; i++) {
        if (np->var[i].kind == 1 && np->var[i].stage == st && np->var[i].slot == slot) {
          v = &np->var[i];
          break;
        }
      }
    }
  }
  if (v == NULL || !v->found) {
    // Once per run, and NOT an error: a uniform fxc eliminated as unused is legitimate
    // and a name mismatch is not, and from here the two are indistinguishable -- so say
    // it once rather than per frame, and let the draw proceed (this is the one place
    // the D3D arm stays lenient; every out-of-contract slot/payload above throws).
    static int warned = 0;
    if (!warned) {
      warned = 1;
      fprintf(stderr, "stage3d_d3d: native uniform %s slot %d is not in the %s stage's "
                      "`$Globals` -- the write is dropped (unused-and-eliminated, or a "
                      "stale shim name table)\n",
              v ? v->name : "(undeclared)", slot, st == 0 ? "vertex" : "fragment");
      fflush(stderr);
    }
    return 1;
  }
  if (s3d_env("ASC_S3D_DUMP")) {
    static int dbgn = 0;
    if (strcmp(v->name, "uAlphaTest") == 0 && f[0] != 0.0f && dbgn < 8) {
      dbgn++;
      fprintf(stderr, "S3DU uAlphaTest slot=%d off=%u bytes=%u nf=%d v0=%g\n",
              slot, (unsigned)v->offset, (unsigned)v->bytes, nfloats, f[0]);
    }
  }
  UINT n = (UINT)nfloats * 4u;
  if (v->bytes != 0 && n > v->bytes) n = v->bytes;   // the block cannot hold more
  if ((UINT)v->offset + n > (UINT)S3D_CB_REGION) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap,
               "native uniform '%s' does not fit this backend's %d-byte `$Globals` staging region "
               "(offset %u + %u bytes)",
               v->name, (int)S3D_CB_REGION, (unsigned)v->offset, (unsigned)n);
    }
    return 0;
  }
  memcpy(c->nstage[st] + v->offset, f, n);
  return 1;
}

void s3d_native_bind_texture(void* ctx, int stage, int slot, void* tex) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  if (stage < 0 || stage > 1 || slot < 0 || slot >= S3D_MAX_TEX) {
    fprintf(stderr, "stage3d_d3d: native texture stage %d slot %d is outside this seam's "
                    "range (stage 0..1, slot 0..%d); not bound\n", stage, slot, S3D_MAX_TEX - 1);
    fflush(stderr);
    return;
  }
  c->nativeTex[stage][slot] = (S3DTexture*)tex;
}

void s3d_native_set_sampler_state(void* ctx, int stage, int unit, int filter, int wrap, int mip) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  if (stage < 0 || stage > 1 || unit < 0 || unit >= S3D_MAX_TEX) {
    fprintf(stderr, "stage3d_d3d: native sampler stage %d unit %d is outside this seam's "
                    "range (stage 0..1, unit 0..%d); not applied\n", stage, unit, S3D_MAX_TEX - 1);
    fflush(stderr);
    return;
  }
  c->nativeSmpFilter[stage][unit] = filter;
  c->nativeSmpWrap[stage][unit] = wrap;
  c->nativeSmpMip[stage][unit] = mip;
  c->nativeSmpSet[stage][unit] = 1;
}

// Returns 1 on success; on refusal leaves the previously bound set intact and writes
// a reason to err. Unlike the old code path, a depth/colour size mismatch REFUSES the
// target set rather than silently dropping depth (E-G5).
int s3d_native_set_targets_mip(void* ctx, void** colors, int ncolors, void* depth, int mipLevel,
                               char* err, int errcap) {
  if (err != NULL && errcap > 0) err[0] = 0;
  if (ctx == NULL) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "null Stage3D context");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  if (mipLevel < 0 || mipLevel >= 32) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "mipLevel %d out of range", mipLevel);
    return 0;
  }
  int n = (colors != NULL) ? ncolors : 0;
  if (n < 0 || n > 8) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "colour attachment count %d outside [0, 8]", n);
    return 0;
  }
  if (n == 0 && mipLevel != 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "mipLevel requires non-empty colour attachments");
    return 0;
  }
  int mw = 0, mh = 0;
  for (int i = 0; i < n; i++) {
    S3DTexture* ct = (S3DTexture*)colors[i];
    if (ct == NULL || !ct->isRT || ct->rtvSlot < 0) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "colour attachment %d has no render-target view (pass renderable: true)", i);
      return 0;
    }
    if (mipLevel >= ct->mips) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "colour attachment %d has %d mip levels; mipLevel %d is out of range", i, ct->mips, mipLevel);
      return 0;
    }
    const int lw = ct->width >> mipLevel < 1 ? 1 : (ct->width >> mipLevel);
    const int lh = ct->height >> mipLevel < 1 ? 1 : (ct->height >> mipLevel);
    if (i == 0) { mw = lw; mh = lh; }
    else if (lw != mw || lh != mh) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "colour attachment %d mip level size %dx%d differs from %dx%d", i, lw, lh, mw, mh);
      return 0;
    }
  }
  S3DTexture* dtex = (depth != NULL) ? (S3DTexture*)depth : NULL;
  if (dtex != NULL) {
    if (dtex->dsvSlot < 0) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "depth texture has no DSV view");
      return 0;
    }
    if (n > 0 && (dtex->width != mw || dtex->height != mh)) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "depth texture is %dx%d but colour mip level %d is %dx%d (depth is refused rather than silently dropped)", dtex->width, dtex->height, mipLevel, mw, mh);
      return 0;
    }
  }
  // s3d_set_render_target detaches the native set, so run it FIRST and write
  // the native set's fields afterwards (otherwise the native set is wiped by its
  // own setup call). The n==0 end state keeps nativeColors all NULL and nativeNColor=1.
  if (n == 0) {
    s3d_set_render_target(ctx, NULL, 0);
    c->nativeMipLevel = mipLevel;
    c->nativeDepth = dtex;
    for (int i = 0; i < 8; i++) c->nativeColors[i] = NULL;
    c->nativeNColor = 1;
    return 1;
  }
  s3d_set_render_target(ctx, colors[0], (dtex == NULL && depth != NULL) ? 1 : 0);
  c->nativeMipLevel = mipLevel;
  c->nativeDepth = dtex;
  for (int i = 0; i < 8; i++) c->nativeColors[i] = (i < n) ? (S3DTexture*)colors[i] : NULL;
  c->nativeNColor = n;
  return 1;
}

void s3d_native_set_targets(void* ctx, void** colors, int ncolors, void* depth) {
  (void)s3d_native_set_targets_mip(ctx, colors, ncolors, depth, 0, NULL, 0);
}

int s3d_texture_mip_count(void* ctx, void* tex) {
  (void)ctx;
  if (tex == NULL) return 1;
  S3DTexture* t = (S3DTexture*)tex;
  return t->mips > 0 ? t->mips : 1;
}

// E-G3: in-place level-0 subresource update. Records the upload into the current (or a
// freshly opened) graphics batch so earlier draws of that batch execute before the copy,
// and parks the upload buffer on s3d_defer_release (fence 0 = stamped at batch_end).
// Never destroys/recreates t->res or changes its handle.
int s3d_upload_texture_region(void* ctx, void* tex, int x, int y, int w, int h, int fmtId,
                              const void* src, char* err, int errcap) {
  if (err != NULL && errcap > 0) err[0] = 0;
  static const int bppTab[9] = { 4, 16, 4, 8, 8, 2, 4, 4, 1 };
  if (ctx == NULL || tex == NULL || src == NULL) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "null context, texture or source bytes");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  S3DTexture* t = (S3DTexture*)tex;
  if (t->res == NULL || t->isDepth || t->faces != 1 || fmtId < 0 || fmtId > 8 || fmtId == 7) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "unsupported texture or format id %d for uploadTextureRegion", fmtId);
    return 0;
  }
  const int bpp = bppTab[fmtId];
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > t->width || y + h > t->height) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "rect (%d,%d %dx%d) outside level 0 (%dx%d)", x, y, w, h, t->width, t->height);
    return 0;
  }
  const UINT rowPitch = s3d_align256((UINT)w * (UINT)bpp);
  const UINT bytes = rowPitch * (UINT)h;
  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC bd = {};
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = bytes;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource* up = NULL;
  if (FAILED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                __uuidof(ID3D12Resource), (void**)&up))) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "upload buffer allocation failed");
    return 0;
  }
  void* map = NULL;
  D3D12_RANGE rr = { 0, 0 };
  if (FAILED(up->Map(0, &rr, &map)) || map == NULL) {
    up->Release();
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "upload buffer map failed");
    return 0;
  }
  for (int r = 0; r < h; r++) {
    memcpy((uint8_t*)map + (size_t)r * rowPitch, (const uint8_t*)src + (size_t)r * (size_t)w * (size_t)bpp,
           (size_t)w * (size_t)bpp);
  }
  up->Unmap(0, NULL);

  const int wasOpen = c->listOpen;
  if (!s3d_batch_begin(c)) {
    up->Release();
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "could not open command batch for upload");
    return 0;
  }
  ID3D12GraphicsCommandList* L = c->list;
  D3D12_RESOURCE_BARRIER b = {};
  b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
  b.Transition.pResource = t->res;
  b.Transition.Subresource = 0;
  b.Transition.StateBefore = t->mipState[0];
  b.Transition.StateAfter = D3D12_RESOURCE_STATE_COPY_DEST;
  L->ResourceBarrier(1, &b);
  t->mipState[0] = D3D12_RESOURCE_STATE_COPY_DEST;

  D3D12_TEXTURE_COPY_LOCATION dst = {};
  dst.pResource = t->res;
  dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
  dst.SubresourceIndex = 0;
  D3D12_TEXTURE_COPY_LOCATION srcL = {};
  srcL.pResource = up;
  srcL.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
  srcL.PlacedFootprint.Offset = 0;
  srcL.PlacedFootprint.Footprint.Format = t->format;
  srcL.PlacedFootprint.Footprint.Width = (UINT)w;
  srcL.PlacedFootprint.Footprint.Height = (UINT)h;
  srcL.PlacedFootprint.Footprint.Depth = 1;
  srcL.PlacedFootprint.Footprint.RowPitch = rowPitch;
  L->CopyTextureRegion(&dst, (UINT)x, (UINT)y, 0, &srcL, NULL);

  b.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
  b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
  L->ResourceBarrier(1, &b);
  t->mipState[0] = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
  t->state = t->mipState[0];
  s3d_defer_release(c, (IUnknown*)up);
  // If we opened this batch just for the upload, submit it now WITHOUT waiting on a fence
  // so a caller that uploads and immediately reads back or presents sees the data queued.
  if (!wasOpen) s3d_batch_end(c, 0);
  return 1;
}

// ---- compute channel (M43, asaot3d/docs/gpu-compute-design.md) --------------
//
// D3D12 gives compute its own root signature, its own PSO kind (cs_5_0) and its
// own record route. A dispatch is recorded into a batch of its own: an open
// graphics batch is closed first (so the draws before the dispatch are submitted,
// queue-ordered before it), the bound storage images are transitioned to
// UNORDERED_ACCESS for the duration of the dispatch and then back to
// PIXEL_SHADER_RESOURCE -- the frame invariant the compositor and every later
// draw rely on (see the header comment of this file).
//
// The translated compute source is HLSL from the shim: a `compute_main` entry,
// the loose uniforms folded into `$Globals` (register b0), typed images at
// `register(u0..)` and ByteAddressBuffers at `register(t0..)`.

static void s3d_write_uav(S3DContext* c, UINT index, S3DTexture* t) {
  D3D12_CPU_DESCRIPTOR_HANDLE h = c->srvHeap->GetCPUDescriptorHandleForHeapStart();
  h.ptr += (SIZE_T)index * c->srvInc;
  if (t == NULL || t->res == NULL) {
    // Never reached from s3d_compute_dispatch (it substitutes c->uavDummy for every
    // unused slot): a NULL-resource + NULL-desc UAV is an INVALID_CALL that removes
    // the device (measured: debug layer "An UnorderedAccessView cannot be created
    // from a NULL Resource and NULL Desc").
    return;
  }
  D3D12_UNORDERED_ACCESS_VIEW_DESC ud = {};
  ud.Format = t->format;
  ud.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE2D;
  ud.Texture2D.MipSlice = 0;
  ud.Texture2D.PlaneSlice = 0;
  c->device->CreateUnorderedAccessView(t->res, NULL, &ud, h);
}

// A raw (ByteAddressBuffer) view over a storage buffer's bytes: R32_TYPELESS with
// the RAW flag, NumElements = byte count / 4 -- exactly what an HLSL
// `ByteAddressBuffer b : register(tN)` expects to be bound to.
static void s3d_write_srv_buf(S3DContext* c, UINT index, ID3D12Resource* res, UINT nbytes) {
  D3D12_CPU_DESCRIPTOR_HANDLE h = c->srvHeap->GetCPUDescriptorHandleForHeapStart();
  h.ptr += (SIZE_T)index * c->srvInc;
  if (res == NULL) return;   // unused slots get c->zeroBuf from the caller, never a NULL view
  D3D12_SHADER_RESOURCE_VIEW_DESC sd = {};
  sd.Format = DXGI_FORMAT_R32_TYPELESS;
  sd.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sd.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
  sd.Buffer.FirstElement = 0;
  sd.Buffer.NumElements = (nbytes + 3u) / 4u;
  sd.Buffer.StructureByteStride = 0;
  sd.Buffer.Flags = D3D12_BUFFER_SRV_FLAG_RAW;
  c->device->CreateShaderResourceView(res, &sd, h);
}

static void s3d_cprog_release(S3DCProg* cp) {
  if (cp == NULL) return;
  if (cp->pso) cp->pso->Release();
  if (cp->cs) cp->cs->Release();
  if (cp->native) free(cp->native);
  memset(cp, 0, sizeof *cp);
}

int s3d_compute_available(void* ctx) {
  S3DContext* c = (S3DContext*)ctx;
  // NULL ctx = the static capability query (Context3DNative.isComputeSupported),
  // asked before any context exists: the answer is then a property of the BACKEND.
  if (c == NULL) return 1;
  return (c->device != NULL && c->computeRootSig != NULL) ? 1 : 0;
}

// Compile (or reuse) the compute program whose translated HLSL is `cs_src`, make it
// the live compute program and return the reflection in c->nr. On a program CHANGE
// both the staged `$Globals` and the storage bindings are cleared: a binding made
// for another program's u0 is a stranger to this one, and the emitted C always
// re-binds after a switch (as_shader_ensure_compute).
int s3d_compute_use(void* ctx, const char* cs_src, char* err, int errcap) {
  if (ctx == NULL || cs_src == NULL) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute use: no context or no source");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  if (c->device == NULL || c->computeRootSig == NULL) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute use: this context has no compute root signature");
    return 0;
  }
  unsigned long long h = 1469598103934665603ULL;
  for (const char* p = cs_src; *p; p++) { h ^= (unsigned char)*p; h *= 1099511628211ULL; }
  // Fast path: the same translated text (pointer + content) is already compiled.
  for (int i = 0; i < c->ncprogs; i++) {
    S3DCProg* e = &c->cprogs[i];
    if (e->used && e->key == cs_src && e->hash == h) {
      if (c->computeLive != i) {
        c->computeLive = i;
        memset(c->cstage, 0, sizeof c->cstage);
        memset(c->computeTex, 0, sizeof c->computeTex);
        memset(c->computeBufUsed, 0, sizeof c->computeBufUsed);
      }
      // The reflection pointer is SHARED with the graphics path (s3d_use overwrites
      // c->nr), so a graphics draw in between leaves a vertex/fragment reflection
      // here -- restore it on every use, not only on a program change.
      c->nr = e->native;
      e->stamp = ++c->cprogstamp;
      return 1;
    }
  }
  // Content-equal text from a different object: reuse the entry too (a program may be
  // re-uploaded; the translated text is the whole key).
  for (int i = 0; i < c->ncprogs; i++) {
    S3DCProg* e = &c->cprogs[i];
    if (e->used && e->hash == h) {
      if (c->computeLive != i) {
        c->computeLive = i;
        memset(c->cstage, 0, sizeof c->cstage);
        memset(c->computeTex, 0, sizeof c->computeTex);
        memset(c->computeBufUsed, 0, sizeof c->computeBufUsed);
      }
      c->nr = e->native;
      e->key = cs_src;
      e->stamp = ++c->cprogstamp;
      return 1;
    }
  }
  // A free slot, or the LRU when the cache is full.
  int idx = -1;
  for (int i = 0; i < c->ncprogs; i++) if (!c->cprogs[i].used) { idx = i; break; }
  if (idx < 0) {
    if (c->ncprogs < S3D_MAX_CPROGS) idx = c->ncprogs++;
    else {
      idx = 0;
      for (int i = 1; i < c->ncprogs; i++) if (c->cprogs[i].stamp < c->cprogs[idx].stamp) idx = i;
      s3d_cprog_release(&c->cprogs[idx]);
    }
  }
  ID3DBlob* cs = NULL;
  // cs_5_1, not cs_5_0: the shim emits `register(u0, space0)` (register spaces are a
  // 5.1 feature), and fxc rejects `space` for 5.0 with X3721.
  if (!s3d_compile_stage(c, cs_src, "compute_main", "cs_5_1", &cs, err, errcap)) {
    if (err != NULL && errcap > 0 && err[0] == 0) snprintf(err, (size_t)errcap, "cs_5_1 compile failed");
    return 0;
  }
  D3D12_COMPUTE_PIPELINE_STATE_DESC cd = {};
  cd.pRootSignature = c->computeRootSig;
  cd.CS.pShaderBytecode = cs->GetBufferPointer();
  cd.CS.BytecodeLength = cs->GetBufferSize();
  ID3D12PipelineState* pso = NULL;
  const HRESULT hr = c->device->CreateComputePipelineState(&cd, __uuidof(ID3D12PipelineState), (void**)&pso);
  if (FAILED(hr) || pso == NULL) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "CreateComputePipelineState failed: 0x%08lx", (unsigned long)hr);
    fprintf(stderr, "stage3d_d3d: CreateComputePipelineState failed: 0x%08lx\n", (unsigned long)hr);
    fflush(stderr);
    cs->Release();
    return 0;
  }
  S3DNativeProg* np = (S3DNativeProg*)calloc(1, sizeof(S3DNativeProg));
  if (np == NULL) {
    cs->Release(); pso->Release();
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "out of memory caching the compute reflection");
    return 0;
  }
  np->isCompute = 1;
  s3d_native_reflect_stage(np, cs, 0);
  // Explicit uniform blocks on the compute channel are not on the seam yet (the
  // compute root signature carries ONE CBV, for `$Globals`). Refuse, do not mis-bind.
  if (np->blkn[0] > 0) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap, "compute shader: explicit uniform block `%s` is not supported on the compute channel yet -- declare its uniforms as loose uniforms (the shim folds those into $Globals)",
               np->blk[0][0].name);
    }
    free(np); cs->Release(); pso->Release();
    return 0;
  }
  if (c->computeLive >= 0 && c->computeLive < S3D_MAX_CPROGS && c->computeLive != idx) {
    // switching to another program (handled below after storing)
  }
  S3DCProg* e = &c->cprogs[idx];
  e->used = 1;
  e->key = cs_src;
  e->hash = h;
  e->cs = cs;
  e->pso = pso;
  e->native = np;
  e->stamp = ++c->cprogstamp;
  c->computeLive = idx;
  c->nr = np;
  memset(c->cstage, 0, sizeof c->cstage);
  memset(c->computeTex, 0, sizeof c->computeTex);
  memset(c->computeBufUsed, 0, sizeof c->computeBufUsed);
  if (s3d_env("ASC_S3D_DUMP")) {
    fprintf(stderr, "S3DC(d3d) globals=%u slots=%d\n", (unsigned)np->globalsSize[0], np->nvar);
    fflush(stderr);
  }
  return 1;
}

// Stage one uniform of the live compute program into the CPU-side `$Globals` copy.
// The lookup mirrors s3d_native_uniform: kind 1 (UNIFORM), stage 0 (a compute
// program's single stage), slot = the compiler's enum slot.
int s3d_compute_uniform(void* ctx, int slot, const float* f, int nfloats, char* err, int errcap) {
  if (ctx == NULL || f == NULL || nfloats <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute uniform: no context, no payload, or an empty payload");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  if (slot < 0 || slot >= S3D_MAX_NRV) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute uniform slot %d is outside this backend's 0..%d range", slot, S3D_MAX_NRV - 1);
    return 0;
  }
  // Resolve from the COMPUTE LIVE slot, not c->nr: c->nr is the shared reflection
  // pointer and the graphics path overwrites it on every useProgram.
  if (c->computeLive < 0 || c->computeLive >= S3D_MAX_CPROGS || !c->cprogs[c->computeLive].used) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute uniform: no compute program is live");
    return 0;
  }
  S3DNativeProg* np = c->cprogs[c->computeLive].native;
  if (np == NULL || !np->isCompute) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute uniform: no compute program is live");
    return 0;
  }
  S3DNativeVar* v = NULL;
  for (int i = 0; i < np->nvar; i++) {
    if (np->var[i].kind == 1 && np->var[i].stage == 0 && np->var[i].slot == slot) { v = &np->var[i]; break; }
  }
  if (v == NULL || !v->found) {
    static int warned = 0;
    if (!warned) {
      warned = 1;
      fprintf(stderr, "stage3d_d3d: compute uniform %s slot %d is not in the compute `$Globals` -- the write is dropped\n",
              v ? v->name : "(undeclared)", slot);
      fflush(stderr);
    }
    return 1;
  }
  UINT n = (UINT)nfloats * 4u;
  if (v->bytes != 0 && n > v->bytes) n = v->bytes;
  if ((UINT)v->offset + n > (UINT)S3D_CB_REGION) {
    if (err != NULL && errcap > 0) {
      snprintf(err, (size_t)errcap, "compute uniform '%s' does not fit the %d-byte `$Globals` staging region (offset %u + %u bytes)",
               v->name, (int)S3D_CB_REGION, (unsigned)v->offset, (unsigned)n);
    }
    return 0;
  }
  memcpy(c->cstage + v->offset, f, n);
  return 1;
}

// Bind a storage image to the LIVE compute program's u<slot>. The caller (emit) has
// already run as_shader_ensure_compute, so the live program is the one the binding
// is for. A texture that cannot carry a UAV (depth, or a legacy surface made
// without ALLOW_UNORDERED_ACCESS) is refused loudly rather than bound to nothing.
void s3d_compute_bind_storage_texture(void* ctx, int slot, void* tex) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  if (slot < 0 || slot >= S3D_MAX_CIMG) {
    fprintf(stderr, "stage3d_d3d: compute storage image slot u%d is outside this backend's 0..%d range; not bound\n",
            slot, S3D_MAX_CIMG - 1);
    fflush(stderr);
    return;
  }
  S3DTexture* t = (S3DTexture*)tex;
  if (t != NULL && (!t->uav || t->isDepth)) {
    fprintf(stderr, "stage3d_d3d: compute storage image u%d: the texture has no UAV (a depth texture, or one created without ALLOW_UNORDERED_ACCESS); not bound\n", slot);
    fflush(stderr);
    return;
  }
  c->computeTex[slot] = t;
}

// Stage a read-only storage buffer's bytes into an UPLOAD-heap resource bound as a
// raw SRV. Grow-only with a deferred release of the old resource: a buffer the
// previous submission may still read is never overwritten in place.
int s3d_compute_bind_storage_buffer(void* ctx, int slot, const void* bytes, int nbytes, char* err, int errcap) {
  if (ctx == NULL || bytes == NULL || nbytes <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute storage buffer: no context, no payload, or an empty payload");
    return 0;
  }
  S3DContext* c = (S3DContext*)ctx;
  if (slot < 0 || slot >= S3D_MAX_CSBUF) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute storage buffer slot t%d is outside this backend's 0..%d range", slot, S3D_MAX_CSBUF - 1);
    return 0;
  }
  S3DStorageBuf* b = &c->computeBuf[slot];
  const UINT need = s3d_align256((UINT)nbytes);
  const int reusable = (b->res != NULL && b->cap >= need
                        && (b->fence == 0 || c->fence == NULL || c->fence->GetCompletedValue() >= b->fence));
  if (reusable) {
    memcpy(b->map, bytes, (size_t)nbytes);
    if (need > (UINT)nbytes) memset((char*)b->map + nbytes, 0, (size_t)(need - (UINT)nbytes));
    b->size = (UINT)nbytes;
    b->pending = 1;
    c->computeBufUsed[slot] = 1;
    return 1;
  }
  D3D12_HEAP_PROPERTIES hp = {};
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  D3D12_RESOURCE_DESC bd = {};
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = need;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  ID3D12Resource* res = NULL;
  const HRESULT hr = c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                        D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                        __uuidof(ID3D12Resource), (void**)&res);
  if (FAILED(hr) || res == NULL) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute storage buffer t%d: CreateCommittedResource(%u bytes) failed: 0x%08lx", slot, need, (unsigned long)hr);
    return 0;
  }
  void* map = NULL;
  D3D12_RANGE rr = { 0, 0 };
  if (FAILED(res->Map(0, &rr, &map)) || map == NULL) {
    res->Release();
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute storage buffer t%d: Map failed", slot);
    return 0;
  }
  memcpy(map, bytes, (size_t)nbytes);
  if (need > (UINT)nbytes) memset((char*)map + nbytes, 0, (size_t)(need - (UINT)nbytes));
  if (b->res != NULL) s3d_defer_release(c, (IUnknown*)b->res);
  b->res = res;
  b->map = map;
  b->cap = need;
  b->size = (UINT)nbytes;
  b->fence = 0;
  b->pending = 1;
  c->computeBufUsed[slot] = 1;
  return 1;
}

// Record one Dispatch. The group counts come from the caller, the thread-group size
// is baked into the CS ([numthreads]) by the shim -- lx/ly/lz are already-reflected
// values and are unused here on purpose.
int s3d_compute_dispatch(void* ctx, int gx, int gy, int gz, int lx, int ly, int lz, char* err, int errcap) {
  (void)lx; (void)ly; (void)lz;
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (gx <= 0 || gy <= 0 || gz <= 0) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: group counts must all be >= 1 (got %d x %d x %d)", gx, gy, gz);
    return 0;
  }
  if (c->computeLive < 0 || c->computeLive >= S3D_MAX_CPROGS || !c->cprogs[c->computeLive].used) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: no compute program is live");
    return 0;
  }
  S3DCProg* cp = &c->cprogs[c->computeLive];
  S3DNativeProg* np = cp->native;
  if (np == NULL) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: the live compute program has no reflection");
    return 0;
  }
  // Every storage resource the program DECLARES must be bound: dispatching with an
  // unbound u/t register is a shader/backend mismatch, not a soft default.
  for (int i = 0; i < np->nvar; i++) {
    S3DNativeVar* v = &np->var[i];
    if (v->kind == S3D_KIND_STORAGE_IMAGE) {
      if (v->slot < 0 || v->slot >= S3D_MAX_CIMG || c->computeTex[v->slot] == NULL) {
        if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: storage image u%d (`%s`) is not bound -- call bindStorageTexture first", v->slot, v->name);
        return 0;
      }
    } else if (v->kind == S3D_KIND_STORAGE_BUFFER) {
      if (v->slot < 0 || v->slot >= S3D_MAX_CSBUF || !c->computeBufUsed[v->slot] || c->computeBuf[v->slot].res == NULL) {
        if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: storage buffer t%d (`%s`) is not bound -- call bindStorageBuffer first", v->slot, v->name);
        return 0;
      }
    }
  }
  // Close any open graphics batch so its draws are submitted before the dispatch,
  // then record the dispatch in a batch of its own.
  if (c->listOpen) s3d_batch_end(c, 0);
  if (!s3d_batch_begin(c)) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: could not open a command list");
    return 0;
  }
  // (1) transition every bound storage image to UNORDERED_ACCESS
  for (int s = 0; s < S3D_MAX_CIMG; s++) {
    S3DTexture* t = c->computeTex[s];
    if (t == NULL || t->res == NULL) continue;
    if (t->state != D3D12_RESOURCE_STATE_UNORDERED_ACCESS) {
      D3D12_RESOURCE_BARRIER b = {};
      b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
      b.Transition.pResource = t->res;
      b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
      b.Transition.StateBefore = t->state;
      b.Transition.StateAfter = D3D12_RESOURCE_STATE_UNORDERED_ACCESS;
      c->list->ResourceBarrier(1, &b);
      s3d_tex_state_all(t, D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
    }
  }
  // (2) upload the staged `$Globals` into a fresh region of the slot's fragment CB
  //     buffer (compute has no second stage, so the fragment slot is simply the one
  //     this context already grows and waits on)
  if (!s3d_ensure_cb(c, c->slot, 1, S3D_CB_BYTES)) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: constant buffer allocation failed");
    s3d_batch_end(c, 0);
    return 0;
  }
  if (c->cbCurF + (UINT)S3D_CB_REGION > (UINT)S3D_CB_BYTES) c->cbCurF = 0;
  const UINT off = c->cbCurF;
  c->cbCurF = off + (UINT)S3D_CB_REGION;
  s3d_wait_slot(c, c->slot);   // the previous submission on this slot may still read it
  {
    char* base = (char*)c->fcMap[c->slot];
    if (base == NULL) {
      if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: constant buffer is not mapped");
      s3d_batch_end(c, 0);
      return 0;
    }
    memcpy(base + off, c->cstage, (size_t)S3D_CB_REGION);
  }
  // (3) descriptor tables: u0..u3 (typed UAVs) then t0..t3 (raw SRVs) as ONE block.
  // Every slot gets a VALID view: an unused UAV slot points at a 1x1 rgba32f dummy
  // and an unused SRV slot at the always-zero buffer. (A NULL view removes the device.)
  if (c->uavDummy == NULL) {
    c->uavDummy = s3d_make_texture_fmt(c, 1, 1, 1, 1, 0, 0, 0, DXGI_FORMAT_R32G32B32A32_FLOAT, 1);
  }
  if (!s3d_ensure_zero_buf(c)) {
    if (err != NULL && errcap > 0) snprintf(err, (size_t)errcap, "compute dispatch: the zero buffer could not be created");
    s3d_batch_end(c, 0);
    return 0;
  }
  const UINT descBase = s3d_srv_block_n(c, (UINT)(S3D_MAX_CIMG + S3D_MAX_CSBUF));
  for (int s = 0; s < S3D_MAX_CIMG; s++)
    s3d_write_uav(c, descBase + (UINT)s, c->computeTex[s] != NULL ? c->computeTex[s] : c->uavDummy);
  for (int s = 0; s < S3D_MAX_CSBUF; s++) {
    S3DStorageBuf* b = &c->computeBuf[s];
    if (c->computeBufUsed[s] && b->res != NULL) s3d_write_srv_buf(c, descBase + (UINT)(S3D_MAX_CIMG + s), b->res, b->size);
    else s3d_write_srv_buf(c, descBase + (UINT)(S3D_MAX_CIMG + s), c->zeroBuf, 256);
  }
  D3D12_GPU_DESCRIPTOR_HANDLE uavH = c->srvHeap->GetGPUDescriptorHandleForHeapStart();
  uavH.ptr += (SIZE_T)descBase * c->srvInc;
  D3D12_GPU_DESCRIPTOR_HANDLE srvH = uavH;
  srvH.ptr += (SIZE_T)S3D_MAX_CIMG * c->srvInc;
  ID3D12DescriptorHeap* heaps[1] = { c->srvHeap };
  c->list->SetDescriptorHeaps(1, heaps);
  c->list->SetComputeRootSignature(c->computeRootSig);
  c->list->SetComputeRootConstantBufferView(S3D_CROOT_CB,
                                            c->fcBuf[c->slot]->GetGPUVirtualAddress() + off);
  c->list->SetComputeRootDescriptorTable(S3D_CROOT_UAV, uavH);
  c->list->SetComputeRootDescriptorTable(S3D_CROOT_SRV, srvH);
  c->list->SetPipelineState(cp->pso);
  c->list->Dispatch((UINT)gx, (UINT)gy, (UINT)gz);
  // (4) back to the state every later draw and the compositor expect
  for (int s = 0; s < S3D_MAX_CIMG; s++) {
    S3DTexture* t = c->computeTex[s];
    if (t == NULL || t->res == NULL) continue;
    if (t->state == D3D12_RESOURCE_STATE_UNORDERED_ACCESS) {
      D3D12_RESOURCE_BARRIER b = {};
      b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
      b.Transition.pResource = t->res;
      b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
      b.Transition.StateBefore = D3D12_RESOURCE_STATE_UNORDERED_ACCESS;
      b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
      c->list->ResourceBarrier(1, &b);
      s3d_tex_state_all(t, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    }
  }
  c->list->SetComputeRootSignature(NULL);
  s3d_batch_end(c, 0);
  if (s3d_env("ASC_COMPUTE_DEBUG")) {
    s3d_wait_idle(c);
    fprintf(stderr, "S3DC dispatch %dx%dx%d removed=0x%08lx\n", gx, gy, gz,
            (unsigned long)c->device->GetDeviceRemovedReason());
    ID3D12InfoQueue* iq = NULL;
    if (SUCCEEDED(c->device->QueryInterface(__uuidof(ID3D12InfoQueue), (void**)&iq)) && iq != NULL) {
      const UINT64 n = iq->GetNumStoredMessages();
      fprintf(stderr, "S3DC infoqueue: %llu message(s)\n", (unsigned long long)n);
      for (UINT64 i = 0; i < n; i++) {
        SIZE_T len = 0;
        iq->GetMessage(i, NULL, &len);
        if (len == 0) continue;
        D3D12_MESSAGE* m = (D3D12_MESSAGE*)malloc(len);
        if (m != NULL && SUCCEEDED(iq->GetMessage(i, m, &len)))
          fprintf(stderr, "  D3D12[%llu]: %s\n", (unsigned long long)i, (const char*)m->pDescription);
        free(m);
      }
      iq->ClearStoredMessages();
      iq->Release();
    }
    fflush(stderr);
  }
  return 1;
}

// ---- native textures -------------------------------------------------------

// The shim's format ids, mapped onto DXGI. Ids follow Context3DNative's own enum
// (see stage3d_glue.mm's s3d_fmt_from_id): 0 BGRA8, 1 RGBA32F, 2 R32F, 3 RG32F,
// 4 RGBA16F, 5 R16F, 6 RG16F, 7 R11G11B10F, 8 R8, 9 D32F, 10 D16.
static DXGI_FORMAT s3d_dxgi_from_fmt_id(int id) {
  switch (id) {
    case 0:  return DXGI_FORMAT_B8G8R8A8_UNORM;
    case 1:  return DXGI_FORMAT_R32G32B32A32_FLOAT;
    case 2:  return DXGI_FORMAT_R32_FLOAT;
    case 3:  return DXGI_FORMAT_R32G32_FLOAT;
    case 4:  return DXGI_FORMAT_R16G16B16A16_FLOAT;
    case 5:  return DXGI_FORMAT_R16_FLOAT;
    case 6:  return DXGI_FORMAT_R16G16_FLOAT;
    case 7:  return DXGI_FORMAT_R11G11B10_FLOAT;
    case 8:  return DXGI_FORMAT_R8_UNORM;
    case 9:  return DXGI_FORMAT_D32_FLOAT;
    case 10: return DXGI_FORMAT_D16_UNORM;
    default: return DXGI_FORMAT_UNKNOWN;
  }
}

// D3D12 has no blit-style mip generation: D3D11's GenerateMips helper was dropped
// from the API, and the alternatives are a compute pass or a per-level render pass.
// So the chain is built on the CPU -- read level 0 back, box-filter it down, upload
// each level -- which is exact, needs no shader, and cannot collide with whatever
// program and render target the frame has live at the time.
//
// It is deliberately limited to 4-byte BGRA8 surfaces, because that is the only
// layout s3d_readback_into produces; a float-format chain is REPORTED rather than
// half-filled, since a mip-sampling draw would then read uninitialised levels (the
// AIR-faithful behaviour for a chain-less texture is to drop the draw entirely --
// see the gate in s3d_draw -- so "some levels exist" is the worst of both worlds).
// ---- generateMipmaps for formats other than 8-bit BGRA8 ----
//
// A mip chain is a box filter, so each level is the mean of a 2x2 block of the level
// above. The sample is read into float regardless of the storage format: averaging a
// half-float chain in 8 bits would band an HDR ramp long before the bloom saw it.

enum { S3D_MIP_U8 = 0, S3D_MIP_F16 = 1, S3D_MIP_F32 = 2 };

static float s3d_half_to_float(uint16_t h) {
  const uint32_t sign = (uint32_t)(h & 0x8000u) << 16;
  const uint32_t exp = (uint32_t)(h >> 10) & 0x1Fu;
  const uint32_t man = (uint32_t)(h & 0x3FFu);
  uint32_t bits;
  if (exp == 0) {
    if (man == 0) {
      bits = sign;                                       // +-0
    } else {
      // Subnormal: the value is man * 2^-24, so shift the leading 1 up to bit 10 and
      // drop the exponent by one per shift.
      uint32_t m = man;
      int shift = 0;
      while ((m & 0x400u) == 0) { m <<= 1; shift++; }
      m &= 0x3FFu;
      bits = sign | ((uint32_t)(127 - 14 - shift) << 23) | (m << 13);
    }
  } else if (exp == 31) {
    bits = sign | 0x7F800000u | (man << 13);             // inf / nan
  } else {
    bits = sign | ((exp + 127u - 15u) << 23) | (man << 13);
  }
  float f;
  memcpy(&f, &bits, sizeof(f));
  return f;
}

static uint16_t s3d_float_to_half(float f) {
  uint32_t x;
  memcpy(&x, &f, sizeof(x));
  const uint32_t sign = (x >> 16) & 0x8000u;
  const uint32_t fexp = (x >> 23) & 0xFFu;
  const uint32_t man = x & 0x7FFFFFu;
  if (fexp == 0xFFu) return (uint16_t)(sign | 0x7C00u | (man ? 0x200u : 0u));  // inf / nan
  const int32_t exp = (int32_t)fexp - 127 + 15;
  if (exp >= 31) return (uint16_t)(sign | 0x7C00u);      // overflow -> inf
  if (exp <= 0) {
    if (exp < -10) return (uint16_t)sign;                // underflow -> 0
    const uint32_t m = man | 0x800000u;                  // restore the implicit 1
    const int shift = 14 - exp;
    uint32_t h = m >> shift;
    if ((m >> (shift - 1)) & 1u) h++;                    // round to nearest
    return (uint16_t)(sign | h);
  }
  // A carry out of the mantissa here lands in the exponent, which is the correct
  // rounding (the largest finite mantissa + 1 is the next binade, not a wrapped one).
  uint32_t h = ((uint32_t)exp << 10) | (man >> 13);
  if ((man >> 12) & 1u) h++;
  return (uint16_t)(sign | h);
}

// Bytes per pixel, how a sample decodes, and how many channels it carries. Returns 0 for
// a format this backend cannot chain, so the caller reports rather than guesses.
static int s3d_mip_format(DXGI_FORMAT f, int* bpp, int* kind, int* comps) {
  switch (f) {
    case DXGI_FORMAT_B8G8R8A8_UNORM:
    case DXGI_FORMAT_R8G8B8A8_UNORM:
      *bpp = 4; *kind = S3D_MIP_U8; *comps = 4; return 1;
    case DXGI_FORMAT_R8_UNORM:
      *bpp = 1; *kind = S3D_MIP_U8; *comps = 1; return 1;
    case DXGI_FORMAT_R16G16B16A16_FLOAT:
      *bpp = 8; *kind = S3D_MIP_F16; *comps = 4; return 1;
    case DXGI_FORMAT_R32G32B32A32_FLOAT:
      *bpp = 16; *kind = S3D_MIP_F32; *comps = 4; return 1;
    case DXGI_FORMAT_R32_FLOAT:
      *bpp = 4; *kind = S3D_MIP_F32; *comps = 1; return 1;
    default:
      return 0;
  }
}

static void s3d_mip_load(const uint8_t* p, int kind, int comps, float* out) {
  if (kind == S3D_MIP_U8) {
    for (int i = 0; i < comps; i++) out[i] = (float)p[i] * (1.0f / 255.0f);
  } else if (kind == S3D_MIP_F16) {
    uint16_t h[4];
    memcpy(h, p, (size_t)comps * sizeof(uint16_t));
    for (int i = 0; i < comps; i++) out[i] = s3d_half_to_float(h[i]);
  } else {
    float v[4];
    memcpy(v, p, (size_t)comps * sizeof(float));
    for (int i = 0; i < comps; i++) out[i] = v[i];
  }
  for (int i = comps; i < 4; i++) out[i] = 0.0f;
}

static void s3d_mip_store(uint8_t* q, int kind, int comps, const float* v) {
  if (kind == S3D_MIP_U8) {
    for (int i = 0; i < comps; i++) {
      float f = v[i] * 255.0f + 0.5f;
      if (!(f > 0.0f)) f = 0.0f;                         // also catches NaN
      if (f > 255.0f) f = 255.0f;
      q[i] = (uint8_t)f;
    }
  } else if (kind == S3D_MIP_F16) {
    uint16_t h[4];
    for (int i = 0; i < comps; i++) h[i] = s3d_float_to_half(v[i]);
    memcpy(q, h, (size_t)comps * sizeof(uint16_t));
  } else {
    float f[4];
    for (int i = 0; i < comps; i++) f[i] = v[i];
    memcpy(q, f, (size_t)comps * sizeof(float));
  }
}

static void s3d_generate_mips_generic(S3DContext* c, S3DTexture* t, int bpp, int kind,
                                      int comps) {
  const UINT pitch = s3d_align256((UINT)t->width * (UINT)bpp);
  uint8_t* src = (uint8_t*)malloc((size_t)pitch * (size_t)t->height);
  if (src == NULL) return;
  if (!s3d_readback_into_bpp(c, t, src, bpp)) { free(src); return; }
  int pw = t->width, ph = t->height;
  UINT spitch = pitch;
  for (int lv = 1; lv < t->mips; lv++) {
    const int nw = pw > 1 ? pw / 2 : 1;
    const int nh = ph > 1 ? ph / 2 : 1;
    uint8_t* dst = (uint8_t*)malloc((size_t)nw * (size_t)nh * (size_t)bpp);
    if (dst == NULL) break;
    for (int y = 0; y < nh; y++) {
      const int y0 = (ph > 1) ? y * 2 : 0;
      const int y1 = (ph > 1) ? (y0 + 1 < ph ? y0 + 1 : y0) : y0;
      for (int x = 0; x < nw; x++) {
        const int x0 = (pw > 1) ? x * 2 : 0;
        const int x1 = (pw > 1) ? (x0 + 1 < pw ? x0 + 1 : x0) : x0;
        float acc[4] = {0.0f, 0.0f, 0.0f, 0.0f};
        const int xs[2] = {x0, x1};
        const int ys[2] = {y0, y1};
        for (int k = 0; k < 4; k++) {
          float v[4];
          const int px = xs[k & 1], py = ys[k >> 1];
          s3d_mip_load(src + (size_t)py * spitch + (size_t)px * (size_t)bpp, kind, comps, v);
          for (int ch = 0; ch < comps; ch++) acc[ch] += v[ch];
        }
        for (int ch = 0; ch < comps; ch++) acc[ch] *= 0.25f;
        s3d_mip_store(dst + ((size_t)y * (size_t)nw + (size_t)x) * (size_t)bpp, kind, comps,
                      acc);
      }
    }

    s3d_upload_region_bpp(c, t, lv, nw, nh, dst, nw, bpp);
    free(src);
    src = dst;
    spitch = (UINT)nw * (UINT)bpp;
    pw = nw;
    ph = nh;
  }
  free(src);
}

// ---- GPU mip-chain generation -------------------------------------------------------
// D3D12 has no blit-style mip generation (D3D11's GenerateMips helper was dropped), so
// each level is produced by a fullscreen pass that samples the level above with a
// bilinear filter -- a 2x box filter when the destination is half the source, because
// every destination texel centre lands between four source texels. This replaced the
// CPU path for colour render targets: a readback plus a CreateCommittedResource plus a
// blocking submit PER LEVEL measured 3-4 ms for one 256x256 RGBA16F chain, and the
// ocean's FFT generates eight chains per frame (23-33 ms of a 70 ms frame).
#define S3D_BLIT_MAX_MIPS 16
static const char* S3D_BLIT_HLSL =
    "Texture2D<float4> tex : register(t0);\n"
    "SamplerState smp : register(s0);\n"
    "struct VSOut { float4 pos : SV_Position; float2 uv : TEXCOORD0; };\n"
    "VSOut vs_main(uint id : SV_VertexID) {\n"
    "  VSOut o;\n"
    "  float2 p = float2((id << 1) & 2, id & 2);\n"
    "  o.pos = float4(p * 2.0 - 1.0, 0.0, 1.0);\n"
    "  o.uv = float2(p.x, 1.0 - p.y);\n"
    "  return o;\n"
    "}\n"
    "float4 fs_main(VSOut i) : SV_Target { return tex.SampleLevel(smp, i.uv, 0); }\n";

static D3D12_CPU_DESCRIPTOR_HANDLE s3d_srv_cpu(S3DContext* c, UINT index) {
  D3D12_CPU_DESCRIPTOR_HANDLE h = c->srvHeap->GetCPUDescriptorHandleForHeapStart();
  h.ptr += (SIZE_T)index * c->srvInc;
  return h;
}

// Lazily build the shared root signature / shaders / RTV heap and the pipeline for
// one target format. Returns 0 when the format cannot be a blit target (the caller
// then keeps the CPU path).
static int s3d_blit_ensure(S3DContext* c, DXGI_FORMAT fmt) {
  if (c->blitSig == NULL) {
    D3D12_DESCRIPTOR_RANGE r = {};
    r.RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    r.NumDescriptors = 1;
    r.BaseShaderRegister = 0;
    r.RegisterSpace = 0;
    r.OffsetInDescriptorsFromTableStart = 0;
    D3D12_ROOT_PARAMETER p = {};
    p.ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    p.DescriptorTable.NumDescriptorRanges = 1;
    p.DescriptorTable.pDescriptorRanges = &r;
    p.ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
    D3D12_STATIC_SAMPLER_DESC sm = {};
    sm.Filter = D3D12_FILTER_MIN_MAG_MIP_LINEAR;
    sm.AddressU = sm.AddressV = sm.AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    sm.MipLODBias = 0.0f;
    sm.MaxAnisotropy = 1;
    sm.ComparisonFunc = D3D12_COMPARISON_FUNC_NEVER;
    sm.BorderColor = D3D12_STATIC_BORDER_COLOR_TRANSPARENT_BLACK;
    sm.MinLOD = 0.0f;
    sm.MaxLOD = D3D12_FLOAT32_MAX;
    sm.ShaderRegister = 0;
    sm.RegisterSpace = 0;
    sm.ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
    D3D12_ROOT_SIGNATURE_DESC rd = {};
    rd.NumParameters = 1;
    rd.pParameters = &p;
    rd.NumStaticSamplers = 1;
    rd.pStaticSamplers = &sm;
    rd.Flags = D3D12_ROOT_SIGNATURE_FLAG_NONE;
    ID3DBlob* sig = NULL;
    ID3DBlob* serr = NULL;
    HRESULT hr = D3D12SerializeRootSignature(&rd, D3D_ROOT_SIGNATURE_VERSION_1, &sig, &serr);
    if (FAILED(hr) || sig == NULL) {
      fprintf(stderr, "stage3d_d3d: mip blit root signature serialization failed (0x%08lx)\n", (unsigned long)hr);
      fflush(stderr);
      if (serr) serr->Release();
      if (sig) sig->Release();
      return 0;
    }
    hr = c->device->CreateRootSignature(0, sig->GetBufferPointer(), sig->GetBufferSize(),
                                        __uuidof(ID3D12RootSignature), (void**)&c->blitSig);
    sig->Release();
    if (serr) serr->Release();
    if (FAILED(hr) || c->blitSig == NULL) {
      fprintf(stderr, "stage3d_d3d: mip blit root signature creation failed (0x%08lx)\n", (unsigned long)hr);
      fflush(stderr);
      return 0;
    }
    char eb[256];
    eb[0] = 0;
    // NULL context: the blit pair is compiled once per context and owned by it; the
    // content cache would keep a second reference for no reuse.
    if (!s3d_compile_stage(NULL, S3D_BLIT_HLSL, "vs_main", "vs_5_1", &c->blitVs, eb, (int)sizeof eb) ||
        !s3d_compile_stage(NULL, S3D_BLIT_HLSL, "fs_main", "ps_5_1", &c->blitPs, eb, (int)sizeof eb)) {
      fprintf(stderr, "stage3d_d3d: mip blit shader failed to compile: %s\n", eb);
      fflush(stderr);
      return 0;
    }
    D3D12_DESCRIPTOR_HEAP_DESC hd = {};
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
    hd.NumDescriptors = S3D_BLIT_MAX_MIPS;
    hd.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_NONE;
    hr = c->device->CreateDescriptorHeap(&hd, __uuidof(ID3D12DescriptorHeap), (void**)&c->blitRtvHeap);
    if (FAILED(hr) || c->blitRtvHeap == NULL) {
      fprintf(stderr, "stage3d_d3d: mip blit RTV heap creation failed (0x%08lx)\n", (unsigned long)hr);
      fflush(stderr);
      return 0;
    }
    c->blitRtvInc = c->device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_RTV);
  }
  for (int i = 0; i < c->nblitPso; i++) if (c->blitFmt[i] == fmt) return 1;
  if (c->nblitPso >= (int)(sizeof c->blitPso / sizeof c->blitPso[0])) return 0;
  D3D12_GRAPHICS_PIPELINE_STATE_DESC pd = {};
  pd.pRootSignature = c->blitSig;
  pd.VS.pShaderBytecode = c->blitVs->GetBufferPointer();
  pd.VS.BytecodeLength = c->blitVs->GetBufferSize();
  pd.PS.pShaderBytecode = c->blitPs->GetBufferPointer();
  pd.PS.BytecodeLength = c->blitPs->GetBufferSize();
  pd.BlendState.RenderTarget[0].RenderTargetWriteMask = D3D12_COLOR_WRITE_ENABLE_ALL;
  pd.SampleMask = 0xFFFFFFFFu;
  pd.RasterizerState.FillMode = D3D12_FILL_MODE_SOLID;
  pd.RasterizerState.CullMode = D3D12_CULL_MODE_NONE;
  pd.RasterizerState.DepthClipEnable = TRUE;
  pd.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
  pd.NumRenderTargets = 1;
  pd.RTVFormats[0] = fmt;
  pd.SampleDesc.Count = 1;
  pd.DSVFormat = DXGI_FORMAT_UNKNOWN;
  ID3D12PipelineState* pso = NULL;
  const HRESULT hr = c->device->CreateGraphicsPipelineState(&pd, __uuidof(ID3D12PipelineState), (void**)&pso);
  if (FAILED(hr) || pso == NULL) {
    fprintf(stderr, "stage3d_d3d: mip blit PSO for format %d failed (0x%08lx); the CPU mip path stays in use\n",
            (int)fmt, (unsigned long)hr);
    fflush(stderr);
    return 0;
  }
  c->blitPso[c->nblitPso] = pso;
  c->blitFmt[c->nblitPso] = fmt;
  c->nblitPso++;
  return 1;
}

// Build levels 1..mips-1 of a colour render target on the GPU. Returns 1 when the
// chain was produced (the texture is back in PIXEL_SHADER_RESOURCE for all levels).
static int s3d_generate_mips_gpu(S3DContext* c, S3DTexture* t) {
  if (t->isDepth || t->faces != 1 || t->mips <= 1) return 0;
  int mips = t->mips;
  if (mips > S3D_BLIT_MAX_MIPS) mips = S3D_BLIT_MAX_MIPS;
  if (!s3d_blit_ensure(c, t->format)) return 0;
  ID3D12PipelineState* pso = NULL;
  for (int i = 0; i < c->nblitPso; i++) if (c->blitFmt[i] == t->format) { pso = c->blitPso[i]; break; }
  if (pso == NULL) return 0;
  // The open batch may hold the draws that produced level 0: retire it (a blocking
  // flush) BEFORE the blit reads it. One wait per chain is the whole point -- the CPU
  // path paid one per level.
  s3d_batch_end(c, 1);
  if (FAILED(c->upAlloc->Reset())) return 0;
  if (FAILED(c->upList->Reset(c->upAlloc, NULL))) return 0;
  ID3D12GraphicsCommandList* L = c->upList;
  ID3D12DescriptorHeap* heaps[2] = { c->srvHeap, c->smpHeap };
  L->SetDescriptorHeaps(2, heaps);
  L->SetGraphicsRootSignature(c->blitSig);
  L->SetPipelineState(pso);
  L->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  // Whole texture to PIXEL_SHADER_RESOURCE first: level 0 is read as an SRV and every
  // level is returned to that state after being written (the texture-level state the
  // rest of the backend tracks stays PIXEL_SHADER_RESOURCE, as s3d_batch_end leaves a
  // just-rendered target).
  if (t->state != D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE) {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = t->res;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = t->state;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    L->ResourceBarrier(1, &b);
    s3d_tex_state_all(t, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  }
  // One SRV descriptor per source level (slot lv-1) from the frame arena. The GPU is
  // idle here (s3d_batch_end above waited), so writing the descriptors now is safe.
  const UINT srvBase = s3d_srv_block_n(c, (UINT)(mips - 1));
  D3D12_GPU_DESCRIPTOR_HANDLE gpuBase = c->srvHeap->GetGPUDescriptorHandleForHeapStart();
  gpuBase.ptr += (SIZE_T)srvBase * c->srvInc;
  for (int lv = 1; lv < mips; lv++) {
    const UINT sw = (UINT)(t->width >> (lv - 1));
    const UINT sh = (UINT)(t->height >> (lv - 1));
    const UINT dw = sw > 1 ? sw / 2 : 1;
    const UINT dh = sh > 1 ? sh / 2 : 1;
    D3D12_RENDER_TARGET_VIEW_DESC rd = {};
    rd.Format = t->format;
    rd.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2D;
    rd.Texture2D.MipSlice = (UINT)lv;
    rd.Texture2D.PlaneSlice = 0;
    D3D12_CPU_DESCRIPTOR_HANDLE rtv = c->blitRtvHeap->GetCPUDescriptorHandleForHeapStart();
    rtv.ptr += (SIZE_T)(lv - 1) * c->blitRtvInc;
    c->device->CreateRenderTargetView(t->res, &rd, rtv);
    D3D12_SHADER_RESOURCE_VIEW_DESC sd = {};
    sd.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    sd.Format = t->format;
    sd.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
    sd.Texture2D.MostDetailedMip = (UINT)(lv - 1);
    sd.Texture2D.MipLevels = 1;
    sd.Texture2D.PlaneSlice = 0;
    c->device->CreateShaderResourceView(t->res, &sd, s3d_srv_cpu(c, srvBase + (UINT)(lv - 1)));
    // Subresource lv: PIXEL_SHADER_RESOURCE -> RENDER_TARGET -> back.
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = t->res;
    b.Transition.Subresource = (UINT)lv;
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_RENDER_TARGET;
    L->ResourceBarrier(1, &b);
    if (lv < 32) t->mipState[lv] = D3D12_RESOURCE_STATE_RENDER_TARGET;
    L->OMSetRenderTargets(1, &rtv, FALSE, NULL);
    D3D12_VIEWPORT vp = {};
    vp.Width = (FLOAT)dw;
    vp.Height = (FLOAT)dh;
    vp.MaxDepth = 1.0f;
    L->RSSetViewports(1, &vp);
    D3D12_RECT rc = {};
    rc.right = (LONG)dw;
    rc.bottom = (LONG)dh;
    L->RSSetScissorRects(1, &rc);
    D3D12_GPU_DESCRIPTOR_HANDLE gh = gpuBase;
    gh.ptr += (SIZE_T)(lv - 1) * c->srvInc;
    L->SetGraphicsRootDescriptorTable(0, gh);
    L->DrawInstanced(3, 1, 0, 0);
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    L->ResourceBarrier(1, &b);
    if (lv < 32) t->mipState[lv] = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
  }
  return s3d_run_immediate(c);
}

void s3d_generate_mips(void* ctx, void* tex) {
  if (ctx == NULL || tex == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  S3DTexture* t = (S3DTexture*)tex;
  if (t->mips <= 1) return;
  if (!s3d_revive_texture(c, t)) return;
  // Colour render targets: GPU downsample pass (see s3d_generate_mips_gpu). Anything
  // else (upload-only textures, cubes, depth) keeps the CPU path below.
  if (t->isRT && t->faces == 1 && !t->isDepth) {
    if (s3d_generate_mips_gpu(c, t)) return;
  }
  if (t->format != DXGI_FORMAT_B8G8R8A8_UNORM) {
    int bpp = 0, kind = 0, comps = 0;
    if (!s3d_mip_format(t->format, &bpp, &kind, &comps)) {
      fprintf(stderr, "stage3d_d3d: generateMipmaps: format %d is not generated on this "
                      "backend; the levels above 0 stay uninitialised\n",
              (int)t->format);
      fflush(stderr);
      return;
    }
    s3d_generate_mips_generic(c, t, bpp, kind, comps);
    return;
  }
  const UINT pitch = s3d_align256((UINT)t->width * 4u);
  uint8_t* src = (uint8_t*)malloc((size_t)pitch * (size_t)t->height);
  if (src == NULL) return;
  if (!s3d_readback_into(c, t, src)) { free(src); return; }
  int pw = t->width, ph = t->height;
  UINT spitch = pitch;
  for (int lv = 1; lv < t->mips; lv++) {
    const int nw = pw > 1 ? pw / 2 : 1;
    const int nh = ph > 1 ? ph / 2 : 1;
    uint32_t* dst = (uint32_t*)malloc((size_t)nw * (size_t)nh * 4u);
    if (dst == NULL) break;
    for (int y = 0; y < nh; y++) {
      const int y0 = (ph > 1) ? y * 2 : 0;
      const int y1 = (ph > 1) ? (y0 + 1 < ph ? y0 + 1 : y0) : y0;
      for (int x = 0; x < nw; x++) {
        const int x0 = (pw > 1) ? x * 2 : 0;
        const int x1 = (pw > 1) ? (x0 + 1 < pw ? x0 + 1 : x0) : x0;
        uint32_t acc[4] = {0, 0, 0, 0};
        const int xs[2] = {x0, x1};
        const int ys[2] = {y0, y1};
        for (int k = 0; k < 4; k++) {
          const int px = xs[k & 1], py = ys[k >> 1];
          const uint8_t* p = src + (size_t)py * spitch + (size_t)px * 4u;
          acc[0] += p[0]; acc[1] += p[1]; acc[2] += p[2]; acc[3] += p[3];
        }
        uint8_t* q = (uint8_t*)&dst[(size_t)y * (size_t)nw + (size_t)x];
        q[0] = (uint8_t)(acc[0] / 4); q[1] = (uint8_t)(acc[1] / 4);
        q[2] = (uint8_t)(acc[2] / 4); q[3] = (uint8_t)(acc[3] / 4);
      }
    }
    s3d_upload_region(c, t, lv, nw, nh, dst, nw);
    free(src);
    src = (uint8_t*)dst;
    spitch = (UINT)nw * 4u;
    pw = nw;
    ph = nh;
  }
  free(src);
}

int s3d_set_target_samples(void* ctx, void* tex, int samples) {
  if (ctx == NULL || tex == NULL) return 0;
  // Per-target multisampling needs a multisampled resource plus a resolve pass, and
  // every texture this backend creates is created single-sampled (SampleDesc.Count=1
  // in s3d_make_texture_fmt). Reporting 0 is the honest answer: the caller (the
  // generated Context3DNative.setRenderTargetSamples) turns it into a diagnostic
  // instead of a silently ignored quality knob. `samples <= 1` is the state we are
  // already in, so it succeeds.
  if (samples <= 1) return 1;
  static int warned = 0;
  if (!warned) {
    warned = 1;
    fprintf(stderr, "stage3d_d3d: setRenderTargetSamples(%d) is not supported on this "
                    "backend -- targets stay single-sampled\n", samples);
    fflush(stderr);
  }
  return 0;
}

void* s3d_create_texture_fmt(void* ctx, int width, int height, int fmtId,
                             int renderable, int mipmapped) {
  if (ctx == NULL || width <= 0 || height <= 0) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  const DXGI_FORMAT fmt = s3d_dxgi_from_fmt_id(fmtId);
  if (fmt == DXGI_FORMAT_UNKNOWN) {
    fprintf(stderr, "stage3d_d3d: native texture format id %d has no D3D12 mapping\n", fmtId);
    fflush(stderr);
    return NULL;
  }
  const int isDepth = (fmtId == 9 || fmtId == 10);
  // "mipmapped" means the resource CARRIES a full chain (level 0 is what the app
  // writes; further levels are its own uploads). A texture created without one and
  // then sampled with a mip filter drops the draw -- see s3d_draw's AIR gate.
  int mips = 1;
  if (mipmapped) {
    int m = width > height ? width : height;
    while (m > 1) { m >>= 1; mips++; }
  }
  // A depth attachment is NOT a colour render target: createDepthTexture passes
  // renderable=1, but letting that set isRT would call CreateRenderTargetView on a
  // D32_FLOAT/D16 resource, which is invalid and removes the D3D12 device
  // (INVALID_CALL, reported at the NEXT CreateCommittedResource). The back buffer
  // depth avoids this by passing isRT=0; do the same for any depth format.
  S3DTexture* t = s3d_make_texture_fmt(c, width, height, mips, 1, (renderable && !isDepth) ? 1 : 0,
                                       isDepth, 0, fmt, !isDepth);
  if (t != NULL) t->hasChain = (mips > 1) ? 1 : 0;
  return (void*)t;
}

// ---- readback --------------------------------------------------------------

// Copy one texture into a READBACK-heap buffer and memcpy the rows out. Returns 1
// on success.
static int s3d_readback_into_bpp(S3DContext* c, S3DTexture* src, uint8_t* out, int bpp) {
  if (src == NULL || out == NULL || bpp <= 0) return 0;
  s3d_batch_end(c, 1);
  const UINT rowPitch = s3d_align256((UINT)src->width * (UINT)bpp);
  const UINT bytes = rowPitch * (UINT)src->height;
  if (c->rbBuf == NULL || c->rbBytes < bytes) {
    if (c->rbBuf) { c->rbBuf->Release(); c->rbBuf = NULL; }
    D3D12_HEAP_PROPERTIES hp = {};
    hp.Type = D3D12_HEAP_TYPE_READBACK;
    D3D12_RESOURCE_DESC bd = {};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = bytes;
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.SampleDesc.Count = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    if (FAILED(c->device->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                  D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                  __uuidof(ID3D12Resource), (void**)&c->rbBuf)))
      return 0;
    c->rbBytes = bytes;
  }
  c->rbRowPitch = rowPitch;
  if (FAILED(c->upAlloc->Reset())) return 0;
  if (FAILED(c->upList->Reset(c->upAlloc, NULL))) return 0;
  D3D12_RESOURCE_STATES before = src->state;
  if (before != D3D12_RESOURCE_STATE_COPY_SOURCE) {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = src->res;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = before;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_COPY_SOURCE;
    c->upList->ResourceBarrier(1, &b);
    s3d_tex_state_all(src, D3D12_RESOURCE_STATE_COPY_SOURCE);
  }
  D3D12_TEXTURE_COPY_LOCATION dst = {};
  dst.pResource = c->rbBuf;
  dst.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
  dst.PlacedFootprint.Offset = 0;
  dst.PlacedFootprint.Footprint.Format = src->format;
  dst.PlacedFootprint.Footprint.Width = (UINT)src->width;
  dst.PlacedFootprint.Footprint.Height = (UINT)src->height;
  dst.PlacedFootprint.Footprint.Depth = 1;
  dst.PlacedFootprint.Footprint.RowPitch = rowPitch;
  D3D12_TEXTURE_COPY_LOCATION srcL = {};
  srcL.pResource = src->res;
  srcL.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
  srcL.SubresourceIndex = 0;
  c->upList->CopyTextureRegion(&dst, 0, 0, 0, &srcL, NULL);
  {
    // Leave the texture in the frame invariant state the compositor expects.
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = src->res;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_SOURCE;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    c->upList->ResourceBarrier(1, &b);
    s3d_tex_state_all(src, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  }
  if (!s3d_run_immediate(c)) return 0;

  void* map = NULL;
  D3D12_RANGE rr = { 0, (SIZE_T)bytes };
  if (FAILED(c->rbBuf->Map(0, &rr, &map)) || map == NULL) return 0;
  for (int y = 0; y < src->height; y++) {
    memcpy(out + (size_t)y * (size_t)src->width * (size_t)bpp,
           (const uint8_t*)map + (size_t)y * rowPitch,
           (size_t)src->width * (size_t)bpp);
  }
  D3D12_RANGE wr = { 0, 0 };
  c->rbBuf->Unmap(0, &wr);
  return 1;
}

static int s3d_readback_into(S3DContext* c, S3DTexture* src, uint8_t* out) {
  return s3d_readback_into_bpp(c, src, out, 4);
}

// Read back the back-buffer target (drawToBitmapData reads the frame target, not
// the render-to-texture override -- same as stage3d_glue.mm).
int s3d_readback(void* ctx, uint8_t* out) {
  if (ctx == NULL) return 0;
  return s3d_readback_into((S3DContext*)ctx, ((S3DContext*)ctx)->target, out);
}
// Read back the CURRENT render target (override if set, else the back buffer).
int s3d_readback_render(void* ctx, uint8_t* out) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  return s3d_readback_into(c, s3d_cur_target(c), out);
}

int s3d_width(void* ctx) { return ctx ? ((S3DContext*)ctx)->width : 0; }
int s3d_height(void* ctx) { return ctx ? ((S3DContext*)ctx)->height : 0; }

// Largest 2D texture edge this backend can allocate. The device is created at
// D3D_FEATURE_LEVEL_11_0 (see s3d_create), which guarantees 16384, so a constant is
// exact here rather than an approximation. The generated C reads it to decide both
// the Context3D profile it reports and the #3683 "Texture too big" ceiling -- the
// profile claim and the enforced limit must never disagree.
int s3d_max_texture_size(void) { return 16384; }

// ---- render-to-texture -----------------------------------------------------

// Same split as the Metal and WebGL backends: the isHalf variant is the real entry
// point, the no-format wrapper below calls it, so it is declared first.
void* s3d_create_render_texture_fmt(void* ctx, int width, int height, int isHalf);

void* s3d_create_render_texture(void* ctx, int width, int height) {
  return s3d_create_render_texture_fmt(ctx, width, height, 0);
}

// isHalf != 0 allocates an R16G16B16A16_FLOAT render target for
// Context3DTextureFormat.RGBA_HALF_FLOAT (see s3d_select_pso for the pipeline side).
void* s3d_create_render_texture_fmt(void* ctx, int width, int height, int isHalf) {
  if (ctx == NULL || width <= 0 || height <= 0) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  // A render-target texture is created with ALLOW_RENDER_TARGET and an RTV slot:
  // drawTriangles renders into it while it is the render override, and setTextureAt
  // can later sample it as fsN.
  return (void*)s3d_make_texture_fmt(c, width, height, 1, 1, 1, 0, isHalf ? 1 : 0,
                                     DXGI_FORMAT_UNKNOWN, 1);
}

// Bytes of texture this backend will attempt in ONE allocation: what is left of the
// LOCAL (VRAM) budget. QueryVideoMemoryInfo is an IDXGIAdapter3 method, NOT an
// ID3D12Device one -- the device only hands out the adapter it was created on -- so
// the path is device -> IDXGIDevice::GetAdapter -> IDXGIAdapter3. That is also why
// the segment-group enum is DXGI_MEMORY_SEGMENT_GROUP_LOCAL rather than the
// D3D12_* spelling. Falls back to 2 GiB when the query is unavailable, which is
// above every realistic single texture and still stops a 16384x16384x8 B = 2 GiB
// half-float request from being attempted.
double s3d_max_texture_memory(void) {
  if (s3d_live_n > 0 && s3d_live[0]->device != NULL) {
    IDXGIDevice* dxgiDev = NULL;
    if (SUCCEEDED(s3d_live[0]->device->QueryInterface(__uuidof(IDXGIDevice), (void**)&dxgiDev)) &&
        dxgiDev != NULL) {
      IDXGIAdapter* adapter = NULL;
      if (SUCCEEDED(dxgiDev->GetAdapter(&adapter)) && adapter != NULL) {
        IDXGIAdapter3* adapter3 = NULL;
        if (SUCCEEDED(adapter->QueryInterface(__uuidof(IDXGIAdapter3), (void**)&adapter3)) &&
            adapter3 != NULL) {
          DXGI_QUERY_VIDEO_MEMORY_INFO info = {};
          if (SUCCEEDED(adapter3->QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &info)) &&
              info.Budget > 0) {
            const UINT64 freeBytes =
                info.Budget > info.CurrentUsage ? info.Budget - info.CurrentUsage : 0;
            adapter3->Release();
            adapter->Release();
            dxgiDev->Release();
            return (double)freeBytes;
          }
          adapter3->Release();
        }
        adapter->Release();
      }
      dxgiDev->Release();
    }
  }
  return 2147483648.0;
}

// Bind the render override. tex == NULL restores the back-buffer target.
void s3d_set_render_target(void* ctx, void* tex, int enableDepthAndStencil) {
  if (ctx == NULL) return;
  S3DContext* c = (S3DContext*)ctx;
  // Stage3D setRenderToTexture/setRenderToBackBuffer claims the render target from
  // any previous Context3DNative.setRenderTargets set: native draws and clears on
  // native programs otherwise keep binding nativeColors/nativeDepth and never
  // touch this Stage3D target (stale-attachment channel hijack).
  for (int i = 0; i < 8; i++) c->nativeColors[i] = NULL;
  c->nativeDepth = NULL;
  c->nativeMipLevel = 0;
  if (tex != NULL) {
    S3DTexture* t = (S3DTexture*)tex;
    if (!s3d_revive_texture(c, t)) return;
    if (!t->isRT) {
      fprintf(stderr, "stage3d_d3d: setRenderToTexture: texture %dx%d has no render-target "
                      "usage -- pass ignored\n", t->width, t->height);
      return;
    }
    if (enableDepthAndStencil &&
        (c->rtDepth == NULL || c->rtDepthW != t->width || c->rtDepthH != t->height)) {
      // Look the size up in the per-(w,h) cache first: switching between two RT
      // sizes used to free and recreate the depth texture on every pass.
      S3DTexture* pick = NULL;
      for (int i = 0; i < c->nRtDepths; i++) {
        if (c->rtDepthSize[i][0] == t->width && c->rtDepthSize[i][1] == t->height) {
          pick = c->rtDepths[i];
          break;
        }
      }
      if (pick == NULL) {
        if (c->nRtDepths < S3D_RT_DEPTH_SLOTS) {
          pick = s3d_make_texture(c, t->width, t->height, 1, 1, 0, 1);
          if (pick != NULL) {
            c->rtDepths[c->nRtDepths] = pick;
            c->rtDepthSize[c->nRtDepths][0] = t->width;
            c->rtDepthSize[c->nRtDepths][1] = t->height;
            c->nRtDepths++;
          }
        } else if (c->rtDepth != NULL) {
          // Cache full: recycle the slot of the depth target bound right now.
          for (int i = 0; i < c->nRtDepths; i++) {
            if (c->rtDepths[i] == c->rtDepth) {
              c->rtDepths[i] = s3d_make_texture(c, t->width, t->height, 1, 1, 0, 1);
              c->rtDepthSize[i][0] = t->width;
              c->rtDepthSize[i][1] = t->height;
              s3d_free_texture(c, c->rtDepth);
              pick = c->rtDepths[i];
              break;
            }
          }
        }
      }
      c->rtDepth = pick;
      c->rtDepthW = (pick != NULL) ? t->width : 0;
      c->rtDepthH = (pick != NULL) ? t->height : 0;
    }
  }
  // No batch retirement here: the open command list records the switch at the next
  // draw's s3d_bind_target, which transitions the bound attachment out to
  // PIXEL_SHADER_RESOURCE and the new one in -- the same per-draw transition the
  // MRT path has always used, in list order. The old s3d_batch_end(c, 1) closed,
  // submitted and WAITED for every target switch, so a render-target ping-pong paid
  // a full GPU round trip per pass (the ocean's FFT is 72 passes per frame: 45 ms
  // of a 70 ms frame, measured). Paths that read or overwrite a resource from the
  // CPU (readback, texture upload) retire the batch themselves at their own
  // s3d_batch_end(c, 1).
  c->renderOverride = (S3DTexture*)tex;
  c->rtSlots[0] = (S3DTexture*)tex;
  int hi = 0;
  for (int i = 0; i < 4; i++) if (c->rtSlots[i] != NULL) hi = i + 1;
  c->rtCount = hi;
  c->nativeNColor = hi > 0 ? hi : 1;
}

// MRT（阶段四百五十四）：AIR 入口是 setRenderToTexture 的第 5 参 colorOutputIndex。
// tex=NULL 禁用该 slot；slot0 走既有单目标路（depth/barrier/读回不变），高 slot
// 只记表。depth/stencil 仍跟随 slot0（逐 slot depth 未定标，不臆造）。
void s3d_set_render_target_at(void* ctx, void* tex, int enableDepthAndStencil, int colorIndex) {
  if (ctx == NULL) return;
  if (colorIndex < 0 || colorIndex > 3) return;  // emit 侧 #3770 已挡
  S3DContext* c = (S3DContext*)ctx;
  if (colorIndex == 0) {
    s3d_set_render_target(ctx, tex, enableDepthAndStencil);
    return;
  }
  for (int i = 0; i < 8; i++) c->nativeColors[i] = NULL;
  c->nativeDepth = NULL;
  c->nativeMipLevel = 0;
  if (tex != NULL) {
    S3DTexture* t = (S3DTexture*)tex;
    if (!s3d_revive_texture(c, t)) return;
    if (!t->isRT) {
      fprintf(stderr, "stage3d_d3d: setRenderToTexture(slot %d): texture %dx%d has no render-target "
                      "usage -- pass ignored\n", colorIndex, t->width, t->height);
      return;
    }
  }
  // Same as s3d_set_render_target: the switch is recorded by the next draw's bind.
  c->rtSlots[colorIndex] = (S3DTexture*)tex;
  int hi = 0;
  for (int i = 0; i < 4; i++) if (c->rtSlots[i] != NULL) hi = i + 1;
  c->rtCount = hi;
  c->nativeNColor = hi > 0 ? hi : 1;
}

int s3d_rt_active_count(void* ctx) {
  if (ctx == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  int n = 0;
  for (int i = 0; i < 4; i++) if (c->rtSlots[i] != NULL) n++;
  return n;
}

int s3d_supports_mrt(void) { return 1; }
int s3d_supports_half_rt(void) { return 1; }

// Bind an existing render-target texture as fragment sampler fs{unit} (no pixel
// upload -- the texture already holds rendered content).
int s3d_bind_texture(void* ctx, int unit, void* tex, int hasChain) {
  if (s3d_env("ASC_S3D_DUMP") && tex != NULL) {
    static int bn = 0;
    if (bn < 10) { bn++; S3DTexture* bt = (S3DTexture*)tex;
      fprintf(stderr, "S3DB unit=%d passed=%d hasChain=%d mips=%d w=%d h=%d p=%p\n",
              unit, hasChain, bt->hasChain, bt->mips, bt->width, bt->height, (void*)bt); }
  }
  if (ctx == NULL || unit < 0 || unit >= S3D_MAX_TEX || tex == NULL) return 0;
  S3DContext* c = (S3DContext*)ctx;
  if (!s3d_revive_texture(c, (S3DTexture*)tex)) return 0;
  c->textures[unit] = (S3DTexture*)tex;
  c->texHasMips[unit] = hasChain ? 1 : 0;
  return 1;
}

// ---- G-B：VideoTexture 零拷贝桥（解码器 Y/UV 平面 → AGAL FS 直采）----
// AIR 的 VideoTexture.attachNetStream 语义：纹理采样视频帧。这里不做中间 RGBA pass：
// 把解码器的 NV12/P010 双平面作为两个 borrowed SRV 绑到 unit / unit+1，YUV→RGB 由
// 应用层 AGAL FS 完成（系数经 VideoTexture.colorSpace 暴露，与 Skia GrYUVtoRGBEffect
// 同口径）⇒ 真零拷贝：无 upload、无 readback、无额外 pass、不碰 fence 记账。
// 平面生命周期归 video_d3d.cc 的槽环（共享 fence 同步）；本桥只 borrow，不拥有。
typedef int (*S3DZcLatestFn)(int, void**, void**, int*, int*, int*, int*, unsigned long long*);

int s3d_bind_video(void* ctx, int unit, int ns, void** gpuY, void** gpuUV,
                   int* wOut, int* hOut, int* csOut, int* epochOut) {
  if (ctx == NULL || ns < 0 || gpuY == NULL || gpuUV == NULL) return 0;
  if (unit < 0 || unit + 1 >= S3D_MAX_TEX) return 0;
  S3DContext* c = (S3DContext*)ctx;
  static S3DZcLatestFn fn = (S3DZcLatestFn)s3d_lookup_export("as_video_zc_latest");
  if (fn == NULL) return 0;   // 本构建未链接视频解码器
  void* y = NULL;
  void* uv = NULL;
  int w = 0, h = 0, ten = 0, cs = 1;
  unsigned long long val = 0;
  if (!fn(ns, &y, &uv, &w, &h, &ten, &cs, &val) || y == NULL || uv == NULL || w <= 0 || h <= 0)
    return 0;
  S3DVideoBridge* e = NULL;
  for (int i = 0; i < c->nvbridge; i++) if (c->vbridge[i].ns == ns) { e = &c->vbridge[i]; break; }
  if (e == NULL) {
    if (c->nvbridge >= S3D_MAX_VIDEO) return 0;
    e = &c->vbridge[c->nvbridge++];
    memset(e, 0, sizeof(*e));
    e->ns = ns;
  }
  // borrowed wrapper：res/format 每帧刷新（解码器槽环可能换资源）；state 恒 SRV
  // （video_d3d  wrap 后即 PIXEL_SHADER_RESOURCE），draw 侧不再插 barrier。
  e->yT.res = (ID3D12Resource*)y;
  e->yT.format = ten ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM;
  e->yT.width = w; e->yT.height = h; e->yT.mips = 1; e->yT.faces = 1;
  e->yT.state = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
  e->yT.borrowed = 1;
  e->uvT.res = (ID3D12Resource*)uv;
  e->uvT.format = ten ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM;
  e->uvT.width = (w + 1) / 2; e->uvT.height = (h + 1) / 2; e->uvT.mips = 1; e->uvT.faces = 1;
  e->uvT.state = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
  e->uvT.borrowed = 1;
  if (!s3d_bind_texture(c, unit, &e->yT, 0)) return 0;
  if (!s3d_bind_texture(c, unit + 1, &e->uvT, 0)) return 0;
  e->epoch = val; e->w = w; e->h = h;
  *gpuY = &e->yT;
  *gpuUV = &e->uvT;
  if (wOut != NULL) *wOut = w;
  if (hOut != NULL) *hOut = h;
  if (csOut != NULL) *csOut = cs;
  if (epochOut != NULL) *epochOut = (int)val;
  return 1;
}

// Expose the current render target as an opaque ID3D12Resource* for the GPU->GPU
// composite. The caller (the generated C) passes it straight to
// sk_gpu_draw_texture, which reads the format off the resource and assumes
// PIXEL_SHADER_RESOURCE -- the state s3d_batch_end leaves it in. The composite
// BORROWS it: ownership stays with the context, so nothing outlives the draw.
void* s3d_get_render_target(void* ctx) {
  if (ctx == NULL) return NULL;
  S3DContext* c = (S3DContext*)ctx;
  S3DTexture* src = s3d_cur_target(c);
  if (src == NULL) return NULL;
  if (s3d_env("ASC_S3D_TRACE")) {
    // Periodic like the sibling traces: the desc (not just the pointer) is here to make
    // a lifetime bug visible -- a released target would show up as a BUFFER desc.
    static int n = 0;
    if (n++ % 120 == 0) {
      D3D12_RESOURCE_DESC qd = src->res->GetDesc();
      int inRel = 0;
      for (int i = 0; i < c->nrel; i++) if (c->rel[i].obj == (IUnknown*)src->res) inRel = 1;
      fprintf(stderr, "stage3d_d3d: get_render_target c=%p src=%p %dx%d state=%d override=%p "
                      "desc(dim=%d fmt=%d w=%llu h=%u) relQ=%d\n",
              (void*)c, (void*)src->res, src->width, src->height, (int)src->state,
              (void*)c->renderOverride, (int)qd.Dimension, (int)qd.Format,
              (unsigned long long)qd.Width, (unsigned)qd.Height, inRel);
      fflush(stderr);
    }
  }
  return (void*)src->res;
}

void s3d_destroy_texture(void* tex) {
  if (tex == NULL) return;
  S3DTexture* t = (S3DTexture*)tex;
  // Drop every borrowed binding first: a released texture left in a sampler slot or
  // as the render override would crash the next draw (see the live-context registry).
  s3d_unbind_texture_everywhere(t);
  // The creating context owns the RTV/DSV slots, so IT must free them -- not
  // whichever context happens to come first in the registry.
  S3DContext* owner = NULL;
  for (int i = 0; i < s3d_live_n; i++) if (s3d_live[i] == t->owner) { owner = s3d_live[i]; break; }
  if (owner == NULL) {
    // No live context holds it any more: this is teardown, after s3d_destroy
    // released everything it owned.
    t->res->Release();
    free(t);
    return;
  }
  s3d_free_texture(owner, t);
}

}  // extern "C"