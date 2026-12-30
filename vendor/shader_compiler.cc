// shader_compiler.cc -- GLSL ES 3.00 -> MSL / HLSL through the Khronos toolchain.
//
// The chain is the one Flutter Impeller and Godot 4 use in production:
//
//   GLSL ES 3.00 (author)   --glslang-->   SPIR-V   --SPIRV-Cross-->   MSL / HLSL
//
// Three facts about that chain were measured on this machine and are encoded
// below; each one is a real error I hit, not a guess (docs/zh-cn/native-shader-plan.md §3):
//
//  1. glslang refuses `#version 300 es` for SPIR-V output ("ES shaders for SPIR-V
//     require version 310 or higher"), so the version directive is raised to 310
//     in place before parsing. ES 3.10 is a superset of 3.00, and the author keeps
//     writing 3.00 -- the WebGL2 passthrough path still ships the original text.
//  2. `-V --target-env vulkan1.0` rejects loose uniforms ("non-opaque uniforms
//     outside a block"), i.e. exactly the `uniform float uTime;` shape three.js
//     authors write. So the SPIR-V environment is *OpenGL*, not Vulkan.
//  3. SPIR-V requires a location on every in/out, so auto-mapping is on; without
//     it a plain `out vec2 vUV;` fails with "'location' : SPIR-V requires location
//     for user input/output".
#include "shader_compiler.h"

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#include <glslang/Public/ResourceLimits.h>
#include <glslang/Public/ShaderLang.h>
#include <SPIRV/GlslangToSpv.h>
#include <spirv_cross_c.h>

namespace {

const char* const kDefaultVersion = "#version 310 es\n";

// A found `#version` line: where it starts and how long it is, so the 310 upgrade
// can rewrite just that directive (line count unchanged => author line numbers in
// diagnostics stay valid).
struct VersionLine {
  size_t start = 0;
  size_t length = 0;
  int version = 0;
  bool is_es = false;
  bool found = false;
};

VersionLine scan_version(const char* src, size_t len) {
  VersionLine v;
  size_t line_start = 0;
  // Only the leading comment/blank block may hold `#version`; a `#version`
  // anywhere later is a syntax error glslang should report, not this scanner.
  while (line_start < len) {
    size_t line_end = line_start;
    while (line_end < len && src[line_end] != '\n') line_end++;
    size_t p = line_start;
    while (p < line_end && (src[p] == ' ' || src[p] == '\t' || src[p] == '\r')) p++;
    if (p < line_end && src[p] == '#') {
      // "#version"
      static const char kw[] = "#version";
      size_t k = 0;
      while (p + k < line_end && kw[k] != '\0' && src[p + k] == kw[k]) k++;
      if (kw[k] == '\0') {
        v.start = line_start;
        v.length = line_end - line_start;
        v.found = true;
        size_t q = p + k;
        while (q < line_end && (src[q] == ' ' || src[q] == '\t')) q++;
        int num = 0;
        while (q < line_end && src[q] >= '0' && src[q] <= '9') { num = num * 10 + (src[q] - '0'); q++; }
        v.version = num;
        while (q < line_end && (src[q] == ' ' || src[q] == '\t')) q++;
        v.is_es = (q + 1 < line_end && src[q] == 'e' && src[q + 1] == 's');
        return v;
      }
    } else if (p < line_end && src[p] == '/' && p + 1 < line_end && (src[p + 1] == '/' || src[p + 1] == '*')) {
      // A comment before `#version` is legal in ES 3.00.
    } else if (p < line_end) {
      // First real token is not `#version` => the shader has none.
      return v;
    }
    line_start = line_end + 1;
  }
  return v;
}

// Returns "" when acceptable, else the author-facing complaint.
std::string check_version(const char* src, size_t len, VersionLine* out) {
  VersionLine v = scan_version(src, len);
  *out = v;
  if (!v.found) return std::string();  // absent: we prepend 300 es (three.js shape)
  if (v.version != 300 || !v.is_es) {
    char buf[256];
    snprintf(buf, sizeof buf,
             "native shader: only `#version 300 es` (GLSL ES 3.00) is accepted, found "
             "`#version %d%s`; the 310/330 upgrade this backend performs internally is one-way",
             v.version, v.is_es ? " es" : "");
    return std::string(buf);
  }
  return std::string();
}

// The source glslang is fed: same line count, version directive raised to 310.
std::string to_spirv_source(const char* src, size_t len, const VersionLine& v) {
  std::string out;
  if (!v.found) {
    out.reserve(len + strlen(kDefaultVersion));
    out += kDefaultVersion;
    out.append(src, len);
    return out;
  }
  out.reserve(len + 8);
  out.append(src, v.start);
  out += "#version 310 es";
  // Keep whatever trailing text the author had on the directive line so the line
  // numbering (and any `// comment`) survives untouched.
  out.append(src + v.start + v.length, len - v.start - v.length);
  return out;
}

void error_out(asc_shader_program* out, const std::string& msg) {
  snprintf(out->error, sizeof out->error, "%s", msg.c_str());
}

// glslang is process-global state; initialise once, tolerate repeated calls.
bool ensure_glslang() {
  static bool ready = false;
  if (!ready) {
    ready = glslang::InitializeProcess();
  }
  return ready;
}

struct StageParse {
  glslang::TShader shader;
  explicit StageParse(EShLanguage lang) : shader(lang) {}
};

bool configure(glslang::TShader* shader, EShLanguage lang) {
  shader->setEnvInput(glslang::EShSourceGlsl, lang, glslang::EShClientOpenGL, 450);
  shader->setEnvClient(glslang::EShClientOpenGL, glslang::EShTargetOpenGL_450);
  shader->setEnvTarget(glslang::EShTargetSpv, glslang::EShTargetSpv_1_0);
  shader->setAutoMapLocations(true);
  shader->setAutoMapBindings(true);
  return true;
}

std::string trim_log(const char* log) {
  if (log == nullptr) return std::string();
  std::string s(log);
  while (!s.empty() && (s.back() == '\n' || s.back() == '\r' || s.back() == ' ')) s.pop_back();
  return s;
}

bool parse_pair(const std::string& vs, const std::string& fs,
                std::vector<uint32_t>* vs_spv, std::vector<uint32_t>* fs_spv,
                std::string* err) {
  glslang::TShader vshader(EShLangVertex);
  glslang::TShader fshader(EShLangFragment);
  configure(&vshader, EShLangVertex);
  configure(&fshader, EShLangFragment);
  const char* vsrc = vs.c_str();
  const char* fsrc = fs.c_str();
  vshader.setStrings(&vsrc, 1);
  fshader.setStrings(&fsrc, 1);
  vshader.setSourceFile("vertex shader");
  fshader.setSourceFile("fragment shader");
  const TBuiltInResource* res = GetDefaultResources();
  if (!vshader.parse(res, 310, false, EShMsgDefault)) {
    *err = "vertex: " + trim_log(vshader.getInfoLog());
    return false;
  }
  if (!fshader.parse(res, 310, false, EShMsgDefault)) {
    *err = "fragment: " + trim_log(fshader.getInfoLog());
    return false;
  }
  glslang::TProgram program;
  program.addShader(&vshader);
  program.addShader(&fshader);
  if (!program.link(EShMsgDefault)) {
    *err = "link: " + trim_log(program.getInfoLog());
    return false;
  }
  glslang::SpvOptions spv_options;
  spv_options.generateDebugInfo = false;
  spv_options.disableOptimizer = true;
  glslang::GlslangToSpv(*program.getIntermediate(EShLangVertex), *vs_spv, &spv_options);
  glslang::GlslangToSpv(*program.getIntermediate(EShLangFragment), *fs_spv, &spv_options);
  return true;
}

void add_binding_to(asc_shader_binding** items, int* count, int* cap, const char* name, int kind,
                    int binding, int stage, int size, int components = 1,
                    int base_type = ASC_SHADER_BASE_FLOAT) {
  if (name == nullptr || name[0] == '\0') return;
  if (*count == *cap) {
    int next = *cap == 0 ? 16 : *cap * 2;
    *items = (asc_shader_binding*)realloc(*items, sizeof(asc_shader_binding) * next);
    *cap = next;
  }
  asc_shader_binding* b = &(*items)[(*count)++];
  b->name = strdup(name);
  b->kind = kind;
  b->binding = binding;
  b->stage = stage;
  b->size = size > 0 ? size : 1;
  b->components = components > 0 ? components : 1;
  b->base_type = base_type;
}

void add_binding(asc_shader_program* out, int* cap, const char* name, int kind, int binding,
                 int stage, int size, int components = 1, int base_type = ASC_SHADER_BASE_FLOAT) {
  add_binding_to(&out->bindings, &out->binding_count, cap, name, kind, binding, stage, size,
                 components, base_type);
}

// Byte size of a uniform block as the emitted backend declares it. A block is
// uploaded as raw bytes (setUniformBlock), so the host needs its real extent, not a
// member count: SPIRV-Cross's declared struct size is exactly the std140 layout the
// author wrote, which is the layout the emitted MSL/HLSL struct uses. Returns 0 when
// the compiler cannot answer, and the caller then reports rather than guessing.
int block_bytes(spvc_compiler comp, spvc_type_id type_id) {
  spvc_type handle = spvc_compiler_get_type_handle(comp, type_id);
  if (handle == nullptr) return 0;
  size_t bytes = 0;
  if (spvc_compiler_get_declared_struct_size(comp, handle, &bytes) != SPVC_SUCCESS) return 0;
  return (int)bytes;
}

// Scalar count and scalar category of a uniform type, looking THROUGH an array to
// its element type (`uniform vec4 uSpecA[2]` -> components 4, size 2).
void type_info(spvc_compiler comp, spvc_type_id type_id, int* size_out, int* components_out,
               int* base_type_out) {
  spvc_type t = spvc_compiler_get_type_handle(comp, type_id);
  int size = 1;
  unsigned dims = spvc_type_get_num_array_dimensions(t);
  if (dims > 0) {
    size = 1;
    for (unsigned d = 0; d < dims; d++) {
      unsigned n = spvc_type_get_array_dimension(t, d);
      if (n > 0) size *= (int)n;
    }
    t = spvc_compiler_get_type_handle(comp, spvc_type_get_base_type_id(t));
  }
  int vec = (int)spvc_type_get_vector_size(t);
  if (vec <= 0) vec = 1;
  int cols = (int)spvc_type_get_columns(t);
  if (cols <= 0) cols = 1;
  int base = ASC_SHADER_BASE_FLOAT;
  switch (spvc_type_get_basetype(t)) {
    case SPVC_BASETYPE_INT8: case SPVC_BASETYPE_INT16: case SPVC_BASETYPE_INT32: case SPVC_BASETYPE_INT64:
      base = ASC_SHADER_BASE_INT; break;
    case SPVC_BASETYPE_UINT8: case SPVC_BASETYPE_UINT16: case SPVC_BASETYPE_UINT32: case SPVC_BASETYPE_UINT64:
      base = ASC_SHADER_BASE_UINT; break;
    case SPVC_BASETYPE_BOOLEAN:
      base = ASC_SHADER_BASE_BOOL; break;
    default:
      base = ASC_SHADER_BASE_FLOAT; break;
  }
  *size_out = size;
  *components_out = vec * cols;
  *base_type_out = base;
}

// ---------------------------------------------------------------------------
// MSL: read-only REFERENCE parameters become by-value parameters.
//
// WHAT GOES WRONG WITHOUT THIS. SPIRV-Cross promotes a plain (non-block) uniform
// into an entry-point parameter in the `constant` address space --
//
//   fs_main(constant float& uGain [[buffer(0)]], ...)
//
// and when a HELPER function reads that uniform it appends the uniform as one more
// parameter of the helper, but in the `thread` address space:
//
//   Med medium(thread const float& h, thread const float& uGain)
//   ...  Med m = medium(param, uGain);
//   // error: cannot bind reference in address space 'constant' to object in
//   //        default address space in 2nd argument
//
// Metal rejects that, so EVERY shader written as helpers-that-read-uniforms fails
// to compile: the Hillaire atmosphere (medium / transmittance / integrate), the FFT
// slopes, the underwater scattering loop. The alternative is inlining every helper
// by hand, i.e. encoding "write shaders the awkward way" into the engine -- which is
// exactly what this project refuses to do.
//
// WHY BY-VALUE IS SEMANTICS-PRESERVING. SPIRV-Cross only emits `thread const T&`
// for objects that are never written (a written one loses the `const`). A copy of a
// read-only scalar/vector/matrix/small struct is therefore observably identical.
//
// SCOPE. Only FUNCTION PARAMETER LISTS are rewritten: the same qualifier also
// appears on local aliases, and while copying those would usually be fine too, the
// parameter list is the shape we have measured Metal rejecting. MSL only -- HLSL
// and GLSL have no address spaces.
static void normalize_msl_param_refs(std::string& src) {
  static const char* kQualifier = "thread const ";
  static const size_t kThread = 7;   // strlen("thread ")
  const size_t qlen = strlen(kQualifier);
  std::string out;
  out.reserve(src.size());
  size_t pos = 0;      // first source byte not yet copied
  size_t search = 0;
  while (true) {
    size_t i = src.find(kQualifier, search);
    if (i == std::string::npos) break;
    search = i + qlen;
    // Only a parameter list: the previous non-space character must be '(' (first
    // parameter) or ',' (any later one). A local alias declaration cannot follow a
    // comma -- SPIRV-Cross emits one statement per alias -- so this is precise for
    // the shapes it produces.
    size_t k = i;
    while (k > 0 && (src[k - 1] == ' ' || src[k - 1] == '\t')) k--;
    if (k == 0 || (src[k - 1] != '(' && src[k - 1] != ',')) continue;
    // Find the '&' that closes the declarator, skipping template arguments so
    // `spvUnsafeArray<float, 4>&` keeps its comma.
    size_t j = i + qlen;
    int depth = 0;
    bool found = false;
    while (j < src.size()) {
      char c = src[j];
      if (c == '<') depth++;
      else if (c == '>') { if (depth > 0) depth--; }
      else if (c == '&' && depth == 0) { found = true; break; }
      else if (c == ';' || c == '{' || c == '}' || c == ')' || c == '\n') break;
      j++;
    }
    if (!found) continue;
    out.append(src, pos, i - pos);          // up to the qualifier
    out.append(src, i + kThread, j - (i + kThread));   // "const T" without the '&'
    pos = j + 1;                            // skip the '&'
    search = pos;
  }
  out.append(src, pos, src.size() - pos);
  src.swap(out);
}

// Matrix uniforms must be declared `row_major` in HLSL. WHY, measured:
//
// SPIRV-Cross translates GLSL `M * v` into `mul(v, M)` (row-vector convention),
// which is only equivalent to `M * v` when the matrix arrives TRANSPOSED. With the
// default column_major packing -- i.e. the exact byte order `mat4` uniforms are
// uploaded in everywhere else in this engine, and the order Metal consumes
// unchanged -- the product is silently `M^T v`. On temp/s3dnat's identity-ish
// matrices that difference is invisible; on a real camera matrix it puts the
// whole scene out of clip space and the frame comes out EMPTY, with no error from
// D3DCompile, no PSO failure and every uniform readback correct.
// (apps/shader-m30 was black for exactly this reason: swapping only the vertex
// stage to `row_major` and nothing else makes it render.)
//
// `row_major` flips the interpretation, not the data: the same column-major bytes
// then read as the transposed logical matrix, `mul(v, M)` becomes `M * v`, and the
// AS3 side keeps uploading matrices in the one order that works on both backends.
// Nested products are consistent too, because HLSL's `mul(A, B)` is the logical
// product whatever the storage class is.
//
// Only DECLARATOR lines are rewritten (a matrix type followed by a name), so
// constructors, casts and function return types written by hand are left alone.
// HLSL only -- MSL and GLSL are column-major natively.
static bool is_matrix_type(const std::string& s, size_t pos, size_t* end) {
  static const char* kFloat = "float";
  if (s.compare(pos, 5, kFloat) != 0) return false;
  size_t p = pos + 5;
  if (p >= s.size() || s[p] < '1' || s[p] > '4') return false;
  p++;
  if (p >= s.size() || s[p] != 'x') return false;
  p++;
  if (p >= s.size() || s[p] < '1' || s[p] > '4') return false;
  p++;
  if (p < s.size()) {
    const char c = s[p];
    if ((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
        c == '_')
      return false;   // float4x4Ext or float4x4foo: not a matrix type
  }
  *end = p;
  return true;
}

static void make_matrices_row_major(std::string& src) {
  const char* kQualifiers[] = { "uniform", "static", "const", "row_major" };
  std::string out;
  out.reserve(src.size() + 64);
  size_t line_start = 0;
  while (line_start < src.size()) {
    size_t line_end = src.find('\n', line_start);
    if (line_end == std::string::npos) line_end = src.size();
    const std::string line = src.substr(line_start, line_end - line_start);
    size_t pos = 0;
    while (pos < line.size() && (line[pos] == ' ' || line[pos] == '\t')) pos++;
    bool already = false;
    for (bool progressed = true; progressed;) {
      progressed = false;
      for (size_t q = 0; q < sizeof kQualifiers / sizeof kQualifiers[0]; q++) {
        const size_t len = strlen(kQualifiers[q]);
        if (line.compare(pos, len, kQualifiers[q]) != 0) continue;
        const size_t after = pos + len;
        if (after < line.size() && line[after] != ' ' && line[after] != '\t' && line[after] != '(')
          continue;
        if (q == 3) already = true;
        pos = after;
        while (pos < line.size() && (line[pos] == ' ' || line[pos] == '\t')) pos++;
        progressed = true;
        break;
      }
    }
    size_t type_end = 0;
    if (!already && is_matrix_type(line, pos, &type_end)) {
      // A declarator needs a name after the type; `float4x4(...)` is a cast.
      size_t name = type_end;
      while (name < line.size() && (line[name] == ' ' || line[name] == '\t')) name++;
      const bool declarator = name < line.size() &&
          ((line[name] >= 'a' && line[name] <= 'z') || (line[name] >= 'A' && line[name] <= 'Z') ||
           line[name] == '_') && line.find(';') != std::string::npos;
      if (declarator) {
        out.append(src, line_start, pos);
        out += "row_major ";
        out.append(src, line_start + pos, line_end - line_start - pos);
        out += '\n';
        line_start = (line_end < src.size()) ? line_end + 1 : line_end;
        continue;
      }
    }
    out.append(src, line_start, line_end - line_start);
    if (line_end < src.size()) out += '\n';
    line_start = (line_end < src.size()) ? line_end + 1 : line_end;
  }
  src.swap(out);
}

// ---- HLSL VS->PS varying register alignment --------------------------------
// D3D12 links a vertex output to a pixel input by semantic name+index AND requires
// the SAME hardware register in both stages. SPIRV-Cross packs each stage's struct
// from register 0, so a fragment shader that reads only a SUBSET of the vertex
// varyings lands them on lower registers than the vertex stage wrote: VS emits
// vN:TEXCOORD0(reg0), vUV:TEXCOORD1(reg1), vWp:TEXCOORD2(reg2), but a FS reading
// only vWp declares it first (reg0) while keeping TEXCOORD2. CreateGraphicsPipelineState
// then refuses the pair ("Semantic 'TEXCOORD' ... mismatched hardware registers").
// Rebuild the FS input struct to carry EVERY VS-output varying in the VS's register
// order with the VS's types, so the used ones land on matching registers; the extra
// members are declared but never read, which D3D allows. Metal links by location and
// never needed this; the AGAL HLSL path gets the same effect by emitting all varyings.
struct HlslMember { std::string type, name, sem; };

static std::string hlsl_trim(const std::string& s) {
  const size_t b = s.find_first_not_of(" \t\r\n");
  if (b == std::string::npos) return "";
  const size_t e = s.find_last_not_of(" \t\r\n");
  return s.substr(b, e - b + 1);
}

static bool parse_hlsl_struct(const std::string& src, const char* struct_name,
                              std::vector<HlslMember>* members) {
  const std::string key = std::string("struct ") + struct_name;
  const size_t s = src.find(key);
  if (s == std::string::npos) return false;
  const size_t open = src.find('{', s);
  const size_t close = (open == std::string::npos) ? std::string::npos : src.find("};", open);
  if (close == std::string::npos) return false;
  const std::string body = src.substr(open + 1, close - open - 1);
  size_t ls = 0;
  while (ls < body.size()) {
    size_t le = body.find('\n', ls);
    if (le == std::string::npos) le = body.size();
    const std::string line = hlsl_trim(body.substr(ls, le - ls));
    ls = (le < body.size()) ? le + 1 : le;
    if (line.empty() || line[0] == '/') continue;
    const size_t colon = line.find(':');
    const size_t semi = line.find(';');
    if (colon == std::string::npos || semi == std::string::npos || semi < colon) continue;
    const std::string decl = hlsl_trim(line.substr(0, colon));
    const size_t sp = decl.find_last_of(" \t");
    if (sp == std::string::npos) continue;
    HlslMember m;
    m.type = hlsl_trim(decl.substr(0, sp));
    m.name = hlsl_trim(decl.substr(sp + 1));
    m.sem = hlsl_trim(line.substr(colon + 1, semi - colon - 1));
    if (!m.type.empty() && !m.name.empty() && !m.sem.empty()) members->push_back(m);
  }
  return true;
}

static void align_hlsl_fs_inputs(std::string& fs_src, const std::string& vs_src) {
  std::vector<HlslMember> vsOut, fsIn;
  if (!parse_hlsl_struct(vs_src, "SPIRV_Cross_Output", &vsOut)) return;
  if (!parse_hlsl_struct(fs_src, "SPIRV_Cross_Input", &fsIn)) return;
  // The VS output varyings (skip SV_Position / other builtins) in register order.
  std::vector<HlslMember> want;
  for (size_t i = 0; i < vsOut.size(); i++)
    if (vsOut[i].sem.compare(0, 3, "SV_") != 0) want.push_back(vsOut[i]);
  // Defensive: keep any FS input the VS does not write (a valid pair has none).
  for (size_t i = 0; i < fsIn.size(); i++) {
    bool found = false;
    for (size_t j = 0; j < want.size(); j++) if (want[j].name == fsIn[i].name) { found = true; break; }
    if (!found) want.push_back(fsIn[i]);
  }
  bool same = fsIn.size() == want.size();
  if (same)
    for (size_t i = 0; i < want.size(); i++)
      if (fsIn[i].name != want[i].name || fsIn[i].sem != want[i].sem) { same = false; break; }
  if (same) return;
  std::string body = "\n";
  for (size_t i = 0; i < want.size(); i++)
    body += "    " + want[i].type + " " + want[i].name + " : " + want[i].sem + ";\n";
  const size_t s = fs_src.find("struct SPIRV_Cross_Input");
  const size_t open = fs_src.find('{', s);
  const size_t close = fs_src.find("};", open);
  fs_src = fs_src.substr(0, open + 1) + body + fs_src.substr(close);
}

int resource_array_size(spvc_compiler comp, spvc_type_id type_id) {
  spvc_type t = spvc_compiler_get_type_handle(comp, type_id);
  if (spvc_type_get_num_array_dimensions(t) == 0) return 1;
  unsigned d = spvc_type_get_array_dimension(t, 0);
  return d > 0 ? (int)d : 1;
}

// The slot of ONE stage input, as the emitted HLSL/MSL declaration numbers it.
//
// A GLSL ES 3.00 vertex shader need NOT declare layout(location): glslang then
// emits the variable with no Location decoration, and SPIRV-Cross numbers the
// attributes itself in SPIR-V ID order -- which is DECLARATION order, because the
// ids of globals are allocated as they are declared. Reading the absent decoration
// as 0 (what spvc_compiler_get_decoration returns) reported every attribute as
// slot 0: measured on the D3D12 probe, `in vec3 aPos; in vec2 aUV;` reflected as
// aPos=0 AND aUV=0 while the HLSL emitted `aPos : TEXCOORD0, aUV : TEXCOORD1`, so a
// host binding streams by the reflected slot fed one stream twice.
static unsigned stage_input_slot(spvc_compiler comp, const spvc_reflected_resource* list,
                                 size_t count, size_t i) {
  if (spvc_compiler_has_decoration(comp, list[i].id, SpvDecorationLocation))
    return spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationLocation);
  unsigned rank = 0;
  for (size_t j = 0; j < count; j++) {
    if (j == i) continue;
    if (spvc_compiler_has_decoration(comp, list[j].id, SpvDecorationLocation)) continue;
    if (list[j].id < list[i].id) rank++;
  }
  return rank;   // rank among the UNDECORATED inputs, by id
}

// Give every stage input a Location before code generation.
//
// glslang leaves the decoration off a GLSL ES 3.00 attribute (locations are optional
// there), and the two consumers then disagree about the numbering: SPIRV-Cross's
// HLSL emits `aPos : TEXCOORD0, aUV : TEXCOORD1` in DECLARATION order, while
// spvc_compiler_get_decoration answers whatever location glslang happened to pick
// (measured: aUV=0, aPos=1 -- the opposite order). A host that binds attribute
// streams by the reflected slot then feeds one stream twice.
//
// Pinning the undecorated inputs to declaration order (SPIR-V id order, ids being
// allocated as the globals are declared) makes all three agree, and leaves a
// shader that DOES declare layout(location) exactly as it is: decorated inputs keep
// their location, and the pinned ones start above the highest of them.
// VARYINGS ARE LINKED BY NAME IN HLSL, NOT BY LOCATION.
//
// GLSL ES 3.00 is free to omit `layout(location)` on a varying, and both stages of a
// pair then get their TEXCOORD index from SPIRV-Cross's own numbering -- which is
// per stage and depends on declaration order. Measured on the city shader: the
// vertex stage emitted `vDepth : TEXCOORD0, vNormal : TEXCOORD1, vUV : TEXCOORD2,
// vWorld : TEXCOORD3`, while the fragment stage (pinned below by SPIR-V id order)
// asked for `vUV : TEXCOORD0, vNormal : TEXCOORD1, vWorld : TEXCOORD2,
// vDepth : TEXCOORD3`. D3D validates VS-out against PS-in when the pipeline state
// object is created and answers E_INVALIDARG -- CreateGraphicsPipelineState fails,
// the draw is dropped, and nothing about it is visible in the frame. Metal and GL
// link varyings by location, which is why the same pair was fine there.
//
// So the two stages are given ONE name -> index table, built before either is
// translated: the union of the vertex outputs and the fragment inputs, sorted by
// name. Sorting by name (rather than by per-stage id) is what makes the two
// independent compilations agree, and taking the UNION first is what keeps them
// agreeing when one stage drops a varying the other still writes.
typedef std::vector<std::pair<std::string, int>> VaryingTable;

// Names of one stage's varyings; built from the SPIR-V module alone, so it costs a
// second parse and no code generation.
static void collect_stage_names(const std::vector<uint32_t>& spv, spvc_resource_type rt,
                                std::vector<std::string>* names) {
  spvc_context ctx = nullptr;
  if (spvc_context_create(&ctx) != SPVC_SUCCESS) return;
  spvc_parsed_ir ir = nullptr;
  if (spvc_context_parse_spirv(ctx, spv.data(), spv.size(), &ir) == SPVC_SUCCESS) {
    spvc_compiler comp = nullptr;
    if (spvc_context_create_compiler(ctx, SPVC_BACKEND_HLSL, ir,
                                     SPVC_CAPTURE_MODE_TAKE_OWNERSHIP, &comp) == SPVC_SUCCESS) {
      spvc_resources res = nullptr;
      if (spvc_compiler_create_shader_resources(comp, &res) == SPVC_SUCCESS) {
        const spvc_reflected_resource* list = nullptr;
        size_t count = 0;
        if (spvc_resources_get_resource_list_for_type(res, rt, &list, &count) == SPVC_SUCCESS) {
          for (size_t i = 0; i < count; i++) {
            // gl_Position / SV_Target / gl_FragCoord are built-ins and take no
            // location; setting one on them is an error, not a rename.
            if (spvc_compiler_has_decoration(comp, list[i].id, SpvDecorationBuiltIn)) continue;
            if (list[i].name == nullptr || list[i].name[0] == '\0') continue;
            names->push_back(std::string(list[i].name));
          }
        }
      }
    }
  }
  spvc_context_destroy(ctx);
}

static void build_varying_table(const std::vector<uint32_t>& vs_spv,
                                const std::vector<uint32_t>& fs_spv, VaryingTable* vt) {
  std::vector<std::string> names;
  collect_stage_names(vs_spv, SPVC_RESOURCE_TYPE_STAGE_OUTPUT, &names);
  collect_stage_names(fs_spv, SPVC_RESOURCE_TYPE_STAGE_INPUT, &names);
  std::sort(names.begin(), names.end());
  names.erase(std::unique(names.begin(), names.end()), names.end());
  vt->clear();
  for (size_t i = 0; i < names.size(); i++) vt->push_back(std::make_pair(names[i], (int)i));
}

static int varying_slot(const VaryingTable& vt, const char* name) {
  if (name == nullptr) return -1;
  for (size_t i = 0; i < vt.size(); i++) {
    if (vt[i].first == name) return vt[i].second;
  }
  return -1;
}

// Give one stage's varyings the shared table's indices: the vertex stage's outputs,
// or the fragment stage's inputs. Attributes (the vertex stage's inputs) are NOT
// touched here -- they keep pin_stage_input_locations' rule, and the host binds
// streams by the slots that reflection reports for it.
//
// This is a SPIR-V Location decoration, so it is BACKEND-AGNOSTIC: HLSL needs it
// because D3D validates TEXCOORD registers across the two stages, and MSL needs it
// because Metal links varyings by [[user(locnN)]] and SPIRV-Cross emits a vertex
// output with NO location at all when the decoration is absent -- which is exactly
// the "Fragment input(s) `user(locn0)` mismatching vertex shader output type(s) or
// not written by vertex shader" failure every native program hit once the fragment
// stage's inputs were pinned on their own (see cross_compile).
static void pin_varyings(spvc_compiler comp, int stage, const VaryingTable* vt) {
  if (vt == nullptr || vt->empty()) return;
  const spvc_resource_type rt = (stage == 0) ? SPVC_RESOURCE_TYPE_STAGE_OUTPUT
                                             : SPVC_RESOURCE_TYPE_STAGE_INPUT;
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return;
  const spvc_reflected_resource* list = nullptr;
  size_t count = 0;
  if (spvc_resources_get_resource_list_for_type(res, rt, &list, &count) != SPVC_SUCCESS) return;
  for (size_t i = 0; i < count; i++) {
    if (spvc_compiler_has_decoration(comp, list[i].id, SpvDecorationBuiltIn)) continue;
    if (spvc_compiler_has_decoration(comp, list[i].id, SpvDecorationLocation)) continue;
    const int slot = varying_slot(*vt, list[i].name);
    if (slot < 0) continue;
    if (getenv("ASC_NATIVE_DUMP_BINDINGS"))
      fprintf(stderr, "[pinvary] %s -> %d\n", list[i].name, slot);
    spvc_compiler_set_decoration(comp, list[i].id, SpvDecorationLocation, (unsigned)slot);
  }
}

static void pin_stage_input_locations(spvc_compiler comp) {
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return;
  const spvc_reflected_resource* list = nullptr;
  size_t count = 0;
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STAGE_INPUT,
                                                &list, &count) != SPVC_SUCCESS)
    return;
  unsigned next = 0;
  for (size_t i = 0; i < count; i++) {
    if (!spvc_compiler_has_decoration(comp, list[i].id, SpvDecorationLocation)) continue;
    const unsigned l = spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationLocation);
    if (l + 1 > next) next = l + 1;
  }
  // Two passes on purpose: ranking must see the ORIGINAL decoration state. Doing it
  // in one pass pins the first input, which then counts as "decorated" for the next
  // one's rank -- measured: aUV and aPos both came out as location 0, and both were
  // emitted as TEXCOORD0, which is worse than the bug being fixed.
  size_t pinned[32];
  unsigned slot_of[32];
  size_t npinned = 0;
  for (size_t i = 0; i < count && npinned < 32; i++) {
    if (spvc_compiler_has_decoration(comp, list[i].id, SpvDecorationLocation)) continue;
    unsigned rank = 0;
    for (size_t j = 0; j < count; j++) {
      if (j == i) continue;
      if (spvc_compiler_has_decoration(comp, list[j].id, SpvDecorationLocation)) continue;
      if (list[j].id < list[i].id) rank++;
    }
    pinned[npinned] = i;
    slot_of[npinned] = next + rank;
    npinned++;
  }
  for (size_t k = 0; k < npinned; k++) {
    if (getenv("ASC_NATIVE_DUMP_BINDINGS"))
      fprintf(stderr, "[pinloc] %s id=%u -> %u\n", list[pinned[k]].name,
              list[pinned[k]].id, slot_of[k]);
    spvc_compiler_set_decoration(comp, list[pinned[k]].id, SpvDecorationLocation, slot_of[k]);
  }
}

// Reflection for the MSL backend: the automatic resource indices are what the
// emitted declarations actually use, so they are read back rather than recomputed.
void reflect_msl(spvc_compiler comp, int stage, asc_shader_program* out, int* cap) {
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return;
  const spvc_reflected_resource *list = nullptr;
  size_t count = 0;

  if (stage == 0) {
    if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STAGE_INPUT, &list, &count) == SPVC_SUCCESS) {
      for (size_t i = 0; i < count; i++) {
        const unsigned loc = stage_input_slot(comp, list, count, i);
        add_binding(out, cap, list[i].name, ASC_SHADER_KIND_ATTRIBUTE, (int)loc, stage,
                    resource_array_size(comp, list[i].type_id));
      }
    }
  }
  // Loose uniforms (`uniform float uTime;`) each get their own [[buffer(N)]].
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_GL_PLAIN_UNIFORM, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      unsigned idx = spvc_compiler_msl_get_automatic_resource_binding(comp, list[i].id);
      if (idx == (unsigned)-1) continue;
      int usize = 1, ucomp = 1, ubase = ASC_SHADER_BASE_FLOAT;
      type_info(comp, list[i].type_id, &usize, &ucomp, &ubase);
      add_binding(out, cap, list[i].name, ASC_SHADER_KIND_UNIFORM, (int)idx, stage, usize, ucomp, ubase);
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_UNIFORM_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      unsigned idx = spvc_compiler_msl_get_automatic_resource_binding(comp, list[i].id);
      if (idx == (unsigned)-1) continue;
      // size = BYTES here (see ASC_SHADER_KIND_BLOCK). 0 means the compiler could
      // not size the struct; the host refuses such a block instead of guessing.
      add_binding(out, cap, list[i].name, ASC_SHADER_KIND_BLOCK, (int)idx, stage, block_bytes(comp, list[i].type_id));
    }
  }
  // Combined image samplers: primary = texture slot, secondary = sampler slot.
  // We hand out the texture slot; the glue binds the sampler at the same index
  // because SPIRV-Cross assigns both from the same counter for combined samplers.
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_SAMPLED_IMAGE, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      unsigned idx = spvc_compiler_msl_get_automatic_resource_binding(comp, list[i].id);
      if (idx == (unsigned)-1) continue;
      add_binding(out, cap, list[i].name, ASC_SHADER_KIND_TEXTURE, (int)idx, stage,
                  resource_array_size(comp, list[i].type_id));
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_SEPARATE_IMAGE, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      unsigned idx = spvc_compiler_msl_get_automatic_resource_binding(comp, list[i].id);
      if (idx == (unsigned)-1) continue;
      add_binding(out, cap, list[i].name, ASC_SHADER_KIND_TEXTURE, (int)idx, stage,
                  resource_array_size(comp, list[i].type_id));
    }
  }
}

// ---------------------------------------------------------------------------
// MSL: pack every loose uniform of one stage into ONE constant buffer.
//
// WHY. Metal's buffer argument table has 31 entries per stage (indices 0..30).
// SPIRV-Cross gives each loose `uniform T name;` its own `[[buffer(N)]]`, so a
// shader with more than 31 loose uniforms emits a program Metal refuses to
// compile:
//
//   error: 'buffer' attribute parameter is out of bounds: must be between 0 and 30
//
// Measured on apps/nyc-m36 (macOS/Metal): its lit fragment shader declares 35
// loose uniforms (tone mapping + shadow + fog + reflection probe + ...), so
// every frame threw `Context3DNative: backend rejected the program`. A uniform
// block does not help: the author's GLSL declares loose uniforms, not a block.
//
// WHAT. After SPIRV-Cross has emitted the MSL text, the loose-uniform
// parameters of the entry point are replaced by ONE
//
//   constant <Struct>& s3dLooseBuffer [[buffer(0)]]
//
// whose members sit at `slot * 256` bytes, plus one
//
//   constant T& name = s3dLooseBuffer.name;
//
// alias at the top of the function body per uniform (MSL accepts references to
// members of a constant buffer: verified with the Apple metal compiler). Helpers
// keep receiving uniforms as arguments -- SPIRV-Cross already emits every helper
// parameter explicitly -- so only the entry point's signature and prologue
// change. Uniform-blocks (when present) are renumbered above buffer(0).
//
// The 256-byte stride is the host's existing per-slot staging geometry
// (stage3d_glue.mm: S3D_MAX_NATIVE_PAYLOAD 256), so the backend can assemble the
// buffer from its staged slots without knowing the members' offsets. The
// reflected slot of each loose uniform becomes its dense index (0..N-1) in that
// order -- the same shape the HLSL arm publishes -- and the backend stages by
// slot then binds the whole 256*N region at buffer(0).
//
// Everything the transform does not understand is an explicit error: a type
// whose MSL size this function cannot compute, a loose uniform larger than one
// 256-byte slot, or a buffer-bound parameter that is neither a reflected loose
// uniform nor a reflected uniform block.
#define MSL_LOOSE_SLOT_BYTES 256
#define MSL_LOOSE_STRUCT "s3dLooseUniforms"

static std::string msl_trim(const std::string& s) {
  size_t a = 0, b = s.size();
  while (a < b && (s[a] == ' ' || s[a] == '\t' || s[a] == '\n' || s[a] == '\r')) a++;
  while (b > a && (s[b - 1] == ' ' || s[b - 1] == '\t' || s[b - 1] == '\n' || s[b - 1] == '\r')) b--;
  return s.substr(a, b - a);
}

static bool msl_ident_char(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
}

// Size (and alignment) of one MSL value type as a struct member. Returns false
// for anything not on this list rather than guessing a layout that would shift
// every later member.
static bool msl_type_extent(const std::string& raw, int* size_out, int* align_out) {
  std::string t = msl_trim(raw);
  if (t.rfind("constant ", 0) == 0) t = msl_trim(t.substr(9));
  while (!t.empty() && (t.back() == '&' || t.back() == '*')) {
    if (t.back() == '*') return false;   // pointer-typed parameter: not a value member
    t = msl_trim(t.substr(0, t.size() - 1));
  }
  if (t.compare(0, 15, "spvUnsafeArray<") == 0 && !t.empty() && t.back() == '>') {
    std::string body = t.substr(15, t.size() - 16);
    int depth = 0;
    size_t comma = std::string::npos;
    for (size_t i = 0; i < body.size(); i++) {
      char c = body[i];
      if (c == '<') depth++;
      else if (c == '>') depth--;
      else if (c == ',' && depth == 0) { comma = i; break; }
    }
    if (comma == std::string::npos) return false;
    int is = 0, ia = 0;
    if (!msl_type_extent(body.substr(0, comma), &is, &ia)) return false;
    std::string nstr = msl_trim(body.substr(comma + 1));
    if (nstr.empty()) return false;
    long n = 0;
    for (char c : nstr) {
      if (c < '0' || c > '9') return false;
      n = n * 10 + (c - '0');
      if (n > 4096) return false;
    }
    if (n <= 0) return false;
    *size_out = is * (int)n;
    *align_out = ia;
    return true;
  }
  static const struct { const char* name; int size; int align; } kBase[] = {
    {"float", 4, 4}, {"int", 4, 4}, {"uint", 4, 4}, {"bool", 1, 1},
    {"half", 2, 2}, {"short", 2, 2}, {"ushort", 2, 2}, {"char", 1, 1}, {"uchar", 1, 1},
  };
  for (const auto& b : kBase) {
    size_t bl = strlen(b.name);
    if (t == b.name) { *size_out = b.size; *align_out = b.align; return true; }
    if (t.size() == bl + 1 && t.compare(0, bl, b.name) == 0 && t[bl] >= '2' && t[bl] <= '4') {
      int n = t[bl] - '0';
      int sz = (b.size == 4) ? (n == 2 ? 8 : 16) : (b.size == 2 ? (n == 2 ? 4 : 8) : n);
      *size_out = sz;
      *align_out = (b.size == 4 || b.size == 2) ? (n == 2 ? sz : (sz > 16 ? 16 : sz)) : 1;
      return true;
    }
    if (t.size() == bl + 3 && t.compare(0, bl, b.name) == 0 && t[bl] >= '2' && t[bl] <= '4' &&
        t[bl + 1] == 'x' && t[bl + 2] >= '2' && t[bl + 2] <= '4') {
      int c = t[bl] - '0', r = t[bl + 2] - '0';
      int colsize = (r == 3) ? 16 : r * b.size;
      int colalign = (r == 2) ? 8 : 16;
      *size_out = c * colsize;
      *align_out = colalign;
      return true;
    }
  }
  return false;
}

// One parsed parameter of the MSL entry point.
struct MslParam {
  std::string raw;     // trimmed parameter text (kept verbatim unless renumbered)
  std::string type;    // declarator type (e.g. "constant float3&")
  std::string name;    // parameter identifier
  bool has_buffer = false;
  int buffer = -1;     // [[buffer(N)]]
  bool loose = false;  // a reflected loose uniform of this stage
  int old_auto = -1;   // its SPIRV-Cross automatic buffer index
  int dense = -1;      // the dense reflected slot assigned by the packing
  int size = 0;        // MSL sizeof in bytes
};

// Remove every `[[...]]` attribute from a declarator, reporting whether one of
// them was `[[buffer(N)]]`. Returns the out-of-range-safe buffer index (-1 if
// the parameter has no buffer attribute).
static int msl_strip_attrs(const std::string& raw, std::string* declarator) {
  std::string d;
  int buffer = -1;
  size_t i = 0;
  while (i < raw.size()) {
    if (raw[i] == '[' && i + 1 < raw.size() && raw[i + 1] == '[') {
      size_t j = raw.find("]]", i + 2);
      if (j == std::string::npos) { d += raw.substr(i); break; }
      std::string body = raw.substr(i + 2, j - (i + 2));
      if (body.compare(0, 7, "buffer(") == 0) {
        int n = 0;
        size_t k = 7;
        bool any = false;
        while (k < body.size() && body[k] >= '0' && body[k] <= '9') { n = n * 10 + (body[k] - '0'); k++; any = true; }
        if (any && k < body.size() && body[k] == ')') buffer = n;
      }
      i = j + 2;
      continue;
    }
    d += raw[i++];
  }
  *declarator = msl_trim(d);
  return buffer;
}

// Replace the buffer attribute's index in a parameter text (`[[buffer(OLD)]]`
// -> `[[buffer(NEW)]]`). Returns false when the expected attribute is missing.
static bool msl_rewrite_buffer_index(std::string* raw, int old_idx, int new_idx) {
  size_t p = raw->find("[[buffer(");
  if (p == std::string::npos) return false;
  size_t q = raw->find("]]", p);
  if (q == std::string::npos) return false;
  std::string body = (*raw).substr(p + 2, q - (p + 2));
  int n = 0;
  size_t k = 7;
  bool any = false;
  while (k < body.size() && body[k] >= '0' && body[k] <= '9') { n = n * 10 + (body[k] - '0'); k++; any = true; }
  if (!any || n != old_idx) return false;
  std::string fresh = "[[buffer(" + std::to_string(new_idx) + ")]]";
  *raw = (*raw).substr(0, p) + fresh + (*raw).substr(q + 2);
  return true;
}

// Split the entry point's parameter list on top-level commas (templates like
// `spvUnsafeArray<float4, 2>` carry commas of their own).
static void msl_split_params(const std::string& body, std::vector<std::string>* out) {
  int paren = 0, angle = 0, bracket = 0;
  size_t start = 0;
  for (size_t i = 0; i < body.size(); i++) {
    char c = body[i];
    if (c == '(') paren++;
    else if (c == ')') paren--;
    else if (c == '<') angle++;
    else if (c == '>') { if (angle > 0) angle--; }
    else if (c == '[') bracket++;
    else if (c == ']') { if (bracket > 0) bracket--; }
    else if (c == ',' && paren == 0 && angle == 0 && bracket == 0) {
      out->push_back(msl_trim(body.substr(start, i - start)));
      start = i + 1;
    }
  }
  std::string tail = msl_trim(body.substr(start));
  if (!tail.empty()) out->push_back(tail);
}

static int msl_binding_stage_rank(const asc_shader_program* out, int stage, int kind, const char* name,
                                  int* old_index) {
  if (name == nullptr) return -1;
  for (int i = 0; i < out->binding_count; i++) {
    const asc_shader_binding& b = out->bindings[i];
    if (b.kind != kind || b.stage != stage) continue;
    if (b.name == nullptr || strcmp(b.name, name) != 0) continue;
    if (old_index != NULL) *old_index = b.binding;
    return i;
  }
  return -1;
}

// Pack one stage's loose uniforms (see the block comment above). Returns false
// with *err set when the source has a shape this transform cannot honour.
static bool pack_msl_loose_uniforms(std::string& src, asc_shader_program* out, int stage,
                                    std::string* err) {
  const char* entry = stage == 0 ? "vs_main" : "fs_main";
  const std::string needle = std::string(entry) + "(";
  size_t open = src.find(needle);
  if (open == std::string::npos) return true;   // nothing to pack
  open += strlen(entry);

  int depth = 0;
  size_t close = std::string::npos;
  for (size_t i = open; i < src.size(); i++) {
    if (src[i] == '(') depth++;
    else if (src[i] == ')') { if (--depth == 0) { close = i; break; } }
  }
  if (close == std::string::npos) { *err = "MSL packing: entry point parameter list has no closing paren"; return false; }
  size_t body_open = src.find('{', close);
  if (body_open == std::string::npos) { *err = "MSL packing: entry point has no body"; return false; }

  std::vector<std::string> raw_params;
  msl_split_params(src.substr(open + 1, close - (open + 1)), &raw_params);

  std::vector<MslParam> params;
  int nloose = 0;
  for (const std::string& rawp : raw_params) {
    MslParam p;
    p.raw = rawp;
    std::string decl;
    p.buffer = msl_strip_attrs(rawp, &decl);
    p.has_buffer = p.buffer >= 0;
    if (!p.has_buffer) { params.push_back(p); continue; }
    // Identifier = last identifier token of the declarator.
    size_t e = decl.size();
    while (e > 0 && !msl_ident_char(decl[e - 1])) e--;
    size_t s = e;
    while (s > 0 && msl_ident_char(decl[s - 1])) s--;
    if (s == e) { *err = "MSL packing: buffer parameter has no identifier: " + rawp; return false; }
    p.name = decl.substr(s, e - s);
    p.type = msl_trim(decl.substr(0, s));
    int old = -1;
    int bi = msl_binding_stage_rank(out, stage, ASC_SHADER_KIND_UNIFORM, p.name.c_str(), &old);
    if (bi >= 0) {
      if (old != p.buffer) {
        *err = "MSL packing: loose uniform '" + p.name + "' is buffer(" + std::to_string(p.buffer) +
               ") in the MSL text but reflected as " + std::to_string(old);
        return false;
      }
      p.loose = true;
      p.old_auto = old;
      if (!msl_type_extent(p.type, &p.size, &p.dense)) {
        *err = "MSL packing: loose uniform '" + p.name + "' has type '" + p.type +
               "' whose size this compiler cannot compute";
        return false;
      }
      p.dense = 0;
      if (p.size > MSL_LOOSE_SLOT_BYTES) {
        *err = "MSL packing: loose uniform '" + p.name + "' occupies " + std::to_string(p.size) +
               " bytes, more than the " + std::to_string(MSL_LOOSE_SLOT_BYTES) +
               "-byte loose-uniform slot; split the array or use a uniform block";
        return false;
      }
      nloose++;
    }
    params.push_back(p);
  }
  if (nloose == 0) return true;

  // Dense slots for the reflected loose uniforms, in ascending automatic-index
  // order (deterministic, and independent of the parameter list's order).
  std::vector<int> uniform_binding_rows;
  std::vector<std::pair<int, int>> auto_order;   // (old_auto, binding row)
  for (int i = 0; i < out->binding_count; i++) {
    const asc_shader_binding& b = out->bindings[i];
    if (b.kind != ASC_SHADER_KIND_UNIFORM || b.stage != stage) continue;
    uniform_binding_rows.push_back(i);
    auto_order.push_back(std::make_pair(b.binding, i));
  }
  std::sort(auto_order.begin(), auto_order.end());
  std::vector<std::pair<int, int>> old_to_dense;  // (old_auto, dense slot)
  for (size_t r = 0; r < auto_order.size(); r++) {
    int row = auto_order[r].second;
    out->bindings[row].binding = (int)r;
    old_to_dense.push_back(std::make_pair(auto_order[r].first, (int)r));
  }
  for (MslParam& p : params) {
    if (!p.loose) continue;
    bool found = false;
    for (const auto& m : old_to_dense) {
      if (m.first == p.old_auto) { p.dense = m.second; found = true; break; }
    }
    if (!found) { *err = "MSL packing: no reflected slot for loose uniform '" + p.name + "'"; return false; }
  }

  // Uniform blocks move above buffer(0); the packed loose-uniform buffer owns 0.
  int next_block_index = 1;
  const int max_block_index = stage == 0 ? 22 : 30;   // vertex stage shares 23..30 with streams
  for (MslParam& p : params) {
    if (!p.has_buffer || p.loose) continue;
    int old = p.buffer;
    int fresh = next_block_index++;
    int row = msl_binding_stage_rank(out, stage, ASC_SHADER_KIND_BLOCK, p.name.c_str(), NULL);
    if (row < 0) {
      *err = "MSL packing: buffer parameter '" + p.name + "' (buffer(" + std::to_string(old) +
             ")) is neither a reflected loose uniform nor a reflected uniform block";
      return false;
    }
    if (fresh > max_block_index) {
      *err = "MSL packing: this stage has more uniform blocks than Metal's buffer table can hold";
      return false;
    }
    if (!msl_rewrite_buffer_index(&p.raw, old, fresh)) {
      *err = "MSL packing: could not renumber uniform block '" + p.name + "'";
      return false;
    }
    out->bindings[row].binding = fresh;
  }

  // Struct text: members at dense * 256, explicit char padding between them.
  std::vector<const MslParam*> loose_sorted;
  for (const MslParam& p : params) if (p.loose) loose_sorted.push_back(&p);
  std::sort(loose_sorted.begin(), loose_sorted.end(),
            [](const MslParam* a, const MslParam* b) { return a->dense < b->dense; });
  std::string st = "struct " MSL_LOOSE_STRUCT "\n{\n";
  int cursor = 0;
  int padn = 0;
  for (const MslParam* p : loose_sorted) {
    int off = p->dense * MSL_LOOSE_SLOT_BYTES;
    if (off > cursor) {
      st += "    char s3dPad" + std::to_string(padn++) + "[" + std::to_string(off - cursor) + "];\n";
    }
    std::string mt = msl_trim(p->type);
    if (mt.rfind("constant ", 0) == 0) mt = msl_trim(mt.substr(9));
    if (!mt.empty() && mt.back() == '&') mt = msl_trim(mt.substr(0, mt.size() - 1));
    st += "    " + mt + " " + p->name + ";\n";
    cursor = off + p->size;
  }
  st += "};\n\n";

  // New parameter list: packed buffer first, then the untouched / renumbered
  // parameters in their original order.
  std::string new_params;
  new_params += std::string("constant ") + MSL_LOOSE_STRUCT + "& s3dLooseBuffer [[buffer(0)]]";
  for (const MslParam& p : params) {
    if (p.loose) continue;
    if (new_params.empty()) new_params += p.raw;
    else { new_params += ", "; new_params += p.raw; }
  }

  // Alias prologue: one constant reference per loose uniform, so the body keeps
  // referring to the uniform by its own name.
  std::string alias;
  for (const MslParam* p : loose_sorted) {
    std::string mt = msl_trim(p->type);
    if (mt.rfind("constant ", 0) == 0) mt = msl_trim(mt.substr(9));
    if (!mt.empty() && mt.back() == '&') mt = msl_trim(mt.substr(0, mt.size() - 1));
    alias += "    constant " + mt + "& " + p->name + " = s3dLooseBuffer." + p->name + ";\n";
  }

  size_t line_start = src.rfind('\n', open);
  line_start = (line_start == std::string::npos) ? 0 : line_start + 1;

  std::string res;
  res.reserve(src.size() + st.size() + alias.size() + new_params.size());
  res += src.substr(0, line_start);
  res += st;
  res += src.substr(line_start, (open + 1) - line_start);
  res += new_params;
  res += src.substr(close, (body_open + 1) - close);
  res += "\n";
  res += alias;
  res += src.substr(body_open + 1);
  src.swap(res);
  return true;
}

// ---------------------------------------------------------------------------
// HLSL (D3D12): pin the registers, then answer reflection from the same numbers.
//
// WHY MSL'S SHAPE DOES NOT CARRY OVER. Metal lets SPIRV-Cross hand EVERY loose
// uniform its own `[[buffer(N)]]`, so the host uploads 64 bytes per uniform and
// never thinks about packing. HLSL has no such form: loose uniforms land in the
// implicit `$Globals` constant buffer at b0 and D3D decides their byte offsets, so
// "slot -> where do I write these floats" has two halves:
//
//   * WHICH buffer -- that is a register, and it is ours to pin. Left alone,
//     SPIRV-Cross numbers resources in module order, which is not the order this
//     table enumerates them; a two-texture shader would then bind t0/t1 to the
//     wrong names with no error anywhere. So each image is pinned to tN/sN where N
//     is the slot this table publishes.
//   * WHICH offset -- D3D12 asks D3DReflect for it by NAME at program-create time
//     (stage3d_d3d.cc). Keeping the offset out of this ABI is deliberate: cbuffer
//     packing rules are D3D's, and duplicating them here is how the two ends drift.
//
// Slots are per stage and per kind, exactly like the MSL path: the AS3 side looks
// uniforms up as (name, kind, stage).
// 64, not 16. This is only an ENUMERATION bound -- the host looks a uniform up by
// NAME and reads its byte offset from D3DReflect, so the slot is a key and nothing
// else. It was 16, and the city shader (20 loose uniforms) silently lost the last
// four: `smoothstep(uFogNear, uFogFar, …)` read 0 and the tone operator multiplied
// by a uExposure that was never uploaded, i.e. a black frame from a reflection
// truncation rather than from a shader error. 64 matches S3D_MAX_NRV, the number
// the D3D12 backend can actually track per stage.
const int HLSL_MAX_UNIFORM_SLOTS = 64;
const int HLSL_UBO_REGISTER_BASE = 8;

void pin_hlsl_registers(spvc_compiler comp, int stage) {
  const SpvExecutionModel model = stage == 0 ? SpvExecutionModelVertex : SpvExecutionModelFragment;
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return;
  const spvc_reflected_resource *list = nullptr;
  size_t count = 0;

  // Images: register N == slot N, so the glue's bindTexture(unit) reaches the
  // texture the reflection reported under the same number.
  const spvc_resource_type image_types[2] = {SPVC_RESOURCE_TYPE_SAMPLED_IMAGE, SPVC_RESOURCE_TYPE_SEPARATE_IMAGE};
  for (int t = 0; t < 2; t++) {
    if (spvc_resources_get_resource_list_for_type(res, image_types[t], &list, &count) != SPVC_SUCCESS) continue;
    for (size_t i = 0; i < count; i++) {
      spvc_hlsl_resource_binding b;
      memset(&b, 0, sizeof b);
      b.stage = model;
      b.desc_set = spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationDescriptorSet);
      // Every combined image-sampler comes out of build_combined_image_samplers with
      // binding 0 (glslang leaves loose sampler bindings at 0 in OpenGL mode), and
      // spvc_hlsl_resource_binding keys on (set, binding) -- so two textures would
      // pin to the SAME register and the emitted pair reads t1/t1, which compiles
      // and samples the wrong texture. Give each one its own binding first.
      spvc_compiler_set_decoration(comp, list[i].id, SpvDecorationBinding, (unsigned)i);
      b.binding = (unsigned)i;
      if (getenv("ASC_NATIVE_DUMP_BINDINGS"))
        fprintf(stderr, "[pin] %s set=%u binding=%u -> t%zu\n", list[i].name, b.desc_set, b.binding, i);
      b.srv.register_space = 0;
      b.srv.register_binding = (unsigned)i;
      b.sampler.register_space = 0;
      b.sampler.register_binding = (unsigned)i;
      if (getenv("ASC_NO_PIN")) { /* probe: rely on auto numbering */ } else spvc_compiler_hlsl_add_resource_binding(comp, &b);
    }
  }
  // Explicit uniform BLOCKS go to b8.. so they cannot collide with $Globals at b0.
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_UNIFORM_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      spvc_hlsl_resource_binding b;
      memset(&b, 0, sizeof b);
      b.stage = model;
      b.desc_set = spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationDescriptorSet);
      b.binding = spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationBinding);
      b.cbv.register_space = 0;
      b.cbv.register_binding = (unsigned)(HLSL_UBO_REGISTER_BASE + i);
      spvc_compiler_hlsl_add_resource_binding(comp, &b);
    }
  }
}

void reflect_hlsl(spvc_compiler comp, int stage, asc_shader_program* out, int* cap) {
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return;
  const spvc_reflected_resource *list = nullptr;
  size_t count = 0;

  if (stage == 0) {
    if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STAGE_INPUT, &list, &count) == SPVC_SUCCESS) {
      for (size_t i = 0; i < count; i++) {
        const unsigned loc = stage_input_slot(comp, list, count, i);
        add_binding(out, cap, list[i].name, ASC_SHADER_KIND_ATTRIBUTE, (int)loc, stage,
                    resource_array_size(comp, list[i].type_id));
      }
    }
  }
  // Loose uniforms share $Globals, so the slot can only be a handle the host uses
  // to find the NAME again (it is the key into the backend's D3DReflect table).
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_GL_PLAIN_UNIFORM, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count && (int)i < HLSL_MAX_UNIFORM_SLOTS; i++) {
      int usize = 1, ucomp = 1, ubase = ASC_SHADER_BASE_FLOAT;
      type_info(comp, list[i].type_id, &usize, &ucomp, &ubase);
      add_binding(out, cap, list[i].name, ASC_SHADER_KIND_UNIFORM, (int)i, stage, usize, ucomp, ubase);
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_UNIFORM_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++)
      // Reflected like the MSL side (kind BLOCK, size in BYTES) so the host API is
      // one shape on every backend. The D3D glue itself still refuses the upload and
      // says so: a cbuffer is fed through a constant-buffer view, which this channel
      // does not have yet.
      add_binding(out, cap, list[i].name, ASC_SHADER_KIND_BLOCK, HLSL_UBO_REGISTER_BASE + (int)i, stage,
                  block_bytes(comp, list[i].type_id));
  }
  const spvc_resource_type image_types[2] = {SPVC_RESOURCE_TYPE_SAMPLED_IMAGE, SPVC_RESOURCE_TYPE_SEPARATE_IMAGE};
  for (int t = 0; t < 2; t++) {
    if (spvc_resources_get_resource_list_for_type(res, image_types[t], &list, &count) != SPVC_SUCCESS) continue;
    for (size_t i = 0; i < count; i++)
      add_binding(out, cap, list[i].name, ASC_SHADER_KIND_TEXTURE, (int)i, stage,
                  resource_array_size(comp, list[i].type_id));
  }
}

// Opt-in dump of the reflection table. The native channel binds by reflected name,
// so "my uniform is always 0" is either "the program never declared it" or "the
// reflection stopped early"; both are invisible from AS3 and this is the only place
// that can distinguish them.
static void dump_bindings(const char* stage_name, const asc_shader_program* out) {
  if (getenv("ASC_NATIVE_DUMP_BINDINGS") == NULL) return;
  fprintf(stderr, "[bindings] %s: %d\n", stage_name, out->binding_count);
  for (int i = 0; i < out->binding_count; i++) {
    const asc_shader_binding& b = out->bindings[i];
    fprintf(stderr, "[bindings]   %d kind=%d slot=%d size=%d comp=%d base=%d %s\n",
            b.stage, b.kind, b.binding, b.size, b.components, b.base_type, b.name);
  }
}

int count_color_attachments(spvc_compiler comp) {
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return 1;
  const spvc_reflected_resource *list = nullptr;
  size_t count = 0;
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STAGE_OUTPUT, &list, &count) != SPVC_SUCCESS)
    return 1;
  int max_loc = -1;
  for (size_t i = 0; i < count; i++) {
    unsigned loc = spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationLocation);
    if ((int)loc > max_loc) max_loc = (int)loc;
  }
  return max_loc + 1;
}

struct StageResult {
  std::string source;
  int color_attachments = 1;
};

// Compile one stage to the target language and fill reflection for it.
bool cross_compile(const std::vector<uint32_t>& spv, spvc_backend backend, int stage,
                   const char* entry_name, StageResult* result, asc_shader_program* out,
                   int* cap, const VaryingTable* vt, std::string* err) {
  spvc_context ctx = nullptr;
  if (spvc_context_create(&ctx) != SPVC_SUCCESS) {
    *err = "SPIRV-Cross: cannot create context";
    return false;
  }
  spvc_parsed_ir ir = nullptr;
  if (spvc_context_parse_spirv(ctx, spv.data(), spv.size(), &ir) != SPVC_SUCCESS) {
    *err = std::string("SPIRV-Cross: ") + spvc_context_get_last_error_string(ctx);
    spvc_context_destroy(ctx);
    return false;
  }
  spvc_compiler comp = nullptr;
  if (spvc_context_create_compiler(ctx, backend, ir, SPVC_CAPTURE_MODE_TAKE_OWNERSHIP, &comp) != SPVC_SUCCESS) {
    *err = std::string("SPIRV-Cross: ") + spvc_context_get_last_error_string(ctx);
    spvc_context_destroy(ctx);
    return false;
  }
  spvc_compiler_options opts = nullptr;
  if (spvc_compiler_create_compiler_options(comp, &opts) == SPVC_SUCCESS) {
    if (backend == SPVC_BACKEND_MSL) {
      spvc_compiler_options_set_uint(opts, SPVC_COMPILER_OPTION_MSL_VERSION, SPVC_MAKE_MSL_VERSION(2, 1, 0));
      // ES semantics: clip-space Z is [0, w] on both D3D and Metal. glslang emits
      // GL-style clip space, so let SPIRV-Cross fix it up rather than every shader
      // carrying the conversion.
      spvc_compiler_options_set_bool(opts, SPVC_COMPILER_OPTION_FIXUP_DEPTH_CONVENTION, SPVC_TRUE);
    } else if (backend == SPVC_BACKEND_HLSL) {
      spvc_compiler_options_set_uint(opts, SPVC_COMPILER_OPTION_HLSL_SHADER_MODEL, 51);
      // Emit `vs_main` / `fs_main` as the entry names instead of the wrapper `main`:
      // D3DCompile takes one entry point name per stage and a VS/PS pair that both
      // say "main" reads as a typo, not as a convention. (Ignored by older
      // SPIRV-Cross, which always writes `main`; the backend reads the real name
      // back from the blob instead of guessing -- see stage3d_d3d.cc.)
      spvc_compiler_options_set_bool(opts, SPVC_COMPILER_OPTION_HLSL_USE_ENTRY_POINT_NAME, SPVC_TRUE);
    }
    spvc_compiler_install_compiler_options(comp, opts);
  }
  // glslang emits separate texture/sampler pairs for OpenGL SPIR-V; Metal wants the
  // combined form (texture + sampler as one logical object).
  if (spvc_compiler_build_combined_image_samplers(comp) != SPVC_SUCCESS) {
    *err = std::string("SPIRV-Cross: ") + spvc_context_get_last_error_string(ctx);
    spvc_context_destroy(ctx);
    return false;
  }
  // `main` -> `vs_main` / `fs_main`, which is what stage3d_glue.mm looks up. Done
  // through the API, not by rewriting the text: a textual replace would also hit
  // "main0" inside comments and identifiers.
  spvc_compiler_rename_entry_point(comp, "main", entry_name,
                                   stage == 0 ? SpvExecutionModelVertex : SpvExecutionModelFragment);
  // Before any code generation: the reflected attribute slots and the emitted
  // TEXCOORD/attribute indices must be the same numbering (see the helper).
  //
  // The VERTEX stage's inputs are its attributes, so they are pinned there on both
  // backends. VARYINGS are a different story and must come from ONE table for the
  // pair (see VaryingTable): the fragment stage's inputs and the vertex stage's
  // outputs have to agree, and pinning only the fragment side leaves the vertex
  // output undecorated -- SPIRV-Cross then emits `float2 vUV;` with no
  // [[user(locnN)]] while the fragment side asks for locn0, and Metal refuses the
  // pipeline with "Fragment input(s) `user(locnN)` mismatching vertex shader output
  // type(s) or not written by vertex shader". That was the state of the MSL arm:
  // stage 1 ran pin_stage_input_locations and nothing pinned the vertex outputs.
  if (stage == 0) pin_stage_input_locations(comp);
  pin_varyings(comp, stage, vt);
  if (backend == SPVC_BACKEND_HLSL) {
    pin_hlsl_registers(comp, stage);
  }
  const char* src = nullptr;
  if (spvc_compiler_compile(comp, &src) != SPVC_SUCCESS || src == nullptr) {
    *err = std::string("SPIRV-Cross: ") + spvc_context_get_last_error_string(ctx);
    spvc_context_destroy(ctx);
    return false;
  }
  result->source.assign(src);
  if (backend == SPVC_BACKEND_MSL) normalize_msl_param_refs(result->source);
  if (backend == SPVC_BACKEND_HLSL) make_matrices_row_major(result->source);
  // Reflection must run AFTER compile: the automatic resource indices are assigned
  // during code generation, so querying earlier returns unset decorations.
  if (backend == SPVC_BACKEND_MSL) {
    reflect_msl(comp, stage, out, cap);
    // Metal's 31-entry buffer table: SPIRV-Cross gives every loose uniform its
    // own [[buffer(N)]], so fold them into one constant buffer before the text
    // leaves the compiler (see pack_msl_loose_uniforms).
    if (!pack_msl_loose_uniforms(result->source, out, stage, err)) {
      spvc_context_destroy(ctx);
      return false;
    }
    dump_bindings(stage == 0 ? "vs" : "fs", out);
    if (stage == 1) result->color_attachments = count_color_attachments(comp);
  } else if (backend == SPVC_BACKEND_HLSL) {
    reflect_hlsl(comp, stage, out, cap);
    dump_bindings(stage == 0 ? "vs" : "fs", out);
    if (stage == 1) result->color_attachments = count_color_attachments(comp);
  }
  if (getenv("ASC_SHADER_DUMP")) {
    const char* lang = backend == SPVC_BACKEND_MSL ? "MSL" : "HLSL";
    fprintf(stderr, "=== %s %s ===\n%s\n=== end %s %s ===\n",
            lang, stage == 0 ? "VS" : "FS", result->source.c_str(), lang, stage == 0 ? "VS" : "FS");
  }
  spvc_context_destroy(ctx);  // frees comp/ir/strings; we already copied the text
  return true;
}

// ---------------------------------------------------------------------------
// compute stage (M1, asaot3d/docs/gpu-compute-design.md)
//
// One stage instead of a pair: `EShLangCompute`, SPIR-V execution model
// GLCompute. The graphics chain's two-stage machinery does not apply (no
// varyings to pin, no attributes to number); what DOES carry over is the
// glslang -> SPIR-V -> SPIRV-Cross route, the 310 version upgrade, the OpenGL
// SPIR-V environment (loose uniforms stay legal) and the HLSL `row_major`
// matrix patch (a compute shader's mat4 uniform is the same cbuffer layout the
// graphics path uploads column-major).
//
// Two facts that are compute-specific and measured in temp/shc-compute:
//   * the workgroup size (`layout(local_size_x = ...)`) is a SPIR-V
//     OpExecutionMode LocalSize. Neither HLSL nor MSL declares it (D3D12 takes
//     the thread count in Dispatch, Metal in dispatchThreadgroups:...), so it is
//     read out of the module and returned to the host as three ints;
//   * compute has no samplers: a `sampler2D` is refused here with a message that
//     names the binding, instead of being translated into a form the backend
//     cannot bind (D3D12 compute would need a descriptor-heap sampler table the
//     compute root signature deliberately does not have).

template <typename P>
void error_out_into(P* out, const std::string& msg) {
  snprintf(out->error, sizeof out->error, "%s", msg.c_str());
}

bool parse_compute(const std::string& cs, std::vector<uint32_t>* spv, std::string* err) {
  glslang::TShader shader(EShLangCompute);
  configure(&shader, EShLangCompute);
  const char* src = cs.c_str();
  shader.setStrings(&src, 1);
  shader.setSourceFile("compute shader");
  const TBuiltInResource* res = GetDefaultResources();
  if (!shader.parse(res, 310, false, EShMsgDefault)) {
    *err = "compute: " + trim_log(shader.getInfoLog());
    return false;
  }
  glslang::TProgram program;
  program.addShader(&shader);
  if (!program.link(EShMsgDefault)) {
    *err = "link: " + trim_log(program.getInfoLog());
    return false;
  }
  glslang::SpvOptions spv_options;
  spv_options.generateDebugInfo = false;
  spv_options.disableOptimizer = true;
  glslang::GlslangToSpv(*program.getIntermediate(EShLangCompute), *spv, &spv_options);
  return true;
}

// OpExecutionMode LocalSize, read straight out of the SPIR-V words. Every target
// needs it (the host passes it to Dispatch / dispatchThreadgroups), so it cannot
// come from one backend's reflection. Returns false when the shader declares no
// local_size at all -- the host then refuses with a real message instead of
// dispatching a 0x0x0 grid.
bool local_size_from_spv(const std::vector<uint32_t>& spv, int out[3]) {
  if (spv.size() < 5) return false;
  size_t i = 5;
  while (i < spv.size()) {
    const uint32_t w = spv[i];
    const unsigned opcode = w & 0xFFFFu;
    const unsigned wc = w >> 16;
    if (wc == 0 || i + wc > spv.size()) break;
    // OpExecutionMode = 16; operands: entry point id, ExecutionMode, literals...
    // LocalSize = 17 with x, y, z literals.
    if (opcode == 16 && wc >= 6 && spv[i + 2] == 17) {
      out[0] = (int)spv[i + 3];
      out[1] = (int)spv[i + 4];
      out[2] = (int)spv[i + 5];
      return true;
    }
    i += wc;
  }
  return false;
}

// HLSL compute register pinning: storage images are UAVs (uN), read-only storage
// buffers are SRVs (tN), explicit uniform blocks are CBVs (b8+i, same base as the
// graphics path). Every resource gets its own SPIR-V binding number first, because
// the author's `layout(binding = N)` is reused across kinds (`binding = 0` on an
// image AND on a buffer is legal GLSL) and spvc_hlsl_resource_binding keys on
// (set, binding) -- two resources sharing a key would pin to one register.
void pin_hlsl_registers_compute(spvc_compiler comp) {
  const SpvExecutionModel model = SpvExecutionModelGLCompute;
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return;
  const spvc_reflected_resource* list = nullptr;
  size_t count = 0;
  unsigned next_binding = 0;
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_UNIFORM_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      spvc_compiler_set_decoration(comp, list[i].id, SpvDecorationBinding, next_binding);
      spvc_hlsl_resource_binding b;
      memset(&b, 0, sizeof b);
      b.stage = model;
      b.desc_set = spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationDescriptorSet);
      b.binding = next_binding;
      b.cbv.register_space = 0;
      b.cbv.register_binding = (unsigned)(HLSL_UBO_REGISTER_BASE + (int)i);
      spvc_compiler_hlsl_add_resource_binding(comp, &b);
      next_binding++;
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STORAGE_IMAGE, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      spvc_compiler_set_decoration(comp, list[i].id, SpvDecorationBinding, next_binding);
      spvc_hlsl_resource_binding b;
      memset(&b, 0, sizeof b);
      b.stage = model;
      b.desc_set = spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationDescriptorSet);
      b.binding = next_binding;
      b.uav.register_space = 0;
      b.uav.register_binding = (unsigned)i;
      spvc_compiler_hlsl_add_resource_binding(comp, &b);
      next_binding++;
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STORAGE_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      spvc_compiler_set_decoration(comp, list[i].id, SpvDecorationBinding, next_binding);
      spvc_hlsl_resource_binding b;
      memset(&b, 0, sizeof b);
      b.stage = model;
      b.desc_set = spvc_compiler_get_decoration(comp, list[i].id, SpvDecorationDescriptorSet);
      b.binding = next_binding;
      b.srv.register_space = 0;
      b.srv.register_binding = (unsigned)i;
      spvc_compiler_hlsl_add_resource_binding(comp, &b);
      next_binding++;
    }
  }
}

void reflect_hlsl_compute(spvc_compiler comp, asc_shader_compute_program* out, int* cap) {
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return;
  const spvc_reflected_resource* list = nullptr;
  size_t count = 0;
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_GL_PLAIN_UNIFORM, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count && (int)i < HLSL_MAX_UNIFORM_SLOTS; i++) {
      int usize = 1, ucomp = 1, ubase = ASC_SHADER_BASE_FLOAT;
      type_info(comp, list[i].type_id, &usize, &ucomp, &ubase);
      add_binding_to(&out->bindings, &out->binding_count, cap, list[i].name, ASC_SHADER_KIND_UNIFORM,
                     (int)i, 2, usize, ucomp, ubase);
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_UNIFORM_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++)
      add_binding_to(&out->bindings, &out->binding_count, cap, list[i].name, ASC_SHADER_KIND_BLOCK,
                     HLSL_UBO_REGISTER_BASE + (int)i, 2, block_bytes(comp, list[i].type_id));
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STORAGE_IMAGE, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++)
      add_binding_to(&out->bindings, &out->binding_count, cap, list[i].name, ASC_SHADER_KIND_STORAGE_IMAGE,
                     (int)i, 2, resource_array_size(comp, list[i].type_id));
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STORAGE_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++)
      add_binding_to(&out->bindings, &out->binding_count, cap, list[i].name, ASC_SHADER_KIND_STORAGE_BUFFER,
                     (int)i, 2, resource_array_size(comp, list[i].type_id));
  }
}

// MSL: the automatic resource indices SPIRV-Cross assigned during code generation
// are read back, exactly like reflect_msl does for the graphics stages.
void reflect_msl_compute(spvc_compiler comp, asc_shader_compute_program* out, int* cap) {
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return;
  const spvc_reflected_resource* list = nullptr;
  size_t count = 0;
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_GL_PLAIN_UNIFORM, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      unsigned idx = spvc_compiler_msl_get_automatic_resource_binding(comp, list[i].id);
      if (idx == (unsigned)-1) continue;
      int usize = 1, ucomp = 1, ubase = ASC_SHADER_BASE_FLOAT;
      type_info(comp, list[i].type_id, &usize, &ucomp, &ubase);
      add_binding_to(&out->bindings, &out->binding_count, cap, list[i].name, ASC_SHADER_KIND_UNIFORM,
                     (int)idx, 2, usize, ucomp, ubase);
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_UNIFORM_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      unsigned idx = spvc_compiler_msl_get_automatic_resource_binding(comp, list[i].id);
      if (idx == (unsigned)-1) continue;
      add_binding_to(&out->bindings, &out->binding_count, cap, list[i].name, ASC_SHADER_KIND_BLOCK,
                     (int)idx, 2, block_bytes(comp, list[i].type_id));
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STORAGE_IMAGE, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      unsigned idx = spvc_compiler_msl_get_automatic_resource_binding(comp, list[i].id);
      if (idx == (unsigned)-1) continue;
      add_binding_to(&out->bindings, &out->binding_count, cap, list[i].name, ASC_SHADER_KIND_STORAGE_IMAGE,
                     (int)idx, 2, resource_array_size(comp, list[i].type_id));
    }
  }
  if (spvc_resources_get_resource_list_for_type(res, SPVC_RESOURCE_TYPE_STORAGE_BUFFER, &list, &count) == SPVC_SUCCESS) {
    for (size_t i = 0; i < count; i++) {
      unsigned idx = spvc_compiler_msl_get_automatic_resource_binding(comp, list[i].id);
      if (idx == (unsigned)-1) continue;
      add_binding_to(&out->bindings, &out->binding_count, cap, list[i].name, ASC_SHADER_KIND_STORAGE_BUFFER,
                     (int)idx, 2, resource_array_size(comp, list[i].type_id));
    }
  }
}

// The bindings a compute shader may NOT have in this version: anything that
// samples. Returns the first offender's name, or NULL.
const char* first_compute_sampler(spvc_compiler comp) {
  spvc_resources res = nullptr;
  if (spvc_compiler_create_shader_resources(comp, &res) != SPVC_SUCCESS) return nullptr;
  const spvc_reflected_resource* list = nullptr;
  size_t count = 0;
  const spvc_resource_type bad[3] = { SPVC_RESOURCE_TYPE_SAMPLED_IMAGE,
                                      SPVC_RESOURCE_TYPE_SEPARATE_IMAGE,
                                      SPVC_RESOURCE_TYPE_SEPARATE_SAMPLERS };
  for (int t = 0; t < 3; t++) {
    if (spvc_resources_get_resource_list_for_type(res, bad[t], &list, &count) != SPVC_SUCCESS) continue;
    if (count > 0) return list[0].name != nullptr ? list[0].name : "?";
  }
  return nullptr;
}

bool cross_compile_compute(const std::vector<uint32_t>& spv, spvc_backend backend,
                           asc_shader_compute_program* out, int* cap, std::string* err) {
  spvc_context ctx = nullptr;
  if (spvc_context_create(&ctx) != SPVC_SUCCESS) {
    *err = "SPIRV-Cross: cannot create context";
    return false;
  }
  spvc_parsed_ir ir = nullptr;
  if (spvc_context_parse_spirv(ctx, spv.data(), spv.size(), &ir) != SPVC_SUCCESS) {
    *err = std::string("SPIRV-Cross: ") + spvc_context_get_last_error_string(ctx);
    spvc_context_destroy(ctx);
    return false;
  }
  spvc_compiler comp = nullptr;
  if (spvc_context_create_compiler(ctx, backend, ir, SPVC_CAPTURE_MODE_TAKE_OWNERSHIP, &comp) != SPVC_SUCCESS) {
    *err = std::string("SPIRV-Cross: ") + spvc_context_get_last_error_string(ctx);
    spvc_context_destroy(ctx);
    return false;
  }
  spvc_compiler_options opts = nullptr;
  if (spvc_compiler_create_compiler_options(comp, &opts) == SPVC_SUCCESS) {
    if (backend == SPVC_BACKEND_MSL) {
      spvc_compiler_options_set_uint(opts, SPVC_COMPILER_OPTION_MSL_VERSION, SPVC_MAKE_MSL_VERSION(2, 1, 0));
    } else if (backend == SPVC_BACKEND_HLSL) {
      spvc_compiler_options_set_uint(opts, SPVC_COMPILER_OPTION_HLSL_SHADER_MODEL, 51);
      spvc_compiler_options_set_bool(opts, SPVC_COMPILER_OPTION_HLSL_USE_ENTRY_POINT_NAME, SPVC_TRUE);
      // A storage image is ALWAYS a UAV here, even when the author wrote
      // `readonly`: the D3D12 compute root signature binds images through one
      // UAV register table, and a read-only image that came out as a t-register
      // would land in an unbound space. (Typed UAV LOAD of rgba32f needs the
      // TypedUAVLoadAdditionalFormats feature bit; the backend checks it before
      // a shader that READS an image is dispatched.)
      spvc_compiler_options_set_bool(opts, SPVC_COMPILER_OPTION_HLSL_NONWRITABLE_UAV_TEXTURE_AS_SRV, SPVC_FALSE);
    }
    spvc_compiler_install_compiler_options(comp, opts);
  }
  if (spvc_compiler_build_combined_image_samplers(comp) != SPVC_SUCCESS) {
    *err = std::string("SPIRV-Cross: ") + spvc_context_get_last_error_string(ctx);
    spvc_context_destroy(ctx);
    return false;
  }
  const char* bad_sampler = first_compute_sampler(comp);
  if (bad_sampler != nullptr) {
    *err = std::string("compute: texture sampling is not supported in a compute shader (binding `") +
           bad_sampler + "`); use a storage image2D with imageLoad/imageStore instead";
    spvc_context_destroy(ctx);
    return false;
  }
  spvc_compiler_rename_entry_point(comp, "main", "compute_main", SpvExecutionModelGLCompute);
  if (backend == SPVC_BACKEND_HLSL) pin_hlsl_registers_compute(comp);
  const char* src = nullptr;
  if (spvc_compiler_compile(comp, &src) != SPVC_SUCCESS || src == nullptr) {
    *err = std::string("SPIRV-Cross: ") + spvc_context_get_last_error_string(ctx);
    spvc_context_destroy(ctx);
    return false;
  }
  std::string text(src);
  if (backend == SPVC_BACKEND_MSL) normalize_msl_param_refs(text);
  if (backend == SPVC_BACKEND_HLSL) {
    make_matrices_row_major(text);
    if (getenv("ASC_SHADER_DUMP")) {
      fprintf(stderr, "=== HLSL CS ===\n%s\n=== end HLSL CS ===\n", text.c_str());
    }
  }
  out->compute_source = strdup(text.c_str());
  if (backend == SPVC_BACKEND_MSL) reflect_msl_compute(comp, out, cap);
  else reflect_hlsl_compute(comp, out, cap);
  if (getenv("ASC_NATIVE_DUMP_BINDINGS")) {
    fprintf(stderr, "[bindings] cs: %d\n", out->binding_count);
    for (int i = 0; i < out->binding_count; i++) {
      const asc_shader_binding& b = out->bindings[i];
      fprintf(stderr, "[bindings]   %d kind=%d slot=%d size=%d comp=%d base=%d %s\n", b.stage, b.kind,
              b.binding, b.size, b.components, b.base_type, b.name);
    }
  }
  spvc_context_destroy(ctx);
  return true;
}

}  // namespace

extern "C" {

const char* asc_shader_backend_info(void) {
  return "glslang + SPIRV-Cross (Khronos, Apache-2.0)";
}

void asc_shader_program_free(asc_shader_program* p) {
  if (p == nullptr) return;
  free(p->vertex_source);
  free(p->fragment_source);
  for (int i = 0; i < p->binding_count; i++) free(p->bindings[i].name);
  free(p->bindings);
  memset(p, 0, sizeof *p);
}

int asc_shader_translate(const char* vs, const char* fs, int target, asc_shader_program* out) {
  if (out == nullptr) return 0;
  memset(out, 0, sizeof *out);
  if (vs == nullptr || fs == nullptr) {
    error_out(out, "native shader: vertex and fragment source are both required");
    return 0;
  }
  if (target != ASC_SHADER_TARGET_MSL && target != ASC_SHADER_TARGET_GLSL_ES3 && target != ASC_SHADER_TARGET_HLSL) {
    error_out(out, "native shader: unknown target language");
    return 0;
  }
  if (!ensure_glslang()) {
    error_out(out, "native shader: glslang failed to initialise");
    return 0;
  }

  const size_t vs_len = strlen(vs);
  const size_t fs_len = strlen(fs);
  VersionLine vs_ver, fs_ver;
  std::string verr = check_version(vs, vs_len, &vs_ver);
  if (!verr.empty()) { error_out(out, "vertex shader: " + verr); return 0; }
  verr = check_version(fs, fs_len, &fs_ver);
  if (!verr.empty()) { error_out(out, "fragment shader: " + verr); return 0; }

  const std::string vs310 = to_spirv_source(vs, vs_len, vs_ver);
  const std::string fs310 = to_spirv_source(fs, fs_len, fs_ver);

  std::vector<uint32_t> vs_spv, fs_spv;
  std::string err;
  if (!parse_pair(vs310, fs310, &vs_spv, &fs_spv, &err)) {
    error_out(out, "native shader: " + err);
    return 0;
  }

  // The WebGL2 passthrough: the author's own text is what compiles, so return it
  // verbatim. Parsing above still happened, which is the point -- a syntax error is
  // reported here at upload instead of as a black stage.
  if (target == ASC_SHADER_TARGET_GLSL_ES3) {
    out->vertex_source = strdup(vs);
    out->fragment_source = strdup(fs);
    out->color_attachments = 1;
    return 1;
  }

  const spvc_backend backend = (target == ASC_SHADER_TARGET_MSL) ? SPVC_BACKEND_MSL : SPVC_BACKEND_HLSL;
  // One varying name -> slot table for the PAIR (see VaryingTable): HLSL links
  // varyings by TEXCOORD name+index and MSL by [[user(locnN)]], so in both arms the
  // two stages cannot be numbered independently.
  VaryingTable varyings;
  build_varying_table(vs_spv, fs_spv, &varyings);
  StageResult vres, fres;
  int cap = 0;
  // The message has to survive the cleanup: asc_shader_program_free() memsets the
  // struct, so reporting BEFORE freeing is the same as reporting nothing -- and an
  // empty error string is exactly how a failed cross-compile presented itself on the
  // first Windows build (a black stage with "FAIL: " in the log).
  const char* stage_msg = nullptr;
  if (!cross_compile(vs_spv, backend, 0, "vs_main", &vres, out, &cap, &varyings, &err)) {
    stage_msg = "native shader: vertex: ";
    error_out(out, std::string(stage_msg) + err);
  }
  if (stage_msg == nullptr &&
      !cross_compile(fs_spv, backend, 1, "fs_main", &fres, out, &cap, &varyings, &err)) {
    stage_msg = "native shader: fragment: ";
    error_out(out, std::string(stage_msg) + err);
  }
  if (stage_msg != nullptr) {
    std::string keep(out->error);
    asc_shader_program_free(out);
    snprintf(out->error, sizeof out->error, "%s", keep.c_str());
    return 0;
  }
  if (getenv("ASC_SHADER_DUMP")) {
    fprintf(stderr, "=== GLSL VS ===\n%s\n=== end GLSL VS ===\n", vs);
    fprintf(stderr, "=== GLSL FS ===\n%s\n=== end GLSL FS ===\n", fs);
  }
  out->vertex_source = strdup(vres.source.c_str());
  // A FS that reads a subset of the VS varyings must still declare them at the VS's
  // registers (see align_hlsl_fs_inputs); do it on the pair before handing it out.
  if (backend == SPVC_BACKEND_HLSL) align_hlsl_fs_inputs(fres.source, vres.source);
  out->fragment_source = strdup(fres.source.c_str());
  out->color_attachments = fres.color_attachments > 0 ? fres.color_attachments : 1;
  return 1;
}

void asc_shader_compute_free(asc_shader_compute_program* p) {
  if (p == nullptr) return;
  free(p->compute_source);
  for (int i = 0; i < p->binding_count; i++) free(p->bindings[i].name);
  free(p->bindings);
  memset(p, 0, sizeof *p);
}

int asc_shader_translate_compute(const char* cs, int target, asc_shader_compute_program* out) {
  if (out == nullptr) return 0;
  memset(out, 0, sizeof *out);
  if (cs == nullptr) {
    error_out_into(out, "native shader: compute source is required");
    return 0;
  }
  if (target != ASC_SHADER_TARGET_MSL && target != ASC_SHADER_TARGET_GLSL_ES3 && target != ASC_SHADER_TARGET_HLSL) {
    error_out_into(out, "native shader: unknown target language");
    return 0;
  }
  if (!ensure_glslang()) {
    error_out_into(out, "native shader: glslang failed to initialise");
    return 0;
  }
  const size_t cs_len = strlen(cs);
  VersionLine cs_ver;
  std::string verr = check_version(cs, cs_len, &cs_ver);
  if (!verr.empty()) {
    error_out_into(out, "compute shader: " + verr);
    return 0;
  }
  const std::string cs310 = to_spirv_source(cs, cs_len, cs_ver);
  std::vector<uint32_t> spv;
  std::string err;
  if (!parse_compute(cs310, &spv, &err)) {
    error_out_into(out, "native shader: " + err);
    return 0;
  }
  if (!local_size_from_spv(spv, out->local_size)) {
    error_out_into(out, "native shader: compute: the shader declares no layout(local_size_x = ...) in;");
    return 0;
  }
  // WebGL2 passthrough: parsed above, then the author's text is returned as-is.
  if (target == ASC_SHADER_TARGET_GLSL_ES3) {
    out->compute_source = strdup(cs);
    return 1;
  }
  const spvc_backend backend = (target == ASC_SHADER_TARGET_MSL) ? SPVC_BACKEND_MSL : SPVC_BACKEND_HLSL;
  int cap = 0;
  if (!cross_compile_compute(spv, backend, out, &cap, &err)) {
    // The message survives the cleanup: asc_shader_compute_free memsets the
    // struct, so reporting before freeing is the same as reporting nothing.
    std::string msg = "native shader: " + err;
    asc_shader_compute_free(out);
    snprintf(out->error, sizeof out->error, "%s", msg.c_str());
    return 0;
  }
  return 1;
}

}  // extern "C"