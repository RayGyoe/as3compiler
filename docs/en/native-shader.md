# Native shader passthrough (E6: GLSL ES 3.00 as the source language)

> English mirror of [`docs/zh-cn/native-shader.md`](../zh-cn/native-shader.md). The Chinese file is the
> canonical one and carries the longer measurement narrative; every decision, contract, table and command
> below is present here too. If the two ever disagree, the Chinese file wins — and that disagreement is a bug.
>
> This document answers: **what the "native shader passthrough" enhancement actually is, why it is necessary,
> which AS-side and compiler-side pieces it touches, how it is staged, and where the red lines are.** It is the
> design document for E6 in [`enhancements.md`](enhancements.md) §3 and the companion of
> [`display3d.md`](display3d.md) §3 — AGAL translation solves "matching AIR", this document solves
> "exceeding AIR".
>
> Conclusion first: **the source language is GLSL ES 3.00; Metal / D3D / Vulkan are reached with
> glslang + SPIRV-Cross cross-compiling to MSL / HLSL / SPIR-V; the Web backend (WebGL2) consumes the source
> verbatim with zero cross-compilation. MSL is a compile target for Metal, never a source language.** This is
> the same chain Flutter Impeller and Godot 4 already run in production.
>
> Neighbours: [`enhancements.md`](enhancements.md) (enhancement criteria and `--features`),
> [`display3d.md`](display3d.md) (Stage3D alignment and AGAL translation), [`compile.md`](compile.md) (manifest
> and backends), `asaot3d/three-api-design.md` §9 and §37 (render seam, `NativeShaderRenderer`).
>
> **Status (2026-11-03 re-check)**: M1 cross-compile chain / M2 compiler side / M3 Metal backend / M6 engine side are
> **landed and verified on device** — `asaot3d/apps/shader-m30` draws a quad from a pair of author-written
> GLSL ES 3.00 shaders and `drawToBitmapData` reads back centre `#804020` (= `uColor.rgb * vUV.x`) and
> `#361b0e` at 3/8; the same `.as` under a default build / `adl` prints `NO-CHANNEL` and exits 0 (§8 red
> line). **M3's capability surface** (float-target read/write, per-attachment MRT readback, depth texture as
> an attachment) was filled in by the 13 items of `apps/shader-m31` (stage 355); **M4 Web passthrough**
> landed in stage 358 (§6.11) — wasm consumes the GLSL ES 3.00 source verbatim while native still goes
> through glslang + SPIRV-Cross; **M7 Ultra-Water alignment** landed on the engine side in
> `apps/ocean-m34` (86 passes/frame, 7 self-checks all PASS).
> **M5 D3D12/HLSL** has landed and been accepted on real hardware (2026-11-14, §6.12): the
> same `shader-m30` passes all 15 checks and reads back `#804020` in an AOT Windows build.
> **Still not done**: `sampler2DShadow` comparison sampling for depth textures (the contract
> stands at "depth = render attachment"), and offscreen MSAA on this backend (§6.10, rejected
> loudly). Work breakdown and per-item as-built notes are in
> [`native-shader-plan.md`](native-shader-plan.md).

---

## 1. What E6 is and what it solves

### 1.1 One sentence

Stage3D's shader language is **AGAL** (Adobe Graphics Assembly Language, binary bytecode) with an **ES 1.00
level** ceiling baked into the specification. E6 opens a **path that bypasses AGAL and submits native shader
source directly**: the author writes GLSL ES 3.00, and it is cross-compiled to each backend at runtime.

### 1.2 The trigger

Porting [Ultra-Water](https://github.com/Humpalumps/Ultra-Water) (a three.js/WebGL2 Tessendorf FFT ocean
demo) hit AGAL's hard ceiling: its whole "FFT simulation + HDR pipeline + caustics + atmosphere LUT +
underwater" stack rests on **float render targets + MRT + `texelFetch` + integer types**, none of which
Stage3D's standard `Context3D` profile provides.

E6's scope is **not** Ultra-Water alone: every three.js `ShaderMaterial`-shaped workload (GPU particles,
fluids, volumetric fog, screen-space reflections, compute-style post-processing) sits under the same AGAL
ceiling. E6 paves the "author writes shaders" road once.

---

## 2. Inventory: what already exists

State the facts first so nothing is built twice.

| Existing capability | Where | Value for E6 |
|---|---|---|
| **AGAL three-target translator** `as_agal_translate` | `src/runtime.ts` (AGAL bytecode → MSL / GLSL ES / HLSL), `ASC_AGAL_TARGET` (MSL=0 / GLSL=1 / HLSL=2) | proves the **emission pipeline** "shader source string → per-backend text → glue compile" exists; E6 only swaps the **source language** (AGAL → GLSL ES 3.00) and the **compiler** (hand-written translation → glslang+SPIRV-Cross) |
| **Three self-contained GPU glue files** | `vendor/stage3d_glue.mm` (Metal) / `stage3d_webgl.cc` (WebGL2) / `stage3d_d3d.cc` (D3D12), one `s3d_*` interface | E6's new capabilities (float RT / MRT / native program submission) land in these three layers; the front-end pipeline is untouched |
| **`Context3DTextureFormat` deviates from AIR in 4 places** | `src/symbols.ts:7556`: missing `RGBA_HALF_FLOAT`, extra `RGBA`, wrong `BGR_PACKED`/`BGRA_PACKED` values | this is a **legacy debt** (unrelated to E6, must be fixed); E6's superset formats (`RGBA_FLOAT`/`R32F`…) go through `Context3DNative` instead, see §6.1 |
| **Render seam `IRenderer`** | `asaot3d/seam/asaot/three/IRenderer.as`: `render(scene,camera)` + `setSize(w,h)` | E6's engine-side landing spot is the second implementation: `NativeShaderRenderer` |
| **`AGALRenderer`** (default backend) | `asaot3d/seam/asaot/three/AGALRenderer.as`, machine-generated AGAL PBR (GGX/IBL/shadows/tone map) | fidelity reference and fallback for complex workloads; E6 does not compete for the default, it is an opt-in bypass |
| **E6 already reserved in the design doc** | `three-api-design.md` §9 table: `NativeShaderRenderer`, bypasses AGAL, E6 opt-in later | interface shape fixed, implementation missing |
| **E6 already registered in the enhancement list** | `enhancements.md` §3 / `TODO.md` `### 增强待做` | this document moves it from "unscheduled" to "scheduled" |

---

## 3. Verdict: an "enhancement", not "legacy debt"

E6 hits all five criteria of [`enhancements.md`](enhancements.md) §1.2:

| # | Criterion | E6 |
|---|---|---|
| a | Outside AIR semantics | `adl`'s `Context3D` **never had** float RT / MRT / `texelFetch` / a native shader submission API. The same `.as` either throws under `adl` or the API shape simply does not exist |
| b | Never silent | when the AIR side (adl) does not support it, it **says so**; no "looks like it worked, actually black" degradation |
| c | Cross-end differences listed explicitly | §9: **AOT-only**; the AIR side either fails loudly, and docs + runtime errors both say why |
| d | Opt-in, default build not inflated | named switch `--features native-shader`; the default build does **not** link glslang/SPIRV-Cross (multi-MB static libraries, §6.3) |
| e | Passes the DoD | §11: `examples/*.as` + assertion regression + docs + version bump |

**The distinction that must not be blurred**:

- "**`adl` runs it correctly, we cannot**" ⇒ **legacy debt**, goes into `### 遗留待开发`.
- "**`adl` errors out anyway / the API does not exist**" ⇒ **enhancement**, goes into `### 增强待做`.

E6 is the latter: Adobe's Stage3D has no float render targets and no native shader passthrough **by design**.
This is AIR's capability boundary, not a hole in our implementation. Landing E6 is a **gain**, not catching up.

---

## 4. Source language: GLSL ES 3.00, MSL as target only

### 4.1 Industry fact (what Flutter / Unity / Godot / Web actually do)

| Platform / engine | Source language (author-written) | Mechanism to each backend |
|---|---|---|
| **Unity** | **HLSL** (wrapped in ShaderLab) | HLSL → GLSL / MSL / SPIR-V (in-house chain) |
| **Flutter (Impeller)** | **GLSL / SkSL** | glslang (GLSL→SPIR-V) + SPIRV-Cross (SPIR-V→MSL/SPIR-V) |
| **Godot 4** | **GLSL dialect** | same SPIRV-Cross chain to GLSL/HLSL/MSL/SPIR-V |
| **Web (WebGL2)** | **GLSL ES 3.00** | WebGL's only language, runs natively |
| Desktop native | — | Metal=MSL, D3D12=HLSL, Vulkan=SPIR-V, GL=GLSL |

The pattern is consistent: **nobody uses MSL as a source language.** MSL is Metal's target language, the
end of the chain, never the start.

### 4.2 Why GLSL ES 3.00 and not MSL

1. **MSL is a single-vendor Apple language; making it the source cuts you off from cross-platform.** Android
   (Vulkan/GLES), Windows (D3D) and Web would all need an "MSL → X" compiler, and there is **no mature
   toolchain** taking MSL as input (SPIRV-Cross goes SPIR-V in, MSL out; nobody does the reverse).
2. **GLSL is the largest common denominator**: GLSL → SPIR-V → {MSL / HLSL / GLSL / SPIR-V}, all four
   directions with official Khronos tools.
3. **Ultra-Water is already GLSL3**: a dozen shaders copy over with zero rewrite — the deciding vote.
4. **The Web backend comes for free**: `--target wasm` (emcc) targets WebGL2, which eats GLSL ES 3.00
   natively — **zero cross-compilation** on that path.

### 4.3 Why ES 3.00 and not ES 1.00

The existing AGAL translator's GLSL target emits **ES 1.00** (`attribute`/`varying`/`texture2D`, no `#version`
directive; see the `runtime.ts` comments and [`display3d.md`](display3d.md) §3). But everything E6 needs is
ES 3.00-only:

| Feature | ES 1.00 | ES 3.00 | Ultra-Water dependency |
|---|---|---|---|
| `texelFetch` | no | yes | `OceanSim.js` FFT indexing, `UnderwaterPass.js`, `WaterQuery.js` |
| Integer types `uint` / bit ops | no | yes | PCG hash, FFT indexing |
| Explicit `textureLod` | no | yes | `OceanSurface.js` vertex band-limited displacement, caustics, atmosphere LUT |
| `layout(location=N) out` (MRT) | no | yes | `OceanSim.js` writes two RTs per FFT stage |
| `gl_InstanceID` | no (`runtime.ts` **rejects loudly** for this reason) | yes | `terrain.js` instancing |
| Vertex texture fetch | optional extension | core | `OceanSurface.js` vertex `textureLod` displacement |
| `sampler2DShadow` (shadow compare) | no | yes | `OceanSurface.js`, `UnderwaterPass.js` |

So E6's source language **must** be ES 3.00; the existing AGAL→GLSL(ES 1.00) output cannot be reused.

---

## 5. Cross-compile chain: glslang + SPIRV-Cross (linked C libraries, not npm dependencies)

### 5.1 Shape of the chain

```
GLSL ES 3.00 (author-written)
      │  glslang (Khronos)
      ▼
    SPIR-V (IR)
      │  SPIRV-Cross (Khronos)
      ├──────────────┬──────────────┬──────────────┐
      ▼              ▼              ▼              ▼
    MSL           HLSL          GLSL(ES3)      SPIR-V
 (Metal)       (D3D12)        (WebGL2 passthru) (Vulkan)
```

### 5.2 Why this is legitimate (correcting a common misreading)

The "zero third-party dependencies" rule in `AGENTS.md` §3.1 **only forbids npm/TypeScript dependencies in
`package.json`**; it does **not** forbid §2.9's "link C libraries" — that is how skia, SDL and libcurl got in.
glslang and SPIRV-Cross are **Apache-2.0** Khronos libraries, linked as C/C++ static archives, fully compliant.
**No in-house cross-compiler is needed** — that would be the truly fatal amount of work, and Flutter Impeller
already runs this road in production.

### 5.3 Mapping onto our backends

| Backend | Source | Chain | Artefact | New dependency |
|---|---|---|---|---|
| **Metal (macOS/iOS)** | GLSL ES 3.00 | glslang → SPIR-V → SPIRV-Cross → **MSL** | MSL string → `id<MTLLibrary>` (reuses the existing `newLibraryWithSource:`) | glslang + SPIRV-Cross |
| **D3D12 (Windows)** | GLSL ES 3.00 | same chain → **HLSL** | HLSL → `D3DCompile` (reused) | same |
| **Vulkan / GL** (future) | GLSL ES 3.00 | same chain → SPIR-V / GLSL | direct | same |
| **Web (WASM+emcc)** | GLSL ES 3.00 | **passthrough** (native WebGL2) | verbatim `compileShader` | **none** |

> **Web is the first free point**: `vendor/stage3d_webgl.cc` is pinned at `-s MAX_WEBGL_VERSION=2`, and WebGL2
> accepts both ES 1.00 and ES 3.00 sources, so native shaders on the web need **no** glslang/SPIRV-Cross at
> all — hand the author source to `compileShader`. The only missing piece is enabling the WebGL2 float-RT
> extensions (`EXT_color_buffer_float` / `EXT_color_buffer_half_float`).

### 5.4 Compile timing: runtime (same shape as three.js)

three.js's `ShaderMaterial` compiles at **runtime**: author source is a string literal in AS3, becomes a C
string constant, and the backend compiles it at run time. E6 is the same shape: **glslang + SPIRV-Cross are
linked into the product as runtime libraries**; the first use of a shader cross-compiles and caches it (same
idea as the existing `AGALTranslator` program cache, [`display3d.md`](display3d.md) §9.11).

> The alternative (build-time precompile to MSL/HLSL strings embedded in the binary) saves runtime size when
> author shaders are static constants, but conflicts with three.js's "uniform/define-driven shader chunk
> assembly" model, so **the main path is runtime**; build-time stays a possible PGO-style optimisation.

---

## 6. Compiler side (as3compiler) work list

The compiler side is the pipe: expose native shader submission + float RT + MRT as AS3 APIs and wire them
into the three glue files.

### 6.1 Texture format landscape (three layers: AIR alignment → E6 superset → per-end mapping)

The earlier draft listed "a few float formats for Ultra-Water", missing what AIR already has and never
separating **debt** from **enhancement**. After checking AIR's authoritative `Context3DTextureFormat` set
([airsdk.dev](https://airsdk.dev/reference/actionscript/3.0/flash/display3D/Context3DTextureFormat.html)),
formats must be split into **three layers**, otherwise debt and enhancement end up in one table.

#### Layer 1 — AIR alignment (legacy debt, unrelated to E6, must fix)

AIR's official set is **6 constants**. Our `src/symbols.ts:7556` deviates in **4 places**:

| Constant | Authoritative AIR value (Runtime) | Ours (`symbols.ts:7556`) | Verdict |
|---|---|---|---|
| `BGRA` | `"bgra"` (AIR 3) | `"bgra"` | ✅ |
| `BGR_PACKED` | `"bgrPacked565"` (AIR 3.7) | `"bgrPacked"` | ❌ wrong value (missing `565`) |
| `BGRA_PACKED` | `"bgraPacked4444"` (AIR 3.7) | `"bgraPacked"` | ❌ wrong value (missing `4444`) |
| `COMPRESSED` | `"compressed"` (AIR 3) | `"compressed"` | ✅ |
| `COMPRESSED_ALPHA` | `"compressedAlpha"` (AIR 3.4) | `"compressedAlpha"` | ✅ |
| `RGBA_HALF_FLOAT` | `"rgbaHalfFloat"` (AIR 14) | **missing** | ❌ absent |
| (AIR has no such constant) | — | `RGBA: "rgba"` | ❌ extra |

These four are "`adl` gets it right, we get it wrong or cannot run it" ⇒ per `AGENTS.md` §1.5 they are
**legacy debt**, filed under `### 遗留待开发`, **unrelated to E6 and mandatory**. The C runtime is equally
incomplete: `emit.ts`'s `Texture_uploadFromByteArray` knows only `"bgra"`/`"rgba"` and routes the rest to
`as_shell_unsupported`. The missing `RGBA_HALF_FLOAT` was already registered in `TODO.md` (stage
two-hundred-twenty-six); this table adds the other three (the extra `RGBA`, the two wrong packed values).

#### Layer 2 — E6 superset (AIR superset, opt-in, via `Context3DNative`)

**First, correct an attribution error**: the `RGBA16F` Ultra-Water uses heavily (`RGBAFormat` +
`HalfFloatType`, the workhorse of the HDR pipeline) is AIR 14's existing `RGBA_HALF_FLOAT` (layer 1), **not**
an E6 enhancement — its absence is legacy debt fixed by layer 1. Layer 2 only adds formats AIR **lacks**:
full-precision float, non-RGBA half float, integer, SNORM, depth/stencil.

Below is the **complete renderable texture-format surface** of GLSL ES 3.00, systematised by "channels ×
precision". `★` = actually used by Ultra-Water; unmarked entries are part of the complete capability surface
but untouched by Ultra-Water.

**(a) Float formats** (colour-renderable needs a runtime extension):

| Format | Channels × precision | Metal `MTLPixelFormat` | WebGL2 (extension) | D3D12 `DXGI_FORMAT` | Ultra-Water |
|---|---|---|---|---|---|
| `RGBA_FLOAT` | RGBA32F | `RGBA32Float` | `EXT_color_buffer_float` | `R32G32B32A32_FLOAT` | ★ OceanSim FFT output / WaterQuery |
| `R32F` | R32F | `R32Float` | `EXT_color_buffer_float` | `R32_FLOAT` | ★ caustics / shoreMap / terrain / floaterShadow |
| `RG32F` | RG32F | `RG32Float` | `EXT_color_buffer_float` | `R32G32_FLOAT` | — (surface) |
| `R16F` | R16F | `R16Float` | `EXT_color_buffer_half_float` | `R16_FLOAT` | — (surface) |
| `RG16F` | RG16F | `RG16Float` | `EXT_color_buffer_half_float` | `R16G16_FLOAT` | ★ caustics (displacement + slope) |
| `R11G11B10F` | RGB10F | `RG11B10Float` | `EXT_color_buffer_float` | `R11G11B10_FLOAT` | — (surface; cheap HDR colour) |
| `R8` | R8 UNorm | `R8Unorm` | `R8` (core, no extension) | `R8_UNORM` | — (surface; single-channel packing) |

> Note: `RGBA16F` (= `RGBA_HALF_FLOAT`) is **deliberately absent** from this table — it is layer 1, present in
> AIR 14. Only full-precision `RGBA_FLOAT` is layer 2, absent from AIR. Do not conflate the two.

**(b) Integer formats** (`uint`/`int` types + integer `texelFetch`; Ultra-Water's PCG hash runs inside the
shader and writes float RTs, but E6 as a complete surface should support integer textures):

| Format | Metal | WebGL2 | D3D12 |
|---|---|---|---|
| `R8I` / `R8UI` | `R8Sint` / `R8Uint` | `R8I` / `R8UI` | `R8_SINT` / `R8_UINT` |
| `R16I` / `R16UI` | `R16Sint` / `R16Uint` | `R16I` / `R16UI` | `R16_SINT` / `R16_UINT` |
| `R32I` / `R32UI` | `R32Sint` / `R32Uint` | `R32I` / `R32UI` | `R32_SINT` / `R32_UINT` |
| `RG32I` / `RG32UI` / `RGBA32I` / `RGBA32UI` | corresponding `Sint`/`Uint` | corresponding | corresponding |

**(c) Normalised integers (SNORM)** (`-1..1` fixed point, one precision step better than `UNORM`; capability
surface, optional):

| Format | Metal | WebGL2 | D3D12 |
|---|---|---|---|
| `R8_SNORM` / `RG8_SNORM` / `RGBA8_SNORM` | `R8Snorm` / `RG8Snorm` / `RGBA8Snorm` | same names | `R8_SNORM` / `R8G8_SNORM` / `R8G8B8A8_SNORM` |
| `R16_SNORM` / `RG16_SNORM` / `RGBA16_SNORM` | `R16Snorm` / `RG16Snorm` / `RGBA16Snorm` | same names | `R16_SNORM` / `R16G16_SNORM` / `R16G16B16A16_SNORM` |

**(d) Depth / stencil formats** (depth textures + shadow compare sampling, §6.4; Ultra-Water uses
`FloatType` depth, i.e. `DEPTH_COMPONENT32F`):

| Format | Metal | WebGL2 | D3D12 | Ultra-Water |
|---|---|---|---|---|
| `DEPTH_COMPONENT16` / `24` / `32F` | `Depth16Unorm` / (no 24) / `Depth32Float` | `DEPTH_COMPONENT16` / `24` / `32F` | `D16_UNORM` / `D24_UNORM_S8_UINT` / `D32_FLOAT` | ★ `32F` (main.js:117 / floaterShadow.js:22) |
| `DEPTH24_STENCIL8` / `DEPTH32F_STENCIL8` | `Depth24Unorm_Stencil8` / `Depth32Float_Stencil8` | `DEPTH24_STENCIL8` / `DEPTH32F_STENCIL8` | `D24_UNORM_S8_UINT` / `D32_FLOAT_S8X24_UINT` | — (surface) |

> **Modelling warning**: the format surface has two capability layers — "renderable" (as an RT attachment) and
> "sampleable" (bound as a shader texture). In GLES 3.0 not every format is both (integer formats render but
> must be read with integer samplers). The three glue files must consult WebGL2's `color-renderable` and
> `texture-filterable` tables separately; "the format name exists" is not enough.

#### Layer 3 — Per-end mapping

The **union** of layers 1 and 2 must land in all three glue files (`MTLPixelFormat` selection in
`vendor/stage3d_glue.mm`, `DXGI_FORMAT` in `vendor/stage3d_d3d.cc`, `internalformat` in
`stage3d_webgl.cc`) instead of the current "BGRA8 only" on all three. The Metal/WebGL2/D3D12 columns of
(a)–(d) above together are that mapping's work list.

**Modelling rule** (consistent with the "option B" decision in §7.5): layer 1 is a **fix** (align
`Context3DTextureFormat` with AIR's six constants); layer 2 formats **must not** be pushed into
`Context3DTextureFormat` — that would give the default product constants AIR does not have, breaking
`AGENTS.md` §1.5's "default product isomorphic to AIR". Hence:

- **(A) Conditional symbols — incompatible with runtime probing, rejected.** `Context3DTextureFormat.RGBA_FLOAT`
  is a **constant reference**, and AS3 has no runtime probe for "does this constant exist" (`describeType`
  could, but it drags in XML/E4X, which the project deferred — see `TODO.md` stage eighty-six).
- **(B) New class `Context3DNative` — adopted.** Layer 2 float/depth formats, MRT (§6.2), native shader
  submission (§6.3) and depth textures (§6.4) **all** go into this one AOT-only class, probed by the author
  with `getDefinitionByName` (the §7.4 factory pattern). `Context3DTextureFormat` itself only performs
  **layer 1 alignment** (still AIR's six constants, no more, no less).

### 6.2 Render targets: MRT (the second hole)

Existing MRT (`fo0..fo3`) is implemented **only for HLSL** ([`display3d.md`](display3d.md) §3 says MSL/GLSL
fold into a single output). The E6 native path must support `layout(location=N) out` on **all three**
(OceanSim.js's FFT writes two RTs per stage). The complete semantics include:

**a. Attachment count limit** (differs per end, must be queried at runtime):

- Metal: no fixed limit in `MTLFeatureSet` (modern hardware ≥ 8).
- WebGL2: the spec guarantees **≥ 4** (`MAX_DRAW_BUFFERS`); query beyond that. Ultra-Water uses 2
  (`location=0/1`), safe.
- D3D12: `SV_Target0..7` (≥ 8).

**b. Per-attachment blending**: ES 3.00 supports per-attachment blend state (`glBlendEquationi` /
`glBlendFunci`), Metal configures per attachment via `MTLRenderPipelineColorAttachmentDescriptor`, D3D12 via
`D3D12_BLEND_DESC`'s `RenderTarget[N]`. E6 must pass **per-attachment** blend when submitting MRT, not one
global blend.

**c. WebGL2's format-consistency hard constraint** (the easiest trap): the WebGL2 spec requires all colour
attachments of an MRT to have **identical formats** (not just identical sizes), and identical width/height.
Metal/D3D have no such restriction (mixed-format MRT works). Ultra-Water's two FFT levels write the **same**
format into `out0`/`out1` (displacement/slope of one cascade), so all three hold — but E6 as a generic
capability must register this difference so authors do not assume "any two float formats can share one MRT".

**d. Attachment renderability**: every attachment format must be colour-renderable (§6.1 layer 2's warning);
integer attachments cannot be read by float samplers and vice versa, and the shader's `out` type must match
the attachment format.

**e. Degrading to a single output**: the current MSL/GLSL implementations fold `fo0..fo3` into one output —
the AGAL path keeps that behaviour; the E6 native path **does not fold**, `layout(location=N)` maps straight
to multiple attachments.

### 6.3 Native shader submission API (the core addition)

Today `Program3D.upload()` takes AGAL bytecode. E6 adds an entry point that takes **source**, **inside §6.1's
option B `Context3DNative`** (a new class, discoverable with `getDefinitionByName`, see §7.4).

Internally it runs a path parallel to `as_agal_translate`:
`GLSL ES 3.00 source → (native) glslang+SPIRV-Cross → MSL/HLSL → glue compile; → (web) verbatim compileShader`.

**The complete API surface** (submitting source is not enough on its own; these are also needed):

**a. Program lifecycle + error logs**: after `uploadProgram(vertexSource, fragmentSource)` there must be
`link()` and **compile/link logs** (the equivalent of `getProgramInfoLog`/`getShaderInfoLog`). GLSL ES 3.00 is
strict; the author's first attempt almost always fails to compile, and without an info log that is debugging
blindfolded. Logs must be surfaced to AS3 (`Error` + raw log text), never swallowed in C.

**b. Uniform binding**: three.js `ShaderMaterial`'s `uniforms` map onto GLSL uniforms. Three kinds:

- scalars/vectors/matrices (`float/int/bool`, `vec*`/`mat*`): plain `setUniform`.
- samplers (`sampler2D`/`samplerCube`/`sampler2DShadow`…): bind the **texture unit number**
  (`setUniform1i` to a unit), with the texture bound separately via `bindTexture(unit, texture)`.
- uniform arrays (`uImpact[8]`, OceanSurface.js): set element by element, not just the first slot.

**c. Vertex attribute layout**: GLSL ES 3.00 uses `layout(location=N) in` or runtime `bindAttribLocation`. E6
must expose "attribute name/location → vertex buffer + stride + offset" (three.js `BufferGeometry`
attributes). Unlike AGAL's `va0..va7` registers, native attribute locations are **declared in the author's
source**; E6 cannot assume fixed register numbers.

**d. Uniform buffer objects (UBO, optional)**: ES 3.00 supports `layout(std140) uniform`. Ultra-Water does not
use it (few uniforms), but E6 as a complete surface should, otherwise future shaders hit "uniform count
limit" with no way out. **Implemented** (P2): the reflection reports a block as its own
`ASC_SHADER_KIND_BLOCK` whose `size` is the byte count, and the upload goes through
`Context3DNative.setUniformBlock(prog, name, data:ByteArray)`. Metal, WebGL2 and D3D12 all read a
vec4+mat4+float block back as r=32 / g=64 (the D3D12 arm was wired on 2026-12-11; before that it refused
loudly). The authoritative section is the zh `native-shader.md` §6.13 -- this en file has not been re-synced
section by section.

**e. Program cache**: cross-compilation and backend compilation cost time; key the program object by
"vertexSource + fragmentSource + defines hash" and reuse the `AGALTranslator` cache idea
([`display3d.md`](display3d.md) §9.11).

Sketch (illustrative, not the final API shape — §12):

```as3
var nat:Object = RendererFactory.nativeContext();   // getDefinitionByName + try/catch inside, §7.4
if (nat != null) {
    var prog:Object = nat.uploadProgram(vertexSource, fragmentSource);  // compile + link
    if (nat.hasError(prog)) throw new Error(nat.getInfoLog(prog));      // surface the log
    nat.bindAttribute(prog, "position", vbo, stride, offset);           // vertex layout
    nat.setUniform1i(prog, "uDisp0", 0);  nat.bindTexture(0, dispTex);  // samplers
    nat.setUniform4fv(prog, "uImpact", impactArray);                    // uniform arrays
    nat.draw(prog, triCount);                                           // draw
}
```

### 6.4 Depth textures

`OceanSurface.js`'s depth-validated refraction (`main.js:117`'s `uSceneDepth`) samples the scene depth
texture. Stage3D cannot read depth. E6 fills that in; the complete semantics include:

**a. Depth format + binding**: `createTexture(DEPTH_COMPONENT16/24/32F)` bound as a depth attachment
(§6.1 layer 2 (d)). Metal `Depth32Float` / WebGL2 `DEPTH_COMPONENT*` / D3D12 `D32_FLOAT`.

**b. Sampled depth value semantics**: sampling a depth texture yields **non-linear depth** (NDC `z ∈ [0,1]`);
`linearDepth(z, near, far)` recovers view-space distance — exactly OceanSurface.js:414's
`linearDepth(textureLod(...).r)`. E6 must not treat the sampled value as a distance; near/far must be exposed
as uniforms.

**c. Comparison sampling `sampler2DShadow`** (needed for shadow mapping, used twice by Ultra-Water):
OceanSurface.js:271 and UnderwaterPass.js:17 declare `precision highp sampler2DShadow` alongside `uShadowMap`
(main.js:401's `sunLight.shadow.map.depthTexture`). ES 3.00-only: the `depth <= ref` comparison happens **in
hardware at sample time** and returns 0/1, replacing ES 1.00's manual `texture2DProj` compare. Metal maps it
to `MipmapFilter` + `CompareFunction`, D3D12 to `D3D12_COMPARISON_FUNC`; both must be set in the sampler state.
(Interim as-built: SPIRV-Cross emits a plain sampler and the comparison is done in the shader, so
`sampler2DShadow` hardware compare is **not** what you get today.)

**d. Framebuffer with depth + colour together**: `main.js:116-117`'s HDR RT carries both a colour attachment
(`RGBA16F`) and a depth attachment (`DepthTexture`), and both are sampled by later passes. E6's
`Context3DNative` must support "one RT producing sampleable colour **and** depth" — the common base for
depth-validated refraction, shadows and SSR.

**e. Sampler distinction for depth**: a depth texture must be sampled as `sampler2D` (float read) or
`sampler2DShadow` (compare read); WebGL2 restricts `texture-filterable` for depth formats, Metal/D3D have
equivalent constraints — it cannot be treated like an ordinary colour texture.

### 6.5 Build layer (build.ts + build-tools)

1. **glslang + SPIRV-Cross into `build-tools/`** (same level as `skia-src/`, `emsdk/`), producing native static
   archives.
2. **Register the named switch**: `--features native-shader` → `ASC_USE_NATIVE_SHADER=1`, added to `build.ts`'s
   FEATURES registry ([`enhancements.md`](enhancements.md) §1.4). **Available targets**: `native` today; `web`
   comes with M4's passthrough and needs **no** cross-compiler. **AIR is not supported** (§8).
3. **Manifest fields**: `link-libs`/`link-paths` for the glslang/SPIRV-Cross archives (native only); the web
   target links nothing (passthrough, zero dependency).
4. **Banner**: when enabled the build banner prints
   `== enhancements: native-shader (-D ASC_USE_NATIVE_SHADER=1) ==` and states this is an AIR superset
   ([`enhancements.md`](enhancements.md) §1.4's fixed action).

### 6.6 Runtime glue (vendor/stage3d_*.cc)

- **Metal (first batch)**: `stage3d_glue.mm` gains float-RT `MTLPixelFormat` branches, MRT multiple colour
  attachments, depth textures, `[[instance_id]]` (already present, AGAL `iid` uses it), and a "compile native
  MSL directly" entry that bypasses AGAL translation and feeds SPIRV-Cross output to `newLibraryWithSource:`.
- **WebGL2 (the second free point)**: `stage3d_webgl.cc` enables and queries `EXT_color_buffer_float` /
  `EXT_color_buffer_half_float`; native shaders go straight to `compileShader` (no cross-compilation).
- **D3D12 (third batch)**: `stage3d_d3d.cc` gains float `DXGI_FORMAT`s, MRT (`SV_TargetN` already works) and a
  native HLSL compile entry.

> **`ASC_AGAL_TARGET` and E6 are two different things.** `ASC_AGAL_TARGET` picks "which target language AGAL is
> translated to"; E6 picks "which target language native GLSL ES 3.00 is cross-compiled to". The target sets are
> the same (MSL/GLSL/HLSL) but the **source languages differ** (AGAL vs GLSL ES 3.00). Never merge them into one
> macro.

### 6.7 Reachability for runtime probing (the critical prerequisite)

§7.4 decided "runtime probing", but as-aot's `getDefinitionByName` (`emit.ts:3170`'s `as_class_registry[]`)
**only holds classes in the compile face**; and `getDefinitionByName("…NativeShaderRenderer")` takes a
**string literal**, which produces no reference edge in `reach.ts` ⇒ with `--features native-shader` on, the
class still **never enters the compile face**, the registry lacks it, and probing throws `#1065` anyway. This
differs in kind from the `AGALTranslator` precedent — that one is an as-aot built-in class, permanently in the
compile face.

**Decided (§12 ⑤): option 2** — manifest field `extra-roots: ["asaot.three.NativeShaderRenderer"]` plus CLI
`--extra-roots a.b.C,d.E` (because `--air-app` rewrites `<Main>.build.json` on every run, a manifest-only field
is unusable from build scripts). `[WasmExport]` was rejected: that annotation would have to serve two masters
(JS export / closure root), which is not a single meaning.

As-built: `computeReachable(parsedFiles, mainClass, [...swcBaseRoots, ...cfg.extraRoots])`; names are pushed
into the root set, **no path resolution**; deduplicated; a name that matches no class is **silently ignored**
(the manifest must be reusable across builds). Measured: in `shader-m30` the single line in the `extra-roots`
file does pull `NativeShaderRenderer` into the closure (65/123 sources); the three `unit: reach/*` assertions
(resurrect an unreferenced class / resurrect only it / ignore an undeclared name) pin the behaviour.

### 6.8 Shader language features AGAL cannot express (native path gets them for free)

§4.3 lists ES 3.00-only features; this section ties them to actual capabilities. These are used by
Ultra-Water, absent from AGAL, and supported by E6's native path automatically (author GLSL ES 3.00 goes
straight to the backend) — but they must be listed completely so nobody assumes support that is not there:

| Feature | Ultra-Water site | AGAL | E6 native path |
|---|---|---|---|
| **Instancing** (`gl_InstanceID` / `instanceMatrix`) | terrain.js:256 `InstancedMesh`, terrain.js:170/175 `instanceMatrix` | none (`runtime.ts` rejects loudly because ES 1.00 has no `gl_InstanceID`) | Metal `[[instance_id]]` (exists), WebGL2 native, D3D12 `SV_InstanceID` |
| **Vertex texture fetch** | OceanSurface.js:223-225 vertex `textureLod` displacement | none (ES 1.00 optional `VERTEX_TEXTURE_FETCH`) | ES 3.00 core, native on all three |
| **Shadow compare sampling** `sampler2DShadow` | OceanSurface.js:271, UnderwaterPass.js:17 | none (ES 1.00 manual `texture2DProj`) | §6.4(c) — today the comparison is done in the shader, not in hardware |
| **Integer types + bit ops** `uint`/`uvec2`/`^`/`>>` | OceanSim.js:38/41/51 PCG hash | none (AGAL has no integers) | ES 3.00 core, native on all three |

### 6.9 Channel constraint list (derived from M3 + the FFT ocean, 2026-11-02)

None of these five is "not implemented" — each is "writing it this way is wrong". Every one was forced out by
an actual crash or a silent black screen in `apps/shader-m31` / `apps/ocean-m32`; they are contract now:

| # | Constraint | Symptom (what you see) | Correct form |
|---|---|---|---|
| 1 | **Vertex attributes must carry `layout(location = N)`** | `MSL(vertex) compile failed: invalid type 'vs_main_in' of input declaration with attribute 'stage_in'` / `field with missing attribute 'attribute'` | `layout(location = 0) in vec3 aPos;`, numbered 0..n contiguously |
| 2 | **GLSL helper functions that read `uniform` do not translate** | `cannot bind reference in address space 'constant' to object in default address space` | Inline it; or copy the uniform into a local first (`vec3 w = uFoo;`) and pass that (locals live in the `thread` address space) |
| 3 | **Integer uniforms must not go through `setUniform1f`** | Pass 2, the shader reads `1073741824` (the IEEE bit pattern of `2.0`) | `Context3DNative.setUniformInts(program, name, values)`; the reflection's `base_type` decides the dispatch, `components`/`size` decide `setUniform1f..4f` / `setUniformFloats` / `setUniformMatrix4` |
| 4 | **Never submit a draw with an "empty" render-target set** | The Metal draw aborts; the process dies near `MTLResourceListAddResource` | Read the backbuffer with `setBackBuffer()` (or `setRenderToBackBuffer()`); never `setRenderTargets([], null)` |
| 5 | **`drawToBitmapData`'s destination may be smaller than the backbuffer** (a compiler defect fixed in this round) | The readback is correct, then the **next** frame dies inside Metal (method cache corrupted) — looking like "a Metal bug" | Clip the copy to the **destination** size (`min(bb, dest)`); the old code wrote the full backbuffer, so a 64x64 probe wrote through a 256 KB heap buffer |

Item 5 is a **semantic defect** in `Context3D.drawToBitmapData`, not a channel problem: AIR requires the
destination to be no smaller than the backbuffer, we relax that to "copy the overlap, leave the rest alone" —
but **never write out of bounds**. That defect had been there since the first readback probe; the probe then
exited immediately so the heap corruption never surfaced, until a 34-passes-per-frame ocean caught it.

### 6.10 Render-target MSAA: `setRenderTargetSamples` (M34, enhancement)

`ASC_S3D_MSAA` multisamples the **drawable** only; offscreen targets were pinned to one sample (D54/D55).
The offscreen-chain apps need edge antialiasing there, so M34 adds a **per-target** knob:

```as3
var ok:Boolean = ctxNative.setRenderTargetSamples(waterTex, 4);   // 1 / 2 / 4 / 8
```

The channel allocates a same-size multisample companion for that target and tracks whether it still holds
unresolved samples. A later pass renders into the companion **only if every attachment in that pass has the
same sample count**; otherwise it silently falls back to one sample (no error, no slow path). Resolution is
**lazy** — performed before sampling bind, `bindTexture`, `get_render_target`, `generateMipmaps` and the frame
flush — so the app always reads the single-sample texture and never has to know the companion exists.

Per target rather than global because the full-screen data passes (FFT atlases, metering grid, bloom
pyramid) cover every sample identically: multisampling them costs memory and a resolve for a bit-identical
result. Colour and depth must be attached together (Metal requires one sample count per pass).
`renderOverride` passes (shadow prepass, `drawToBitmapData`) stay at one sample (D54), and `generateMipmaps`
now encodes into the current frame's command batch — submitting an immediate command buffer would reorder it
against the draws under MSAA.

Measured (ocean-m34, frozen time, identical camera): off vs 4x differs on 1.58% of pixels (mean 0.185), and
92.5% of that lands on strong edges; the Breakers view shows 1.12% with hard-step pixels down 1.8%. A
difference covering flat surfaces means the wrong targets were multisampled.

**Boundaries**: `setRenderTargetSamples` does not touch the drawable (that still belongs to `ASC_S3D_MSAA`);
`renderOverride` passes (shadow prepass, `drawToBitmapData`) are always one sample (D54); the companion is
lost when the target is recreated, so the caller must push it again.

### 6.11 The WebGL2 passthrough arm: the same GLSL ES 3.00, no SPIR-V (2026-11-03)

The native channel used to have a single arm (Metal), and web/wasm builds **rejected**
`--features native-shader`, so the five demos M30/M31/M32/M33/M34 were written off as "native only". This
round judged that wrong: the author writes **GLSL ES 3.00**, which is exactly WebGL2's native shading
language — translating it to MSL and then running it in a browser is a trip around the world.

**Conclusion: wasm accepts `native-shader` too, but the two arms take different compile inputs.**

| | native (Metal / D3D12) | wasm (WebGL2) |
|---|---|---|
| Compile chain | glslang → SPIR-V → SPIRV-Cross → MSL/HLSL | **none**: ES 3.00 source goes straight to `glCompileShader` |
| Linked tool libs | links `vendor/glslang`, `vendor/SPIRV-Cross` (host archives) | **not linked** (`shader_compiler.cc` is not built; there is no SPIRV-Cross in wasm) |
| Reflection source | SPIRV-Cross's `spvc_*` resource list | **the driver**: `glGetActiveUniform` / `glGetActiveAttrib` on the linked program |
| Slot semantics | `spvc_compiler_msl_get_automatic_resource_binding`: `[[buffer(N)]]` / `[[texture(N)]]` | the same semantics: **numbered from 0 per (kind, stage)** (see below) |
| Limits | the host's own staging table: **Metal 64 / D3D12 128 / WebGL2 128 loose-uniform slots x 256 bytes per stage**, blocks 16 on Metal / 8 on D3D12 and WebGL2 per stage, 16 samplers per stage. 31 is SPIRV-Cross's automatic-binding ceiling, **not** host capacity: the Metal arm packs all loose uniforms of a stage into ONE `constant s3dLooseUniforms& [[buffer(0)]]` (members at `slot*256`), so the 31-entry buffer table no longer bounds their count; blocks are renumbered from buffer(1) (vertex stage at most 22, leaving `S3D_STREAM_BASE` 23+ to the vertex streams), see zh 6.14 / 6.30 | 16 texture units (both stages **share** one global unit namespace); 128 loose-uniform slots x 256 bytes; 8 blocks per stage |

`test/unit/native-shader.ts` pins this contract in four assertions: wasm accepts the feature, wasm does not
build `shader_compiler.cc`, wasm does not link `glslang`/`SPIRV-Cross`, and native still builds the shim when
the archives are present.

**Wiring (`vendor/stage3d_webgl.cc`, all inside `S3DContext`)**: `s3d_native_use` creates the program,
`s3d_native_uniform` stages a 64-byte payload per (stage, slot), `s3d_native_bind_texture` /
`s3d_native_set_sampler_state` record bindings, `s3d_native_set_targets` / `s3d_native_target_create` build
FBOs, and `s3d_native_reflect` replaces `asc_shader_translate` while filling the same `asc_shader_program`
(`translatedVertex/Fragment` are the author's source itself, and `asc_shader_backend_info` honestly reports
"driver reflection"). `s3d_native_layout` is a **no-op** on Metal (the bindings are already baked into
`[[buffer(N)]]` by SPIRV-Cross) and a required step on WebGL2 (GL addresses uniforms **by name**).

**Three "it compiles but the result is wrong" traps** (all WebGL2-only; structurally impossible on Metal):

1. **Reflection must run on the program after linking.** In GLES3 `glGetActiveUniform` is program-level;
   asking the compiled shader object always answers "no such uniform". The same place must attribute every
   program uniform to a stage — done by scanning the source with `s3d_declares_uniform(vs, name)` /
   `(fs, name)` — so `setUniform`'s (stage, slot) has the same key as Metal's `[[buffer(N)]]`.
2. **Slots are numbered per (kind, stage), not consecutively across kinds.** The first version numbered
   consecutively, so in a program with "a few uniforms + a few samplers" the samplers got slots 8..10 while
   the sampler table ends at 7 — the sky program therefore sampled unbound units and the entire ocean
   rendered **black with `glError == 0`**. The same spot had a second limit: the binding loop walked
   `S3D_MAX_TEX` (8, AGAL's texture-register ceiling) while native programs allow 16 samplers and
   `ocean-m32`'s water program declares 10 — the extra slots were silently skipped every time, so the
   displacement map read back as a constant (a glassy surface, spread 0/255).
3. **Front face must be flipped, not completed with cull modes** (stage 494 corrected the root cause, §6.21).
   AGAL's GLSL vertex-level negates clip-space Y, so `GL_CCW` happens to equal Stage3D's front; a native
   program writes `gl_Position` itself, without that negation, so the same triangles look reversed to GL.
   **Completing the cull modes fixes dM30's quad, but `gl_FrontFacing` is still inverted** — `ocean-m34`'s
   water pass then judged every fragment "underside" (49.9% underside / 0.2% top side, self-check red), and the
   one-line fix was `glFrontFace(c->nativeMode ? GL_CW : GL_CCW)`. **That line fixed the winding only**: what
   the native arm lacked was the same clip-space Y negation, so the image was still upside down
   (measured on nyc-m36's web build). `s3d_flip_clip_y` now injects the same line into the native vertex
   source and `glFrontFace` is `GL_CCW` for both arms (§6.21).

**Acceptance**: all five demos are green in a real browser — `shader-m30` (`#version 300 es` passthrough,
centre pixel `#804020`), `shader-m31` (float32/half/MRT/depth/texelFetch/uint), `shader-m33` (helpers /
derivatives / blending / offscreen / atlas), `ocean-m32` (FFT displacement range `-1.498..1.420 m`, spread
186/255), `ocean-m34` (all 7 self-checks PASS: displacement `-10.0..10.0 m`, sky LUT `0.078..20.0`,
reflection `0.235..10.0`, caustics `0.000..1.042`, water coverage 49.9%/0.2%, shafts, from below).
**Remaining difference, registered honestly**: WebGL2's `setRenderTargetSamples` (§6.10) still "rejects and
says so" (offscreen MSAA needs a multisample renderbuffer plus `glBlitFramebuffer` resolution, and the
resolution must interleave with the pass chain rather than being a per-texture switch); the page prints one
line noting that edges stay single-sampled.

---

### 6.12 The D3D12/HLSL passthrough arm (M5, 2026-11-14)

The third arm of the native channel: the same GLSL ES 3.00 source on `stage3d_d3d.cc`, through
glslang -> SPIR-V -> SPIRV-Cross -> **HLSL** -> `D3DCompile`. **Acceptance**: an AOT Windows build of
`apps/shader-m30` passes all 15 checks, and `drawToBitmapData` reads back `#804020` at the centre and
`#31190c` three-eighths across -- the two sample points of `uColor.rgb * vUV.x`, bit-identical to the
Metal arm.

**Why the channel needs only two new things.** A native program is an ordinary `S3DProg`: `s3d_compile`
keys and caches it by the same FNV-1a source hash, it goes through the same PSO cache, the same
`TEXCOORD{slot}` input layout and the same `register(b0)` root signature, and what `D3DCompile` receives
(`vs_main`/`fs_main` plus HLSL text) has exactly the shape the AGAL path already produces. The one thing
AGAL had for free is a 256-register file whose lanes the compiler knew at build time, so the additions are
exactly two:

- **the byte offsets inside `$Globals`**, answered by `D3DReflect` (`s3d_native_reflect_stage` plus
  `s3d_native_resolve` joining by name). Hand-computed offsets are not an option: HLSL packs a cbuffer by
  its own rules (a `float3` is followed by a float, matrix rows are 16-byte aligned), so a guessed offset
  compiles, samples the wrong lane, and reports nothing at all;
- **one staged block per stage** (a whole `S3D_CB_REGION`), memcpy'd into the bump allocator shared with
  the AGAL path before the frame's first draw. Sharing one allocator is deliberate: the two channels never
  draw at the same time.

`s3d_native_layout` is mandatory on this backend (on Metal the bindings are already baked into
`[[buffer(N)]]` and it is a no-op), but all it has to do is match names to offsets; `s3d_native_uniform`
matches on `(kind == uniform, stage, slot)`, writes, and clamps to the variable's byte size.

**Five real defects, all of the "compiles and produces the wrong/empty picture" kind** (each measured):

1. **Combined image-sampler bindings all collapse to 0.** Every sampler
   `build_combined_image_samplers` creates carries no binding decoration in OpenGL mode, and
   `spvc_hlsl_resource_binding` is keyed on `(set, binding)` -- so two textures were pinned to the same
   `t1`. Fix: `set_decoration(SpvDecorationBinding, i)` before generation, then set
   `srv/sampler.register_binding` from the same `i`.
2. **GLSL ES 3.00 attributes carry no Location decoration.** glslang only emits one for
   `layout(location=N)`, and `spvc_compiler_get_decoration` answers 0 for a missing decoration -- so
   `in vec3 aPos; in vec2 aUV;` reflected as **aPos=0 and aUV=0** while SPIRV-Cross actually wrote
   `aPos : TEXCOORD0, aUV : TEXCOORD1`. A host binding streams by the reflected slot fed one stream twice.
   Fix: a **two-pass** location pinner before code generation (collect the undecorated inputs ranked by
   SPIR-V id, then write them all; a one-pass version makes the just-ranked input look decorated).
3. **HLSL matrices must be declared `row_major` (the expensive one).** SPIRV-Cross translates GLSL
   `M * v` into `mul(v, M)`, which is only equivalent when the matrix arrives **transposed**; this project
   (and the Metal arm, the AGAL arm, three.js convention) uploads **column-major** bytes, so the product
   silently became `M^T v`. An identity-ish quad matrix hides it; a real camera matrix pushes the scene out
   of clip space: **empty frame, no `D3DCompile` error, PSO builds fine, every uniform reads back
   correct**. Three probes pin it down: `uColor` into the fragment shader -> correct pixel; replace the
   vertex position with `vec4(aPos*0.5, 1.0)` (no matrices) -> picture returns immediately; read `M[3].z`
   and `M[2].z` -> values all correct. Fix: add `row_major` to the HLSL matrix **declaration** lines in the
   shim (data and multiplication untouched), so the same column-major bytes read as the transposed matrix
   and `mul(v, M)` becomes `M * v`. The AS-side contract then matches the Metal arm exactly, and nested
   products stay consistent (HLSL's `mul(A, B)` is the logical product whatever the storage class is).
4. **`skia.lib` bundles its own SPIRV-Cross.** `llvm-ar t` lists
   `spirv_cross.spirv_{glsl,msl,hlsl,reflect,...}.obj`, so linking it beside our freshly built
   `spirv-cross-glsl.lib` dies on `duplicate symbol: spirv_cross::CompilerGLSL::emit_resources`. Skia has
   **no** `spirv_cross_c.obj` (the C dispatcher is not in it), so the fix is
   `-DSPIRV_CROSS_NAMESPACE_OVERRIDE=asc_spvc` in `build-tools/shader/build-win.sh`: our C++ backends move
   into the `asc_spvc` namespace while the `extern "C"` `spvc_*` entry points (absent from Skia) are
   unaffected. `src/build.ts` compiles the shim with the same define.
5. **The PSO's `RTVFormats[0]` must be the target's real DXGI format.** The native channel can create a
   target in any format (§6.1 layer 2), and `CreateGraphicsPipelineState` **fails** -- not warns -- when
   `RTVFormats[0]` disagrees with the bound view. The cache key therefore carries the full `DXGI_FORMAT`
   instead of a half-float/8-bit boolean.

**Capability edges (registered, never silent)**:

| Item | State on this backend |
|---|---|
| Colour attachments | **One.** `s3d_native_use` refuses `ncolor > 1` up front and says so (the PSO binds a single RTV, so a program declaring `SV_Target1` cannot be built at all) |
| `setRenderTargetSamples` | **Reports unsupported**, targets stay single-sampled (multisampling needs a multisampled resource plus a resolve pass interleaved with the pass chain, not a per-texture switch) |
| `generateMipmaps` | D3D12 has no blit-style generation (D3D11's `GenerateMips` is gone), so it is a **CPU box filter plus per-level upload**, 4-byte BGRA8 only; other formats are reported rather than half-filled (a half-built chain lets a mip-sampling draw read uninitialised levels) |
| Explicit `cbuffer` | Only loose uniforms in `$Globals` (b0); the shim lifts explicit blocks to b8+, which this backend has no slot for -> reported, not dropped |
| Depth textures | Render attachment only (same rule as the rest of the project); no `sampler2DShadow` comparison sampling |
| Float/integer targets | Supported (`s3d_create_texture_fmt` fmt ids 0..10 -> DXGI); the PSO is chosen per real format |

**Build side**: `build-tools/shader/build-win.sh` takes `ARCH=32|64` (-> `windows-x86` / `windows-x64`),
and Windows archives must be named `NAME.lib` (**no `lib` prefix**, because MSVC's `-lNAME` appends
`.lib`). Two other pieces of one-link-list-four-hosts housekeeping: (1) this build folds glslang's
`MachineIndependent` / `GenericCodeGen` / `OSDependent` into `glslang.lib`, while the macOS archive set
keeps a **one-member stub archive** for each (`libMachineIndependent.a` is literally `stub.cpp.o`) -- do
the same, or any list that names the whole set (such as `examples/native-shader-probe.build.json`) dies on
Windows with `could not open 'MachineIndependent.lib'` before a single symbol is resolved; (2) that example
manifest pinned `../vendor/shader/lib/macos-arm64` and needed a separate zlib on Windows -- it is now
`${host}` plus `${win:z}`, so one manifest works on all four hosts.

---

### 6.15 Native-channel multiple render targets (stage 477, v0.4.459)

**Surface**: `Context3DNative.setRenderTargets` now takes up to 8 colour attachments (was 4). The AGAL arm (`Context3D.setRenderToTexture`'s 5th parameter) **keeps AIR's `[0..3]` and `#3770`** -- that range is measured against adl 51.4.1, so widening it would rewrite an AIR-defined behaviour; the native channel has no AIR counterpart, so 8 there is an enhancement.

**D3D12**: `s3d_native_use` used to refuse `ncolor > 1` outright and `s3d_native_set_targets` bound only `colors[0]`, so a native MRT pass could not run on Windows at all. The backend now owns an attachment table (`nativeColors[8]`) and the PSO's `RTVFormats`, the binding and the clear all read it.

**Metal**: fixes a silently dropped draw -- the blend-variant key carried only attachment 0's format while `s3d_make_pso` bakes every attachment's, so two target sets differing only above attachment 0 shared one pipeline and Metal refused the pass. The key now carries attachments 1..7 in explicit slots rather than a hash: a collision here is a silently wrong pipeline, not a cache miss.

**All three backends**: `nativeNColor` was written by both the program's output count and the bound target count, the later writer winning (under the ordinary `setRenderTargets` -> `useProgram` -> `draw` order, the program count won). It is now split into `nativeProgNColor` and `nativeNColor`. The native draw gate runs opposite to the AGAL one: binding more targets than the program writes is legal (each attachment loads and stores on its own, so an unwritten slot keeps its contents), while an output with no attachment behind it is reported and drops the draw.

**Measured**: `examples/s3d-native-mrt.as` (D3D12) -- attachment 0 red, attachment 1 green (half-float, proving the PSO bakes `RTVFormats` per attachment), 9 attachments -> `#2004`, 8 accepted, a 2-output program on 1 target drops the draw, a third bound target keeps its contents. Measuring the Metal and WebGL2 arms afterwards surfaced one defect each (both fixed); see 6.18.

**Build constraint**: the native channel plus Skia collide on `windows-x64` (Skia ships `spirv_cross.lib`, which duplicates the shader archives' `spirv-cross-*.lib`); `windows-x86` does not, so the probe uses `architecture: "32"`.

**Not done this round** (the rest of the same priority list): D3D12 per-stage sampler slots (both stages still share one 8-entry index space), binding the caller's depth texture for real (still a boolean, private D24S8), `generateMipmaps` for formats other than BGRA8, per-slot blend/writeMask on the AGAL arm, and turning the silent clamps into reported errors.

### 6.16 Caller depth textures, per-stage sampler slots, clamps and the channel reset (stage 478, v0.4.460)

**Caller depth texture**. `s3d_native_set_targets` used to pass the depth argument to `s3d_set_render_target` as a boolean, which builds a private D24S8; the pointer itself was never stored or bound, so a native pass that wanted a real depth attachment (sampled afterwards, or one whose format the PSO's `DSVFormat` has to match) got an unrelated private buffer. The depth texture is now bound as itself (`nativeDepth`), and a missing DSV view or a size that disagrees with the colour attachment is reported and turns depth off. A pass that only asks for depth without handing one in still gets the private D24S8: that shape is the AGAL RTT path's and is AIR-defined.

**Per-stage sampler slots**. The D3D12 native channel shared one 8-entry index space with the AGAL arm (root parameters 2/3, `ShaderVisibility ALL`) and `s3d_native_bind_texture` discarded the stage, so a vertex `t0` and a fragment `t0` were the same texture. Giving each stage its own table hit a hard constraint: **a VERTEX-only register range may not overlap an ALL-visible one**, and D3D12 rejects the signature outright. There is therefore no ALL table any more: root parameters 2/3 are the VS and FS SRV tables, and the two sampler tables follow the block CBVs; the AGAL arm binds the SAME block to both, which is Stage3D's shared index space, and AGAL4's vertex `tld` still reads a table it can see (it is VERTEX-visible now, not PIXEL-only). The sampler heap is the other constraint: `256 x 8 = 2048` is exactly `D3D12_MAX_SHADER_VISIBLE_SAMPLER_HEAP_SIZE`, so a 16-entry block (VS 8 + FS 8) halves the distinct-state cache to 128.

**Clamps now report**. `ncolor > 8` and WebGL2's out-of-range slots were silently truncated; a program declaring more than 8 colour attachments is now refused rather than truncated, and a target set above 8 says which attachments it dropped. `Context3DNative.setRenderTargets` already throws `#2004` on the AS3 side, so these two are the backend's defence against a C caller bypassing it.

**Channel reset**. Metal and WebGL2 had no way to clear `nativeMode`: after one native pass, switching to an AGAL program left it set, so the AGAL draw took the native branch of every read point. Both set `nativeMode` BEFORE calling `s3d_compile` (the seeded pipeline built inside reads it), so D3D12's unconditional clear at the top of `s3d_compile` cannot be copied; a one-shot `compilingNative` flag tells the two apart.

**WebGL2 `glDrawBuffers`**. The native target set is cached by identity and its draw buffers were set once at creation, while the AGAL combined FBO re-states them on every bind; reusing that FBO after another pass changed them wrote the wrong attachments. They are now re-stated on every bind.

**Measured** (`examples/s3d-native-mrt.as`, D3D12): a new fifth case -- vertex-stage `uTexV` bound to red, fragment-stage `uTexF` bound to green, read back as yellow `0xFFFF00` (under a shared index space the two would collide on one slot and the result would be pure red or pure green). The Metal arm passes the same case (6.18).

**Not done**: per-slot blend/writeMask on the AGAL arm -- AIR's `setBlendFactors` applies to every attachment, so `IndependentBlendEnable = FALSE` is correct alignment rather than a defect; it is the native channel that needs per-attachment blending (`native-shader.md` 6.5 b), and that needs a new AS3 API. The other item is D3D12 `generateMipmaps` for formats other than BGRA8 (only 8-bit BGRA8 is generated today; other formats report that the levels above 0 stay uninitialised).

### 6.17 Non-BGRA8 mip chains, and the native channel's silent mipfilter downgrade (stage 479, v0.4.461)

**Mip chains**. `s3d_generate_mips` only recognised 8-bit BGRA8 and reported every other format as "levels above 0 stay uninitialised". Two things blocked it, not one: `s3d_readback_into` and `s3d_upload_region` hardcode 4 bytes per pixel in both the row pitch and the memcpy (their D3D footprints already use `t->format`, so only the stride was wrong, and a half-float level would be read and written at half its real stride); and the box filter accumulates `uint32_t`, which cannot hold a half. Both functions are now parameterised by bpp with the 8-bit callers on a wrapper, and the filter goes through `s3d_mip_format` into a float load/store. **The BGRA8 integer path is left exactly as it was** -- existing examples measure against its truncating divide, and a float round-trip would move that rounding.

**A root cause found on the way**. The probe's first read of level 6 came back pure green 1.0 instead of 0.5, while the CPU side printed exactly 0.5. That pointed at the sampler: `s3d_write_sampler_state` expresses MIPNONE as `MaxLOD = 0` (the AIR semantic, and what keeps a chain-less texture from being sampled out of its unwritten levels), so `SampleLevel(tex, uv, 6.0)` was clamped to level 0. Turning mip filtering on explicitly in the probe still gave 1.0 -- because `Context3DNative.setSamplerStateAtStage` compares only `"nearest"` / `"linear"` (the `Context3DTextureFilter` spellings) while `Context3DMipFilter`'s values are `"mipnone"` / `"mipnearest"` / `"miplinear"`: **every mip filter was silently downgraded to MIPNONE, with no diagnostic**. The AGAL arm parses `mipnearest`/`miplinear` correctly in all three backends; only the native channel was wrong. Both spellings are accepted now.

**Measured** (`examples/s3d-native-mrt.as`, D3D12): a new sixth case -- a half-float 64x64 target whose level 0 is green on top and black below; after `generateMipmaps`, an explicit `textureLod(uTex, vUV, 6.0)` reads back 0.5 green (red and blue are 0, which rules out "the whole chain was written as a constant"). The diagnostic prints were removed. The Metal arm passes the same case (6.18).

**Not done**: `s3d_readback` (`drawToBitmapData`) still reads back at 4 bytes per pixel, so reading the pixels of a half-float render target is still wrong -- a separate gap; this stage only guarantees the mip chain.

### 6.18 Measuring the Metal / WebGL2 arms: two silent defects (stage 480, v0.4.462)

Stages 477-479 were done on Windows, so both arms were left at "source level plus pins". Measuring them on macOS (Metal) and in a real browser (WebGL2) surfaced one defect each. Both are **silent** -- a wrong picture with no error -- and neither appears on D3D12.

**1. `nativeNColor` starts at 0, so a native program drawing straight to the back buffer drops every draw.** Stage 477 split the program's output count from the bound target count (`nativeProgNColor` / `nativeNColor`) and added a draw gate, but only `s3d_native_set_targets` writes `nativeNColor` (`n > 0 ? n : 1`). A program that never calls `setRenderTargets`/`setBackBuffer` draws to the back buffer, leaves the field at 0, and the gate's `1 > 0` drops **every draw**. `apps/shader-m30` printed `native program writes 1 colour attachments but the target set binds 0` on every frame on Metal and read back `#0`; the same demo's web build was a black page while every compile/reflection self-check passed. D3D12 never showed it because its back-buffer branch writes `nativeNColor = 1` explicitly. Fix: both arms' `s3d_create` starts the field at 1 -- the back buffer IS one colour attachment of the native channel. Regression: `shader-m30` reads back `#804020` / `#31190c` on Metal (bit-identical to D3D12) and the WebGL2 page passes again.

**2. A new Metal texture's contents are undefined, so "an unwritten attachment keeps its contents" does not mean the same thing on every backend.** Case 4 of the example (3 targets bound, 2 written) read back `0xff00ff` on Metal and `0x000000` on D3D12: a D3D12 committed resource is zero-initialised, while Metal's `newTextureWithDescriptor:` leaves the contents **undefined**, so "keeps its contents" really meant "keeps whatever the driver left there". The clear semantics already agree on both (the native channel clears attachment 0 only, which D3D states with `if (!c->nativeMode)`), so the whole difference is the initial value. Fix: `s3d_create_texture_fmt` clears level 0 of a **renderable, non-depth** texture with an empty render pass and propagates it down a mip chain with `generateMipmapsForTexture:`. Depth textures are skipped (the depth clear establishes them) and so are textures that are only ever sampled (the app uploads those). **`-fillTexture:range:value:` is not implemented by the AGX driver** (`unrecognized selector sent to AGXG14XFamilyBlitContext`, a hard NSInvalidArgumentException), so blit-filling is not an option.

**Measured**: `examples/s3d-native-mrt.as` passes all 6 cases on Metal (case 4 failed before the fix; 5 and 6 already passed); `apps/shader-m30` is restored on Metal and WebGL2; the full regression is 773 tests / 771 passing, the remaining 2 being pre-existing reds (`platform/WindowSystemLimitsAndGestures`, `stage3d/d3d-glue`). Pinned by `native-shader/target-init` in `test/unit/native-shader.ts`.

**Still open**: the two remaining WebGL2 failures are outside this round -- `ocean-m34`'s first-frame `memory access out of bounds` (predates stage 477) and `nyc-m36`'s asset `ioError` (`tools/build-web.cjs`'s static pruning misses a file).

### 6.19 D3D12 sampler table 8 -> 16: M38's FFT ocean surface pass (stage 492, v0.4.473 -> v0.4.474)

**Defect**: the D3D12 arm's `S3D_MAX_TEX` was still AGAL's eight texture registers while the Metal arm has
always had 16. `ocean-m34`'s surface program declares **10 fragment samplers** (displacement x3, slopes x4,
opaque, reflection, shore map), so `t8` (reflection) and `t9` (shore map) were refused by
`s3d_native_bind_texture` (log: `native sampler stage 1 unit 8 is outside this seam's range (stage 0..1,
unit 0..7); not applied`, `native texture stage 1 slot 8 ... not bound`) and `CreateGraphicsPipelineState`
then failed with `0x80070057` (E_INVALIDARG), dropping the whole surface pass -- while the same
`ocean-m34` ran fine on Metal, which is why the gap only showed on Windows.

**Fix**: `S3D_MAX_TEX 8 -> 16`. The sampler heap is a hard D3D12 ceiling
(`D3D12_MAX_SHADER_VISIBLE_SAMPLER_HEAP_SIZE` = 2048 descriptors; a bigger heap fails with E_INVALIDARG).
Each immutable state block holds `2 * S3D_MAX_TEX` descriptors (0..15 the AGAL arm's shared table plus the
native vertex stage, 16..31 the native fragment stage), so the distinct-state cache `S3D_MAX_SMPLCFG` drops
from 128 to **64** (`64 * 2 * 16 = 2048`), pinned by
`static_assert(S3D_MAX_SMPLCFG * 2 * S3D_MAX_TEX <= 2048)`. The budget is unchanged and the number of cached
state vectors halves; a state vector is the whole per-unit filter/wrap/mip table and a frame produces only a
handful, so 64 is ample. `S3D_DESCS_PER_FRAME` is derived from the macro (`S3D_DRAWS_PER_FRAME *
S3D_MAX_TEX * 2`), so it moved from 8192 to 16384. Pin: `test/unit/stage3d.ts`, "D3D12 gives the native
channel 16 texture units within the sampler-heap budget" (also asserts Metal is 16).

**Measured** (Windows x64 / D3D12) `ocean-m34`: before the fix the log carried `native sampler stage 1
unit 8 ... not applied` + `CreateGraphicsPipelineState failed: 0x80070057` and the surface was missing; after
the fix the pipeline-fail count is 0 and every self-check passes. The WebGL2 arm is unaffected (it always
had 16 units); `node tools/verify-web.cjs --only ocean-m34 --shots` still passes.

### 6.20 D3D12's `nativeNColor` initial value: native programs that draw straight to the back buffer lose the whole frame (stage 493, v0.4.474 -> v0.4.475)

**Defect**: `s3d_create` left `nativeNColor` at calloc's 0. The gate in `s3d_draw` is
`nativeProgNColor > nativeNColor` ("the program writes more colour attachments than are bound -> drop the draw"),
so every native program that writes **one** colour attachment and draws straight to the back buffer had every draw
dropped: `stage3d_d3d: native program writes 1 colour attachments but the target set binds 0; the draw is dropped`.
`s3d_native_set_targets` does have a branch that writes `nativeNColor = 1` when targeting the back buffer, but it
only runs once the app has called `setRenderToTargets` / `setRenderTargets`; an app that renders through
`AGALRenderer.setRenderToBackBuffer` (`asaot3d`'s `apps/nyc-m36`) never does, the field stays 0, and the **whole
city is missing -- the frame keeps only its clear colour**. The HUD still read `calls 0 tris 0` at 22 fps, so since
stage 477 this demo had been showing sky only on Windows. Metal and WebGL2 got the same init in stage 480 (§6.18);
D3D12 was assumed to be covered by the back-buffer branch, which only holds for programs that do set targets.

**Fix**: `vendor/stage3d_d3d.cc`'s `s3d_create` now sets `c->nativeNColor = 1;` after `colorMask*` (the back
buffer IS one colour attachment of the native channel). The gate's direction is unchanged -- binding more targets
than are written is legal (§6.15), writing more than are bound is not. Pin: `test/unit/native-shader.ts`'s
`native-shader/target-init` table now covers three arms (`stage3d_glue.mm`, `stage3d_webgl.cc`,
`stage3d_d3d.cc`, each checked inside its `s3d_create` body for `c->nativeNColor = 1;`).

**Measured** (Windows x64 / D3D12) `apps/nyc-m36` street view 15:30: before the fix the 20 s log was 5 010 001 B
(47 749 drop lines) and the `ASC_GPU_DUMP` frame 74 KB (sky and panel only); after it, log 1190 B, 0 drops, dump
7 706 454 B, the city draws. `node --test --test-name-pattern='native-shader/' test/unit/native-shader.ts` -> 5/5.
This is what unblocked the appearance pass recorded in `asaot3d/apps/nyc-m36/README.md`.

### 6.21 The WebGL2 native arm's clip-space Y negation: the whole 3D layer was mirrored (stage 494, v0.4.475 -> v0.4.476)

**Defect**: `asaot3d`'s `apps/nyc-m36` came out **vertically flipped in its web build** -- the entire 3D
layer upside down (buildings growing down from the top edge, sky at the bottom) while the Skia panel over it
(control panel, HUD text) stayed upright. The root cause is **an asymmetry between the two arms**, not a demo
drawing it wrong: every render target on this backend (including the back buffer Skia borrows as
`kTopLeft_GrSurfaceOrigin`, `skia_glue.cc`'s `sk_gl_draw_texture`) is laid out **top row first** (the
AS3 / Metal / D3D12 convention; GL's native layout is bottom row first), and that holds only because the AGAL
translator appends `gl_Position.y = -gl_Position.y` in the vertex stage (`src/runtime.ts`'s GLSL branch).
The native arm compiles the **author's** GLSL ES 3.00 -- written for the Metal / D3D12 arms, where NDC +Y
already is the top row -- and WebGL2 passes it through as written, without that negation, so it lands on GL's
bottom-first side. Two same-root side effects: `gl_FragCoord.y` ran the other way (nyc-m36's screen-space
reflection/shadow lookups sample at `gl_FragCoord.xy / uResolution`), and `gl_FrontFacing` needed the
separate `glFrontFace(nativeMode ? GL_CW : GL_CCW)` line of §6.11 item 3.

Evidence before the fix (`temp/web-shots/nyc-m36.png`): the light-blue band along the **top** of each window
pane in the facade texture (`CityTextures` paints the sky reflection at the top 30% from y0) landed at the
**bottom** of every pane. The same build's `ocean-m34` had been upside down all along too (an ocean scene is
nearly symmetric vertically, so the eye missed it; its self-checks are all symmetric numeric ranges).

**Fix** (`vendor/stage3d_webgl.cc`):

- New `s3d_flip_clip_y()` (inside `#ifdef ASC_USE_NATIVE_SHADER`): renames every standalone `main` identifier
  to `s3d_user_main` and appends
  `void main() { s3d_user_main(); gl_Position.y = -gl_Position.y; }`. GLSL ES has no string literals, so
  renaming standalone identifiers cannot hurt comments or macros, and renaming **all** of them keeps a local
  variable of that name consistent. A source with no `main` returns `NULL`, which
  `s3d_native_reflect` reports as a clear error (refused, not silent).
- `s3d_native_reflect` calls it right after `s3d_es3_source(vs, "vertex", ...)` and BEFORE compiling --
  `s3d_native_use` re-compiles `vertex_source` verbatim, so the text compiled, the text reflection scans
  and the text `getTranslatedSource` reports must be one and the same.
- `glFrontFace` goes back to `GL_CCW` for both arms: with the negation injected the native arm's winding is
  already the AGAL arm's, and the old `nativeMode ? GL_CW` would now cull every face the author calls front.
- **No** app-side compensation: the same shader source has to stay upright on Metal and D3D12.

**Acceptance** (`asaot3d`, all 31 web demos rebuilt with the new engine): `node tools/verify-web.cjs --shots`
-> **31/31 PASS**. nyc-m36's street view is upright (buildings up, road at the bottom, trees up); ocean-m34 is
upright again (sky on top, horizon and sunset reflection below) with its self-checks still green
(`water tag: 46.7% top side, 1.7% underside`, all PASS); shader-m30's orientation-sensitive assertions
(`the gradient follows vUV (right is brighter)`, centre `#804020`) still PASS; shader-m33's
`256x1024 atlas keeps both axes` still PASS (`gl_FragCoord.y` and the texel row index are both in GL window
coordinates, unaffected by the flip). Pin: new group `native-shader/webgl-orientation` in
`test/unit/native-shader.ts` (helper exists and stays inside the feature guard; the wrapper text is that
negation; `s3d_native_reflect` calls it before compiling the vertex shader; `glFrontFace` is `GL_CCW` and
no longer branches on `nativeMode`; `src/runtime.ts`'s AGAL line is still there -- plus three negative
self-tests). `node --test --test-name-pattern='native-shader/' test/unit/native-shader.ts` -> 6/6.

---

### 6.22 Four D3D12 hot-path fixes: `nyc-m36` (city) and `ocean-m34` (ocean) go from 14 / 28 fps to 50 / 60 fps (stage 495, v0.4.476 -> v0.4.477)

**Symptom**: on the Windows native build `apps/nyc-m36` and `apps/ocean-m34` could not reach 20 fps (`ASC_FRAME_STATS`:
nyc p50 about 35 ms, ocean p50 about 70 ms). Totals were measured first (`ASC_FRAME_STATS` / `ASC_S3D_STATS` /
`ASC_GPU_STATS`), then timers were added to a **copy** of the generated C (`temp/probe-<demo>/`, per-level `ASC_PROBE`
lines) to localise four independent D3D12 defects. All four are fixed in the engine; neither demo nor any generated AS3
changed.

| # | Defect | Measured cost (before) | Fix | After |
|---|---|---|---|---|
| 1 | `s3d_set_render_target` / `_at` called `s3d_batch_end(c, 1)` (close, submit, **wait for the GPU**) on every render-target switch | the ocean FFT runs 72 passes a frame, so every switch paid a GPU round trip: `simulate` 41-55 ms while the 72 passes themselves total 1-2 ms | do not submit here: `s3d_bind_target` already records the RT<->PSR transitions **in the same command list, in draw order**. Only paths that read/overwrite a resource from the CPU (readback, texture upload) retire a batch themselves | see #3: ocean `simulate` totals 4.8-8.0 ms |
| 2 | `s3d_native_use` ran `D3DReflect` on both stages plus `s3d_native_resolve` on every `useProgram` | 54-64 us per call (~53 meshes x 3 passes in the native channel) | reflection and layout are properties of the **compiled program**: a new `S3DNativeProg` hangs off `S3DProg::native`, the context points at it through `c->nr`; the `s3d_compile` fast path memoises the FNV hash by the caller-owned source pointers; `s3d_env` now caches misses too (the CRT walks the whole environment block per `getenv`) | useProgram 0.0 us (`PROBE9` `use=0.0 lay=4.0 us`) |
| 3 | `generateMipmaps` ran on the CPU: one readback plus one blocking submit PER LEVEL | 8 chains of 256x256 RGBA16F per frame on the ocean, **23-33 ms a frame** | colour render targets build their mip chain on the GPU: `s3d_blit_ensure` (own root signature: one SRV table plus a static linear sampler; one PSO per target format; a private RTV heap, one descriptor per level) plus `s3d_generate_mips_gpu` (a fullscreen triangle per level sampling the level above with a bilinear filter = a 2x2 box filter), the whole chain in **one** submit and one wait. Upload-only textures, cubes and depth keep the CPU path | ocean mips 23-33 -> 3-8 ms; whole frame p50 = 17 ms (vsync cap, 60 fps), self-checks 10/10 PASS |
| 4 | every draw **re-de-interleaved every bound vertex stream into `double` and uploaded it again** (`Context3D_submit_ex`) | about 62k attribute values per draw (0.14 ms per call, 53 meshes x 3 passes = about 22 ms a frame) | a new seam `s3d_bind_vertex_words`: the backend caches the **de-interleaved GPU copy** per `(VertexBuffer3D identity, binding signature, uploadSerial)` (`S3D_VBC_SLOTS` 2048 slots with 16-step linear probing; a replaced resource is `s3d_defer_release`d and follows the `s3d_stamp_uploads` submit/fence bookkeeping); `VertexBuffer3D.uploadSerial` is bumped when `uploadFromVector` / `uploadFromByteArray` actually wrote words. The emitter no longer generates the de-interleave loop (one call per stream) | 0.010-0.013 ms per bind; `opaque` pass 10.1 -> 3.9 ms, `refl` 11.8 -> 5.5 ms; `PROBE5` 195 -> 65-70 us per mesh |

**Why not a direct-mapped cache**: the first version was 1024 slots direct-mapped. `ASC_VBC_STATS` (a temporary
diagnostic, removed again) measured an 80% hit rate: nyc has about 400 live streams and home-slot collisions made 20% of
the binds re-upload every frame (4.7 GB copied in 10 s). Linear probing with 2048 slots gives 93.7%; the remaining
misses are the dynamic meshes whose contents really change every frame (traffic / crowd).

**A new serial for the same binding must rewrite the slot in place** (otherwise the table grows per frame): the
first version treated "same key, same binding, new serial" (a stream the app re-uploads every frame) as a miss and
inserted it into an empty slot, so every dynamic stream created a new slot and a new committed buffer every frame
and never released the old one -- `ASC_FRAME_STATS` rss 1424 -> 2108 -> 2772 MB in 30 s (~546 own slots per
512-frame window). Now "same key, same binding" means the same slot: equal serial is a hit, a changed serial rewrites
the slot in place (allocating a fresh buffer and `s3d_defer_release`ing the old one while the previous batch can
still read it). Re-measured over 150 s: rss 647 -> 829 MB, converging to the GC heap's own slow growth (the heap
itself settles around 360 MB live, an existing app-side drift unrelated to this cache).

**Acceptance**: `ASC_FRAME_STATS`: nyc-m36 p50 = 18-20 ms (50-55 fps, HUD reads 51.4 fps; `opaque` 3.8-4.0 ms,
`shadow` 4.7-6.6 ms, `refl` 5.5 ms, traffic 2.6 + crowd 1.7), ocean-m34 p50 = 17 ms / p99 = 18-20 ms (vsync cap,
60 fps; `s3d_stats` reports 460+ fps including warm-up), ocean self-checks 10/10 PASS; a nyc-m36 frame read back with
`ASC_GPU_DUMP` matches the pre-fix picture (panel, street, reflections, pedestrians, traffic all present). Seam parity:
WebGL2 and Metal implement `s3d_bind_vertex_words` too (same per-draw de-interleave + upload, just no `double` round
trip); a fresh `tools/build-web.cjs --only nyc-m36` build passes `verify-web.cjs`. Pin: new group
`stage3d/perf-hot-paths` in `test/unit/stage3d.ts`.

### 6.23 D3D12 hot paths, round two: index cache, render-override depth cache, seam uniform plan cache (stage 496, v0.4.477 -> v0.4.478)

After round one the **median** frame of `nyc-m36` reached 17-19 ms, but `ASC_FRAME_STATS` still reported p95 32-33 ms,
p99 36-40 ms and 110-130 frames over 17 ms per 512-frame window -- not yet a steady 60. A **copy** of the generated C
with a QPC clock (`as_now_ms()` is `FILETIME/10000` on MSVC/x86, quantised to 1 ms) located three more defects, all
fixed in the engine:

| # | Defect | Measured cost (before) | Fix | After |
|---|---|---|---|---|
| 1 | `s3d_set_render_target` freed and recreated the depth/stencil target whenever **(w,h) changed** | `setRT` inside `CityShadow.render` cost **3.2-4.0 ms a frame** (the 2048x2048 shadow target and the 693x411 reflection target alternate twice per frame) | cache per (w,h): `S3D_RT_DEPTH_SLOTS 4` + `rtDepths[]` / `rtDepthSize[][]` / `nRtDepths`, a hit swaps the pointer; when the cache is full the slot of the currently bound depth target is recycled; `s3d_destroy` frees every entry | `setRT = 0.00 ms` (PROBE7b / PROBE7r) |
| 2 | every draw copied the whole index array into a pooled upload buffer (`s3d_upload_index`) and scanned it for `maxIndex` unconditionally (only the `ASC_S3D_DUMP` print uses it) | 0.010-0.023 ms per call x ~125 draws | a new seam `s3d_bind_index_words(ctx, key, serial, data, numIndices)` caching by (IndexBuffer3D identity, index count) + `IndexBuffer3D.uploadSerial` (`S3D_IBC_SLOTS 512`, same rules as the vertex-stream cache: same serial = rebind, changed serial rewrites the slot, defer-release while a previous batch may still read it); the max scan now sits under `if (s3d_env("ASC_S3D_DUMP"))`; the WebGL2 / Metal arms implement the seam too | index upload `0.000 ms / call` (PROBE8) |
| 3 | the AS side `NativeShaderRenderer` resolved every auto/author uniform **by name** on every draw: five `AUTO_UNIFORMS.indexOf` scans, a `for..in material.uniforms`, four reflection lookups per entry, and `cameraPosition` allocated an `[x,y,z]` array plus a `Vector.<Number>` per mesh | `auto` 7-8 us per call, `auth` 22 us per call (53 meshes a frame); base `render` (53 draws) 2.45 ms, reflection 4.3-4.7 ms | a per-material **draw plan** (`_buildPlan` / `_planFor`, rebuilt when the `material.uniforms` object identity or `material.version` changes): names, reflected shape (`UK_SAMPLER/INTS/MAT4/FLOATS/VEC/MISSING`) and box references in parallel arrays; a shared 3-element scratch vector for `cameraPosition`; the plan lives at `entry.plan` | `auto` 2 us per call, `auth` 16-19 us per call; base `render` 2.45 -> **1.8 ms**, reflection 4.3 -> **3.9-4.1 ms** |

The plan cache **contract** (documented above `_buildPlan`): the **key set** of `material.uniforms` must not change in
place; assign a new object or bump `material.version` and `_planFor` rebuilds. Mutating a key's `.value` every frame
needs nothing.

**What is left (not solved, recorded as is)**: dynamic geometry. `PROBE7v`: 60 `VertexBuffer3D_uploadFromVector` calls
a frame, 2.4-2.5 million vertices, **2.9-3.1 ms** (double->float copy); the D3D12 vertex-stream cache then rewrites
those per-frame streams in place (allocating a fresh committed upload buffer while the fence has not completed).
`CityShadow._drawCasters` 1.0-5.5 ms swinging with fence timing; traffic 2.5-2.8 ms, crowd 1.5-1.7 ms; reflection
3.9-4.1 ms. One attempt was made and **reverted**: rotating 2-3 upload-buffer slots per dynamic stream to avoid the
per-frame allocation ended in `DEVICE_HUNG (0x887a0006)` after 4-5 s with 3 frames in flight; 3500+ rewrites all
satisfied the fence invariant (`fence <= done`, `pending == 0`) and the root cause is still unknown. The single-slot
logic is restored and the question is logged under the leftovers in `TODO.md`.

**Acceptance**: rebuilt `nyc-m36`, `ASC_FRAME_STATS` over 25-40 s (several windows): p50 = 17.0 ms, p95 = 32 ms,
p99 = 36 ms, over17ms = **74-94 / 512** (111-130 before; the same binary itself varies 74-130 between runs, so a single
number is not a baseline). Rebuilt `ocean-m34`: 10/10 self-checks PASS, p50 = 17 / p95 = 18 / p99 = 19-22 ms,
rss 266-267 MB. Seam parity holds (`s3d_bind_index_words` in d3d / Metal / WebGL2); `node --test --test-name-pattern='stage3d/'` 30/30;
pins: `stage3d/perf-hot-paths` in `test/unit/stage3d.ts` gains five index-cache pins plus one for the depth cache.

### 6.24 E6 instancing (per-stream step rate) + D3D12 content-keyed stage compile cache (stage 497, v0.4.478 -> v0.4.479)

#### 6.24.1 Per-stream step rate: `s3d_set_vertex_divisor`

The largest leftover from the previous round was the **per-frame re-upload of dynamic geometry** (`nyc-m36`'s
`Traffic` / `Crowd`: 2100 cars + 1260 pedestrians wrote ~480k box corners into `Vector.<Number>` every frame and sent
them through `VertexBuffer3D.uploadFromVector`). First question: is buffer creation the cost? A temporary probe
(`ASC_S3D_VBCTIME`, removed again) timed `CreateCommittedResource+Map` and `memcpy` separately inside
`s3d_bind_vertex_words`: steady state was **4.4-4.6 ms per 1200 binds, `memcpy` 4.3-4.5 ms, creation 0.00 ms** (only
an early first-use spike). So the data volume itself had to go down -- that is not something a rotating upload-buffer
ring can fix (and the 2-3 slot ring that hit `DEVICE_HUNG` last round stays abandoned). Instancing it is: the geometry
becomes one constant unit box repeated on the GPU, and each frame only the **per-instance transform row** is uploaded.

The instance **count** plumbing already existed (`drawTrianglesInstanced` -> `s3d_set_instance_count` ->
`DrawIndexedInstanced` / `instanceCount:` / `glDrawElementsInstanced`); only the **input step rate** (per vertex vs
per instance) was missing:

| Arm | Change |
|---|---|
| shared seam | new `void s3d_set_vertex_divisor(void* ctx, int stream, int divisor)` in all three arms (0 = per vertex, > 0 = per instance; normalised to 0/1) |
| D3D12 | `S3DStream.divisor`; `s3d_select_pso` folds the instanced-stream mask into the PSO key (an appended `dv%02x` suffix -- `streamSig`'s 24 bits are full); the input layout writes `D3D12_INPUT_CLASSIFICATION_PER_INSTANCE_DATA` + `InstanceDataStepRate = 1` for a stream with a divisor |
| Metal | `S3DStream.divisor`; vertex descriptor `MTLVertexStepFunctionPerInstance`; `s3d_set_vertex_divisor` calls `s3d_clear_variants` when the step signature CHANGES (Metal bakes the descriptor into the pipeline; the variant key only covers blend/mask/format), and is a no-op on a repeat value |
| WebGL2 | `S3DContext.divisor[S3D_MAX_ATTR]`; `glVertexAttribDivisor(i, divisor)` in the stream loop of `s3d_draw` (VAO state, re-set every draw) |
| AS tables | `Context3DNative.setVertexDivisor(index, divisor)` (stream index = the `setVertexBufferAt` slot = reflected location); `Context3DNative.drawTrianglesInstanced(program, ibo, firstIndex = 0, numTriangles = -1, numInstances = 1)` -- the same `Context3D_submit_ex` path as `drawTriangles`, only `numInstances` instead of the hard-coded 1 |

**Seam side (asaot3d `NativeShaderRenderer.as` + `BufferAttribute.divisor`)**: `BufferAttribute` gains
`public var divisor:int = 0` (three.js's InstancedBufferAttribute / `meshPerAttribute`); a `divisor > 0` attribute is
bound per-instance and its `count` becomes the draw's instance count, so `_drawShaderMaterial` calls
`drawTrianglesInstanced` when the geometry carries one. `_bindAttributes` looks a name that is not in `ALIASES` up in
the geometry FIRST and only then falls back to declaration order -- otherwise an `iXform` at location 3 is read as
`color`, stays unbound, and every instance collapses onto the origin. The step-rate transition table `_divState` is
**static**: the divisor is GPU-context state and one context feeds three renderers (base / shadow / reflection); a
per-renderer table would miss the 1 another pass left behind. `setVertexDivisor` is only called when a stream's class
actually changes (function value held in a field, no dynamic lookup).

**Demo side (nyc-m36)**: `DynMesh` is now an instanced box batch (public API `reset / box / boxAt / commit` and the slot
semantics unchanged -- `Traffic.as` / `Crowd.as` did not move a line): a 24-vertex unit box plus, per frame, one
`iXform = (cx, cy, cz, yaw)` and one `iSize = (sx, sy, sz, 0)` row per instance; `commit()` zeroes `iSize` for slots
nobody wrote (zero-area box, the old degenerate rule). New vertex stage `CityNative.VS_INSTANCED` (`layout(location =
3/4)` read the two instance streams, scale by `iSize`, rotate by yaw, translate, then the usual model/view path); the
fragment stage is **identical** to `CityNative.FS`, so shading, fog and shadows need no variant.
`CityNativeSet.mirror(std, instanced)` picks the VS; `CityNative.addTree` decides on the geometry carrying `iXform`.

**Measured (nyc-m36, D3D12 on this host, `ASC_FRAME_STATS` over several windows)**:

| Metric | Before (v0.4.478) | After (v0.4.479) |
|---|---|---|
| FRAME p50 / p95 / p99 | 17 / **32** / 36 ms | 17 / **17-18** / 20-25 ms |
| over17ms (per 512-frame window) | 74-94 | **24-25** |
| GC objects (30 s run) | 1.96 M -> 2.93 M | 1.24 M -> 1.29 M -> 1.63 M |
| startup to first shadow / reflection / frame 12 | 0.64 / 3.29 / 3.43 s | 1.14 / 1.54 / 1.69 s (see 6.24.2) |

The frames still over 17 ms are mostly GC slices (`gcmax` 21-42 ms in a single frame).

#### 6.24.2 D3D12 content-keyed stage compile cache (startup 2.6 s -> ~0.4 s)

Re-timing the startup after instancing showed a steady 2.6 s stall between the first shadow frame and the reflection
setup. A temporary probe (removed) timed `D3DCompile` inside `s3d_compile_stage`: **47 identical `ps_5_1` compiles of
one 10.9 KB fragment text at ~55 ms each**. The cause: `s3d_compile`'s cache is keyed on the caller's program
IDENTITY (`key` + source pointers), while the native channel owns one `NativeProgram3D` per `ShaderMaterial` and one
renderer per pass -- so the same HLSL was compiled again for every material.

fxc output depends only on (source text, entry, profile), so the D3D12 context now carries a **content-keyed** stage
cache: `S3D_STAGE_CACHE 32` + `stageCache[]`, keyed by an FNV-1a of the text plus a vs/ps tag; a hit returns BEFORE
`D3DCompile` (`hit->AddRef()`), a miss stores the blob with `blob->AddRef()`. The cache holds one reference and every
program holds its own (released by `s3d_prog_release`), so evicting a program slot can never free a blob another
program still uses; `s3d_destroy` releases the entries. The mip blit pair is compiled once per context and owned by it,
so those two call sites pass a `NULL` context and bypass the cache.

Measured: `[CityShadow]` 0.64 -> 1.14 s (including the first compile of every distinct stage), `[CityReflection]`
3.78 -> 1.54 s, frame 12 3.97 -> 1.69 s. First-window `max` dropped from 2947 ms to ~700 ms (the remaining cost is one
compile per distinct text).

#### 6.24.3 Verification and what is not done

- `nyc-m36` rebuilt and re-measured: table above; `ASC_GPU_DUMP` read-back of the same camera (`temp/inst-street.bmp`)
  shows cars / pedestrians / reflections where they were before.
- `ocean-m34` rebuilt: self-test **10/10 PASS**.
- Units: `node --test --test-name-pattern='stage3d/'` -> **32/32** (new groups `stage3d/instancing` (5 pins) and
  `stage3d/stage-compile-cache` (4 pins)); `node --test test/unit/native-shader.ts` -> 6/6.
- Not done / not verified: the divisor accepts only 0/1 (D3D12 FL11_0 allows only 1 for per-instance data); the
  **Metal and WebGL2 arms are source-aligned only -- not run on this host** (Windows, no macOS toolchain, no emsdk);
  `iXform`/`iSize` take two vec4 streams, and streams 0..3 of the eight are now in use.

---

---

### 6.25 GPU compute channel (M43 / stage 499, v0.4.480 -> v0.4.481)

The design lives in `asaot3d/docs/gpu-compute-design.md` (landed in §49); what shipped is recorded in
`asaot3d/three-api-design.md` §50. This section covers the **compiler side and the three arms**, plus the three hard
rules this round measured.

#### 6.25.1 Cross-compile (M1, `vendor/shader_compiler.{h,cc}`)

- New kinds `ASC_SHADER_KIND_STORAGE_IMAGE 5` / `ASC_SHADER_KIND_STORAGE_BUFFER 6`; new struct
  `asc_shader_compute_program { compute_source, bindings, binding_count, local_size[3], error }`; new entry points
  `asc_shader_translate_compute(cs, target, out)` / `asc_shader_compute_free(p)`.
- One `TShader` (`EShLangCompute`) -> glslang -> SPIRV-Cross HLSL `cs_5_1` / MSL `kernel`; the reflection's
  `stage` is **2**; the entry is renamed `main` -> `compute_main`; `local_size[3]` comes from the SPIR-V
  `OpExecutionMode LocalSize`.
- **Every storage image becomes a UAV** (`SPVC_COMPILER_OPTION_HLSL_NONWRITABLE_UAV_TEXTURE_AS_SRV` stays FALSE):
  a `readonly image2D` is a `RWTexture2D` in HLSL too, or the binding type disagrees with the SPIR-V decoration.
- HLSL compute registers are re-pinned per resource from `SpvDecorationBinding` (`register(u0, space0)` /
  `register(t0, space0)`); a `sampler2D` in compute is refused at translate time
  (`texture sampling is not supported in a compute shader`, with the binding's name).
- Standalone C test `temp/shc-compute/{main.c,run.cjs}` -> **24/24 PASS** (HLSL/MSL text, `numthreads`,
  the register table, `compute_main`, `local_size`, error paths).

#### 6.25.2 AS3 surface + C seam (M2, `src/{runtime,symbols,emit}.ts`)

- `Context3DNative` (inside `--features native-shader`, **not** on `Context3D`): static `isComputeSupported()`,
  `uploadComputeProgram(source):NativeProgram3D`, `bindStorageTexture(program, name, texture)`,
  `bindStorageBuffer(program, name, data:ByteArray)`, `dispatch(program, gx, gy, gz = 1)`; `NativeProgram3D` gains
  `translatedCompute / isCompute / localSizeX|Y|Z`; uniforms keep the reflected-name path (stage = 2).
- Six seam symbols: `s3d_compute_available / use / uniform / bind_storage_texture / bind_storage_buffer / dispatch`,
  with `as_s3d_compute_*` wrappers in `runtime.ts` (linkable no-ops when `ASC_RENDER_STAGE3D` is off).
- `as_shader_ensure_compute` is the one place that makes a compute program live: `bindStorageTexture`,
  `bindStorageBuffer`, `dispatch` and `setUniform(stage 2)` all call it first. `s3d_compute_use` clears the
  previous program's bindings only on a real program CHANGE, and the use happens before the binding is recorded.
- A compute program is never a graphics program: `useProgram` throws `ArgumentError 2004`
  (`a compute program is bound by dispatch(program, ...), not useProgram`), `drawTriangles` / `drawTrianglesInstanced`
  throw `2004: a compute program cannot be drawn`, `bindTexture` throws `a compute program has no samplers`;
  an unknown storage name is `2008`, a negative group count is `2004`, and an unbound slot names the u/t slot and the
  variable.
- **Three GLSL ES 3.00 rules (R137 / R138, measured)**: (1) a compute source must declare `precision highp float;` AND
  `precision highp image2D;` (glslang: `'sampler/image' : type requires declaration of default precision qualifier`);
  (2) a `layout(rgba32f)` image must be `readonly` or `writeonly`
  (`'rgba32f' : format requires readonly or writeonly memory qualifier`); (3) a **read-write image is only legal as
  `r32f` / `r32i` / `r32ui`** (ESSL 3.00 §4.10) -- omitting both qualifier and format is refused too
  (`image variables not declared 'writeonly' and without a format layout qualifier : not supported with this profile: es`).
- A default build emits no compute body at all (all of it sits inside `#if ASC_HAS_NATIVE_SHADER`); the WebGL2 target
  refuses at translate time with `WebGL2 has no compute stage` and never links the native-only
  `asc_shader_translate_compute`.

#### 6.25.3 The three arms (M3 / M4, `vendor/stage3d_*.{cc,mm}`)

| Arm | Status | Notes |
|---|---|---|
| D3D12 | **verified on hardware** | `cs_5_1` (the shim emits `register(u0, space0)`; fxc rejects `space` for 5.0 with X3721); dedicated compute root signature (CBV b0 + UAV table u0..u3 + SRV table t0..t3); 16-entry PSO LRU (key + content hash); a dispatch is recorded in its own batch, bound storage images transition `UNORDERED_ACCESS` <-> `PIXEL_SHADER_RESOURCE`, `$Globals` reuses the fragment CB ring; **every descriptor-table slot must carry a valid view** (unused UAV slots get a 1x1 `rgba32f` `uavDummy`, unused buffer slots the always-zero 256 B buffer -- a NULL view removes the device, R135); `c->nr` is shared with the graphics path, so `s3d_compute_use` restores it on every use and `s3d_compute_uniform` resolves the reflection from `computeLive` (R136) |
| Metal | compiles, **runtime not run** | `newLibraryWithSource` + `compute_main` + `newComputePipelineStateWithFunction`; non-depth texture usage gains `MTLTextureUsageShaderWrite`; a `computeCommandEncoder` in the same command buffer, 32 slots via `setBytes:/setBuffer:/setTexture:`, then `dispatchThreadgroups:threadsPerThreadgroup:`; the cache-key fields `S3DComputeProg.key` / `S3DContext.cprogKey` are `const void*` (same type as the D3D12 arm, fixed in stage 507) |
| WebGL2 | explicit refusal (**web build actually run**, see 6.25.5) | all six symbols present; `s3d_compute_available` is always 0; the rest return 0 and write `WebGL2 has no compute stage`; no transform-feedback fake; also needs an `asc_shader_compute_free` stub (stage 501) |

**Not verified**: the Metal arm is verified only up to **compiling** (`clang++` compiles `vendor/stage3d_glue.mm` on macOS); its runtime is not claimed to pass. Stage 499's "no macOS toolchain on this host" did not hold: this is macOS
and `clang++` always compiled that file -- precisely because it was not compiled then, `key` / `cprogKey` were typed `void*` while being assigned a
`const char*`, a C++ error that survived until stage 506 and broke every macOS build that touched Stage3D (fixed in stage 507; two pins added to
`native-shader/compute` in `test/unit/native-shader.ts`).
The earlier "no emsdk" note for the WebGL2 arm was also wrong: the SDK is at
`build-tools/skia-src/third_party/externals/emsdk` (3.1.44), and on 2026-12-28 all 31 web pages were built with it
and verified in headless Chrome (6.25.5).

#### 6.25.4 Verification and pins

- `asaot3d/apps/compute-m43/` (D3D12, real hardware) **A0-E8 all PASS**: capability / upload (`localSize 4x4x1`) /
  `imageStore` read-back / an `r32f` read-write chain (including write-then-read inside one dispatch) / a read-only
  storage buffer / graphics<->compute handoff both ways / 8 refusal paths (including the `rgba32f` read-write upload).
- `asaot3d/apps/ocean-m34` (M5): the whole 16-stage FFT butterfly chain can run on compute (**C key, opt-in, default
  stays the render pass**); the A/B against the render-pass chain is texel-identical (`max = 0.00e+0`); self-test
  **11/11 PASS**.
- Units: new group `native-shader/compute` in `test/unit/native-shader.ts` (shim kinds / compute entry /
  `local_size[3]`, the AS3 surface and six seam symbols, the gate, the three "a compute program is not a graphics
  program" refusals, all three arms carrying the symbols, `cs_5_1`, `uavDummy`, the WebGL2 refusal text) ->
  `node --test --test-name-pattern='native-shader/' test/unit/native-shader.ts` **7/7**.

#### 6.25.5 The WebGL2 arm was missing a link symbol (stage 501, v0.4.482 -> v0.4.483)

Rebuilding asaot3d's whole web gallery with emcc 3.1.44 from
`build-tools/skia-src/third_party/externals/emsdk` failed to link on the very first demo:
`wasm-ld: error: ... undefined symbol: asc_shader_compute_free`.

The emitted compute-upload body calls `asc_shader_compute_free(&sp)` on **both** return paths, and that function --
like `asc_shader_translate_compute` -- only exists in `vendor/shader_compiler.cc` (the native arm's
cross-compiler), which a wasm link does not carry. The translate side was already handled by the runtime
(`as_shader_translate_compute_program` refuses under `#ifdef ASC_S3D_GLSL`), but the free was unconditional, so
**every** web build with `features: native-shader` (= every demo) failed to link while D3D12 / Metal kept working --
nobody noticed.

Fix: `vendor/stage3d_webgl.cc` defines `asc_shader_compute_free` next to `asc_shader_program_free` (frees
`compute_source` / binding names / bindings and zeroes the struct; it always receives a zeroed struct because this
arm never produces a `compute_source`). `asc_shader_translate_compute` is deliberately NOT defined (the runtime
refuses compute; the wasm link carries no cross-compiler). Two structure pins were added to the
`native-shader/compute` group in `test/unit/native-shader.ts`: the web arm must define `asc_shader_compute_free`
and must not define `int asc_shader_translate_compute(`.

Acceptance (D3D12 host + emcc 3.1.44, 2026-12-28): all 31 asaot3d web demos build (31/31, 296.73 MB) and
`node tools/verify-web.cjs --shots` reports 31/31 PASS. The same round also found and fixed
`ShaderMaterial.setUniformValue` not invalidating the native draw plan when a key is added after the first draw
(`asaot3d/three-api-design.md` 53.8, D299) -- which broke `apps/shader-m33` check A (r=5 g=5) on D3D12 too.

#### 6.25.6 The WebGL2 loose-uniform table 32 -> 64 (stage 501)

In the same web sweep the `nyc-m36` page *looked* fine (the old `verify-web` sampled only the first 12 + last 6 stdout
lines and the demo's own FAIL lines -- the 92 exceptions in its 1224 lines never landed in that window), yet it was
throwing on every frame:

```
Stage3DApp frame error: Context3DNative.setUniform: the backend refused 'toneMappingExposure' (stage 1, slot 34):
  native uniform slot 34 is outside this seam's 0..31 range
```

One material drawn by `CityProbe.renderFace` (a full `AGALRenderer.render()`, 55 native materials per frame) declares
35 loose fragment uniforms (tone mapping + shadow + probe + fog ...); the web reflection numbers uniforms sequentially
per (kind, stage), so `toneMappingExposure` landed on slot 34, past `S3D_MAX_NATIVE_UNIFORM 32` -> `setUniform` threw,
the frame aborted before any draw and the page showed only the sky and the HUD (`calls 0 tris 0`). D3D12 was fine:
its table is `S3D_MAX_NRV 64`.

Fix: `vendor/stage3d_webgl.cc` raises `S3D_MAX_NATIVE_UNIFORM` 32 -> 64 (GL addresses uniforms by name, so the table
is only our capacity: 2*64*256 B = 32 KB per context). The `native-shader/uniform-limits` group now pins web = 64 and
D3D `S3D_MAX_NRV` = 64. `asaot3d/tools/verify-web.cjs` also gained a verdict rule: a page whose stdout carries
`Stage3DApp frame error` may no longer sit in the PASS column.

**Not fixed (Metal)**: `stage3d_glue.mm` caps the fragment stage at 31 (loose uniforms share Metal's 31-entry buffer
table with the vertex streams), so a 35-uniform material would be refused there too. That needs the loose uniforms
moved into one constant/argument buffer; there is no macOS toolchain on this host, so it is recorded as a known
limitation rather than changed blind. **(Stage 509 fixed exactly that on macOS/Metal: the loose uniforms are packed
into one constant buffer in `shader_compiler.cc` and bound at buffer(0); see 6.30.)**

#### 6.25.7 Loose-uniform tables raised to 128 on D3D12/WebGL2, and Stage3D/native render-target channel detachment (v0.4.501-v0.4.502, batch 38)

Batch 38's two-cascade PCSS plus height-map distant shade pushed the deferred lighting fragment shader to **66 `$Globals` variables /
84 layout slots**, past the 64-slot tables on D3D12 (`S3D_MAX_NVAR`/`S3D_MAX_NRV`) and WebGL2 (`S3D_MAX_NATIVE_UNIFORM`). D3D12 printed one
warning and truncated `nvar`, silently dropping tail uniforms (shadow matrices/toggles).

1. **Capacity (v0.4.501)**: D3D12 `S3D_MAX_NVAR`/`S3D_MAX_NRV` 64 -> 128 with `varIdx` widened from `signed char` to `short` (indices 64..127),
   WebGL2 `S3D_MAX_NATIVE_UNIFORM` 64 -> 128 (`2*128*256 B = 64 KB` per context). **Metal remains at 64** (coupled to the prebuilt
   `pack_msl_loose_uniforms` table in `shader_compiler`). Per-uniform payload stays 256 bytes (`setUniformFloats/Ints` still max 64 words per call).
2. **Render-target channel detachment (v0.4.502)**: native draws and clears on all three backends preferred binding the previous
   `nativeColors` / `nativeTarget` / `nativeColor` (and `nativeDepth`) set, while Stage3D `setRenderToTexture` / `setRenderToBackBuffer`
   only updated Stage3D slots. Switching back to a Stage3D render target and drawing native meshes could therefore write into the stale
   native target set. Now the last explicit RT switch wins: Stage3D `s3d_set_render_target` / `_at` first detaches the native target set and
   sets `nativeNColor = rtCount > 0 ? rtCount : 1` so multi-output native programs bound to Stage3D MRT slots pass the attachment-count check;
   D3D12 `s3d_native_set_targets_mip` calls `s3d_set_render_target` **before** writing native fields (the `n==0` end state keeps `nativeColors` all NULL, `nativeNColor=1`).
3. **Verification**: `native-shader` 12/12 and `stage3d` 35/35 unit groups pass (including new `native-shader/stage3d-target-detach` and the
   updated `varIdx` `short` pin). `probes/nyc-shadow` gained a cross-channel runtime assertion (draw to an unrelated native target via
   `setRenderTargets`, then run the cascade Stage3D pass and read back map0/map1); D3D12 and WebGL2 both pass **30/30**, with `nyc-deferred`
   (22/22) and `nyc-post` (21/21) green on both backends.

#### 6.25.7 The WebGL2 program pool 16 -> 128 (stage 502)

The first fps measurement after the web sweep was green: `nyc-m36` ran at **2.7 fps** on the web (59.6 fps on
D3D12 native), while every simple demo (rotating-cube, scene-m20, ocean-m34 ...) held 60 fps -- so not "wasm is
slow", but one path of this one scene. Toggling shadows / reflection / HUD+minimap changed nothing, so not one
pass either. A CDP CPU profile put 65% in `getShaderParameter` and 18% in `getProgramParameter` (with
`shaderSource` / `getActiveUniform` / `deleteProgram` also listed) => shaders were being compiled every frame.
Counting the GL calls: 1754 `glCreateProgram` / 3508 `glCompileShader` in ~5 s against 1960 draws.

Root cause: `S3D_MAX_PROGRAMS` was still **16** on WebGL2 and Metal (D3D12 had 96 since the 2026-11-14 bug;
nyc has grown from 31 native materials to 39 mirrored + 55 native = **94** live programs). An LRU smaller than
the live set does not degrade, it thrashes: a cyclic walk over N > cap always evicts the entry the walk is
about to reuse, so every draw re-links.

Fix: `S3D_MAX_PROGRAMS` 16 -> **128** in `stage3d_webgl.cc` and `stage3d_glue.mm` (~270 KB per context).
Measured: the same page holds **60.3 fps** (rAF-capped), 134 `glCreateProgram` in the whole run
(`glCompileShader` 3508 -> 268). The `stage3d/program-cache` pin moved from `#define S3D_MAX_PROGRAMS 16` to
">= 96" for all three arms. **Metal is aligned in source only -- not verifiable on this host.**
**(Stage 509 measured apps/nyc-m36 on macOS/Metal: 138 live programs, so 128 still thrashed; the Metal pool is now
512 -- see 6.30.)**

(Stage 510 measured the web build on real GPU Chrome: after the island batches the live set also passed 128 and
the page fell back to 1.8 fps with 2864 `glLinkProgram` calls in ~10 s, so the WebGL2 pool is 512 too -- see 6.31.)

#### 6.25.8 The WebGL2 stream / index cache (stage 502)

After the pool fix: 2.7 -> **36.9 fps**; the frame was still CPU bound (~27 ms, profile saturated). With debug
names (`c-flags: ["-g"]` through `--manifest` -- `--air-app` rewrites build.json and drops a hand edit):
`__memcpy` 36% inside `s3d_bind_vertex_words` and `glBufferData` 12.3%, stack `Context3DNative_drawTriangles →
Context3D_submit_ex → s3d_bind_vertex_words → __memcpy`; 141817 `glBufferData` in ~10 s (~384 per frame).
The seam said so itself: "no caching on this arm" -- every draw de-interleaved into a malloc'd float array
and re-uploaded it; the D3D12 arm has carried `S3D_VBC_SLOTS 2048` + `S3D_IBC_SLOTS 512` since its VB cache.

Fix: the D3D12 key semantics (buffer pointer + content serial + binding signature) ported to GL -- `S3DWebVbc` /
`S3DWebIbc` tables (2048 / 512, 16-slot linear probe, never evicting; a full window falls back to the old
per-draw upload), a hit only repoints `c->vbo[stream]` / `c->ibo`, a new serial re-uploads into the same GL
buffer, and the uncached path uses its own `vboScratch[]` / `iboScratch` buffers (it used to write
`c->vbo[stream]`, which would now overwrite a buffer a cache hit points at). No fence bookkeeping: GL commands
are ordered and rewriting an in-flight buffer with glBufferData is what the old path already did every frame.

Measured: nyc-m36 web **60.2 fps** (worst gap 17 ms), `glBufferData` 141817 -> 7882; `endtime-m37` 33 -> 60 fps;
eight more sampled demos all 60 fps; full web rebuild 31/31, `verify-web` 31/31 PASS, 10 native demos OK.
New unit group `stage3d/webgl-stream-cache` (7 pins). **The Metal arm is still `(void)key; (void)serial;
// no caching on this arm`** (no macOS toolchain here -- not changed blind) and is pinned as a known gap.
**(Stage 509 ported the same cache to Metal -- `S3DVBCEntry`/`S3DIBCEntry` with `fromCache` ownership flags; the pin
now asserts the Metal cache exists, see 6.30.)**

#### 6.26 The D3D12 per-frame constant-region budget 512 -> 1024 (stage 503, v0.4.484 -> v0.4.485)

`S3D_DRAWS_PER_FRAME` (512) is not only the descriptor arena size: it is also the **per-frame budget of
`s3d_upload_constants` regions**. One upload takes one region, the vertex and fragment stages count
separately, and a 3D scene is drawn once in the main pass, again in the planar reflection and once more for
the shadow frustum. `nyc-m36` still fit at batch 18 (57 static meshes / 58 native materials); after batch 19
it has **86 static meshes / 79 native materials**, a frame needs more than 512 uploads and the seam prints
`stage3d_d3d: constant regions exhausted (512 uploads in one frame) -- reusing the first region; the draws
after this one may read stale constants`: from there on every draw binds region 0 and reads a stale
matrix/colour. An 80-mesh scene drawn in two passes is the normal case, not an outlier, so the budget was
too small.

Fix: `S3D_DRAWS_PER_FRAME` **512 -> 1024** in `stage3d_d3d.cc`. `S3D_CB_BYTES` follows: 4096 x 1024 = 4 MB
(per stage per frame slot; 3 slots x 2 stages = 24 MB per context, was 12 MB); `S3D_DESCS_PER_FRAME`
16384 -> 32768 (SRV heap ~3 MB over 3 slots). **Metal and WebGL2 are unaffected**: Metal copies constants
inline with `setVertexBytes` and GL uploads take effect immediately, so neither has a per-frame region count.

Measured: `nyc-m36` (batch 19) no longer logs `constant regions exhausted`; one frame p50 17 ms / p95 18 ms /
over17ms 45-52 per 512-frame window. New pin in `test/unit/stage3d.ts` ("the per-frame constant-region
budget fits an 80-mesh city in two passes", `S3D_DRAWS_PER_FRAME=1024`); the `stage3d/` unit group is 104/104.

#### 6.27 D3D12 whole-island scene: program pool 256 / constant regions 2048 / high-VRAM adapter (stage 505, v0.4.486 -> v0.4.487)

`nyc-m36` batch 28 (37k island buildings, 70k trees, 394 subway mouths, land/water/park layers) pushes the
native material count to 90 and static meshes to 412, tripping three D3D12 limits at once:

1. `S3D_DRAWS_PER_FRAME` 1024 -> **2048**: each draw consumes two `s3d_upload_constants` regions (VS/FS),
   and the main pass + planar reflection + shadow pass run three times -> `constant regions exhausted (1024
   uploads in one frame)`.
2. `S3D_MAX_PROGRAMS` 96 -> **256**: 90 ShaderMaterials plus internal programs overflow 96 slots, so the LRU
   evicts and recompiles live programs every frame (p50 37 ms vs 19 ms with the island hidden); three more leaf
   materials hung the device (`0x887a0006 DEVICE_HUNG`). At 256 slots p50 drops 37 -> 23-24 ms.
3. `d3d_hardware_adapter` now enumerates every D3D12-capable adapter, picks the one with the largest
   `DedicatedVideoMemory`, and logs its name (this host already enumerated the RTX 4090 first; the fix targets
   hybrid-graphics machines that enumerate the iGPU first).

Pins: `stage3d/program-pool` floor `>= 256`, `stage3d/d3d-glue` constant-region floor `>= 2048`.

#### 6.28 D3D12 hot-path round 3: ring-slot reuse, exact fence, uniform name cache (stage 506, v0.4.487 -> v0.4.488)

After nyc-m36 batch 32 (whole island / outer boroughs / content textures) the native D3D12 frame fell to
p50 30-31 ms / 27-29 fps. Profiling split: `s3d_wait_slot` 0 ms (no GPU backpressure); AS3 update base 1.4 /
shadow 7.9 / refl 5.5 / sync 0.4 ms; main pass 4.8 ms; C side creates and defer-releases 7.6 dynamic upload
buffers per frame (3.25 ms/frame of COM Release). Five fixes:

- **Reuse dynamic upload buffers per frame-in-flight ring slot** (`s3d_bind_vertex_words` /
  `s3d_bind_index_words`): each entry records `unsigned slot`; when serial changes and the slot's entry
  belongs to the current `c->slot`, rewrite the same UPLOAD buffer in place. Reuse must first wait on the
  **exact fence of the submit that last wrote/read the buffer** (`SetEventOnCompletion(e->fence,
  c->fenceEvent)`): waiting only for the slot's latest fence (or none) let the CPU overwrite mapped memory
  the GPU was still reading -> intermittent `DEVICE_HUNG 0x887a0006`. First bind runs inside
  `Context3D_submit_ex` before `s3d_draw` opens a batch, so the hit path sets `c2->pending = 1`
  unconditionally.
- **O(1) native uniform lookup**: `S3DNativeProg.varIdx[2][S3D_MAX_NRV]` filled during layout (-1 / slot
  index), consulted first by `s3d_native_uniform` with a linear fallback.
- **Cache sizing and fast paths**: `S3D_VBC_SLOTS` 2048 -> **16384**, `S3D_IBC_SLOTS` 512 -> **4096**;
  contiguous dynamic streams use `memcpy` for de-interleave; `words == NULL` clears the stream. Seam
  `NativeShaderRenderer._boundMask` unbinds stale instance streams (slots 3..6) from the previous mesh.
- **Generated-C name cache**: monotonic `NativeProgram3D.uTag` plus `AsShaderUCacheEntry`
  (`AS_SHADER_UCACHE_SIZE 8192`, key = program pointer + uTag + name); `as_shader_set_uniform_vec` /
  `as_shader_bind_texture` hits skip reflection-table scans.

Pins: 5 new `stage3d/perf-hot-paths` checks (exact fence wait / no diagnostic idle, ring-slot fields and
capacities, unbind + memcpy fast path, varIdx, ucache + uTag). Full `node test.ts`: examples 368 pass / 0
fail, unit 423/425 with the two pre-existing environment reds. Clean nyc-m36 native 28 s run, second
window: `FRAME n=512 p50=17.00 p95=17.00 p99=18.00 max=107.00 over17ms=8`, HUD 60 fps, no `device lost`;
web rebuild 17.35 MB / 78.3 s, `verify-web --only nyc-m36 --shots` PASS.

#### 6.29 The vertex-stream seam's `bytes4` bounds test (stage 508, v0.4.489 -> v0.4.490)

Stage 495's `s3d_bind_vertex_words` in all three arms (`stage3d_d3d.cc` / `stage3d_glue.mm` /
`stage3d_webgl.cc`) rewrote `if (bytes4) components = 4` first and then tested
`if (offset + components > stride) return 0`. But `offset` / `stride` count **32-bit words**, and a
`bytes4` attribute occupies **one word** in the interleaved buffer (its four normalized bytes arrive as
four float components). Starling's vertex layout is `position:float2` (words 0-1) + `texCoords:float2`
(words 2-3) + `color:bytes4` (word 4) with `stride = 5`, so `4 + 4 > 5` was rejected and the bind silently
returned 0. Consequence: a program with vertex colour (the tinted `MeshEffect` variant that reads `va2`)
never got attribute 2, Metal reported `stage3d_glue: native pipeline create failed: Vertex attribute
a2(2) is missing from the vertex descriptor`, and the draw was dropped -- hitting the
`air-starling-demo` Render Texture / Masks / Sprite 3D scenes.

Fix (all three arms):

```c
// bytes4 is ONE 32-bit word (four normalized bytes); stride/offset count 32-bit words
const int wordsNeeded = bytes4 ? 1 : components;
if (offset + wordsNeeded > stride) return 0;
if (bytes4) components = 4;
```

Pin: one new `stage3d/perf-hot-paths` check (all three arms must use `wordsNeeded`; the old
`offset + components > stride` must not sit next to `if (bytes4) components = 4;`).

**Verification**: `examples/air-starling-demo` rebuilt and run, no `native pipeline create failed`;
screenshots of the three scenes: Sprite 3D cube tinted on all six faces, Render Texture canvas and text
fine, Masks matching the `adl` screenshot (background + Back + a faint pink ring at the stage's
top-left; the demo pins `stage.fullScreenWidth/Height` = 1800x1169, so the content sits outside the
320-wide window in AIR too -- a demo-side assumption, not a rendering defect).

---

#### 6.30 macOS / Metal `nyc-m36`: packed loose uniforms + program pool 512 + divisor-keyed variants + stream cache (stage 509, v0.4.490 -> v0.4.491)

**Symptom**: on macOS (Apple M2 Max / Metal 4 / macOS 27.2) `apps/nyc-m36/NycM36` threw a frame error 1020 times in
8 s (616 KB of log):

```
stage3d_glue: MSL(fragment) compile failed: program_source:361:372:
 error: 'buffer' attribute parameter is out of bounds: must be between 0 and 30
fragment fs_main_out fs_main(fs_main_in in [[stage_in]], constant int& uToneMode [[buffer(1)]],
 ... constant int& uHasProbe [[buffer(33)]], ...)
```

`CityNative.as`'s lit fragment shader declares 35+ loose uniforms; SPIRV-Cross gives each loose uniform its own
`[[buffer(N)]]`, Metal has only 31 buffer entries per stage (0..30), and the reflection index reached 33 -> every pass
failed to compile and the frame stayed black. WebGL2 had been raised to 64 in stage 501 and D3D12 already had
`S3D_MAX_NRV 64`; only Metal was broken.

**Fix (five parts, all in `shader_compiler.cc` / `stage3d_glue.mm`)**:

1. **Loose-uniform packing** (`pack_msl_loose_uniforms` in `shader_compiler.cc`): fold a stage's loose uniforms into
   ONE `constant s3dLooseUniforms& s3dLooseBuffer [[buffer(0)]]` whose members sit at `slot*256` bytes, with a
   per-uniform `constant T& name = s3dLooseBuffer.name;` alias at the top of the entry point; reflected slots become
   dense 0..N-1 (same shape as the HLSL arm). Uniform blocks are renumbered from buffer(1) (vertex cap 22, leaving
   stream indices 23+ alone). Unsupported shapes (unknown type size, >256 B, a buffer parameter that is neither a
   loose uniform nor a block) are explicit errors. A standalone probe compiled the dumped nyc-m36 MSL with
   `xcrun -sdk macosx metal -c` (exit 0).
2. **Host binding of the packed buffer**: `S3D_MAX_NATIVE_UNIFORM 32 -> 64`, `S3D_MAX_NATIVE_BLOCK 8 -> 16`;
   `s3d_native_layout` publishes the per-stage max loose slot + 1; each stage binds buffer(0) once per draw with
   length `slots*256` -- `<= 4 KB` via `setVertexBytes/setFragmentBytes` (inline in the command buffer), larger via
   `newBufferWithBytes` rebuilt only when dirty; `s3d_native_use` also zeroes the slots the previous program wrote
   so an unset uniform reads 0 instead of the previous program's camera.
3. **Program pool 128 -> 512**: `AS_S3D_TRACE=1` (new `full=` real-compile counter) showed `full=12748 / draw=53280`:
   nyc-m36 holds **138** live programs on macOS (55 native lit materials + 39 mirrored AGAL materials + internal
   shadow/reflection/probe/sky), so the 128-slot LRU evicted the entry the next draw needed and ~24% of draws ran a
   full MSL compile plus PSO create. At 512 (~1 MB per context) `full` stops at 162 (startup only).
4. **Divisor signature in the variant key**: `s3d_set_vertex_divisor` used to call `s3d_clear_variants` on every
   divisor change; nyc alternating instanced / static meshes rebuilt ~19k PSOs (`make_pso=22541 / pso_miss=3533`).
   `S3DBlendVariant.vertSig` (4 bits per stream: 3-bit components + 1-bit divisor) is now part of the key (and of
   the native pending seed); `make_pso` dropped to 233 / `pso_miss` 71.
5. **Stream / index cache and a compile fast path**: `s3d_bind_vertex_words` de-interleaved and called
   `newBufferWithBytes` on every draw (39% of the main thread); it now carries the D3D12/WebGL2 key semantics --
   `S3DVBCEntry` (`S3D_VBC_SLOTS 8192`, key = buffer pointer + binding signature + content serial, 16-slot linear
   probe) and `S3DIBCEntry` (`S3D_IBC_SLOTS 1024`), with `S3DStream.fromCache` / `indexFromCache` ownership and full
   teardown in `s3d_destroy`. `s3d_compile` gained a pointer fast path (same key + same vs/fs pointers hits without
   hashing tens of KB every draw); `s3d_prog_stash/load` carry `vsText/fsText`. `ASC_SHADER_DUMP` now also dumps MSL
   (and the GLSL sources).

**Measured** (`apps/nyc-m36`, 1400x828, HUD fps): **11 fps** before; 0 exceptions but still 11 fps after 1+2; 40 fps
after 4; **58 fps** (green HUD; `draws/s ~ 17600`, `gpu ~ 17-20 ms`) after 5, with `full=139`, `make_pso=210`,
`pso_miss=71` flat. **Regression**: rebuilt and ran `shader-m30` (all PASS), `instancing-m40` (PASS),
`endtime-m37` (ALL PASS), `ocean-m34` (all PASS); `npm run test:unit` 74/74 (updated the TRACE format pin in
`stage3d/program-cache`, the divisor-variant pin in `stage3d/instancing`, and the Metal-cache pin in
`stage3d/webgl-stream-cache`).

#### 6.31 Web `nyc-m36` performance: program pool 512 + compile fast path + per-program layout tables + FBO cache (stage 510, v0.4.491 -> v0.4.492)

**Context**: after stage 509 fixed macOS/Metal `nyc-m36`, the rebuilt web page (`tools/build-web.cjs --only nyc-m36`)
measured on headed Chrome (CDP-driven; `ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Max)`, 1280x713) ran at **1.8 fps**
(p50 rAF gap 550 ms). CDP CPU profile: 83% in `getShaderParameter`, 4% in `getProgramParameter`; ~10 s saw `glCreateProgram`
**2864** times, `glLinkProgram` **2864** times, `getActiveUniform` 117k times against ~7.5k draws -- the stage-502 failure
mode again: the program pool was too small.

**Five fixes**:

1. **WebGL2 program pool 128 -> 512**: at stage 502 nyc-m36 held 94 live programs (55 native + 39 mirrored AGAL), so 128
   sufficed; the stage-509 island batches ("132 native materials") pushed the live set past 128 and the LRU thrashed again.
   Now 512 (~1 MB per context, comment updated), matching the Metal arm (6.30). Result **37.6 fps**, with zero
   `glCreateProgram/glLinkProgram` delta in steady state. Remaining profile: `s3d_compile` 19%, `s3d_native_layout` +
   `as_shader_apply_layout` + UTF-8 conversion ~18%, `checkFramebufferStatus` 2.4%, renderer AS3 dynamic access ~15%.
2. **Compile pointer fast path (ported from the Metal arm)**: `s3d_compile` probes the cache slot by `key` before hashing;
   the slot stores `srcVs/srcFs` source pointers (live `progVs/progFs`, carried by `stash/load`). Equal `(key, vs, fs)`
   pointers hit or switch directly without re-hashing tens of KB every draw; other shapes still compare the FNV hash (keeping
   the `Program3D.upload` re-upload semantics).
3. **Per-program native layout tables**: `s3d_native_layout` used to cache only the "last program" resolution, invalidated by
   every program switch, so alternating materials redid `glGetUniformLocation` (~40 names + wasm->JS UTF-8 decoding per draw,
   16% of the profile). `S3DProgramCache` now carries `nLoc/nBase/nComps/nSize/nUnit/nTexTable/nBlockIndex/nLayoutHash/nLayoutValid`,
   moved by `s3d_prog_stash/load` like `uniVC/uniFC`, and invalidated on recompile/release/re-resolve. One resolve per program.
4. **Offscreen FBO cache**: `s3d_set_render_target_at` used to recreate the FBO and call `glCheckFramebufferStatus` on every
   render-target switch (a GL sync point; twice per frame for nyc-m36's reflection + shadow, 1.3 ms/frame). New
   `S3D_RT_CACHE 8` caches `S3DRt` by `(colors[], w, h, isHalf)`; a hit only switches `overrideRt`; completeness is checked
   once when a FBO is created; destroying a texture drops entries referencing it; `s3d_destroy` frees all of them.
5. **Renderer hot loop (asaot3d)**: `NativeShaderRenderer._buildPlan`'s plan is now the typed class `NativeUniformPlan`
   (`seam/asaot/three/NativeUniformPlan.as`) instead of a dynamic `Object`; `_applySamplerStates` uses parallel arrays instead of
   per-sampler objects in `texList`, and no longer allocates `{}` per draw when `material.samplers == null`. Measured
   `as_dyn_get` 502 -> 366 ms / 4 s, profile idle 11% -> 16%.

**Measured** (headed Chrome, real GPU, rAF over 4 s):

| Stage | fps | rAF p50 / p95 | Steady-state GL delta |
|---|---|---|---|
| Before (128 slots) | 1.8 | 550 / 567 ms | 2864 links / ~10 s |
| (1) pool 512 | 37.6 | 32.7 / 34.2 ms | 0 links, 34k bufferData |
| (2) + compile fast path | 59.7 | 16.7 / 18.5 ms | same |
| (3)(4) layout + FBO cache | 60.0 | 16.6 / 18.5 ms | same (vsync cap, 11.2% idle) |
| (5) + typed plan | 60.0 | 16.7 / 18.5 ms | same (18.6% idle headroom) |

**Regression**: rebuilt the `nyc-m36,ocean-m34` web pages; `node tools/verify-web.cjs --only nyc-m36,ocean-m34 --shots`
**2/2 PASS** (shots 326 KB / 617 KB); rebuilt and ran native `nyc-m36` and `ocean-m34` with no errors/exceptions (ocean
self-checks all PASS); unit pin `stage3d/program-cache` pool floor 96 -> 512 (Metal/WebGL 512, D3D12 stays 256) and new
`stage3d/webgl-native-hotpath` pins (1)-(4); `stage3d/` groups 104/104 PASS.

**Remaining opportunities (not defects)**: `as_shader_apply_layout` still rebuilds eight stack arrays from Vectors and makes
`s3d_native_layout` re-hash names on every `useProgram` (~4%); the renderer's `box.value` and `_bindAttributes`' `attrs` are
still dynamic object reads; city-side `CityNativeSet_sync` `strcmp` is on the list too. The web build is at the vsync cap;
further changes are headroom for low-end devices.

---

#### 6.32 Web `nyc-m36` froze after running for a while: wasm 2 GB ceiling + build-time Vector churn (stage 511, v0.4.492 -> v0.4.493)

**Context**: after stage 510 the web page held 60 fps, but the user reported it froze after running for a while. Reproduced
with a CDP long-run probe (`asaot3d/temp/weblong.mjs`, sampling fps / `HEAPU8.length` / console errors every 2 s): at ~14 s
the wasm heap was pinned at **2048 MB** and printed
`[as3-aot] out of memory: malloc failed for 65536 bytes (gc heap 1984.4 MB in 10728 segments, 44.4 MB free, arena 1.0 MB)`,
then `exc/cerr` spiked and the page froze.

**Root cause**:

1. **Build-time transient garbage exhausted the 2 GB linear memory**: native `ASC_MEM_TRACE=1 ASC_MEM_FORCE_GC=1` shows
   the real live GC heap after the city build is only **852 MB**, while the build itself peaked at **1981 MB** --
   `CityIsland._upQuad` allocated four `new Vector.<Number>(3, true)` per quad for 67,045 trees x 9 quads, about **2.4 M**
   short-lived Vectors; together with the capacity growth of the big `CityGeo` attribute buffers the build peak approached
   2 GB. The startup stop-the-world GC ran in the middle of the build (buffered stdout made it look like it was after) and
   counted that transient set as inuse (1981 MB), so the frame-driven GC trigger became `inuse/8 ~ 248 MB`; with the 2 GB
   ceiling only ~64 MB headroom remained, so `emscripten_resize_heap` failed before the trigger could ever fire.
2. **Wasm32's default 2 GB ceiling has no headroom**: even with the trigger fixed, 852 MB live + inter-frame garbage + the
   build peak crosses 2 GB; the web page hit `HEAPU8.length` = 2048 MB at ~82 s.

**Two fixes**:

1. **Drop the coordinate Vector detour in `CityGeo` (asaot3d)**: new `CityGeo.addQuadCoords(ax..dz, nx, ny, nz)` forwards
   directly to the existing `_quad(...)`; `CityIsland._upQuad` calls it and no longer allocates four temporary
   `Vector.<Number>` per quad. Vertices, UVs and winding go through the same `_quad` path (UVs still the 0..1 of `addQuad`),
   so the image is unchanged. Startup GC snapshot 1981 -> **1723 MB**; native build log `ms(load 1437, build 861)` ->
   `ms(load 849, build 808)`; full-GC live heap 852 MB.
2. **Raise the web link ceiling to wasm32's 4 GB** (`src/build.ts`): the link now passes `-s MAXIMUM_MEMORY=4GB` alongside
   the existing `ALLOW_MEMORY_GROWTH=1`. Pages are committed on demand, so small demos are unaffected; the comment records
   the measured nyc-m36 numbers.

**Measured** (headed Chrome, real GPU, 1280x713, rAF probe):

| Build | wasm heap | Result |
|---|---|---|
| Before (2 GB cap, no tree fix) | hits 2048 MB at 14 s | OOM error, page frozen |
| Tree fix only (still 2 GB cap) | starts 1865 MB, hits 2048 MB at 82 s | no error for 180 s, but no headroom |
| Tree fix + `MAXIMUM_MEMORY=4GB` | starts 1865 MB, peak stable at **2057 MB** | **240 s** continuous: 59.9-60 fps, p50 16.5-16.8 ms, `exc=0 cerr=0`, no OOM |

**Regression**: `node tools/verify-web.cjs --only nyc-m36 --shots` PASS; native `nyc-m36` rebuilt and run with no errors;
new unit group `unit: build/WasmMemoryCeiling` pins that `ALLOW_MEMORY_GROWTH=1` and `MAXIMUM_MEMORY=4GB` both appear in the
wasm link args.

---

## 7. AS side (asaot3d) work list

The AS side is the engine: wire the compiler's pipe into a three.js-style author API. This section first
answers something the document did not make clear before: what happens to these AOT-only symbols when the same
`.as` source is handed to `mxmlc`/`adl`? "adl can compile it" and "it degrades at runtime" are **two orthogonal
questions** and must be guaranteed separately.

### 7.1 Two iron rules: compile-time reachable ≠ run-time reachable

The AS3 compiler distinguishes them, and mxmlc treats **type positions** and **expression positions** completely
differently (`three-api-design.md:2360-2365`):

| Position | Example | mxmlc behaviour | When missing |
|---|---|---|---|
| **Type position** | `var m:ShaderMaterial`, `function f():Context3DNative` | must resolve to a real definition at compile time | **`#1046`, compile fails** |
| **Expression position** | `new ShaderMaterial()`, `AGALTranslator.translate(...)` | under `strict=false`, degrades to a runtime name-chain lookup | **`#1065`, runtime fails** |

Note: an `import` alone does not force resolution; the **use site** does. So `import flash.display3D.AGALTranslator`
compiles, and as soon as `AGALTranslator` appears in expression position, mxmlc (non-strict) says nothing and
the runtime throws `#1065`.

**The project's verified standard solution** is in `AGALRenderer.as:5596-5611` — a static reference "compiles but
throws #1065 at runtime", so it was changed to a runtime `getDefinitionByName` + `try/catch` probe with graceful
degradation:

```as3
private static function translatorClass():Object {
    try { return getDefinitionByName("flash.display3D.AGALTranslator"); }
    catch (e:Error) { return null; }   // AIR has no such class → degrade
}
```

### 7.2 Three existence tiers: compile-time fate of E6's new symbols

| Symbol | Existence | mxmlc | adl runtime | Isolation |
|---|---|---|---|---|
| `ShaderMaterial` | **shared by both backends** (§7.3) | compiles (pure data, no missing AIR API) | `new` works; rendering into it via `AGALRenderer` reports the limitation | none needed |
| `NativeShaderRenderer` | **AOT-only, opt-in** (§7.4) | compiles (authors never `new` it, only string probing) | probe fails → `ShaderMaterial` throws, other materials fall back to `AGALRenderer` | `getDefinitionByName` + factory |
| `Context3DNative` (float formats/MRT/native shader/depth) | **AOT-only, opt-in** (§7.5) | compiles (authors only probe by string, never put it in a type position) | probe fails → CPU path | `getDefinitionByName` + factory |

**Iron rule**: an AOT-only symbol **must never** appear in an author's **type position** (mxmlc `#1046`), and even
in expression position it may only be referenced indirectly through a **string** in `getDefinitionByName`
(otherwise `#1065` at runtime, with no way to degrade).

### 7.3 `ShaderMaterial`: shared by both backends (decided)

`ShaderMaterial` extends only `Material` and stores `vertexShader:String`, `fragmentShader:String`,
`uniforms:Object`, `defines:Object` — **AS3 expresses all of these, no missing AIR API**. So it lives in
shared `asaot3d` source: mxmlc compiles it, AIR can `new` it (type-position references are safe too).

```as3
class ShaderMaterial extends Material {
  var vertexShader:String;      // GLSL ES 3.00 source
  var fragmentShader:String;
  var uniforms:Object;          // { uTime:Number, uDisplacement:Texture, ... }
  var defines:Object;           // optional: compile-time macros prepended to the shader
  // semantics mirror three.js r187 ShaderMaterial (three-src/src/materials/ShaderMaterial.js)
}
```

Under AIR the real boundary is the **renderer**: `AGALRenderer` does not understand hand-written GLSL, so it
**says so** ("the AGAL backend does not support ShaderMaterial") and **must not** silently render it as some
`MeshBasicMaterial` — that would be wrong semantics (§0 red line). As-built, the base class's
`_drawShaderMaterial` throws, naming the material and the exact switch; there is no AGAL fallback
(`asaot3d/three-api-design.md` §37.4).

### 7.4 `NativeShaderRenderer` + factory: runtime probing (decided)

`three-api-design.md` §9 fixed the interface shape; landing E6 means the second `IRenderer` implementation. But
authors **cannot** `new` it directly — it is an AOT-only capability class, absent under AIR. Authors only reach
it through a **factory shared by both backends**:

```as3
// RendererFactory (shared, mxmlc compiles it too)
public static function create(context:Context3D):IRenderer {
    var cls:Class = null;
    try { cls = getDefinitionByName("asaot.three.NativeShaderRenderer") as Class; }
    catch (e:Error) { cls = null; }
    if (cls != null) return new cls(context) as IRenderer;   // `as IRenderer` is safe: the interface is shared
    return new AGALRenderer(context);                        // AIR / default as-aot → fallback
}
```

Three points:

1. **`as Class`, not `as NativeShaderRenderer`**: `Class` is a built-in type and `as Class` is safe; the latter
   would put an AOT-only class name in a type position and mxmlc fails with `#1046`. `getDefinitionByName(...)
   as Class` is a supported unboxing path (`emit.ts:39042`).
2. **Probing throws, it does not return null**: `getDefinitionByName` throws `ReferenceError #1065` when it
   cannot find the name (`emit.ts:3864`), same number and semantics as AIR — hence `try/catch`, not a null check.
3. **The `IRenderer` seam already exists** (`IRenderer.as` even says "future NativeShaderRenderer will implement
   the same interface"), and `AGALRenderer` is the ready-made fallback.

`NativeShaderRenderer` itself (symmetric with `AGALRenderer`) walks the scene graph → binds each `ShaderMaterial`'s
GLSL ES 3.00 program → uploads uniforms/attributes/textures → draws.

### 7.5 Float formats / native shader / depth textures: `Context3DNative` (option B, forced by runtime probing)

Layer 2 float/depth formats (§6.1), native shader submission (§6.3) and depth textures (§6.4) **all** go into one
new class, `Context3DNative` — the **only** choice under the runtime-probing approach:

- Option A (conditional symbols on `Context3D`) relies on constant references such as
  `Context3DTextureFormat.RGBA_FLOAT`, and AS3 has no runtime probe for "does this constant exist"
  (`describeType` could but drags in XML/E4X, deferred) ⇒ no graceful degradation, rejected.
- Option B's new class **can be probed** with `getDefinitionByName`, same pattern as the §7.4 factory;
  `Context3DTextureFormat` only gets **layer 1 alignment** (still AIR's six constants) and layer 2 formats do
  **not** enter it (default product isomorphic to AIR).

Author usage (the factory encapsulates probing, so author code has zero type-position references to AOT-only
classes):

```as3
var nat:Object = RendererFactory.nativeContext();   // getDefinitionByName("...Context3DNative") + try/catch
if (nat != null) {
    var rt:* = nat.createTexture(w, h, "rgba32f", false);   // float RT, format ids are Strings
    // ... FFT on the GPU
} else {
    // AIR / default as-aot: float RT unavailable → CPU FFT (§7.8)
}
```

### 7.6 Error vs degradation: the two runtime boundaries

These are not alternatives; the split follows the semantic consequence of the missing capability (`README.md:178`
red line: degradation must be explicit — probed, tested, documented; `AGENTS.md` §1.5: never silent, never
degrade into wrong semantics):

| Scenario | Policy | Why |
|---|---|---|
| `NativeShaderRenderer` missing | **degrade** → fall back to `AGALRenderer` | an equivalent path exists and the `IRenderer` seam is already there |
| Float RT missing | **degrade** → FFT on the CPU (same pattern as M25) | an equivalent path exists (fidelity-preserving CPU FFT) |
| A `ShaderMaterial` reaching `AGALRenderer` | **fail loudly** | no equivalent: pretending it is `MeshBasicMaterial` is wrong semantics |
| `--features native-shader` was requested but the build/run has no channel | **fail loudly** (at once) | a hard dependency is missing, nothing to degrade to |

### 7.7 The AS3 face of float / integer / depth textures

`Texture` / `DataTexture` must carry float data (FFT displacement/spectrum) matching §6.1's new formats. The
current 8-bit `BitmapData` payload model needs three side channels:

- **float payload**: `Vector.<Number>` (float32) or `ByteArray` (packed half float) — §6.1 layer 2 (a).
- **integer payload**: `Vector.<uint>` / `Vector.<int>` — §6.1 layer 2 (b); integer textures cannot be read with
  float samplers, so AS3 must be able to mark "this is an integer texture".
- **depth payload**: `DEPTH_COMPONENT*` depth textures (§6.4) — used as both depth attachment and sampleable
  texture, with a different create/bind path from colour textures.

And "texture" has two roles that must be distinguishable: **sampleable** (bound as a sampler) and **renderable**
(RT attachment). §6.1's warning says not every format is both, so the AS3 creation API must express both uses
(mirroring three.js's `WebGLRenderTarget` (renderable) vs `Texture` (sampleable) split) instead of a single
`createTexture`.

### 7.8 Ultra-Water port: the shape flips (key decision point)

Once E6 lands, **FFT ownership flips from "forced onto the CPU" to "may run on the GPU"**:

| Route | Before (no E6) | After (E6) |
|---|---|---|
| **CPU FFT** (fidelity) | the only viable option (M25's HDR was the same "float panorama → CPU prefilter → 8-bit cube" pattern) | still the fallback when float RT is unavailable |
| **GPU FFT** (Tessendorf) | impossible (no float RT / texelFetch / MRT) | **unlocked**: `OceanSim.js`'s FFT copies over, displacement/slope/Jacobian/foam all computed on the GPU |

**Ultra-Water's soul is the GPU FFT** — a faithful port should use it; that is what E6 exists for. CPU FFT is the
detour, not the goal (`AGENTS.md` §0: do not detour).

### 7.9 Engine-side work split

- **Batch 1 (prove the path)**: `NativeShaderRenderer` + `ShaderMaterial` + a minimal ocean (Tessendorf single-
  stage FFT + displacement + one float RT), on-screen on AOT-Metal. — *As-built, the first landing replaced the
  ocean with a 2×2 quad; FFT moved to M7 (§9).*
- **Batch 2 (the free web point)**: the same `ShaderMaterial` running under `--target wasm` verbatim, proving
  GLSL ES 3.00 runs without cross-compilation.
- **Batch 3 (align with Ultra-Water's full stack)**: caustics / atmosphere LUT / underwater / foam / buoyancy
  (CPU sampling of water height), ported one by one.

---

### 7.10 First real client: `apps/nyc-m36` (as-built, 2026-11-14)

`shader-m30` proved the channel runs; nyc-m36 proves **a real scene — 39 meshes, 365k triangles, a material
switch every draw — runs through it**. The shape is *mirror, don't rewrite*: `CityNativeSet` keeps each
`MeshStandardMaterial` original, `mirror()` builds a `ShaderMaterial` with the same fields, and `sync()` copies
the originals' fields into uniforms every frame (in-place `put3`, no allocation). `City.setNight()` keeps
mutating the originals; the mirrors only consume that output.

**Four real defects hit while wiring it** (all of the "drew, but drew something else" kind — none was a compile
or link error):

1. **mip drop 94 → 0: AGAL's `t0..t7` rebind stomps the native samplers.** `Context3D_submit` resumes the AGAL
   program's sampler table by rebinding `t0..t7`; a native draw goes through the same submit point, so the
   freshly bound native textures were replaced with what the AGAL program believed. The fix splits the submit
   point into `Context3D_submit_ex(..., int keepTextures)` and passes `1` from the native draw (in `src/emit.ts`).
2. **Native → AGAL shader pollution: `$Globals` read as `vc[]`.** The first AGAL draw after a native one read
   the previous frame's native constant block as the AGAL register file, producing a screenful of wrong colour
   that then recovered.
3. **The expensive one: making "native drew" a persistent flag hands the AGAL lazy compile a mid-sequence fire
   order.** To skip `$Globals`, an `as_s3d_native_drawn` static was added inside `Context3D_submit_ex` and
   consumed by `Context3D_submit`. But a native draw enters `submit_ex` **directly**, the flag was never
   cleared, so the AGAL lazy compile fired **halfway through the same draw sequence** — walking the only
   `nativeMode = 0` in `s3d_compile` — and **30 of 31 city draws fell back to AGAL semantics**: 3 fps, half the
   picture wrong. The correct fix invalidates the AGAL cache inside the native draw instead: gate the lazy
   compile on `!keepTextures` and drop `self->context->gpuProgram = NULL;` at the end. Measured after the fix:
   `draws 251 nat1 155` per frame, first-frame pattern `0 0 111…1 0 1 0…` = one AGAL sky draw → 30 native city
   draws → the remaining AGAL traffic/crowd/sky.
4. **`uAlphaTest` was delivered but the fragment stage ignored it.** Proven by a live histogram
   (`uAlphaTest … [('0', 140), ('0.45', 15)]` — only leaves0/1/2 are 0.45); adding
   `if (alpha < uAlphaTest) discard;` removed the leaves' hard edges.

**Two non-defects, recorded so nobody re-litigates them:**

- **The ground bbox `[-8000,8000]²` with z=0 is not a bug**: `PlaneGeometry(16000,16000,1,1)` is a plane in
  **local XY**; `mesh.rotation.x = -Math.PI*0.5` lays it flat. The probe reads local coordinates.
- **`[nmat] color=undefined` is not a bug**: `uniforms["uColor"].value` is a `Vector.<Number>` (written by
  `put3`), so `.x` is undefined; the upload still sends three floats via `_toNumbers`.

**One root cause behind two "open defects", now fixed (the most expensive item in this section).** The
symptoms were: 1.5 fps (the same scene in pure AGAL: 59.9), the building **adjacent to the camera at street
level not appearing**, and occasional huge black wedges on the roofline. All three pointed at
`S3D_MAX_PROGRAMS`, which was **16** while nyc-m36 keeps **35** programs alive in one frame (24–31 native
materials plus the AGAL programs that frame still draws with). The LRU therefore **evicted the whole pool
every frame**:

- `s3d_compile` re-ran `D3DCompile` 35 times per frame and `s3d_select_pso` re-created the pipeline 35 times
  per frame ⇒ 1.5 fps;
- a slot was recycled **within the same frame**, and `s3d_prog_release` freed the blob / PSO of the program
  that was still being drawn ⇒ that draw vanished (the near building, and the stray black triangles).

The discriminator is one field: `comp=` in `S3DDRAW` (`c->statCompiles`) **grew by exactly 35 every frame**.
Raising the cap to **96** stops it at 35; measured **59 fps**, and the near building plus the wedges went
away along with the eviction. The pool is a static array (~4.3 KB of PSO-variant cache per slot), so the cap
is **memory, not time**: 96 slots ≈420 KB per context, and it costs nothing until programs exist.

**What the 9 remaining AGAL draws are.** The native channel mirrors `MeshStandardMaterial`; the sky dome,
billboards, lamp heads, subway entrances and crowns are `MeshBasicMaterial` (unlit) — they must not go through
PBR, and AGAL's basic program is their correct home. `calls=` counts AGAL draws only, so 50 → 19 → 9 as the
channel took over is a **decrease**, not "the native channel is unused".

**Two more real defects, fixed while wiring traffic and crowd:**

- **Traffic and crowd never joined the native set.** `CityNative.install()` walked `_city.root` only, while
  `Traffic`/`Crowd` create their meshes slightly later in the same frame — so their `MeshStandardMaterial`s
  kept drawing through AGAL (most of the measured 19 AGAL draws per frame). The walk is now
  `CityNative.addTree(set, root)`, called again once those roots exist.
- **Dynamic geometry allocated a `VertexBuffer3D` every frame.** `_ensureBuffers` / `_ensureAttributeBuffer`
  used to recreate on any version bump, and the car/pedestrian arrays change **every frame** ⇒ one D3D12
  resource creation per mesh per frame. Now the same-size case re-uploads in place and only a size change
  rebuilds.
- AS3 trap worth recording: material dedup needs a `Dictionary`, **not `{}`** — Object keys are coerced to
  strings, so every material landed in one `"[object Object]"` slot (measured: `install()` reported 1).

**Instrumentation kept in the tree** (all behind env vars): `ASC_S3D_DUMP=1` prints
`S3DNAT`/`S3DNATUP`/`S3DDRAW`/`S3DU`/`S3DB`/`S3DF`/`S3DL`/`S3DM`/`S3DV`/`mip-drop`;
`ASC_NATIVE_DUMP_BINDINGS=1` prints `[pin]`/`[bindings]`. To isolate one mesh, filter by `mesh.name` prefix
inside `NativeShaderRenderer._drawShaderMaterial` and give each mesh a constant colour (`[pcol]`); **always
confirm the screenshot came from the process this run started** — a leftover window turns "bit-identical A/B"
into a false conclusion.

---


### 7.11 Wrap-up: the non-PBR materials join the native channel too (`calls=0`, 2026-11-14)

After §7.10 the frame still had nine AGAL draws: sky dome, billboards (LED walls), lamp heads,
subway mouths and the Empire State crown. All of them are `MeshBasicMaterial`, so the first call
was to leave them on AGAL "because they need no lighting". That call was wrong, and the reason is
the state machine rather than image quality: alternating AGAL and native draws inside one frame
means every switch back re-enters `Context3D_submit`, which rebinds the AGAL program's t0..t7,
re-validates sampler flags and can fire the AGAL lazy compile -- exactly the accident that cost
3 fps in the previous stage (§7.10 defect 2). With the last nine draws on the native path the
frame has a single renderer, and `calls=0 / tris=0` becomes the cleanest possible proof that
nothing fell back.

The shape: `CityNative` gains `UNLIT_VS`/`UNLIT_FS`; `CityNativeSet` gains
`mirrorBasic(MeshBasicMaterial)` plus a separate `basicMaterials` list (a lit mirror needs twenty
uniforms, an unlit one nine -- folding them into one loop turns `sync()` into a `hasOwnProperty`
sieve). `CityNative.addTree()` now takes both kinds, and `NycM36` walks `_scene` once after
traffic and crowd have had their first `update(0)` (the sky dome hangs off `_scene`, not
`_city.root`; `mirror()` dedups on the source material, so re-walking the city is a no-op).

**Readings** (preset 1 street at 15:30 / preset 2 Times Square at 21:30): `calls=0 tris=0`,
**59.7 fps / 62.9 fps**, 43 native materials (32 lit + 11 unlit), `comp` no longer grows,
zero `mip-drop` lines. At night the three LED walls (green/yellow/blue), the lit shopfronts and
the lit facades all emit correctly.

**Pitfalls hit (all real defects, none of them configuration)**:

1. **ACES must not be applied to the unlit pass.** The first version copied the lit tail
   (fog -> ACES(exposure) -> sRGB) and the sky immediately washed out: the same pixel went from
   `(166,195,217)` to `(199,219,233)`, losing about thirty code values of blue. These surfaces
   carry colours that are *already* display-referred (the sky gradient is painted straight into a
   BitmapData, the LED walls and shop fascia are sRGB bitmaps, a lamp head is one flat value), so
   tone-mapping them is a second exposure. Straight multiply + fog mix + direct output restores
   pixel-for-pixel equality with the pre-migration frame. Related: the unlit FS must **not**
   declare `uExposure` -- the compiler drops unused uniforms and
   `as_shader_set_uniform_vec` throws `ArgumentError 2008` for a name that is not there.
2. **Anchor-shape lesson: include the const name when patching shader source.** I anchored on
   `uniform float uExposure; + out vec4 fragColor; + const float PI` to rewrite the unlit shader,
   but the lit FS contains the identical three lines earlier in the file, so `index()` hit the lit
   one and deleted its helpers and `main` (symptom: only sky colour on screen, `calls=0` yet no
   lit draw at all). Recovery used the copy taken for the HLSL probe
   (`temp/shc-city/city_shaders.h`), and was only accepted after a pixel check: 6/6 sampled lit
   points byte-identical to the pre-migration frame.
3. Rebuilding the lit FS had one more detail: `acesFilmic` does **not** carry a `1/0.6` pre-scale
   (`uExposure` already receives `exposure/0.6`). Adding the pre-scale "because three.js puts it
   in the operator" measured 1.5x too bright in the midtones (47->72); removing it restored the
   baseline immediately.

### 7.12 Environment probe: the specular half of IBL, for free from the sky dome (2026-11-14)

nyc-m36 carried a self-imposed rule for a long time: the README said metalness must stay 0 because
the build has no environment map. That was true in the AGAL era -- an equirectangular lookup meant
hand-writing a spherical reprojection in AGAL and spending a sampler slot that was already gone.
Once the native channel exists the rule is pure inertia: `CityNative.FS` can write any GLSL, and a
`reflect` plus one `atan/acos` is all it takes.

Three steps, all on the AS3 side:

1. The sky dome's own `BitmapData` is already equirectangular (`SphereGeometry` uvs are longitude/
   latitude), so it is bound as `uEnvMap` directly -- no separate bake for reflections.
2. `CityNative.FS` adds a specular term after the diffuse: `reflect(-V, N)` ->
   `(atan(R.z,R.x)/2pi+0.5, acos(R.y)/pi)` -> `srgbToLinear(texture(uEnvMap, euv).rgb)`, times
   `F_Schlick(f0, N.V)`.
3. `CityNativeSet.sync()` writes `uEnvMap` / `uHasEnv` / `uEnvIntensity` every frame; the handle comes
   from `SkyRig.skyTexture` (a new getter) and is re-assigned per frame so a sky repaint follows.

`calls` stays 0: the probe is the 21st uniform of the same native program, not a second draw path.

Three measured boundaries -- do not step on them:

- **The probe supplies the specular half only, never irradiance.** An earlier build added
  `diffuse * 0.35` and lifted the whole-frame mean from 46 to 54: in three.js IBL and `AmbientLight`
  are separate inputs, while here both come from the same sky, so that counted the ambient twice.
- **Metalness cannot borrow energy from the probe.** Raising the curtain wall to metalness 0.55
  dropped the frame mean **46 -> 31**: the half of the diffuse that `albedo * (1 - metalness)` takes
  away cannot be repaid by one unblurred sample. Glass therefore keeps `metalness = 0` and gets its
  sheen from `roughness` (0.42 -> 0.30).
- **`envIntensity` keys off roughness only.** `0.06 + 0.94 * (1-roughness)^2`: glass at 0.30 gets
  0.52, masonry at 0.92 gets 0.066, asphalt at 0.90 gets 0.07. The 0.06 baseline was 0.12 until every
  brick wall picked up a grey-blue veil.

The asphalt numbers are measured, not guessed (same camera, same hour; whole-frame mean, reference
`ref-default.png` = 61):

| asphalt roughness / metalness | frame mean | reading |
|---|---|---|
| 0.62 / 0.16 | 61 | the avenue washed out white: Fresnel is 1 at grazing angles and half the road is grazing |
| 0.78 / 0.05 | 35 (**bogus**, see below) | -- |
| 0.90 / 0.03 | 60 | wet without blowing out, still picks up sky at grazing angles |

**The instrument trap that inverts conclusions:** if a Windows Security dialog is parked on top
while you screenshot, the whole window is darkened by a **~0.58 multiplicative factor** -- sky
`(156,150,139)->(94,93,90)`, brick `(43,48,50)->(25,28,29)`, road `(180,179,175)->(104,105,103)`, all
the same ratio. "Raising roughness made it darker" is a false reading under that. Procedure: bring the
target process to the foreground with `SetForegroundWindow`, confirm no modal dialog, then read the
mean; when comparing single pixels, also sample a region the renderer cannot affect (e.g. HUD
background) and check whether it moved by the same ratio.

### 7.13 Native shadow pass: an R32F shadow map, and the canyon finally has building shade (2026-11-14)

After §7.11 brought the unlit surfaces into the native channel, one engine gap dominated nyc-m36:
**no sun shadows**. Half the reference (slop-newyork) image is the slice of building shadow thrown
across the road; our road averaged 155 against the reference's 55 -- the light/dark relationship was
inverted. The old AGAL shadow pass fails on D3D12 because **the fs4 binding never lands**: the lookup
returns one position-independent constant (bias / normalBias sweeps left the frame byte-identical, see
TODO stage 411). With the demo no longer on AGAL, the shadow becomes the native channel's own render
target. New file: `apps/nyc-m36/src/city/CityShadow.as`.

**Why R32F.** `Context3DNative.createTexture(w, h, "r32f", true, false)` makes a renderable
`R32_FLOAT` surface; `s3d_select_pso` keys the pipeline on the target's **full DXGI format**, so the
depth program gets its own R32F PSO for free. One float per texel IS the light-space depth -- no AGAL
RG packing, no 8-bit banding (256 levels over a 3 km ortho range is ~12 m per step, i.e. acne on every
wall). This is a direct dividend of the native channel over AGAL.

**Conventions verified against source, not guessed.** The engine's `Matrix4.makeOrthographic` is
Stage3D **[0,1] depth, Y-up NDC**; `stage3d_d3d.cc` uses a positive viewport height (no shader Y flip)
and an RT's texel (0,0) is its **top-left**. So NDC (nx,ny) lands at uv ((nx+1)/2, (1-ny)/2): the bias
matrix's **Y column = -0.5**, the same top-left convention as Metal (the note in
`AGALRenderer._setShadowBiasMatrix`); the Z column stays identity (depth is already [0,1], do not
remap). The old path broke on the binding, **not on this math**.

**Implementation notes:**

- Two position-only programs: `SOLID` writes only `gl_FragCoord.z`; `CUTOUT` samples the base-color
  alpha for alphaTest (otherwise every tree casts a solid rectangle). The VS declares only `uLightMVP`
  (= shadowVP * modelWorld, uploaded per caster) and **no auto uniform**, so the pass does not depend
  on the renderer having a current camera -- it runs in `updateFrame`, before `render()`.
- The light camera reuses `sun.shadow.camera` (the ortho frame `SkyRig.setFocus` already sized for the
  shot), sits at the sun and looks at its target.
- Solid casters cull front faces (store the far wall of a closed box so its lit face does not
  self-shadow); double-sided leaf quads render both faces.
- `CityNative.FS`'s `shadowTerm`: offset the world position along the normal by `normalBias` (world
  units) before projecting, nudge the compared depth by a constant `bias`, soften with **3x3 PCF**;
  the map itself is **point-sampled** (interpolating two depths across a silhouette is wrong), the
  softening comes from averaging nine binary comparisons. Only the sun term is shadowed (the fill is
  the shadowless sky stand-in); outside the light frame the term is 1, and fog hides the cascade edge.
- **`sun.castShadow` stays false forever** -- that flag drives AGALRenderer's own (broken-on-D3D12)
  prepass; the panel's `shadows` knob drives CityShadow. Keeping them apart is what keeps `calls=` 0.
  `NycPanelState.shadows` now defaults to **true**.

**Measured (same viewpoint, grey mean; `calls=0 tris=0` unchanged):**

| view | reading |
|---|---|
| street, day | road **155 -> 88**, with lateral structure: left (sunlit) ~108, right (building shade) ~65, a clean diagonal shadow edge; contact shadows under cars |
| helicopter aerial | towers throw long crisp shadows across the grid; neighbouring roofs carry shadow shapes |
| Times Square night 21.5h | no regression; lit windows / LED walls / shopfronts intact |

**The spatial structure** is what decisively separates a real shadow from the old bug's
"constant everywhere". All three views log `[CityShadow] native R32F shadow map 2048x2048, 16
casters` (the city is welded geometry: 16 = building chunks + car bodies + crowd).

**Still owed:** tree canopies do not cast (`leaves`/`trunks` have `castShadow=false`, a content gap);
the shaded road at ~65 is still brighter than the reference's ~32 (an ambient/fill balance issue, not
a shadow bug); the road's planar reflection is not done.

### 7.14 Planar reflection on the road: a mirror camera plus a screen-space lookup (2026-11-15)

The environment probe of §7.12 can only supply the **sky half** of a specular term -- there are no
buildings, no lane markings and no tail lights in it. The reference's wet street is made of exactly
those, so the last piece is a **real mirror pass**: `apps/nyc-m36/src/city/CityReflection.as`.

**The structure in one line.** A genuine mirror camera (position and forward reflected across
`y = 0`) renders the whole scene into a **half-resolution** RGBA8 target; `CityNative.FS` fetches it
on the asphalt at `gl_FragCoord.xy / uResolution` and blends it in by Fresnel. The half resolution
does not shift anything (the uv is normalised), it only blurs more -- which is what a rough wet road
wants anyway.

**Why no texture matrix is needed.** The road **is** the mirror plane `y = 0`. Any point P on that
plane projects to the **same pixel** in the real camera and in its reflection (a reflection fixes
every point of the plane), so the mirror target is already aligned and the screen uv can be used
directly.

**Why a lookAt camera instead of a reflection matrix.** Reflecting `camera.matrixWorld` across
`y = 0` yields a left-handed frame (determinant -1) which **flips the winding of every face**, and
would need a per-pass cull flip in `render()`. A real right-handed camera instead (position
reflected, `up` reflected to `(0,-1,0)`, looking at the reflected forward point) sees the scene from
below with correct winding, and `render()` culls it exactly like any other camera.

**No feedback.** While the mirror pass draws, the road's own `uHasReflection` is forced to 0 -- else
it would sample the very target it is drawing into.

**Display-space blend.** The mirror target has already been tone-mapped and sRGB-encoded by the
**same** `CityNative.FS`, so the blend happens **after** the tone map (mix in sRGB); otherwise the
reflection would be mapped twice.

**Wet asphalt is not a mirror -- two deliberate non-idealities:**

- **Vertical smear**: four extra taps offset along `uv.y` (weights 0.2/0.2/0.1/0.1), the offset
growing up to 3x with `vDepth`. The micro-roughness of a wet surface stretches a reflection along
the view direction, and at standing height that direction **is vertical** on screen.
- **Wetness mask**: two octaves of a value noise over `world.xz` (`smoothstep(0.34,0.72)` -> 0.30..1.0).
  It uses **world** coordinates, not screen ones: a screen-space pattern swims as the camera moves.

**The double count that had to go.** The road carried both the environment probe's specular term
*and* the planar reflection, and both approximate the **same reflected sky** -- the probe term was
counted twice. So `envW = 0` whenever `uHasReflection != 0`; the probe now serves only the surfaces
with no mirror pass (i.e. all the rest). Same discipline as §7.12's "probe supplies the specular
half, never add diffuse", one term further along.

**A content trap fixed along the way.** The base colour `0x4a4e52` in `CityTextures.asphalt()` is
**dead code**: the 2x2 noise loop right after it covers the whole 128x128 with
`scaleColor(0x5d6063, k)`, which is why changing the base measured as *no change at all*. The
literal that actually reaches the texture is the one in the loop, now `0x4b4f53`.

**Measured (one 65,194-pixel road mask, taken from the reflection-on/off difference; `calls=0
tris=0` unchanged):**

| configuration | road mean | frame mean |
|---|---|---|
| no reflection, probe on, albedo `0x4b` | 57.0 | 56.4 |
| no albedo contribution (black map), probe on | 41.9 | 55.7 |
| reflection + probe (double count), strength 0.60 | 40.7 | 55.4 |
| **final: reflection + `envW=0`, strength 0.45, blur 0.0046** | **36.3** | **55.3** |
| night, Times Square 21.5h | 31.6 | 46.4 |

The reference (golden hour) road sits around 35..59. **The black-map row is the decisive evidence**:
a road with a black albedo still reads 41.9, so most of the original brightness came from the
**albedo-independent probe specular**, not from sun-plus-albedo. That is also why nudging the asphalt
colour alone did nothing (81.8 -> 79.7), and why dropping the probe took the road from 57 to 40 in
one step.

**Switches**: besides the panel's `shadows`, `R` now toggles `reflection on/off` (HUD line);
`_reflectionOn` defaults true. First frame traces `[CityReflection] native planar reflection
693x411 (half of 1386x823)`.

**Still owed:** the reference street lies entirely in building shade (low sun, warm grazing light)
while our default 15:30 puts the sun at 37.9 deg with the street in direct light -- that is a
**lighting-rig balance** (sun elevation / colour temperature / ambient ratio), not a defect of the
reflection or the shadow; and facade window recesses, fire escapes, road patches/cracks/manholes are
still low-poly **content**.

### 7.15 First HDR-post client: three D3D12 defects surfaced by `apps/endtime-m37` (2026-11-25)

`apps/endtime-m37` (the "End of Time" black-hole port) is the first client to use an **RGBA16F scene
RT + a separate D32 depth attachment + a multi-level bloom pyramid** at once (ocean-m34 uses RGBA32F,
nyc an R32F shadow map; neither hit all three). The first run crashed in `makeTargets()`:
`Error #3684` / `GetDeviceRemovedReason 0x887a0001`. Layer-by-layer this traced to three **real
defects**, all fixed at the root in `vendor/` (AGENTS §0), not worked around in the demo:

**① A depth texture got an RTV (`stage3d_d3d.cc` `s3d_create_texture_fmt`).**
`Context3DNative.createDepthTexture` passes `renderable=1`, so D3D12 set `isRT=1` and called
`CreateRenderTargetView` on a `D32_FLOAT` resource. A depth format **cannot** be an RTV (only a DSV);
the call is `INVALID_CALL`, and because D3D12 reports errors asynchronously it surfaced as a later
`CreateCommittedResource` returning `DEVICE_REMOVED`. Fix: `isRT = renderable && !isDepth` — a depth
resource gets only an SRV (sampling) + DSV (binding). The back-buffer depth already used `isRT=0`, and
Metal already guarded with `!isDepth`, so only D3D12 triggered. Debug-layer message:
`A resource cannot be bound as DEPTH_WRITE and NON_DEPTH_WRITE simultaneously`.

**② The PSO `DSVFormat` was hardcoded to D24 (`stage3d_d3d.cc` `s3d_select_pso`).**
`pd.DSVFormat` was fixed at `DXGI_FORMAT_D24_UNORM_S8_UINT`, while an offscreen pass binds the
D32/D16 from `createDepthTexture` ⇒ the DSV view format mismatches the PSO and
`CreateGraphicsPipelineState` returns `E_INVALIDARG`. Fix: derive `dsvFmt` from
`dsTex = renderOverride ? rtDepth : depth` and add it to the PSO key (exactly like `rtfFmt` for
`RTVFormats[0]` — both colour and depth attachment formats are baked into the pipeline object, so the
key must carry both). The key pin in `test/unit/stage3d.ts` gained a `|%d` field plus a new
"DSVFormat follows the bound depth format" pin.

**③ HLSL VS↔PS varying register mismatch (`shader_compiler.cc`).**
SPIRV-Cross packs the FS input struct `SPIRV_Cross_Input` from reg0. The VS outputs
`vN:TEXCOORD0(reg0), vUV:TEXCOORD1(reg1), vWp:TEXCOORD2(reg2)`, but an FS that reads only `vWp`
(e.g. NUMERAL_FS) packs it at reg0 while keeping TEXCOORD2. D3D12 requires the same semantic to sit in
the **same hardware register** in both stages, else `CreateGraphicsPipelineState` fails (debug layer:
`Semantic 'TEXCOORD' ... mismatched hardware registers`). Fix: a new `align_hlsl_fs_inputs(fs_src,
vs_src)` rebuilds the FS input struct, after `make_matrices_row_major`, to carry **every VS-output
varying in VS register order and type** (skipping `SV_*`; declaring an unread varying is legal). Metal
links by `[[user(locn)]]` location and GL by location, so neither is affected; nyc/ocean FS read all
varyings (same order) and never triggered it — this is a "FS reads a varying subset" defect.

**Diagnostic gates (kept, env-gated, off by default)**: `ASC_S3D_DEBUG=1` enables the D3D12 debug
layer before any device creation (`d3d_glue.cc:d3d_init_shared`; the device is shared with Skia, so it
must be here, not `s3d_init_backend`); the PSO-failure path drains `ID3D12InfoQueue` (≤6 `D3D12: ...`
messages) then `ClearStoredMessages`; `ASC_SHADER_DUMP=1` dumps the HLSL VS/FS source after
`make_matrices_row_major`. Together they turn "device removed / PSO failed" from an async black box
into readable messages — the tools that located all three defects this round.

**Port shape decisions** (points → view-space quads, no instancing → CPU-merged swarms, no
normalMatrix → rotation baked into normals, additive premultiplied alpha=1, billboard texture vertical
flip) live in `asaot3d/three-api-design.md` §40.7 (D236–D241, R119–R123) and
`asaot3d/apps/endtime-m37/README.md`.

## 8. Red line: AOT-only, reported honestly on the AIR side

**This chain cannot run on AIR (adl)** — Adobe's `Context3D` has neither float RT nor GLSL3 passthrough. Hence:

- **AOT side**: with `--features native-shader`, float RT / MRT / native shaders all work (native via Metal/D3D,
  web via WebGL2).
- **AIR side**: the same `.as` under `adl` has **no** such API to begin with ⇒ per `AGENTS.md` §1.5 this is an
  enhancement, not debt; the AIR side either shows nothing or gets the AGAL path, and it **must say so**, never
  silently.
- **Cross-end differences listed explicitly** (§1.2 criterion c):
  - native (Metal/D3D): complete.
  - web (WebGL2): complete (passthrough + float extensions), but float RT depends on `EXT_color_buffer_float`
    and must be queried at runtime; older GPUs may only have half float, and degrading `RGBA_FLOAT` to
    `RGBA_HALF_FLOAT` must be **reported**.
  - AIR (adl): **unsupported**; `NativeShaderRenderer` / `Context3DNative` do not exist in `airglobal.swc`, so a
    static reference is `#1065`; authors probing through the §7.4 factory fall back to `AGALRenderer` (the same
    shape as the existing `AGALTranslator` gap, recorded in `AGALRenderer.as`'s header comment).

**This has been decided and landed** (§12): E6 ships as an **enhancement**, AOT-only, with the AIR side **failing
loudly** instead of showing a silent black screen. The landed shape is harder than originally planned:

- **The default build changes by zero bytes** — `Context3DNative` / `NativeProgram3D` **do not exist** in a
  default build's symbol table, and `getDefinitionByName` throws `#1065` exactly as `adl` does;
  `examples/native-shader-probe.as` and `test/unit/native-shader.ts` pin both directions (including "no native
  method bodies in the default build's C" and `#define ASC_HAS_NATIVE_SHADER 0`).
- **The engine never draws an approximation** — when a `ShaderMaterial` finds no native channel,
  `AGALRenderer._drawShaderMaterial` **throws**, naming the material and the switch (`asaot3d` §37.4). Faking the
  author's GLSL with AGAL would be "a wrong answer in convincing clothes" (`AGENTS.md` §0).
- The cost is recorded in `enhancements.md` §3's E6 row: this is an **enhancement**, not legacy debt, and does not
  belong under "遗留待开发".

---

## 9. Staging

| Stage | Content | Acceptance | Backend | Status |
|---|---|---|---|---|
| **P1 · Metal only** | glslang+SPIRV-Cross into `build-tools/`; `--features native-shader` registered; `stage3d_glue.mm` gains float RT + MRT + native MSL compile; `NativeShaderRenderer` + `ShaderMaterial` | a program on screen | Metal | ✅ **M1+M2+M3 path done**: `apps/shader-m30` reads back centre `#804020` bit-exact. Not via `xcrun metal` (no offline toolchain on this machine, §3.4) but via the runtime `newLibraryWithSource:` path |
| **P2 · the free web point** | `stage3d_webgl.cc` passes GLSL ES 3.00 through + `EXT_color_buffer_float`; the same `ShaderMaterial` runs under `--target wasm` | the same image in a browser, zero cross-compilation | WebGL2 | ✅ **landed 2026-11-03** (stage 358) — `--features native-shader` now lists both `native` and `wasm`; the two arms take different compile inputs (source verbatim vs glslang+SPIRV-Cross) |
| **P3 · D3D12** | `stage3d_d3d.cc` gains float `DXGI_FORMAT` + native HLSL compilation | on screen on Windows | D3D12 | ✅ landed 2026-11-14 (§6.12; `shader-m30` 15 checks PASS, pixel `#804020`) |
| **P4 · Ultra-Water alignment** | caustics / atmosphere LUT / underwater / foam / buoyancy, ported and compared item by item | close to the three.js reference on every item | all three | ✅ **landed (engine side)** — `asaot3d/apps/ocean-m34`: 4-cascade FFT + atmosphere LUT + caustics + planar reflection + deferred surface + spray + underwater shafts + composite, 86 passes/frame, 7 self-checks all PASS (`asaot3d/three-api-design.md` §39). Residuals against the three.js reference (direct specular 3.4x too bright, fog lift too weak) are recorded in `three-api-design.md` §29.8 / §30.7 and belong to the engine side, not the compiler DoD |

**Why batch 1 is Metal only**: this machine is macOS + Metal, MSL and GLSL ES 3.00 are syntactically close, so the
minimal loop "E6 + float RT + MRT + texelFetch" gets nailed down first before spreading out.

> P1's stated acceptance used to be "a Tessendorf-displaced water surface" — the **actual first acceptance was a
> 2×2 quad**. Deliberate: an ocean tangles "the path is wrong" and "the FFT is wrong" into one symptom, while a
> quad's pixels match `uColor.rgb * vUV.x` bit for bit. FFT is M7.

---

## 10. Risks and effort

| Risk | Description | Mitigation |
|---|---|---|
| **glslang+SPIRV-Cross size** | two multi-MB static libraries; linking them by default violates §1.2(d) | **opt-in**: only `--features native-shader` links them; the default build grows by zero |
| **Cross-compile semantic traps** | GLSL ES 3.00 `uint`/`texelFetch`/MRT → MSL/HLSL has corners (precision qualifiers, `flat` interpolation, integer division) | use the official Khronos chain (not in-house); the corners are production-proven in Flutter/Godot; unit pins per feature |
| **MSL/HLSL semantic differences** | the three ends are not identical (float RT precision, max MRT attachments) | follow `display3d.md` §10.5 "unverified is not silent", measure and register per end |
| **Runtime cross-compile cost** | the first compile of a shader pays glslang+SPIRV-Cross | program cache (same idea as `display3d.md` §9.11); build-time precompile as later optimisation |
| **AOT-only red-line debate** | AIR cannot run it, so it may be mistaken for debt | §8 states it: AIR never had this API; it is an enhancement, decided up front |
| **Effort** | compiler side (formats+MRT+glue) + engine side (renderer+material) + cross-compile chain, across three ends | four stages, P1 Metal first, acceptance per stage |

---

## 11. Definition of done

E6 counts as "done" for a stage only when all of the following hold (`AGENTS.md` §4). **The table separates
verified from unverified** so "the code landed" is never confused with "it was accepted":

| # | Criterion | Status |
|---|---|---|
| 1 | With `--features native-shader`, `Context3DNative` (§6.3) submits GLSL ES 3.00 and it compiles correctly to the target backend | ✅ **verified** — via the runtime `newLibraryWithSource:`, **not** `xcrun metal` (no offline Metal toolchain on this machine, §3.4) |
| 2 | float RT (at least `RGBA_HALF_FLOAT` / `RGBA_FLOAT` / `R32F`) reads and writes correctly, values within tolerance | ✅ **verified** — the 13 items of `apps/shader-m31` (stage 355): 32F/16F targets render and read back, and fp16 **really does lose bits** (it is not silently promoted to 32F). Earlier only the `shader-m30` backbuffer path existed |
| 3 | MRT with at least two attachments, `layout(location=0/1) out` lands correctly | ✅ **verified** — stage 355 reads back the two attachments **separately** (no longer just the reflection's `colorAttachments == 2`) |
| 4 | An `examples/*.as` minimal sample; `as-aot --features native-shader examples/x.as --run` works | ✅ **verified** — `examples/native-shader-probe.as` (compiler side) + `asaot3d/apps/shader-m30` (engine side) |
| 5 | The default build (no `--features native-shader`) is **byte-identical**, and `Context3DTextureFormat` matches AIR's six constants verbatim | ✅ **verified** — `test/unit/native-shader.ts` pins both directions |
| 6 | The AIR side reports honestly (no silent black screen) | ✅ **verified** — default build / `adl` prints `NO-CHANNEL` and exits 0; `ShaderMaterial` throws |
| 7 | `test/unit/` has source-level pins (new format enums, MRT, `--features` registration, the negative "AIR does not support it") | ✅ `test/unit/native-shader.ts` |
| 8 | `enhancements.md` §3's E6 row updated, `README-CN.md`/`README.md` synced, version bumped | ✅ v0.4.314 (project start + M2), v0.4.316 (M3 path + M6) |

> **Why 1/2/3 once differed**: the path (source → MSL → pipeline → draw → pixels) was verified end to end, but
> **float-target and MRT readback** were not. So "float render targets work" could only be said as far as "the API is
> there and the format can be created", not "the numbers are right" — which was exactly the first thing to fix
> before M7 (whose FFT needs two float attachments). **2026-11-03 note**: all three are now covered by
> `shader-m31` (stage 355), and M7 subsequently landed on the engine side (`ocean-m34`).

---

## 12. Decision record

**Decided (this round's implementation is the conclusion)**:

- **Source language**: GLSL ES 3.00 (§4).
- **`ShaderMaterial` existence**: shared by both backends (§7.3).
- **AOT-only isolation mechanism**: runtime probing (§7.4 / §7.5).
- **Float format API shape**: option B, the new class `Context3DNative` (forced by runtime probing, §7.5).
- **① AOT-only red line**: shipped as an **enhancement** (§8), and the landing is harder than planned: zero-byte
  default build + the engine throws and names the switch.
- **② Compile timing**: **runtime** (same shape as three.js) — `uploadProgram` returns `ok=false` plus `infoLog`,
  it does not throw. Build-time precompilation stays registered as "not done" in §8.
- **③ Package path**: `flash.display3D.Context3DNative` / `flash.display3D.NativeProgram3D` /
  `asaot.three.NativeShaderRenderer` / `asaot.three.RendererFactory` / `asaot.three.ShaderMaterial`; format ids
  are `String`s (`"rgba32f"` etc., nine of them), matching `Context3DTextureFormat`'s shape.
- **④ Reachability hook**: the manifest field **`extra-roots`** (plus CLI `--extra-roots`), not `[WasmExport]` —
  that annotation would have to serve two masters (JS export / closure root), which is not a single meaning.
- **⑤ UBO**: implemented (P2) on Metal / WebGL2 / D3D12; `uniformsGroups` is still not borrowed --
  the entry point is `setUniformBlock(material, name, ByteArray)`.
- **⑥ `RawShaderMaterial`**: not implemented — `ShaderMaterial` already takes raw source, a separate class would
  have carried three.js's "no built-in uniforms/attributes" semantics that we inject anyway.
- **⑦ Offscreen MSAA**: per-target `setRenderTargetSamples(tex, n)`, default 1 (§6.10). Not a `Context3D`-wide
  switch: a global one would drag the full-screen data passes into multisampling for no gain.

**Still open**:

1. **FFT ownership**: with E6 unlocked, GPU FFT (§7.8 recommended, no detour) or keeping CPU FFT as a fallback?
   It decides M7's shape and must be settled before starting.
2. **Float-target verification tolerance**: bit-exact / 1e-5 relative / shape-only? The M3 remainder needs it to
   write assertions. (Suggestion: 1e-5 relative for 32F, 1e-3 for 16F, bit-exact only for shape.)

---


---

## Stage 516 (v0.4.498): mip-level render targets, in-place region upload and pool headroom (E-G1/E-G2/E-G3/E-G5)

Opt-in native-channel additions for deferred multi-pass renderers (G-buffers, SSR roughness mip blur chains, per-frame GPU bone-matrix uploads).
AIR-defined `Context3D.setRenderToTexture` and `Texture.uploadFromByteArray` behaviour is unchanged.

- **`setRenderTargets(colors:Array, depth:TextureBase = null, mipLevel:int = 0):void`**: trailing default `mipLevel = 0` keeps existing 1/2-argument calls passing literal `0`.
  - **WebGL2**: `S3D_MAX_NATIVE_TARGETS` raised 8 → **64**; FBO cache key includes `mipLevel` and `glFramebufferTexture2D` attaches at `mipLevel` (depth at level 0).
    When full, eviction picks the least-recently-used slot that is **not currently bound** — it never blindly deletes slot 0.
    `createTexture(..., mipmapped: true)` pre-allocates every mip level's storage so mip FBOs are complete before `generateMipmaps`.
    Incomplete FBOs (or non-zero `glGetError`) are deleted immediately and refused rather than cached.
  - **D3D12**: `S3DTexture` carries per-subresource `mipState[32]` and cached extra `mipRtv[32]` slots; target switches and batch end transition **only** the bound mip subresources and return them to `PIXEL_SHADER_RESOURCE` so every generated mip is sampleable afterwards. `ClearRenderTargetView`, viewport and scissor all use the mip-level dimensions. Extra RTVs are released on texture free/revive; `S3D_MAX_RTV` 64 → **1024**, `S3D_MAX_DSV` 16 → **1024**.
  - **Metal**: sets `rp.colorAttachments[i].level` and an explicit mip-sized `setViewport` (Metal's default viewport uses level-0 size). `mipLevel > 0` on a multisampled pass is refused explicitly.
  - **Explicit errors, never silent**: negative/out-of-range `mipLevel`, non-zero `mipLevel` with no colour attachment, colour size mismatch, or depth level-0 size mismatch throw `ArgumentError #2004` naming attachment index and expected/actual sizes. The backend refuses a mismatched depth set outright instead of printing to stderr and turning depth off.
- **`uploadTextureRegion(tex:TextureBase, x:int, y:int, w:int, h:int, data:ByteArray, offset:uint = 0):void`**:
  In-place level-0 sub-rectangle update; never destroys or recreates `tex->gpu`. Formats: `bgra`, `rgba32f`, `r32f`, `rg32f`, `rgbaHalfFloat`, `r16f`, `rg16f`, `r8` (`r11g11b10f` and depth refused with `#2004`). Source bytes from `data[offset]` are tightly packed little-endian texel rows (same convention as `Texture.uploadFromByteArray`; set `ByteArray.endian = Endian.LITTLE_ENDIAN` when using `writeFloat`/`writeShort`).
  - **D3D12**: 256-byte-aligned upload rows copied into a committed upload buffer and recorded into the open batch (subresource-0 barrier + `CopyTextureRegion` with `DstX/DstY`), buffer retired via `s3d_defer_release` on the batch's fence — no blocking fence wait, no texture recreation.
  - **WebGL2**: `glTexSubImage2D` with `GL_UNPACK_ALIGNMENT = 1` and `sk_gr_reset_context()`. **Metal**: blit `copyFromBuffer:toTexture:` on the context's command buffer (queue/encoder ordered, no fence wait).
- **D3DCompile FP contract**: passes `D3DCOMPILE_FP_CONTRACT_OFF` (when defined by the SDK headers), matching clang's `-ffp-contract=off` so mul+add is not fused into FMA.
- **Verification**: unit group `native-shader/mip-region`; runtime GPU probe `asaot3d/probes/native-mip-region/` passes on D3D12 (39 checks, including `mat4[4]` std140 stride) and browser WebGL2 (32 sets × 32 frames with exact `createFramebuffer`/`deleteFramebuffer` delta 0, then 80-set LRU pool overflow with exact colours).

## 13. References

- [ActionScript 3.0 reference: `Context3DTextureFormat`](https://airsdk.dev/reference/actionscript/3.0/flash/display3D/Context3DTextureFormat.html)
- [glslang](https://github.com/KhronosGroup/glslang) — GLSL → SPIR-V, Apache-2.0
- [SPIRV-Cross](https://github.com/KhronosGroup/SPIRV-Cross) — SPIR-V → MSL/HLSL/GLSL, Apache-2.0
- [Ultra-Water](https://github.com/Humpalumps/Ultra-Water) — the reference ocean renderer
- [three.js `ShaderMaterial`](https://threejs.org/docs/#api/en/materials/ShaderMaterial)
- In-repo: [`native-shader-plan.md`](native-shader-plan.md) (work breakdown), [`display3d.md`](display3d.md) §3/§9.18,
  [`compile.md`](compile.md) §3.4.2/§3.5.1, `asaot3d/three-api-design.md` §37
### Stage 516 patch (v0.4.499): WebGL native uniform width and single-mip sampler completeness

- **Non-array uniform element count is always 1**: passing 16 bytes via `setUniform4f` to a `float`/`vec2`/`vec3` uniform (the 4-word Metal/D3D padding convention) previously made `s3d_apply_native_uniforms` compute `n = staged/comps` (4 or 2) and call `glUniform1fv`/`glUniform2fv` with count > 1 on a non-array, which WebGL rejects with `INVALID_OPERATION`, leaving the uniform at its old value. Non-array uniforms now always upload 1 element; array counts are clamped to `1..nativeSize`. Pin: `native-shader/uniform-width`.
- **`MIPNEAREST`/`MIPLINEAR` on a single-mip texture no longer makes it incomplete**: `s3d_set_tex_params` forced `NEAREST_MIPMAP_NEAREST` for `m=1` (even for `filter=linear`) and never touched `MAX_LOD`. On WebGL2, a mipmap `MIN_FILTER` on a texture with only level 0 allocated makes the texture incomplete, turning both `texture()` and `texelFetch()` into black (0,0,0,1), whereas D3D12 clamps to the 1-mip SRV. Native bindings now use `s3d_set_native_tex_params`: `MIPNONE` and mip filters on 1-level textures fall back to the non-mipmap `MIN_FILTER` with `MAX_LOD=0`; real mip modes honour `filter` (`LINEAR` -> `LINEAR_MIPMAP_*`) with `MAX_LOD=1000`. Pin: `native-shader/web-sampler-mip`.

### Stage 516 patch 2 (v0.4.500): D3D12 depth-texture SRV format and native MRT clear

- **Depth textures get a legal SRV format**: a `depth32f` texture resource has format `D32_FLOAT`, which `CreateShaderResourceView` rejects (`E_INVALIDARG`, leaving a null/stale descriptor and reading 0/garbage through `sampler2D` in deferred lighting). `s3d_write_srv` now overrides the SRV format for `t->isDepth` textures to `R32_FLOAT` (`D16_UNORM` -> `R16_UNORM`, `D24_UNORM_S8_UINT` -> `R24_UNORM_X8_TYPELESS`) over the same memory as the DSV. Pin: `native-shader/depth-srv-mrt-clear`.
- **`Context3D.clear()` clears every native MRT attachment**: `s3d_encode_draw` previously cleared only `renderOverride` (`nativeColors[0]`) and skipped the rest in native mode (`if (!c->nativeMode)`), leaving G-buffer attachments 1..5 holding undefined pixels on sky texels (breaking the `gSurface.a = 1` clear convention). The native branch now clears all `nativeNColor` attachments at `drawMip` (non-native MRT behaviour unchanged). Pin: `native-shader/depth-srv-mrt-clear`.
