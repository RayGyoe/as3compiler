/* shader_compiler.h -- the ONE C entry point into the GLSL ES 3.00 cross-compiler.
 *
 * E6 (native shader passthrough): an author hands us GLSL ES 3.00 source and we
 * hand back the backend's own language (MSL / HLSL) plus a reflection table that
 * says where every uniform / texture / attribute landed. Everything glslang and
 * SPIRV-Cross do lives behind this one function so the generated C never has to
 * see a C++ type -- the same split as vendor/skia_glue.cc.
 *
 * Why this exists at all: AGAL's ceiling is ES 1.00 (no texelFetch, no integer
 * types, no explicit LOD, no MRT), and Ultra-Water's whole FFT/HDR chain sits above
 * it. AGENTS.md §0 forbids routing around that ceiling with a CPU fallback, so the
 * fix is to feed the GPU the language it actually speaks.
 */
#ifndef ASC_SHADER_COMPILER_H
#define ASC_SHADER_COMPILER_H

#ifdef __cplusplus
extern "C" {
#endif

/* Which language to emit. GLSL_ES3 is the WebGL2 passthrough: nothing is
 * translated, the source is returned verbatim, but it is still parsed first so a
 * syntax error is reported at upload time instead of as a black stage. */
#define ASC_SHADER_TARGET_MSL 0
#define ASC_SHADER_TARGET_GLSL_ES3 1
#define ASC_SHADER_TARGET_HLSL 2

/* What a binding names.
 *
 * BLOCK is a `layout(std140) uniform Block { ... }` declaration, i.e. a uniform
 * BUFFER rather than a loose uniform. It is deliberately a kind of its own: a
 * block is uploaded as raw bytes at its binding (Context3DNative.setUniformBlock)
 * and its `size` is the block's BYTE size, not an array element count. Folding it
 * into UNIFORM would make `setUniformFloats` silently write four words into a
 * 64-byte block. */
#define ASC_SHADER_KIND_UNIFORM 1
#define ASC_SHADER_KIND_TEXTURE 2
#define ASC_SHADER_KIND_ATTRIBUTE 3
#define ASC_SHADER_KIND_BLOCK 4
/* Compute stage (M1, asaot3d/docs/gpu-compute-design.md): a storage IMAGE (HLSL
 * RWTexture2D / MSL texture2d<T, access::write|read_write>) and a read-only
 * storage BUFFER (HLSL StructuredBuffer/ByteAddressBuffer / MSL const device T*).
 * Both are bound by reflected NAME on the AS3 side, exactly like a texture. */
#define ASC_SHADER_KIND_STORAGE_IMAGE 5
#define ASC_SHADER_KIND_STORAGE_BUFFER 6

/* Scalar category of a uniform, so the host can upload the right BIT PATTERN.
 *
 * Why this is not cosmetic: `setUniform4f` memcpy's four 32-bit FLOATS. Feeding
 * that to `uniform int uSub` stores 2.0f (0x40000000) where the shader reads the
 * integer 1073741824 -- and MSL does not complain, so the only symptom is a wrong
 * picture. The FFT's `uSub`, `uVertical`, `uCascade` and PCG's `uSeed` are all
 * integers, which is why the table carries this at all. */
#define ASC_SHADER_BASE_FLOAT 0
#define ASC_SHADER_BASE_INT 1
#define ASC_SHADER_BASE_UINT 2
#define ASC_SHADER_BASE_BOOL 3

typedef struct {
  char* name;    /* owned by the program; freed by asc_shader_program_free */
  int kind;      /* ASC_SHADER_KIND_* */
  int binding;   /* MSL/HLSL slot index. For attributes: the vertex location. */
  int stage;     /* 0 = vertex, 1 = fragment (uniforms/attributes differ) */
  int size;      /* array element count; 1 when not an array.
                   * For ASC_SHADER_KIND_BLOCK: the block's size in BYTES. */
  /* Scalars in ONE element: 1 for a scalar, 2..4 for a vector, 4/9/16 for a
   * mat2/mat3/mat4. `size * components` is the number of words to upload. */
  int components;
  int base_type; /* ASC_SHADER_BASE_* */
} asc_shader_binding;

typedef struct {
  char* vertex_source;    /* owned */
  char* fragment_source;  /* owned */
  asc_shader_binding* bindings;
  int binding_count;
  /* Highest fragment color output index + 1, i.e. how many MRT attachments the
   * program writes. 1 for a normal single-target shader. */
  int color_attachments;
  /* Non-empty means failure; the text is glslang/SPIRV-Cross' own diagnostic so
   * the author gets "line:col: message" rather than "compile failed". */
  char error[1024];
} asc_shader_program;

/* Translate a vertex/fragment pair. Returns 1 on success, 0 on failure (out->error
 * is filled either way). `out` is zeroed first, so a failed call still needs
 * asc_shader_program_free. */
int asc_shader_translate(const char* vs, const char* fs, int target, asc_shader_program* out);

/* Release everything asc_shader_translate allocated. Safe on a zeroed struct. */
void asc_shader_program_free(asc_shader_program* p);

/* ---- compute stage (M1) ----------------------------------------------------
 * One stage, not a pair: GLSL ES 3.00 `layout(local_size_*) in;` compute source
 * -> HLSL `cs_5_0` (D3D12) / MSL `kernel` (Metal) / the author's own GLSL (WebGL2
 * passthrough, which still parses it so a syntax error is reported at upload).
 *
 * The workgroup size is NOT part of the emitted text in either target language
 * (D3D12 takes the thread count in Dispatch, Metal in dispatchThreadgroups:...),
 * so it is read out of the SPIR-V OpExecutionMode LocalSize and returned here.
 *
 * Reflection uses the same asc_shader_binding shape with stage fixed at 2 (0 =
 * vertex, 1 = fragment, 2 = compute), plus the two compute kinds above. */
typedef struct {
  char* compute_source;   /* owned */
  asc_shader_binding* bindings;
  int binding_count;
  int local_size[3];      /* layout(local_size_x/y/z) */
  char error[1024];
} asc_shader_compute_program;

/* Translate one compute shader. Returns 1 on success, 0 on failure (out->error is
 * filled either way). `out` is zeroed first. */
int asc_shader_translate_compute(const char* cs, int target, asc_shader_compute_program* out);

/* Release everything asc_shader_translate_compute allocated. Safe on a zeroed struct. */
void asc_shader_compute_free(asc_shader_compute_program* p);

/* Which compiler this build actually carries, for the build/run banner. */
const char* asc_shader_backend_info(void);

#ifdef __cplusplus
}
#endif

#endif /* ASC_SHADER_COMPILER_H */