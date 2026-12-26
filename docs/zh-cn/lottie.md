# Lottie 矢量动画（E2 —— ✅ 已实现，opt-in `--features lottie`）

> **状态：已完成（阶段四百七十五，v0.4.456；Windows 实机收口见阶段四百八十九）。**
> `flash.display.Lottie` 在 native、web 与 iOS 三端都已实装：`examples/lottie.as` **36 断言全绿**
> （macOS 实机），web 侧在浏览器里同样 **36/36、stderr 空**，iOS 侧在**模拟器与真机**上同样
> **36/36、exit 0**，Windows x64 实机同样 **36/36**（v0.4.471）。默认构建里**这个类
> 根本不存在**（整类闸门），符号面与 AIR 逐字同构。
>
> **验收基准不是 `adl`**：AIR 完全没有矢量动画播放器，没有可对照的运行时。基准是
> **Skottie 自己的参考渲染**（`temp/lottie-probe/ref.cc` 直接驱动 `Animation` 逐帧出 PNG），
> 期望值就是那份参考图在对应帧上的像素。建基准的方法与踩坑见 §8。
>
> 本文的前身是 [`enhancements.md`](enhancements.md) §4.2 的 4 行设计规划；判据与五条入库
> 标准仍以那份文档 §1/§2 为准。

---

## 1. 判据与定位

### 1.1 为什么是增强

AIR 的 `flash.display` 里**没有矢量动画播放器**：`Loader` 只认 SWF/JPG/PNG/GIF，`MovieClip`
的时间轴来自 SWF 烘焙，没有任何「读一份 Bodymovin JSON 并播放」的 API。所以 Lottie 是
**结构性的 AIR 之外**，不是「AIR 少了一个成员」。

与 FFI（E11）的关键差别：**Lottie 不与任何既有能力重叠**，也**不走 FFI**——它是我们接一个
已链接的库，走 `vendor/skia_glue.cc` + 自定窄 ABI，与 SVG/Video/SQLite 同路。

### 1.2 为什么比 SVG（E1）贵一个量级

SVG 便宜是因为它**不需要新 AS3 面**：`Loader.load → Bitmap` 是现成通道，SVG 只在既有解码
入口挂一个魔数嗅探。实证：`src/symbols.ts` / `src/emit.ts` 里那 10 处 "SVG" 命中**全是
`svgaplayer`（第三方 AS3 库）**，SVG 特性本身在这两个文件**零改动**。

**Lottie 是动画，`Loader` 产出静态 `Bitmap`，装不下逐帧推进**，所以必须新造一个显示对象类
⇒ 动 symbols + emit + runtime + 渲染分派 + 帧循环。

**`Loader.load("*.json")` 这条路不成立**，规划阶段曾把它列为候选，实装前已否掉。

### 1.3 五条入库标准

| # | 标准 | 落地情况 |
|---|---|---|
| a | 落在 AIR 语义之外 | AIR 无矢量动画播放器 |
| b | 绝不静默 | 开关未开**类不存在**；解析失败抛 `Error` 带 Skottie 诊断；远程资产**报明拒绝**（§4.4） |
| c | 跨端差异显式列出 | 两端都支持；文字覆盖度有 ±4 像素的实测差（§6.6），字体注入是 web 的前提（§7.2） |
| d | opt-in 且不膨胀默认产物 | native **链接层零改动**（归档早已在表里，靠 dead-strip）；web 三个归档**按开关 gated**（§7.1） |
| e | 过 DoD | `examples/lottie.as` + 3 份素材 + `unit: lottie/` 68 钉 + 双语文档 + 版本递增 |

---

## 2. 库与 API

### 2.1 归档与链接

```
vendor/skia/lib/macos-arm64/libskottie.a      789 936 B   （早已存在）
vendor/skia/lib/macos-arm64/libskresources.a   29 928 B
vendor/skia/lib/macos-arm64/libsksg.a         150 744 B
vendor/skia/lib/wasm/libskottie.a             755 240 B   （阶段四百七十五重编）
vendor/skia/lib/wasm/libskresources.a          26 190 B
vendor/skia/lib/wasm/libsksg.a                129 082 B
```

- **native**：`src/air-app.ts:745–746` 的 `linkLibs` 早已含 `skottie`/`sksg`/`skresources`
  ⇒ **链接层零改动**。
- **web**：原本没有这三个归档。本阶段把 `out/wasm/args.gn` 的 `skia_enable_skottie` 从
  `false` 改 `true` 重编（`gn gen` + `ninja`，**1637/1637 步、exit=0**），skottie 的 gn deps
  自动带出 sksg/skresources/skshaper/skunicode。产物 vendored 进 `vendor/skia/lib/wasm/`。

### 2.2  vendored 头文件闭包（构建不需要 Skia 源码树）

`Skottie.h` → `SlotManager.h` → `modules/skottie/src/SkottieValue.h`，而 `vendor/skia/modules/skottie/`
原本**只有 `include/`**。用 `clang -H` 求出完整闭包后 vendored 了 **6 个 src 头**：

```
modules/skottie/src/SkottieValue.h
modules/skottie/src/animator/Animator.h
modules/skottie/src/text/{Font,TextAdapter,TextAnimator,TextValue}.h
```

`unit: lottie/` 逐个钉它们存在——少了任何一个，构建就会去找 `build-tools/skia-src`，
而那棵树在用户机器上不存在。

### 2.3 用到的 API

| 用途 | API |
|---|---|
| 构建 | `Animation::Builder().setFontManager(...).setResourceProvider(...).setLogger(...).make(data, len)` |
| 绘制 | `render(SkCanvas*, const SkRect* dst)` |
| 定位 | `seekFrame(double)`（**帧索引**，可小数）/ `seekFrameTime(double)`（**秒**） |
| 元信息 | `duration()`（秒）/ `fps()` / `inPoint()` / `outPoint()` / `size()` / `version()` |
| 资产 | `skresources::DataURIResourceProviderProxy` + `CachingResourceProvider` + 自写文件 provider |

### 2.4 三条上游红线（头文件明写）

1. **`render()` 前必须先 `seek()`，否则是 UB**（`Skottie.h:213–214`）。
   ⇒ 胶水层在 `make` 成功后**立刻 `seekFrame(0)`**，这是构造的一部分，不是调用方可忘的事。
   漏了它的症状是**首帧随机内容或崩溃，而不是报错**。`unit: lottie/` 钉了「seek 在交出手柄之前」。
2. **`seek(SkScalar)`（归一化 [0..1]）已废弃**（`Skottie.h:224`）⇒ 只用 `seekFrame`/`seekFrameTime`。
   钉了 `anim->seek(` 不得出现。
3. **默认裁剪到内在 bounds**（`kDisableTopLevelClipping` 未设时）。当前**不开**该旗标，与上游一致。

---

## 3. 上屏口径：矢量直接 paint 进显示 canvas

### 3.1 决定与依据

**Skottie 的矢量指令直接 paint 进显示 canvas，不在中间垫一层 `BitmapData`。**

Lottie 是矢量，它的同类是 `Shape`/`Graphics`，不是 `Bitmap`/`Video`：

| 类 | 上屏方式 | 地标 |
|---|---|---|
| `Shape` | `as_graphics_paint(canvas, g)` **直接 paint** | `src/emit.ts:23921` |
| `Bitmap` | `as_bmd_visible_image(bd)` 取 SkImage 再 draw（光栅） | `src/emit.ts` 的 Bitmap 分支 |
| `Video` | `as_video_frame()` 取解码器拥有的 SkImage 再 draw（光栅） | 同上 Video 分支 |
| **`Lottie`** | **`sk_lottie_render(h, canvas, 0, 0, w, h)` 直接 paint** | `as_render_object_content` 的 Lottie 分支 |

垫 BitmapData 的代价有明文纪律钉死——`src/runtime.ts:12384`：

> Offscreen bake surface (cacheAsBitmap / auto-bake): **ALWAYS a CPU raster surface, independent of
> the window backend.**

即强制 CPU 光栅 + 固定分辨率（放大就糊）。视频侧的教训同向：阶段四百四十六的零拷贝把
4K 10-bit 每帧 CPU 从 5.4 ms 降到 0.13 ms，靠的正是绕开读回。

`dst` 取动画**内在尺寸**置于原点，由显示列表的变换矩阵去缩放 ⇒ 任何缩放下都锐利。
`examples/lottie.as` 用 2 倍矩阵 draw 钉了这一点。

### 3.2 像素出口白送

想要像素的用户走**既有** `BitmapData.draw(lottie)`——它收 `IBitmapDrawable`，任何显示对象都行，
零额外代码。**这不是上屏路径，只是断言/取像素的出口。**

### 3.3 静止帧

`cacheAsBitmap` / auto-bake 的快照在 `DisplayObject._cache_image`。Lottie 作为 DisplayObject
自动参与这套机制，**未自造缓存**。

### 3.4 CPU 还是 GPU：跟随窗口后端，Lottie 自身没有开关

`vendor/skia_glue.cc` 的 `sk_lottie_render()` 只有一行透传 —— `a->render((SkCanvas*)canvas, &dst)`。
Skottie 的矢量指令画进**合成器递给它的那个 canvas**，所以光栅落在 CPU 还是 GPU 由**窗口后端**决定，
与 `--features lottie` 无关：

| 场景 | canvas | Lottie 在哪光栅 |
|---|---|---|
| 窗口 `<renderMode>cpu</renderMode>` | CPU 光栅面 + 流式纹理 | CPU |
| 窗口 `<renderMode>direct</renderMode>` / `gpu`（`ASC_RENDER_WINGPU`：Windows D3D12 / macOS Metal / web WebGL2） | GPU 后端面（共享 `GrDirectContext`） | GPU（Skia GPU 后端） |
| 无头（`stage.render` / `BitmapData.draw` / `lottie.as` / `lottie-stage.as`） | CPU 光栅面 | CPU |
| **烘焙面**（auto-bake / `cacheAsBitmap`） | **恒为 CPU 光栅**（§3.1） | CPU |

播放中的 Lottie **每帧标脏**（§6.7），按自动烘焙「每帧动就落 live」的规则不会留在烘焙态，所以正常播放时
它直接画进窗口 canvas —— GPU 构建下就是 GPU；只有显式 `cacheAsBitmap` 或静止后被自动烘焙时，才走那张
恒 CPU 的烘焙位图。GPU 上屏的实测见 §6.9。

---

## 4. AS3 面

### 4.1 类形状（已实现）

```as3
package flash.display {
    public class Lottie extends DisplayObject {   // 只在 --features lottie 下存在
        public function Lottie(source:* = null);
        public function load(source:*, basePath:String = null):void;
        public function play():void;
        public function stop():void;
        public function gotoAndPlay(frame:Number):void;
        public function gotoAndStop(frame:Number):void;
        public function seekFrame(t:Number):void;      // 0 基帧索引，可小数
        public function seekTime(seconds:Number):void;
        public function dispose():void;
        public function get duration():Number;         // 秒
        public function get fps():Number;
        public function get totalFrames():Number;
        public function get currentFrame():Number;     // 0 基、可小数
        public function get playing():Boolean;
        public function get animationWidth():Number;   // 内在 size()，不是缩放后的 width
        public function get animationHeight():Number;
        public function get version():String;
        public var loop:Boolean;                       // 默认 true
    }
}
```

**整类闸门**：`src/symbols.ts` 的 `if (this.hasFeature('lottie'))` 内才 `classMap.set('Lottie', …)`，
照 `Context3DNative`（`:8056`）的形状。开关未开时名字不存在 ⇒ `new Lottie()` 是普通未知类型
编译错，`getDefinitionByName` 与 `adl` 同形。

### 4.2 帧号单位刻意不同于 MovieClip

| | `MovieClip`（AIR） | `Lottie` |
|---|---|---|
| 帧号 | `int`，**1 基** | `Number`，**0 基、可小数** |
| 依据 | SWF 时间轴是离散帧 | `Skottie.h:240`「Fractional values are allowed and meaningful」 |

亚帧插值是**有意义的语义**（`0.5` = 第一二帧之间），1 基整数会把它抹掉。AIR 没有这个类，
不存在对齐义务；但从 MovieClip 迁移的人**会差一帧**，故在此点名。

`duration` 是**秒**，`totalFrames = duration * fps`。`inPoint`/`outPoint` 未暴露（见 §9）。

### 4.3 播放推进：墙钟，不是「每帧 +1」

`as_lottie_tick()` 在帧边界（`as_mc_tick()` 旁）推进，回调按**真实经过时间**算：
`f = _frame + dt * fps`。因为 `Stage.frameRate` 是**整个应用一个值**，数 tick 会让动画速度
跟着应用帧率变，那不是 Lottie 语义。

到末帧：`loop` 为真则 `fmod` 回绕；否则夹到末帧、`_playing=false`、退出播放池。

### 4.4 加载与失败

`source` 接受 `String`（JSON 文本）与 `ByteArray`（UTF-8 字节），**包括 ByteArray 的子类**。
`basePath` 解析 JSON 里的相对资产路径，`null` 用 `as_app_dir()`（可执行文件所在目录）。

| 情形 | 行为 |
|---|---|
| 开关未开 | 类不存在 ⇒ 编译错 |
| 类型不对 | 抛 `Error("Lottie.load: source must be a String or ByteArray")` |
| JSON 非法 | 抛 `Error`，文案取 Skottie `Logger` 收来的第一条诊断 |
| 远程资产（`scheme://`、`//host/`） | **拒绝 + stderr 报明**（封顶 5 条），不静默丢资产 |
| 空实例（未 load） | getter 全 0，`play()` 是安全 no-op，不崩 |
| `dispose()` 两次 | 安全（`as_final_release` 守卫，不 double free） |

**首版不接受 URL 作为动画源**：远程加载牵涉传输面与 CORS，属 `flash-net.md` 的通道。

资产路径的「绝对」判定与运行时 `as_path_is_abs` 同口径（`/`、Windows 盘符 `C:` 与 UNC `\\srv\share`）。
Windows 上若把盘符路径误当相对（拼到 base 后面），`MakeFromFileName` 只会返回 null，
Skottie 静默丢掉那个图层——所以这条也在 `unit: lottie/` 钉了。

---

## 5. 实现结构

| 层 | 文件 | 内容 |
|---|---|---|
| 具名开关 | `src/build.ts` `FEATURES` | `lottie`：`ASC_USE_LOTTIE=1`，`targets: ['native','wasm']` |
| C++ 胶水 | `vendor/skia_glue.cc` | `#ifdef ASC_USE_LOTTIE` 块：句柄表（tombstone 复用）+ 13 个 `sk_lottie_*` + 文件资产 provider + Logger |
| 运行时 seam | `src/runtime.ts` | `extern` / 诚实 stub 双分支 + 播放池 `as_lotties` + `as_lottie_tick` + `as_lottie_mark_roots` + 终结器 kind 2 |
| 类建模 | `src/symbols.ts` | `hasFeature('lottie')` 内注册 |
| 方法体 | `src/emit.ts` | 手写 C 定义 + `Lottie_new`/`Lottie_ctor`（照 `Video_new`） |
| 渲染分派 | `src/emit.ts` `as_render_object_content` | `else if (as_is(o, &Lottie_vt))` 分支 |
| 几何 | `src/emit.ts` `as_bounds_walk` / `as_render_bounds` | 两处 Lottie 分支（内在尺寸） |
| 帧循环 | `src/emit.ts` | `as_mc_tick()` 旁挂 `as_lottie_tick()`（gated） |
| web 链接 | `src/air-app.ts` | 三个归档**按 `features.includes('lottie')` gated** |
| **AST/lexer/parser** | — | **零改动**（不新增语法） |

### 5.1 句柄与 GC

- Skottie `Animation` 是 **C++ 对象，不进 GC 堆**。AS3 侧只持 **`int` 句柄**（照 `NetStream._ns_hv`）。
- **播放中的实例是 GC 永久根**（`as_lottie_mark_roots` 在 `gc_mark_internal_roots` 里被调）。
  `stop()` 后退出池 ⇒ 可被回收。
- **终结器 kind 2**：句柄以 `(h + 1)` 编码注册（+1 是因为句柄 0 合法而 `as_final_register`
  丢弃 NULL 资源）。owner 被回收时 `as_lottie_final_free` 解码回 `h` 并 `sk_lottie_free`。
  `dispose()` 先问 `as_final_release`，返回 0 说明collector 已经释放过，**不再 free**。

### 5.2 `SK_RELEASE` 对齐（本阶段修掉的既有潜在缺陷）

**症状**：第一次 `new Lottie(...)` 就 abort：

```
vendor/skia/include/core/SkRefCnt.h:41: fatal error:
  "assertf(this->getRefCnt() == 1): fRefCnt was 0"
```

**根因**：`vendor/skia/lib` 的归档都是 `is_official_build=true`（⇒ `SK_RELEASE`）编的，而
Skia 头文件在 `SK_DEBUG`/`SK_RELEASE`/`NDEBUG` 都没设时**默认挑 `SK_DEBUG`**
（`SkLoadUserConfig.h:36–42`）。`SkRefCntBase::internal_dispose()` 是**内联虚函数**：
release 版直接 `delete this`（refcnt 0），debug 版先把 refcnt 恢复成 1 再 delete 以满足
析构断言。链接器在归档与胶水 TU 之间**只保留一份**，release 版胜出时，胶水自己的析构断言
就炸——**ODR 违规**。

**为什么以前没炸**：既有胶水只调 Skia 工厂函数，从不定义自己的 `SkRefCnt` 子类。
Lottie 的自写 `ResourceProvider`（M2）是**第一个**，于是第一次 load 就炸。

**修法**：`effectiveDefines()` 在构建链接 Skia 时补 `SK_RELEASE=1`，让整份构建与归档同配置。
**不是**去压制断言。`unit: lottie/` 钉了「链 Skia 必须有、不链 Skia 不得被波及」。

---

## 6. 实测记录

### 6.1 验收基准怎么建

`temp/lottie-probe/ref.cc`：直接 `Animation::Builder().setFontManager(SkFontMgr_New_CoreText(nullptr))`
+ `seekFrame(t)` + raster surface + `SkPngEncoder` 出图。编译只需 `-I vendor/skia` 与归档。

素材 `examples/lottie-assets/anim.json`（200×200、30 fps、60 帧）三个图层各钉一件事：

| 图层 | 钉什么 | 参考值 |
|---|---|---|
| `static-red` | 纯形状渲染 | (40,40) = `(255,0,0,255)`，逐帧不变 |
| `moving-green` | 线性位置插值（含小数帧） | frame 30 → x=100；frame 0 的 x=40 处变空 |
| `fading-blue` | 线性 alpha | frame 0/30/45/59.5 → alpha **255/128/64/2** |

我们的产物在同样帧号上取像素，**逐个命中参考值**（alpha 128/64/2 精确相等，不是容差碰巧）。

### 6.2 文字层（M3）

素材 `anim-text.json`：白色 24px **Arial**，居中 (100,100)。

| | 白色字形像素数 | 包围盒 x | 包围盒 y |
|---|---|---|---|
| 参考（macOS CoreText） | **263** | 60…139 | 83…99 |
| 我们 native（macOS） | **263** | 60…139 | 83…99 |
| 我们 web（注入 Arial.ttf，FreeType） | **259** | **60…139** | **83…99** |
| 我们 native（Windows x64，GDI 主层） | **278** | **60…139** | **83…99** |
| 参考（Windows x64，Skottie 直驱 + GDI） | **278** | 60…139 | 83…99 |
| 参考（Windows x64，Skottie 直驱 + DirectWrite） | 275 | 60…139 | 83…99 |

**包围盒四端逐字相同**；差的像素是抗锯齿覆盖度，不是几何。

Windows 的 278 **不是我们的渲染偏差**：`temp/lottie-probe/ref.cc` 在同一台机器上**直驱 Skottie**
（GDI 字体管理器，与 glue `SkAirFontMgr` 的主层同源），与我们的 `BitmapData.getPixel32` 逐字节比对
200×200 = 40000 像素：**差异 0 字节**——文字层 f0 与形状层 f0/f30/f45/f59.5 五个用例全部 0 差异。
同法与 DirectWrite 臂比是 292 像素不同（另一个光栅器，不是缺陷）；**不设字体管理器**时文字层整体
消失（count=0），正好印证 §6.5 坑 2。

故示例对包围盒钉**精确值**、对像素数钉**实测跨度带 250..290**（四端实测 259 / 263 / 275 / 278）。
这是**按实测定的带**，不是迁就某台机器：层被丢掉（0）或换错字体（数百偏差）仍然必红。
（此前是 `263 ± 6`，只覆盖 macOS 与 web 两端；Windows 收口时按四端实测值重定，见阶段四百八十九。）

### 6.3 图片资产（M2）

`anim-image.json`：4×4 纯红 PNG 以 `data:image/png;base64,…` 内嵌，放大 10 倍置于 (100,170)。
实测 (100,170) = `0xFFFF0000`、(140,170) = 全透明 ⇒ 内嵌资产解码与定位都对。

### 6.4 web（M4）

`--target wasm --package web` 构建成功，浏览器实跑 **36/36、stderr 空**。
前提：`font-urls` 指向一份可注入的 TTF（§7.2）。

### 6.5 实装时踩到的四个坑（都已钉住或写进示例注释）

1. **`[Embed]` 二进制资产是 ByteArray 的子类**，vtable 不是 `ByteArray_vt`。用精确 vtable
   比较会**拒绝每一份内嵌 JSON**。修：`as_v_is_inst(source, &ByteArray_vt)` 走 super 链。
2. **文字层需要 JSON 的 `fonts.list`**（`fName` 必须与文字层的 `f` 一致）。缺了它 Skottie 报
   `Unknown font: "Helvetica"` 并**丢掉整个文字层**——画面看起来正常，只是没有字。
3. **`BitmapData.draw` 忽略源对象自身的 placement 变换**（AIR 口径：runtime 在 draw 前把
   x/y/scale/rotation/matrix 归零再还原）。所以「设 `scaleX=2` 再 draw」**不会**放大，
   缩放必须走 `matrix` 参数。
4. **`BitmapData.draw` 是 SourceOver 合成**，不擦上一帧。逐帧取像素前必须
   `fillRect(rect, 0)`，否则上一帧的墨迹还在，断言会假红/假绿。

### 6.6 跨端差异汇总

| 项 | native（macOS） | native（Windows x64） | web |
|---|---|---|---|
| 形状/插值/alpha | 与参考逐字一致 | 与参考**逐字节**一致（4 帧均 0/40000） | 与参考逐字一致 |
| 文字包围盒 | 60…139 / 83…99 | **相同** | **相同** |
| 文字覆盖像素 | 263 | 278（GDI；DirectWrite 臂 275） | 259（FreeType vs CoreText 抗锯齿） |
| 字体来源 | CoreText | GDI 主层 + DirectWrite 逐字符回退（`SkAirFontMgr`） | **必须注入** TTF（沙箱无系统字体） |
| 归档 | 早已在链接表 | 两套已 vendored（无 `lib` 前缀） | 本阶段重编 + gated |

### 6.7 窗口版 demo 与「上屏不动」缺陷（阶段四百九十）

`examples/lottie.as` 是**无头**的：它只把 `Lottie` 画进 `BitmapData` 做像素断言，从不碰
`Stage`/`addChild`/窗口。所以它**无法区分**「显示列表里的 Lottie 正常」与「帧号在推进、但合成器
一直拿旧烘焙上屏」。阶段四百九十补了 `examples/lottie-window/`（`--air-app`，480×360，x64，
CPU 光栅；点击切素材 / 空格暂停 / 左右键逐帧 / `R` 重播），并用它**抓到一个真实缺陷**。

**症状**：AS3 侧 `currentFrame` 按墙钟正常推进并正确循环；对象级 `BitmapData.draw(lt)` 与参考
**0/40000** 逐字节一致；但 stage 回读在 `currentFrame == 0` 时与参考的**第 4.5 帧**完全一致，
连续 dump、下一 app frame、显式 `seekFrame(0)` 三者逐字节相同；真实系统截屏相隔约 1 秒，红色静态
块位置一致，**绿色移动块位置也完全一致**（两次均 `bbox=328,364,386,422`），蓝色块不存在。

**根因**：Lottie 改的是自己的**像素**，不经过任何字段写（`x/y/bitmapData/text`…），所以没有任何
setter 会替它调 `as_mark_dirty`；而 `as_mark_dirty` 正是失效自身与全部祖先烘焙的那条路。阶段
四百七十五的发射里**一处都没有**（`Lottie__advance` / `seekFrame` / `seekTime` / `load` / `dispose`
全部只动句柄），于是合成器抱着「对象最后一次变脏时」的那份烘焙不放。

**修法**：五个内容变化点各补一次 `as_mark_dirty((DisplayObject*)o)`（推进 / `seekFrame` /
`seekTime` / `load` 内容出现 / `dispose` 内容消失）。用 `as_mark_dirty` 而不是 `as_mark_moved`：
后者只失效祖先、保留自身烘焙，那是给**纯平移**（内容不变）省重光栅用的，而这里内容本身变了。

**修后实测**（同机、同参考基准、stage 合成帧按背景 over 合成后比较）：

| 对比 | 差异像素 |
|---|---|
| stage dump f0 vs 参考 f0 | **0 / 40000**（opaque 4100/4100、clear 35900/35900 逐字相同） |
| stage dump f30 vs 参考 f30 | **0 / 40000** |
| 文字层 stage f0 | opaque 4378/4378、clear 35256/35256 逐字相同；edge 366/366 在 ±1 内（最大通道差 1） |
| 框外背景 | 0 差异 |

真实系统截屏（相隔约 1 秒）：绿色移动块 x 从 `437..472` 变为 `410..446`（y 不变），红色静态块两次
包围盒完全相同 —— **上屏画面确实在动**。修前拟合到第 4.5 帧的 dump，修后拟合回第 0 帧且 0 差异。

**为什么无头示例发现不了**：`BitmapData.draw(lt)` 走的是直接重画路径，不经过合成器的烘焙与失效，
所以阶段四百七十五的 36 断言全绿也照样能带病上线。窗口版 demo 的自动化覆盖是**编+链**（套件不开
窗口，`test/examples.ts` 里与 `touch/` 同款 scratch 暂存——`--air-app` 会在描述符旁重生
build.json；素材要按 `../../lottie-assets` 的相对深度一并暂存到 fixture 旁边），上屏运动由人工
截屏 + stage 像素回读验。`unit: lottie/` 为此从 68 钉加到 **74 钉**（五个内容变化点逐个钉住渲染
失效，且默认构建仍不得发射 `Lottie_seekFrame`）。

**顺带记录的编译器缺口**：demo 里 `new Assets.anim()`（跨文件**限定名** `new`）不会把 `Assets.as`
拉进 `--air-app` 的可达闭包，报 `unknown class 'Assets.anim'`；demo 改用 `Class` 字段保存嵌入类再
`new c()` 绕过。缺口本身**未修**，已记入 `TODO.md` 的 `### 遗留待开发`。

（这两点阶段四百九十一都已处理：限定名 `new` 缺口已修，见 §6.8；demo 已切到 GPU、扩到五份素材并加上
切换键位，见 §6.9。）

### 6.8 无头上屏回归、限定名 `new` 的可达闭包、Windows x86（阶段四百九十一）

**上屏失效的自动化回归**。§6.7 的验收是一次性实测（stage 像素回读 + 真实截屏），而窗口不能进套件，所以
阶段四百九十一补了 `examples/lottie-stage.as`：把 `Lottie` 放上**无头 `Stage`**，用 `stage.render(...)` 跑每帧
指纹 pass（离屏下唯一能进入自动烘焙态的入口），再对**合成后的 stage**（`BitmapData.draw(stage)`，与窗口同一趟
渲染走查、同一批烘焙）逐个断言内容变化点：

| 内容变化点 | 断言 |
|---|---|
| 初始（静止 6 帧 ⇒ 已烘焙） | f0 红 (40,40) / 绿 (40,120) / 蓝 (150,40) 逐字命中参考几何 |
| `gotoAndStop(30)` | 绿走到 (100,120)，且 (40,120) 不再是绿（**烘焙必须失效**） |
| `seekTime(1.0)` | 同上（秒入口，另一条失效路径） |
| `play()` + `tickLotties()` | 推进后合成像素与烘焙帧**不同**（实测 2140 像素变化） |
| `dispose()` | 合成后的 stage 上红/绿都不再存在 |

**钉子有牙齿**：把 `src/emit.ts` 里那五处 `as_mark_dirty` 临时撤掉重跑，示例在第二条就红
（`FAIL f30 green moved = 0 (expected 4278255360)` —— 合成结果停在烘焙那一帧），恢复后重新全绿。

**`tickLotties()`**：新增的无头测试钩子（与既有 `tickTimers` / `tickFrame` / `tickMovieClips` 同族），泵的正是
窗口帧边界 `Stage_dispatchFrame` 泵的 `as_lottie_tick()`。**按开关 gated**：默认构建既没有 `Lottie` 类也没有
tick，该名字必须保持「未知」（钉子：默认构建编译 `tickLotties()` 必报 `undefined variable 'tickLotties'`）。
没有它，无头示例永远到不了「每帧推进」那条路径 —— 而那正是把播放中的动画冻在 stage 上的那条。

**限定名 `new` 的可达闭包缺口（已修）**：`new Assets.anim()` 读的是 `Assets.anim` 这个 **Class 值**，所以带点名
不是 FQN，`src/reach.ts` 只解析整名时什么也找不到、被限定的 `Assets.as` 整个不进 `--air-app` 编译面（报
`unknown class 'Assets.anim'`）。修法：`New` 分支除整名外，把**每个限定前缀**（`Assets.anim` → `Assets`、
`a.b.C` → `a.b` + `a`）也收成引用边（新助手 `qualifierPrefixes`，`Vector.<T>` 形式跳过）；带点前缀在
`resolveInto` 里只匹精确 FQN，不会把同短名类拖进来。钉子组 `unit: reach/qualified-new-member`（含归因：删掉
那行 `new`、只留 `import` 时限定类必须掉；撤掉修复即红）。`examples/lottie-window/` 已改回直接
`new Assets.anim()`，实跑确认上屏仍在动（两次截屏移动层 x 由 `441..478` 变 `419..454`）。

**Windows x86 实机**：`examples/lottie.as` 以 `architecture: "32"`（`i686-pc-windows-msvc`，产物
`IMAGE_FILE_MACHINE_I386`）编+链+运行，**36/36**；文字层 `count=278 bbox=60,139,83,99`，与 x64/GDI 逐字相同。
窗口版 demo 只在 x64 上跑过（合成器路径与位宽无关，未在 x86 上重复）。

### 6.9 窗口版 demo 切到 GPU、五份素材与动画切换（阶段四百九十一·续）

**demo 现状**：`examples/lottie-window/` 的描述符改成 `<renderMode>direct</renderMode>`（Windows 走 D3D12、
macOS 走 Metal），`Assets.as` 嵌 **5 份**素材，`Main.as` 支持动画切换并按内在尺寸**等比缩放**到舞台
（两份下载素材是 609×812 与 512×512，舞台只有 480×360；矢量缩放不糊，§3.1）。

| 键 | 动作 |
|---|---|
| 点击 / `↓` | 下一份 |
| `↑` | 上一份 |
| `1`–`5` | 直接跳到第 N 份 |
| `空格` | 播放 / 暂停（切换素材时保持） |
| `←` / `→` | 逐帧（并暂停） |
| `R` | 从第 0 帧重播 |

| # | 素材 | 尺寸 | fps / 帧数 | 特征 |
|---|---|---|---|---|
| 1 | `anim.json` | 200×200 | 30 / 60 | 三层纯色（静止 / 移动 / 淡出），`lottie.as` 的断言对象 |
| 2 | `anim-image.json` | 200×200 | 30 / 60 | 内嵌 base64 图片资产 |
| 3 | `anim-text.json` | 200×200 | 30 / 60 | 文字层（需要字体） |
| 4 | `Confetti Effects Lottie Animation.json` | 609×812 | 60 / 241 | 嵌套**预合成**（3 个顶层图层 + 5 个 precomp 资产），无字体 / 图片 / 表达式 / 遮罩 |
| 5 | `Error 404.json` | 512×512 | 60 / 360 | 75 个形状图层，无资产 |

后两份是下载素材，纯矢量：没有 `fonts` / `chars`、没有带 `p` 的图片资产、没有 `ef` 表达式、没有遮罩，
所以不需要 §9 里任何一条「未做」能力。

**实测（Windows x64，D3D12）**

- **构建**：5 个 `[Embed]` 全部解析（含带空格的文件名），编译命令带 `ASC_RENDER_WINGPU=1` +
  `ASC_RENDER_D3D=1` + `d3d12`。
- **切换**：`keybd_event` / `SendKeys` 在这台机器上不可靠（焦点被别的窗口抢走时按键直接丢失），所以用
  `PostMessage(WM_KEYDOWN/WM_KEYUP)` 直投窗口，并**先点一下窗口拿到键盘焦点**。日志逐条命中：
  `1`→shapes、`2`→image、`3`→text、`4`→confetti（`size=609x812 duration=4.0167 fps=60 frames=241`）、
  `5`→error404（`size=512x512 duration=6 fps=60 frames=360`）；`↓` / `↑` 前后翻；`空格` 暂停
  （`playing=false`）；`R` 重播（`playing=true`，帧号从 0 起）。
- **输入探针**（`temp/lottie-probe/keys-probe`，与 demo 同款窗口）：`↑`38 `↓`40 `←`37 `→`39 `空格`32
  `1`49 … `5`53 全部按 AIR keyCode 到达；不先聚焦时注入的按键**全部丢失**（属焦点问题，不是运行时缺陷）。
- **GPU 回读**：用 `ASC_GPU_DUMP` 直接读 D3D12 后备缓冲（464×321，绕开桌面截屏被别的窗口阴影污染），
  三份素材逐一核对 —— shapes：背景整列 `(32,32,32)`、红 / 绿块 **100% 填充**且整列为 `(255,0,0)` /
  `(0,255,0)`、蓝块按 alpha 合成；confetti 与 error404 目视确认粒子、「Oops! 404」文字与机器人完整上屏。
  **GPU 与 CPU 画面一致**：先前截屏里看到的「绿块底部渐暗」是另一个窗口的阴影压在客户区上，回读里绿块是纯色。

**两条如实报明的发现（均未修）**

1. **标点键的 `keyCode` 是 0**：`[` / `]` 只有 `charCode`（91 / 93）。`vendor/window_glue.cc` 的
   `sk_air_keycode` 只映射 `a–z`、`0–9` 与具名键；而 `src/symbols.ts` 已按 AIR 全表声明
   `Keyboard.LEFTBRACKET = 219` / `RIGHTBRACKET = 221`（另有 `;`=186、`=`=187、`,`=188、`-`=189、
   `.`=190、`/`=191、`` ` ``=192、`\`=220、`'`=222）。即 AS3 侧常量在、平台映射缺 —— demo 因此**不用**
   `[` / `]` 而改用 `↑` / `↓`。补映射前需按 §2.4 以 `adl` 复核。
2. **stage 与客户区尺寸差 ⇒ 右侧白边**：描述符的 `<width>480</width><height>360</height>` 是**含边框**的
   窗口尺寸，客户区实测 464×321（D3D12 swapchain 同为 464×321），而 `stage.stageWidth/Height` 仍报
   480×360；内容按 `321/360` 等比缩放后**左上对齐**，右侧余约 36 px 未绘制，截屏与 GPU 回读里都是纯白
   `(255,255,255)`。**CPU 与 GPU 两端一致**（CPU 端截屏的深色背景同样只到约 427 逻辑像素），属窗口尺寸
   口径问题，与 Lottie 无关。

---

## 7. 跨端

### 7.1 链接

- **native**：零改动（归档早在 `air-app.ts:745`）。Windows 用同一份 native 列表，但归档名没有 `lib` 前缀
  （`skottie.lib` / `sksg.lib` / `skresources.lib`，见 [`win32.md`](win32.md) §3.2），`windows-x64` 与
  `windows-x86` 两套都已 vendored；CI 的 `windows-exe` 任务编+链 `examples/lottie.as` 兜底（**不跑运行期**，
  见 §9）。
- **web**：`air-app.ts` 的 web `link-libs` 里三个归档**按开关 gated**。理由：wasm 载荷是
  **下载**的，「链接器会剪掉」不足以成为把三个归档塞进每个默认 web 构建的理由（§1.2d）。
- **iOS**：两套 iOS Skia（`out/ios-arm64-sim` / `out/ios-arm64`）已开 `skia_enable_skottie`，
  产出 `libskottie.a` / `libsksg.a` / `libskresources.a`；`src/ios.ts` **零改动** —— 窗口臂的
  `skiaStems` 从 out 目录枚举 `.a`，三归档自动进链接行。iOS 的 include 根是 Skia **源码树**
  （`build-tools/skia-src`），`modules/skottie/**` 直接可达，**不需要** macOS/web 那 6 个
  vendored 头。实测：模拟器与真机窗口臂均 `RESULT passed=36 failed=0`、exit 0（真机为
  iPhone 17 Pro Max / iOS 27.3）；文字层两端都是 `count=263 bbox=60,139,83,99`，与 macOS
  CoreText **逐字相同**（iOS 同为 CoreText + Arial，与 macOS 落在同一个值上）。无窗口形态同样可用：
  `--ios-headless` 配这份清单在模拟器上跑出同样的 36/36（链接集由 `applyIosBaseArm` 清洗，
  只链 iOS Skia 树）。

### 7.2 web 的字体前提

浏览器沙箱没有系统字体。文字层要渲染，必须通过清单 `font-urls` 注入一份 TTF，且其族名
要能匹配 JSON `fonts.list` 的 `fFamily`。示例素材刻意选 **Arial**：macOS CoreText 有它，
仓库里也有 `examples/web/fonts/Arial.ttf` 可注入 ⇒ **同一份素材两端都能渲染**。

没有注入字体时，文字层不渲染（Skottie 报 `Unknown font`）——这是**平台边界**，不是缺陷，
与 `TextField` 在 web 上的口径一致（[`html5-web.md`](html5-web.md) §3）。

### 7.3 重编 wasm Skia 的复现步骤

```bash
cd build-tools/skia-src
# out/wasm/args.gn: skia_enable_skottie = true   （sksg/skresources 由 gn deps 自动带出）
bin/gn gen out/wasm
ninja -C out/wasm skia skottie sksg skresources skparagraph skshaper skunicode
cp out/wasm/lib{skottie,sksg,skresources}.a ../../as3compiler/vendor/skia/lib/wasm/
```

实测 **1637/1637 步、exit=0**。`svg` 仍关（expat 未编入），与本增强无关。

---

## 8. 回归与钉子

| 层 | 内容 |
|---|---|
| `examples/lottie.as` | **36 断言**：元信息 / 三图层逐帧像素 / 小数帧 / seekTime / 矢量缩放 / play-stop-goto 状态机 / dispose 幂等 / 内嵌图片资产 / 文字包围盒与覆盖 / 三条失败路径 / 空实例安全 |
| `examples/lottie.build.json` | native 清单，`features: ["lottie"]` |
| `test/examples.ts` | `'lottie.as': ['--manifest', …]`（web 不进并发池：需 emsdk + HTTP 服务，已另行实机验收） |
| `examples/lottie-window/` | 窗口版 demo（`--air-app` + `--features lottie`）；**自动化只编+链**，上屏运动靠人工截屏 + stage 像素回读（§6.7） |
| `examples/lottie-stage.as` + `lottie-stage.build.json` | **无头上屏回归**（§6.8）：无头 `Stage` + `stage.render` 进自动烘焙态，断言合成后 stage 像素在 `gotoAndStop` / `seekTime` / `play`+`tickLotties` / `dispose` 之后都真的变了；撤掉五处标脏即红 |
| `unit: lottie/`（`test/unit/lottie.ts`） | **76 钉**：开关登记与两端可用 / 默认构建类不存在且无渲染分支 / 开后 vtable+方法体+tick+render / 整类闸门形状 / **seek 在交出手柄前** / 不用废弃 seek / seam 双分支与响亮 stub / GC 根 walk / 终结器 kind 2 与 h+1 编码 / dispose 双释放守卫 / **ByteArray 走 super 链** / 四处发射点 gated / 渲染分支不经 BitmapData / **SK_RELEASE 对齐** / web 归档 gated / 6 个 vendored 头 / macOS+wasm 与 Windows×2 四个归档集 / **Windows 绝对路径解析** / **Windows native 链接集含三归档** / **iOS 臂可达**（out 目录枚举 `.a` / include 根是 Skia 源码树 / 推 `ASC_USE_SKIA=1` / 编译行带 `effectiveDefines(cfg)` / `--target ios` 改写先于 `validateFeatures`） / **五个内容变化点逐个钉渲染失效**（`advance` / `seekFrame` / `seekTime` / `load` / `dispose`，§6.7） / **`tickLotties()` 按开关 gated**（开时泵 `as_lottie_tick()`、默认构建必报未知名字，§6.8） |
| `unit: reach/qualified-new-member`（`test/unit/reach.ts`） | 限定名 `new` 的可达闭包（§6.8）：带点名的 `new` 必须把**限定前缀**也拉进编译面，且只留 `import` 时限定类仍须掉（归因） |

重跑单组：`node --test --test-name-pattern='lottie/' test/unit/lottie.ts`

**实装时修掉的同类地雷**：`test/unit/build.ts` 的 `build/Features` 原本也拿 **`lottie` 当「未知名字」的反例**
（与 `compile.md` 正文同一处坑），实装后那 3 条钉必红。已改用打错字例 `sgg`，并把 `knownFeatures()`
期望列表补上 `lottie`。**规划中的名字不能当「未实现」的反例**：它一旦落地，文档和钉子会同时
告诉用户一个已合法的名字被拒。

---

## 9. 明确不做 / 未做（如实报明）

| 项 | 状态 |
|---|---|
| 远程 URL 作为动画源 | **不做**（属传输面，`flash-net.md`） |
| 远程图片/字体资产 | **拒绝并报明**（封顶 5 条 stderr） |
| Lottie 表达式（`ExpressionManager`） | **未做**，含表达式的素材该部分不生效 |
| `SlotManager` 动态槽位 / `SkottieProperty` 运行期改属性 | **未做** |
| `MarkerObserver` 标记回调 / `PrecompInterceptor` | **未做** |
| `inPoint`/`outPoint` 暴露 | **未做**（非零 inPoint 的素材待评估） |
| 位域 / `#pragma pack` 等结构体语义 | 不适用（Lottie 无结构体面） |
| `kDisableTopLevelClipping` | **不开**，与上游默认一致 |
| 跨线程回调 | 不适用（无回调面） |
| Windows 实机 | **已实机验收**（阶段四百八十九，v0.4.471）：x64 上编+链+运行 `examples/lottie.as` **36/36**；与同平台 Skottie 直驱基准逐字节比对 40000 像素 **0 差异**；文字层覆盖像素 278（GDI）/ 275（DirectWrite）、包围盒与 macOS 逐字相同，容差带按四端实测重定为 250..290（§6.2）。CI `windows-exe` 仍只编+链（不 `--run`） |
| 上屏（显示列表）路径 | **已修并实测**（阶段四百九十）：内容变化点缺渲染失效导致合成器抱着旧烘焙不放（无头示例看不见），补 `as_mark_dirty` 后 stage 合成帧 f0/f30 与参考均 **0/40000**，真实截屏确认移动层在动（§6.7） |
| `--air-app` 可达闭包 | **已修**（阶段四百九十一）：跨文件限定名 `new Assets.anim()` 现在把限定前缀也当引用边（`qualifierPrefixes`），demo 已改回直接限定名 `new`（§6.8） |
| 上屏路径的**自动化**运行期覆盖 | **已补**（阶段四百九十一）：`examples/lottie-stage.as` 在无头 `Stage` 上跑合成后像素断言，五个内容变化点全覆盖且有牙齿（§6.8）；窗口版 demo 仍只编+链 |
| Windows x86 运行期 | **已实机**（阶段四百九十一）：`architecture: "32"`（`i686-pc-windows-msvc`）编+链+运行 `examples/lottie.as` **36/36**，文字层与 x64/GDI 逐字相同；窗口版 demo 未在 x86 上重复 |
| 窗口版 demo 的 GPU 上屏 | **已实测**（阶段四百九十一·续）：`<renderMode>direct</renderMode>` 下 D3D12 编+链+运行、动画上屏；`ASC_GPU_DUMP` 回读后备缓冲核对 shapes / confetti / error404，画面与 CPU 一致（§6.9） |
| 标点键的 `keyCode` | **未做**（阶段四百九十一·续实测）：`[` / `]` 等标点键平台侧只给 `charCode`、`keyCode` 为 0，而 `Keyboard.*` 常量已按 AIR 全表声明；补映射前需 `adl` 复核（§6.9） |
| stage 与客户区尺寸口径 | **未做**（阶段四百九十一·续实测）：描述符 480×360 含边框、客户区 464×321，而 `stage.stageWidth/Height` 仍报 480×360 ⇒ 内容等比缩放后左上对齐、右侧余约 36 px 白边；CPU / GPU 两端一致（§6.9） |

---

## 10. 文件索引

| 文件 | 关系 |
|---|---|
| [`enhancements.md`](enhancements.md) §4.2 | E2 清单行与判据 |
| [`enhancements.md`](enhancements.md) §1.4 | 具名开关规则；`lottie` 是第 7 个名字 |
| [`compile.md`](compile.md) §3.4.2 | **具名开关表已加 `lottie` 行**；未知名字报错例的 `known:` 列表已含它 |
| [`skia.md`](skia.md) | Skia 接入与后端 |
| [`html5-web.md`](html5-web.md) §3 / §7 | web 字体注入与 wasm Skia 重编 |
| [`video.md`](video.md) §16.13 | 零拷贝上屏的实测教训（§3.1 引它为依据） |
| [`ffi.md`](ffi.md) | 另一条增强规划。**Lottie 不走 FFI** |
| `src/air-app.ts:745` | native linkLibs（早已含三归档） |
| `src/build.ts` `FEATURES` / `effectiveDefines` | 开关登记 / **SK_RELEASE 对齐** |
| `src/symbols.ts` `hasFeature('lottie')` | 整类闸门 |
| `src/emit.ts` `as_render_object_content` / `as_bounds_walk` / `as_render_bounds` | 三处 Lottie 分支 |
| `src/runtime.ts:12384` | bake 面恒 CPU raster（否掉 BitmapData 中转的依据） |
| `vendor/skia_glue.cc` `ASC_USE_LOTTIE` 块 | 胶水与 13 个 `sk_lottie_*` |
| `src/emit.ts` `Lottie__advance` / `Lottie_seekFrame` / `Lottie_seekTime` / `Lottie_load` / `Lottie_dispose` | 五个内容变化点的渲染失效（§6.7） |
| `src/emit.ts` `tickLotties`（`emitGlobalCall`） | 无头测试钩子，泵 `as_lottie_tick()`；按 `lottie` 开关 gated（§6.8） |
| `src/reach.ts` `qualifierPrefixes` / `New` 分支 | 限定名 `new` 的限定前缀引用边（§6.8） |
| `examples/lottie-window/`（`app.xml` / `src/Main.as` / `src/Assets.as`） | 窗口版 demo（§6.7；阶段四百九十一·续切到 GPU、五份素材与切换键位见 §6.9） |
| `examples/lottie-assets/Confetti Effects Lottie Animation.json` / `Error 404.json` | 两份下载素材（纯矢量，§6.9） |
| `examples/lottie-stage.as` / `examples/lottie-stage.build.json` | 无头上屏回归（§6.8） |
| `temp/lottie-probe/ref.cc` | **参考渲染基准**（AIR 无对照物） |