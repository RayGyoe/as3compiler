# 原生着色器直通（E6：GLSL ES 3.00 源语言）

> 本文回答：**「原生着色器直通」这个增强到底是什么、为什么必要、要动 AS 侧哪些东西、要动编译器侧哪些东西、
> 怎么分阶段落地、红线在哪。** 它是 [`enhancements.md`](enhancements.md) §3 里 E6 的立项设计文档，
> 也是 [`display3d.md`](display3d.md) §3「AGAL 翻译」的**姊妹篇**——AGAL 翻译解决「对齐 AIR」，
> 本文解决「超出 AIR」。
>
> 结论先行：**源语言定 GLSL ES 3.00；Metal / D3D / Vulkan 用 glslang + SPIRV-Cross 交叉编译到
> MSL / HLSL / SPIR-V；Web 后端（WebGL2）直接透传，零交叉编译。MSL 只当 Metal 的编译目标，
> 不当源语言。** 这条链是 Flutter Impeller / Godot 4 已经在工业界走通的路。
>
> 相邻文档：[`enhancements.md`](enhancements.md)（增强判定与 `--features` 开关）、
> [`display3d.md`](display3d.md)（Stage3D 对齐与 AGAL 翻译）、[`compile.md`](compile.md)（构建清单与后端）、
> `asaot3d/three-api-design.md` §9（渲染接缝与 `NativeShaderRenderer`）。
>
> **进展（2026-11-03 复核）**：M1 交叉编译链 / M2 编译器侧 / M3 Metal 后端 / M6 引擎侧 **已落地并真机验收**
> —— `asaot3d/apps/shader-m30` 用作者写的一对 GLSL ES 3.00 画四边形，`drawToBitmapData` 读回
> 中心 `#804020`（= `uColor.rgb * vUV.x`）与 3/8 处 `#361b0e`，同一份 `.as` 在默认构建/`adl` 下
> 打印 `NO-CHANNEL` 并退出 0（§8 红线）。**M3 的能力面**（浮点目标读写、MRT 两附件分别读回、深度纹理
> 作附件）由 `apps/shader-m31` 的 13 项补验（阶段三百五十五）；**M4 Web 直通**已落地（阶段三百五十八，
> 见 §6.11）——wasm 直接吃 GLSL ES 3.00 源，native 仍走 glslang+SPIRV-Cross；**M7 Ultra-Water 对齐**
> 在引擎侧由 `apps/ocean-m34` 落地（86 pass/帧、7 条自检全 PASS）。
> **M5 D3D12/HLSL** 已落地并真机验收（2026-11-14，见 §6.12）：Windows AOT 构建下同一个 `shader-m30`
> 15 项 PASS、中心像素 `#804020`。**仍未做**：深度纹理的 `sampler2DShadow` 比较采样（契约暂定为
> 「深度 = 渲染附件」），以及本后端的离屏 MSAA（§6.10，报明拒绝）。
> 施工图与逐条 as-built（含落地时暴露的四个真缺陷）见 [`native-shader-plan.md`](native-shader-plan.md)。

---

## 1. 定位：E6 是什么、解决什么

### 1.1 一句话

Stage3D 的着色器语言是 **AGAL**（Adobe 图形汇编语言，二进制字节码），上限是 **ES 1.00 级别**的死规范。
E6 给出一条**绕过 AGAL、直接提交原生着色器源码**的路：作者手写 GLSL ES 3.00，运行时交叉编译到各后端。

### 1.2 触发场景

复刻 [Ultra-Water](https://github.com/Humpalumps/Ultra-Water)（一个 three.js/WebGL2 的 Tessendorf FFT
海洋演示）暴露了 AGAL 的硬天花板：它的整条「FFT 仿真 + HDR 管线 + caustics + 大气 LUT + 水下」都建立在
**浮点渲染目标 + MRT + `texelFetch` + 整数类型** 之上，而这些 Stage3D 的 `Context3D` 标准 profile 一律不提供。

E6 的作用域**不只是 Ultra-Water**：任何 three.js `ShaderMaterial` 风格的负载（GPU 粒子、流体、体积雾、
屏幕空间反射、计算型后处理）都受同一个 AGAL 天花板限制，E6 是一次性把「作者手写 shader」这条路铺通。

---

## 2. 现状盘点：我们手上已经有什么

先摆事实，避免把「已经有的」重复造一遍。

| 已有能力 | 出处 | 对 E6 的价值 |
|---|---|---|
| **AGAL 三向翻译器** `as_agal_translate` | `src/runtime.ts`（AGAL 字节码 → MSL / GLSL ES / HLSL），`ASC_AGAL_TARGET` 三态（MSL=0 / GLSL=1 / HLSL=2） | 证明「着色器源码字符串 → 各后端文本 → 胶水编译」这条**发射管线**已经存在，E6 只需换掉**源语言**（AGAL → GLSL ES 3.00）与**编译方式**（手写翻译 → glslang+SPIRV-Cross） |
| **三份自包含 GPU 胶水** | `vendor/stage3d_glue.mm`（Metal）/ `stage3d_webgl.cc`（WebGL2）/ `stage3d_d3d.cc`（D3D12），同一套 `s3d_*` 接口 | E6 的新能力（float RT / MRT / 原生 shader 提交）落在这三层，不改前端管线 |
| **`Context3DTextureFormat` 与 AIR 有 4 处偏差** | `src/symbols.ts:7556`：漏 `RGBA_HALF_FLOAT`、多了 `RGBA`、`BGR_PACKED`/`BGRA_PACKED` 值写错 | 这是**遗留欠账**（与 E6 无关，必修）；E6 的增强超集（`RGBA_FLOAT`/`R32F`…）另走 `Context3DNative`，见 §6.1 三层 |
| **渲染接缝 `IRenderer`** | `asaot3d/seam/asaot/three/IRenderer.as`：`render(scene,camera)` + `setSize(w,h)` 两个窄接口 | E6 的引擎侧落点就是第二个实现：`NativeShaderRenderer` |
| **`AGALRenderer`**（默认后端） | `asaot3d/seam/asaot/three/AGALRenderer.as`，机器生成 AGAL 的 PBR（GGX/IBL/阴影/tone map） | 保真对照物 + 复杂负载的兜底；E6 不与它抢默认，是 opt-in 的旁路 |
| **E6 已在设计文档占位** | `three-api-design.md` §9 表格：`NativeShaderRenderer`，绕过 AGAL，E6 opt-in 后续 | 接口形状已定，缺实现 |
| **E6 已在增强清单登记** | `enhancements.md` §3 表 / `TODO.md` `### 增强待做`：成本「中」 | 本文把状态从「未排期」推进到「进行中」——**现为「进行中」**（阶段三百五十三，通路已真机验收，余项见 §9/§11） |

---

## 3. 判定：这是「增强」，不是「遗留欠账」

按 [`enhancements.md`](enhancements.md) §1.2 五条判定，E6 **全中**：

| # | 标准 | E6 的对应 |
|---|---|---|
| a | 落在 AIR 语义之外 | `adl` 的 `Context3D` **从来没有**浮点 RT / MRT / `texelFetch` / 原生 shader 提交 API。同一份 `.as` 在 `adl` 下要么报错、要么压根没有这个 API 形状 |
| b | 绝不静默 | AIR 侧（adl）不支持时**如实报明**，不给「看着成功、实际黑屏」的降级 |
| c | 跨端差异显式列出 | §9：**AOT-only**，AIR 侧黑屏或给 AGAL 降级版，文档与运行时报错都说清 |
| d | opt-in 且不膨胀默认 | 走具名开关 `--features native-shader`；默认构建**不链** glslang/SPIRV-Cross（那两个静态库合计 MB 级，见 §6.3） |
| e | 过 DoD | §12：`examples/*.as` + 断言回归 + 文档 + 版本递增 |

**关键区分**（不能混淆的两件事）：

- 「**adl 能跑对、我们跑不出**」⇒ 那是**遗留欠账**，进 `TODO.md` 的 `### 遗留待开发`。
- 「**adl 本来就报错 / 压根没这 API**」⇒ 才是**增强**，进 `### 增强待做`。

E6 属于后者：Adobe 的 Stage3D 从设计上就**没有**浮点渲染目标与原生 shader 直通，这不是我们的实现缺一块，
是 AIR 的能力边界。所以 E6 落地是**增益**，不是补平。

---

## 4. 源语言选型：GLSL ES 3.00，MSL 只当目标

### 4.1 行业事实（Flutter / Unity / Godot / Web 用什么）

| 平台 / 引擎 | 源语言（作者手写） | 落到各后端的机制 |
|---|---|---|
| **Unity** | **HLSL**（ShaderLab 包裹） | HLSL → GLSL / MSL / SPIR-V（自家交叉编译链） |
| **Flutter (Impeller)** | **GLSL / SkSL** | glslang（GLSL→SPIR-V）+ SPIRV-Cross（SPIR-V→MSL/SPIR-V） |
| **Godot 4** | **GLSL 方言** | 同一条 SPIRV-Cross 链到 GLSL/HLSL/MSL/SPIR-V |
| **Web (WebGL2)** | **GLSL ES 3.00** | WebGL 唯一语言，天然直跑 |
| 桌面原生 | — | Metal=MSL、D3D12=HLSL、Vulkan=SPIR-V、GL=GLSL |

规律一致：**没人拿 MSL 当「源语言」。** MSL 是 Metal 的「目标语言」，是交叉编译链的**终点**，不是起点。

### 4.2 为什么是 GLSL ES 3.00 而不是 MSL

1. **MSL 是 Apple 单厂商语言，当源 = 自绝于跨平台。** Android(Vulkan/GLES)、Windows(D3D)、Web 都得写
   「MSL → X」编译器，而 MSL 作为输入**没有成熟工具链**（SPIRV-Cross 是 SPIR-V 进、MSL 出，反过来没人做）。
2. **GLSL 是最大公约数源头**：GLSL → SPIR-V → {MSL / HLSL / GLSL / SPIR-V} 四个方向都有 Khronos 官方工具。
3. **Ultra-Water 本来就是 GLSL3**：十几条 shader 直接抄，零重写成本——这是决定性的一票。
4. **Web 后端免费**：我们 `--target wasm`(emcc) 走 WebGL2，原生吃 GLSL ES 3.00，这一路**零交叉编译**。

### 4.3 为什么是 ES 3.00 而不是 ES 1.00

现有 AGAL 翻译器的 GLSL 档**自阶段三百五十七起输出 ES 3.00**（`#version 300 es` + `in`/`out`/`texture`，
之前是 ES 1.00，原因见 [`display3d.md`](display3d.md) §3）。但 E6 需要的还有一批 ES 3.00 独有特性，
AGAL 的强类型寄存器模型表达不了：

| 特性 | ES 1.00 | ES 3.00 | Ultra-Water 依赖 |
|---|---|---|---|
| `texelFetch` | 无 | 有 | `OceanSim.js` FFT 索引、`UnderwaterPass.js`、`WaterQuery.js` |
| 整数类型 `uint`/位运算 | 无 | 有 | PCG 哈希、FFT 索引 |
| 显式 `textureLod` | 无 | 有 | `OceanSurface.js` 顶点 band-limited 位移、caustics、大气 LUT |
| `layout(location=N) out`（MRT） | 无 | 有 | `OceanSim.js` 每级 FFT 一 draw 写两 RT |
| `gl_InstanceID` | 无（`runtime.ts` 为此**响亮拒绝**） | 有 | `terrain.js` 实例化 |
| 顶点纹理采样（vertex texture fetch） | 可选扩展 | 核心 | `OceanSurface.js` 顶点 `textureLod` 位移 |
| `sampler2DShadow`（阴影比较） | 无 | 有 | `OceanSurface.js`、`UnderwaterPass.js` 阴影 |

所以 E6 的源语言**必须**是 ES 3.00，不能复用 AGAL→GLSL 的产物（那一档虽然也是 ES 3.00，但它是**十六进制
字节码**的翻译器，作者写的 GLSL 根本进不去）。

---

## 5. 交叉编译链：glslang + SPIRV-Cross（链接 C 库，不是 npm 依赖）

### 5.1 链的构成

```
GLSL ES 3.00 (作者手写)
      │  glslang（Khronos）
      ▼
    SPIR-V（中间表示）
      │  SPIRV-Cross（Khronos）
      ├──────────────┬──────────────┬──────────────┐
      ▼              ▼              ▼              ▼
    MSL           HLSL          GLSL(ES3)      SPIR-V
 (Metal)       (D3D12)        (WebGL2 直通)   (Vulkan)
```

### 5.2 为什么这是对的（纠正一条常见误读）

§3.1 的「零第三方依赖」**只禁 `package.json` 的 npm/TS 依赖**，**不禁** §2.9 的「链接 C 库」——skia、
SDL、libcurl 都是这么进来的。glslang 与 SPIRV-Cross 都是 **Apache-2.0** 的 Khronos 官方库，作为 C/C++
静态库链接，完全合规。**不需要自研交叉编译器**——那才是真正要命的工作量，而这条路 Flutter Impeller
已经在生产里跑通了。

### 5.3 落到我们各后端的映射

| 后端 | 源 | 编译链 | 产物 | 新增依赖 |
|---|---|---|---|---|
| **Metal (macOS/iOS)** | GLSL ES 3.00 | glslang → SPIR-V → SPIRV-Cross → **MSL** | MSL 字符串 → `id<MTLLibrary>`（复用现有 `newLibraryWithSource:`） | glslang + SPIRV-Cross |
| **D3D12 (Windows)** | GLSL ES 3.00 | 同链 → **HLSL** | HLSL → `D3DCompile`（复用现有） | 同链 |
| **Vulkan / GL**（未来） | GLSL ES 3.00 | 同链 → SPIR-V / GLSL | 直接 | 同链 |
| **Web (WASM+emcc)** | GLSL ES 3.00 | **直通**（WebGL2 原生） | 原样提交 `compileShader` | **零** |

> **Web 是第一个免费点**：`vendor/stage3d_webgl.cc` 已固定在 `-s MAX_WEBGL_VERSION=2`，WebGL2 同时接受
> ES 1.00 与 ES 3.00 源码，所以原生 shader 在 web 上**不需要** glslang/SPIRV-Cross，直接把作者源码交给
> `compileShader` 即可。唯一要补的是浮点 RT 的 WebGL2 扩展启用（`EXT_color_buffer_float` /
> `EXT_color_buffer_half_float`）。

### 5.4 编译时机：运行时（对齐 three.js）

three.js 的 `ShaderMaterial` 是**运行时**编译：作者源码在 AS3 里是字符串字面量 → 编译进 C 的字符串常量 →
运行期交给后端编译。E6 同形：**glslang + SPIRV-Cross 作为运行时库链进产物**，第一次用到某条 shader 时
交叉编译并缓存（与现有 `AGALTranslator` 的程序缓存同思路，[`display3d.md`](display3d.md) §9.11）。

> 备选（build-time 预编译成 MSL/HLSL 字符串再内嵌）在「作者 shader 是静态常量」的场景更省运行时体积，
> 但与 three.js 的「uniform/define 动态拼接 shader chunk」模型冲突，故**主路定为运行时**，build-time 作为
> 后续 PGO 型优化再评估。

---

## 6. 编译器侧（as3compiler）要动的清单

编译器侧是「管道」，把原生 shader 提交 + 浮点 RT + MRT 这些底层能力暴露成 AS3 API，并接到三份胶水。

### 6.1 纹理格式全景（三层：AIR 对齐 → E6 增强 → 三端映射）

原版 §6.1 只列了「为 Ultra-Water 挑的几个浮点格式」，既漏了 AIR 已有的、也没说清哪些是**欠账**、哪些是
**增强**。核实 AIR 官方 `Context3DTextureFormat` 权威全集
（[airsdk.dev](https://airsdk.dev/reference/actionscript/3.0/flash/display3D/Context3DTextureFormat.html)）后，
格式这件事必须拆成**三层**，否则会把「遗留欠账」和「E6 增强」混在一张表里。

#### 层 1 —— AIR 对齐层（遗留欠账，与 E6 无关，必修）

AIR 官方全集是 **6 个常量**。我们 `src/symbols.ts:7556` 的现状有 **4 处偏差**：

| 常量 | AIR 权威值（Runtime） | 我们 `symbols.ts:7556` | 判定 |
|---|---|---|---|
| `BGRA` | `"bgra"`（AIR 3） | `"bgra"` | ✅ |
| `BGR_PACKED` | `"bgrPacked565"`（AIR 3.7） | `"bgrPacked"` | ❌ 值错（少了 `565`） |
| `BGRA_PACKED` | `"bgraPacked4444"`（AIR 3.7） | `"bgraPacked"` | ❌ 值错（少了 `4444`） |
| `COMPRESSED` | `"compressed"`（AIR 3） | `"compressed"` | ✅ |
| `COMPRESSED_ALPHA` | `"compressedAlpha"`（AIR 3.4） | `"compressedAlpha"` | ✅ |
| `RGBA_HALF_FLOAT` | `"rgbaHalfFloat"`（AIR 14） | **缺失** | ❌ 漏了 |
| （AIR 无此常量） | — | `RGBA: "rgba"` | ❌ 多了 |

这 4 处是「`adl` 跑得对、我们跑错/跑不出」⇒ 按 §1.5 是**遗留欠账**，进 `TODO.md` `### 遗留待开发`，与 E6
**无关、必修**。配套的 C 运行时同样残缺：`emit.ts` 的 `Texture_uploadFromByteArray` 只认 `"bgra"`/`"rgba"`，
其余格式直接 `as_shell_unsupported`。`RGBA_HALF_FLOAT` 的缺失此前已在 TODO 登记过（阶段二百二十六），
本表把其余三处（多了 `RGBA`、两个 packed 值错）一起补全。

#### 层 2 —— E6 增强层（AIR 超集，opt-in，走 `Context3DNative`）

**先纠正一个归属错误**：Ultra-Water 大量使用的 `RGBA16F`（`RGBAFormat` + `HalfFloatType`，HDR 管线主力）
就是 AIR 14 已有的 `RGBA_HALF_FLOAT`（层 1），**不是 E6 增强**——它的缺失是遗留欠账，修层 1 即可。
E6 的层 2 只新增 AIR **没有**的格式：全精度浮点、非四通道半浮点、整数、SNORM、深度/模板。

下面是 GLSL ES 3.00 的**完整可渲染纹理格式面**，按「通道 × 精度」系统化。`★` = Ultra-Water 实际用到，
未标 `★` 的是 E6 作为完整能力面应一并支持、但 Ultra-Water 没碰到的。

**(a) 浮点格式**（color-renderable 需运行时扩展）：

| 格式 | 通道 × 精度 | Metal `MTLPixelFormat` | WebGL2（扩展） | D3D12 `DXGI_FORMAT` | Ultra-Water |
|---|---|---|---|---|---|
| `RGBA_FLOAT` | RGBA32F | `RGBA32Float` | `EXT_color_buffer_float` | `R32G32B32A32_FLOAT` | ★ OceanSim FFT 输出 / WaterQuery |
| `R32F` | R32F | `R32Float` | `EXT_color_buffer_float` | `R32_FLOAT` | ★ caustics / shoreMap / terrain / floaterShadow |
| `RG32F` | RG32F | `RG32Float` | `EXT_color_buffer_float` | `R32G32_FLOAT` | —（能力面） |
| `R16F` | R16F | `R16Float` | `EXT_color_buffer_half_float` | `R16_FLOAT` | —（能力面） |
| `RG16F` | RG16F | `RG16Float` | `EXT_color_buffer_half_float` | `R16G16_FLOAT` | ★ caustics（位移 + 斜率双分量） |
| `R11G11B10F` | RGB10F | `RG11B10Float` | `EXT_color_buffer_float` | `R11G11B10_FLOAT` | —（能力面，低开销 HDR 颜色） |
| `R8` | R8 UNorm | `R8Unorm` | `R8`（核心，无需扩展） | `R8_UNORM` | —（能力面，单通道打包） |

> 注意：`RGBA16F`（= `RGBA_HALF_FLOAT`）**不在此表**——它在层 1，AIR 14 已有。全精度 `RGBA_FLOAT` 才在
> 层 2，AIR 没有。二者常被混为一谈，这里显式分开。

**(b) 整数格式**（`uint`/`int` 类型 + `texelFetch` 整数索引需要；Ultra-Water 的 PCG 哈希虽在 shader 内算、
输出到浮点 RT，但 E6 作为完整能力面应支持整数纹理）：

| 格式 | Metal | WebGL2 | D3D12 |
|---|---|---|---|
| `R8I` / `R8UI` | `R8Sint` / `R8Uint` | `R8I` / `R8UI` | `R8_SINT` / `R8_UINT` |
| `R16I` / `R16UI` | `R16Sint` / `R16Uint` | `R16I` / `R16UI` | `R16_SINT` / `R16_UINT` |
| `R32I` / `R32UI` | `R32Sint` / `R32Uint` | `R32I` / `R32UI` | `R32_SINT` / `R32_UINT` |
| `RG32I` / `RG32UI` / `RGBA32I` / `RGBA32UI` | 对应 `Sint`/`Uint` | 对应 | 对应 |

**(c) 规范化整数（SNORM）**（`-1..1` 定点，比 `UNORM` 少一档精度损失；能力面，可选）：

| 格式 | Metal | WebGL2 | D3D12 |
|---|---|---|---|
| `R8_SNORM` / `RG8_SNORM` / `RGBA8_SNORM` | `R8Snorm` / `RG8Snorm` / `RGBA8Snorm` | 同名 | `R8_SNORM` / `R8G8_SNORM` / `R8G8B8A8_SNORM` |
| `R16_SNORM` / `RG16_SNORM` / `RGBA16_SNORM` | `R16Snorm` / `RG16Snorm` / `RGBA16Snorm` | 同名 | `R16_SNORM` / `R16G16_SNORM` / `R16G16B16A16_SNORM` |

**(d) 深度 / 模板格式**（深度纹理 + 阴影比较采样，§6.4；Ultra-Water 用 `FloatType` 深度即 `DEPTH_COMPONENT32F`）：

| 格式 | Metal | WebGL2 | D3D12 | Ultra-Water |
|---|---|---|---|---|
| `DEPTH_COMPONENT16` / `24` / `32F` | `Depth16Unorm` /（无 24）/ `Depth32Float` | `DEPTH_COMPONENT16` / `24` / `32F` | `D16_UNORM` / `D24_UNORM_S8_UINT` / `D32_FLOAT` | ★ `32F`（main.js:117 / floaterShadow.js:22） |
| `DEPTH24_STENCIL8` / `DEPTH32F_STENCIL8` | `Depth24Unorm_Stencil8` / `Depth32Float_Stencil8` | `DEPTH24_STENCIL8` / `DEPTH32F_STENCIL8` | `D24_UNORM_S8_UINT` / `D32_FLOAT_S8X24_UINT` | —（能力面） |

> **建模提醒**：这里「格式面」分两层能力——「可渲染」（当 RT 附件）+「可采样」（当纹理绑到 shader）。
> GLES 3.0 里不是所有格式两者都行（如整数格式可渲染但只能用整数采样器采），三端胶水要按 WebGL2 的
> `color-renderable` / `texture-filterable` 两张表分别放行，不能只查「格式名存在」。

#### 层 3 —— 三端映射层

层 1 + 层 2 的**全集**要落到三份胶水里（`vendor/stage3d_glue.mm` 的 `MTLPixelFormat` 选择、
`vendor/stage3d_d3d.cc` 的 `DXGI_FORMAT` 选择、`stage3d_webgl.cc` 的 `internalformat`），而不是像现在三端
都只建 `BGRA8`。上面 (a)~(d) 四张表的 Metal/WebGL2/D3D12 列合起来就是这张映射的清单。

**建模要点**（与 §7.5 拍板的「方案 B」一致）：层 1 是**修正**（把 `Context3DTextureFormat` 本身对齐到 AIR
六常量），层 2 的增强格式**不能**塞进 `Context3DTextureFormat`——那会让默认产物比 AIR 多出 AIR 没有的常量，
破坏 §1.5「默认产物与 AIR 同构」。因此：

- **(A) 条件符号 —— 与「运行时探测」路线不兼容，弃用。** `Context3DTextureFormat.RGBA_FLOAT` 是**常量引用**，
  而 AS3 没有「常量是否存在」的运行时探测（`describeType` 能查，但依赖 XML/E4X，项目已延后，见 TODO.md
  阶段八十六）。作者要么硬写（AIR 运行抛 `#1065`）、要么无法探测——做不到优雅降级。
- **(B) 新类 `Context3DNative` —— 采纳。** 层 2 的浮点/深度格式、MRT（§6.2）、原生 shader 提交（§6.3）、
  深度纹理（§6.4）**全部**收进这一个 AOT-only 新类，作者用 `getDefinitionByName` 探测它是否存在（§7.4 同款
  工厂模式）。`Context3DTextureFormat` 本身只做**层 1 的对齐**（对齐后仍是 AIR 六常量，不多不少）。

### 6.2 渲染目标：MRT（第二个洞）

现有 MRT（`fo0..fo3`）**只有 HLSL 档**实现（[`display3d.md`](display3d.md) §3 明说 MSL/GLSL 两档折叠成单一
输出）。E6 的原生 shader 路径要**三档都**支持 `layout(location=N) out`（OceanSim.js FFT 每级「一个 pass
写两个 RT」的直接依赖）。完整语义包括：

**a. 附件数量上限**（三端不一致，须运行时查询）：

- Metal：`MTLFeatureSet` 无固定上限（现代硬件 ≥ 8）。
- WebGL2：**规范保证 ≥ 4**（`MAX_DRAW_BUFFERS`），超出需查询；Ultra-Water 用 2（`location=0/1`），安全。
- D3D12：`SV_Target0..7`（≥ 8）。

**b. 各附件独立 blend**：ES 3.00 支持逐附件混合状态（`glBlendEquationi` / `glBlendFunci`），Metal 是
`MTLRenderPipelineColorAttachmentDescriptor` 逐附件配、D3D12 是 `D3D12_BLEND_DESC` 的 `RenderTarget[N]`。
E6 提交 MRT 时要**逐附件**传 blend，不能只给一个全局 blend。

**c. WebGL2 的格式一致性硬约束**（最易踩的坑）：WebGL2 规范要求 MRT 所有 color attachment **格式必须一致**
（不只是尺寸一致）；宽高也必须一致。Metal/D3D 无此限制（可异格式 MRT）。Ultra-Water 的 FFT 两级
`out0`/`out1` 写的格式**相同**（同一 cascade 的位移/斜率分量），所以三端都成立；但 E6 作为通用能力要把
这条差异显式登记，不能让作者以为「任意两种浮点格式都能混在一个 MRT 里」。

**d. 附件格式可渲染性**：每个附件格式都必须 color-renderable（§6.1 层 2 的「建模提醒」），整数格式附件
不能用浮点采样器读、浮点附件不能用整数采样器读，shader 的 `out` 类型必须与附件格式匹配。

**e. 折叠到单输出的降级**：MSL/GLSL 两档现有实现把 `fo0..fo3` 折叠成单一输出——E6 之前的 AGAL 路径保持
这个行为；E6 原生路径**不再折叠**，`layout(location=N)` 直接映射到多附件。

### 6.3 原生 shader 提交 API（核心新增）

现在 `Program3D.upload()` 收 AGAL 字节码。E6 加一条收**源码**的入口，**归入 §6.1 方案 B 的
`Context3DNative`**（新类，可被 `getDefinitionByName` 探测，探测模式见 §7.4）。

它内部走与 `as_agal_translate` 平行的一条路径：
`GLSL ES 3.00 源码 →（native）glslang+SPIRV-Cross → MSL/HLSL → 胶水编译；→（web）直通 compileShader`。

**完整的 API 面**（不只是「提交源码」一件事，还差这些，否则 shader 跑不起来）：

**a. 程序生命周期 + 错误日志**：`uploadProgram(vertexSource, fragmentSource)` 之后要有 `link()` 与
**编译/链接错误日志**（`getProgramInfoLog` / `getShaderInfoLog` 的等价物）。GLSL ES 3.00 语法严格，作者
第一次写几乎必报错，拿不到 info log 等于「盲调」。错误日志必须回抛到 AS3 侧（`Error` + 日志原文），
不能吞进 C 层。

**b. uniform 绑定**：three.js `ShaderMaterial` 的 `uniforms` 要映射到 GLSL uniform。三类：

- 标量/向量/矩阵（`float/int/bool` 及 `vec*`/`mat*`）：直接 `setUniform`。
- 采样器（`sampler2D`/`samplerCube`/`sampler2DShadow`…）：绑定**纹理单元号**（`setUniform1i` 到 texture unit），
  纹理对象单独 `bindTexture(unit, texture)`。
- uniform 数组（`uImpact[8]`，OceanSurface.js）：逐元素 set，不能只 set 单个。

**c. 顶点属性布局**：GLSL ES 3.00 用 `layout(location=N) in` 或运行时 `bindAttribLocation`。E6 要暴露
「属性名/位置 → 顶点缓冲 + 步长 + 偏移」的绑定（对应 three.js `BufferGeometry` 的 attribute）。与 AGAL 的
`va0..va7` 寄存器不同，原生 shader 的属性位置是**作者源码里声明的**，E6 不能假设固定的寄存器编号。

**d. uniform buffer object（UBO）**：ES 3.00 支持 `layout(std140) uniform`，把大量 uniform 打包成
一块 buffer。Ultra-Water 没用（它 uniform 少），但 E6 作为完整能力面应支持，否则未来 shader 遇到
「uniform 超上限」时无路可走。**已落地**（见 §6.13）：反射把 block 报成独立的 `ASC_SHADER_KIND_BLOCK`
（`size` 是**字节数**），上传走 `Context3DNative.setUniformBlock(prog, name, ByteArray)`。

**e. 程序缓存**：交叉编译 + 后端编译有开销，第一次编译后按「vertexSource + fragmentSource + defines
哈希」缓存程序对象，复用现有 `AGALTranslator` 程序缓存思路（[`display3d.md`](display3d.md) §9.11）。

示意（补全版，非最终 API 形状，§12 待拍板）：

```as3
var nat:Object = RendererFactory.nativeContext();   // 内部 getDefinitionByName + try/catch，§7.4
if (nat != null) {
    var prog:Object = nat.uploadProgram(vertexSource, fragmentSource);  // 编译 + 链接
    if (nat.hasError(prog)) throw new Error(nat.getInfoLog(prog));      // 错误日志回抛
    nat.bindAttribute(prog, "position", vbo, stride, offset);           // 顶点布局
    nat.setUniform1i(prog, "uDisp0", 0);  nat.bindTexture(0, dispTex);  // 采样器
    nat.setUniform4fv(prog, "uImpact", impactArray);                    // uniform 数组
    nat.draw(prog, triCount);                                           // draw
}
```

**as-built 的 `Context3DNative` 方法面**（阶段三百五十三 + 三百五十五，`src/symbols.ts`）：

| 方法 | 用途 | 来源 |
|---|---|---|
| `uploadProgram(vs, fs)` / `dispose` | 交叉编译 + 链接（运行期，`newLibraryWithSource:`） | M2 |
| `setUniform1f` … `setUniform4f` | ≤4 个 float 分量 | M2 |
| `setUniformFloats(prog, name, Vector.<Number>)` | **>4** 个 float 字（`vec4 uSpecA[2]` 是 8 个字） | M3 |
| `setUniformInts(prog, name, Vector.<int>)` | `int`/`uint`/`bool`（**不能**用 float 入口，见 §6.9 #3） | M3 |
| `setUniformMatrix4` | 16 字矩阵 | M2 |
| `setUniformBlock(prog, name, ByteArray)` | **std140 uniform block**：按反射的字节数上传作者自己的字节（见 §6.13） | P2 |
| `createTexture(w, h, format, renderable, mipmapped = false)` | 11 个格式 id；`renderable` = 可做渲染目标 | M2 / M3（`mipmapped`） |
| `createDepthTexture(w, h, format)` | `DEPTH_32F` / `DEPTH_16`（只作附件，见 §6.4f） | M3 |
| `generateMipmaps(tex)` | Metal blit 编码器生成 mip 链 | M3 |
| `setRenderTargets(colors, depth = null, mipLevel = 0)` / `setBackBuffer()` | MRT；**空目标集非法**（§6.9 #4） | M2 |
| `uploadTextureRegion(tex, x, y, w, h, data, offset = 0)` | **原位**更新 level 0 子矩形，不销毁/重建纹理（§阶段 516） | 阶段 516 |
| `setRenderTargetSamples(tex, samples)` | 给**单个**离屏目标挂一张 multisample companion（`1/2/4/8`；返回是否真的生效，见 §6.10） | M34 |
| `bindTexture(prog, name, tex)` / `bindAttribute(...)` / `drawTriangles(...)` | 绑定与绘制 | M2 |

`NativeProgram3D` 暴露反射结果：`uniformNames` / `bindingNames` +（M3 新增）`bindingComponents`、
`bindingBaseTypes`、`bindingSizes`。引擎侧按这三张表决定走哪个上传入口——这是 #3 那条缺陷的修法，
不是可选的便利。

### 6.4 深度纹理

`OceanSurface.js` 的 depth-validated 折射（`main.js:117` 的 `uSceneDepth`）要采样场景深度纹理。Stage3D 无
深度纹理读回。E6 补全，完整语义包括：

**a. 深度格式 + 绑定**：`createTexture(DEPTH_COMPONENT16/24/32F)` + 作为 depth attachment 绑定（§6.1 层 2
(d) 表）。Metal `Depth32Float` / WebGL2 `DEPTH_COMPONENT*` / D3D12 `D32_FLOAT`。

**b. 深度纹理采样值语义**：采样深度纹理得到的是**非归一化深度**（ndc `z ∈ [0,1]`），要用
`linearDepth(z, near, far)` 反解回视图空间距离——OceanSurface.js:414 的 `linearDepth(textureLod(...).r)`
正是这个。E6 不能直接把采样值当「距离」用，要暴露 near/far 到 uniform。

**c. 深度比较采样 `sampler2DShadow`**（阴影映射需要，Ultra-Water 两处用）：OceanSurface.js:271、
UnderwaterPass.js:17 声明 `precision highp sampler2DShadow`，配合 `uShadowMap`（main.js:401 的
`sunLight.shadow.map.depthTexture`）。这是 ES 3.00 专属：比较采样在**采样时**做 `depth <= ref` 的硬件比较，
返回 0/1，替代 ES 1.00 的 `texture2DProj` 手动比较。Metal 对应 `MipmapFilter` + `CompareFunction`、D3D12
对应 `D3D12_COMPARISON_FUNC`，都要在纹理采样器状态里配。

**d. 深度 + 颜色同绑定的 framebuffer**：`main.js:116-117` 的 HDR RT 同时挂 color attachment（`RGBA16F`）
和 depth attachment（`DepthTexture`），渲染后 color 和 depth 都能被后续 pass 采样。E6 的 `Context3DNative`
要支持「一个 RT 同时产出可采样的颜色 + 深度」——这是 depth-validated 折射、阴影、SSR 的共同底座。

**e. 深度纹理的采样器区分**：深度纹理必须用 `sampler2D`（浮点读）或 `sampler2DShadow`（比较读）采样，
WebGL2 里深度纹理的 `texture-filterable` 有限制、Metal/D3D 也有对应约束，不能用普通颜色纹理的采样方式
直接对待。

**f. 真机结论（M3 补验，2026-11-02）——深度只当附件，别当采样器**：SPIRV-Cross 把 GLSL 的 `sampler2D`
静态映射成 `texture2d<float>`，它**不知道**绑定的是深度资源；Metal 里深度纹理是 `depth2d<float>`，
两个类型对不上，于是采样恒读 0（不报错，只是全黑）。所以：

- 现阶段的契约是**深度纹理 = 渲染附件**（遮挡/消隐正确），`sampler2D` 读深度**不支持**；
- 要读线性深度就把深度写进一张彩色浮点 RT（`oDepth = vec4(viewZ)`），这条在 M3 已验；
- 真要做比较采样（阴影）必须让作者显式写 `sampler2DShadow`，并在绑定时把 sampler 配上
  `CompareFunction`——那是后续阶段的事，不在当前通道里。

**g. 深度附件与模板槽必须同时清空**：金属校验会直接拒掉「`depthAttachmentPixelFormat` 是
`Depth32Float`、`stencilAttachmentPixelFormat` 还是默认值」的管线描述子
（`stencilAttachmentPixelFormat MTLPixelFormatDepth32Float is not stencil renderable`）。反之，
管线过了但 render pass 仍给 `stencilAttachment.texture` 赋值，Metal 会把**整条深度附件**静默忽略：
几何遮挡失效、画面看起来「深度没起作用」。`s3d_pass` 现在按「深度纹理的像素格式是不是打包的
`Depth32Float_Stencil8`」双向对齐，只在打包格式时才挂 stencil。

### 6.5 构建层（build.ts + build-tools）

1. **glslang + SPIRV-Cross 入 `build-tools/`**（与 `skia-src/`、`emsdk/` 同层），编出 native 静态库。
2. **注册具名开关**：`--features native-shader` → `ASC_USE_NATIVE_SHADER=1`，加入 `build.ts` 的 FEATURES
   注册表（[`enhancements.md`](enhancements.md) §1.4）。**可用目标**：native（Metal/D3D）+ web（透传）；
   **AIR 不支持**（§9）。
3. **清单字段**：`link-libs`/`link-paths` 增 glslang/SPIRV-Cross 的路径（native only）；web 目标**不链**
   （透传零依赖）。
4. **横幅点名**：开启时构建横幅 `== enhancements: native-shader (-D ASC_USE_NATIVE_SHADER=1) ==`，
   并明说这是 AIR 超集（[`enhancements.md`](enhancements.md) §1.4 的固定动作）。

### 6.6 运行时胶水（vendor/stage3d_*.cc）

- **Metal（第一批）**：`stage3d_glue.mm` 增 float RT 的 `MTLPixelFormat` 分支、MRT 多 color attachment、
  深度纹理、`[[instance_id]]`（已有，AGAL `iid` 就在用）；新增「原生 MSL 直接编译」入口（绕过 AGAL 翻译，
  直接把 SPIRV-Cross 产出的 MSL 喂给 `newLibraryWithSource:`）。
- **WebGL2（第二个免费点）**：`stage3d_webgl.cc` 增 `EXT_color_buffer_float` / `EXT_color_buffer_half_float`
  启用与查询；原生 shader 直通 `compileShader`（无交叉编译）。
- **D3D12（第三批）**：`stage3d_d3d.cc` 增 float `DXGI_FORMAT`、MRT（已有 `SV_TargetN`）、原生 HLSL 编译入口。

> **注意：`ASC_AGAL_TARGET` 与 E6 是两套东西。** `ASC_AGAL_TARGET` 选的是「AGAL 翻译到哪个目标语言」，
> E6 选的是「原生 GLSL ES 3.00 交叉编译到哪个目标语言」。二者**目标语言集合相同**（MSL/GLSL/HLSL），
> 但**源语言不同**（AGAL vs GLSL ES 3.00）。不要混在一个宏里。

### 6.7 运行时探测的编译面可达性（关键前置）

§7.4 拍板「运行时探测」，但 `getDefinitionByName` 在 as-aot 的实现（`emit.ts:3170` 的
`as_class_registry[]`）**只收进了编译面的类**；而 `getDefinitionByName("…NativeShaderRenderer")` 的参数是
**字符串字面量**，不在 `reach.ts` 的 AST 引用边里 ⇒ `--features native-shader` 开了，这个类也**进不了编译面**，
注册表里没有，探测照样抛 `#1065`。这与 `AGALTranslator` 的先例**本质不同**——后者是 as-aot 内建类，常驻编译面。

**已拍板（§12 ⑤）：选方案 2**——构建清单字段 `extra-roots: ["asaot.three.NativeShaderRenderer"]`
（+ CLI `--extra-roots a.b.C,d.E`，因为 `--air-app` 每次重写 `<Main>.build.json`，只存在于清单里的字段
在构建脚本里用不了）。不用 `[WasmExport]`：那个注解会被迫兼管两件事（JS 导出 / 闭包根），语义不单一。

as-built：`computeReachable(parsedFiles, mainClass, [...swcBaseRoots, ...cfg.extraRoots])`；只把名字塞进
根集合、**不解析路径**；去重；同名类不存在时**忽略不报错**（清单要能跨构建复用）。实测：`shader-m30` 的
`extra-roots` 文件里那一行确实把 `NativeShaderRenderer` 拉进闭包（65/123 sources）；单元组 `unit: reach/*`
三条断言（复活一个无引用类 / 只复活它自己 / 未声明类名被忽略）钉住。

### 6.8 着色器语言特性补齐（AGAL 表达不了、原生路径天然支持）

§4.3 列了 ES 3.00 独有特性，但没落到「功能」层面。这些是 GLSL ES 3.00 有、AGAL 没有、Ultra-Water 实际
用到的语言特性，E6 原生路径**天然支持**（直接把作者 GLSL ES 3.00 源码交给后端），但要在文档里列全，
避免「以为支持了、实际漏了」：

| 特性 | Ultra-Water 出处 | AGAL | E6 原生路径 |
|---|---|---|---|
| **实例化**（`gl_InstanceID` / `instanceMatrix`） | terrain.js:256 `InstancedMesh`、terrain.js:170/175 `instanceMatrix` | 无（GLSL 档对 `iid` 响亮拒绝：`gl_InstanceID` 是 `int`，AGAL 的 `iid` 是 `float4` 广播，GL 侧尚未接） | Metal `[[instance_id]]`（已有）、WebGL2 原生、D3D12 `SV_InstanceID` |
| **顶点纹理采样**（vertex texture fetch） | OceanSurface.js:223-225 顶点里 `textureLod` 位移 | 有（AGAL4 `tld` → `textureLod`，顶点阶段） | ES 3.00 核心特性，三端原生 |
| **阴影比较采样** `sampler2DShadow` | OceanSurface.js:271、UnderwaterPass.js:17 | 无（AGAL 没有比较采样器：只能 `texture()` 后手写比较） | §6.4(c) |
| **整数类型 + 位运算** `uint`/`uvec2`/`^`/`>>` | OceanSim.js:38/41/51 PCG 哈希 | 无（AGAL 无整数） | ES 3.00 核心，三端原生 |
| **整数坐标采样** `texelFetch` | OceanSim.js:132/163/164、UnderwaterPass.js:127 | 无（只有归一化 `tex`） | ES 3.00 核心 |
| **显式 LOD** `textureLod` | 遍布 OceanSurface/Caustics/atmosphere/UnderwaterPass | 无（`tex` 隐式 LOD） | ES 3.00 核心 |
| **立方体贴图** `samplerCube` | OceanSurface.js:278、UnderwaterPass.js:101 | 有（M25 已做 cube map） | 已有，无需新增 |

**注意顶点纹理采样的精度坑**：ES 3.00 里顶点纹理采样的 LOD 是**恒定 LOD**（`textureLod` 显式指定），
OceanSurface.js 正是用 `textureLod(uDisp0, xz/uLength.x, max(lod.x,0.0))` 显式 LOD 做 band-limited 位移。
Metal/D3D 的顶点阶段采样无此限制，但 WebGL2 有 `MAX_VERTEX_TEXTURE_IMAGE_UNITS`（≥ 16）要查询，且顶点
采样不参与 mipmap 自动选择（必须显式 LOD）——这与片元采样语义不同，E6 不能把片元采样器的状态照搬到
顶点采样器。

**结论**：E6 的价值不只是「换掉 AGAL」，而是**解锁这 7 类 AGAL 表达不了的语言特性**。它们不需要新的
后端 API（底层 GPU 都有），只需要 E6 的「GLSL ES 3.00 直通」把它们从「AGAL 死规范」里放出来。

### 6.9 通道约束清单（M3 + FFT 海洋实测倒推，2026-11-02）

这五条都不是「没实现」而是「这么写就错」——都由 `apps/shader-m31` / `apps/ocean-m32` 的实际崩溃或
静默黑屏逼出来，写进契约，别再踩：

| # | 约束 | 症状（看到的） | 正确写法 |
|---|---|---|---|
| 1 | **顶点属性建议给 `layout(location = N)`**（未装饰的输入会被按声明顺序**自动钉** location，最多 32 个） | `MSL(vertex) compile failed: invalid type 'vs_main_in' of input declaration with attribute 'stage_in'` / `field with missing attribute 'attribute'` | 仍然写 `layout(location = 0) in vec3 aPos;`，按 0..n 连续编号——自动钉位是**兜底**（`pin_stage_input_locations`），不是推荐写法：隐式编号一旦改声明顺序就会整体错位，而这类错位只在画面里显形 |
| 2 | **读 `uniform` 的 GLSL 辅助函数不翻译** | `cannot bind reference in address space 'constant' to object in default address space` | 内联；或先把 uniform 抄进局部 `vec3 w = uFoo;` 再传给函数（局部量在 `thread` 地址空间） |
| 3 | **整数 uniform 不能走 `setUniform1f`** | 值 2 传进去，shader 里读到 `1073741824`（`2.0` 的 IEEE 位模式） | `Context3DNative.setUniformInts(program, name, values)`；绑定反射里 `base_type` 决定派发，`components`/`size` 决定是 `setUniform1f..4f` / `setUniformFloats` / `setUniformMatrix4` |
| 4 | **不能给「空」渲染目标集提交绘制** | Metal 绘制中止、进程崩在 `MTLResourceListAddResource` 附近 | 读后台缓冲用 `setBackBuffer()`（或 `setRenderToBackBuffer()`），不要 `setRenderTargets([], null)` |
| 5 | **`drawToBitmapData` 的目标位图可以比后台缓冲小**（本次修的编译器缺陷） | 读回结果对，但**下一帧**崩在 Metal 内部（method cache corrupted），像「Metal 的 bug」 | 拷贝按**目标位图**尺寸裁剪（`min(bb, dest)`）；以前按后台缓冲全量写，64×64 探针写穿 256 KB 堆缓冲 |

第 5 条是 `Context3D.drawToBitmapData` 的**语义缺陷**而不是通道问题：AIR 的 `drawToBitmapData` 要求目标位图
不小于后台缓冲，我们放宽成「重叠区拷、其余保持原值」，但**绝不越界写**。这条缺陷从第一个读回探针起就在，
只是探针紧接着退出、堆损坏没来得及显形——被 34 pass/帧的海洋抓住。

### 6.10 离屏 MSAA：`setRenderTargetSamples`（M34，enhancement）

默认（`ASC_S3D_MSAA`）只多重采样**drawable**；离屏目标在 M10 被钉死 1 采样（D54/D55）。离屏链的
应用（ocean-m34）确实需要边缘抗锯齿，所以 M34 补一个**逐目标**旋钮：

```as3
var ok:Boolean = ctxNative.setRenderTargetSamples(waterTex, 4);   // 1/2/4/8
```

**语义**：为这个目标分配一张同尺寸、同格式的 multisample companion（`dirty` 标记是否还有未解析的
样本）；之后的 pass 如果**所有附件采样数一致**就画进 companion，否则退回 1 采样（不报错、不退性能）；
resolve 是**惰性**的，在「采样绑定 / `bindTexture` / `get_render_target` / `generateMipmaps` / 帧 flush」
五处入口之前做，所以应用读到的永远是单样本目标，不需要知道 companion 存在。

**为什么逐目标而不是全局**：全屏数据 pass（FFT 图集、测光网格、bloom 金字塔）由全屏 quad 覆盖，
每个样本拿到 bit-identical 的值，多采样只多花显存与一次 resolve。**为什么必须连深度一起挂**：
Metal 要求一次 pass 的所有附件采样数相同。**为什么 `generateMipmaps` 要改成编进当前批次**：
以前它自己提交一个 immediate command buffer，MSAA 下会与前面的绘制**乱序**（mip 链从空目标生成）。

**实测判据**（ocean-m34，冻结时间 + 同一相机）：off vs 4x 差 1.58% 像素、均值 0.185，
92.5% 的差异落在强边缘；Breakers 视图 1.12%、硬台阶像素 -1.8%。差异落在平面上就说明挂错了东西。

**边界**：`setRenderTargetSamples` 不改 drawable（那个仍归 `ASC_S3D_MSAA`）；`renderOverride` 的 pass
（阴影 prepass、`drawToBitmapData`）永远 1 采样（D54）；目标重建后 companion 会丢，调用方要重推一次。

### 6.11 WebGL2 直通臂：同一份 GLSL ES 3.00，不经过 SPIR-V（2026-11-03）

原生通道原先只有 Metal 一条臂，web/wasm 构建**拒绝** `--features native-shader`，于是 M30/M31/M32/M33/M34
五个 demo 被判成「只能原生」。本轮复核认定这条判定是错的：作者写的是 **GLSL ES 3.00 源语言**，而 GLSL ES
3.00 正是 WebGL2 的原生着色语言——把它翻译成 MSL 再在浏览器里跑，等于绕地球一圈。

**结论：wasm 也允许 `native-shader`，但两条臂的编译输入不同。**

| | native（Metal / D3D12） | wasm（WebGL2） |
|---|---|---|
| 编译链 | glslang → SPIR-V → SPIRV-Cross → MSL/HLSL | **无**：ES 3.00 源码直接 `glCompileShader` |
| 链接的工具库 | 链接 `vendor/glslang`、`vendor/SPIRV-Cross`（宿主档案） | **不链接**（`shader_compiler.cc` 不编，wasm 里没有 SPIRV-Cross） |
| 反射来源 | SPIRV-Cross 的 `spvc_*` 资源列表 | **驱动**：`glGetActiveUniform` / `glGetActiveAttrib`（链接后的 program） |
| 槽位语义 | `spvc_compiler_msl_get_automatic_resource_binding`：`[[buffer(N)]]` / `[[texture(N)]]` | 同一语义：**按 (kind, stage) 各自从 0 编号**（见下） |
| 上限 | **宿主暂存表**（不是 SPIRV-Cross 的 31）：松散 uniform **Metal 64 / D3D12 128 / WebGL2 128 槽/stage、每槽 256 字节**；block Metal 16 / D3D12 8 / WebGL2 8 每 stage；采样器 16/stage。Metal 臂把每 stage 的全部松散 uniform 打包进**一个** `constant s3dLooseUniforms& [[buffer(0)]]`（成员位于 `slot*256` 字节），所以 31 项 buffer 表不再限制松散 uniform 个数；block 重编号到 buffer(1) 起（顶点阶段最多 22，给 `S3D_STREAM_BASE`(23) 之后的顶点流让路，见 §6.14 / §6.30） | 16 texture unit（两 stage **共享**一个全局 unit 命名空间）；松散 uniform 128 槽 / 256 字节；block 8/stage |

`test/unit/native-shader.ts` 把这段契约钉成四条：wasm 接受该 feature、wasm 不编 `shader_compiler.cc`、
wasm 不链 `glslang`/`SPIRV-Cross`、native 在有档案时仍编 shim。

**接线（`vendor/stage3d_webgl.cc`，全在 `S3DContext` 内）**：`s3d_native_use` 建程序、`s3d_native_uniform`
按 (stage, slot) 暂存 **256 字节**载荷（越界槽位 / 超限载荷**报错返回 0**，由 AS3 层抛异常，不再静默丢）、
`s3d_native_block` 上传 std140 块并绑到 UBO binding point `stage*8+slot`、
`s3d_native_bind_texture` / `s3d_native_set_sampler_state` 记绑定、
`s3d_native_set_targets` / `s3d_native_target_create` 建 FBO、`s3d_native_reflect` 顶替
`asc_shader_translate` 填同一份 `asc_shader_program`（`translatedVertex/Fragment` 就是作者源码本身，
`asc_shader_backend_info` 如实报「driver reflection」）。`s3d_native_layout` 在 Metal 侧是 **no-op**
（绑定已被 SPIRV-Cross 烘进 `[[buffer(N)]]`），在 WebGL2 侧是必修的一步（GL 的 uniform 按**名字**寻址）。

**三条「编译过、结果错」的坑**（都只在 WebGL2 出现，Metal 侧结构上不存在）：

1. **反射必须在链接之后的 program 上做**。GLES3 里 `glGetActiveUniform` 是 program 级的，先对着编译好的
   shader 对象问会一直答「没有这个 uniform」。同一处还要把每个 program uniform 归属到 stage——由
   `s3d_declares_uniform(vs, name)` / `(fs, name)` 扫源码完成，所以 `setUniform` 的 (stage, slot) 与
   Metal 的 `[[buffer(N)]]` 同键。
2. **槽位按 (kind, stage) 编号，不是跨 kind 连续编号**。第一版跨 kind 连续编号，于是「几个 uniform + 几个
   sampler」的程序里 sampler 拿到 slot 8..10，而采样器表只到 7 —— 天空程序因此在未绑定的 unit 上采样，
   整片海洋渲染成**黑色且 `glError == 0`**。同一处还有第二个上限：绑定循环遍历的是 `S3D_MAX_TEX`（8，
   AGAL 的纹理寄存器上限），而原生程序的采样器上限是 16，`ocean-m32` 的水面程序声明 10 个 —— 超出的
   slot 每次都被静默跳过，读到的位移图是「常数」（画面是平静水面、读回极差 0/255）。
3. **正面朝向（front face）要翻转，而不是补全剔除模式**（阶段四百九十四 订正了根因，见 §6.21）。AGAL 的
   GLSL 顶点级会把裁剪空间 Y 取反，所以 `GL_CCW` 恰好等于 Stage3D 的正面；原生程序自己写
   `gl_Position`、没有那次取反，同一批三角形在 GL 眼里绕序相反。**补全 cull 模式能救回 dM30 的四边形，但
   `gl_FrontFacing` 仍是反的** —— ocean-m34 的水面 pass 于是把每个片元判成「水面下侧」（49.9% underside /
   0.2% top side，自检红），当时改了一行 `glFrontFace(c->nativeMode ? GL_CW : GL_CCW)`。**那行只修了
   绕序**：原生臂缺的是同一次裁剪空间 Y 取反，画面仍是整幅上下颠倒的（nyc-m36 的 web 构建实测）。现在
   `s3d_flip_clip_y` 把同一句取反注入原生顶点源，两臂的 `glFrontFace` 都是 `GL_CCW`（§6.21）。

**验收**：五个 demo 全部在真浏览器里自检绿 —— `shader-m30`（`#version 300 es` 直通、中心像素
`#804020`）、`shader-m31`（float32/half/MRT/depth/texelFetch/uint）、`shader-m33`（helpers/导数/混合/
离屏/图集）、`ocean-m32`（FFT 位移极差 `-1.498..1.420 m`，spread 186/255）、`ocean-m34`（7 条自检全 PASS：
位移 `-10.0..10.0 m`、sky LUT `0.078..20.0`、反射 `0.235..10.0`、caustics `0.000..1.042`、水面覆盖
49.9%/0.2%、光柱、从下方）。**剩余差异如实登记**：WebGL2 的 `setRenderTargetSamples`（§6.10）仍是
「拒绝并报明」（离屏 MSAA 需要 multisample renderbuffer + `glBlitFramebuffer` 解析，而解析必须与 pass 链
交织，不是逐贴图开关），页面会打印一行注明边缘保持单采样。

---

### 6.12 D3D12/HLSL 直通臂（M5，2026-11-14）

原生通道的第三条臂：`stage3d_d3d.cc` 上同一份 GLSL ES 3.00，走 glslang → SPIR-V → SPIRV-Cross →
**HLSL** → `D3DCompile`。**验收**：Windows AOT 构建下 `apps/shader-m30` 15 项 PASS，`drawToBitmapData`
读回中心 `#804020`、3/8 处 `#31190c`（`uColor.rgb * vUV.x` 的两个采样点），与 Metal 臂逐位同色。

**通道为什么只需要两样新东西。** 原生程序就是一个普通的 `S3DProg`：`s3d_compile` 用同一套 FNV-1a
源哈希缓存、同一套 PSO 缓存、同一套 `TEXCOORD{slot}` 输入布局、同一套 `register(b0)` 根签名，`D3DCompile`
拿到的输入（`vs_main`/`fs_main` + HLSL 文本）与 AGAL 档完全同形。AGAL 有而我们没有的只有「256 个寄存器
的槽位是编译期已知的」这一件事，于是新增的正好两项：

- **`$Globals` 的字节偏移**，由 `D3DReflect` 回答（`s3d_native_reflect_stage` + `s3d_native_resolve` 按名字
  对齐）。手算不可行：HLSL 的 cbuffer 有自己的打包规则（`float3` 后面紧跟一个 float、矩阵行 16 字节对齐），
  猜出来的偏移「编译过、采样到别的 lane、一声不响」。
- **每 stage 一份暂存块**（`S3D_CB_REGION` 一整片），每帧第一次画之前整体 memcpy 进与 AGAL 共享的
  bump allocator。两通道共用同一个分配器是有意的：它们从不同时绘制。

`s3d_native_layout` 在本后端是**必修**（Metal 侧 `[[buffer(N)]]` 已烘进源码，是 no-op），但只需按名字
对上偏移；`s3d_native_uniform` 按 `(kind == uniform, stage, slot)` 命中后写入、并夹到该变量的字节数。

**五个真缺陷，全部属于「编译过、结果错/空」这一类**（每个都有实测记录）：

1. **联合 image-sampler 的 binding 全塌成 0。** `spvc_compiler_build_combined_image_samplers` 生成的
   每个 combined image-sampler 在 OpenGL 模式下都**没有** binding 装饰，而 `spvc_hlsl_resource_binding`
   以 `(set, binding)` 为键——两张纹理于是被钉到同一个 `t1`。修法是生成前先
   `set_decoration(SpvDecorationBinding, i)`，再按同一个 `i` 设 `srv/sampler.register_binding`。
2. **GLSL ES 3.00 的 attribute 没有 Location 装饰。** glslang 不给（`layout(location=N)` 才给），而
   `spvc_compiler_get_decoration` 对缺失的装饰返回 0，于是 `in vec3 aPos; in vec2 aUV;` 反射成 **aPos=0
   且 aUV=0**，而 SPIRV-Cross 实际写的是 `aPos : TEXCOORD0, aUV : TEXCOORD1`——宿主按反射的 slot 绑流，
   两条流喂了同一份数据。修法是**生成前两遍**钉 location（先收集未装饰输入的 SPIR-V id 排名，再统一写入；
   一遍版会让被排到的那个看起来「已装饰」）。
3. **HLSL 矩阵必须声明 `row_major`（最贵的一个）。** SPIRV-Cross 把 GLSL 的 `M * v` 译成
   `mul(v, M)`，只有当矩阵以**转置**形式到达时才等价；而本项目（以及 Metal 臂、AGAL 臂、three.js 约定）
   上传的都是**列主序**字节，于是乘积静默变成 `Mᵀv`。四边形那种「各分量一致」的矩阵看不出差别，
   换成真实相机矩阵就把整个场景推出裁剪空间：**整帧全黑、D3DCompile 不报错、PSO 建成功、uniform 读回
   全对**。判据是三个探针：`uColor` 进片元着色器→像素正确；把顶点位置换成 `vec4(aPos*0.5,1.0)`
   （不读矩阵）→立刻出画面；读 `M[3].z`、`M[2].z` 三个元素→数值全对。修法是在 shim 里把 HLSL 的
   矩阵**声明行**加上 `row_major`（不改数据、不改乘法）：同一份列主序字节于是被读作转置矩阵，
   `mul(v, M)` 变成 `M * v`，AS 侧的契约与 Metal 臂完全一致，嵌套乘积也自洽（HLSL 的 `mul(A,B)`
   无论存储类都是逻辑乘积）。
4. **`skia.lib` 自带一份 SPIRV-Cross。** `llvm-ar t` 能看到 `spirv_cross.spirv_{glsl,msl,hlsl,reflect,...}.obj`，
   与我们新编的 `spirv-cross-glsl.lib` 一链就 `duplicate symbol: spirv_cross::CompilerGLSL::emit_resources`。
   Skia **没有** `spirv_cross_c.obj`（C 分发器不在里面），所以修法是在 `build-tools/shader/build-win.sh`
   里加 `-DSPIRV_CROSS_NAMESPACE_OVERRIDE=asc_spvc`：我们那份 C++ 后端改名进 `asc_spvc` 命名空间，
   `extern "C"` 的 `spvc_*` 入口不受影响（Skia 没有），两份因此可以共存。`src/build.ts` 编 shim 时
   带同一个宏。
5. **PSO 的 `RTVFormats[0]` 必须是目标真实的 DXGI 格式。** 原生通道能建任意格式的目标（§6.1 层 2），
   而 `CreateGraphicsPipelineState` 在 `RTVFormats[0]` 与绑定的 view 不一致时**直接失败**——不是警告。
   缓存键里因此带完整的 `DXGI_FORMAT`，不再是「半浮点 / 8 位」的布尔。

**能力边界（如实登记，不静默）**：

| 项 | 本后端状态 |
|---|---|
| 颜色附件 | **一个**。`s3d_native_use` 在 `ncolor > 1` 时 upfront 拒绝并报明（PSO 只绑一个 RTV，声明 `SV_Target1` 的程序根本建不出来） |
| `setRenderTargetSamples` | **报明不支持**，目标恒为单采样（多重采样要多重采样资源 + resolve pass，与 pass 链交织，不是逐贴图开关） |
| `generateMipmaps` | D3D12 没有 blit 式生成（D3D11 的 `GenerateMips` 已删），走 **CPU box filter + 逐级上传**，只支持 4 字节 BGRA8；其他格式报明、不半填（半填会让 mip 采样读到未初始化层级） |
| 显式 `cbuffer` | 只支持松散 uniform 落 `$Globals`（b0）。shim 把显式块抬到 b8+，本后端无对应槽位 → 报明而非丢弃 |
| 深度纹理 | 仅作渲染附件（与全项目口径一致），不做 `sampler2DShadow` 比较采样 |
| 浮点/整数目标 | 支持（`s3d_create_texture_fmt` 的 fmt id 0..10 → DXGI），PSO 按真实格式分档 |

**构建侧**：`build-tools/shader/build-win.sh` 收 `ARCH=32|64`（→ `windows-x86` / `windows-x64`），
Windows 档案必须叫 `NAME.lib`（**不带 `lib` 前缀**，MSVC 的 `-lNAME` 会自己补 `.lib`）。另有两处
「链接清单只有一份、四个宿主都得成立」的收尾：① glslang 的 `MachineIndependent` / `GenericCodeGen` /
`OSDependent` 在本构建里并进了 `glslang.lib`，而 macOS 的档案集为它们各留了一个**单成员 stub 档案**
（`libMachineIndependent.a` 就是 `stub.cpp.o`）——照做，否则任何按名字列全集的清单（如
`examples/native-shader-probe.build.json`）在 Windows 上会以 `could not open 'MachineIndependent.lib'`
死在一个符号都没解析之前；② 该示例清单原来把 `../vendor/shader/lib/macos-arm64` 写死，Windows 上
还得另给 zlib——现在改 `${host}` + `${win:z}`，一份清单四个宿主通用。

---

### 6.13 uniform block：`setUniformBlock`（P2）

`layout(std140) uniform Block { ... }` 是一条**独立的**通道，不是「大号 uniform」：

- **反射**：`shader_compiler.cc` 把 block 报成 `ASC_SHADER_KIND_BLOCK`，`binding` 是它的
  `[[buffer(N)]]` / `bN` 槽位，`size` 是**字节数**（`spvc_compiler_get_declared_struct_size`，即作者写的
  std140 布局）。WebGL2 臂由驱动回答同一份表（`GL_ACTIVE_UNIFORM_BLOCKS` +
  `GL_UNIFORM_BLOCK_DATA_SIZE`），slot 按 (kind, stage) 各自从 0 编号。
- **上传**：`Context3DNative.setUniformBlock(program, name, data:ByteArray)`。载荷是**作者自己的字节**，
  小端（即 GPU 读的口径；AS3 默认 `Endian.BIG_ENDIAN`，写入前要 `data.endian = Endian.LITTLE_ENDIAN`）。
  长度**短于**反射字节数 → 抛 `ArgumentError`（不零填充）；长于 → 只上传 block 的字节数（尾部是作者
  多写的填充）；block 名不存在 → `ArgumentError #2008`；block 反射不出大小 → `Error`（不猜布局）。
- **后端**：Metal 用 `newBufferWithLength:`（按 block 字节数向上取 16 对齐）并在绘制时绑到反射槽位；
  WebGL2 `glBufferData` + `glBindBufferBase(GL_UNIFORM_BUFFER, stage*8+slot)`，binding point 由
  `s3d_native_layout` 用 `glUniformBlockBinding` 钉一次；**D3D12 走 root CBV**（2026-12-11 补齐，见下）。
- **为什么 `useProgram` 会释放 block**：block 与松散 uniform 共用 Metal 的 buffer 参数表，一个旧程序的
  block 留在 `buffer(2)` 上会被**下一个**程序的 `buffer(2)`（可能是另一个松散 uniform）读到。所以切换
  程序即释放，引擎因此必须在**每次 draw 之后重新上传**（`NativeShaderRenderer.setUniformBlock` 把载荷
  记在 material 上并逐 draw 重放）。

**D3D12 臂（2026-12-11 补齐）**。HLSL shim 把显式 block 钉在 `register(b8+i, space0)`
（`shader_compiler.cc` 的 `HLSL_UBO_REGISTER_BASE`），而反射报的 `binding` **就是那个 b 寄存器号**，所以
`s3d_native_block(ctx, stage, slot, ...)` 的 slot 不需要再查表：

- root signature 在原有 4 个参数（b0 VS / b0 PS / SRV 表 / sampler 表）**之后**追加 2×8 个 root CBV
  （b8..b15，两个 stage 各自 visibility——与 b0 同理：HLSL 在两个 stage 声明同一个寄存器，D3D12 只在
  两个参数的 visibility 不重叠时接受）。原有参数下标 0..3 不动，旧路径不受影响。
- 载荷按 **draw 版本化**拷进每帧一块上传缓冲的 bump 区域，与 `$Globals` 同理：D3D12 在**执行**命令列表时
  才读常量，一个被后续 draw 改写的区域会让前一个 draw 读到后一个的字节。区域大小取
  `align256(max(载荷, D3DReflect 报的 cbuffer 大小))` 并整块清零——短载荷不会让尾部读到上一个区域的残留。
- 绑定只覆盖**当前程序声明的寄存器**（`s3d_native_reflect_stage` 记 `GetResourceBindingDescByName` 的
  `BindPoint`）：未声明的不碰，声明了但本帧没上传的绑一块恒零缓冲（读零，而不是别的 draw 的残留）。上传时
  记下程序指针，跨程序不串——另一个程序的 block 字节对这个 shader 就是陌生人。
- **仍然拒绝**：寄存器落在 b8..b15 之外、当前程序的该 stage 没有声明这个 cbuffer、载荷为空——都返回 0 +
  文案，由 AS3 层抛异常。cbuffer 没写进去时 shader 读零，看起来和 shader 写错一模一样，所以不静默。

**判据**：`apps/shader-m33` 第 F 组（vec4 + mat4 + float 的 84 字节 block，读三处不同偏移）——
Metal、WebGL2 与 **D3D12** 都读回 r=32 / g=64；`examples/native-shader-probe.as` 钉 CPU 侧（block 反射
kind/字节数、未知名字、短载荷、无后端四种表现）。D3D12 的**顶点阶段**路径另做过一次带反向对照的实测
（VS 用 block 成员缩放四边形：读到上传的 0.5 ⇒ 满屏并读回原色，读零 ⇒ 退化变黑），确认顶点 root CBV 拿到的
就是上传的字节，而不是恰好非零的垃圾。

### 6.14 容量口径：宿主暂存表 vs SPIRV-Cross 的 31

文档曾经把「31 buffer / 31 texture（每 stage）」写成宿主能力——**那是错的**：31 是 SPIRV-Cross/Metal
自动绑定编号的上限，宿主自己还有一张暂存表。现状（两臂一致，且**越界即报错，不截断**）：

| | 每 stage 槽位 | 每槽载荷 | 备注 |
|---|---|---|---|
| 松散 uniform | Metal 64 / D3D12 128 / WebGL2 128 | 256 字节（64 字） | Metal `S3D_MAX_NATIVE_UNIFORM`=64（`pack_msl_loose_uniforms` 与预编 shader_compiler 表绑定，本次不动）；D3D12 `S3D_MAX_NVAR`/`S3D_MAX_NRV` 64→128 且 `varIdx` 改 `short`、WebGL2 `S3D_MAX_NATIVE_UNIFORM` 64→128（批 38 v0.4.501，见下节）；单变量 payload 上限仍 64 字，`setUniformFloats/Ints` 仍限 64 字/次 |
| uniform block | Metal 16 / D3D12 8 / WebGL2 8 | block 自身的字节数 | 见 §6.13；D3D12 落在 b8..b15（`S3D_MAX_BLOCKS 8`/stage）；Metal 重编号到 buffer(1) 起（顶点阶段 ≤ 22） |
| 采样器 | Metal 16 / D3D12 16 / WebGL2 16（两 stage **共享** 16 个 GL unit） | — | WebGL2 按 stage 首尾相接铺开，超 16 报一次；D3D12 每 stage 一张 16 项的表，采样器堆 `64 × 2 × 16 = 2048` 描述符（阶段四百九十二把它从 8 拉到 16，见 §6.19） |

Metal 臂的松散 uniform **不再按 `[[buffer(N)]]` 逐个编号**：SPIRV-Cross 给每个松散 uniform 分配一个 buffer
参数，而 Metal 的 buffer 参数表只有 31 项（0..30），35 个松散 uniform 的城市片元着色器直接编译失败
（`'buffer' attribute parameter is out of bounds: must be between 0 and 30`，阶段五百零九实测）。
`shader_compiler.cc` 的 `pack_msl_loose_uniforms` 把同一 stage 的松散 uniform 收进**一个**常量缓冲
`s3dLooseUniforms`（`[[buffer(0)]]`，成员位于 `slot*256`），反射槽位变成稠密 0..N-1；宿主按槽暂存后
整套绑定：`slots*256 ≤ 4 KB` 走 `setBytes`（内联进命令缓冲，无分配），更大则用 MTLBuffer 并在 dirty 时重建。
uniform block 重编号到 buffer(1) 起（顶点阶段上限 22，避开 `S3D_STREAM_BASE 23` 之后的顶点流）。
越界仍**报错**（`s3d_native_uniform` 返回 0，AS3 层抛异常），不是截断——早期版本「slot > 15 就静默 return」
曾让一个 20 个松散 uniform 的城市着色器丢掉 4 个（含 `uExposure`），画面全黑且无任何报错。D3D 臂用按名反射表（批 38 起 `S3D_MAX_NRV 128`），仍会拒绝越界与 `$Globals` 区域外的写入。

---

### 6.15 原生通道多渲染目标（阶段四百七十七，v0.4.459）

**能力面**：`Context3DNative.setRenderTargets` 的附件上限由 4 抬到 8。AGAL 臂（`Context3D.setRenderToTexture` 第 5 参）**保持 AIR 的 `[0..3]` 与 `#3770`** —— 那是 adl 51.4.1 实测的语义，改它等于改写 AIR 已定义行为；原生通道没有 AIR 对应物，8 是增强。

**D3D12**：此前 `s3d_native_use` 对 `ncolor > 1` 硬拒、`s3d_native_set_targets` 只绑 `colors[0]`，原生 MRT 在 Windows 上完全不可用。现在后端有自己的附件表（`nativeColors[8]`），PSO 的 `RTVFormats`、绑定与 clear 都按它走。

**Metal**：修一处静默丢 draw 的缺陷 —— PSO 变体键只含附件 0 的格式，而 `s3d_make_pso` 烘的是全部附件；两个只在上层附件不同的目标集会共用一条管线，被 Metal 拒掉整笔 draw。变体键现在带附件 1..7，用显式槽位而不是哈希：这里的冲突是静默错管线，不是缓存未命中。

**三后端共性**：`nativeNColor` 此前被「程序输出数」与「已绑目标数」两个写点共用，后写者覆盖前者（典型顺序 `setRenderTargets` → `useProgram` → `draw` 下程序数赢）。现在拆成 `nativeProgNColor` 与 `nativeNColor`。原生通道的 draw 门与 AGAL 臂方向相反：绑得比程序写得多合法（各附件自己 load/store，多出的保持原内容），程序写得比绑得多必须报明并丢 draw。

**实测**：`examples/s3d-native-mrt.as`（D3D12）—— 附件 0 红、附件 1 绿（半浮点，证 PSO 按各自格式烘 `RTVFormats`）、9 附件报 `#2004`、8 附件接受、2 输出绑 1 目标丢 draw、绑 3 目标时第三个保持内容。Metal 与 WebGL2 两臂补测时各暴露一个缺陷（已修），见 §6.18。

**构建约束**：原生通道 + Skia 在 `windows-x64` 下符号冲突（Skia 自带 `spirv_cross.lib`，与 shader 库的 `spirv-cross-*.lib` 重复）；`windows-x86` 不冲突，探针因此用 `architecture: "32"`。

**本轮未做**（同一优先级下的剩余项）：D3D12 per-stage 采样槽（当前两阶段共享 8 个索引空间）、caller 深度纹理真实绑定（仍当布尔、自建 D24S8）、非 BGRA8 的 `generateMipmaps`、AGAL 臂逐 slot blend/writeMask、静默钳制改报错。

### 6.16 caller 深度纹理、per-stage 采样槽、钳制与通道复位（阶段四百七十八，v0.4.460）

**caller 深度纹理**。`s3d_native_set_targets` 此前把 depth 参数当布尔传给 `s3d_set_render_target`，由它自建一块私有 D24S8，指针本身从不保存也不绑定 —— 一个想要真深度附件（之后要采样，或格式要与 PSO 的 `DSVFormat` 一致）的原生 pass 拿到的是一块无关的私有缓冲。现在深度纹理按它自己绑定（`nativeDepth`），没有 DSV 视图或尺寸与颜色附件不符时报明并关掉深度；只声明要深度而没给纹理的 pass 仍走私有 D24S8，那是 AGAL RTT 路径的形状，属于 AIR 语义。

**per-stage 采样槽**。D3D12 原生通道此前与 AGAL 臂共用一张 8 项索引空间（root parameter 2/3，`ShaderVisibility ALL`），`s3d_native_bind_texture` 直接丢弃 stage —— 顶点 `t0` 与片元 `t0` 是同一张纹理。改成每阶段一张表后遇到一个硬约束：**VERTEX-only 的 register 范围不能与 ALL-visible 的重叠**，D3D12 直接拒绝签名。所以现在**没有 ALL 表**：root parameter 2/3 分别是 VS/FS 的 SRV 表，两张采样器表接在 block CBV 之后；AGAL 臂对两张表绑**同一个块**，这正是 Stage3D 的共享索引空间，AGAL4 的顶点 `tld` 也仍然读得到（那张表现在是 VERTEX-visible 而不是 PIXEL-only）。采样器堆是另一处硬约束：`256 x 8 = 2048` 正好是 `D3D12_MAX_SHADER_VISIBLE_SAMPLER_HEAP_SIZE`，每块变 16 项（VS 8 + FS 8）后不同状态向量的缓存必须折半到 128。

**钳制改报明**。三后端的 `ncolor > 8`、WebGL2 的 slot 越界此前静默截断；现在程序声明超过 8 个颜色附件直接拒绝（不是截断），目标集超过 8 个报明丢弃了哪些。`Context3DNative.setRenderTargets` 在 AS3 侧本来就抛 `#2004`，后端这两条是 C 调用方绕过它时的防线。

**通道复位**。Metal 与 WebGL2 的 `nativeMode` 此前没有复位路径：跑过一个原生 pass 之后切回 AGAL 程序，`nativeMode` 仍为 1，于是 AGAL draw 会走进原生分支的每一个读点。两者的 `s3d_native_use` 都在调用 `s3d_compile` **之前**设 `nativeMode`（函数内建的种子管线要读它），不能照搬 D3D12 在 `s3d_compile` 开头无条件清零的做法，于是改用一次性标志 `compilingNative` 区分。

**WebGL2 `glDrawBuffers`**。原生目标集按身份缓存，其 draw buffers 只在创建时设一次，而 AGAL 的组合 FBO 每次绑定都重申；别的 pass 改过之后复用这个 FBO 会写错附件，现在每次绑定重申。

**实测**（`examples/s3d-native-mrt.as`，D3D12）：新增第 5 项 —— 顶点阶段 `uTexV` 绑红、片元阶段 `uTexF` 绑绿，读回为黄 `0xFFFF00`（共享索引空间下两者会撞同一槽位，结果是纯红或纯绿）。Metal 臂补测同项 PASS（§6.18）。

**没做**：AGAL 臂的逐 slot blend/writeMask —— AIR 的 `setBlendFactors` 作用于全部附件，`IndependentBlendEnable = FALSE` 是正确对齐而不是缺陷；需要逐附件混合的是原生通道（`native-shader.md` §6.5 b），而那要新增 AS3 API。另一项是 D3D12 非 BGRA8 的 `generateMipmaps`（当前只生成 8 位 BGRA8，其余格式报明 levels above 0 未初始化）。

### 6.17 非 BGRA8 的 mip 链，以及原生通道 mipfilter 的静默降级（阶段四百七十九，v0.4.461）

**mip 链**。`s3d_generate_mips` 此前只认 8 位 BGRA8，其余格式一律报明「levels above 0 stay uninitialised」。挡住它的其实是两件事而不是一件：`s3d_readback_into` 与 `s3d_upload_region` 的 row pitch 和 memcpy 都硬编码 4 字节/像素（它们的 D3D footprint 本来就用 `t->format`，只有 stride 是错的，半浮点会按一半步长读写）；box filter 用 `uint32_t` 累加，装不下半浮点。现在两个函数按 bpp 参数化，8 位调用方走包装保持原样；filter 走 `s3d_mip_format` → 浮点 load/store，**BGRA8 的整数路径原样保留**——现有示例量的就是它的截断舍入，换成浮点会移动那个舍入。

**顺带修的根因**。探针第一次读回 level 6 得到的是纯绿 1.0 而不是 0.5，而 CPU 侧打印出来的 level 6 正是 0.5。定位到 sampler：`s3d_write_sampler_state` 把 MIPNONE 表达为 `MaxLOD = 0`（这是 AIR 语义，也是 chain-less 纹理不会被采到未写级别的原因），于是 `SampleLevel(tex, uv, 6.0)` 被 clamp 到 level 0。探针显式开 mip 过滤后仍是 1.0 —— 因为 `Context3DNative.setSamplerStateAtStage` 的 emit 侧只比较 `"nearest"` / `"linear"`（那是 `Context3DTextureFilter` 的拼写），而 `Context3DMipFilter` 的值是 `"mipnone"` / `"mipnearest"` / `"miplinear"`：**任何 mip 过滤都被静默降级成 MIPNONE，无诊断**。AGAL 臂三后端都正确比较 `mipnearest`/`miplinear`，只有原生通道写错。两种拼写现在都接受。

**实测**（`examples/s3d-native-mrt.as`，D3D12）：新增第 6 项 —— 半浮点 64x64 目标，level 0 上半绿下半黑，`generateMipmaps` 后显式 `textureLod(uTex, vUV, 6.0)` 读回 0.5 的绿（红蓝为 0，顺带排掉「整条链被写成常量」这种错法）。诊断打印已删除。Metal 臂补测同项 PASS（§6.18）。

**没做**：`s3d_readback`（`drawToBitmapData`）仍然按 4 字节/像素读回，所以读一张半浮点渲染目标的像素仍然是错的 —— 那是另一处独立缺口，本次只保证 mip 链。

### 6.18 Metal / WebGL2 两臂的补测：两个静默缺陷（阶段四百八十，v0.4.462）

阶段四百七十七~四百七十九 是在 Windows 上做的，两臂的改动只到「源码级 + pin」。在 macOS（Metal）与真浏览器（WebGL2）上补测时各暴露一个缺陷，两个都是**静默**的——画面不对而没有任何报错，且都不在 D3D12 上出现。

**一、`nativeNColor` 初值为 0 ⇒ 直接画后台缓冲的原生程序整帧丢 draw。** 477 把「程序输出数 / 绑定目标数」拆成 `nativeProgNColor` / `nativeNColor` 并加了 draw 门，但只有 `s3d_native_set_targets` 会写 `nativeNColor`（`n > 0 ? n : 1`）。一个从不调 `setRenderTargets`/`setBackBuffer` 的程序直接画后台缓冲，字段停在 0，draw 门 `1 > 0` 成立 ⇒ **每帧丢 draw**。`apps/shader-m30` 在 Metal 上每帧打印 `native program writes 1 colour attachments but the target set binds 0`，读回全 `#0`；WebGL2 同一 demo 整页全黑而编译/反射各条自检全 PASS。D3D12 没暴露是因为它的 back-buffer 分支显式写了 `nativeNColor = 1`。修法：两臂 `s3d_create` 都把初值设为 1（后台缓冲就是原生通道的一个颜色附件）。回归：`shader-m30` 在 Metal 读回 `#804020` / `#31190c`（与 D3D12 逐位同色），WebGL2 页面转 PASS。

**二、Metal 新建纹理的初始内容未定义 ⇒ 「未写的附件保持内容」跨后端不同义。** 示例第 4 项（绑 3 个目标、程序只写 2 个）在 Metal 上读回 `0xff00ff`，在 D3D12 上是 `0x000000`——D3D12 的 committed resource 默认零初始化，而 Metal 的 `newTextureWithDescriptor:` 明确**内容未定义**，于是「保持自己的内容」实际是「保持驱动恰好留在那里的东西」。native 通道的 clear 语义两边一致（只清附件 0，D3D 明确 `if (!c->nativeMode)`），差异全在初始值上。修法：`s3d_create_texture_fmt` 对 **renderable 且非 depth** 的纹理用一个空 render pass 清 level 0，mip 链再 `generateMipmapsForTexture:` 传播下去。深度纹理跳过（内容由 depth clear 决定），只采样不渲染的纹理也跳过（那是应用自己 upload 的事）。**注意 `-fillTexture:range:value:` 在 AGX 驱动上不存在**（`unrecognized selector sent to AGXG14XFamilyBlitContext`，直接 NSInvalidArgumentException 崩溃），所以不能用 blit 填零。

**实测**：`examples/s3d-native-mrt.as` 在 Metal 上 6 项全过（修复前第 4 项 FAIL，第 5/6 项本来就 PASS）；`apps/shader-m30` 在 Metal 与 WebGL2 均恢复；全量回归 773 项 / 771 通过，剩余 2 项为既有红（`platform/WindowSystemLimitsAndGestures`、`stage3d/d3d-glue`）。钉子在 `test/unit/native-shader.ts` 的 `native-shader/target-init`。

**仍待**：WebGL2 臂的其余两项既有失败不在本次范围 —— `ocean-m34` 首帧 `memory access out of bounds`（早于 477），以及 `nyc-m36` 的资产 `ioError`（`tools/build-web.cjs` 的静态裁剪漏文件）。

### 6.19 D3D12 采样器表 8 → 16：M38 的 FFT 海洋水面 pass（阶段四百九十二，v0.4.473 → v0.4.474）

**缺陷**：D3D12 臂的 `S3D_MAX_TEX` 仍是 AGAL 的 8 个纹理寄存器，而 Metal 臂一直是 16。`ocean-m34` 的水面程序
声明 **10 个片元采样器**（位移图 3 + 斜率图 4 + 不透明 + 反射 + 岸线图），于是 `t8`（反射）与 `t9`（岸线图）
在 `s3d_native_bind_texture` 被拒（日志 `native sampler stage 1 unit 8 is outside this seam's range
(stage 0..1, unit 0..7); not applied` 与 `native texture stage 1 slot 8 ... not bound`），随后
`CreateGraphicsPipelineState` 以 `0x80070057`（E_INVALIDARG）失败，**水面 pass 整笔丢弃** —— 而同一份
`ocean-m34` 在 Metal 上一直正常，所以这个缺口只在 Windows 上露出来。

**改法**：`S3D_MAX_TEX 8 → 16`。采样器堆是 D3D12 的硬上限（`D3D12_MAX_SHADER_VISIBLE_SAMPLER_HEAP_SIZE`
= 2048 个描述符，堆建大了直接 E_INVALIDARG）；每块不可变状态块是 `2 * S3D_MAX_TEX` 个描述符（0..15 是
AGAL 臂的共享表 + 原生顶点 stage，16..31 是原生片元 stage），所以 distinct-state 缓存 `S3D_MAX_SMPLCFG`
从 128 降到 **64**（`64 * 2 * 16 = 2048`），并加 `static_assert(S3D_MAX_SMPLCFG * 2 * S3D_MAX_TEX <= 2048)`
钉住预算。预算不变、缓存的状态向量数减半；状态向量是整张 per-unit filter/wrap/mip 表，一个帧只产生个位数个，
64 仍有余量。`S3D_DESCS_PER_FRAME` 由宏推导（`S3D_DRAWS_PER_FRAME * S3D_MAX_TEX * 2`），随之 8192 → 16384。
钉子：`test/unit/stage3d.ts` 的「D3D12 gives the native channel 16 texture units within the sampler-heap
budget」（同时断言 Metal 臂也是 16）。

**实测**（Windows x64 / D3D12）`ocean-m34`：修前日志 `native sampler stage 1 unit 8 ... not applied` +
`CreateGraphicsPipelineState failed: 0x80070057`，水面整笔缺失；修后 pipeline-fail 行 0，全部自检 PASS。
WebGL2 臂不受影响（本来就是 16 unit），`node tools/verify-web.cjs --only ocean-m34 --shots` 仍 PASS。

### 6.20 D3D12 的 `nativeNColor` 初值：直画后台缓冲的原生程序整帧被丢（阶段四百九十三，v0.4.474 → v0.4.475）

**缺陷**：`s3d_create` 让 `nativeNColor` 停在 `calloc` 的 0。`s3d_draw` 的闸门是
`nativeProgNColor > nativeNColor`（「程序写的颜色附件比当前绑定的多 ⇒ 丢笔」），所以凡是**输出 1 个
颜色附件、直接画后台缓冲**的原生程序，每一笔都被丢：
`stage3d_d3d: native program writes 1 colour attachments but the target set binds 0; the draw is dropped`。
`s3d_native_set_targets` 里确实有「绑到后台缓冲就把 `nativeNColor` 写 1」的分支，但它只在应用**调过**
`setRenderToTargets` / `setRenderTargets` 之后才成立；走 `AGALRenderer.setRenderToBackBuffer` 直画的
应用（`asaot3d` 的 `apps/nyc-m36`）从不调它，字段始终是 0 ⇒ **整城缺失，帧里只剩清屏色**。HUD 照旧显示
`calls 0 tris 0` 与 22 fps，看不出半点异常，所以从阶段 477 起这个 demo 在 Windows 上其实一直只有天空。
Metal / WebGL2 两臂在阶段 480 已补同一个初值（§6.18）——D3D12 当时被「后台缓冲分支已经在写 1」兜住了，
而那只对**调用过 target 设置**的程序成立。

**改法**：`vendor/stage3d_d3d.cc` 的 `s3d_create` 在 `colorMask*` 之后加 `c->nativeNColor = 1;`
（后台缓冲本身就是原生通道的一个颜色附件）。闸门方向不动——绑得比写得多合法（见 §6.15），写得比绑得多才丢。
钉子：`test/unit/native-shader.ts` 的 `native-shader/target-init` 检查表从 Metal / WebGL2 两臂扩到三臂
（`stage3d_glue.mm`、`stage3d_webgl.cc`、`stage3d_d3d.cc`，各自在 `s3d_create` 函数体里找
`c->nativeNColor = 1;`）。

**实测**（Windows x64 / D3D12）`apps/nyc-m36` 街面 15:30：修前 20 s 日志 5 010 001 B（47749 条 drop）、
`ASC_GPU_DUMP` 帧 74 KB（只有天空与面板）；修后日志 1190 B、drop 0 条、dump 7 706 454 B，整城正常出图。
`node --test --test-name-pattern='native-shader/' test/unit/native-shader.ts` → 5/5。
`asaot3d` 侧因此才能做 nyc-m36 的观感补齐（`apps/nyc-m36/README.md` 「观感缺口：第三批」）。

### 6.21 WebGL2 原生臂的裁剪空间 Y 取反：整个 3D 层镜像（阶段四百九十四，v0.4.475 → v0.4.476）

**缺陷**：`asaot3d` 的 `apps/nyc-m36` 在 web 构建里**整幅 3D 层上下颠倒**（楼从画面上沿往下长、天空在底部），
压在它上面的 Skia 面板（控制面板、HUD 文字）却是正的。根因是**两臂的朝向约定不对称**，不是某个 demo 画错：
本后端所有渲染目标（含 Skia 以 `kTopLeft_GrSurfaceOrigin` 借走的后台缓冲，`skia_glue.cc` 的
`sk_gl_draw_texture`）都是**顶行在前**（AS3 / Metal / D3D12 的约定，GL 原生是底行在前），这件事完全靠
AGAL 翻译器在顶点级补的 `gl_Position.y = -gl_Position.y`（`src/runtime.ts` 的 GLSL 分支）。原生臂编译的
是**作者的** GLSL ES 3.00——那是写给 Metal / D3D12 的，在那边 NDC +Y 本来就是顶行——WebGL2 按源码直通，
没有那次取反 ⇒ 落在 GL 底行在前的那一侧。夹带的两个同源偏差：`gl_FragCoord.y` 方向反了（nyc-m36 的
屏幕空间反射/阴影按 `gl_FragCoord.xy / uResolution` 取样，会跟着错位），`gl_FrontFacing` 也需要当时
`glFrontFace(nativeMode ? GL_CW : GL_CCW)` 那行单独兜（§6.11 第 3 条）。

实测证据（修前 `temp/web-shots/nyc-m36.png`）：左楼窗玻璃贴图**上沿**那条浅蓝（`CityTextures` 把
「天空反光」画在窗格 y0 起 30% 处）落在每个窗格的**底部**。同一份构建的 `ocean-m34` 也一直是颠倒的
（海面场景上下对称性高，没被肉眼抓住；它的自检全是对称的数值区间）。

**改法**（`vendor/stage3d_webgl.cc`）：

- 新增 `s3d_flip_clip_y()`（在 `#ifdef ASC_USE_NATIVE_SHADER` 内）：把源里所有独立的 `main` 标识符改名成
  `s3d_user_main`，末尾接 `void main() { s3d_user_main(); gl_Position.y = -gl_Position.y; }`。GLSL ES 没有
  字符串字面量，所以「独立标识符即改名」不会伤到注释或宏；改名**全部**出现处也保证局部变量同名时仍然一致。
  源里找不到 `main` 时返回 `NULL`，`s3d_native_reflect` 把它报成一句明确的错（拒绝，不静默）。
- `s3d_native_reflect` 在 `s3d_es3_source(vs, "vertex", …)` 之后、编译之前调用它——`s3d_native_use` 是拿
  `vertex_source` 原文再编译一次，所以编译的、反射扫描的、`getTranslatedSource` 报的必须是同一份文本。
- `glFrontFace` 回到两臂统一的 `GL_CCW`：注入取反之后原生臂的绕序已经是 AGAL 臂的绕序，旧的
  `nativeMode ? GL_CW` 现在会把作者认为的正面全剔掉。
- **不做**应用侧补偿：同一份着色器源要在 Metal / D3D12 上保持正立。

**验收**（`asaot3d`，全部用新引擎重编 31 个 web demo）：`node tools/verify-web.cjs --shots` → **31/31 PASS**。
nyc-m36 街面正立（楼向上、路面在下、行道树向上）；ocean-m34 恢复正立（天空在上、地平线与落日倒影在下），
自检仍全绿（`water tag: 46.7% top side, 1.7% underside`，全部 PASS）；shader-m30 的朝向敏感断言
（`the gradient follows vUV (right is brighter)`、中心 `#804020`）仍 PASS；shader-m33 的
`256x1024 atlas keeps both axes` 仍 PASS（`gl_FragCoord.y` 与纹素行号都按 GL 窗口坐标，与取反无关）。
钉子：`test/unit/native-shader.ts` 新组 `native-shader/webgl-orientation`（取反助手存在且在闸门内、包装器
文本就是那句取反、`s3d_native_reflect` 在编译顶点着色器之前调用它、`glFrontFace` 是 `GL_CCW` 且不再
按 `nativeMode` 分支、`src/runtime.ts` 的 AGAL 那句仍在；并带三条自检负例）。
`node --test --test-name-pattern='native-shader/' test/unit/native-shader.ts` → 6/6。

---

### 6.22 D3D12 热路径四修：`nyc-m36` 城市与 `ocean-m34` 海面从 14 / 28 fps 到 50 / 60 fps（阶段四百九十五，v0.4.476 → v0.4.477）

**症状**：`asaot3d` 的 `apps/nyc-m36`（城市）与 `apps/ocean-m34`（海面）在 Windows 原生构建上**到不了 20 fps**
（`ASC_FRAME_STATS`：nyc p50 ≈ 35 ms，ocean p50 ≈ 70 ms）。先量总量（`ASC_FRAME_STATS` / `ASC_S3D_STATS` /
`ASC_GPU_STATS`），再在生成 C 的**副本**（`temp/probe-<demo>/`，逐层 `ASC_PROBE` 计时）里定位到四个互相独立的
D3D12 缺陷。四个都改在引擎侧，demo 与生成的 AS3 一行未动。

| # | 缺陷 | 实测代价（修前） | 改法 | 修后 |
|---|---|---|---|---|
| 1 | `s3d_set_render_target` / `_at` 每次切渲染目标都 `s3d_batch_end(c, 1)`（关批、提交、**等 GPU**） | ocean 的 FFT 每帧 72 个 pass ⇒ 每次切换一次 GPU 往返；`simulate` 41–55 ms（72 个 pass 本身合计只有 1–2 ms，其余全是等待） | 不在此提交：`s3d_bind_target` 本来就在**同一条命令列表里、按绘制顺序**记录 RT↔PSR 转换。只有 CPU 要读/覆盖资源的路径（读回、纹理上传）自己 `s3d_batch_end(c, 1)` | 见第 3 项：ocean `simulate` 总计 4.8–8.0 ms |
| 2 | `s3d_native_use` 每次 `useProgram` 都 `D3DReflect` 两个阶段 + `s3d_native_resolve` | 54–64 µs / 次调用（native 通道 ~53 mesh × 3 pass） | 反射与布局是**编译期程序**的属性：新增 `S3DNativeProg`，挂在 `S3DProg::native`，上下文用 `c->nr` 指它；`s3d_compile` 快路径按调用者持有的源指针记忆 FNV 哈希；`s3d_env` 连「没设」也缓存（CRT 的 `getenv` 每次扫完整个环境块） | useProgram 0.0 µs（`PROBE9` `use=0.0 lay=4.0 us`） |
| 3 | `generateMipmaps` 走 CPU：每级一次读回 + 一次阻塞提交 | ocean 每帧 8 条 256×256 RGBA16F 链，**23–33 ms / 帧** | 颜色渲染目标的 mip 链改在 GPU 上生成：`s3d_blit_ensure`（独立 root sig：1 个 SRV 表 + 静态线性采样器；每种目标格式一份 PSO；私有 RTV 堆按级取描述符）+ `s3d_generate_mips_gpu`（每级一个全屏三角形双线性采样上一级 = 2×2 盒滤波），整条链**一次**提交、一次等待。上传型纹理 / 立方体 / 深度仍走 CPU 路径 | ocean mips 23–33 → 3–8 ms；整帧 p50 = 17 ms（vsync 上限，60 fps），自检 10/10 PASS |
| 4 | 每次 draw 把每个绑定顶点流**重新反交织成 `double` 再上传**（`Context3D_submit_ex`） | nyc 每次 draw 反交织 ~62k 个属性值（0.14 ms / call，53 mesh × 3 pass ≈ 22 ms / 帧） | 新 seam `s3d_bind_vertex_words`：后端按 `(VertexBuffer3D 身份, 绑定签名, uploadSerial)` 缓存**已反交织的 GPU 拷贝**（`S3D_VBC_SLOTS` 2048 槽 + 16 步线性探测；换资源时旧的那份 `s3d_defer_release`，随 `s3d_stamp_uploads` 的提交/围栏记账）；`VertexBuffer3D.uploadSerial` 在 `uploadFromVector` / `uploadFromByteArray` 真写入时自增。发射侧不再生成反交织循环（每个流一行调用） | 每次 bind 0.010–0.013 ms；`opaque` pass 10.1 → 3.9 ms，`refl` 11.8 → 5.5 ms；`PROBE5` 195 → 65–70 µs / mesh |

**为什么不直接用映射式缓存**：第一版是 1024 槽直接映射。`ASC_VBC_STATS`（临时诊断，已删）实测命中率只有 80%：
nyc 有 ~400 条存活流，家园槽冲突让 20% 的 bind 每帧重新上传（10 s 共 4.7 GB 拷贝，4.7 GB 里大部分是这份反复重传）。
改成线性探测 + 2048 槽后 93.7%，剩余 miss 是每帧真在改内容的动态网格（traffic / crowd）。

**同一个绑定的新 serial 必须原地改写**（否则表按帧增长）：第一版把「同 key、同绑定、serial 变了」（每帧重上传的
动态网格）当 miss 找空槽插入，于是每个动态流每帧都新建一格、提交一块新 buffer，旧的那份永不释放——`ASC_FRAME_STATS`
30 s 内 rss 1424 → 2108 → 2772 MB（每 512 帧窗 ~546 个 own 槽）。改成「同 key 同绑定 = 同一格」：serial 相同命中，
serial 变了原地改写（上一批仍可能读它时新开一块并 `s3d_defer_release` 旧的，随围栏回收）。复测 150 s：rss 647 → 829 MB、
增速收敛到与 GC 堆同幅（GC 堆本身由 ~258 涨到 ~360 MB 后稳定回收，属应用侧既有的缓慢增长，与本缓存无关）。

**验收**：`ASC_FRAME_STATS`：nyc-m36 p50 = 18–20 ms（50–55 fps，HUD 读 51.4 fps；`opaque` 3.8–4.0 ms、
`shadow` 4.7–6.6 ms、`refl` 5.5 ms、traffic 2.6 + crowd 1.7），ocean-m34 p50 = 17 ms / p99 = 18–20 ms（vsync 上限
60 fps，`s3d_stats` 帧率 460+ 含启动期），ocean 自检 10/10 PASS；nyc-m36 用 `ASC_GPU_DUMP` 回读整帧，画面与修前一致
（面板、街景、倒影、行人、车流齐全）。三臂 seam 对齐：WebGL2 / Metal 也实现 `s3d_bind_vertex_words`（按旧语义
每 draw 反交织上传，只是不再经 `double`）；`tools/build-web.cjs --only nyc-m36` 新构建 + `verify-web.cjs` PASS。
钉子：`test/unit/stage3d.ts` 新组 `stage3d/perf-hot-paths`。

### 6.23 D3D12 热路径第二轮：索引缓存、RT 深度缓存、seam 的 uniform 计划缓存（阶段四百九十六，v0.4.477 → v0.4.478）

第一轮之后 `nyc-m36` 的**中位**帧到了 17–19 ms，但 `ASC_FRAME_STATS` 的 p95 仍在 32–33 ms、p99 36–40 ms、
每 512 帧窗有 110–130 帧超过 17 ms——离「稳 60」还差一截。把生成 C 的**副本**换成 QPC 时钟（`as_now_ms()`
在 MSVC/x86 上是 FILETIME/10000，1 ms 量化，读不出亚毫秒的步骤），逐层计时后修了三处、全部在引擎侧：

| # | 缺陷 | 实测代价（修前） | 改法 | 修后 |
|---|---|---|---|---|
| 1 | `s3d_set_render_target` 只要 **(w,h) 变了**就 `s3d_free_texture(rtDepth)` + 重建深度/模板目标 | `CityShadow.render` 的 `setRT` **3.2–4.0 ms / 帧**（2048² 阴影 RT ↔ 693×411 倒影 RT 每帧来回切） | 按 (w,h) 缓存：`S3D_RT_DEPTH_SLOTS 4` + `rtDepths[]` / `rtDepthSize[][]` / `nRtDepths`，命中即换指针；缓存满时回收当次绑定的那一格；`s3d_destroy` 释放全部 | `setRT = 0.00 ms`（PROBE7b / PROBE7r） |
| 2 | 每次 draw 都把整个索引数组拷进池化上传缓冲（`s3d_upload_index`），且无条件扫一遍求 `maxIndex`（只给 `ASC_S3D_DUMP` 打印用） | 0.010–0.023 ms / 次 × ~125 draw | 新 seam `s3d_bind_index_words(ctx, key, serial, data, numIndices)`：按 (IndexBuffer3D 身份, 索引数) + `IndexBuffer3D.uploadSerial` 缓存（`S3D_IBC_SLOTS 512`，规则同顶点流缓存：同 serial 只重绑、变了原地改写、被读时 defer-release）；max 扫描进 `if (s3d_env("ASC_S3D_DUMP"))`；WebGL2 / Metal 也实现该 seam | 索引上传 `0.000 ms / call`（PROBE8） |
| 3 | AS 侧 `NativeShaderRenderer` 每次 draw 都**按名字解析**自动/作者 uniform：5 次 `AUTO_UNIFORMS.indexOf`、`for..in material.uniforms`、每项 4 次反射表查找，`cameraPosition` 还每次新建一个 `[x,y,z]` 数组 + 一个 `Vector.<Number>` | `auto` 7–8 µs / call、`auth` 22 µs / call（53 mesh/帧）；基准 `render`（53 draw）2.45 ms、倒影 4.3–4.7 ms | 每个材质建一份**绘制计划**（`_buildPlan` / `_planFor`，按 `material.uniforms` 引用 + `material.version` 判定是否重建）：名字、反射形状（`UK_SAMPLER/INTS/MAT4/FLOATS/VEC/MISSING`）、box 引用放平行数组；`cameraPosition` 用共用的 3 元 scratch 向量；计划缓存在 `entry.plan` | `auto` 2 µs / call、`auth` 16–19 µs / call；基准 `render` 2.45 → **1.8 ms**、倒影 4.3 → **3.9–4.1 ms** |

计划缓存的**契约**（写在 `_buildPlan` 上方注释里）：`material.uniforms` 的**键集合**不得原地变；换对象或 bump
`material.version` 即可，`_planFor` 会重建。每帧改某个键的 `.value` 是热路径，不需任何操作。

**剩余的大头（未解决，如实记录）**：动态几何。`PROBE7v`：每帧 60 次 `VertexBuffer3D_uploadFromVector`、240–250 万
个顶点、**2.9–3.1 ms**（double→float 拷贝），随后 D3D12 顶点流缓存对这批每帧换 serial 的流「原地改写」（围栏未到时
新建 committed 上传缓冲）；`CityShadow._drawCasters` 1.0–5.5 ms 随围栏时机大幅波动；traffic 2.5–2.8 ms、crowd
1.5–1.7 ms；倒影 pass 3.9–4.1 ms。另有一次尝试：给动态流做 2–3 槽的上传缓冲轮转（规避每帧新建），**失败并回退**——
3 帧在飞时设备在 4–5 s 后 `DEVICE_HUNG (0x887a0006)`，复测 3500+ 次改写全部满足围栏不变量（`fence ≤ done`、
`pending == 0`），根因未明；已恢复单槽逻辑并把这条记入 `TODO.md` 遗留。

**验收**：`nyc-m36` 重编后 `ASC_FRAME_STATS`（25–40 s，多窗）：p50 = 17.0 ms、p95 = 32 ms、p99 = 36 ms、
over17ms = **74–94 / 512**（修前 111–130；同一二进制多次运行本身就有 74–130 的波动，不把单次数值当基线）。
`ocean-m34` 重编后 10/10 自检 PASS、p50 = 17 / p95 = 18 / p99 = 19–22 ms、rss 266–267 MB。
三臂 seam 对齐（`s3d_bind_index_words` 在 d3d / Metal / WebGL2 都实现）；单测 `node --test --test-name-pattern='stage3d/'` → 30/30；
钉子：`test/unit/stage3d.ts` 的 `stage3d/perf-hot-paths` 新增索引缓存 5 条 + RT 深度缓存 1 条。

### 6.24 E6 实例化（每流步长）+ D3D12 阶段编译内容缓存（阶段四百九十七，v0.4.478 → v0.4.479）

#### 6.24.1 每流步长：`s3d_set_vertex_divisor`

上一轮留下的最大热点是**动态几何每帧整体重上传**（`nyc-m36` 的 `Traffic` / `Crowd`：2100 辆车 + 1260 个行人
每帧把 48 万个盒子角点写进 `Vector.<Number>` 再走 `VertexBuffer3D.uploadFromVector`）。
先验证「是不是缓冲创建的问题」：临时探针（`ASC_S3D_VBCTIME`，已撤）在 `s3d_bind_vertex_words` 里分别计
`CreateCommittedResource+Map` 与 `memcpy`——稳态每 1200 次绑定 **4.4–4.6 ms，其中 `memcpy` 4.3–4.5 ms、
创建 0.00 ms**（只有启动首个尖峰）。结论：**不是槽轮转能救的**（上一轮 2–3 槽轮转因此 `DEVICE_HUNG` 的那条路
不再走），数据量本身必须降下来 —— 每帧改为只传**每实例的一行变换**，几何变成一个常量单位盒在 GPU 上重复。

实例**数量**管道本来就有（`drawTrianglesInstanced` → `s3d_set_instance_count` → `DrawIndexedInstanced` /
`instanceCount:` / `glDrawElementsInstanced`）；缺的只有**输入步长**（per-vertex vs per-instance）：

| 臂 | 改法 |
|---|---|
| 公共 seam | 新函数 `void s3d_set_vertex_divisor(void* ctx, int stream, int divisor)`，三臂各一份（0 = 每顶点，> 0 = 每实例；实现里归一成 0/1） |
| D3D12 | `S3DStream.divisor`；`s3d_select_pso` 把「哪些流带 divisor」折进 PSO 键（追加一段 `dv%02x` 后缀，因为 `streamSig` 的 24 位已满）；输入布局对带 divisor 的流写 `D3D12_INPUT_CLASSIFICATION_PER_INSTANCE_DATA` + `InstanceDataStepRate = 1` |
| Metal | `S3DStream.divisor`；顶点描述符 `MTLVertexStepFunctionPerInstance`；`s3d_set_vertex_divisor` 在**步长签名变化时** `s3d_clear_variants`（Metal 把描述符烘进 pipeline，变体键只管 blend/掩码/格式），同值调用是 no-op |
| WebGL2 | `S3DContext.divisor[S3D_MAX_ATTR]`；`s3d_draw` 的流循环里 `glVertexAttribDivisor(i, divisor)`（VAO 状态，每 draw 重设） |
| AS 表 | `Context3DNative.setVertexDivisor(index, divisor)`（stream 号 = `setVertexBufferAt` 的槽号 = 反射位置）；`Context3DNative.drawTrianglesInstanced(program, ibo, firstIndex = 0, numTriangles = -1, numInstances = 1)`，与 `drawTriangles` 同一 `Context3D_submit_ex` 路径，只是 `numInstances` 不是写死的 1 |

**seam 侧（asaot3d `NativeShaderRenderer.as` + `BufferAttribute.divisor`）**：

- `BufferAttribute` 新增 `public var divisor:int = 0`（对应 three.js 的 InstancedBufferAttribute / `meshPerAttribute`）；
  `divisor > 0` 的属性按 per-instance 绑流，且其 `count` 就是这次 draw 的实例数 → `_drawShaderMaterial` 在有实例属性时调
  `drawTrianglesInstanced`。
- `_bindAttributes` 对不在 `ALIASES` 里的名字**先按名字在 geometry 里查**，再退回声明顺序（`BY_LOCATION`）：
  否则位置 3 的 `iXform` 会被当成 `color` 而保持未绑定，所有实例塌到原点。
- 步长迁移表 `_divState` 是 **static**：divisor 是 GPU 上下文状态，一个上下文喂三个 renderer（基础 / 阴影 / 倒影），
  按 renderer 各自记账会漏掉另一趟留下的 1。
- 每个属性只在步长**变化**时调一次 `setVertexDivisor`（持字段的函数值，不做动态查表）。

**演示侧（nyc-m36）**：`DynMesh` 改为实例化盒批（公开 API `reset / box / boxAt / commit` 与槽语义一字未改，
`Traffic.as` / `Crowd.as` 一行没动）：几何是一个 24 顶点单位盒，每帧只写 `iXform = (cx, cy, cz, yaw)` 与
`iSize = (sx, sy, sz, 0)` 两行/实例；没写到的槽 `commit()` 把 `iSize` 清 0（零面积盒，同原来的退化约定）。
新顶点阶段 `CityNative.VS_INSTANCED`（`layout(location = 3/4)` 读两个实例流，`iSize` 缩放 → yaw 旋转 → 平移，
再走原 `modelMatrix / modelViewMatrix`；片元阶段与 `CityNative.FS` **完全相同**，着色 / 雾 / 阴影都不用出变体），
`CityNativeSet.mirror(std, instanced)` 选 VS，`CityNative.addTree` 按 geometry 是否带 `iXform` 判定。

**实测（nyc-m36，本机 D3D12，`ASC_FRAME_STATS` 多窗口）**：

| 指标 | 修前（v0.4.478） | 修后（v0.4.479） |
|---|---|---|
| FRAME p50 / p95 / p99 | 17 / **32** / 36 ms | 17 / **17–18** / 20–25 ms |
| over17ms（每 512 帧窗） | 74–94 | **24–25** |
| GC 对象数（30 s 进程） | 1.96 M → 2.93 M | 1.24 M → 1.29 M → 1.63 M |
| 启动到首个阴影 / 倒影 / frame 12 | 0.64 / 3.29 / 3.43 s | 1.14 / 1.54 / 1.69 s（见 6.24.2） |

剩下的超 17 ms 帧主要来自 GC 切片（`gcmax` 21–42 ms 单帧）。

#### 6.24.2 D3D12 阶段编译内容缓存（启动 2.6 s → 约 0.4 s）

做实例化后用时间戳复测启动，发现「首个阴影帧」到「倒影」之间稳定卡 2.6 s：临时探针（已撤）在
`s3d_compile_stage` 里量 `D3DCompile`——**47 次完全相同的 `ps_5_1`（同一段 10.9 KB 片元文本），每次 ~55 ms**。
根因是 `s3d_compile` 的缓存按**调用方的程序身份**（`key` + 源指针）记，而 native 通道每个 `ShaderMaterial`
一个 `NativeProgram3D`、每个 pass 一个 renderer，于是同一段 HLSL 被重复编译 47 次。

fxc 的输出只取决于（源文本, entry, profile），所以在 D3D12 上下文里加**按内容**缓存的阶段表：
`S3D_STAGE_CACHE 32` + `stageCache[]`，键是源文本 FNV-1a 加 vs/ps 标签；命中在 `D3DCompile` **之前**返回
（`hit->AddRef()`），未命中编译后 `blob->AddRef()` 入表。缓存自己持一份引用，程序拿一份引用并随
`s3d_prog_release` 释放，所以程序槽淘汰不会释放别的程序仍在用的 blob；`s3d_destroy` 释放全部条目。
mip blit 那对 shader 每上下文只编一次且由上下文持有，调用处传 `NULL` 上下文、不入缓存。

实测：`[CityShadow]` 0.64 → 1.14 s（含全部程序首次编译）、`[CityReflection]` 3.78 → 1.54 s、frame 12 3.97 → 1.69 s。
首窗 `max` 从 2947 ms 降到 ~700 ms（剩下的就是各唯一文本各编一次）。

#### 6.24.3 验收与未做

- `nyc-m36` 重编重测：见上表；`ASC_GPU_DUMP` 回读同一机位（`temp/inst-street.bmp`）车辆 / 行人 / 倒影位置与修前一致。
- `ocean-m34` 重编后自检 **10/10 PASS**。
- 单测：`node --test --test-name-pattern='stage3d/'` → **32/32**（新增 `stage3d/instancing` 5 条 + `stage3d/stage-compile-cache` 4 条）；
  `node --test test/unit/native-shader.ts` → 6/6。
- 未做 / 未验证：divisor 只接受 0/1（D3D12 FL11_0 对 per-instance 只允许 1）；**Metal 臂与 WebGL2 臂在本机（Windows，
  无 macOS 工具链、无 emsdk）只做了源码对齐，未实跑**；`iXform/iSize` 是两个 vec4 流，若以后要更多每实例字段，
  D3D12 的流槽 0..7 已经用到 4。

---

---

### 6.25 GPU compute 通道（M43 / 阶段四百九十九，v0.4.480 → v0.4.481）

设计文档在 `asaot3d/docs/gpu-compute-design.md`（§49 落库），落地要点记在 `asaot3d/three-api-design.md` §50。
这里只记**编译器侧与三臂**，以及本轮踩到的三条硬规则。

#### 6.25.1 交叉编译（M1，`vendor/shader_compiler.{h,cc}`）

- kind 新增 `ASC_SHADER_KIND_STORAGE_IMAGE 5` / `ASC_SHADER_KIND_STORAGE_BUFFER 6`；
  新结构 `asc_shader_compute_program { compute_source, bindings, binding_count, local_size[3], error }`；
  新入口 `asc_shader_translate_compute(cs, target, out)` / `asc_shader_compute_free(p)`。
- 单个 `TShader`（`EShLangCompute`）→ glslang → SPIRV-Cross HLSL `cs_5_1` / MSL `kernel`；反射的
  `stage` 是 **2**；入口名由 `main` 改为 `compute_main`；`local_size[3]` 从 SPIR-V `OpExecutionMode LocalSize` 读出。
- **每个 storage image 一律进 UAV**（`SPVC_COMPILER_OPTION_HLSL_NONWRITABLE_UAV_TEXTURE_AS_SRV` 保持 FALSE）：
  `readonly image2D` 在 HLSL 侧也是 `RWTexture2D`，否则类型与 SPIR-V 绑定对不上。
- HLSL compute 的寄存器按 `SpvDecorationBinding` 逐资源重钉（`register(u0, space0)` / `register(t0, space0)`）；
  compute 里的 `sampler2D` 直接拒（`texture sampling is not supported in a compute shader`，带绑定名）。
- 独立 C 测试 `temp/shc-compute/{main.c,run.cjs}` → **24/24 PASS**（HLSL/MSL 文本、`numthreads`、寄存器表、
  `compute_main`、`local_size`、错误路径）。

#### 6.25.2 AS3 面 + C 缝（M2，`src/{runtime,symbols,emit}.ts`）

- `Context3DNative`（`--features native-shader` 之内，**不进 `Context3D``）：静态 `isComputeSupported()`、
  `uploadComputeProgram(source):NativeProgram3D`、`bindStorageTexture(program, name, texture)`、
  `bindStorageBuffer(program, name, data:ByteArray)`、`dispatch(program, gx, gy, gz = 1)`；
  `NativeProgram3D` 新增 `translatedCompute / isCompute / localSizeX|Y|Z`；uniform 沿用反射名（stage = 2）。
- C 缝六个符号：`s3d_compute_available / use / uniform / bind_storage_texture / bind_storage_buffer / dispatch`；
  `runtime.ts` 的 `as_s3d_compute_*` 包一层（`ASC_RENDER_STAGE3D` 关闭时保持可链接的空壳）。
- `as_shader_ensure_compute` 是「让这个 compute 程序成为 live」的唯一入口，`bindStorageTexture` /
  `bindStorageBuffer` / `dispatch` / `setUniform(stage 2)` 都先调它；`s3d_compute_use` 只在**程序真的换了**时清
  上一程序的绑定，且先 use 后记绑定。
- compute 程序不是图形程序：`useProgram` 抛 `ArgumentError 2004`（`a compute program is bound by dispatch(program, ...), not useProgram`）、
  `drawTriangles` / `drawTrianglesInstanced` 抛 `2004: a compute program cannot be drawn`、`bindTexture` 抛
  `a compute program has no samplers`；未知的 storage 名 `2008`，负组数 `2004`，dispatch 时未绑的槽报出槽号与名字。
- **GLSL ES 3.00 的三条硬规则（R137 / R138，实测）**：
  1. compute 源开头必须同时写 `precision highp float;` 与 `precision highp image2D;`（glslang：
     `'sampler/image' : type requires declaration of default precision qualifier`）；
  2. `layout(rgba32f)` 的 image 必须带 `readonly` 或 `writeonly`
     （`'rgba32f' : format requires readonly or writeonly memory qualifier`）；
  3. **读写 image 只能 `r32f` / `r32i` / `r32ui`**（ESSL 3.00 §4.10）；两者都不写也会被 glslang 拒
     （`image variables not declared 'writeonly' and without a format layout qualifier : not supported with this profile: es`）。
- 默认构建不发射任何 compute 体（它们都在 `#if ASC_HAS_NATIVE_SHADER` 之内）；WebGL2 目标在 translate 时直接报
  `WebGL2 has no compute stage`，不会链接只存在于原生侧的 `asc_shader_translate_compute`。

#### 6.25.3 三臂（M3 / M4，`vendor/stage3d_*.{cc,mm}`）

| 臂 | 状态 | 要点 |
|---|---|---|
| D3D12 | **真机验收通过** | `cs_5_1`（shim 的 `register(u0, space0)` 要求寄存器空间，5.0 报 X3721）；专属 compute 根签名（CBV b0 + UAV 表 u0..u3 + SRV 表 t0..t3）；PSO LRU 16 格（key + 内容哈希）；dispatch 记在自己的批里，绑定的 storage image 前后做 `UNORDERED_ACCESS` ↔ `PIXEL_SHADER_RESOURCE` 转换，`$Globals` 复用片元 CB 环；**描述符表的每个槽都必须有有效视图**（未用的 UAV 槽填 1×1 `rgba32f` `uavDummy`，未用的 buffer 槽填常零 256 B，NULL 视图会把设备移除，R135）；`c->nr` 是图形/compute 共用的反射指针 → 每次 `s3d_compute_use` 都恢复它，`s3d_compute_uniform` 由 `computeLive` 取反射（R136） |
| Metal | 已编译通过，**运行期未实跑** | `newLibraryWithSource` + `compute_main` + `newComputePipelineStateWithFunction`；非深度纹理 usage 加 `MTLTextureUsageShaderWrite`；同一 command buffer 里开 `computeCommandEncoder`，32 槽 `setBytes:/setBuffer:/setTexture:` 后 `dispatchThreadgroups:threadsPerThreadgroup:`。缓存键字段 `S3DComputeProg.key` / `S3DContext.cprogKey` 是 `const void*`（与 D3D12 臂同型，阶段五百零七修） |
| WebGL2 | 明确不支持（**web 构建已实跑**，见 §6.25.5） | 六个符号齐备；`s3d_compute_available` 恒 0；其余返回 0 并写 `WebGL2 has no compute stage`；不做 transform-feedback 假实现；另需 `asc_shader_compute_free` 桩（阶段五百零一） |

**未验证**：Metal 臂只验证到**能编译**（macOS 上 `clang++` 编 `vendor/stage3d_glue.mm` 通过），运行期不宣称通过。阶段四百九十九写「本机无 macOS 工具链」不成立：
本机是 macOS，`clang++` 一直在编这个文件 —— 正因当时没编过，`key` / `cprogKey` 写成 `void*`（赋值 `const char*`）的 C++ 错误漏到阶段五百零六，
任何用到 Stage3D 的 macOS 构建都编不过（阶段五百零七已修，`test/unit/native-shader.ts` 的 `native-shader/compute` 补了两条钉子）。
WebGL2 臂此前写的「本机无 emsdk」也不成立：SDK 在 `build-tools/skia-src/third_party/externals/emsdk`（3.1.44），2026-12-28 用它做了 31 个 web 页面的全量构建 +
无头 Chrome 验收（§6.25.5）。

#### 6.25.4 验收与钉子

- `asaot3d/apps/compute-m43/`（D3D12 真机）**A0–E8 全 PASS**：能力查询 / upload（`localSize 4x4x1`）/
  `imageStore` 读回 / `r32f` 读写链（含同一次 dispatch 内写后读）/ 只读 storage buffer /
  graphics↔compute 双向交接 / 8 条报错路径（含 `rgba32f` 读写被拒）。
- `asaot3d/apps/ocean-m34`（M5）：整条 16 级 FFT 蝶形链可切 compute（**按 C，opt-in，默认 render pass**），
  与 render pass 链的 A/B 逐 texel 相同（`max = 0.00e+0`），自检 **11/11 PASS**。
- 单测：`test/unit/native-shader.ts` 新组 `native-shader/compute`（shim kind / compute 入口 / `local_size[3]`、
  AS3 面与六个 C 缝符号、门控、三条「compute 不是图形程序」拒绝、三臂符号齐全、`cs_5_1`、`uavDummy`、WebGL2 拒绝文案）
  → `node --test --test-name-pattern='native-shader/' test/unit/native-shader.ts` **7/7**。

#### 6.25.5 WebGL2 臂的链接缺符号（阶段五百零一，v0.4.482 → v0.4.483）

用 `build-tools/skia-src/third_party/externals/emsdk` 的 emcc 3.1.44 重编 asaot3d 的全量 web gallery 时，第一个 demo
就链不上：`wasm-ld: error: ... undefined symbol: asc_shader_compute_free`。

根因是阶段四百九十九的 emitted 代码与 web 臂的符号面不一致：`Context3DNative_uploadComputeProgram` 在**两条返回
路径**上都调用 `asc_shader_compute_free(&sp)`，而该函数与 `asc_shader_translate_compute` 一样只定义在
`vendor/shader_compiler.cc`（native 臂的交叉编译器）——web 臂不链接它。`asc_shader_translate_compute` 一侧
runtime 早已处理（`as_shader_translate_compute_program` 在 `#ifdef ASC_S3D_GLSL` 下直接返回拒绝），
`asc_shader_compute_free` 却是无条件调用，于是**任何**带 `features: native-shader` 的 web 构建（= 全部 demo）
都链接失败，而 D3D12 / Metal 两臂照常跑 ⇒ 无人发现。

修法：`vendor/stage3d_webgl.cc` 补一个与 `asc_shader_program_free` 同形的 `asc_shader_compute_free`（释放
`compute_source` / 绑定名 / 绑定表并清零；它拿到的永远是零结构，因为这一臂从不产出 `compute_source`）。
`asc_shader_translate_compute` 刻意**不**定义（runtime 已拒绝，且 wasm 链接按设计不带它）。
`test/unit/native-shader.ts` 的 `native-shader/compute` 组补两条结构钉：web 臂必须有 `asc_shader_compute_free`
定义、不得有 `int asc_shader_translate_compute(`。

验收（D3D12 主机 + emcc 3.1.44，2026-12-28）：`asaot3d` 31 个 web demo 全量构建 31/31（296.73 MB），
`node tools/verify-web.cjs --shots` 31/31 PASS —— 同一轮还查出并修了 `ShaderMaterial.setUniformValue` 在首次
绘制后新增键不触发绘制计划重建的问题（`asaot3d/three-api-design.md` §53.8，D299），该问题在 D3D12 上同样存在
（`apps/shader-m33` 检查 A r=5 g=5 → r=21 g=148）。

#### 6.25.6 WebGL2 臂的松散 uniform 表 32 → 64（阶段五百零一）

同一个 web 全量验收里，`nyc-m36` 页面看着「有画面」（老 `verify-web` 只取 stdout 首 12 行 + 末 6 行 + fp 的 FAIL 行，
这里 1224 行里的 92 次异常全落在采样窗口之外），实际上每帧都在抛：

```
Stage3DApp frame error: Context3DNative.setUniform: the backend refused 'toneMappingExposure' (stage 1, slot 34):
  native uniform slot 34 is outside this seam's 0..31 range
```

`CityProbe` 的整场渲染（`renderFace` → `AGALRenderer.render()`，一帧 55 个原生材质）里有一个材质的片元阶段声明了
35 个松散 uniform（色调映射 + 阴影 + 探针 + 雾…）；web 臂的反射按 (kind, stage) 顺序编号，`toneMappingExposure` 落到
槽 34，超过 `S3D_MAX_NATIVE_UNIFORM 32` ⇒ `setUniform` 抛异常、那一帧在任何 draw 之前中断：画面只剩天穹与 HUD
（`calls 0 tris 0`）。同一程序在 D3D12 上没事，因为那边 `S3D_MAX_NRV 64`。

改法：`vendor/stage3d_webgl.cc` 的 `S3D_MAX_NATIVE_UNIFORM 32 → 64`（GL 按名字寻址 uniform，表只是我们的容量：
2×64×256 B = 32 KB/上下文）。`native-shader/uniform-limits` 组补钉：web 表必须是 64、D3D 的 `S3D_MAX_NRV` 保持 64。
`asaot3d/tools/verify-web.cjs` 同时补一条判据：stdout 里有 `Stage3DApp frame error` 的页面不得停在 PASS 列——
这条漏讯号就是这次踩的坑。

**未修（Metal）**：`stage3d_glue.mm` 的片元阶段上限是 31（松散 uniform 与 vertex streams 共用 Metal 的 31 项 buffer 表，
见该文件头注释），nyc-m36 这种 35-uniform 材质在 Metal 臂上同样会被拒——不是改一个宏能修的（要把松散 uniform 收进
一个常量缓冲 / argument buffer）。本机没有 macOS 工具链无法验证，登记为已知限制。**（阶段五百零九已在 macOS/Metal
上实测并把松散 uniform 打包进一个常量缓冲，修法与验收见 §6.30。）**

#### 6.25.7 松散 uniform 表扩容至 128（D3D12/WebGL2）与 Stage3D/native 目标通道互斥（v0.4.501–v0.4.502，批 38）

批 38 城市两级联 PCSS + 高度图远景阴影（shade）叠加 PMREM/DFG 后，延迟光照 FS 达到 **66 个 `$Globals` 变量 / 84 个 layout 槽**，
超过 D3D12 的 `S3D_MAX_NVAR`/`S3D_MAX_NRV` 64 与 WebGL2 的 `S3D_MAX_NATIVE_UNIFORM` 64：D3D12 只打一次 warning 就截断 `nvar`，
尾部 uniform（含阴影矩阵/开关）永远收不到写入。改动：

1. **表容量**（v0.4.501）：D3D12 `S3D_MAX_NVAR`/`S3D_MAX_NRV` 64→128、`varIdx` 由 `signed char` 改 `short`（防 64..127 索引溢出），
   WebGL2 `S3D_MAX_NATIVE_UNIFORM` 64→128（`2×128×256 B = 64 KB`/上下文）；**Metal 仍为 64**（与 `pack_msl_loose_uniforms` 预编表绑定，未改）。
   单变量 payload 上限仍是 256 B（`S3D_MAX_NATIVE_PAYLOAD` 不变），本次扩的是**槽位数**而非单槽字节数。
2. **Stage3D 与 native 渲染目标通道剥离**（v0.4.502）：三后端的原生绘制/clear 曾优先绑定 `nativeColors`/`nativeTarget`/`nativeColor`，
   而 Stage3D `setRenderToTexture`/`setRenderToBackBuffer`（`s3d_set_render_target`/`_at`）只更新 `rtSlots`/`renderOverride`/`overrideRt`，
   导致先调 `Context3DNative.setRenderTargets`、再切 Stage3D RT 画原生网格时可能仍画进旧 native RT。现统一「最后一次显式 RT 切换生效」：
   Stage3D 切换先清空 native 目标集（D3D12 清 `nativeColors`/`nativeDepth`/`nativeMipLevel`，WebGL2 清 `nativeTarget`，Metal 清 `nativeColor`/`nativeDepth`），
   并令 `nativeNColor = rtCount > 0 ? rtCount : 1`（使多输出原生程序绑定 Stage3D 多槽 MRT 时 `nativeProgNColor` 检查仍准确）；
   D3D12 `s3d_native_set_targets_mip` 相应改为**先调** `s3d_set_render_target` **再写** native 字段（`n==0` 结束状态保持 `nativeColors` 全 NULL、`nativeNColor=1`）。
3. **验证**：`native-shader/uniform-limits`、`stage3d/perf-hot-paths`（`varIdx` `short`）与新增 `native-shader/stage3d-target-detach` 单测全过
   （`native-shader` 12/12、`stage3d` 35/35）；`probes/nyc-shadow` 加跨通道实测断言（先 `setRenderTargets` 画无关 RT 再跑级联 Stage3D pass），
   D3D12 与 WebGL2 双端均 **30/30 PASS**，`nyc-deferred`（22/22）与 `nyc-post`（21/21）双端回归无损。

#### 6.25.7 WebGL2 臂的程序池 16 → 128（阶段五百零二）

web 全量验收 31/31 PASS 之后第一次量帧率：`nyc-m36` 的 web 页 **2.7 fps**（同一场景 D3D12 原生 59.6 fps）——
但简单 demo（rotating-cube、scene-m20、ocean-m34…）都是 60 fps，所以不是「wasm 慢」，是 nyc 这一条场景路径。
用 `G` / `R` / `H` `M` 关掉阴影 / 反射 / HUD+小地图，帧率不动 ⇒ 也不是某一个 pass。

CPU profile（CDP `Profiler`，无符号表也认得出 GL 调用）：65% 在 `getShaderParameter`、18% 在
`getProgramParameter`，`shaderSource` / `getActiveUniform` / `deleteProgram` 都在榜上 ⇒ 每帧在重编 shader。
往 GL 里数：~5 s 内 `glCreateProgram` 1754 次、`glCompileShader` 3508 次，而 draw 只有 1960 次 ——
几乎一 draw 一程序。

根因：`S3D_MAX_PROGRAMS` 在 WebGL2 与 Metal 臂仍是 **16**（D3D12 早已是 96，其注释写「nyc-m36 实测 35 个
程序」；那时 nyc 只有 31 个原生材质，后来是「39 mirrored + 55 native」= **94** 个程序）。LRU 比活跃集小
不会「变慢」而是**抖动**：循环访问 N > cap 永远驱逐下一步要用的那个，于是每个 draw 重新 link
（与 D3D12 2026-11-14 那次的失效模式相同，只是那边是 DXC/PSO、这边是 GL 驱动）。

改法：`stage3d_webgl.cc` 与 `stage3d_glue.mm` 的 `S3D_MAX_PROGRAMS` 16 → **128**（每槽 `uniVC`/`uniFC`
2 KB ⇒ 128 槽 ≈ 270 KB/上下文）。验收：同一页面 **60.3 fps**（rAF 60 封顶），整轮 `glCreateProgram`
134 次（compileShader 3508 → 268），`getShaderParameter` 一类掉出榜单。单测 `stage3d/program-cache`
的 pin 从 `#define S3D_MAX_PROGRAMS 16` 改成「≥ 96」（三臂同一下界）。**Metal 同值对齐但本机无法验证**。
**（阶段五百零九在 macOS/Metal 上实测：nyc-m36 的活跃程序是 138 个，128 仍会抖动 ⇒ Metal 池提到 512，见 §6.30。
阶段五百一十在真实 GPU 的 Chrome 上量 web 版：全岛批次后活跃集同样越过 128，web 页回落到 1.8 fps（~10 s 内 2864 次
`glLinkProgram`）⇒ WebGL2 池也提到 512，见 §6.31。）**

#### 6.25.8 WebGL2 臂的流/索引缓冲缓存（阶段五百零二）

程序池修完 2.7 → **36.9 fps**，剩余差距仍在 CPU（每帧 ~27 ms，profile 100% 忙）。这次带符号表
（`--manifest` 叠 `c-flags: ["-g"]`；注意 `--air-app` 每次重写 build.json，直接改它会被冲掉）：
`__memcpy` 36%（在 `s3d_bind_vertex_words` 里）+ `glBufferData` 12.3%，栈
`Context3DNative_drawTriangles → Context3D_submit_ex → s3d_bind_vertex_words → __memcpy`。
数数：~10 s 里 `glBufferData` **141817** 次（≈ 384 次/帧）。根因就在 seam 自己的注释上：
「no caching on this arm」—— 每 draw 把交错 words 反交错进 malloc 的临时 float 数组再整段上传；
D3D12 自 VB cache 那一轮就有 `S3D_VBC_SLOTS 2048` + `S3D_IBC_SLOTS 512` 的持久缓存。

改法：把 D3D12 的键语义（buffer 指针 + 内容 serial + 绑定签名）搬到 GL：
- `S3DWebVbc` / `S3DWebIbc` 两张表（2048 / 512，16 槽线性探测，永不驱逐；窗满回退到旧的每 draw
  上传，不丢 draw）；
- 命中只把 `c->vbo[stream]` / `c->ibo` 指向该项（`s3d_draw` 每 draw 从它们 rebind 属性指针与 EBO，
  所以这就是 rebind）；serial 变了就**原地**重传进同一个 GL buffer（动态流不涨槽位）；
- 旧的每 draw 上传路径改用 `vboScratch[]` / `iboScratch` 独立缓冲（它以前写的是 `c->vbo[stream]`，
  缓存上线后会把某个命中项正指着的 buffer 覆盖掉）；`s3d_destroy` 一并释放。
- GL 不需要 D3D 的 fence/pending 账本：命令在单一上下文里有序，`glBufferData` 重写仍在飞的 buffer
  本来就是旧路径每帧在做的事（驱动保副本）。

验收：nyc-m36 web **60.2 fps**（worst gap 17 ms），`glBufferData` 141817 → 7882；`endtime-m37`
33 → 60 fps；另 8 个抽样 demo 全部 60 fps；web 全量重编 31/31、`verify-web` 31/31 PASS、原生
10 demo 回归 OK。单测新组 `stage3d/webgl-stream-cache`（7 条）。**Metal 臂仍是
`(void)key; (void)serial;   // no caching on this arm`**（本机无 macOS 工具链，不盲改），
在 `stage3d/webgl-stream-cache` 里钉成「已知缺口」。**（阶段五百零九在 macOS/Metal 上补上同形缓存 ——
`S3DVBCEntry`/`S3DIBCEntry`，`fromCache` 标记借用所有权；钉已改为断言 Metal 也有缓存，见 §6.30。）**

#### 6.26 D3D12 每帧常量区域预算 512 → 1024（阶段五百零三，v0.4.484 → v0.4.485）

`S3D_DRAWS_PER_FRAME`（512）不只是描述符 arena 的容量，它同时是**每帧 `s3d_upload_constants` 的区域预算**：
一次上传占一个区域，顶点与片元两个阶段各算一次，而一个 3D 场景在「主 pass + 平面反射 + 阴影视锥」里会被
各画一遍。`nyc-m36` 到第十八批（57 个静态网格 / 58 个原生材质）还刚好挤在上限内；第十九批之后是
**86 个静态网格 / 79 个原生材质**，一帧的上传次数超过 512，日志出现
`stage3d_d3d: constant regions exhausted (512 uploads in one frame) -- reusing the first region; the draws
after this one may read stale constants`：从那一刻起每笔 draw 绑的是区域 0 的旧常量（帧内出现陈旧矩阵/颜色）。
「画两遍的 80 网格场景」是 3D 应用的常态而不是异常，所以这是预算太小，不是场景太大。

改法：`stage3d_d3d.cc` 的 `S3D_DRAWS_PER_FRAME` **512 → 1024**。随之 `S3D_CB_BYTES` = 4096 × 1024 = 4 MB
（每阶段每帧槽；3 个在飞槽 × 2 阶段 = 24 MB/上下文，修前 12 MB），`S3D_DESCS_PER_FRAME`
16384 → 32768（SRV 堆 3 槽 ≈ 3 MB）。**Metal 与 WebGL2 不受影响**：前者 `setVertexBytes` 把常量内联进命令
缓冲，后者上传即生效，都没有「每帧区域数」这个概念。

验收：`nyc-m36`（第十九批）运行日志不再出现 `constant regions exhausted`，一帧 p50 17 ms / p95 18 ms /
over17ms 45~52（每 512 帧窗）；单测 pin `test/unit/stage3d.ts` 的「the per-frame constant-region budget
fits an 80-mesh city in two passes（S3D_DRAWS_PER_FRAME=1024）」，`stage3d/` 组 104 项全绿。

#### 6.27 D3D12 全岛场景：程序池 256 / 常量区 2048 / 高显存适配器（阶段五百零五，v0.4.486 → v0.4.487）

`nyc-m36` 第二十八批（全岛 37k 楼 / 70k 树 / 394 地铁口 / 陆海公园层）把原生材质推到 90 个、静态网格
推到 412 个，D3D12 三处硬上限一起撞上：

1. `S3D_DRAWS_PER_FRAME` 1024 → **2048**：一次 `s3d_upload_constants` 占一个区域、顶点/片元各一次，
   主通道 + 平面反射 + 阴影视锥三遍 ⇒ 日志 `constant regions exhausted (1024 uploads in one frame)`。
2. `S3D_MAX_PROGRAMS` 96 → **256**：90 个 ShaderMaterial + 内部程序越过 96 槽后 LRU 每帧驱逐并重编译
   （p50 37 ms 对隐藏岛层 19 ms），再多 3 个叶子材质时 `GPU device lost 0x887a0006 DEVICE_HUNG`；
   256 槽下 p50 37 → 23–24 ms。
3. `d3d_hardware_adapter` 改为枚举所有能建 D3D12 设备的适配器、取 `DedicatedVideoMemory` 最大者并打印
   （本机先枚举到的已是 RTX 4090；修的是混合显卡机器可能先选核显的情况）。

单测：`stage3d/program-pool` 门槛 `>= 256`、`stage3d/d3d-glue` 的常量区门槛 `>= 2048`。

#### 6.28 D3D12 热路径第三轮：环槽复用 + 精确 fence + uniform 名称缓存（阶段五百零六，v0.4.487 → v0.4.488）

`nyc-m36` 第三十二批（全岛 / 外岛 / 内容贴图之后）原生帧率掉到 p50 30–31 ms / 27–29 fps。逐段剖分：
`s3d_wait_slot` 0 ms（非 GPU 背压）；AS3 更新 base 1.4 / shadow 7.9 / refl 5.5 / sync 0.4 ms；主 pass
4.8 ms；C 侧每帧 7.6 个动态上传 buffer 新建 + 延迟释放（3.25 ms/帧 `Release`）。五处修复：

- **动态上传缓冲按帧在飞环槽复用**（`s3d_bind_vertex_words` / `s3d_bind_index_words`）：条目带
  `unsigned slot`，serial 变化且本槽条目属于当前 `c->slot` 时原地重写同一 UPLOAD buffer。复用前必须
  `SetEventOnCompletion(e->fence, c->fenceEvent)` 等**写入/上次读取那一次提交的精确 fence**：等槽位
  最新 fence 或不等会 CPU 覆写 GPU 仍在读的映射内存 ⇒ 间歇 `DEVICE_HUNG 0x887a0006`。首次 bind 在
  `Context3D_submit_ex` 内、`s3d_draw` 开 batch 之前 ⇒ 命中路径无条件 `c2->pending = 1`。
- **`S3DNativeProg.varIdx[2][S3D_MAX_NRV]`**：布局时填 -1 / 槽位，`s3d_native_uniform` 先 O(1) 查表
  再线性回退。
- **缓存容量与快径**：`S3D_VBC_SLOTS` 2048 → **16384**、`S3D_IBC_SLOTS` 512 → **4096**；连续流
  de-interleave 用 `memcpy`；`words == NULL` 清空 stream。seam `NativeShaderRenderer._boundMask`
  解绑上一 mesh 的实例流残留。
- **生成 C 名称缓存**：`NativeProgram3D.uTag` 单调递增 + `AsShaderUCacheEntry`
  （`AS_SHADER_UCACHE_SIZE 8192`，键 = 程序指针 + uTag + 名称），`as_shader_set_uniform_vec` /
  `as_shader_bind_texture` 命中后不再扫描反射表。

单测：`stage3d/perf-hot-paths` 新增 5 条 pin；全量 `node test.ts` 示例 368 pass / 0 fail、单元 425 项
423 pass / 2 个既有环境红。`nyc-m36` 清除插桩后 28 s 第二窗口
`FRAME n=512 p50=17.00 p95=17.00 p99=18.00 max=107.00 over17ms=8`、HUD 60 fps、无 `device lost`；
web 重编 17.35 MB / 78.3 s、`verify-web --only nyc-m36 --shots` PASS。

---

#### 6.29 顶点流 seam 的 `bytes4` 边界判定（阶段五百零八，v0.4.489 → v0.4.490）

阶段四百九十五的 `s3d_bind_vertex_words` 三臂（`stage3d_d3d.cc` / `stage3d_glue.mm` / `stage3d_webgl.cc`）
把 `bytes4` 先用 `if (bytes4) components = 4` 改成 4，再去判 `if (offset + components > stride) return 0`。
但 `offset` / `stride` 计的是 **32 位字**，而 `bytes4` 在交错缓冲里只占 **一个字**（四个归一化字节出来是
四个 float 分量）。Starling 的顶点布局是 `position:float2`（字 0–1）+ `texCoords:float2`（字 2–3）+
`color:bytes4`（字 4），`stride = 5` → `4 + 4 > 5` 判定越界，绑定静默返回 0。
后果：带顶点色的程序（`MeshEffect` 的 tinted 变体，用到 `va2`）拿不到 attribute 2 → Metal 报
`stage3d_glue: native pipeline create failed: Vertex attribute a2(2) is missing from the vertex descriptor`，
整条 draw 丢弃 —— `air-starling-demo` 的 Render Texture / Masks / Sprite 3D 三个场景受影响。

修法：三臂统一改为

```c
// bytes4 是一个 32 位字（四个归一化字节），stride/offset 也按 32 位字计
const int wordsNeeded = bytes4 ? 1 : components;
if (offset + wordsNeeded > stride) return 0;
if (bytes4) components = 4;
```

钉子：`stage3d/perf-hot-paths` 新增 1 条（三臂都必须用 `wordsNeeded`，不得再出现旧的
`offset + components > stride` 与 `if (bytes4) components = 4;` 同处）。

**验收**：`examples/air-starling-demo` 重建实跑，无 `native pipeline create failed`；
三个场景截图：Sprite 3D 立方体六面着色正常、Render Texture 画布与文字正常、Masks 与 `adl` 截图一致
（背景 + Back + 舞台左上淡粉圆环；舞台被 demo 钉成 `stage.fullScreenWidth/Height` = 1800×1169，
内容按 AIR 同样落在 320 宽窗口之外，属 demo 侧假设，不是渲染缺陷）。

---

### 6.30 macOS / Metal 的 `nyc-m36`：松散 uniform 打包 + 程序池 512 + 实例化变体键 + 流缓存（阶段五百零九，v0.4.490 → v0.4.491）

**症状**：macOS 上运行 `apps/nyc-m36/NycM36`（Apple M2 Max / Metal 4 / macOS 27.2），8 秒内 1020 次
frame error，日志 616 KB：

```
stage3d_glue: MSL(fragment) compile failed: program_source:361:372:
 error: 'buffer' attribute parameter is out of bounds: must be between 0 and 30
fragment fs_main_out fs_main(fs_main_in in [[stage_in]], constant int& uToneMode [[buffer(1)]],
 ... constant int& uHasProbe [[buffer(33)]], ...)
```

`CityNative.as` 的 lit 片元着色器声明 35+ 个松散 uniform，SPIRV-Cross 给每个松散 uniform 分配独立的
`[[buffer(N)]]`，Metal 每 stage 的 buffer 参数表只有 31 项（0..30），反射编号最大到 33 ⇒ 每个 pass 编译失败、
画面全黑。WebGL2 臂阶段五百零一已把表提到 64，D3D12 臂 `S3D_MAX_NRV 64`，只有 Metal 炸。

**修法（五处，全在 `shader_compiler.cc` / `stage3d_glue.mm`）**：

1. **松散 uniform 打包**（`shader_compiler.cc` 的 `pack_msl_loose_uniforms`）：把一个 stage 的全部松散
   uniform 折成一个 `constant s3dLooseUniforms& s3dLooseBuffer [[buffer(0)]]`，成员位于 `slot*256` 字节，
   入口顶部为每个 uniform 生成 `constant T& name = s3dLooseBuffer.name;` 别名（helper 仍按参数传递）；
   反射槽位改为稠密 0..N-1（与 HLSL 臂同形）。uniform block 重编号到 buffer(1) 起（顶点阶段上限 22，避开
   `S3D_STREAM_BASE 23` 之后的顶点流）。无法处理的形状（未知类型尺寸、>256 B、既非松散也非 block 的
   buffer 参数）一律显式报错。MSL 独立探针（`temp/shaderprobe`）跑 dump 出的 nyc-m36 源码，产物经
   `xcrun -sdk macosx metal -c` 编译通过（exit 0）。
2. **宿主打包缓冲绑定**（`stage3d_glue.mm`）：`S3D_MAX_NATIVE_UNIFORM 32 → 64`、`S3D_MAX_NATIVE_BLOCK 8 → 16`；
   `s3d_native_layout` 从 no-op 改为发布每 stage 松散 uniform 的最大反射槽 +1；`s3d_draw` 每 stage 只绑一次
   `buffer(0)`，长度 `slots*256`，`≤ 4 KB` 走 `setVertexBytes/setFragmentBytes`（内联进命令缓冲），更大则
   `newBufferWithBytes`（storage shared，dirty 时重建，避免覆写在飞 GPU 读）；`s3d_native_use` 除了清 flag
   还**清零上一程序已写过的槽**（否则新程序未设置的 uniform 会读到上一程序的相机）。
3. **程序池 128 → 512**：用 `AS_S3D_TRACE=1`（新增 `full=` 实际编译计数）发现 `full=12748 / draw=53280`
   —— nyc-m36 在 macOS 上的活跃程序是 **138** 个（55 原生 lit 材质 + 39 镜像 AGAL 材质 + shadow/reflection/
   probe/sky 内部程序），128 槽的 LRU 每帧驱逐下一步要用的项，约 24% 的 draw 在做整次 MSL 编译与 PSO 重建。
   512 槽（每槽 ~2 KB，约 1 MB/上下文）后 `full` 停在 162（仅启动期），无异常。
4. **实例化步长进变体键**：`s3d_set_vertex_divisor` 过去每逢 divisor 变化就 `s3d_clear_variants` 清空该程序
   的全部 PSO 变体；nyc 的实例与静态 / 非实例 / 实例网格交替导致每帧重建 ~1.9 万个 PSO
   （`make_pso=22541 / pso_miss=3533`）。新增 `S3DBlendVariant.vertSig`（每流 4 bit：3 bit 分量数 + 1 bit
   divisor），并另存 native pending 种子路径；divisor 变化只换变体，不清缓存。`make_pso` 降到 233 / `pso_miss` 71。
5. **流 / 索引缓冲缓存与编译快径**：`s3d_bind_vertex_words` 原先每 draw 反交错 + `newBufferWithBytes`
   （39% 主线程），现移植 D3D12 / WebGL2 的键语义 —— `S3DVBCEntry`（`S3D_VBC_SLOTS 8192`，键 = 缓冲指针 +
   绑定签名 + 内容 serial，16 槽线性探测，永不驱逐）与 `S3DIBCEntry`（`S3D_IBC_SLOTS 1024`）；命中只 rebind，
   serial 变化则重建该项；`S3DStream.fromCache` / `indexFromCache` 标记借用所有权，`s3d_destroy` 释放整表。
   `s3d_compile` 加指针快径（key + vs/fs 指针都相同直接命中，不再对几十 KB 的译后源码做 FNV），
   `s3d_prog_stash/load` 随迁 `vsText/fsText`。调试：`ASC_SHADER_DUMP` 现在对 MSL 也生效，并额外 dump GLSL 原文。

**测量**（`apps/nyc-m36`，1400×828，HUD 自带的 fps 读数）：修前 **11 fps**；①+② 后 0 异常但仍 11 fps；
③ 后 `full` 归零但 HUD 不变；④ 后 40 fps；⑤ 后 **58 fps**（HUD 绿色；`draws/s≈17600`，`gpu≈17–20 ms`），
`AS_S3D_TRACE` 的 `full=139`、`make_pso=210`、`pso_miss=71` 全程不增长。
**回归**：macOS 重建并实跑 `shader-m30`（全部自检 PASS）、`instancing-m40`（含实例化 PASS）、
`endtime-m37`（ALL PASS）、`ocean-m34`（全部 PASS）；`npm run test:unit` 74/74（更新了 `stage3d/program-cache`
的 TRACE 格式、`stage3d/instancing` 的 divisor 变体钉、`stage3d/webgl-stream-cache` 的 Metal 缓存钉）。

### 6.31 Web 版 `nyc-m36` 的性能修复：程序池 512 + 编译快径 + 每程序 layout 表 + FBO 缓存（阶段五百一十，v0.4.491 → v0.4.492）

**背景**：阶段五百零九修好 macOS/Metal 的 `nyc-m36` 后，重建 web 页（`tools/build-web.cjs --only nyc-m36`），用 headed
Chrome（CDP 驱动；`ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Max)`，1280×713）实测只有 **1.8 fps**（rAF 间隔 p50
550 ms）。CDP CPU profile：83% 在 `getShaderParameter`、4% `getProgramParameter`；约 10 s 内 `glCreateProgram` **2864**
次、`glLinkProgram` **2864** 次、`getActiveUniform` 11.7 万次，而 draw 约 7.5 千次——与阶段五百零二的失效模式一模一样：
程序池又小了。

**五处修法**：

1. **WebGL2 程序池 128 → 512**：阶段五百零二时 nyc-m36 活跃程序 94 个（55 原生 + 39 镜像 AGAL），128 够用；阶段五百零九
   的全岛批次（"132 native materials"）把活跃集推过 128，LRU 重新逐项驱逐。改到 512（约 1 MB/上下文，源码注释更新），与
   Metal 臂（§6.30）同值。修后 **37.6 fps**，稳态窗口内 `glCreateProgram/linkProgram` 增量为 **0**。剩余 profile：
   `s3d_compile` 19%、`s3d_native_layout` + `as_shader_apply_layout` + UTF-8 转换约 18%、`checkFramebufferStatus` 2.4%、
   渲染器 AS3 动态访问约 15%。
2. **编译指针快径（移植自 Metal 臂）**：`s3d_compile` 在算 FNV 前先按 `key` 找缓存槽；槽里存 `srcVs/srcFs` 源指针
   （live 程序记 `progVs/progFs`，`stash/load` 随迁）。`(key, vs, fs)` 三个指针都相同就直接命中或切换，不再对几十 KB 译文
   每 draw 重算 hash；其余形状仍走原 hash 比较（保留 `Program3D.upload` 重传语义）。
3. **每程序原生 layout 表**：`s3d_native_layout` 过去只缓存「上一个程序」的解析结果，换程序即失效；材质交替时每个 draw
   都要重做一遍 `glGetUniformLocation`（每个程序约 40 个名字 + wasm→JS UTF-8 解码，占 profile 16%）。现在 `S3DProgramCache`
   带 `nLoc/nBase/nComps/nSize/nUnit/nTexTable/nBlockIndex/nLayoutHash/nLayoutValid`，`s3d_prog_stash/load` 与 `uniVC/uniFC`
   一样随程序搬移；重编译、释放槽位或 `nativeLayout` 重新解析时正确失效。每个程序只解析一次。
4. **离屏 FBO 缓存**：`s3d_set_render_target_at` 过去每次切换渲染目标都重建 FBO 并 `glCheckFramebufferStatus`（GL 同步点；
   nyc-m36 的反射 + 阴影每帧 2 次，1.3 ms/帧）。新增 `S3D_RT_CACHE 8` 按 `(colors[], w, h, isHalf)` 缓存 `S3DRt`，命中只切
   `overrideRt`；`glCheckFramebufferStatus` 只在新建 FBO 时做一次；纹理销毁时清掉引用它的表项，`s3d_destroy` 释放全部。
5. **渲染器热循环去动态查找（asaot3d）**：`NativeShaderRenderer._buildPlan` 的 plan 从动态 `Object` 改为类型化类
   `NativeUniformPlan`（`seam/asaot/three/NativeUniformPlan.as`）；`_applySamplerStates` 把 `texList` 的 per-sampler 对象拆成
   平行数组，且 `material.samplers == null` 时不再每 draw 分配 `{}`。实测 `as_dyn_get` 502 → 366 ms / 4 s，profile idle
   11% → 16%。

**测量**（headed Chrome 真 GPU，rAF 统计 4 s）：

| 阶段 | fps | rAF p50 / p95 | 稳态 GL delta |
|---|---|---|---|
| 修前（128 槽） | 1.8 | 550 / 567 ms | 2864 links / ~10 s |
| ① 程序池 512 | 37.6 | 32.7 / 34.2 ms | 0 links，34k bufferData |
| ② + 编译快径 | 59.7 | 16.7 / 18.5 ms | 同上 |
| ③④ layout 表 + FBO 缓存 | 60.0 | 16.6 / 18.5 ms | 同上（vsync 封顶，idle 11.2%） |
| ⑤ + 渲染器 plan 类 | 60.0 | 16.7 / 18.5 ms | 同上（idle 18.6%，CPU 余量） |

**回归**：重编 `nyc-m36,ocean-m34` web 页；`node tools/verify-web.cjs --only nyc-m36,ocean-m34 --shots` **2/2 PASS**
（截图 326 KB / 617 KB）；原生重建并实跑 `nyc-m36`、`ocean-m34` 无 error / 异常（ocean 自检全 PASS）；单元钉
`stage3d/program-cache` 程序池下限 96 → 512（Metal/WebGL 实际 512，D3D12 256 不变），新增 `stage3d/webgl-native-hotpath`
钉住 ①~④，`stage3d/` 全组 104/104 PASS。

**仍留的机会（非缺陷）**：`as_shader_apply_layout` 每次 `useProgram` 仍从 `Vector` 重建 8 个栈数组并让 `s3d_native_layout`
重 hash 名字（约 4%）；渲染器 `box.value` 与 `_bindAttributes` 的 `attrs` 仍是动态对象访问；城市 AS3 侧
`CityNativeSet_sync` 的 `strcmp` 亦在榜上。web 端已到 vsync 封顶，进一步收益主要是低端设备余量。

---

### 6.32 Web 版 `nyc-m36` 运行一段时间后卡死：wasm 2 GB 上限 + 建城瞬时 Vector 潮（阶段五百一十一，v0.4.492 → v0.4.493）

**背景**：阶段五百一十修完后 web 版稳定 60 fps，但用户报告运行一段时间会卡死。用 CDP 长跑探针
（`asaot3d/temp/weblong.mjs`，每 2 s 采样 fps / `HEAPU8.length` / console error）复现：约 14 s 时 wasm 堆钉在
**2048 MB** 并刷出
`[as3-aot] out of memory: malloc failed for 65536 bytes (gc heap 1984.4 MB in 10728 segments, 44.4 MB free, arena 1.0 MB)`，
随后 `exc/cerr` 飙升、页面卡死。

**根因**：

1. **建城瞬时垃圾把 2 GB 线性内存吃光**：原生端 `ASC_MEM_TRACE=1 ASC_MEM_FORCE_GC=1` 显示建城结束后的真实存活
   GC 堆只有 **852 MB**，但建城过程中的代价是 **1981 MB**——`CityIsland._upQuad` 给 67 045 棵树、每棵 9 个 quad
   各 `new Vector.<Number>(3, true)` 四次，约 **240 万个**短命 Vector；加上大块 `CityGeo` 顶点缓冲的容量增长，
   建城期峰值逼近 2 GB。启动时的 stop-the-world GC 发生在建城中途（stdout 缓冲让日志看着像建城后），把这一批
   瞬时对象计入 inuse（1981 MB），于是后续帧驱动 GC 的触发阈值变成 `inuse/8 ≈ 248 MB`；2 GB 上限只剩 ~64 MB
   余量，根本到不了触发点就先 `emscripten_resize_heap` 失败。
2. **wasm32 默认 2 GB 上限没有余量**：即使把触发修对，852 MB 存活堆 + 帧间垃圾 + 建城峰值仍会越过 2 GB；
   实测 web 页在 82 s 左右 `HEAPU8.length` 顶到 2048 MB。

**两处修法**：

1. **去掉 `CityGeo` 的坐标 Vector 中转（asaot3d）**：新增 `CityGeo.addQuadCoords(ax..dz, nx, ny, nz)` 直接转发
   到已有的 `_quad(...)`；`CityIsland._upQuad` 改为调用它，不再分配 4 个临时 `Vector.<Number>`。quad 的顶点、
   UV 与绕序完全走同一条 `_quad` 路径（uv 仍是 `addQuad` 的 0..1），画面不变。启动 GC 快照 1981 → **1723 MB**，
   原生建城日志 `ms(load 1437, build 861)` → `ms(load 849, build 808)`；完整 GC 的存活堆 852 MB。
2. **web 链接上限提到 wasm32 的 4 GB**（`src/build.ts`）：链接参数加 `-s MAXIMUM_MEMORY=4GB`（配合已有
   `ALLOW_MEMORY_GROWTH=1`）。页面按需提交物理页，小 demo 不受影响；注释里记录了 nyc-m36 的实测数字。

**测量**（headed Chrome 真 GPU，1280×713，rAF 探针）：

| 版本 | wasm 堆 | 结果 |
|---|---|---|
| 修前（2 GB 上限，无树修正） | 14 s 顶到 2048 MB | OOM 报错，页面卡死 |
| 仅树修正（仍 2 GB 上限） | 1865 MB 起，82 s 顶到 2048 MB | 180 s 内未报错，但无余量 |
| 树修正 + `MAXIMUM_MEMORY=4GB` | 1865 MB 起，峰值稳定在 **2057 MB** | 连续跑 **240 s**：59.9–60 fps、p50 16.5–16.8 ms、`exc=0 cerr=0`、无 OOM |

**回归**：`node tools/verify-web.cjs --only nyc-m36 --shots` PASS；原生重建并实跑 `nyc-m36` 无错误；单元新增
`unit: build/WasmMemoryCeiling` 钉住 `ALLOW_MEMORY_GROWTH=1` + `MAXIMUM_MEMORY=4GB` 同时出现在 wasm 链接参数里。

---

## 7. AS 侧（asaot3d）要动的清单

AS 侧是「引擎」，把编译器暴露的管道接成 three.js 风格的作者 API。本节先回答文档此前**没说清**的一件事：
这些 AOT-only 的符号，同一份 `.as` 源码交给 `mxmlc`/`adl` 时会怎样？「adl 能编译」和「运行时降级」是
**两个正交问题**，必须分开保证。

### 7.1 两条铁律：编译期可达 ≠ 运行期可达

AS3 编译器区分「编译期可达」和「运行期可达」，且 mxmlc 对「类型位置」和「表达式位置」处理**完全不同**
（`three-api-design.md:2360-2365`）：

| 位置 | 例子 | mxmlc 行为 | 找不到时 |
|---|---|---|---|
| **类型位置** | `var m:ShaderMaterial`、`function f():Context3DNative` | 编译期强制解析到真实定义 | **`#1046` 编译失败** |
| **表达式位置** | `new ShaderMaterial()`、`AGALTranslator.translate(...)` | `strict=false` 下退化成运行时名字链查找 | **`#1065` 运行失败** |

关键：`import` 本身不强制解析类，是**使用点**才强制。所以 `import flash.display3D.AGALTranslator` 能编过，
一旦 `AGALTranslator` 出现在表达式位置，mxmlc non-strict 下不报错、运行时才炸 `#1065`。

**项目已验证的标准解法**就在 `AGALRenderer.as:5596-5611`——静态引用「能编译但运行抛 #1065」，故改成
运行时 `getDefinitionByName` + `try/catch` 探测，缺失即降级：

```as3
private static function translatorClass():Object {
    try { return getDefinitionByName("flash.display3D.AGALTranslator"); }
    catch (e:Error) { return null; }   // AIR 侧没有这个类 → 降级
}
```

### 7.2 三层存在性：E6 新增符号的编译期命运

E6 要新增的东西，编译期命运**各不相同**。按「是否进入 mxmlc 编译面」拆成三层：

| 符号 | 存在性 | mxmlc 编译 | adl 运行 | 隔离手段 |
|---|---|---|---|---|
| `ShaderMaterial` | **双后端共享**（§7.3） | 通过（纯数据，无 AIR 缺失 API） | 能 `new`；`AGALRenderer` 渲染到它时报明 | 不需要隔离 |
| `NativeShaderRenderer` | **AOT-only，opt-in**（§7.4） | 通过（作者不直接 `new`，只走字符串探测） | 探测不到 → 回退 `AGALRenderer` | `getDefinitionByName` + 工厂 |
| `Context3DNative`（浮点格式/MRT/原生 shader/深度纹理） | **AOT-only，opt-in**（§7.5） | 通过（作者只走 `getDefinitionByName`，不让它进类型位置） | 探测不到 → 降级 CPU 路径 | `getDefinitionByName` + 工厂 |

**铁律**：任何 AOT-only 符号**不得**出现在作者代码的**类型位置**（否则 mxmlc 直接 `#1046`）；表达式位置
也只能通过 `getDefinitionByName` 的**字符串**间接引用（否则运行 `#1065` 且无法降级）。

### 7.3 `ShaderMaterial`：双后端共享（已拍板）

`ShaderMaterial` 只继承 `Material`，存 `vertexShader:String`、`fragmentShader:String`、`uniforms:Object`、
`defines:Object`——**这些字段 AS3 全表达得了，没有任何 AIR 缺失的 API**。所以放 `asaot3d` 共享源码，
mxmlc 编译过、AIR 下也能 `new`（类型位置引用也安全）。

```as3
class ShaderMaterial extends Material {
  var vertexShader:String;      // GLSL ES 3.00 源码
  var fragmentShader:String;
  var uniforms:Object;          // { uTime:Number, uDisplacement:Texture, ... }
  var defines:Object;           // 可选：编译期宏，拼进 shader 前导
  // 语义对照 three.js r187 ShaderMaterial（three-src/src/materials/ShaderMaterial.js）
}
```

AIR 下的真正边界在**渲染器**：`AGALRenderer` 遇到 `ShaderMaterial` 时**不认识手写 GLSL**，必须**如实报明**
「AGAL 后端不支持 ShaderMaterial」，而**不能**降级成 `MeshBasicMaterial` 之类——那是错误语义（§0 红线）。
语义对照 `three-api-design.md` §9 表格里 E6 的「three.js `ShaderMaterial` 风格」。

### 7.4 `NativeShaderRenderer` + 工厂：运行时探测（已拍板）

`three-api-design.md` §9 已定接口形状，E6 落地就是第二个 `IRenderer` 实现。但它**不能**被作者直接
`new`——AOT-only 能力类，AIR 下没有。作者只通过一个**双后端共享的工厂**：

```as3
// RendererFactory（双后端共享，mxmlc 也编它）
public static function create(context:Context3D):IRenderer {
    var cls:Class = null;
    try { cls = getDefinitionByName("asaot.three.NativeShaderRenderer") as Class; }
    catch (e:Error) { cls = null; }
    if (cls != null) return new cls(context) as IRenderer;   // as IRenderer 安全：接口双端共享
    return new AGALRenderer(context);                        // AIR / 默认 as-aot → 回退
}
```

三个要点：

1. **`as Class` 而不是 `as NativeShaderRenderer`**：`Class` 是内建类型，`as Class` 安全；`as NativeShaderRenderer`
   会把 AOT-only 类名放进类型位置，mxmlc 直接 `#1046`。`getDefinitionByName(...) as Class` 是项目
   `emit.ts:39042` 已支持的解箱路径。
2. **探测抛错不是返回 null**：`getDefinitionByName` 找不到时抛 `ReferenceError #1065`（`emit.ts:3864`），
   与 AIR 同号同语义，所以必须 `try/catch`，不能 `as Class` 判 null。
3. **`IRenderer` 接缝已存在**（`IRenderer.as` 注释就写明了「future NativeShaderRenderer will implement the
   same interface」），回退目标 `AGALRenderer` 就是现成的默认后端。

`NativeShaderRenderer` 本身（与 `AGALRenderer` 对称）遍历场景图 → 每个 `ShaderMaterial` 绑定其 GLSL ES 3.00
程序 → 上传 uniforms / 属性 / 纹理 → draw。

### 7.5 浮点格式 / 原生 shader / 深度纹理：`Context3DNative`（方案 B，被运行时探测锁定）

§6.1 层 2 的增强浮点/深度格式、§6.3 的原生 shader 提交、§6.4 的深度纹理，**全部收进一个新类 `Context3DNative`**（包名
待定，§12）。这是「运行时探测」路线下的**唯一选择**：

- 方案 A（条件符号扩展 `Context3D`）的 `Context3DTextureFormat.RGBA_FLOAT` 是**常量引用**，AS3 没有
  「常量是否存在」的运行时探测（`describeType` 能查但依赖 XML/E4X，项目已延后）⇒ 无法优雅降级，弃用。
- 方案 B 的新类**可被 `getDefinitionByName` 探测**，与 §7.4 工厂同款模式；`Context3DTextureFormat` 本身只做
  **层 1 的对齐**（对齐后仍是 AIR 六常量），层 2 的增强格式**不进**它（默认产物与 AIR 同构）。

作者用法（工厂封装探测，作者代码零类型位置引用 AOT-only 类）：

```as3
var nat:Object = RendererFactory.nativeContext();   // 内部 getDefinitionByName("...Context3DNative") + try/catch
if (nat != null) {
    var rt:* = nat.createTexture(w, h, "rgbaFloat", false);   // 浮点 RT，格式常量待定 §12
    // ... FFT 走 GPU
} else {
    // AIR / 默认 as-aot：浮点 RT 不可用 → 走 CPU FFT（§7.8 降级）
}
```

### 7.6 错误 vs 降级：运行期的两种表现边界

两个策略不是二选一，是**按能力缺失的语义后果分**（红线 `README.md:178`：降级必须显式——有探测、有测试、
有文档；AGENTS.md §1.5：绝不静默、绝不降级成错误语义）：

| 场景 | 策略 | 理由 |
|---|---|---|
| `NativeShaderRenderer` 缺失 | **降级** → 回退 `AGALRenderer` | 有等价替代路径，`IRenderer` 接缝已存在 |
| 浮点 RT 缺失 | **降级** → FFT 走 CPU（M25 同款模式） | 有等价替代路径（CPU FFT 保真） |
| `ShaderMaterial` 在 AIR 下被渲染 | **如实报错** | 无等价替代：假装成 `MeshBasicMaterial` 是错误语义 |
| 作者显式开 `--features native-shader` 但跑在 AIR | **如实报错**（启动即报） | 硬依赖缺失，无可降级 |

### 7.7 浮点 / 整数 / 深度纹理的 AS3 面

`Texture` / `DataTexture` 要能承载浮点数据（FFT 位移/频谱），对应编译器侧 §6.1 的新格式。现有 `Texture`
的 8 位 `BitmapData` 载荷模型要扩展出三类旁路：

- **浮点载荷**：`Vector.<Number>`（float32）或 `ByteArray`（半浮点打包），对应 §6.1 层 2 (a) 浮点格式。
- **整数载荷**：`Vector.<uint>` / `Vector.<int>`，对应 §6.1 层 2 (b) 整数格式（整数纹理不能用浮点采样器读，
  AS3 侧要能标注「这是整数纹理」）。
- **深度载荷**：`DEPTH_COMPONENT*` 深度纹理，对应 §6.4——它既作 depth attachment 又作可采样纹理，
  与普通颜色纹理的创建/绑定路径不同。

并且「纹理」要区分两种角色：**可采样**（绑到 shader 当 sampler）与**可渲染**（当 RT 附件）。§6.1 层 2 的
「建模提醒」说清了不是所有格式两者都行，AS3 侧 `Texture` 的创建 API 要能同时表达这两种用途（对齐
three.js 的 `WebGLRenderTarget`（可渲染）vs `Texture`（可采样）分工），不能只有一个 `createTexture`。

### 7.8 Ultra-Water 复刻的形态切换（关键决策点）

E6 落地后，**FFT 的归属从「被迫 CPU」翻转为「可以 GPU」**：

| 路线 | 之前（无 E6） | 之后（有 E6） |
|---|---|---|
| **CPU FFT**（保真） | 唯一可行（M25 HDR 就是「float panorama → CPU 预滤波 → 8bit cube」的同款模式） | 仍是兜底；float RT 不可用的降级 |
| **GPU FFT**（Tessendorf） | 不可行（无 float RT / texelFetch / MRT） | **解锁**：`OceanSim.js` 的 FFT 直接搬，位移/斜率/雅可比/泡沫都在 GPU 算 |

**Ultra-Water 的「神」在 GPU FFT**——复刻它应该走 GPU FFT，这才是 E6 存在的意义；CPU FFT 是「绕行」，
不是目标（AGENTS.md §0「不绕行」）。

### 7.9 引擎侧工作量切分

- **第一批（验证路径）**：`NativeShaderRenderer` + `ShaderMaterial` + 一个最小 FFT 海洋（Tessendorf 单级
  FFT + 位移 + 一个 float RT），在 AOT-Metal 上出画面。
- **第二批（web 免费点）**：同一套 `ShaderMaterial` 在 `--target wasm` 上直通，验证 GLSL ES 3.00 不经
  交叉编译直接跑。
- **第三批（对齐 Ultra-Water 全家桶）**：caustics / 大气 LUT / 水下 / 泡沫 / 漂浮物浮力（CPU 采样水面
  高度），逐一搬。

### 7.10 首个真实客户端：`apps/nyc-m36`（as-built，2026-11-14）

`shader-m30` 证明的是「通道能跑」，nyc-m36 证明的是「**一个 39 个网格、36 万三角形、每帧换材质**的真实
场景能跑」。做法是**镜像而非重写**：`CityNativeSet` 持有每个 `MeshStandardMaterial` 原件，`mirror()`
建一个同名字段的 `ShaderMaterial`，`sync()` 每帧把原件字段抄进 uniform（原地 `put3`，不分配），
`City.setNight()` 继续改原件，镜像只消费其结果。

**接通过程中的四个真缺陷**（都是「画了，但画成别的样子」，没有一个是编译或链接错误）：

1. **mip 掉档 94 → 0：AGAL 的 `t0..t7` 重绑踩掉原生采样器。** `Context3D_submit` 里有一段按 AGAL 程序
   的采样器表重绑 `t0..t7` 的逻辑；原生绘制走同一个提交点，于是刚绑好的原生纹理被改写成 AGAL 程序
   以为的贴图。修法是把提交点拆成 `Context3D_submit_ex(..., int keepTextures)`，原生绘制传 `1`
   （`temp/patch_keep_tex.py` 的结论，现已在 `src/emit.ts`）。
2. **原生 → AGAL 的着色器污染：`$Globals` 被当成 `vc[]` 读。** 首个原生绘制之后的第一条 AGAL 绘制
   会把上一帧的原生常量块当作 AGAL 的寄存器文件，画面出现整片错色，随后恢复。
3. **最贵的一个：把「原生已绘制」做成持久标志，等于让 AGAL 懒编译在原生序列中途开火。**
   为了跳过 `$Globals`，曾在 `Context3D_submit_ex` 里加 `as_s3d_native_drawn` 静态开关并由
   `Context3D_submit` 消费。结果是：原生绘制**直接进** `submit_ex`，标记被置位后没人复位，
   于是**同一条绘制序列中途**触发了 AGAL 的懒编译——`s3d_compile` 里唯一一处 `nativeMode = 0`
   被走到，**31 条城市绘制里 30 条被打回 AGAL 语义**，帧率 3 fps、画面半对半错。
   正确做法是**在原生绘制内直接让 AGAL 缓存失效**：`!keepTextures` 门控懒编译，
   原生绘制末尾 `self->context->gpuProgram = NULL;`。修完实测每帧 `draws 251 nat1 155`，
   首帧模式 `0 0 111…1 0 1 0…` 即「1 条 AGAL 天穹 → 30 条原生城市 → 其余 AGAL 交通/人群/天穹」。
4. **`uAlphaTest` 送对了，但着色器没用它。** 用活体直方图确认（`fs dumps … uAlphaTest histogram
   [('0', 140), ('0.45', 15)]`，只有 leaves0/1/2 是 0.45），片元里补上
   `if (alpha < uAlphaTest) discard;` 后树叶的硬边消失。

**已澄清的两个假缺陷**（记下来省下一次误判）：

- **地平面 bbox 是 `[-8000,8000]²` 且 z=0 不是 bug**：`PlaneGeometry(16000,16000,1,1)` 是 **XY 平面**
  的局部坐标，`mesh.rotation.x = -Math.PI*0.5` 才把它放平；探针读的是局部值。
- **`[nmat] color=undefined` 不是 bug**：`uniforms["uColor"].value` 是 `Vector.<Number>`（`put3`
  写的），`.x` 自然 undefined；上传走 `_toNumbers` 仍是 3 个 float。

**一个根因串起两个「公开缺陷」，已修（这是本节最贵的一条）。** 现象曾是：1.5 fps（同场景纯 AGAL
59.9 fps）、街面近景里紧邻相机的那栋楼不出现、屋顶偶发巨大黑色楔形。三条都指向 `S3D_MAX_PROGRAMS`
——它当时是 **16**，而 nyc-m36 一帧里活着的程序是 **35** 个（24~31 个原生材质 + 同帧仍在用的 AGAL
程序）。于是 LRU **每帧把整个池驱逐一遍**：

- `s3d_compile` 每帧重跑 35 次 `D3DCompile`，`s3d_select_pso` 重跑 35 次 `CreateGraphicsPipelineState`
  ⇒ 1.5 fps；
- 槽位在**一帧之内**被回收再用，正在绘制的那个程序它的 blob / PSO 被 `s3d_prog_release` 释放
  ⇒ 那一条 draw 消失在画面上（近景那栋楼、以及偶发的巨大黑色三角形）。

判据是一行探针：`S3DDRAW` 的 `comp=`（`c->statCompiles`）**每帧增长正好 35**。把上限提到 **96**
之后 `comp` 停在 35 不再增长，实测 **59 fps**，近景楼与屋顶楔形一起消失。池是静态数组
（每槽 ≈4.3 KB 的 PSO 变体缓存），**上限是内存不是时间**，96 槽 ≈420 KB/context，未用时不花钱。

**AGAL 那 9 条绘制是什么。** 原生通道镜像的是 `MeshStandardMaterial`；天穹、广告牌、灯头、地铁口、
冠顶这些是 `MeshBasicMaterial`（unlit），本来就不该走 PBR，AGAL 的 basic 程序是它们的正确归宿。
`calls=` 只统计 AGAL 绘制，所以接上原生后它从 50 → 19 → 9 是**下降**，不是「没用原生」。

**另外两处真缺陷（顺带修掉，都在接交通/人群时暴露）**：

- **交通与人群根本没进原生集。** `CityNative.install()` 只遍历 `_city.root`，而 `Traffic`/`Crowd` 的
  mesh 在同一帧稍后才创建 —— 它们的 `MeshStandardMaterial` 于是继续走 AGAL（实测每帧 19 条 AGAL
  绘制里，车与行人占大头）。修法是把遍历抽成 `CityNative.addTree(set, root)`，在这两个 root 建好后
  再 join。
- **动态几何每帧新建一个 `VertexBuffer3D`。** `_ensureBuffers` / `_ensureAttributeBuffer` 原来是
  「version 变了就新建」，而车与人的顶点数组**每帧都在变** ⇒ 每帧每网格一次 D3D12 资源创建。改成
  「尺寸不变就 `uploadFromVector` 原地重传，只有尺寸变了才重建」。
- 顺带一个 AS3 陷阱：材质去重必须用 `Dictionary`，**不能用 `{}`** —— Object 的 key 会被转成字符串，
  所有材质都落进同一个 `"[object Object]"` 槽（实测 `install()` 报 1 个材质、整城共用一个镜像）。

**取证工具箱**（都留在树里，用环境变量开关）：`ASC_S3D_DUMP=1` 打 `S3DNAT`/`S3DNATUP`/`S3DDRAW`/`S3DU`/
`S3DB`/`S3DF`/`S3DL`/`S3DM`/`S3DV`/`mip-drop`；`ASC_NATIVE_DUMP_BINDINGS=1` 打 `[pin]`/`[bindings]`。
隔离某个网格的办法是 `NativeShaderRenderer._drawShaderMaterial` 里按 `mesh.name` 前缀过滤，
以及给每个网格一个常量色（`[pcol]` 实验）；**注意截图必须确认进程是本次启动的**——残留窗口会让
「A/B 逐位相同」变成假结论。

### 7.11 收尾：把「非 PBR」也接进原生通道（`calls=0`，2026-11-14）

§7.10 之后帧里还剩 9 条 AGAL 绘制：天穹、广告牌（LED 墙）、灯头、地铁口、冠顶。它们全是
`MeshBasicMaterial`，所以一开始被当成「不需要原生」而留下。这个判断是错的，理由不是画质而是
**状态机**：AGAL 与原生在同帧交替时，每次切回 AGAL 都要重进 `Context3D_submit`，那条路径会重绑
AGAL 程序的 t0..t7、重校验 sampler 标志，还可能触发 AGAL 的 lazy compile —— 上一阶段 3 fps 的
事故就是这么来的（§7.10 缺陷 2）。把最后 9 条也接上之后，帧内只有**一个**渲染器，
`calls=0 / tris=0` 也成了「没有回退」的最干净证据。

做法是给 `CityNative` 加一对 `UNLIT_VS`/`UNLIT_FS`，给 `CityNativeSet` 加
`mirrorBasic(MeshBasicMaterial)` 与一个独立的 `basicMaterials` 列表（lit 镜像 20 个 uniform，
unlit 只要 9 个，混在一个循环里会让 sync 变成一堆 `hasOwnProperty`）。`CityNative.addTree()`
现在两类材质都收，`NycM36` 改成在车流/人群首次 `update(0)` 之后对 `_scene` 走一遍
（天穹挂在 `_scene` 而不是 `_city.root`，一次全场景遍历把它也带上；`mirror()` 按源材质去重，
重复遍历是幂等的）。

**读数**（preset 1 街面 15:30 / preset 2 时代广场 21:30）：`calls=0 tris=0`、
**59.7 fps / 62.9 fps**、43 个材质原生（32 lit + 11 unlit）、`comp` 不再增长、`mip-drop` 0 行。
夜间 LED 墙（绿/黄/蓝三块）、底商亮窗、亮窗立面全部正常自发光。

**踩到的坑（都是真缺陷，不是配置）**：

1. **ACES 不能用在 unlit 通路。** 第一版照抄 lit 的尾部（fog → ACES(exposure) → sRGB），
   天穹立刻被洗白：同一像素从 `(166,195,217)` 变成 `(199,219,233)`，蓝色掉了约 30 个码值。
   原因是这些表面的颜色**本来就是显示参考的最终像素**（天穹渐变是直接画进 BitmapData 的，
   LED 墙与底商 fascia 是 sRGB 位图，灯头是一个平值），对它们做色调映射等于二次曝光。改成
   「直乘 + 雾混合、直接输出」后与迁移前逐像素一致；顺带 unlit FS **不要声明 `uExposure`** ——
   编译器会把未使用 uniform 剪掉，`as_shader_set_uniform_vec` 对不存在的名字会抛 `ArgumentError 2008`。
2. **同步经验：改 shader 源码时锚点必须包含 const 名字。** 我用
   `uniform float uExposure; + out vec4 fragColor; + const float PI` 三段做锚点去改 unlit，
   而 lit FS 里这三行**一模一样**且出现更早，`index()` 命中的是 lit，结果把 lit 的 helper 与
   main 整段删掉了（表现为整屏只剩天空色、`calls=0` 但 lit 全不画）。恢复靠的是当初给 HLSL
   探针抽出来的副本 `temp/shc-city/city_shaders.h`，恢复后用像素比对验证：lit 区域 6/6 采样点
   与迁移前**逐字节相同**，才敢认为等价。
3. 恢复 lit FS 时有第二处细节：`acesFilmic` **不带** `1/0.6` 预缩放（`uExposure` 传的就是
   `exposure/0.6`）。我一度照「three.js 源码把 1/0.6 写进算子」加了进去，实测中间调整体亮
   1.5 倍（47→72），去掉后立即与基准一致。

---

---

### 7.12 环境探针：用天穹贴图当 IBL 的镜面半边（2026-11-14）

nyc-m36 长期有一条自缚：README 写着「本构建没有环境贴图，所以 `metalness` 恒为 0」。在没有
原生通道的年代这是对的——AGAL 里做等距柱状采样要自己写球面反投影，还要挤进已经用满的 sampler
槽。原生通道打通之后这条约束只剩惯性：`CityNative.FS` 可以任意写 GLSL，一次 `reflect` + 一次
`atan/acos` 就够。

**实现只有三步**，全部落在 AS3 侧：

1. 天穹那张 `BitmapData` 本身就是等距柱状的（`SphereGeometry` 的 uv 已经是经纬度），直接当
   `uEnvMap` 用——**不为反射单独烘焙一张贴图**。
2. `CityNative.FS` 在漫反射之后加镜面项：`reflect(-V, N)` → `(atan(R.z,R.x)/2π+0.5,
   acos(R.y)/π)` → `srgbToLinear(texture(uEnvMap, euv).rgb)`，乘 `F_Schlick(f0, N·V)`。
3. `CityNativeSet.sync()` 每帧写 `uEnvMap` / `uHasEnv` / `uEnvIntensity`；`uEnvMap` 的句柄来自
   `SkyRig.skyTexture`（新加 getter），逐帧赋值以跟随天穹重绘。

`calls` 仍是 0：探针是同一张原生程序的第 21 个 uniform，不是第二条绘制路径。

**三个实测出来的边界，别踩：**

- **探针只能给镜面半边，不能给辐照度。** 加 `diffuse * 0.35` 那一版整帧均值从 46 抬到 54：
  three.js 里 IBL 与 `AmbientLight` 是两个独立输入，我们这里两者都源自同一片天，等于把环境光
  算了两遍。只保留 Fresnel 加权的镜面项。
- **`metalness` 不能靠探针补能量。** 直觉上「有环境图了就把玻璃 metalness 调到 0.55」，实测整帧
  均值 **46 → 31**：`diffuse = albedo * (1 - metalness)` 拿走的那半份漫反射，一张无 mip 链的单
  次采样补不回来。结论是玻璃仍走 `metalness = 0`，靠 `roughness`（0.42 → 0.30）拿到光泽。
- **`envIntensity` 只看 `roughness`，不看 `metalness`。** `0.06 + 0.94 * (1-roughness)²`：玻璃 0.30
  拿到 0.52，砖石 0.92 只拿 0.066，路面 0.90 拿 0.07。基线从 0.12 降到 0.06 是因为 0.12 会让每面
  砖墙都蒙一层灰蓝。

**路面的取值是量出来的，不是猜的**（同机位、同时刻，整帧均值 / 参考版 `ref-default.png` = 61）：

| asphalt roughness / metalness | 整帧均值 | 观感 |
|---|---|---|
| 0.62 / 0.16 | 61 | 整条大道洗白：掠射角 Fresnel 恒等于 1，而路面有一半是掠射 |
| 0.78 / 0.05 | 35（**假读数**，见下） | — |
| 0.90 / 0.03 | 60 | 湿但不过曝，掠射角仍有天光 |

**踩过的仪器坑（会直接给出反向结论）：** 截图时若有一个 Windows 安全中心弹窗压在最上层，整个
窗口会被系统按 **≈0.58 的乘性系数**统一压暗——天空 `(156,150,139)→(94,93,90)`、砖墙
`(43,48,50)→(25,28,29)`、路面 `(180,179,175)→(104,105,103)`，比例一致。此时「把 roughness 调高
反而更暗」这种结论完全是假的。判据：**先 `SetForegroundWindow` 目标进程、确认没有模态弹窗，再
读均值**；只比较单点像素时务必同时看一个已知不受渲染影响的区域（如 HUD 底色）是否同比变化。

### 7.13 原生 shadow pass：R32F 阴影图，街谷有了楼影（2026-11-14）

§7.11 把非 PBR 也接进原生通道后，nyc-m36 只剩一块引擎缺口最显眼：**没有太阳影**。参考版
（slop-newyork）半张图是楼影落在路面上那一刀，我们路面均值 155、参考 55——明暗关系整个反了。
旧的 AGAL shadow pass 在 D3D12 上坏在 **fs4 绑定没落地**：lookup 返回一个与位置无关的恒定值
（bias / normalBias 扫描整帧逐位不变，见 TODO 阶段四百一十一）。既然 demo 不再走 AGAL，阴影就
做成原生通道自己的渲染目标。新增 `apps/nyc-m36/src/city/CityShadow.as`。

**为什么是 R32F。** `Context3DNative.createTexture(w, h, "r32f", true, false)` 造一张可渲染的
`R32_FLOAT` 面；`s3d_select_pso` 把 RT 的**完整 DXGI 格式**编进 PSO key，深度程序自动拿到自己的
R32F PSO。一个 texel 一个 float 就是光空间深度本身——不用 AGAL 那套 RG 打包，也没有 8-bit 条带
（3 km 正交范围上 256 级 ≈ 12 m 一步，会在每面墙上长痤疮）。这是原生通道相对 AGAL 的直接红利。

**约定查源码确认，不猜。** 引擎 `Matrix4.makeOrthographic` 是 Stage3D **[0,1] 深度、Y-up NDC**；
`stage3d_d3d.cc` 的 viewport 高度为正（不做 shader Y 翻转），RT texel (0,0) 在**左上**。于是 NDC
(nx,ny) 落在 uv ((nx+1)/2, (1-ny)/2)：bias 矩阵 **Y 列 = -0.5**，与 Metal 的 top-left 约定一致
（`AGALRenderer._setShadowBiasMatrix` 注释那条）；Z 列保持单位（深度已 [0,1]，不能再 remap）。
旧路径坏在绑定，**不是这套数学**。

**实现要点：**

- 两个 position-only 程序：`SOLID` 只写 `gl_FragCoord.z`；`CUTOUT` 采 base-color alpha 做 alphaTest
  （否则每棵树投一个实心矩形）。VS 只声明 `uLightMVP`（= shadowVP * modelWorld，逐 caster 上传），
  **不声明任何 auto uniform**，所以 pass 不依赖 renderer 当前相机——它在 `updateFrame` 里、`render()`
  之前跑。
- 光相机复用 `sun.shadow.camera`（`SkyRig.setFocus` 已按镜头调好正交框），坐在太阳位置 lookAt target。
- 固体 caster 剔正面（存封闭盒远壁深度，lit 面不自遮挡）；DoubleSide 叶片两面都画。
- `CityNative.FS` 的 `shadowTerm`：世界位置沿法线偏 `normalBias`（世界单位）再投影，常数 `bias` 微调
  比较深度，**3×3 PCF** 软化；图本身**点采样**（跨轮廓插值两个深度是错的），软化靠九次二值比较平均。
  只遮太阳项（fill 是无影天空替身）；光框外返回 1，雾遮住级联边界。
- **`sun.castShadow` 永远 false**——那是 AGALRenderer 自己（D3D12 上坏的）prepass 的开关；面板
  `shadows` 旋钮驱动 CityShadow。两者分开，`calls=` 才保持 0。`NycPanelState.shadows` 默认改 **true**。

**实测（同机位灰阶均值，`calls=0 tris=0` 不变）：**

| 视图 | 读数 |
|---|---|
| 街景白天 | 路面 **155 → 88**，横向有结构：左（向阳）~108、右（楼影）~65，一条干净斜向阴影边；车底接地影 |
| 航拍 helicopter | 塔楼在网格上投出长而清晰的影子，邻楼屋顶有影形 |
| 夜景 Times Square 21.5h | 无回归，亮窗 / LED / 底商正常 |

**有空间结构**这一点决定性地区分了「真阴影」与旧 bug 的「处处恒定」。三视图均
`[CityShadow] native R32F shadow map 2048x2048, 16 casters`（城市是焊接网格，16 = 楼块 + 车身 + 人群）。

**仍欠：** 树冠不投影（`leaves`/`trunks` 的 `castShadow=false`，内容缺口）；阴影里路面 ~65 仍比参考
~32 亮（ambient/fill 整体配光问题，不是阴影 bug）；路面 planar reflection 未做。

### 7.14 路面 planar reflection：镜像相机 + 屏幕空间采样，湿沥青成型（2026-11-15）

§7.12 的环境探针只能给**天空那一半**的镜面项——路面里没有楼、没有白线、没有车灯。参考版
（slop-newyork）的湿路面恰恰靠这些成立，所以最后一块是**真镜面 pass**：新增
`apps/nyc-m36/src/city/CityReflection.as`。

**一句话结构。** 一台真实的镜像相机（位置与朝向关于 `y = 0` 反射）把整个场景渲进一张**半分辨率**
RGBA8 目标；`CityNative.FS` 在沥青上按 `gl_FragCoord.xy / uResolution` 取回这张图，按 Fresnel
混进去。半分辨率不影响对齐（uv 是归一化的），只是更糊一点——对粗糙湿路面正好。

**为什么不需要纹理矩阵。** 路面**本身就是镜面** `y = 0`。平面上任意一点 P 在真实相机与其镜像
相机里投到**同一个像素**（反射固定平面上的每一点），所以镜像目标已经对齐，取屏幕 uv 即可。

**为什么用 lookAt 相机而不是反射矩阵。** 把 `camera.matrixWorld` 关于 `y = 0` 反射会得到
行列式 -1 的左手系，**翻转所有面的绕序**，需要给 `render()` 加 per-pass 剔除翻转；改成真正的
右手相机（位置反射、`up` 反射成 `(0,-1,0)`、看向反射后的前向点）后，它就从下方看场景、绕序
正确，`render()` 的剔除完全照旧。

**防反馈。** 绘制镜像 pass 期间路面自己的 `uHasReflection` 置 0，否则它会在渲染这张图的同时
采样这张图。

**显示空间混合。** 镜像目标已被**同一个** `CityNative.FS` 做过色调映射与 sRGB 编码，所以混合
放在**色调映射之后**（在 sRGB 里 mix），否则反射会被映射两次。

**湿沥青不是镜子——两处必需的非理想化：**

- **竖直拉糊**：4 个额外采样沿 `uv.y` 偏移（权重 0.2/0.2/0.1/0.1），偏移量随 `vDepth` 放大到 3 倍。
  湿路面的微粗糙会把反射沿视线方向拉伸，而站立视高下这个方向在屏幕上**就是竖直**的。
- **湿斑掩码**：`world.xz` 上两个倍频程的值噪声（`smoothstep(0.34,0.72)` → 0.30~1.0）。用**世界**
  坐标而不是屏幕坐标：屏幕空间噪声会随相机滑动而「游」。

**必须去掉的一处双重计数。** 路面同时有「环境探针的镜面项」和「平面反射」，而两者近似的是**同一份
被反射的天空**——探针那一项才算两遍。所以 `uHasReflection != 0` 时 `envW = 0`，探针只服务没有
镜面 pass 的表面（其余全部）。这与 §7.12「探针只给镜面半边、不加 diffuse」是同一条纪律，只是
又超出了一项。

**顺带修掉的一个内容陷阱。** `CityTextures.asphalt()` 的底色 `0x4a4e52` 是**死代码**：紧随其后的
2×2 噪声循环用 `scaleColor(0x5d6063, k)` 把整张 128×128 **全覆盖**了，改底色测出来「毫无变化」。
真正生效的是循环里的字面量，已改为 `0x4b4f53`。

**实测（同一 65,194 像素路面掩码 = 反射开/关的差分，`calls=0 tris=0` 不变）：**

| 配置 | 路面均值 | 整帧均值 |
|---|---|---|
| 无反射，探针在，反照率 `0x4b` | 57.0 | 56.4 |
| 无反照率贡献（黑贴图），探针在 | 41.9 | 55.7 |
| 反射 + 探针（双重计数），强度 0.60 | 40.7 | 55.4 |
| **最终：反射 + `envW=0`，强度 0.45，模糊 0.0046** | **36.3** | **55.3** |
| 夜景 Times Square 21.5h | 31.6 | 46.4 |

参考版（golden hour）路面约 35~59。**「无反照率贡献」那一行是关键证据**：黑贴图的路面仍有 41.9，
说明原亮度的绝大部分来自**与反照率无关的探针镜面项**，而不是太阳+反照率。这也是为什么单改沥青
颜色测不出变化（81.8 → 79.7），以及为什么关掉探针后路面一次从 57 掉到 40。

**开关**：面板 `shadows` 之外新增 `R` 键 → `reflection on/off`（HUD 一行）；`_reflectionOn` 默认
true。首帧 trace `[CityReflection] native planar reflection 693x411 (half of 1386x823)`。

**仍欠：** 参考版街道整体处于楼影里（低太阳、暖色斜光），我们默认 15:30 太阳高度 37.9°，街道被
直射——这是**配光**（太阳高度/色温/ambient 配比）而不是反射或阴影的缺陷；另外楼体窗洞、消防梯、
路面补丁/裂缝/井盖等**内容细节**仍是低模。

### 7.15 首个 HDR 后期客户端：`apps/endtime-m37` 挖出的三个 D3D12 缺陷（2026-11-25）

`apps/endtime-m37`（《时间的尽头》黑洞移植）是第一个吃 **RGBA16F 场景 RT + 独立 D32 深度附件 +
多级 bloom 金字塔** 的客户端（ocean-m34 用 RGBA32F、nyc 用 R32F 阴影图，都没同时踩这三点）。首跑
崩在 `makeTargets()`：`Error #3684` / `GetDeviceRemovedReason 0x887a0001`。逐层定位到三个**真缺陷**，
均在 `vendor/` 根部修（AGENTS §0），不是 demo 侧绕行：

**① 深度纹理建了 RTV（`stage3d_d3d.cc` `s3d_create_texture_fmt`）。**
`Context3DNative.createDepthTexture` 传 `renderable=1`，D3D12 据此 `isRT=1` → 对 `D32_FLOAT` 资源调
`CreateRenderTargetView`。深度格式**不能**做 RTV（只能 DSV），该调用 `INVALID_CALL`，因 D3D12 错误
异步上报，表现为后续 `CreateCommittedResource` 返回 `DEVICE_REMOVED`。修：`isRT = renderable && !isDepth`
——深度资源只建 SRV（采样）+ DSV（绑定）。back-buffer 深度本就走 `isRT=0`，Metal 也早有 `!isDepth`
守卫，故只 D3D12 触发。debug 层信息：`A resource cannot be bound as DEPTH_WRITE and NON_DEPTH_WRITE
simultaneously` 即此。

**② PSO 的 `DSVFormat` 硬编码 D24（`stage3d_d3d.cc` `s3d_select_pso`）。**
`pd.DSVFormat` 原写死 `DXGI_FORMAT_D24_UNORM_S8_UINT`，而离屏 pass 绑的是 `createDepthTexture` 的
D32/D16 ⇒ DSV 视图格式与 PSO 不符，`CreateGraphicsPipelineState` 返回 `E_INVALIDARG`。修：取
`dsTex = renderOverride ? rtDepth : depth` 的格式作 `dsvFmt`，并把它加进 PSO key（与 `RTVFormats[0]`
的 `rtfFmt` 同理——颜色与深度附件格式都烘进管线对象，key 必须同时携带）。`test/unit/stage3d.ts`
的 key 结构钉同步加 `|%d` 字段，并新增「DSVFormat 随绑定深度格式」钉。

**③ HLSL VS↔PS varying 寄存器错位（`shader_compiler.cc`）。**
SPIRV-Cross 把 FS 输入结构 `SPIRV_Cross_Input` 从 reg0 紧凑排列。VS 输出
`vN:TEXCOORD0(reg0), vUV:TEXCOORD1(reg1), vWp:TEXCOORD2(reg2)`，而只读 `vWp` 的 FS（如 NUMERAL_FS）
把它排成 reg0 却仍带 TEXCOORD2。D3D12 要求同一语义在两阶段**硬件寄存器相同**，否则
`CreateGraphicsPipelineState` 失败（debug 层：`Semantic 'TEXCOORD' ... mismatched hardware registers`）。
修：新增 `align_hlsl_fs_inputs(fs_src, vs_src)`，在 `make_matrices_row_major` 之后把 FS 输入结构重建为
**VS 输出的全部 varying、按 VS 寄存器序与类型**（跳过 `SV_*`；声明未读的 varying 合法）。Metal 按
`[[user(locn)]]` location 链接、GL 按 location 链接，均不受影响；nyc/ocean 的 FS 读全部 varying（序一致）
故此前未触发——这是「FS 读 varying 子集」才暴露的缺陷。

**诊断闸门（保留，env 门控，默认关）**：`ASC_S3D_DEBUG=1` 在任何设备创建前启用 D3D12 debug 层
（`d3d_glue.cc:d3d_init_shared`，设备与 Skia 共享故必须在此而非 `s3d_init_backend`）；PSO 失败路径
排干 `ID3D12InfoQueue`（≤6 条 `D3D12: ...`）再 `ClearStoredMessages`；`ASC_SHADER_DUMP=1` 在
`make_matrices_row_major` 后转储 HLSL VS/FS 源。三者把「设备移除/PSO 失败」从异步黑盒变成可读信息，
是本轮定位三个缺陷的工具。

**移植形状决策**（点图元→视空间四边形、无实例化→CPU 合并 swarm、无 normalMatrix→旋转烘进法线、
additive 预乘 alpha=1、billboard 纹理垂直翻转）见 `asaot3d/three-api-design.md` §40.7（D236–D241、
R119–R123）与 `asaot3d/apps/endtime-m37/README.md`。

## 8. 红线：AOT-only，AIR 侧如实报明

**这条链 AIR（adl）走不了**——Adobe 的 `Context3D` 既没有浮点 RT，也没有 GLSL3 直通。所以：

- **AOT 侧**：`--features native-shader` 开启后，浮点 RT / MRT / 原生 shader 全部可用（native 走 Metal/D3D，
  web 走 WebGL2）。
- **AIR 侧**：同一份 `.as` 在 `adl` 下**本来就**没有这些 API ⇒ 按 §1.5 是增强，不是欠账；AIR 侧要么黑屏、
  要么给 AGAL 降级版，**必须如实报明**，不静默。
- **跨端差异显式列出**（§1.2 标准 c）：
  - native（Metal/D3D）：完整。
  - web（WebGL2）：完整（透传 + float 扩展），但 float RT 依赖 `EXT_color_buffer_float`，需运行时查询；
    老 GPU 可能只有 half float，`RGBA_FLOAT` 降级到 `RGBA_HALF_FLOAT` 要**显式**报。
  - AIR（adl）：**不支持**，`NativeShaderRenderer` / `Context3DNative` 等类在 `airglobal.swc` 里不存在，静态引用即
    `#1065`；作者走 §7.4 工厂探测时优雅回退 `AGALRenderer`（与现有 `AGALTranslator` 在 AIR 上缺失同形，
    `AGALRenderer.as` 头部注释已记录这个坑）。

**这一条已拍板并落地**（§12）：E6 按**增强**放行、AOT-only，AIR 侧**抛错报明**而不是静默黑屏。
落地的具体形态比本文原设想更硬：

- **默认构建零字节变化**——`Context3DNative` / `NativeProgram3D` 在默认构建的符号表里**不存在**，
  `getDefinitionByName` 与 `adl` 同形抛 `#1065`；`examples/native-shader-probe.as` 与
  `test/unit/native-shader.ts` 双向钉住（含「默认构建的 C 里没有 native 方法体」与
  `#define ASC_HAS_NATIVE_SHADER 0`）。
- **引擎侧不画近似图**——`ShaderMaterial` 在拿不到 native 通道时
  `AGALRenderer._drawShaderMaterial` **直接抛错**并报出材质名与开关（`asaot3d` §37.4）。
  用 AGAL 冒充作者的 GLSL 会是「穿着合理外衣的错误答案」（AGENTS.md §0）。
- 代价已写入 `enhancements.md` §3 的 E6 行：这是**增强**，不是遗留欠账，不入「遗留待开发」。

---

## 9. 分阶段路线

| 阶段 | 内容 | 验收 | 后端 | 状态 |
|---|---|---|---|---|
| **P1 · Metal 单后端起步** | glslang+SPIRV-Cross 入 `build-tools/`；`--features native-shader` 注册；`stage3d_glue.mm` 增 float RT + MRT + 原生 MSL 编译；`NativeShaderRenderer` + `ShaderMaterial` | AOT-macOS 出画面，float RT 可渲可读，MSL **真编译** | Metal | ✅ **M3 + M6 已验收**：`shader-m30` 15 项 PASS、像素 `#804020`/`#361b0e`。验收方式从 `xcrun metal` 改运行期 `newLibraryWithSource:`（§3.4：本机无离线工具链） |
| **P2 · Web 免费点** | `stage3d_webgl.cc` 直通 GLSL ES 3.00 + `EXT_color_buffer_float`；同一套 `ShaderMaterial` 跑 `--target wasm` | 浏览器出同一画面，零交叉编译 | WebGL2 | ✅ 2026-11-03 落地，见 §6.11 |
| **P3 · D3D12** | `stage3d_d3d.cc` 增 float `DXGI_FORMAT` + 原生 HLSL 编译 | Windows 出画面 | D3D12 | ✅ 2026-11-14 落地（§6.12；`shader-m30` 15 项 PASS、像素 `#804020`） |
| **P4 · Ultra-Water 对齐** | caustics / 大气 LUT / 水下 / 泡沫 / 漂浮物浮力，逐项搬 + 对拍 | 与 three.js 参考逐项接近 | 三端 | ✅ **已落地（引擎侧）**：`asaot3d/apps/ocean-m34` 完成 Ultra-Water 全量对齐（4 级 FFT + 大气 LUT + caustics + 平面反射 + 延迟水面 + spray + 水下光柱 + 合成，86 pass/帧，7 条自检全 PASS，见 `asaot3d/three-api-design.md` §39），起点是 `ocean-m32` 的 Tessendorf FFT（256²×2 cascade、顶点纹理取值位移、MRT 位移+法线、高度读回 ±1.6 m）。**ocean-m34 自身的残余**是岸线波浪（岸距 SDF / 行进时间图 / 浅化 / 岸泡）尚未实现、水下自动测光调校不足，漂浮物视图刻意未搬；另有一条已知的 **WebGL2 侧 wasm 越界崩溃**（首帧附近，HEAD 可复现，与原生通道改动无关）。`three-api-design.md` §29.8 / §30.7 记的「直接光镜面项偏亮 3.4×、雾抬升偏弱」属于 **`walk-m26`**（AGAL/PBR 侧），不是 ocean-m34；其中雾的结论后来已被 §30.7/§32 撤回 |

**第一批只落 Metal** 的理由成立：本机 macOS + Metal，MSL 与 GLSL ES 3.00 语法接近，先把
「E6 + float RT + MRT + texelFetch」的最小闭环钉死，再铺开。

> 原 P1 验收写的是「出 Tessendorf 位移水面」——**实际第一版验收是一张 2×2 四边形**。
> 这是故意的：海洋会把「通路错」和「FFT 算错」两种错缠在一起，而四边形的像素能逐位对上
> `uColor.rgb * vUV.x`。FFT 归 M7。

---

## 10. 风险与工作量

| 风险 | 说明 | 缓解 |
|---|---|---|
| **glslang+SPIRV-Cross 引入体积** | 两个静态库 MB 级，违反 §1.2(d) 若默认链 | **opt-in**：`--features native-shader` 才链，默认构建零增长 |
| **交叉编译语义坑** | GLSL ES 3.00 的 `uint`/`texelFetch`/MRT 到 MSL/HLSL 的映射有边角（精度修饰符、`flat` 插值、整数除法） | 用 Khronos 官方链（非自研），边角坑已在 Flutter/Godot 生产验证过；每个特性配单元钉 |
| **MSL/HLSL 语义差异** | 三端行为不完全一致（如 float RT 精度、MRT 数量上限） | 沿 `display3d.md` §10.5「未验收不静默」口径，逐端实测登记 |
| **运行时交叉编译耗时** | 首次编译某 shader 有 glslang+SPIRV-Cross 开销 | 程序缓存（[`display3d.md`](display3d.md) §9.11 同思路）；build-time 预编译作后续优化 |
| **AOT-only 红线争议** | AIR 侧跑不了，可能被当成「欠账」 | §8 说清：AIR 从来没有这 API，是增强不是欠账；先拍板 |
| **工作量** | 编译器侧（格式+MRT+胶水）+ 引擎侧（renderer+material）+ 交叉编译链，跨三端 | 分四阶段，P1 Metal 先跑通，逐阶段验收 |

---

## 11. 验收标准（DoD）

E6 一个阶段「做完」须同时满足（对齐 AGENTS.md §4）。**下表按「已验收 / 未验收」分开**，
避免把「代码落了」当成「验收过了」：

| # | 标准 | 状态 |
|---|---|---|
| 1 | `--features native-shader` 开启后，`Context3DNative`（§6.3）能提交 GLSL ES 3.00 源码并正确编译到目标后端 | ✅ **已验收**——但不是 `xcrun metal`（本机无离线工具链，§3.4），而是运行期 `newLibraryWithSource:`；`shader-m30` 的 15 项里前 12 项就是这个通路（含顶点译文里的 `[[buffer(n)]]` 与 `main0` 入口、ES1.00/legacy 拒绝带行号） |
| 2 | float RT（至少 `RGBA_HALF_FLOAT` / `RGBA_FLOAT` / `R32F`）读写正确，读回数值在容差内 | ✅ **已验收**——阶段三百五十五 的 `asaot3d/apps/shader-m31` 13 项：32F/16F 目标可渲可读，且 fp16 **确实丢位**（不是被抬成 32F）。此前只有 `shader-m30` 画后台缓冲再 `drawToBitmapData` 的通路验证 |
| 3 | MRT 至少两附件，`layout(location=0/1) out` 落对 | ✅ **已验收**——阶段三百五十五：两附件**分别**读回（不再只是反射里那句 `colorAttachments == 2`） |
| 4 | `examples/*.as` 有最小示例，`as-aot --features native-shader examples/x.as --run` 跑通 | ✅ **已验收**——`examples/native-shader-probe.as`（编译器侧）+ `asaot3d/apps/shader-m30`（引擎侧）。**不是「FFT 海洋」**：原 DoD 写的是海洋，实际改成四边形，理由见 §9 |
| 5 | 默认构建（不带 `--features native-shader`）**逐字节不变**，`Context3DTextureFormat` 与 AIR 六常量逐字对齐 | ✅ **已验收**——`test/unit/native-shader.ts` 双向钉（默认构建无 native 方法体 + `#define ASC_HAS_NATIVE_SHADER 0`） |
| 6 | AIR 侧如实报明（不静默黑屏） | ✅ **已验收**——默认构建/`adl` 下 `shader-m30` 打印 `NO-CHANNEL` 并退出 0，`ShaderMaterial` 直接抛错 |
| 7 | `test/unit/` 有源级钉子（新格式枚举、MRT、`--features` 注册、负例「AIR 不支持」） | ✅ `test/unit/native-shader.ts` |
| 8 | `enhancements.md` §3 E6 状态更新、`README-CN.md`/`README.md` 同步、版本号递增 | ✅ v0.4.314 立项+M2、v0.4.316 M3 通路 + M6 |

> **1/2/3 的区别曾经很重要**：通路（源码 → MSL → 管线 → draw → 像素）先跑通，而**浮点目标与 MRT 的读回**当时没验，
> 所以那句话当时只能说到「API 在、格式建得出来」，不能说到「数值对」——它正是 M7（FFT 需要两张浮点图）开工前必须补的第一件事。
> **2026-11-03 补记**：三项已由阶段三百五十五 的 `shader-m31` 补齐（32F/16F 读写且 fp16 丢位、MRT 两附件分别读回、
> 深度纹理作附件的遮挡判定），M7 随后在引擎侧落地（`ocean-m34`）。

---

## 12. 拍板记录

**已拍板（本轮实现即结论）**：

- **源语言**：GLSL ES 3.00（§4）。
- **`ShaderMaterial` 存在性**：双后端共享（§7.3）。
- **AOT-only 能力隔离机制**：运行时探测（§7.4 / §7.5）。
- **浮点格式 API 形状**：方案 B「新类 `Context3DNative`」（被「运行时探测」锁定，§7.5）。
- **① AOT-only 红线**：按**增强**放行（§8），且落地比设想更硬：默认构建零字节变化 + 引擎侧抛错报明。
- **② 编译时机**：**运行时**（three.js 同形）——`uploadProgram` 返回 `ok=false` + `infoLog`，不抛。
  build-time 预编译维持 §8 的「未做」登记。
- **④ 命名**：`flash.display3D.Context3DNative` / `flash.display3D.NativeProgram3D` /
  `asaot.three.NativeShaderRenderer` / `asaot.three.RendererFactory` / `asaot.three.ShaderMaterial`；
  格式常量是 `String`（`"rgba32f"` 等 9 个，与 `Context3DTextureFormat` 同形）。
- **⑤ 可达性钩子**：选**清单字段 `extra-roots`**（+ CLI `--extra-roots`），不用 `[WasmExport]`——
  那个注解会被迫兼管两件事（JS 导出 / 闭包根），语义不单一。
- **⑥ 离屏 MSAA**：逐目标 `setRenderTargetSamples(tex, n)`，默认 1（§6.10）。不把它做成 `Context3D`
  的全局开关：全局开关会逼全屏数据 pass 一起多采样，纯浪费。

**仍待拍板**：

1. **FFT 归属**：E6 解锁后走 GPU FFT（§7.8 推荐，不绕行）还是保留 CPU FFT 兜底？——它直接决定 M7 的形状，
   开工前定。
2. **浮点目标的验证口径**：容差怎么定（逐位 / 相对误差 1e-5 / 只比形状）？M3 余项要拿它写断言。

---


---

## 阶段 516（v0.4.498）：原生目标集 mip 级渲染、原位区域上传与 FBO/描述符池（E-G1/E-G2/E-G3/E-G5）

面向多 pass 延迟渲染（G-buffer、SSR 粗糙度 mip 模糊链、每帧 GPU 骨骼矩阵更新）的原生通道补齐，全部为 opt-in 增强，
AIR 已定义的 `Context3D.setRenderToTexture` / `Texture.uploadFromByteArray` 行为保持不变。

- **`setRenderTargets(colors:Array, depth:TextureBase = null, mipLevel:int = 0):void`**：
  新增尾部默认参数 `mipLevel = 0`，既有 1/2 参数调用生成 C 逐字传 `0`（`unit: native-shader/mip-region` 钉住）。
  - **WebGL2**：`S3D_MAX_NATIVE_TARGETS` 由 8 提到 **64**；FBO 缓存键为 `(colors[], depth, mipLevel)`，
    `glFramebufferTexture2D` 的 level 传 `mipLevel`（depth 固定绑 level 0）。池满时只淘汰**非当前绑定**且 `lastUsed` 最小的
    LRU 槽，**严禁盲删 `nativeTargets[0]`**。`createTexture(..., mipmapped: true)` 现在直接预分配全部 mip 层存储，
    因此写 mip k 不必先 `generateMipmaps` 就有完整 FBO。FBO incomplete（含 `glGetError` 非 0）销毁临时 FBO、清空槽位并返回失败，
    不会把坏 FBO 留在缓存里。
  - **D3D12**：`S3DTexture` 增 `mipState[32]`（每 subresource 独立状态）与 `mipRtv[32]`（每 mip 缓存的 RTV 描述符槽，mip 0 仍用 `rtvSlot`）；
    所有原本整资源状态转移都经 `s3d_tex_state_all` 同步各层，而目标切换与 batch 结束只对绑定的那一 subresource 发 barrier 并转回
    `PIXEL_SHADER_RESOURCE`。`s3d_bind_target` 的 `same` 判定加入 `boundMip`，切到同一张纹理的另一 mip 也会重绑 `OMSetRenderTargets`。
    draw 的 `ClearRenderTargetView`、viewport 与 scissor 都按目标 mip 尺寸计算（`max(1, w >> mip)`）。创建期另修：纹理销毁/revive
    释放并复位扩展 `mipRtv`；`S3D_MAX_RTV` 64 → **1024**、`S3D_MAX_DSV` 16 → **1024**（均为非着色器可见描述符堆，服务多目标与多深度附件管线）。
  - **Metal**：`rp.colorAttachments[i].level` 设为 `nativeMipLevel`，并显式 `setViewport` 为 mip 尺寸（Metal 默认 viewport 用 level 0 宽高）；
    `mipLevel > 0` 在多采样 pass 上明确拒绝（不支持 MSAA mip 附件）。mip 0 行为与旧路径完全一致。
  - **E-G5 显式报错不静默**：`mipLevel < 0 || >= 32`、空颜色附件却传非 0 `mipLevel`、非 mipmapped 纹理或越界 mipLevel、颜色附件互不同尺寸、
    depth level 0 尺寸与颜色 mip 尺寸不符（后端**拒绝整个目标集**，不再像旧代码那样只打 stderr 然后把深度关掉）都抛 `ArgumentError #2004`，
    消息带具体附件序号与期望/实际尺寸。
- **`uploadTextureRegion(tex:TextureBase, x:int, y:int, w:int, h:int, data:ByteArray, offset:uint = 0):void`**：
  对 level 0 的 `[x, y, w, h)` 矩形做**原位 GPU 纹理更新**，绝不销毁/重建 `tex->gpu`（根治 `uploadFromByteArray` 对
  `rgbaHalfFloat` 销毁重建并丢 renderable 的问题，且补上 `rgba32f` 上传路径）。
  支持格式：`bgra`、`rgba32f`、`r32f`、`rg32f`、`rgbaHalfFloat`、`r16f`、`rg16f`、`r8`；`r11g11b10f` 与 depth 格式明确抛 `#2004`。
  字节约定与 Stage3D `Texture.uploadFromByteArray` 一致：从 `data[offset]` 起读取紧密排列的小端纹素行（用 `writeFloat`/`writeShort` 写入前把
  `ByteArray.endian` 设为 `Endian.LITTLE_ENDIAN`）。越界矩形、空 `ByteArray`（`#2007`）或字节数不足抛 `#2004` 且带 needed/available 字节数。
  - **D3D12**：行 pitch 按 256 B 对齐拷入上传堆缓冲，在**当前打开的 batch**（或临时打开的 batch，录完立即不阻塞提交）里记录
    子资源 0 的 `COPY_DEST` → `CopyTextureRegion`（`DstX/DstY` 偏移）→ `PIXEL_SHADER_RESOURCE` barrier，并用 `s3d_defer_release`
    把临时缓冲挂到本次提交 fence 后释放——**不做阻塞 fence 等待、不重建纹理**。
  - **WebGL2**：`glBindTexture` + `glPixelStorei(GL_UNPACK_ALIGNMENT, 1)` + `glTexSubImage2D` + 恢复默认对齐 + `sk_gr_reset_context()`。
  - **Metal**：在当前 `MTLCommandBuffer`（同一队列）上插 blit encoder `copyFromBuffer:toTexture:`，编码器顺序保证与前后渲染 pass 自动排序、无 fence 等待。
- **D3DCompile 浮点契约**：`s3d_compile_stage` 传 `D3DCOMPILE_FP_CONTRACT_OFF`（若 SDK 头定义了该宏），与构建层 `-ffp-contract=off`
  对齐，禁止 HLSL 编译器把 mul+add 融合成 FMA 改变 IEEE 舍入结果。
- **验收**：`unit: native-shader/mip-region` + `stage3d/*`、`native-shader/*` 单元全绿；`asaot3d/probes/native-mip-region/` 运行时 GPU 探针在
  D3D12（39 项 PASS（含 `mat4[4]` std140 步长））与浏览器 WebGL2（E-G1 32 组×32 帧 FBO create/delete 增量精确为 0、80 组超 64 池后 LRU 淘汰且颜色全对，E-G2/G3/G5 全过）实测通过。

## 13. 参考链接

- [Ultra-Water](https://github.com/Humpalumps/Ultra-Water)（three.js/WebGL2 海洋演示，E6 的触发场景）
- [Flutter Impeller](https://docs.flutter.dev/perf/impeller)（glslang + SPIRV-Cross 链的工业参照）
- [glslang](https://github.com/KhronosGroup/glslang)（Khronos，GLSL → SPIR-V，Apache-2.0）
- [SPIRV-Cross](https://github.com/KhronosGroup/SPIRV-Cross)（Khronos，SPIR-V → MSL/HLSL/GLSL，Apache-2.0）
- [three.js r187 ShaderMaterial](https://threejs.org/docs/#api/en/materials/ShaderMaterial)
- 本文引用的仓内事实：`src/symbols.ts:7556`（纹理格式）、`src/runtime.ts`（AGAL 翻译器）、
  `vendor/stage3d_{glue.mm,webgl.cc,d3d.cc}`（三端胶水）、`asaot3d/seam/asaot/three/{IRenderer,AGALRenderer}.as`。

### Stage 516 补丁（v0.4.499）：WebGL 原生 uniform 宽度与单 mip 纹理采样器完整性

- **非数组 uniform 元素数恒为 1**：`setUniform4f` 给 `float`/`vec2`/`vec3` 传 16B（Metal/D3D 四槽字填充约定）时，`s3d_apply_native_uniforms` 原先按 `staged/comps` 推出 `n=4`/`n=2` 调 `glUniform1fv`/`glUniform2fv`，WebGL 对非数组 uniform 以 `INVALID_OPERATION` 拒绝，uniform 静默保留旧值。现非数组恒传 `1`，数组元素数夹在 `1..nativeSize`。钉：`native-shader/uniform-width`。
- **单 mip 纹理上的 `MIPNEAREST`/`MIPLINEAR` 不再令纹理不完整**：原 `s3d_set_tex_params` 对 `m=1` 无条件设 `NEAREST_MIPMAP_NEAREST`（即便 `filter=linear`），又不设 `MAX_LOD`。在 WebGL2 下只有 level 0 的纹理配 mipmap `MIN_FILTER` 即 texture incomplete，`texture()` 与 `texelFetch()` 全返黑；而 D3D12 的 SRV 只有 1 层 mip 自动收敛到 level 0。现原生路径用 `s3d_set_native_tex_params`：`MIPNONE` 或非 mip 纹理上的 `MIPNEAREST` 回落非 mipmap `MIN_FILTER` 并设 `MAX_LOD=0`；`MIPNEAREST`/`MIPLINEAR` 尊重 `filter`（`LINEAR` → `LINEAR_MIPMAP_*`）并在多 mip 纹理上设 `MAX_LOD=1000`。钉：`native-shader/web-sampler-mip`。

### Stage 516 补丁二（v0.4.500）：D3D12 深度纹理 SRV 格式与 native MRT 清屏

- **深度纹理的 SRV 不再使用 DSV 格式**：`depth32f` 资源格式是 `D32_FLOAT`，直接拿它创建 `CreateShaderResourceView` 在 D3D12 会返回 `E_INVALIDARG`（debug layer 报错、槽位为空描述符），导致延迟光照里 `sampler2D` 采样 `depth32f` 读到 0 或脏值。现 `s3d_write_srv` 在 `t->isDepth` 时把 SRV 格式覆写为 `R32_FLOAT`（`D16_UNORM` → `R16_UNORM`，`D24_UNORM_S8_UINT` → `R24_UNORM_X8_TYPELESS`），与 DSV 共享同一底层资源内存、类型解释互不冲突。钉：`native-shader/depth-srv-mrt-clear`。
- **native MRT 下 `Context3D.clear()` 清全部 `nativeColors` 附件**：原 `s3d_encode_draw` 只清 `renderOverride`（即 `nativeColors[0]`）并因 `if (!c->nativeMode)` 跳过了其余附件，6 路 G-buffer 的 1..5 号附件在背景像素保留未定义内容（`gSurface.a` 清屏 1 的约定被破坏）。现 native 分支按 `drawMip` 对全部 `nativeNColor` 个颜色附件逐一 `ClearRenderTargetView`（非 native 路径行为不变）。钉：`native-shader/depth-srv-mrt-clear`。
