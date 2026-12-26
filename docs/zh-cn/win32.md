# Windows 原生后端（Win32 + SDL2 + Skia D3D12）

> 阶段一百二十六。本文覆盖：`<architecture>` 的位宽语义、Windows 依赖库的构建、
> 编译器侧的清单接线、以及**首个 Windows 机器上的核对清单**。
>
> **现状一句话**：编译器侧（描述符解析 / 构建清单 / 库名 / 后端 seam / 依赖脚本的
> 去机器化验证）**已在 macOS 上离线验证**；**2026-10-10 在真实 Windows（clang 23.1.3 +
> `--target=i686-pc-windows-msvc`）上把生成的 `air-native.c` 与三个 C++ glue
> （`skia_glue.cc`/`window_glue.cc`/`d3d_glue.cc`）都编过了**（修掉四类 MSVC 障碍，
> 见 §2.6）；**链接**（40+ 个 `windows-x86` `.lib`）与**运行期**（D3D12 swapchain / 窗口 /
> GDI 字体枚举）**也已实机跑通**：`air-native` 全部 demo 断言通过、开两个 D3D12 窗口。
> 运行期另撞出三处 Windows 专属缺陷（缺 `icudtl.dat` 的 SIGILL、async FileStream 的
> `fopen("read")` 快失败、`deleteDirectory` 误用 `remove()`），均已修（见 §2.7）。
> §5 的核对清单按实测结果标注，已验项不再「假设」。

---

## 1. `<architecture>`：位宽是一等参数

AIR 描述符里决定 Windows 载体程序位宽的是 `<application><architecture>`，**默认 `32`**：

```xml
<application xmlns="http://ns.adobe.com/air/application/51.4">
  <id>com.example.app</id>
  <architecture>32</architecture>   <!-- "32" | "64"，缺省 32 -->
</application>
```

`src/air-app.ts` 的 `parseAirApp` 只接受 `"32"`/`"64"`（其他值**响亮**报 `AirAppError`，
`"16"` 实测被拒——绝不静默按 32 处理）。它经 `airManifest(..., architecture)` 决定：

| `<architecture>` | vendor 目录 | 目标 triple | x86/x64 |
|---|---|---|---|
| `32`（缺省） | `vendor/*/lib/windows-x86` | `i686-pc-windows-msvc` | — |
| `64` | `vendor/*/lib/windows-x64` | `x86_64-pc-windows-msvc` | — |
| `arm64`（**仅清单字段**） | `vendor/*/lib/windows-arm64` | `aarch64-pc-windows-msvc` | 见 §2.11 |

`arm64` **不在 `<architecture>` 的取值里**，只作构建清单字段（`architecture`）存在：AIR 没有 Windows
ARM64 运行时（量值见 §2.11），描述符里写它没有任何消费者，`parseAirApp` 因此仍只收 `"32"`/`"64"`。
两处各自校验自己的值域，未知值一律**响亮报错**（`src/build.ts` 的清单校验不回退 x86_64）。

三处路径随之切换：`vendor/skia/lib/windows-xN`、`vendor/sdl2/{lib,include}/windows-xN`、
`vendor/curl/lib/windows-xN`。（`vendor/` 是**入库**目录；`build-tools/` 不入库、在 Windows 上重新下载。）

**手写构建清单不必自己拼这些目录名**：清单里写 `vendor/skia/lib/${host}` 即可，`${host}` 由
最终目标 + 本字段 + 宿主算成 `windows-x64` / `windows-x86` / `macos-arm64`，同一份清单在两边都成立
（完整词表与拒绝规则见 [`compile.md`](compile.md) §4.1.1）。

---

## 2. 依赖库的构建：`vendor/provision/windows.ps1`

```powershell
pwsh vendor/provision/windows.ps1              # = -Arch both（缺省）：x64 + x86
pwsh vendor/provision/windows.ps1 -Arch x64    # 产出 vendor/*/lib/windows-x64
pwsh vendor/provision/windows.ps1 -Arch x86    # 产出 vendor/*/lib/windows-x86
pwsh vendor/provision/windows.ps1 -Arch arm64  # 产出 vendor/*/lib/windows-arm64（需先装 ARM64 工具集，见 §2.11）
```

从源码构建：**Skia m124**（`build-tools/skia-src`，含 `bin/gn` + ninja）、**SDL2 2.32.10**、
**curl 8.11.1**、**zlib**、**nghttp2**。工具链用 LLVM 的 **`clang-cl`**（MSVC ABI）。

产物布局三个库**一条规则**：库进 `<pkg>/lib/<arch>/`、头文件进 `<pkg>/include/`（Skia 的 `-I` 指包根
`vendor/skia`，因为胶水层写的是 `include/core/SkCanvas.h`）；**只有 SDL2 的头文件也分位宽**
（`<pkg>/include/<arch>/SDL2/`），因为它的 `SDL_config.h` 由构建逐平台生成，而 Skia/curl 的头跨平台
逐字节相同（共用一份才不会各自漂移）。macOS 侧同形（`vendor/sdl2/lib/macos-arm64`、
`vendor/sdl2/include/macos-arm64`），位宽键带 OS 前缀以免与 Windows ARM64 混淆。

### 2.1 三条硬约束（实测得出，别再试别的路）

1. **Windows 上 gn 只有 MSVC toolchain**。`gn/BUILDCONFIG.gn` 里 `if (is_win) set_default_toolchain("//gn/toolchain:msvc")`，且只有 `clang_win` 非空时才会把 `cl.exe` 换成 `clang-cl` + `lld-link`。MinGW 走不通。
2. **MSVC 与 GNU ABI 的静态库不能互链** ⇒ SDL2 / curl 也必须 `clang-cl`。程序侧则可按惯例用
   `clang --target=x86_64-pc-windows-msvc`（GNU 风格旗标可用，与这些 `.lib` 同 ABI）。
3. **x86 的旗标不是 `-m32`**。CMake 侧传 `--target=i686-pc-windows-msvc`：实测 COFF 机器字段
   `-m32` 在 arm64 主机上是 `0x01c4`(**ARMNT**)、默认是 `0xaa64`(ARM64)，只有
   `--target=i686-pc-windows-msvc` 才给 `0x014c`(I386)。脚本里 `Assert-LibBitness` 用
   `dumpbin /headers`（或 `llvm-readobj`）认 x64/x86/ARM64/ARM，**错位即硬失败**——不做「碰巧能跑」。

### 2.2 两个 MSVC 专属陷阱（已处理）

- **zlib**：CMake 无条件同时建 `SHARED zlib`（产出**导入库** `zlib.lib`，撞静态库惯用名）与
  `STATIC zlibstatic` ⇒ 删掉导入库 + 传 `ZLIB_USE_STATIC_LIBS=ON`。
- **nghttp2**：必须 `BUILD_SHARED_LIBS=OFF`（否则库名变 `nghttp2_static` 且有导入库），且 curl 用
  `find_library` 找它、拿不到 `PUBLIC` 的 `-DNGHTTP2_STATICLIB` ⇒ 脚本显式补上。

### 2.3 Skia 的 x86 墙与 `skia_use_direct3d`

x86 侧还需 `Repair-SkiaX86Toolchain`：自动探测 `$winSdk\bin\SetEnv.cmd`，并对 gn 源码打一处**最小**
补丁（把 x86 的 `env_setup` 包进 `if (clang_win == "")`，使 `clang_win` 生效时不被覆盖），带幂等标记
`ASC-X86-CLANG-PATCH` 与换行归一。

> 踩坑记：PS 5.1 的 here-string **沿用脚本文件自身的换行**，而 git 在 Windows 上默认 `core.autocrlf=true`
> ⇒ 脚本以 CRLF 检出时 `$old` 也是 CRLF，与归一化成 LF 的文本永远比不中，补丁就会「找不到锚点」
> 假失败（同一份脚本在 LF 检出下却能过）。所以这里**两边的换行都必须归一化**；新增任何「比对源码
> 文本」的补丁都要照此办理。

`skia_use_direct3d = true`（阶段一百二十六 打开）带来三个后果，缺一不可：
`SK_DIRECT3D` 进入 public defines、产出 `third_party/d3d12allocator` 归档、并需要
`d3d12`/`dxgi`/`d3dcompiler` 系统库。**清单侧必须同步**（见 §3.2），改 gn 参数而不改清单等于链接期炸。

### 2.4 新工具链（clang 23 / MSVC STL 14.43）带来的四处编不过（已处理）

都是**实测撞出来的**，与 AS3 无关；脚本逐个自愈，并在被改的源码里留下带标记的最小补丁（可重入，
与预期不符就响亮报错）：

- **LLVM 23 的 resource dir 只用主版本号**（`lib/clang/23`，不再是 `X.Y.Z`），而 Skia m124 的
  `gn/highest_version_dir.py` 把正则写死成 `X.Y.Z` ⇒ 扫不到就 `IndexError`，`gn gen` 整个挂掉。
  脚本改问 `clang-cl -print-resource-dir`（保留枚举 `lib/clang` 取数值最大版本的兜底），把
  `clang_win_version` 直接写进 `args.gn` 绕开那个脆弱探测。
- **clang 23 删掉了 `__builtin_ia32_vcvtph2ps256`**，而 m124 自带的 skcms 正拿它做 f16→f32 的 AVX2
  快速路径（`modules/skcms/src/Transform_inl.h` 的 `F_from_Half`）⇒ 照抄**上游 skcms 自己**的最小
  修法（`_Float16` 向量 + `__builtin_convertvector`，`clang >= 15` 起可用），仍编出 `VCVTPH2PS`，
  **不降级、不失速**。标记 `ASC-CLANG23-SKCMS-PATCH`。
- **MSVC STL 在 `/std:c++17` 下移除了 `std::auto_ptr`**（`yvals_core.h`: `_HAS_AUTO_PTR_ETC =
  !_HAS_CXX17`），而 dng_sdk 的 `dng_pthread.cpp`（Windows 的 pthread 仿真）还在用它 ⇒ 脚本只给
  `third_party/dng_sdk` 这一个 target 加 `_HAS_AUTO_PTR_ETC=1`，**Adobe 源码一字不改**（`auto_ptr`
  的所有权语义保持原样，不被换成 `unique_ptr` 而悄悄改行为）。这与 clang 版本无关，是 Windows +
  MSVC STL 独有的必失败；上游 AOSP 的 dng_sdk 至今也还在用 `auto_ptr`（没有上游修法可抄）。
  标记 `ASC-DNG-AUTOPTR-PATCH`。
- **Skia 自己的 `src/gpu/ganesh/d3d/GrD3DUtil.h`** 声明 `std::wstring`/`std::string` 却从不
  `#include <string>`（以前靠别的头间接带进来，新版 MSVC STL 不再提供）⇒ 补一行显式 include
  （IWYU 正解，纯声明可见性）。标记 `ASC-D3DUTIL-STRING-PATCH`。

预编译 `skia.lib` 与本机 MSVC 工具集还有一层**二进制兼容性**：14.4x 的向量化算法实现由
`libcpmt.lib` 提供，14.37 缺 `__std_search_1`、`__std_minmax_element_f` 等符号时，编译能过而
`lld-link` 才报未定义符号。`as-aot doctor` 的 `host.msvc-stl` 因此在普通 Windows 终端也会通过
`clang -###` 找到实际工具集，扫描当前 Skia 的真实引用并核对对应位宽的 `libcpmt.lib`；失败信息直接
列出工具集版本、缺失符号，以及「升级最新 v143 工具集 / 用本机工具集重编依赖」两条修复路径。

### 2.5 Windows 的 `tar.exe` 建不了符号链接（已自愈）

Windows 自带的 `tar.exe`（bsdtar）在未开「开发者模式」/没有「创建符号链接」特权时解不了归档里的符号
链接，而 SDL2 的发布包正好有两条 —— `SDL2-2.32.10/android-project-ant/{src,AndroidManifest.xml}`，
指向 `android-project` 里同一份源码，是给已废弃的 Ant 版 Android 工程模板用的、与 Windows 构建无关 ——
于是整条解包以 exit 1 收尾。

脚本**只自愈这一种失败**：先原样解包；失败后逐行筛查 tar 输出，只接受
`<归档内路径>: Can't create '...'` 与 `tar.exe: Error exit delayed from previous errors` 两种行，
出现任何别的行都说明是别的毛病，把原始输出整段抛出去；随后删掉半成品目录、用 `--exclude` 逐条排除
后重解，并把跳过的条目**逐一列出**（不静默降级，也不把「跳过了什么」藏起来）。

### 2.6 程序侧（glue 层）的四类 MSVC 障碍（2026-10-10 实机撞出，已修）

依赖库编得过后，**程序侧**（生成的 `air-native.c` + `skia_glue.cc`/`window_glue.cc`/
`d3d_glue.cc`）在 `clang --target=i686-pc-windows-msvc` 下仍有四类障碍——都是编译期
实撞出来的，与 AS3 语义无关，逐个修掉：

1. **字体后端**：`skia_glue.cc` 的 `#else`（非 `__EMSCRIPTEN__`）分支写死
   `#include "include/ports/SkFontMgr_mac_ct.h"`（CoreText-only），Windows 报
   `unknown type name 'CTFontCollectionRef'`。Windows 的 GDI/DirectWrite 字体管理器工厂
   不在独立头里，而在 `include/ports/SkTypeface_win.h`（`SK_BUILD_FOR_WIN`，由 `_WIN32` 经
   `SkFeatures.h` 推导）。改走 **`SkFontMgr_New_GDI()`**——它枚举 Windows 系统字体集合，
   `gdi32` 已在 SDL2 的链接清单里，故**不加新依赖**（DirectWrite 需要 `dwrite.lib`）。
2. **`window_glue.cc` 的 Cocoa 头**：`#include <objc/message.h>`/`<objc/runtime.h>` 无守卫，
   而 `objc_msgSend`/`SEL`/`sk_ns_msg_frame`/`sk_ns_msg_content_rect` 与 `sk_measure_borders`
   里的 `SDL_SYSWM_COCOA`/`info.info.cocoa` 分支只活在 macOS ⇒ 整块包进 `#if defined(__APPLE__)`；
   Windows 落到 SDL 自己的 `SDL_GetWindowBordersSize`（win32 driver 已实现）。
3. **SDL2 `_m_prefetch` 冲突**：clang 23 的 MSVC 模式把 `_m_prefetch` 声明为 builtin，而
   vendored `SDL_endian.h` 的旧 clang 兼容垫片又 `__inline__` 重定义它 ⇒ “definition of
   builtin function”。在 `#include <SDL2/SDL.h>` 之前预定义 `__PRFCHWINTRIN_H`（`<prfchwintrin.h>`
   的 include guard）跳过垫片——builtin 仍在，SDL 自己的 `_m_prefetch` 调用照常编译。
4. **`d3d_glue.cc` 三处类型错**：① `g_adapter = d3d_hardware_adapter(...)` 把裸
   `IDXGIAdapter1*` 赋给 `gr_cp<IDXGIAdapter1>`（`gr_cp` 无 `operator=(T*)`）⇒ 改
   `.reset(ptr)`（adopt，与 `EnumAdapters1` 的 +1 引用相符）；② `GrD3DTextureResourceInfo`
   的构造是 **8 参**（`resource, alloc, state, format, sampleCount, levelCount,
   sampleQualityLevel, protected`），旧代码按 7 参把 `GrProtected::kNo` 当成了第 7 个
   （`sampleQualityLevel`）⇒ 补 `0` 作 `sampleQualityLevel`（与 Skia 自带参考
   `D3D12WindowContext_win.cpp` 一致），`GrProtected::kNo` 作第 8 参；③ `GrBackendRenderTarget`
   的 D3D 包装含 `sk_sp<SkColorSpace>`，缺 `#include "include/core/SkColorSpace.h"` 会在
   `SkRefCnt.h` 报 “member access into incomplete type 'SkColorSpace'” ⇒ 补 include。

（这与 §2.4 的「Skia 源码层四处编不过」不同：那四处在 `vendor/provision/windows.ps1` 里对**源码**
打补丁自愈；这四类在**仓库内 glue 文件**里改，直接入库。）

### 2.7 运行期三处 Windows 专属缺陷（2026-10-10 实机首跑撞出，已修）

编译+链接过后 `air-native` 首跑仍逐个暴露三处**运行期**问题——前一处是崩溃，后两处是
`flash.filesystem` 在 Windows 上的语义缺口，都与 AS3 无关：

1. **缺 ICU 数据 → SIGILL（`ud2`）**。Skia 的 `SkParagraph`（`Cluster::Cluster` →
   `codeUnitHasProperty()`）依赖 ICU 填充 `fCodeUnitProperties`，而 Windows 上 `SkIcuLoader`
   从 **exe 目录**读 ICU 数据（stderr 打 `SkIcuLoader: no ICU data in <dir>`）。缺文件时
   该表为空，`Cluster::Cluster` 索引越界触发 `SK_ABORT` 的 `ud2`（exit 132）。修法：构建期把
   `vendor/skia/lib/windows-x{N}/icudtl.dat`（10185008 字节）**自动部署到产物目录**——
   `src/build.ts` 新增 `deploySkiaIcuData(cfg, outPath)`（win32+native+链接 skia 时生效），
   `src/index.ts` 在 link 成功后调用；`vendor/provision/windows.ps1`
   收产物时同步复制、缺失则 `Fail`。
   > **2026-10-29 补：数据文件名是我们自己的 `aot-icudtl.dat`（阶段二百七十五）**。exe 旁边那个
   > `icudtl.dat` 是**共享文件名**：任何 Chromium/CEF 运行时（浏览器控件的 renderer 子进程）也读
   > 这个路径，取的是**另一代 ICU** 的数据集——一份文件喂不了两个 ICU，而错的那一支
   > **构建期毫无征兆、运行期才死**。两向都实测过（CEF 3.2987 / ICU 5x，本机）：
   >
   > * Skia 的 ICU 69 数据占住共享名 ⇒ **每个 renderer 子进程启动约 250 ms 后必崩**——
   >   `libcef+0x404d7c` → `+0x3e4d9e` → FATAL「unreachable code」，触发点是一次
   >   `NumberFormat::createInstance` 失败（"Failed to create ICU number format, are ICU data files
   >   missing?"），网页永久白屏（`CefBrowserWindow` 在、`Chrome_RenderWidgetHostHWND` 永远不出现）；
   > * CEF 的数据占住共享名 ⇒ 网页正常，但**我们的文字掉字形**（同一行实测宽 106.000 → 106.143，
   >   应用里的 FPS 覆盖层只画出第一行、后三行消失）。
   >
   > 所以两个数据集**不再共享路径**：① 部署名固定为 `aot-icudtl.dat`（`src/build.ts::ICU_DATA_NAME`，
   > 构建输出 `[4/4] data aot-icudtl.dat -> ...`）；② `vendor/skia_text_glue.cc` **自己定义
   > `SkLoadICU()`**（`_wfopen` + `CreateFileMapping` + mmap + `udata_setCommonData`，先试
   > `aot-icudtl.dat`，回退共享名并**在 stderr 大声报一行**），静态库里那份 `SkLoadICU.obj` 因此
   > 永远不被拉进来；③ CEF 的 `icudtl.dat` 从此完全不在构建视野内——不读、更不写。
   > 实测四态（`temp/icuprobe/variants.cjs`，同一 exe 换文件跑）：只有 `aot-icudtl.dat` → 四行度量正常、
   > 无警告；两者并存 → 度量与只放我们那份**逐字相同**（我们那份胜出）；只剩 CEF 那份 → 回退可用但
   > 打警告且度量已偏（106.143）；两份都没有 → `0xC000001D`，stderr 指明两个候选名。
   > `deploySkiaIcuData` 的返回值随之简化为 `'deployed' | 'up-to-date' | 'absent'`。
2. **async FileStream `openAsync(…, FileMode.READ)` → `__fastfail`**。异步 `AS_JOB_FS_OPEN`
   的 mode 映射写成了 `mode = j->mode`（非空即原样透传），而 `FileMode.READ` 是字符串
   `"read"`——于是 `fopen(path, "read")`。POSIX 的 `fopen` 对非法 mode 只回 `NULL`（软失败，
   macOS 上因此**静默**成 IOError 而从未暴露）；MSVC CRT 的 `_invalid_parameter` 则对
   `"read"` 直接 `__fastfail`（0xc0000409）。同步路径 `FileStream_open` 是**对**的（默认
   `"rb"`、只把 `"write"/"append"/"update"` 换掉），异步路径漏了「`"read"` 落回 `"rb"`」
   ⇒ 改成与同步同口径：默认 `"rb"`，非空时才比较三种写模式。
3. **`File.deleteDirectory` 删不掉目录**。实现写的是 `remove(nativePath)`——POSIX 的 `remove()`
   对目录等价 `rmdir()`（能删空目录），MSVC 的 `remove()` 只是 `_unlink`（**只能删文件**），
   于是 `d.exists == false` 断言失败。修法：新增 `as_rmdir_one`（Windows 用 `RemoveDirectoryA`、
   POSIX 用 `remove`，与 `as_mkdir_one` 的 `CreateDirectoryA`/`mkdir` 同构），`deleteDirectory`
   改调它。
   > **2026-10-12 补**：非 Windows 分支从 `rmdir()` 改成 **`remove()`** —— `rmdir` 声明在
   > `<unistd.h>`，而该头**在 WASI 下被刻意跳过**（那里没有 `fork/exec`），于是**每个**
   > `--target wasm` 构建都死于 `call to undeclared function 'rmdir'`（ISO C99 起隐式声明是
   > 硬错误，`clang` 的新版本不再容忍）。`remove()` 在 `<stdio.h>`（恒在），POSIX 与 wasi-libc
   > 对目录都按 rmdir 处理，故一个调用同时覆盖两端；Windows 分支仍是 `RemoveDirectoryA`（MSVC
   > 的 `remove()` 只删文件，见上）。

### 2.8 高清模式与拖动/缩放三处缺陷（2026-10-10 实机第二跑撞出，已修）

`examples/air-native` 带 `<renderMode>direct</renderMode>` + `<requestedDisplayResolution>high</requestedDisplayResolution>`
在真机上跑起来后，暴露出三处**只在 `vendor/window_glue.cc` 一层**的问题。本机环境：3840x2560
物理屏、150% 缩放（`GetDpiForSystem`=144，而 DPI-unaware 进程只看到 2560x1707）。三处都与 AS3 语义无关。

1. **高清模式没生效（窗口发糊）**。Windows 上 `SDL_WINDOW_ALLOW_HIGHDPI` 是**空操作**：真正让高清
   生效的是**进程级** hint `SDL_HINT_WINDOWS_DPI_SCALING=1`，它 (a) 申请 per-monitor-v2 感知（进程不再
   被合成器位图拉伸），(b) 把 SDL 坐标系切到 DPI 缩放后的**逻辑点** —— 正是 macOS 侧一直在用的模型
   （`SDL_GetWindowSize` = 逻辑点、`SDL_GetWindowSizeInPixels` = 物理像素，两者之比即设备倍率）。
   实测（`temp/dpiprobe/probe.c`）：不设 hint → 逻辑 1000x680 / scale 1.000；设 `DPI_SCALING=1` →
   逻辑 1000x680、物理 **1500x1020**、scale **1.500**。
   修法：新增 `sk_video_init()` 作为**唯一**启动视频子系统的入口，在里面 latch 该 hint，并把文件里
   其余所有 `SDL_Init(SDL_INIT_VIDEO)` 调用点（show 三处、`sk_window_create`、
   `sk_window_get_display_size`）全部改走它 —— hint 只在**首次 init 之前**设置才有效，留一个裸
   `SDL_Init` 就等于随机漏掉它。
   **门在 `ASC_DISPLAY_HIGH`**：AIR 定义 `standard` = 「按 1x 渲染、交给 OS 放大」，而 DPI-unaware 进程
   本来就正是这个行为；若在 `standard` 下也点亮感知，就等于把 1x 画面塞进物理尺寸渲染目标的角落。
   故 `standard` 构建与 macOS/wasm **逐字节维持原行为**（预处理实测：`-U_WIN32` 后该字符串即消失）。
   产物实测：stderr 打 `d3d_glue: window 0 bound to 1500x1020 R8G8B8A8 swapchain`（修前 `1000x680`），
   而同一次运行 `trace(stageWidth, stageHeight)` 仍打 `1000 680` —— **逻辑尺寸不变**，符合 AIR 语义。

2. **拖动/缩放时刷新停住**。拖动/缩放跑在 OS 自己的**模态消息循环**里，而该循环是从 `SDL_PumpEvents`
   内部进入的 ⇒ 整个拖动期间主循环被阻塞（真模态循环探针：2.53 s 拖动内主循环只跑了 **1** 次迭代）。
   此时**唯一**能出帧的是 SDL 的 live-resize 事件监听器（`SDL_AddEventWatch`），而**主窗口从来没被
   挂上**它 —— 只有 `sk_window_show` 的 CPU 路径与 `sk_window_create` 挂了，两条 GPU 开窗路径漏了。
   修法：`sk_window_show_metal` 与 `sk_window_show_gpu` 的 D3D 分支都挂上同一个监听器。

3. **多窗口拖动/缩放互相影响帧率**。旧监听器**直接调 `on_frame` 并只重画被拖的那扇窗**，于是
   ① 应用帧被拉到 OS 消息速率（`Stage.frameRate` 形同虚设）；② 其它窗口一帧都不画、整个拖动期间冻住。
   修法：把循环的第 3–5 步抽成共享的 `sk_pump_frame()`（服务 resize + 选帧钟 + 按 `g_app_next` 节拍
   派发**一次**应用帧 + 把**所有**可见窗口标脏 + 只重画脏窗，带 `in_pump` 重入守卫），循环与监听器
   都只跑它，于是「拖动中的一帧」与「正常的一帧」逐字同义。

**A/B 实测**（`temp/dpiprobe/probe8.c`：用 `WM_NCLBUTTONDOWN`+`HTCAPTION` 从辅助线程进入**真**模态
移动循环，两扇窗，两种监听器行为；两种模式下这次拖动都收到**同样 359 个事件**，即 `EXPOSED=260` +
`MOVED=99`）：

| 监听器 | 主循环 | 应用帧（2.53 s） | 被拖窗重画 | **另一窗重画** |
|---|---|---|---|---|
| 旧（修前） | 阻塞（`loopIters +1`） | **+359**（≈142 fps，随 OS 事件率） | +359 | **+0（冻住）** |
| 新（修后） | 阻塞（`loopIters +1`） | **+157**（≈62 fps，受 16 ms 节拍约束） | +157 | **+157（照常动）** |

其它几次实拖里旧模式的帧数为 1235 / 3262（≈494 / 1300 fps），正说明它**完全跟随 OS 事件率**而不是
`frameRate`。

**拖动期间谁在喂监听器**（两端同一个钩子，故修法对 macOS 是同向的）：Windows 由 SDL 在
`WM_ENTERSIZEMOVE` 里 `SetTimer(USER_TIMER_MINIMUM)` → `WM_TIMER` → `SDL_OnWindowLiveResizeUpdate` →
`SDL_WINDOWEVENT_EXPOSED`（实测 260 次），外加每一步 `WM_WINDOWPOSCHANGED` → `MOVED`+`RESIZED`
（实测 99 次，该分支在 SDL 里**无条件**发、不做变化检测）；macOS 由 live-resize 期间安装的 60 Hz
`NSTimer` 发同一条 `EXPOSED`（`src/video/cocoa/SDL_cocoawindow.m`）。两类事件互补，故即使某一路被
饿死，节拍也不会掉。

探针与脚本：`temp/dpiprobe/{probe.c,probe8.c,ab.mjs}`（合成鼠标注入有失败率，失败时模态循环立刻
退出，探针以 `moved=0` 报明，`ab.mjs` 会重跑到两次拖动都真的移动了窗口再取样）。源级钉子：
`test/unit/platform.ts` 的 `unit: platform/WindowFrame`（16 条；把这三处改动回退成修前形状后其中
**7 条当场变红**）。

### 2.9 Skia 的 D3D 后端**没有借出语义**：`gr_cp` 的「拥有」契约（2026-10-10 Stage3D 合成撞出，已修）

这是本项目目前踩过的**最深的一个第三方 API 陷阱**：它不报错、不崩溃，只在**并发时机**下偶发，而
50 行打印能把根因钉死。先把契约抄在这里（`include/gpu/d3d/GrD3DTypes.h`，Skia m124）：

> there is no notion of Borrowed or Adopted resources in the D3D backend, so Ganesh will ref
> `fResource` once it's asked to wrap it. **Clients are responsible for releasing their own ref**
> to avoid memory leaks.

`GrD3DTextureResourceInfo::fResource` 的类型是 `gr_cp<ID3D12Resource>`（不是裸指针），而 `gr_cp` 的语义是：

| 操作 | 是否 `AddRef` | 何时释 |
|---|---|---|
| `gr_cp(T* obj)` 构造函数（**裸指针形 8 参构造器走的就是这条**） | **❌ 不 AddRef**（「接管」） | `~gr_cp` **会** `Release()` |
| `gr_cp::retain(T* obj)` | ✅ +1 | |
| `gr_cp` 拷贝赋值 / 拷贝构造 | ✅ +1 | |

所以把**自己唯一的那一份引用**从裸指针构造器递进去 = 把所有权送了；函数一返回，`gr_cp` 析构就
`Release()` 掉那个资源，而调用方仍持有一个**悬空指针**。实测结果（`ASC_S3D_LIFE` + `get_render_target`
的周期性打印）：**第 1 帧合成正常**（`desc(dim=3 TEXTURE2D fmt=87 1000x600)`），**第 2 帧同一个指针
的 `GetDesc()` 变成一个 144 字节的顶点缓冲区**（`dim=1 fmt=0 w=144 h=1` —— 地址被下一次分配循环了），
于是 `sk_gpu_draw_texture` 以 `unsupported render target (dxgi format 0, 1 samples); nothing was drawn`
拒掉了它，**Stage3D 的帧再也不上屏**。看似「偶发」（约 25%）只是因为释放后的内存常常还能读到旧内容，
直到分配器把那块交给别人。

正确写法（Skia 自己的 `tools/window/win/D3D12WindowContext_win.cpp` 就是这么做的）：

```c
GrD3DTextureResourceInfo info(nullptr, nullptr, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE,
                              rd.Format, 1, 1, 0, GrProtected::kNo);
info.fResource.retain(res);   /* 自己再多拿一份引用；析构时释放这一份 */
```

或直接 `info.fResource = otherGrCpRef;`（拷贝赋值会 AddRef）。`vendor/d3d_glue.cc` 的**两处**包装点都
已改成 `retain()`：`sk_gpu_draw_texture`（合成取临时引用）与 `d3d_setup_surfaces`（swapchain back buffer ——
这里**顺带修掉一个潜在的双重释放**：原先每次 `d3d_setup_surfaces` 都会从 swapchain 手里偷走一个 back buffer 引用，
堆两个窗口时必然出错）。源级钉子：`test/unit/stage3d.ts` 的 `stage3d/d3d-glue` 组（「never wraps a borrowed
resource with the adopting constructor」+「both wrap sites retain()」）。

**教训的普遍形式**：跨第三方 API 边界先确认三件事 —— 参数是**接管**还是**借用**、析构是否会替我释放、
以及我手里那一份引用是否还要用。这里的名字叫 `GrD3DTextureResourceInfo`，但同样的模糊在 C++ 里到处都是
（`std::unique_ptr` 的裸指针形、`CFRetain`/`Release` 对、以及 Android 的 `sp<>`）。

---

### 2.10 呈现必须 1:1，绝不能被 DXGI 拉伸（阶段一百三十三，**未在 Windows 实机复测**）

**与 macOS 同源的缺陷**（macOS 侧见 [`skia.md`](skia.md) §6.7）：`d3d_glue.cc` 创建 swapchain 时
**从未给 `DXGI_SWAP_CHAIN_DESC1.Scaling` 赋值**，而零初始化即 `DXGI_SCALING_STRETCH`（=0）——
同步地，DXGI 会把 back buffer **拉伸到客户区**。这正是 Metal 侧 `kCAGravityResize` 的 D3D 对偶：
live resize 期间我们提交的那帧 back buffer 与客户区**必然短暂不一致**（窗口在画完之后还在变大），
拉伸语义下这一帧就把整幅画面重采样一次 ⇒ 所见的重影/抖动；且 2 帧 flip 队列会把被拉伸的帧
多留一会儿，所以**放开鼠标后仍会抖**。

**修法**：`sd.Scaling = DXGI_SCALING_NONE;`。它既是 **flip 模型要求的取值**
（`DXGI_SCALING_STRETCH` 是给 bitblt 交换链的；flip 交换链要 `NONE`），也正是
`kCAGravityTopLeft` 的对偶语义：尺寸未跟上的那一帧**原尺寸**呈现，而不是被拉满客户区。
稳态（back buffer == 客户区）下两者呈现完全一致，故是纯收益。

**为何未复测**：本机现为 Windows，但本节只做了**源码级**改动与验证 —— ① 改动是单字段赋值，
枚举由已包含的 `<dxgi1_4.h>`（转引 `dxgi.h`）提供；② Metal 侧的同一缺陷已有 **15/93 vs 0/151** 的
**实机 A/B**（`temp/resizeprobe/fast.py`），D3D 侧按该缺陷类 + 文档要求修正；③ 真正的 Windows 实机
复验（真拖窗口看有无重影）**仍未做**，已入 §5 清单第 16 行，**不宣称已验收**。

**回归钉子**：`test/unit/platform.ts` 的 `unit: platform/PresentScale`（9 条，跨
`metal_glue.mm` / `d3d_glue.cc` 两个**互不可编译**的宿主文件 —— 正因如此才必须用源级钉子）。

---

### 2.11 ARM64：位宽轴的第三个值 —— 为什么缺省不含它，以及它为什么能自己响亮失败

#### 一、AIR 没有 Windows ARM64，这是量出来的

| 证据 | 实测结果 |
|---|---|
| 两个 Windows 运行时的平台键（逐个扫 DLL） | **各只一个**：`win/` → `Windows-x86`；`win64/` → `Windows-x86-64`。合起来就是全部（**无** `Windows-arm64`） |
| SDK 带的 Windows 运行时目录 | 只有 `win/`（其 `Adobe AIR.dll` 仅 `Windows-x86`）与 `win64/` |
| SDK 原生侧 `lib/` | `win`、`win64`、`android`、`linux_arm64`、`mac`… **无 win-arm64** |
| 51.4.1 发布说明里的 arm64 | 只涉及 Linux / iOS / macOS |
| SDK 全部 44 个 jar | 搜不到 `Windows-x86-64` 字面量 ⇒ 平台键词表不在 jar 里，**运行时 DLL 才是权威见证** |

三个后果，一个都绕不开：① 没有扩展能声明 ARM64 的 Windows 切片（`extension.xml` 的
`<platform name>` 只能写运行时认得的键）；② 没有运行时会去找它 —— 在 Windows-on-ARM 上 AIR 跑的
是 **x64 版**（模拟执行），取的仍是 x64 原生库；③ 于是 `lib/bin/` 里**刻意没有** `windows-arm64`：
一个谁也加载不了的宿主库不是「支持」，是库存垃圾。宿主宽度集合到此是**闭集**
（`windows-x86`/`windows-x64`），`as-aot --ane` 在 Windows ARM64 上**直接报错**并点名
`--ane-platform Windows-x86-64`（+"architecture": "64"），不去猜一个 AIR 从没有过的键。

#### 二、那为什么依赖脚本还是加了 `-Arch arm64`

因为「AIR 的 Windows 端不支持 ARM64」与「这个编译器没有 ARM64 能力」是两句不同的话。
Windows-on-ARM 上**非 AIR 的产物**（不走 `--air-app` 的普通 `as-aot` 构建）可以有 arm64 形态，
`windows-arm64` 的依赖前缀正是为它准备的。但**默认（`both`）仍然只有 x64+x86**：`both` 的含义是
「AIR 描述符可能要求的两个宽度」，悄悄变成三个会让「默认产物」不再对应任何可声明的目标。

#### 三、本机没有 ARM64 工具集 ⇒ 这条路必须能自己响亮失败

实测（本机 VS 2022 Community）：三个 MSVC 工具集（14.16 / 14.29 / 14.43）都**只有**
`bin/Hostx64/{x64,x86}` 与 `lib/{x64,x86}`，**没有 arm64**；Windows Kits 10.0.22621.0 倒是有
`Lib/<ver>/{um,ucrt}/arm64`。所以 `vcvarsall.bat arm64` 在本机**返回退出码 0 却什么都没准备** ——
只看退出码就会把「工具集不存在」误判成「环境就绪」，然后在下游编出一堆错位对象。
`Import-MsvcEnv` 因此改成**读文件**自检，任一条不满足就点名要装的组件
（`MSVC v143 - VS 2022 C++ ARM64/ARM64EC build tools`）并**在下载任何东西之前**退出 1：

| 自检 | 判据 |
|---|---|
| MSVC 库目录非空 | `…\VC\Tools\MSVC\<ver>\lib\arm64\` 下至少一个 `*.lib` |
| `cl.exe` 真属于该架构 | `Get-Command cl` 的 `.Source` 必须匹配 `\arm64\cl.exe` |
| Windows SDK 有该架构 | `…\Windows Kits\10\Lib\<ver>\um\arm64\` 存在 |

**实测两态**：`-Arch arm64 -Only curl` → **退出 1**、文案点名缺失的 `lib\arm64` 与要装的组件、
**且未发生任何下载**；`-Arch x86 -Only curl` → 打印 `[ok] x86 位宽工具集自检通过（…HostX86\x86\cl.exe）`
⇒ 这是**真判据**而非一律拒绝的挡箭牌。`-Arch arm32` → `ValidateSet` 报错并列出合法取值。

#### 四、Skia 的 clang-cl 会默认用宿主架构 —— arm64 必须把三元组钉进去

`build-tools/skia-src/gn/toolchain/BUILD.gn` 里 win 分支**只为 x86 传 `-m32`**，arm64 分支
**不传任何架构旗标**（只把 `HostX64\x64` 追加进 `PATH`），`bin` 路径更是写死 `HostX64`：在 x64 宿主上
用 `target_cpu=arm64` 跑，clang-cl 会**静默产出 x64 对象**。故 arm64 时给 gn 加
`extra_cflags = [ "--target=aarch64-pc-windows-msvc" ]`（该 arg 由 `gn/skia/BUILD.gn` 声明）。
产物身份由构建后的 `Assert-LibBitness` 复核（读 COFF 机器字段，**不是**信 clang 的退出码）。

#### 五、如实报明：这条路径本机没跑完

本机没有 ARM64 工具集，所以「`-Arch arm64` 能产出正确的 arm64 依赖」**没有被验证过**；已验证的是它的
**守卫**（上表三条 + 构建后的位宽复核）与**失败路径**（退出 1 + 指名组件）。已入 `TODO.md` 的
`### 遗留待开发`。macOS 运行时侧那条**同类观察已在后续一轮修掉**：该 SDK 的 macOS 运行时里只有
`MacOS-x86-64`/`MacOS-x86` 两个 ANE 键（`Adobe AIR` 是 universal 二进制，两个切片里都是 `MacOS-x86-64`；
`MacOS-AOT` 全 SDK 0 命中），而 `currentAnePlatform()` 原来在 darwin/arm64 上返回 `MacOS-AOT` ⇒
真 macOS ANE 在 Apple Silicon 上**匹配不上**（假阴性）。现 darwin 两种架构统一返回 `MacOS-x86-64`；
证据与钉子见 `TODO.md` 阶段一百七十八·六；平台键与 `lib/bin/` 目录的完整对照表、以及
**把一个现成 ANE 迁进 AOT 的逐步流程**见 [`ane.md`](ane.md)（§3.4 / §4）。

---

### 2.12 CPU 光栅窗口的**红蓝互换**：Skia 的 kN32 是**构建期属性**（阶段二百七十三）

**现象**：同一个 `ui-demo/air-gallery`，`adl` 与 AOT 的 GPU 模式（D3D12 / WGL）都是对的蓝色，
只有 AOT 的 **CPU 模式**整体偏橙——强调色 `#2563EB` 变成 `#EB6325`，白底变成米色，深灰文字变棕。
**两个色值逐通道互换、绿通道不动**，这不是调色/渲染差异，是 **R 与 B 换位**。

**根因不在我们的绘制，在「我们把字节交给 SDL 时声称的格式」**。`window_glue.cc` 曾写死
`SDL_MasksToPixelFormatEnum(32, 0x000000FFu, 0x0000FF00u, 0x00FF0000u, 0xFF000000u)`，旁边注释自述
「little-endian macOS 上 Skia 的 kN32 按 R,G,B,A 存」。那句话在 macOS 上是真的，**但它描述的是
构建期决定的平台差**：

| 事实 | 出处 | 内容 |
|---|---|---|
| kN32 的缺省方向按目标平台分叉 | `vendor/skia/include/core/SkTypes.h` | `#elif defined(SK_BUILD_FOR_WIN)` → `#define SK_R32_SHIFT 16`（内存里 B,G,R,A）；`#else` → `#define SK_R32_SHIFT 0`（R,G,B,A） |
| `SK_BUILD_FOR_WIN` 的来源 | `vendor/skia/include/private/base/SkFeatures.h:18` | `#if defined(_WIN32) …` ⇒ 我们自己编的 TU 在 Windows 上必然命中 |

**实测**（`temp/colorprobe/`，直接链 `vendor/skia/lib/windows-x64/skia.lib`）：`SK_BUILD_FOR_WIN=1`、
`SK_R32_SHIFT=16`、`SK_PMCOLOR_IS_BGRA=1`；`SkSurfaces::Raster(SkImageInfo::MakeN32Premul(4,4))`
画 `#2563EB` 后 `peekPixels` 得到 **`colorType=6`（BGRA_8888）**、四字节 `EB 63 25 FF`。
也就是说：**我们声明 R 在低字节，实际 B 在低字节** ⇒ SDL 把红蓝对调。

**同一把尺量的两端像素**（`temp/colorprobe/verify.cjs` 统计饱和度够高的像素族）：

| 抓图 | 蓝族 `#2563EB` | 橙族 `#EB6325` | 主导饱和色 |
|---|---|---|---|
| 修前（用户现场截图，CPU 模式） | 0 | 9823 | `#eb6325` |
| 修后（CPU 重建 + PrintWindow 抓窗口） | 9269 | 0 | `#2563eb` |

**修法：不猜平台，问那块 surface 自己。** `skia_glue.cc` 新增 `sk_surface_pixel_order(void*)`，从
`peekPixels` 拿到的**同一张 `SkPixmap`** 读 `colorType()`（`kRGBA_8888`→1、`kBGRA_8888`→2、其它→0）；
`window_glue.cc` 的 `sk_pixfmt_for_surface` 按 1/2 生成掩码，拿到 **0 就不建纹理并明确报错**
（AGENTS §2.5：不许 fallback 到「猜一个格式」）。三条会建 streaming texture 的路径——窗口创建
（`sk_window_attach_surface`）、首窗呈现（`sk_window_show`）、**缩放重建**（`do_resize`）——全部从
surface 取格式；`sk_open_window` 只把字段置 `SDL_PIXELFORMAT_UNKNOWN` 等真值。

**为什么不用 `#ifdef _WIN32`**：那只是把同一个假设换一个地方写。`SK_R32_SHIFT` 可以被构建参数覆盖，
而 surface 的 `colorType` 是唯一不会被「将来重编一份 Skia」打脸的答案，且它与被 blit 的字节同源。

**影响面**：只碰 CPU 光栅呈现。GPU 后端（D3D12 / WGL / Metal）自己声明 surface 的 color type
（`d3d_glue.cc:796` 按 `DXGI_FORMAT` 选、`gl_glue.cc:237` 用 `kRGBA_8888`），从不经过这条掩码路径；
web 侧 `web_glue.cc` 把字节直接塞进 `ImageData`（RGBA），而 wasm 构建下 kN32 本来就是 RGBA ⇒ 一致。
`vendor/*.cc` 中只有 `window_glue.cc` 会构造 SDL 像素格式（钉子已钉住这一点）。

**回归钉子**：`test/unit/platform.ts` 的 `unit: platform/CpuPixelFormat`（13 条）。其中两条钉的是
**让 Windows 变成 BGRA 的那两个头文件事实**——将来把 vendored Skia 换成改了缺省方向的版本时，
红的应当是钉子，而不是用户端一个橙色窗口。

**如实报明**：本机是 Windows，**macOS 未复测**。格式推导在 macOS 上给出与旧代码**完全相同**的掩码
（`order==1` 分支就是原来那组常量），属「按构造逐字节不变」而非「已实测不变」。

---

## 3. 编译器侧接线

### 3.1 `<renderMode>` 在 Windows 上的两个分支

| 描述符 | 宏 | 额外源 | 额外链接 | 语义 |
|---|---|---|---|---|
| `direct` / `gpu` | `ASC_RENDER_WINGPU=1` `ASC_RENDER_D3D=1` | `d3d_glue.cc` | `d3d12` `dxgi` `d3dcompiler` `d3d12allocator` | 每帧整帧 GPU 合成（D3D12，**缺省**） |
| `direct` / `gpu` + `--gpu-backend gl` | `ASC_RENDER_WINGPU=1` `ASC_RENDER_GL=1` | `gl_glue.cc` | `d3d12` `d3dcompiler` **+** `opengl32` | 每帧整帧 GPU 合成（WGL/OpenGL，§3.1.1） |
| `cpu` / `auto` | — | — | — | CPU 光栅 + SDL streaming texture blit |

macOS 专属的 `metal_glue.mm` / `objc` / Cocoa `framework` 项在 Windows 上全部去掉；
`src/build.ts` 的 `-lm`/`-lz` 在 win32 归零（`m.lib`/`z.lib` 在 Windows 不存在）；
`AS_HAVE_ICONV=0`（`<iconv.h>` 不在 CRT 里），但**非 UTF 字符集不等于是缺口**：`_WIN32` 下走系统自己的代码页转换器 `MultiByteToWideChar`/`WideCharToMultiByte`（`src/runtime.ts` 的 `as_multibyte_win_{decode,encode}`），覆盖 AIR 会用的每一条 ANSI 代码页（`gbk`/`gb2312`=936、`big5`=950、`shift-jis`=932、`euc-kr`=949、`cp125x`、`iso-8859-x`、`us-ascii`=20127、`macintosh`=10000），字节↔串策略与算术 UTF-16 路径共用一套。**编码必须带 `WC_NO_BEST_FIT_CHARS` + 默认字符 `?`**：不加时系统会把 `us-ascii` 里的 `'é'` 悄悄写成 `'e'`，而 AIR 与 iconv 都写 `'?'`（`examples/stage94d.as` 钉住）。只有这张表里没有的名字才**响亮**抛错（与 wasm 口径一致）。

**透明窗（`<transparent>true</transparent>`）配 GPU 渲染**：D3D12 分支已支持（阶段四百五十九）。
flip-model 交换链的 `Present` 会装一个不透明 DirectComposition 子视觉，压倒分层窗的 `UpdateLayeredWindow`
图像（实测 ULW 成功且像素 alpha 正确，屏幕却显示不透明黑）；而跳过 `Present` 又会挂设备
（`DXGI_ERROR_DEVICE_HUNG`，flip-model 强制要求 Present）。故透明 GPU 窗改渲染到**离屏渲染目标**、交换链
闲置不 Present，每帧读回成预乘 BGRA 交给 CPU 路径同一套 ULW 呈现。实测三带 alpha 与 adl 同形、不透明 GPU
零回归、读回开销可忽略（透明与不透明帧率相等）。详见 [`skia.md`](skia.md) §6.20。**WGL/GL 分支已修（阶段四百六十七）**：
GL 没有 flip-model 交换链，但分层窗走 `SwapBuffers` 时 DWM 同样不逐像素合成 alpha（实测 alpha-0 显黑、半透明显
不透明），故同构改走离屏：`gl_build_surface` 透明分支用 `SkSurfaces::RenderTarget`（纹理-backed 离屏面，Skia 自管
FBO，无需裸调 `glGenFramebuffers`/`wglGetProcAddress`），`gl_present_transparent` 用 `SkSurface::readPixels` 读回成
预乘 BGRA（一并做 RGBA→BGRA + 原点翻转）交同一套 ULW，跳过 `SwapBuffers`。after-init 路线由 `sk_gpu_set_transparent`
（GL 版）重建 surface。实测三带 alpha 与 D3D12/adl 同形、不透明 GL（FBO 0 + SwapBuffers）零回归。

**阶段四百六十**：运行期 `new NativeWindow`（`NativeWindowInitOptions.transparent=true`）的透明 GPU 窗也走离屏
路径——透明标志写在 GPU bind 之后，`sk_window_set_transparent` 经新增 `sk_gpu_set_transparent` seam 置 `layered`
+ 重建表面（镜像 macOS after-init）；此前这些窗走不透明交换链⇒黑底+空白任务栏缩略图。同阶段修 **UTILITY 窗误进
任务栏**：`NativeWindowType.UTILITY`/`LIGHTWEIGHT` 映射 `WS_EX_TOOLWINDOW`（无任务栏按钮），`NORMAL` 才进任务栏
（新增 `sk_window_set_type`）。实证 UTILITY 窗 `ex=0x80090`、NORMAL 窗 `ex=0x80010`。钉 `unit: platform/NativeWindowWin`。

### 3.1.1 第二个窗口后端：WGL/OpenGL（`--gpu-backend gl`）

D3D12 是**平台下限**问题：它要求 Win10 1507 + WDDM 2.0 + FL 11_0（`vendor/d3d_glue.cc` 只用 RTM API），
Win7 上无解。而 WGL 从 Vista 起就在系统里。所以除了「能不能不依赖 D3D12」这个平台问题，还有一个
**能不能只用系统自带的东西**的问题——这一节就是后者的落地。

| 项 | D3D12 | WGL |
|---|---|---|
| 上下文创建 | `D3D12CreateDevice` + 每窗 3 帧槽交换链 | `wglCreateContext`（**刻意 compat profile**，见下）+ `SwapBuffers` |
| 交换模型 | `FLIP_DISCARD`（Win10+ 唯一能进 independent flip 的） | blt 模型，窗口模式**必经 DWM 合成** |
| Skia 接入 | `GrDirectContexts::MakeDirect3D` | `GrDirectContexts::MakeGL` + `GrGLMakeNativeInterface` |
| 后端表面 | `GrD3DBackendSurfaceInfo` | FBO 0 + `GR_GL_RGBA8` + `kBottomLeft`（套 Skia 自己的 `GLWindowContext` 契约） |
| 运行期依赖 | `d3d12.dll` / `dxgi.dll` / `d3dcompiler_47.dll` | `opengl32.dll`（系统自带） |

**为什么用 compat profile**：Skia 的原生 GL 通路（`GrGLMakeNativeInterface` + `GLWindowContext` 契约、
FBO 0）按 compat 建；`ASC_S3D_GLSL` 只在 **web** 构建里定义，Windows 原生侧没有 Stage3D GL 后端，所以
这条选择不受 AGAL→GLSL 的版本影响。**（历史理由已失效）** 原先还有一个理由是「AGAL→GLSL 生成器输出
ES 1.00（`attribute`/`varying`/`texture2D`），core 下当场失效」，阶段三百五十七把那份生成器升到
`#version 300 es` 后不再成立；要不要顺带把窗口上下文换成 core，是与 Skia 侧一起评估的另一件事，未做。
同理没走 ARB 的 `wglChoosePixelFormatARB`：传统 `ChoosePixelFormat` 在每台机器上都有。

**为什么它**还不是**默认**：换后端提不了帧率（实测数据见 [`compile.md`](compile.md) §3.4.6 的表：
三后端帧时都是 42.00 ms，GL 省下的是 1.1–1.3 ms/帧的**提交路径**），而风险不是 0（present 模型更贵、
老驱动/远程桌面未测、Stage3D 没有 GL 后端）。所以 `auto` 的**回退顺序**是 `D3D12 → GL → CPU`，删掉
D3D12 得等 GL 在每台机器上都不劣于它、且代码净减之后。

**一条容易弄错的链接事实**：`gl` 构建**仍**需要 `d3d12` 与 `d3dcompiler` 两个导入库（`dxgi` 与
`d3d12allocator` **不需要**）。原因**不是**「工厂在同一个 TU」——`MakeGL` 在 `gpu.GrGLDirectContext.obj`、
`MakeDirect3D` 在 `gpu.GrDirectContext.obj`，是两个对象。量出来的链条是：

1. `GrGLDirectContext.obj` 里的 `MakeGL` 要调 `GrDirectContext::GrDirectContext(GrBackendApi, …)` 构造器，
   那个构造器定义在 `gpu.GrDirectContext.obj` ⇒ 该对象被加载（**GL 路径本来就需要它**）；
2. 同一个对象里的 `MakeDirect3D` 引用 `GrD3DGpu::Make`；
3. lld-link 对「已加载对象的每个未定义符号」先拉归档成员，**之后**才跑 `/OPT:REF` ⇒ `GrD3DGpu.obj` 及其
   `D3DCompile` / `D3D12SerializeRootSignature` 在死代码被丢掉之前就必须解析。

逐项实测：去掉这两个库 ⇒ **恰好**这两条未定义；额外加 `-Wl,/OPT:REF` ⇒ 结果不变；`-Wl,/verbose` 直接点名
那一步（`Loaded skia.lib(gpu.GrD3DGpu.obj) for … GrD3DGpu::Make`）。而 `dxgi` / `d3d12allocator` 去掉任一个
都照样链得上，且产物与四个库时**逐字节相同**（11,126,272 B，sha256 一致）——它们只属于 D3D12 后端本身。

**运行期没有任何痕迹**：两个库与四个库的产物是同一份字节，导入表只有 `OPENGL32` + 系统 DLL、subsystem 6.0，
**不含** `d3d12.dll`/`dxgi.dll`/`d3dcompiler_47.dll`。复核用 `node scripts/win7-imports.ts <exe>`（读 PE 导入
目录、逐符号判定；整文件字符串扫描不算证据——静态档案里的 D3D 名字只是调试字符串）。
⇒ **链接期依赖 ≠ 运行期依赖**。要彻底去掉这两个库，只能另有一个 `skia_use_direct3d=false` 的 skia 构建
（每种位宽再全套编一次，约 +36 MB/位宽），换来的是**只在构建机**上的一点好处，而运行期产物已经被证明干净，
所以现阶段不做。

**未测项照实列**：只在 Win11 26200 + RTX 4090 D（`4.6.0 NVIDIA 610.88`）+ 单显示器上跑过；
Intel/AMD 老驱动、远程桌面、虚拟机下的 WGL 行为、compat profile 下 `glTexStorage2D` 之类快路径的
可用性、以及 present 的实际合成延迟（需抓帧工具）**均未测**。Stage3D + GL 是**构建期拒绝**，
不是「跑起来差一点」。

### 3.2 `-l` 名：Windows 归档**没有** `lib` 前缀

gn 的 Windows `tool("alink")` 无 `output_prefix`（POSIX 有）⇒ 归档名是 `<target>.lib`。
该结论来自在 macOS 上直接 `gn gen`（`target_os="win" target_cpu="x64"`，假 `C:/fake/...` 目录置于 out 下
即可——gn 不重定位绝对路径）读出的**真实** `build.ninja`（`Done. Made 91 targets`）。因此：

- 一般目标（`skia`/`zlib`/`expat`/`freetype2`/`harfbuzz`/`icu`/`dng_sdk`/`piex`/`sksg`/`skottie`/`svg`/
  `skresources`/`skparagraph`/`skshaper`/`skunicode`/`skcms`/`wuffs`/`bentleyottmann`）⇒ `-l<name>`。
- **字面名为 `lib*` 的四个目标**（`libpng`/`libjpeg`/`libwebp`/`libwebp_sse41`）⇒ `-llibpng` …
  `air-app.ts` 用 `winLib()` 统一处理。
- `third_party/d3d12allocator` ⇒ `-ld3d12allocator`（Ganesh 的 D3D 后端在 `fMemoryAllocator` 为空时
  **自建** `GrD3DAMDMemoryAllocator`，见 `src/gpu/ganesh/d3d/GrD3DGpu.cpp` 的 `GrD3DGpu::Make` ⇒
  这个归档必须在线）。同理 `-lskia -lskia` 之外的 `-lfreetype2` 等依实测表。

实测（arch=32）的完整 `link-libs`：
`skia … wuffs, **libpng, libjpeg, libwebp, libwebp_sse41**, dng_sdk, piex, expat, freetype2, harfbuzz,
icu, zlib, d3d12, dxgi, d3dcompiler, d3d12allocator, SDL2, user32, gdi32, winmm, imm32, ole32, oleaut32,
version, uuid, advapi32, setupapi, shell32, dinput8, curl, nghttp2, crypt32, ws2_32, secur32, bcrypt,
iphlpapi`；`frameworks: []`；`defines:` `ASC_USE_SKIA=1, ASC_USE_WINDOW=1, ASC_DISPLAY_HIGH=1,
ASC_RENDER_WINGPU=1, ASC_RENDER_D3D=1, ASC_HAVE_CURL=1`。64 位只换三处 vendor 路径。

### 3.3 后端中立的 GPU seam

`ASC_RENDER_WINGPU` 的含义是**「本窗口的 Skia 合成跑在 GPU 上」**，具体后端由
`ASC_RENDER_METAL`(macOS) / `ASC_RENDER_D3D` 或 `ASC_RENDER_GL`(Windows，§3.1.1) 指名
（`ASC_RENDER_GPU` 已被 web 的 Ganesh 路径占用）。
生成 C 与 runtime 只用中性名：`sk_gpu_init` / `sk_gpu_destroy` / `sk_gpu_begin_frame` / `sk_gpu_flush` /
`sk_gpu_draw_texture`、`sk_window_show_gpu`、`as_skia_gpu_*`、`w->is_gpu`。**唯一**出现后端分支的地方是
`vendor/window_glue.cc`（`sk_attach_gpu` 按宏分派、`sk_window_show_gpu` 按宏实现），所以同一条 AS3
源码在两端只差构建清单。

Stage3D 的窗口合成层**已三端统一**：条件由 `ASC_RENDER_METAL` 扩成
`ASC_RENDER_METAL || ASC_RENDER_D3D`（**不含** `ASC_RENDER_GPU`，后者的 `ASC_stage3d_tex` 是 CPU 像素缓冲，
走同处的 `#elif` 支）。两臂传的句柄不同：Metal 侧是 `MTLTexture`，D3D 侧是 `ID3D12Resource*`，
由 `sk_gpu_draw_texture` 按各自后端的宏分别解。

### 3.4 Stage3D 在 Windows 上：D3D12 后端（阶段一百三十二 落地）

描述符或源码用到 `flash.display3D` 时，Windows 目标现在**真的链接 D3D12 后端**，不再是一个 `AirAppError`：

- **构建期接线**（`src/air-app.ts`）：`sources` 推入 `vendor/stage3d_d3d.cc`；`defines` 加
  `ASC_S3D_HLSL=1`（选中阶段一百三十一 的 HLSL 档 `target 2`）与 `ASC_RENDER_STAGE3D=1`
  （`<depthAndStencil>true</depthAndStencil>` 时再加 `ASC_RENDER_DEPTH_STENCIL=1`）；`linkLibs` 加
  `d3d12`/`dxgi`/`d3dcompiler`（后者是 `D3DCompile` = fxc 的入口，必须是运行期整份 DLL，不是 .lib 里的 stub）。
  **不**推 `stage3d_glue.mm`、**不**加 `Metal`/`Foundation`。原先那条「Windows 上拒绝」的 `throw` 已删。
- **与 2D 共用设备/队列**（这是「合成能看见 3D」的前提）：`vendor/d3d_glue.cc` 以
  `__declspec(dllexport)` 导出 `sk_d3d_shared_device()` / `sk_d3d_shared_queue()`；`stage3d_d3d.cc` 在
  主模块上 `GetProcAddress` **按名**取（不硬链——只有 Stage3D 的构建可以不包含窗口 glue，硬链会变成未解析符号）。
  取不到就退化为自建 `ID3D12Device` + 队列，并**响亮警告**「像素不会到达窗口」（不静默出黑屏）。
- **同一条队列 ⇒ 无需 CPU 等待**：Stage3D 提交的批与 Skia 的 `sk_gpu_flush` 在同一 `ID3D12CommandQueue`
  上按提交序执行，故帧边界的 `s3d_flush_async` 只需 `Close()`+`ExecuteCommandLists()`（commit），
  **不** `wait` fence。与 Metal 侧 `stage3d_glue.mm` 的口径逐条一致（§9.8/§9.9 of `display3d.md`）。
- **验收证据**（见 §5 的新增行）：`examples/shmup-stage3d` 在本机跑到 **281 帧 / 5 s**（~56 fps），
  3600+ 次 draw 零错误，且 `ASC_GPU_DUMP` 导出的 **presented back buffer** 里能读到 demo 的 Stage3D 精灵。
- **`examples/air-starling-demo` 已实机跑通**（阶段一百七十三，127 源文件 + 完整 Starling）：开窗、资源加载
  完成、**26 个 draw / 246 个三角形**（12×9 九宫格 + 12 条标签 + 背景/logo/`infoText`，几何一个不少）全部就位。
  其间修掉一个**结构性**缺陷：**常量缓冲原先每帧槽只有一份**，而 D3D12 在 GPU **执行**命令列表时才读常量
  ⇒ 该帧**所有** draw 都读到**最后一次**上传的 mvp（实测 12 个按钮全被最后一个按钮的矩阵变换）；Metal 用
  `setVertexBytes` 内联拷贝、天生免疫 —— 这正是「只有 Windows 坏」的原因。改为**按 draw 版本化的常量区域**
  （`S3D_CB_REGION` 4096 B/次上传、游标在 `s3d_batch_end` 归零、`s3d_wait_slot` 留在 `s3d_upload_constants`
  里）—— 细节与三条实测定案见 `docs/zh-cn/display3d.md` §10.1。
- **与 `adl 51.4.1` 逐项对照**（同机、同 150% 缩放；adl 侧 `temp/win_shot.ps1` 抓窗口客户区，我们侧
  `ASC_GPU_DUMP` 的 presented 后缓冲）：logo 红像素包围盒在**客户端坐标下同为 `x32..173 y10..196`**、
  按钮节距同为 **69 px**（= 46 pt × 1.5）、两列按钮的行/列偏移与 12 条标签逐一对应。
- **未验收**：背面剔除与绕序仍是纸面决定（`FrontCounterClockwise=FALSE` + 正高度 viewport、不做 Y 翻转），
  无剔除对照实测；`Context3D.drawTriangles` 的 `firstIndex` 目前**被忽略**（`(void)firstIndex;`，索引缓冲整段
  上传）—— 对 Starling（恒 `drawTriangles(ib, 0, n)`）无影响，对别的 Stage3D 应用是潜在偏离（已入遗留表）。

### 3.5 显示度量：**逻辑点 vs 物理像素**（阶段一百七十三）

AIR 在同一次运行里混用两套显示空间，**两套都要是它那一套**（同机 `adl 51.4.1` / 3840×2560 桌面 / 150% 缩放实测）：

| 量 | `adl` 报的值 | 空间 |
|---|---|---|
| `Stage.fullScreenWidth`/`Height` | 2560×1707 | **逻辑点（DIP）** |
| `Capabilities.screenResolutionX`/`Y` | 2560×1707 | **逻辑点（DIP）** |
| `flash.display.Screen.mainScreen.bounds` | 3840×2560（`visibleBounds` 3840×2488） | **物理像素** |
| `Capabilities.screenDPI` | 96 | 平台基线（**不是**面板 DPI：SDL 同机报 144） |
| `Stage.contentsScaleFactor` | 1.5 | 窗口物理/逻辑比 |

我们原先用 `SDL_GetCurrentDisplayMode` 回答 `fullScreen*` —— 那是**物理**模式（3840×2560）⇒ 依赖
`fullScreenWidth` 定 viewport 的 Stage3D 应用（`air-starling-demo` 的 Starling 投影）拿到的舞台坐标系是
adl 的 1.5 倍。修法是**换查询**而不是乘除：`SDL_GetDisplayBounds`（在 `SDL_HINT_WINDOWS_DPI_SCALING` 下）
返回的就是逻辑点空间，与 `adl` **逐值相同**；`Screen.bounds` 那条路（`sk_display_bounds`）**刻意保持原样**，
它与窗口居中同在 SDL 逻辑空间，改成物理会同时打坏居中。

**换查询本身还不够（阶段二百零六）**：这个值在胶水里是**缓存**（`g_display_w/h`），而三条 `sk_window_show*`
路径当时仍用**显示模式**回填它 ⇒ 只要程序开过一扇窗（即**每一个**真应用），DIP 查询就是**死代码**：整程序仍报
`3840×2560`，而 `Screen.bounds` 成了**唯一**的 DIP 读者 —— 两套空间在两个量上**恰好对调**（宿主会议窗因此大
1.5 倍）。现在**只有一个写入者**：`sk_refresh_display_size_cache()`（只用 `SDL_GetDisplayBounds`），三条 show
路径与懒查询分支全部改调它，由 `unit: platform/DisplayMetrics` 钉住「一个查询 + 四个刷新点 + 无人从
`SDL_DisplayMode` 回填」（这个缺陷在 100% 缩放的屏上**读数分不出空间**，故钉的是**形状**而不是数）。macOS
**不受影响**：SDL 的 Cocoa 后端报显示模式本来就用**点**（`SDL_cocoamodes.c` 的 `mode->w =
CGDisplayModeGetWidth`），与 `CGDisplayBounds` 同空间 ⇒ 这次改动在那边是 **no-op**；macOS 另有**相邻的一条**
（`Stage.fullScreen*` 取可用区、`Capabilities.screenResolution*` 取整块，二者在 AIR 里本来就不同）仍在遗留表。

`Capabilities.screenDPI` 同理是**常量基线**而非读取：Windows 96、其余平台 72（macOS 也是 72）。回答真实
面板 DPI（144）会在**每一台** HiDPI 桌面上静默偏离。**`Screen.bounds`/`visibleBounds` 的偏离已修齐（阶段四百六十三）**：
按 AIR 它们在 Windows 上是物理像素，现由 Screen 专用的 AIR 空间 seam `sk_screen_bounds`/`sk_screen_usable_bounds`
回答（`vendor/window_glue.cc`）。Windows 查询用 `EnumDisplaySettingsW`——它在 **DPI-unaware 进程里也报真实显示模式**
（实测 `temp/screenpx/physprobe`：pels 3840×2560，而 `GetMonitorInfoW` 被虚拟化到 2560×1707），故 `standard` 分辨率
构建（DPI-unaware）也报物理像素；work area 用线程级 PMv2 上下文（`SetThreadDpiAwarenessContext`）去虚拟化。
`sk_display_bounds` **保持逻辑空间不动**（窗口居中/几何共用）；`resizeToScreen` 读逻辑空间的专用 seam
`as_display_resize_bounds`，窗体几何不变。adl A/B 逐值对齐（bounds 3840×2560、visibleBounds 3840×2488、Capabilities 仍 2560×1707、
`getScreensForRectangle` 在物理空间匹配）。钉 `unit: platform/DisplayMetrics` + `examples/screen-bounds.as`。

**`resizeToScreen` 的目标矩形是平台分歧（阶段四百六十六）**：adl 51.4.1 在 Windows 上把窗体落到 **DIP 全屏**
`(0,0,2560,1707)`——**含任务栏**（`temp/screenpx/adl`），而 macOS 落到该屏 `visibleBounds`（`temp/nwmac/rts-out.txt`）。
故 `as_display_resize_bounds` 在 `_WIN32` 走 `sk_display_bounds`（全屏逻辑）、其余平台走 `sk_display_usable_bounds`，
逐字复现各自实测，而非把文档口径「visibleBounds」套到所有平台。AOT 探针实测 `RTS=0,0,2560,1707` 与 adl 一致。
红叉 `closing` 的可取消序本就正确（`WM_CLOSE` → cancelable `closing`，`preventDefault` 则不关），外部
`PostMessage(WM_CLOSE)` 运行时验收通过（`temp/rts`）。

### 3.6 Stage3D 资源的**延迟释放**必须绑到**下一次提交**（阶段一百七十四）

D3D12 的释放队列里，**释放时机本身就是正确性的一部分**：`fence` 已经 signal 只说明**那一次提交完成了**，
与「这个资源是否还被人读」无关。原实现在 `s3d_defer_release` 里一律记 `c->fenceNext`（**最后一次已 signal** 的
值）；若资源是在**批次还在录制**时被销毁（`c->listOpen == 1`），它**已经被该批次更早的 draw 绑进了命令列表**，
而那次提交**尚未发生** ⇒ 资源在 GPU 读它之前就被释放，显存被 D3D12 立刻交给**下一张纹理**。实测（临时
`ASC_S3D_LIFE` 埋点，`examples/air-starling-demo` 切场景）：**171 次释放里 171 次都发生在 `listOpen=1`**，典型
一行 `defer 1B242EB0 fence=31` → `RELEASE 1B242EB0 rel_fence=31 done=32 next=32 listOpen=1`（记录时**已完成**）。

这是一个根因、**两个症状**：① 画面错乱 —— 旧描述符采到**别人的像素**（TextScene 的 `colorTF` 方框里画出放大的
"Back"，背景与返回按钮消失）；② `DXGI_ERROR_DEVICE_REMOVED` —— 通过 SRV **仍在采样**一个已销毁的资源，
`Present` 报 `0x887a0005`（`vendor/d3d_glue.cc`；Stage3D 经 `sk_d3d_shared_device()` **借用**同一个 `ID3D12Device`，
所以 Stage3D 侧的非法操作由合成层的 `Present` 报出来）。

修法（三处，缺一条就复现）：

1. `s3d_defer_release` 在**批次打开时把条目停在 fence 0**（`c->listOpen ? 0 : c->fenceNext`）—— 0 的含义是
   「挂到**下一次**提交上」。
2. 两处 drain（`s3d_defer_release` 的有界回收 + `s3d_drain_releases`）都跳 `fence == 0` 的条目，且**保留**它们
   （不是丢弃，否则等于提前释放）。
3. `s3d_batch_end` 在 `Signal` 之后把本批所有停在 0 的条目**盖上本次提交的 fence 值**。

**验收**：清掉全部埋点后重建，从菜单点进 12 个场景、每个再退回菜单，**连做 3 轮（36 次切换）零 `Present`
失败、零 `0x887A0005`**；TextScene 的渲染目标 dump 与 `ASC_GPU_DUMP` 的窗口 dump 均与同机 `adl 51.4.1` 对照一致。
埋点期对照：修前 `RELEASE ... listOpen=1` 计 **171/171**，修后 **156 次释放全部 `listOpen=0` 且 `rel_fence == done`**。

---

### 3.7 音频后端：**WASAPI**（阶段一百七十六）



音频后端（`vendor/audio_glue.c`，miniaudio）**与渲染后端无关**，是**同一个翻译单元覆盖所有桌面 OS**：

`as_audio_pick_backends()` 对 `_WIN32` 给 `wasapi, dsound, winmm`（按序回退）、Apple 给 `coreaudio`。

Windows 侧**额外的链接项是零**：三个后端全走 `LoadLibrary/GetProcAddress`（ole32 / dsound / winmm / avrt），

实测该文件在本机编译出的对象**除 kernel32 与 CRT 外没有任何未定义导入**。



阶段一百七十六 之前 Windows 上「没声音」**不是**缺后端，而是 `src/air-app.ts` 的构建层把后端 gate 掉了

（闸门写死 darwin）+ 无条件往 `frameworks` 塞 `CoreAudio`/`AudioToolbox`（`-framework` 在 Windows 上不是 clang

参数）：前者让接缝退回「无声卡」桩并打一条我们的警告，后者即使放开前者也会让链接失败。现在 Windows 的清单是

**源 + define 两项**，`frameworks` **必须为空**。逐层取证（后端名 / 环回录制 / demo 帧音效 / 负对照）与手工清单

写法见 [`audio.md`](audio.md) **§15**。

---

### 3.8 窗口拖动「一顿一顿」：flip 交换链的 acquire 停顿（阶段一百七十七）

**症状**：拖动 AOT 产物窗口的标题栏挪位置，窗口按 ~15 Hz 一格一格地跳；同一份程序在 `adl` 下顺滑。

**测量口径**：真按下的拖动（`SendInput` 移到标题栏、按下、按像素移动、抬起），逐次 `GetWindowRect`，
只记录变化、算变化间隔的分位数。harness 在 `temp/dragtrace/`（`dragtrace2.exe` + `run2.cjs`）。
程序 stdout/stderr **必须落文件**：拖动期间 `run2.cjs` 的主线程卡在 `spawnSync`，管道读端不被消费，
写端一阻塞就会让「app 还在出帧」被误读成「app 冻结」（这个坑踩过一次，结论已改写）。

| 目标 | 位置变化次数 | 间隔 p50 | >20 ms 的次数 | 拖动期 CPU |
|---|---|---|---|---|
| 纯 Win32 控件窗（`dumbwin.exe`） | 1745 | 1.8 ms | 0 | 1–6% |
| 同一 glue 的 **CPU 软渲染** SDL 窗（`win_cpu.exe`） | 1462 | 3.0 ms | 1 | — |
| `adl`（AIR 参考实现，同一程序） | 1174 | 3.0 ms | 0 | 13% |
| **AOT demo（D3D12 flip，`SK_D3D_NUM_FRAMES 2`）** | 87–120 | **66.4–66.6 ms** | **58–88** | 1–3% |

**逐层取证（每一步都否掉一个假设）**：

1. 不是「app 被模态移动循环饿死」：拖动期间 app **仍在出帧**（`live_resize_watch` 被 WM_PAINT/MOVED 触发
   30 次/秒、每次 ~33 ms），`SendMessage(WM_NULL)` 到窗口线程的延迟 1.2 ms ⇒ 线程既不忙死也不冻结。
2. 不是 `Present` 的 vsync 等待：把 `Present(1,0)` 换成 `Present(0,0)`，每次 redraw 仍是 33.3 ms。
3. 在 `vendor/d3d_glue.cc` 里分相计时（fence acquire / flush / submit / present / signal）才定位到：拖动期间
   **`sk_gpu_begin_frame` 的 fence acquire 等待 = 470 ms / 500 ms（≈31 ms/帧）**，而 flush 1.0 ms、submit 1.7 ms、
   present 2.6 ms 全部可忽略；同一段 redraw 空闲时只要 **0.37 ms**。
4. 机理：`BufferCount=2` 时，DXGI 的呈现队列在窗口被合成器搬动期间会**同时扣住两个 back buffer**，
   于是拿不到可写缓冲，acquire 干等**两个 vblank（33.3 ms）**。而我们的帧恰好可以跑在 **OS 模态移动循环的
   dispatch 里**（`live_resize_watch -> sk_pump_frame`），这 33 ms 就是移动循环拿不到的时间 ⇒ 窗口「一帧一格」；
   `MOVED` 与 `EXPOSED` 各触发一次时正好翻倍成 66.6 ms（= 4 个 vblank）。

**修复**：`vendor/d3d_glue.cc` 的 `SK_D3D_NUM_FRAMES` **2 → 3**（多留一个空闲 back buffer）。实测 acquire 等待
31 ms → **0.0 ms**，拖动间隔 p50 66.5 ms → **3.1–4.4 ms**（max 14 ms，>20 ms 零次），拖动期间 app 照常出帧
（CPU 9–17%），与 `adl` 同级。代价：多一个 back buffer（480×870 约 1.7 MB）与约一帧的额外延迟。

**归属**：只改 `d3d_glue.cc`（Windows 专属文件）⇒ Metal / WASM 路径按构造不受影响；`window_glue.cc` 的
live-resize watch 语义**一行未动**（拖动期间动画照常）。对照实验证明 **flip 模型本身不是问题**：
`temp/dragtrace/gputest.cc`（纯 Win32 + D3D12 flip、2 缓冲、每帧 clear+Present）拖动 p50 = **4.9 ms**，
同程序走 D3D11 bitblt 是 4.5 ms ⇒ 只有「2 缓冲 **且** 帧在模态循环里跑」这个组合才会卡。
### 3.8.1 拖动期间的重绘竞争：每帧 Present 挤占模态循环的消息泵（阶段三百七十九）

**症状**：§3.8 的 acquire 停顿修好之后（`SK_D3D_NUM_FRAMES = 3`），**界面每帧都在改内容**时
（本项目实测：调试 FPS 面板每帧重写 `htmlText`），拖动标题栏仍「跟手慢半拍」；同一窗口
**内容静止**时移动完全顺滑。

**测量口径**：窄带录屏（`gdigrab` + `-vsync 0`，只抓窗口左边界所在的 40 像素高条带），
逐帧取「最长亮像素段」的起点当左边界，看相邻帧位移。全屏 `gdigrab` 会因合成器去重
（`dup=` 帧）把 60 fps 混叠成 ~14 fps，**不能用于这个结论**。

| 目标（1100×900，debug 构建） | 逐帧位移 | 停顿 | >90 px 跳变 |
|---|---|---|---|
| 修复前 | `… 305:727 306:727 307:769 … 309:887 310:887 311:919 312:927 313:927 …` | 3 次 | 3 次（86/86/120 px） |
| 修复后 | `299:481 300:447 301:567 302:599 …` 每帧 32–42 px | 1 次（收尾） | 1 次（起始帧） |
| 同尺寸 release（内容静止） | 每帧 32–43 px | 0 | 0 |

**机理**：Windows 的标题栏拖动跑在 `DefWindowProc` 的**模态移动循环**里，而我们的帧由
`SDL_AddEventWatch(live_resize_watch)` 在**同一个线程**的 `MOVED` 事件里推进。窗口越大、单帧工作越重，
这一帧就越可能占满移动循环自己的消息泵 ⇒ **窗口位置更新被丢**，屏幕上就是「两帧走一步」。
它与 §3.8 是两个独立瓶颈：acquire 已不等待，但 present 本身仍要一整个帧预算。

**修复（阶段三百七十九 的形态）**：`vendor/window_glue.cc` 新增 `sk_window_in_move_loop()`，用
`GetGUIThreadInfo` + `GUI_INMOVESIZE` 读 OS 自己的模态循环标志（`GetProcAddress` 动态解析，
不新增导入面），再比较 `hwndMoveSize` 的当前尺寸与上次调用：**尺寸不变才算纯移动**。当时
`src/emit.ts` 的 `ASC_window_render` 在入口据此**无条件**返回 0（`#ifdef ASC_USE_WINDOW` 保护，
离屏构建不引用它；`vendor/web_glue.cc` 给出返回 0 的同名 stub 保持链接一致）。**那条无条件返回
已被阶段三百八十二 撤销** —— 现行为见下。

**现行为（阶段三百八十二 起）**：拖动标题栏期间**照常出帧**。`ASC_window_render` 只剩下
`if (ASC_move_skip && as_window_in_move_loop()) return 0;`，`ASC_move_skip` 从环境变量
`ASC_MOVE_SKIP` 懒读一次，**不存在该变量时默认 0**（即不跳过）。

- **为什么撤**：冻结是**跨窗口**的 —— `sk_window_in_move_loop()` 问的是「本线程有没有在模态循环里」，
  于是拖动**任一**窗口时所有打开的窗口一起停画面。AIR 不这样：`adl` 实测（`temp/wglprobe/air`，
  同一根 `ENTER_FRAME` 白条）按住标题栏拖动时白条**每帧照常前进**
  （截图序列 268 → 341 → 394 → 436 → 488 → 530 → 573 → 615 → 667），松手后继续。
  冻结是**缺陷**，不是优化。
- **代价重测**：379 的代价（每帧 Present 挤占消息泵）是 d3d12 + 每帧重写 `htmlText` 的 FPS 面板
  量到的（1100×900 上 2–3 帧丢一次位置更新）。同一台机器上按 **gl / d3d12 两种后端各做双臂**
  （300 个每帧 `clear()`+重画的矢量对象、真鼠标拖动 40 步、每步记光标与窗口左边缘，
  `temp/wglprobe/run.cjs`）：跳过臂与渲染臂的**跟手性完全相同**（median 0 px / p95 0 px /
  max 12–18 px），而画面 —— 跳过臂白条恒在 905 px（冻住），渲染臂 47 → 100 → 142 → 194 → 247 →
  299 → 352 → 404（活）。即：这条跳过在这些构建上买到的是「画面冻结」，不是「跟手」。
- **多窗口 A/B**（同一可执行文件、两扇窗各一根条）：`ASC_MOVE_SKIP=1` 臂**两扇窗的条都定住**
  （白 905 / 黄 155），默认臂**两扇都在走**（白 47→404、黄 238→654）。这才是「所有窗口同时暂停」
  的现场与修复对照。
- **真应用 A/B（零位移按住标题栏）**：探针靠拖动来造画面，位置变化与跟手两件事混在一起；在真应用
  （`bin-aot/TalkMED Meeting.exe`，GL，25.7 MB）上改用「按住标题栏中点后**原地不动** 2.3 s」——
  模态移动循环照样进入，窗口矩形恒定，于是 `ASC_PASS_TRACE` 的 `pass paint` 条数就是纯粹的
  「有没有重绘」判据：默认臂 hold 内 **54 条**（23.6/s），`ASC_MOVE_SKIP=1` 臂 **0 条**（同样 2.3 s，
  且松手后立刻恢复）。同一构建另跑 `ASC_FRAME_STATS` 的一段 `FRAME n=512 … p95=17.00 … max=18.00`
  说明应用帧在两条臂上都照常推进 ⇒ 用户看到的「画面冻结」是被这条跳过挡在 Present 之前，
  不是应用停了动画。
- **保留**：`sk_window_in_move_loop()` 与 `ASC_MOVE_SKIP=1` 一起留作**退回开关** —— 若某台机器上
  重帧仍把跟手拖垮，用它回到 379 的行为，而不是重新引入全局冻结。

- **只对纯移动生效**：缩放会改 stage 尺寸，内容必须继续跟随，尺寸一变立刻恢复重绘。
- **进入循环的首帧也按移动处理**：`last_hwnd` 初值为空、首帧尺寸无从比较，按「缩放」处理会重绘一次，
  正好卡住第一次位移（实测残留的 120 px 跳变即来自此）。缩放的下一帧尺寸就会变，自然回到重绘路径。

**证据**：379 修复后同一 harness 全程 32–42 px 均匀步进；`ASC_PASS_TRACE` 在 5.5 s 的按住+拖动窗口里
**零次** `pass paint`（修复前每帧一条）。静止窗口的 `presentskip` 语义不变。

**阶段三百八十二 之后的验收口径变了**：`ASC_PASS_TRACE` 在拖动期间**应当**出现 `pass paint`
（不再跳过）；要证明「拖动期间确实在出帧」，用画面而不是日志 —— 真鼠标拖动中逐张截图比白条位置
（`temp/wglprobe/run.cjs` + `bars.cjs`）。同一 harness 的跟手性指标（median/p95/max）与跳过臂
逐项相同，所以「不跳过」不以跟手为代价。

**钉子**：`test/unit/platform.ts` 的 `platform/MoveLoopPaint` **十一项**源级断言 —— 现行为（默认
**不**跳过、`ASC_MOVE_SKIP` 缺省为 0、opt-in 时跳过点仍位于其它 paint 步骤之前、`static int
ASC_move_skip = -1;` 声明在渲染入口之前）与后端契约（在 `#ifdef ASC_USE_WINDOW` 内、读 OS 标志、
缩放被排除、首帧算移动、web stub 在），外加 `build/DocumentedLinkSets` 用**离屏清单自己的 defines**
编译一次生成的 C——少了 `#ifdef` 保护那条会在这里红。

### 3.9 拖右下角缩放**挂死**：`ResizeBuffers` 打乱了 fence 账本（阶段一百七十七·一）

**症状**：用户报「右下角拉窗口 resize 直接崩溃」。实测**不是崩溃，是永久挂起** —— 窗口停在某个中间尺寸，
`SendMessage(WM_NULL)` 3–5 s 不应答、`IsHungAppWindow=1`、标题仍可读，且**1 s 内 CPU 0%** ⇒ 阻塞在一个
**等不到的等待**上（不是自旋、也不是访问违例崩溃）；尺寸只推进 3 步（约 93 ms）就冻在 526×950。

**口径**（`temp/dragtrace/resizetrace.c` + `runresize.cjs` 单跑 + `rzloop.cjs` 连跑）：真 `SendInput` 按
`HTBOTTOMRIGHT`（用 `WM_NCHITTEST` 命中判据；**不用 `SetCursorPos`** —— 它绕开输入队列、不进模态缩放循环，
同 §3.8 的拖动 harness），逐像素外拖、每步记窗口尺寸；拖后投 `WM_NULL` 量应答时间、查 `IsHungAppWindow`、
量 1 s 内的进程 CPU 时间差，并用 `OpenProcess(SYNCHRONIZE)` 判存活。**对照**：`dumbwin.exe` 的
`WM_NCLBUTTONDOWN` 路径拿不到 `hwndCapture`（**不能**当缩放对照），可用的是 `gputest.exe`（纯 Win32 + D3D12
flip）与 `adl`（两者缩放都顺滑）。

**根因**：`d3d_glue.cc` 的 fence 账本被打乱。`fence_values[i]` 是「第 i 个 back buffer 上最后一次提交的序号」，
`sk_gpu_begin_frame` 的读取期等待就是「等这个值被达到」。而 `begin_frame` 是**先**
`current = w->fence_values[w->buffer_index]`（拿**旧**槽的值当计数器）、**再**用 `GetCurrentBackBufferIndex()`
覆盖 `buffer_index`。修前我们在 `ResizeBuffers` 之后多写了一句

```c
w->buffer_index = w->swapchain->GetCurrentBackBufferIndex();
```

于是这一句把「计数器的来源槽」提前指到**重建后恰好落在的那个** back buffer（不是刚 Present 的那个），可能是
**更旧**的槽 ⇒ `fence_values[新] = current + 1` 算出一个 **fence 早已越过的值**。fence **永不后退**，
`Signal()` 一个已越过的值时是**空操作**：那个 buffer 就此**丢掉「GPU 已经不用我了」这块牌子**，而**下一次**
resize 的排水（要等**每一个**槽）就会停在一个**再也不会被达到**的值上 —— `WaitForSingleObjectEx(…, INFINITE)`
永不返回。它的**间歇性**正来自「索引恰好落在哪个槽」。

**量化**：`ASC_RZ_TRACE=1` 的台账（`rz[<seq>] FLUSH signalled V=… completed=…`）修前 1 次拖动 72 个尺寸变化里
**34 次** signal 是空操作（`V ≤ 已 completed`），另一个进程在第 2 次 resize 就挂死；修后 4 次拖动共
**298 个尺寸变化、0 次**（`fix1..fix4` 全绿）。

**为什么 `SK_D3D_NUM_FRAMES 2 → 3`（§3.8）之后才炸**（**推断**，未做单变量 A/B）：2 缓冲时 acquire 的 ~31 ms
等待本身就在**当节流阀** —— 每个 watch 事件只出一帧、帧间还隔两个 vblank，`ResizeBuffers` 几乎不会与「在飞的帧」
重叠；多留一个空闲 buffer 后帧真的跑起来了，这条潜伏已久的账本错才第一次咬人。

**修复**（`vendor/d3d_glue.cc`，三处）：

1. **删掉** resize 分支里的 `w->buffer_index = w->swapchain->GetCurrentBackBufferIndex();` —— 下一次
   `begin_frame` 本来就会读它，提前读破坏了「每次赋的值严格大于此前所有已 signal 的值」这条不变式（那是每个等待
   可达的前提）。Skia 自己的参考实现
   （`build-tools/skia-src/tools/window/win/D3D12WindowContext_win.cpp` 的 `resize()`）**同样不在 resize 里重读索引**。
2. 排水**加界**：新增 `#define SK_D3D_DRAIN_MS 250`，resize 前「等每个槽的 GPU 释放」逐槽最多等 250 ms
   （原来是无界 `INFINITE`）。resize 期间 `Present`/队列确实可能停住（fence 就冻结在 `completed=10576`、
   而 10577 已入队）⇒ 修完账本仍需一个界，否则一次合成器迟滞就会让主线程永久卡在 resize 里。
3. 超界时**什么都不释放**：`drained = 0` ⇒ 只打**一次**诚实的 stderr 说明，然后 `return nullptr` **跳过这一帧**
   （交换链与所有 surface 一个不动，下一帧重试）；`surfaces[i]`/`buffers[i]` 的释放挪到**排水成功之后**的独立循环。

**验收**（Windows 实机 x64，干净重编）：3/3 次真右下角拖动（502×926 → 2101×2497、70 次尺寸变化）**全部存活**、
拖后 `WM_NULL` 7.7–11.3 ms 应答、`IsHungAppWindow=0`、退出码 0。**未回归**：同一条 6 s 真标题栏拖动
p50 **3.0 ms** / p95 4.6 / p99 4.9 / max 8.9 / **>20 ms 零次**、跟住光标 1799/1800 px ⇒ §3.8 的拖动修复完好。
缩放后画面与 `adl` 结构一致（固定尺寸的 stage 之外留白）：`temp/dragtrace/after_resize.png` 对 `adl_after_resize.png`。

**归属**：只改 `d3d_glue.cc`（Windows 专属文件）⇒ Metal / WASM 路径按构造不受影响；`window_glue.cc`
的 live-resize watch **一行未改**（拖动/缩放期间动画照常）。

### 3.10 顶点/索引上传的**逐次重建**是 Windows 帧成本的大头（阶段一百七十九）

**症状**：`examples/air-starling-demo` 的性能基准（`BenchmarkScene`）在 Windows 上只走到 **6.1w 对象**，而在 macOS
的记录是 **12w**。该基准每帧都在长对象（`addTestObjects(16)`），到 **6.6w** 对象时帧时间从 0.2 ms 跳到 **~17 ms**，
恰好吃掉整个 16.67 ms 预算 ⇒ 收敛判据（`measuredFps < 0.985 × 60`）连续失败 100 次 ⇒ 平台期停在 6.6–6.8w。

**口径**：`temp/benchperf/runbench.cjs`（`bench-auto` 直接进 `BenchmarkScene`；`System.output` 的 `BENCH` 记录**没有
换行**，峰值只能按 `/obj=(\d+)/g` 从整条日志取）+ `ASC_VB_PROBE` 埋点（已回退）+ `ASC_FRAME_STATS=1`。
证据：**静态帧**（同 6.58w 对象、不加对象）`tick p50 = 0.203 ms` / `present 0.431 ms` / `period 16.894` / `fps 59.2`；
**变更帧**（每帧加 16 个对象）`tick p50 = 15.6 → 17.2 ms`。这 17 ms **不是 GC**（`FRAME` 埋点 `gcmax=0.00 gcavg=0.00`），
**也不是显示列表 API**（微探针 `temp/benchhot/addcost.as`：6 万个 Sprite 的 `addChild` 合计 287 ms，属性写入 2–9 ns）
—— 成本在 Starling 的 quad-batch 重建 **加上我们的顶点上传**这条路上。

**根因**：`vendor/stage3d_d3d.cc` 的 `s3d_make_upload` **每调用一次就建一个新的 committed 资源**
（`CreateCommittedResource` + `Map` + `memcpy` + `Unmap`，旧 buffer 走延迟释放）。实测固定开销 **~100 µs/次且与尺寸无关**
（启动期 64 次 0.5 KiB 上传 = 7.55 ms）；到 6.6w 对象时 **每帧 20–27 次上传、4–5 MB、`make_ms` 4.4–6.5 ms**（≥ 1/3 个
帧），而标量转换循环本身只有 ~0.16 ms/帧（`-O2` 已向量化）。Metal 从不为这条路付钱 —— 它的上传是往**常驻** buffer 里
`replaceRegion`。

**修法**（`vendor/stage3d_d3d.cc`，上传堆池）：

1. `s3d_ubuf_new` 建**永久映射**（UPLOAD 堆允许）的 committed buffer，容量取 2 的幂、下限 4 KiB；池上限
   `S3D_UBUF_MAX = 1024`，满了**响亮报明**，绝不静默丢掉一个上传。
2. `s3d_acquire_upload` 取**能装下的最小空闲条目**：候选须 `pending == 0`、`fence == 0 || fence <= GetCompletedValue()`、
   且**当前没有被绑到任何 stream 或索引级**（`s3d_ubuf_bound`）；没有候选才新建；池满时先 `s3d_wait_idle` 再淘汰一个
   装不下的小条目 ⇒ 池**有界且自清理**（否则容量涨过一档之后会一直占着死容量）。
3. `s3d_upload_vertex` **直接往 `b->map` 转换**（去掉每次的 `malloc` + `memcpy`），`s3d_upload_index` 直接 memcpy 进去。
4. 「这块 buffer 可以再用了」**永远由提交时打的 fence**（`s3d_stamp_uploads`）判定，而不是纯 CPU 记账 —— GPU 可能还在读
   的内容绝不覆盖。批仍在录制时被**替换**掉的 buffer 会重新标回 `pending`（`s3d_mark_batch_ref`），因为打开中的批次已经
   拿着它的 GPU 虚拟地址了。
5. `s3d_destroy` 改成释放池；stream/index 的 buffer 是**借来的**，在那里再 Release 会双释放。

**踩坑（单独记一条）**：`s3d_stamp_uploads` 必须在**批次打开时直接返回**。第一版没有这条守卫 —— 纹理上传走的
immediate list 在批还在录制时把 `pending` 全清了，于是第一帧里 12 个按钮的顶点上传**全落进了同一个 buffer**，
菜单 **11 个按钮永久消失**（Starling 不会重传未变更的 QuadBatch，所以坏 buffer 会活到整个进程结束：
`ASC_GPU_DUMP` 在帧 60 与帧 300 导出的图**逐位相同**）。**渲染回归比性能回归隐蔽得多** —— 当时基准数字很好看
（150,992）。修法一行：`if (c->listOpen) return;`（批没提交就**没有**任何 fence 值能证明 GPU 已经不用它了）。

**验收**（Windows 实机 x64，干净重编）：

- 峰值 **67,728 → 147,488 对象（2.18×）**（无守卫版 150,992，守卫的保守代价 ~2%）。
- **画面**：`temp/verify_tour.cjs` 跑完 **13 个场景**（`temp/verify_ub/`）—— 静态菜单与修前**逐位相同**（差异像素 **0**），
  其余场景的差异全落在动画区与底部 `Fps` 文本上（Sprite3D 3.85% = 旋转的立方体，Masks 1.14% = 旋转的遮罩，
  Textures/Animations/TextFields 各 0.042% = 同一小块动态文字）；日志 38 行、error-ish **0**。
- 全量 `node test.ts`：**tests 349 / pass 323 / fail 23**，与基线逐项相同（`stage3d/flush-policy` 修前修后**同红**，
  属既有失败，非本条引入）。
- 单元钉：`stage3d/d3d-glue` 新增 9 条（池的每条不变式 + 「批打开时不许 stamp」+ 文档口径），`28 → 37` 条；
  **9 个变异 9/9 全被抓**（去掉 stamp 守卫 / 去掉 fence 可用性判据 / `pending` 反过来写 / 直写 `b->map` 改成偏移 /
  `memcpy` 长度改掉 / `s3d_ubuf_bound` 恒真 / 池释放循环不跑 / 饱和文案改名 / 文档数字改掉）。

**对照与排除**：

- 同一台机器、同一个 demo 走 `adl 51.4.1` 只到 **16,610–16,896 对象** ⇒ 我们的 Windows AOT 修前就已快它约 **4×**，
  「Windows AOT 慢」不成立。
- `ASC_FORCE_REFRESH=30`（33.3 ms 预算）平台期 **148,384 = 2.19×** ⇒ 停止点随帧预算**线性**变化，不是吞吐天花板；
  修复后的 147,488 已把这条「预算×2 才拿得到的名次」在 16.67 ms 预算内拿到。
- **「显示驱动 `4090d`」不是我们打的**：`driverInfo` 是编译期占位 `Direct3D12 (Stage3D)`，exe / 生成的 C / `Demo-app.xml`
  里 `4090|RTX|GeForce` **0 命中**；那行字来自 `adl` 那次运行或某个系统工具。

**观察（未修，不入遗留表）**：默认 pacer 落在 **16.947 ms（59.0 fps）**（`SDL_GetTicks` 的整毫秒 + `SDL_Delay` 过冲，
每帧晚 ~0.28 ms）；QPC + 混合睡眠的精确 pacer 能回到 16.667 ms / 60.0 fps，但**不改变平台期**（67,488）⇒ 是独立的精度
问题，不是本条的成因。`adl` 的帧间隔本机**未测**，故不按 §1.5 的硬判据记欠账。

**归属**：只改 `vendor/stage3d_d3d.cc`（**只在** Windows/D3D12 构建里编译）⇒ Metal / WASM 按构造不受影响。

### 3.11 `Capabilities.language` / `languages`：来源是**系统 UI 语言**，且 `language` 是**闭集**（阶段一百八十七）

**症状**：真应用整站英文 —— 应用侧判断 `Capabilities.language == "zh-CN"` 不成立。

**根因**：`as_cap_language()` 的 Windows 分支只读进程环境变量 `LANG`/`LC_ALL`。Windows 上它平时没设
（资源管理器启动），从 git-bash 启动时又恰好是 `en_US.UTF-8` ⇒ 恒 `"en"`；而 `adl 51.4.1` 在同一台机器上
返回 `zh-CN`。

**`adl` 实测（三态实验，机器状态：区域格式 `zh-CN`、显示语言 `en-US`）**

| 机器改动 | `GetUserDefaultLocaleName` | `adl` `language` / `languages` |
|---|---|---|
| — | `zh-CN` | `zh-CN` / `["zh-CN","en-US"]` |
| `Set-Culture de-DE` | `de-DE` | 仍 `zh-CN` / `["zh-CN","en-US"]` |
| `Set-WinUserLanguageList de-DE,zh-Hans-CN,en-US` | `zh-CN` | 仍 `zh-CN` / `["zh-CN","en-US"]` |

⇒ 既不是用户区域、也不是注册表语言表，而是**生效的 UI 语言**；与参考文档一致（Windows：「returns the user
interface (UI) language…used for all menus, dialog boxes, error messages, and help files」）。

**口径**：`language` 是**闭集** —— 小写 ISO 639-1 两字母码，**只有中文**追加 ISO 3166 地区（`zh-CN`/`zh-TW`），
表外一律 `"xu"`；`languages` 是 RFC 4646 标签、**保留地区**、按偏好降序；两者只在**主语言**上一致
（"generally has the same primary language ID"，**不是相等**：en-US 机器上 `language=="en"` 而
`languages[0]=="en-US"`）。

**双端来源**

| 目标 | `language` | `languages` |
|---|---|---|
| macOS | `CFLocaleCopyCurrent()` 归一化 | 同源 |
| Windows | `GetUserDefaultUILanguage()` → `MAKELCID` → `LOCALE_SISO639LANGNAME` + `LOCALE_SISO3166CTRYNAME` | `GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, …)` |
| 其他 POSIX | 进程 `LANG`/`LC_ALL`（**最后的兜底**） | 同源 |

标签拿到后一律过 `as_cap_language_from_tag()`：中文按地区分 CN/TW（`zh-HK`/`zh-MO` 归 TW），其余查 AIR 表
（`as_cap_air_langs[]`，逐项抄写）命中取码、不中 `"xu"`；`languages` 的各项走 `as_cap_lang_normalize()`
（保留「语言-地区」形态）。探针/断言见 `unit: platform/CapabilitiesLocale`（30 条：行为表由**切片真实源码**
编译驱动 ⇒ 任何宿主都跑，宿主真值只在 darwin 跑）与 `examples/capabilities.as`。

### 3.12 `Capabilities.os`：**家族名 + 版本**，裸家族名让下游字段与设备指纹一起静默（阶段一百八十九）

**症状**：扩展侧一条 Windows 门禁 `Capabilities.os.search('Windows') > -1` 恒 `false`，该扩展在 AOT 下不可用，
而同一台机器上 `adl` 里为 `true`。（该门禁原先读 `manufacturer` —— 那是本项目的**有意偏差** `"AS-AOT"`，
见 `TODO.md` 的 `manufacturer` 行；应用侧改读 `os` 之后才暴露出这里。）

**根因**：`as_cap_os()` 的 Windows 分支只返回裸家族名 `"Windows"`，而 AIR 返回 **`"Windows 11"`**。
差别不止于门禁：应用会**从字符串里取版本** —— 设备信息字段取 `Capabilities.os.split(" ")[1]`
（裸名下恒 `undefined`），并把整串哈希进**设备指纹**（字符串一变，指纹就变）。

**`adl 51.4.1` 与本机实测（Windows 11，build 26200）**

| `Capabilities.*` | AOT（改前） | AOT（改后） | `adl 51.4.1` |
|---|---|---|---|
| `os` | `Windows` | **`Windows 11`** | `Windows 11` |
| `manufacturer` | `AS-AOT` | `AS-AOT`（有意偏差） | `Adobe Windows` |
| `version` | `WIN 50,0,0,0` | `WIN 50,0,0,0` | `WIN 51,4,1,1` |

门禁表达式在 AOT 产物上实测（括号内为 `adl`）：`os.search('Windows') > -1` = **true**（true）、
`os.search('Android') > -1` = `false`（false）、`os.indexOf('Windows') == 0` = **true**（true，Starling 用这条）。

**名字表是从 AIR 自己的二进制里量出来的**，不是猜的
（`runtimes/air/win64/Adobe AIR/Versions/1.0/Adobe AIR.dll`）：一张 22 项的表（`Windows 95` … `Windows 11 Server`，
默认回落 `"Windows"`），由 `VerifyVersionInfoW` + `VER_EQUAL` 逐版本**精确**比对产出。三条关键口径：

1. **Windows 11 不是新主版本**，而是 `10.0` 上叠加 `build >= 22000`（`0x55F0`）的**提升** ——
   `VerifyVersionInfoW(11,0)` 永不命中，由构建号决定；
2. 服务器 SKU 只由 `wProductType != VER_NT_WORKSTATION` 区分（`Windows 11` vs `Windows 11 Server`）；
3. `5.2` 内再靠 `SM_SERVERR2`(89) 与 `VER_SUITE_WH_SERVER`(0x8000) 分出 `Windows Server 2003 R2` /
   `Windows Home Server` / `Windows XP 64`。

**版本来源换成 `ntdll!RtlGetVersion`（本阶段唯一有意偏离 AIR 的实现处）** —— 实测口径（本机、**无清单**的原生
可执行文件，正是我们产物的形态）：

| 查询 | 结果 |
|---|---|
| `VerifyVersionInfoW(==10.0)` | `0`（`GetLastError = 1150` `ERROR_OLD_WIN_VERSION`） |
| `GetVersionExW` | `6.2 build 9200` ← **清单版本谎报** |
| `ntdll!RtlGetVersion` | `10.0 build 26200`（真值） |

⇒ AIR 依赖**自己 `app.xml` 的清单**才拿到真值；照抄它的查询会把 Windows 11 报成 **Windows 8**。
`GetSystemMetrics(89)` 与 `RtlGetVersion` **都经 `GetProcAddress` 动态解析**：该助手编入**每一个**构建，
而 headless 构建**不链接 user32**，静态引用会直接链接失败（`undefined symbol: GetSystemMetrics`）。

**macOS 一端已收口（阶段一百九十六，实测）**：`Mac OS <major>.<minor>.<patch>` —— 与 `adl 51.4.1` **逐字相同**
（本机 `Mac OS 26.6.2`，双端孪生探针 `temp/nwmac/nwmac-{adl,aot}.txt` 的第一行 `CAP_os` 两端一致）。
形态与 Windows 侧同构（AIR 是「家族名 + 版本」，不是裸家族名），版本取自 `uname` 的 Darwin 版本按 AIR 的
`Mac OS X 10.x` → 系统版本映射拼出。

**未对齐（如实报明）**：Linux / WASI 仍是裸家族名（`"Linux"` / `"WASI"`）。AIR 在那里同样带版本，但本机
没有可核对的 `adl for Linux` 真值与发行版「版本→名字」表，故**不臆造**；缺口写在代码注释里，而不是猜一个
值填上。

钉子：`unit: platform/CapabilitiesOs`（18 个可返回名齐备 / `build >= 22000` 提升 / `wProductType` 分流 /
**不含 user32 静态依赖** / 理由留档）+ `examples/stage65.as`（Windows 上断言 `os` 能 `split(" ")` 出非空版本号，
macOS 自动跳过）。

### 3.13 设备丢失：`DXGI_ERROR_DEVICE_REMOVED` 之后**不能继续出帧**（阶段二百七十八）

`D3D_OK_OR_WARN` 从来只打印 HRESULT。Present 返回 `0x887A0005` 时打印一行、
接着照常 `Signal` 帧栅栏，下一帧继续拿同一个 `ID3D12Device` / swapchain / Ganesh
context 出图 —— 而 device 已经没了。Skia 的 `SkSurface` 指向失效资源，访问违例；
或者循环在死的 swapchain 上空转，界面不响应。

**实测（`temp/crashmon/session-A-20261025-2232.log`，同一应用，Windows 11 / D3D12）：**

| 现场 | 存活 | 退出码 | 崩溃前最后证据 |
|---|---|---|---|
| 1 | 107 s | `0xC0000005` | 623 条 `#1009` → `Present failed 0x887A0005` → **386 ms 后 AV** |
| 3 | 47 s | `0xC0000005` | 内存 691 M 触发一遍 GC → **27 ms 后** Present 失败 → AV |
| 4 | 189 s | `0x1` + AppHangB1 | Present 连续失败 **252+172+140 次**（30 秒），`ResizeBuffers`/`GetBuffer` 同样失败 |

`0x887A0005` 是 `DXGI_ERROR_DEVICE_REMOVED`；`0x887A0001` 是
`DXGI_ERROR_INVALID_CALL`（我们自己的调用错，不是设备问题，两者不能混判）。

**修法（`vendor/d3d_glue.cc`）：**

1. **每帧闸门。** `sk_gpu_begin_frame` 开头查 `ID3D12Device::GetDeviceRemovedReason()`——
   这是本地查询，不提交任何命令，每帧一次调用的代价可忽略，但能在 Present/ResizeBuffers
   失败**之前**发现设备已丢。这两次失败之间正是旧代码撞进 Skia 的窗口期。
2. **三处失败入口统一走 lost 路径。** `Present`、`GetBuffer`、`ResizeBuffers` 的 HRESULT
   经 `d3d_hr_is_device_lost()` 判定（只认 REMOVED / RESET / DRIVER_INTERNAL_ERROR），
   命中则 `d3d_mark_lost()` 并**立刻返回**——Present 失败后不再 `Signal` 一个死队列永远
   到不了的栅栏值。非设备类失败（如 `DXGI_ERROR_INVALID_CALL`）只跳这一帧，不销毁状态。
3. **销毁用 `abandonContext()`，不是 `reset()`。** 被移除的设备无法正常释放，
   `GrDirectContext::reset()` 会回到一个已经不存在的东西上；`abandonContext()` 是 Skia
   给这种情况的唯一入口。窗口槽只清 swapchain / back buffer / 栅栏，`used`/`hwnd`/尺寸
   保留——窗口还在，重建要按同一尺寸来。
4. **重建 + 退避。** `d3d_create_swapchain()` 被抽出来，初始化和重建共用同一条路径；
   重建失败按 250 → 500 → … → **4000 ms** 退避，不在每一帧上重试 `D3D12CreateDevice`。
   重建成功、失败都打一行 stderr，失败不静默。
5. **期间跳帧。** `sk_gpu_begin_frame` 返回 `nullptr`，生成 C 侧本来就把这当作"本帧没有
   画布"跳过，不需要新的约定。

**未测（如实列）：** 修复后还没有在实机上跑通「设备被移除 → 自动重建 → 画面恢复」的
完整链路——复现需要真实的显存压力或 TDR，而它的**诱因**本身仍然没有证实（现场 3 是
691 M 时发生，现场 4 到 1244 M；显存压力、TDR、驱动三者都未排除）。能确定的是：
设备丢失后进程不再访问失效资源。

### 3.14 `printf("%s", NULL)` 直接杀进程：ucrt 的无效参数走 `__fastfail`（阶段二百七十八）

**这是 Windows 独有的致死路径**，POSIX 上多半只是打印 `(null)`：ucrt 把 `%s` 收到空指针
当作 invalid parameter，回调默认处理器 `_invalid_parameter` → `__fastfail` → 进程以
**`0xC0000409`** 退出，没有异常、没有 dump（除非先 `SetErrorMode(0)`，见崩溃取证链）。

而 ES3 的 `ToString(null)` 是文本 `"null"`，所以这不只是"没打印对"，是**语义正确性**
顺带保住了进程。实测（`temp/crashmon/session-A-20261025-2232.log` 现场 2）：388 条抛出的
`#1009` 之后进程以 `0xC0000409` 退出，日志里一行 D3D 报错都没有 —— 死因不是渲染。

**任何可能为空指针的 C 字符串都不能直接递给 `%s`。** 覆盖清单（全部已修）：

| 生产点 | 为什么会空 | 处理 |
|---|---|---|
| `as_v_str_val` tag 3 | 手工构造的 boxed String 可以是 tag 3 + 空 ptr | 返回 `"null"` |
| `as_obj_to_str` proxy 分支 | 代理的 `callProperty("toString")` 返回 null | 同上 |
| `as_obj_to_str` toString 分支 | 用户 `toString():String { return null; }` | 同上 |
| `emitTrace` 的每个 `%s` 分支 | 静态 `String` 槽可以真的持有 C `NULL` | 生成侧统一包 `as_str_or_null(...)` |
| 未捕获错误打印 | 异常对象的 `message` 槽可以是 null | 同上 |

`as_str_or_null(const char* s)` 就是 `s != NULL ? s : "null"`，代价是一次比较。
`trace` 不在热路径上，但 `as_v_str_val` 在（字符串拼接、比较都会经过它），所以那里是
就地判空、不额外包一层函数。

**定位用构建开关 `ASC_NULL_TRACE=1`。** 打开后 `as_req_obj`（空接收者守卫）变成宏，
每次调用带上 `__FILE__`/`__LINE__`，`#1009` 的消息末尾追加 `[<生成的 C 文件>:<行>]`：

```
Uncaught exception: Error #1009: Cannot access a property or method of a null object reference. [Main.exe.c:52806]
```

生成 C 的那一行就是**哪个类的哪个成员访问**。这是把一个 623 条的匿名风暴变成一条可定位
记录的唯一办法。**默认关闭**：它在程序里最热的守卫（每一次成员访问）上多传两个实参，
每一处调用点都会变长，是诊断构建而不是发布构建。

```jsonc
// 构建清单里加一项即可（命令行没有 -D，宏统一走清单）：
{ "defines": ["ASC_NULL_TRACE=1"] }
```

**已验证：** `examples/null-string.as`（5 条 NULL 路径全部打印 `null`、进程存活）与
`temp/crashfix/uncaught-storm.as`（50 次抛错 → 4 行报告，计数合计恰好 50）。
Windows 实机上的 `0xC0000409` 本身由第一轮崩溃日志证实，修复后的第二次复现尚未跑。

### 3.15 分配失败必须抛可捕获的 `Error #1000`，不能把 NULL 存进结构再解引用（阶段二百七十九）

上一节的三处修复落地、应用重编之后，崩溃**没有消失**，只是换了一个稳定的样子：两次运行
分别在 98.2 s 与 92.1 s 以 `0xC0000005` 退出，退出码相同、存活时间相近。这次有 WER 全量
dump，现场是同一个偏移、同样的参数：

```
EXCEPTION  code 0xc0000005  fault TalkMED Meeting.exe+0x699e
params 0x1, 0xc                      <- 写（1），地址 0xc
regs    eax=0x0  esi=0x5fd08ef0  edi=0x384000
```

反汇编该偏移（image base `0x400000`）：

```asm
406994: 8b 46 04    movl 0x4(%esi),%eax     ; eax = seg->base
40699e: 89 78 0c    movl %edi,0xc(%eax)     ; eax == 0 -> 写 0xc，正是 params
```

`esi` 是一个 `gc_seg`，`0x4(%esi)` 就是它的 `base`；`edi` 是
`seg_size - sizeof(gc_header)`。对应源码只有一处：

```c
gc_seg* s = (gc_seg*)malloc(sizeof(gc_seg));
s->base = (char*)malloc(seg_size);            // ← 这里返回了 NULL
...
gc_header* fresh = (gc_header*)s->base;
fresh->size = seg_size - sizeof(gc_header);   // ← 写 null+0xc，进程当场死
```

所以**第一轮把 `0xC0000005` 归给 D3D 是错的**：那次 `Present failed 0x887A0005` 只是同一
时刻内存压力的伴生现象，真正的死因是分配器拿到 NULL 之后照常往下写。dump 是唯一能分清
这两件事的证据 —— 第一轮没有 dump，日志里能看到的最后一句话是错的线索。

**为什么 32 位容易撞上。** 同一段里的内存采样从 208 MB 冲到 1000 MB（线程 141 个）、再回落
到 495 MB，紧接着就崩。崩溃时的请求是 `0x384010` 字节（3.6 MB，一张 950×950 的
`BitmapData`）与 `0x7e9010`（8.3 MB）。32 位进程的用户态地址空间上限 2 GB，已加载的
DLL、线程栈、GC 段碎片都在抢同一块地方 —— **先耗尽的是地址空间，不是物理内存**，
所以"还有几 GB 空闲内存"完全不影响这里 `malloc` 失败。

**AIR 的语义是抛错，不是崩。** [avmplus `core/ErrorConstants.h`](https://github.com/adobe/avmplus/blob/master/core/ErrorConstants.h)
里 `kOutOfMemoryError = 1000`，[`ErrorConstants.cpp`](https://github.com/adobe/avmplus/blob/master/core/ErrorConstants.cpp)
给出四语言的文案（en `"The system is out of memory."` / zh `"系统内存不足。"`）。这是一个
**普通 `Error`，ActionScript 可以 catch**，与 `#1009` 同类，而不是中止进程。

现在五处分配点全部判空，失败时：

1. **先尝试一次 stop-the-world 回收**（`gc_collect()`）再重试一次。理由很具体：空闲链表里
   可能有大量字节却没有**一个**足够大的连续块，而一次 sweep 正好把前者变成后者。重入由
   `gc_in_gc` 挡住 —— `gc_collect` 自己会分配（`gc_grey_push` 要长栈），不挡就是无限递归。
2. 仍然失败 → 打印一行可判断的诊断，然后 `as_throw(Error #1000)`：

```
[as3-aot] out of memory: malloc failed for 8388632 bytes (gc heap 0.1 MB in 1 segments, 0.1 MB free, arena 0.0 MB)
```

这行的三个数字是用来区分"地址空间没了"和"空闲链表被切碎"的 —— 两者的修法完全不同，
没有数字就只剩猜。

| 位置 | 旧行为 | 现在 |
|---|---|---|
| `gc_alloc` 新段（`gc_seg` + `base`） | 存 NULL，下一行写崩 | 判空 + 回收重试 + `#1000` |
| `as_alloc` 超大单块（`malloc(n)`） | 同上 | 判空 + `#1000` |
| `as_alloc` 4 MiB arena 段（`as_arena_seg` + `buf`） | 同上 | 同上 |
| `gc_seg_range_add` 的 `realloc` | 失败即丢原表指针，后续查表读 NULL | 走临时变量，失败 `#1000` |
| `gc_grey_push` 的 `realloc` | 同上 | 同上 |

**可复现性。** 真实的 32 位耗尽在 64 位 CI 上造不出来，而"只在那台崩过的机器上能跑"的测试
不是回归测试。所以有一个**只在段分配路径上读一次**的开关：`ASC_FORCE_OOM_MIN=<字节>` 让每个
≥ 该值的段分配必然失败（重试也一样，否则只能测到重试成功）。热路径零成本 —— 它只在需要
新段的极少数时刻才 `getenv` 一次。

**已验证：** `examples/oom-error.as`（配合 `ASC_FORCE_OOM_MIN=4194304`，请求 8 MB）打印
`caught #1000: Error #1000: The system is out of memory.` 后进程存活；未捕获形态打印
`Uncaught exception: Error #1000: ...` 并以 1 退出。`test/unit/crash-hardening.ts` 第 4 组
7 条源级钉守住"没有哪个 `malloc`/`realloc` 结果可以不经判空落地"。

**未验证：** 真机上"地址空间真的没了 → 抛 `#1000` → 应用 catch 后继续运行"这一整条业务
链路，仍要按第一轮那四个现场复现一次才作数。

### 3.16 C++ 侧的同一面墙：`operator new` 失败必须是 `Error #1000`，不能是 `std::terminate`（阶段二百八十）

§3.15 那五处判空落地、应用重编之后，崩溃**又换了一次形态** —— 这次连 `0xC0000005` 都不是：

```
exit code=0xC0000409 (3221226505)   lifetime=193.8 s
WER: BEX   P7=014bbab0   P8=c0000409   P9=00000007
```

`0xC0000409`（`STATUS_STACK_BUFFER_OVERRUN`）是 Windows 上所有 `__fastfail(code)` 共用的退出
码，`P9=7` 即 `FAST_FAIL_FATAL_APP_EXIT`（`abort()`）。dump 的调用栈（`lld-link /map` 按最近
符号解析，工具在 `temp/crashfix/`）：

```
_abort+0x29
  <- _terminate+0x3b
  <- __scrt_unhandled_exception_filter@4
  <- __except_handler4
  <- __CxxThrowException@8+0x67
  <- _Xbad_alloc@std@@YAXXZ+0x1c
  <- __TI2?AVbad_alloc@std@@
  <- SkData::MakeUninitialized+0x1b
  <- LogFontTypeface::onOpenStream+0x193      (fontmgr_win_gdi)
  <- HomeView_updateLineView+0x180
```

即：**Skia 的一次分配失败抛了 `std::bad_alloc`，生成的 C 里没有任何人能 catch 一个 C++ 异常，
它一路走到 `std::terminate`，而 Windows 的 terminate 就是 `abort()`。** 注意
`__CxxThrowException` 与 `bad_alloc` 的 type descriptor 都还在栈上 —— `terminate` 是从
"找 handler"那一步调用的，栈帧根本没被展开，这与"某个 handler 自己又崩了"完全是两回事。

为什么这不该是崩溃：同一个位置上 AIR 抛的是 `Error #1000`（§3.15）。C++ 分配失败与 C 分配
失败在 AS3 层面是**同一件事**，没有理由一条可 catch、一条杀进程。

**落点选在 `vendor/skia_glue.cc`。** 它是整个程序里唯一链进 C++ 的地方（生成的 C 是纯 C），
全局 `operator new` 覆盖放这里不会被第二处定义撞上：

- `operator new` / `new[]` 走 `sk_cxx_alloc`：`malloc` 成功即返回；失败先问运行时钩子。
  钩子回 1 = 刚做过一次回收，**重试**；钩子不返回 = 它已经抛了 `Error #1000`。
- `delete` / `delete[]` 配 `free`（必须是同一对，混用即 UB）。
- 钩子由运行时经 `sk_set_oom_hook` 装进来，`main` 开头 `as_oom_hook_install()` —— 位置在
  `GC_NOTE_STACK_BASE()` 之后、任何 AS3 代码之前。
- 没装钩子时（纯 C++ 链接，或 main 之前的分配）先打一行说明再 `abort()`：那里没有 AS3 可抛，
  保持平台原样比假装有语义更诚实。

**限流与回收。** 钩子最多每 250 ms 做一次 `gc_collect()` 就回答"重试"：刚回收完仍然失败，
说明没释放出可用的块，再答"重试"就是在 `operator new` 里自旋。过了窗口就升级为 `#1000`。
诊断行与 §3.15 同形，只多一个 `C++`：

```
[as3-aot] out of memory: C++ operator new failed for 16 bytes (gc heap 0.1 MB in 1 segments, 0.1 MB free, arena 0.0 MB)
```

**边界（如实）：** 只替换普通 `new`/`new[]`。C++17 的过对齐版本
`operator new(size, align_val_t)` 与 nothrow 形态仍来自 CRT —— 这套链接里没有对齐超过
`__STDCPP_DEFAULT_NEW_ALIGNMENT__` 的堆分配类型，而 nothrow new 在 CRT 里也从不返回空
（失败即抛）。

**已验证：**

- 32 位合成探针（`temp/crashfix/new_override_probe.cc`）：`/MT` 静态 CRT 下自定义全局
  `operator new` **不与 `libcpmt` 冲突**，分配失败时不抛、直接进钩子。
- `examples/oom-cxx.as`（`ASC_FORCE_CXX_OOM=1`）→ `caught #1000: Error #1000: The system is
  out of memory.` 后 `still running`，退出 0。
- **真实应用**（`bin-aot/TalkMED Meeting.exe`，32 位）：带 `ASC_FORCE_CXX_OOM=1` 启动，第一条
  C++ 分配（12 字节）被拒 → `[as3-aot] out of memory: C++ operator new failed for 12 bytes`
  → `Uncaught exception: Error #1000: The system is out of memory.`。这条路径在修复前就是
  `0xC0000409`。

**未验证：** 真实 32 位耗尽下这一次崩溃是否就此消失 —— 仍要按原现场再跑一轮（入会 → 共享
屏幕选择器 → 删文件/滚列表 → 翻到 38/43 页 → 长留 30 分钟）。**这条修复保证的是"耗尽时抛
可捕获的错"，不是"不再耗尽"**：1000 MB 的峰值本身没动。

### 3.17 烘焙缓存不认「换了一张 BitmapData」：指纹少了一个实例号（阶段二百八十一）

真机症状（TalkMED 会议客户端，32 位 AOT）：中间那块幻灯片预览在**某些分辨率**下被自动烘焙
之后，翻页就再也不变；把窗口恢复成「烘焙前那个尺寸」，画面才更新。

根因在 `as_render_fp` 的 Bitmap 分支 —— 它只哈希了两个**按构造就相同**的量：

```c
if (bd != NULL) { h = as_fp_ptr(h, bd->image); h = as_fp_u32(h, bd->_px_ver); }
```

应用里每一页幻灯片都是 `cn.edoctor.utils.ImageLoader` 造的：`new BitmapData(w, h, true, 0)`
之后 `draw(loader)` 一次。于是**每一页**都是 `image == NULL` + `_px_ver == 1` —— 把
`bitmap.bitmapData` 换成另一页，不改变任何一个哈希输入，祖宗的烘焙永不过期，画面停在
烘焙那一刻那一页。

「只有 resize 才能让它动」不是另一个 bug：`as_render_cached` 命中缓存要求 `_cache_w/_cache_h`
等于目标表面尺寸，resize 让尺寸不匹配 ⇒ 重建一次 ⇒ 画面「对」了，随后又按新尺寸冻住；
恢复原尺寸同样只是「再一次不匹配」。所以用户看到的是「必须恢复到 cache 之前的大小」——
**尺寸从来不是失效条件，它只是恰好能触发一次重建。**

修法：`BitmapData` 带一个单调实例号。`struct BitmapData` 新增 `unsigned int _uid;`，
`BitmapData_ctor` 里 `o->_uid = ++as_bd_uid_next;`，指纹一起哈希。**地址做不到这件事** ——
回收器会把同一个地址发给下一次分配。同源的第二处缺陷：显式 `cacheAsBitmap = true` 的缓存
只由 setter 失效，内容变化不重建（AIR 是自动失效），现在与自动烘焙走同一条判据：

```c
if (o->_auto_baked || o->_cache_flag) { o->_auto_baked = 0; o->_cache_valid = 0; }
```

**已验证**（`examples/bake-bitmap-swap.as`，`--manifest examples/bake-bitmap-swap.build.json`）。
A/B 实测：把上面两处回退后重编，示例**红**，且报的正是真机症状 ——

```
Uncaught exception: FAIL: swapping bitmapData must invalidate the ancestor's bake:
probe reads 0xff0000, want the new bitmap (0xff00)
```

修复后 4 条断言全过：换图 ⇒ 一帧内变色；再静止几帧重烘焙 ⇒ 仍是新图（不是「暂时对」）；
换回去同样变；显式 `cacheAsBitmap` 内容一变即过期。结构钉在 `test/unit/render.ts`
（`scrollrectbake` 组，9 条）。

**未验证**：真机 32 位 exe 上的症状是否就此消失 —— 要重编客户端再走一遍「翻页 + 改窗口
尺寸」。**这一处修的是失效判据，一个字都没动内存峰值。**

### 3.18 「请求超时」可能根本没在传输：池是 4 个固定 worker，队列深度对 AS3 不可见（阶段二百八十一）

症状：网络请求全部表现为「UI 卡一下，然后失败」，日志里是应用自己的 `请求超时:https://…`。

事实（代码可查 + 实测）：Windows 自阶段二百三十起是真 worker 池（`_beginthreadex` ×
`AS_ASYNC_WORKERS`），HTTP 走 libcurl，完成的 job 在帧边界 `as_async_tick` 派发。
**池大小 4，领取先来先得，没有优先级。** 于是应用一次预取 43 页幻灯片时，排在第 5 位的请求
要等前面 4 个传输**结束**才「开始」；应用自己的 25 s `setTimeout` 到点就报「超时」，而那个
传输可能一次都没 start。AS3 侧看不到这件事（`URLLoader` 不会被告知「你还在排队」），所以
只能由运行时打出来：

```
ASC_NET_TRACE=1
[as3-aot] net start kind=1 queued=6 temp/slide-38.png    ← 领取时的队列深度
[as3-aot] net done  kind=1 ms=812.3 err=0 len=184320 temp/slide-38.png
[as3-aot] net fire  kind=1 lag=17.1 temp/slide-38.png    ← 帧边界派发延迟
```

- `net start` 的 `queued=` 是「排队造成的延迟」与「传输本身慢」的分界线：`queued` 大 ⇒ 池不够
  用或预取过猛；`ms` 大 ⇒ 传输慢；`lag` 大 ⇒ 主线程在忙（帧边界来晚了），与网络无关。
- `AS_ASYNC_WORKERS` 现在是**构建期旋钮**（`-D AS_ASYNC_WORKERS=8`，构建清单的 `defines` 即可），
  缺省仍是 4 —— 对齐 AIR 的观感，也不把开发机压满。这些 job 是纯 I/O 等待，调大是安全的；
  但**要不要调大是应用的决定**：它最清楚哪些请求「先要」。

**如实报明两件事：**

1. 崩溃前的 `threads=137` **不是**这 4 个 worker 造成的。我们的池固定 4 个、不存在「每次请求
   新建线程」（`as_async_start_workers` 只在 `main` 之后跑一次）。其余部分来自链进来的第三方
   SDK（日志尾部满是 `ANEQcloudRTC:sendCustomVideoDataByteFrame`，即 Agora RTC），
   **没有逐个枚举**——要坐实得抓 `!threads` / ETW。把它当「线程用光」是误判。
2. UI「卡住」的另一半与池无关：见 §3.17，画面本身已经冻住了。

### 3.19 `BitmapData.draw` 也是一条渲染路径：不刷新指纹 ⇒ 烘焙永不失效（阶段二百八十二）

§3.17 修好「指纹不认换图」之后，真机上**仍然**翻页不换图。第二轮定位到另一处，而且是同一类
缺口的两半之一。

渲染有**两条入口**：窗口合成 pass 与 `Stage.render`（截图钩子），两者都在画之前调用
`as_render_fp(root)`。而 `BitmapData.draw` 直接

```c
as_skia_canvas_scale(canvas, rs, rs);
as_render_object(canvas, sdo);
```

就画了，**一次指纹都不算**。而「让烘焙过期」这件事**只有那次遍历会做**：`_auto_fp`/`_auto_still`
只有它写，`_auto_baked`/`_cache_valid` 只有它清，自动烘焙也只有它置位。于是凡是**只经由 draw
进入渲染**的子树：

- 自动烘焙永远不启动 —— 这一半恰好把问题掩盖了；
- 显式 `cacheAsBitmap`（`_cache_flag`）照烘不误，而它唯一的失效来源是 setter ⇒ 第一次 draw
  烘出来的那张图被**无限重放**。

应用里正是这个形状（`FilePreviewView.drawTimeEvent()`，10 fps 的 `Timer`）：

```as3
pBitmapData.draw(skinView.view, matrix, null, BlendMode.NORMAL, null, true);
previewPpt.Render(pBitmapData);       // presenter 屏幕上那块大图就是它
```

而 `skinView.view` 是 `com.vsdevelop.proxy.ViewControl`，构造即 `cacheAsBitmapAndMatrix()`
⇒ `cacheAsBitmap = true`。它烘一次，之后翻多少页都是第一张，除非 `pw/ph` 变化 —— 正是用户说的
「必须恢复 cache 之前的窗口大小」。

修法：`BitmapData_draw` 把源对象交给 `as_render_object` **之前**先 `as_render_fp(sdo)`，且
**必须放在源变换归零之前**。draw 为了让「源自身的 scale 不参与」会临时把 `sdo` 的
x/y/rotation/scale 置零；指纹包含这些字段，若在归零之后调用，两条路径会永远算出不同的哈希、
每帧互相踢掉对方的烘焙。

```c
DisplayObject* sdo = (DisplayObject*)src;
as_render_fp(sdo);                    /* 阶段二百八十二 */
sdo->x = 0.0; sdo->y = 0.0; ...
ASC_draw_path = 1; as_render_object(canvas, sdo); ASC_draw_path = 0;
```

**已验证**（`examples/bake-draw-cache.as`，`--manifest examples/bake-draw-cache.build.json`）。
A/B 实测：去掉 `as_render_fp(sdo)` 后重编，示例**红** ——

```
Uncaught exception: FAIL: BitmapData.draw must re-render a cacheAsBitmap subtree
after its content changed: reads 0xff0000, want 0xff00 (frozen = the draw path
never refreshes the fingerprint)
```

修复后四条断言全过：离屏 + 显式 `cacheAsBitmap` 换图即变、离屏自动烘焙换图即变、显示列表
上的老路径不回归。结构钉在 `test/unit/render.ts`（`scrollrectbake` 组，14 条）。

诊断：`ASC_BAKE_TRACE=1` 新增 `bake_drop` 行，`draw=` 说明这次失效来自哪条路径 ——

```
t=8123 bake_drop o=0x1f2a3b40 w=1280 h=720 draw=1
```

`draw=1` = 10 fps 的 `BitmapData.draw`，`draw=0` = 窗口合成 pass。翻页时**一条 `bake_drop` 都
没有**，说明那个对象所在的子树压根没被指纹遍历覆盖，回到本节开头的两条入口去查。

**未验证**：真机 32 位 exe 上「翻页不换图」是否就此消失 —— 要重编客户端再翻一遍。
**这一处仍然一个字都没动内存峰值。**

### 3.20 GC 回收对象时不归还它持有的 C++ 资源：每页漏 8.3 MB，翻到第 39 页地址空间见底（阶段二百八十三）

§3.17 / §3.19 之后，中间页翻页正常了，真机只剩**最后一页**（这一副 pptx 的第 39 页）不换图。
第三轮定位到一个与「换图」正交、但同样只在真机上才撞得到的形状：**内存**。

日志里的直接证据（`temp/crashmon/latest.log`，同一次运行）：

```
out of memory: malloc failed for 8294416 bytes (gc heap 115.2 MB, 181 segments)
sample ... responding=False ... 1149 MB
```

8294416 = 1920 x 1080 x 4（再对齐到段尺寸）—— 正好是**下一页的像素缓冲**。也就是说：进程把
地址空间用光了，下一页的 `BitmapData` 分配在 `Loader` 的 `COMPLETE` 处理器里抛 `Error #1000`，
于是图片永远不落地，画面停在上一页。用户看到的「翻到最后一页就不行了」是**第 39 页这次分配失败**，
不是烘焙又冻住了。

为什么 39 页能吃掉 300+ MB：渲染路径会给 `BitmapData` 缓存一个 SkImage 视图（`as_bmd_live_image`
→ `_live_image`，全尺寸 ARGB）。SkImage 是 **malloc/C++ 内存**，不在 GC 堆里，代码里它只在
`dispose()` 或换图时被 `as_skia_image_delete`。而应用每页的形状是：

```as3
var bd:BitmapData = new BitmapData(w, h, true, 0);   // ImageLoader
bd.draw(loader);
bitmap.bitmapData = bd;                               // 上一张直接丢掉，从不 dispose
```

对象被丢弃后 GC 只回收 GC 块，对那张 8.3 MB 的图**一无所知** ⇒ 每页漏一张。自动烘焙的表面快照
（`DisplayObject._cache_image`，1280x720 ≈ 3.7 MB）是同一类对象：重建时旧的会删，最后一个随对象
一起漏。

修法是给清扫加一个终结器：**即将被回收的（白色）块按定义已不可达**，这正是运行 finalizer 的条件。

```c
/* runtime.ts: 登记表按「持有者地址」索引，释放即摘除，从不反解指针 */
static void as_final_register(void* owner, void* res);
static void as_final_release(void* owner, void* res);   /* 重建/dispose 前先摘 */
static void as_final_on_free(void* owner);              /* 清扫时按地址释放 */

/* gc_sweep_step */
if (h->color == GC_WHITE) {
    as_final_on_free((char*)h + sizeof(gc_header));   /* 载荷地址，即登记用的那个 */
    ...
}
```

登记/摘除点一共六处，覆盖「一个 BitmapData 得到一张图」的所有路径：`as_bmd_live_image`（活像素
视图，重建时先 release 再 delete）、`dispose()`（两处 release）、`Loader` 的 `COMPLETE` 解码、
`BitmapData.loadFile`、SWC/`[Embed]` 的 `adoptEncoded`，以及烘焙快照（`as_render_cached` 重建、
`cacheAsBitmap = false`）。**删之前必须先摘**：漏摘 = 二次 `SkImage` 释放 = 崩溃，不是泄漏。

**已验证**（`examples/gc-image-free.as`，`--manifest examples/gc-image-free.build.json`，
39 页 1920x1080 全部「换掉不 dispose」）。同一份产物上 A/B：

```
ASC_NO_FINAL=1    Uncaught exception: FAIL: the dropped pages' SkImages were released
                  (RSS +341 MB over 39 pages; ...)          <- 复现原缺陷
（正常）           gc-image-free: p0=25030656 p1=66887680 ...  <- +42 MB，四条断言全过
```

第二条断言钉的是**正确性**：还活着的那张 `BitmapData` 在收集之后必须仍能画出原色（终结器错放
活对象的图 ⇒ 读到垃圾或崩）。结构钉在 `test/unit/render.ts` 的 `ImageFinalizer` 组（16 条：
清扫侧调用点与载荷地址、四处「先摘后删」、六个登记点、烘焙快照、`ASC_NO_FINAL` 开关）。

诊断：`ASC_NO_FINAL=1` 关掉终结器即可在真机上把泄漏开/关，不必换产物。

**未验证**：真机 32 位 exe 上「第 39 页不换图」是否就此消失（要重编客户端再翻一遍）。
**也没解决**峰值本身：README 提到的 ~1000 MB 里，本节只交代了「每页 8.3 MB 的 SkImage」这一条
确定性来源；arena/malloc 侧（闭包 env、`as_vector`、字节缓冲以外的散落分配）仍未纳入 GC，量级
未测。今天能说的是：**每翻一页的确定性增长已经去掉**。

### 3.21 hover 提示只在个别位置出现：把「指针有没有落到它身上」变成日志（阶段二百八十五）

现象（真机）：`cn.edoctor.controls.ToolTips` 注册的提示文本，只有会议头部那个按钮会弹出，
其它按钮（翻页箭头、清晰度、设置页说明……）一个都不出现，而且**先弹出一个之后别处就再也不弹**。

**机制本身已排除**（`temp/tip2w/`、`temp/tipexact/`）：把应用里那份 `ToolTips.as` 原样拷出来，
在 `new Stage()` 与真实副窗口 `NativeWindow` 的 stage 上各注册三个 owner，用
`Stage.dispatchMouse` 驱动 —— `MOUSE_OVER → addChild(tip) → ADDED_TO_STAGE → MOUSE_MOVE 定位
→ visible=true` 全部走通，再用 `BitmapData.draw` 读像素确认提示框**真的被画出来**（深色背景 +
owner 上方的落点），移开再回来仍能弹。所以问题不在「副窗口里的 tooltip 机制」。

剩下两种可能都只能靠**运行期**证据分开：① 指针根本没落到那个 owner 上（被遮挡、被祖先的
`mouseEnabled=false` 吸收、命中测试与绘制不一致）；② 落到了、`Create` 也跑了，但 tip 没被加到
stage 上（或加了却停在 `visible=false`）。阶段二百八十五在 `ASC_MOUSE_TRACE` 下补了三类打印：

| 打印 | 判读 |
|---|---|
| `hover <prev> -> <next> \| over=N move=N out=N` | 悬停目标发生变化。`next` 是新落点的类名；`over=0` = 这个对象上**没有任何 `mouseOver` 监听**（应用没在这里注册 tip）；`move=0` = tip 定位所依赖的 `mouseMove` 也没人听 |
| `stage + <class> (n=N)` | 有对象被加到 stage 上。`stage + MyTip` 出现 = tip 确实被加上了（`n` 是加上之后的子件数） |
| `stage - <class> (n=N)` | 从 stage 摘掉（`n` 是摘掉之后的子件数） |

用法（`ASC_MOUSE_TRACE=2` 会同时给出命中对象 `pick=` 与祖先链 `chain[n] … me/mc/vis`；
全部只需环境变量，不必重编）：

```
set ASC_MOUSE_TRACE=2
"TalkMED Meeting.exe" 2> mouse-trace.txt
```

判读顺序：`mouse mouseMove … hit=<类>` 说明指针事件进了这个窗口 → `hover … over=N` 是否落在
owner 那个类上 → `stage + MyTip` 是否紧跟着出现。三者缺哪一条，问题就归到哪一侧（命中测试 /
应用没注册 / tip 没加上）。`chain[n] … me=0` 是被祖先吸收的典型形状，`pick` 与 `content`
不同则是「有东西不可见地盖在上面」。

**未验证**：本节只新增诊断，没有改动任何行为；上述三问的真机答案要等一份带 trace 的运行日志。

### 3.22 窗口装饰量是**物理像素**、`bounds` 是**逻辑点**：150% 屏上每个窗口少 6×17 点（阶段二百八十六）

现象（真机截图）：分享屏幕窗口底部那一排（刷新 / 采集系统声音开关 / 开始共享）被**横切一刀**，
切线以下是黑的，用户报「这下面的按钮每一个都不能用」。

**根因**：`vendor/window_glue.cc` 的 `sk_measure_borders()` 把 `SDL_GetWindowBordersSize()` 的结果
**原样**存进 `b_top/b_left/b_bottom/b_right`，而该 API 在 Windows 上回答的是**物理像素**；读它的六处
全是**逻辑点**（`bounds` 是 AIR 的外框矩形、`NativeWindow.width/height`、`globalToScreen`、
`SDL_SetWindowPosition/Size`、`startMove`、`minSize/maxSize`）。150% 屏上于是把 22×56 **物理**像素
当成点从一个 614×436 **点**的外框里减掉，客户区成了 **592×380**；按 `adl` 实测的装饰量（左右各 8、上 31）
**推算**应为 **598×397**（这个 2 点残差本轮没在 `adl` 上逐项复核，见本节末尾）——
每个窗口凭空少 6×17 点。

分享窗口的 skin 是固定 **600×400**，所以少掉的那 20 点直接砍在底部按钮条上：

| | stage | 底部条 `y=363..391` | `refbtn` `y=378..411` |
|---|---|---|---|
| 修前 | 592×380 | 380 以下 11 点既不画也点不到 | 33 点里只有 **2 点** 在 stage 内 |
| 修后 | **600×399** | 整条在 stage 内 | 21 点可点 |

**复现与验收**（`temp/shwin/Metrics.as` + `measure.ps1`）：用应用的原样数字（`600+14 × 400+36`、
`NO_SCALE`、`TOP_LEFT`、`systemChrome=STANDARD`、不可 resize/max/min）开副窗口，装**真**
`skin.swc` 的 `desktopshareskin`，`PrintWindow` 截图与真鼠标（`SetCursorPos` + `mouse_event`）点击：
修前那条被横切（与用户截图一致），修后整条完整，且 `(38,394)`→`refbtn`、`(532,377)`→
`startsharebtn`、`(191,379)`→`is_system_audio`（帧 1→2）全部命中。

**修法**：在 `b_*` 被写入之前**归一一次** —— `b / sk_window_backing_scale(win)`（1.5 → 22/1.5=15、
56/1.5=37）。刻意不在读取端逐个换算：六个消费点里只要有一处写成另一种单位就会重新漂，
而「只在一处归一」是可断言的（`unit: platform` 两条：归一存在、别处不再除）。

**边界**：macOS 走的是 `NSWindow` frame/content 矩形（本来就在点空间），`#if __APPLE__` 分支提前
`return`，不经过这段；100% 缩放下 `bs == 1.0` 也不经过。跨显示器时装饰量会随 DPI 变，本节只修了
单位，**没有**处理「窗口被拖到另一块 DPI 的屏之后重新量装饰」——那条仍未取证。
另外，修后 stage 是 **600×399**，比按 `adl` 装饰量**推算**的 598×397 多 **2 点**（= `SDL_GetWindowBordersSize`
与 AIR 量装饰的口径/取整差），**未在 `adl` 上逐项对齐**——不要把它当结论。

### 3.23 路径编码：UTF-8 → UTF-16 的**单一 seam**（阶段三百七十七）

AS3 字符串在本运行时里**始终是 UTF-8**；而 Win32 的路径接口有 A/W 两套，A 接口按**当前 ANSI 代码页**
（本机 CP936）解释字节。直接把 UTF-8 字节喂给 A 接口，等于按错误的码页解码同一个字节串——CJK 路径
必然错，ASCII 路径碰巧对。这不是某个成员的偶发 bug，而是**整个路径层**的口径错配，症状还很安静：

- `File.createDirectory()` 建出的是**乱码目录名**（实测 `asc-璺緞娴嬭瘯-涓枃`，即 UTF-8 字节被当 CP936 解码）；
- `FileStream.open()` 打开 CJK 路径 ⇒ **Error #2038**（文件确实不存在——在另一个名字下）；
- `File.getDirectoryListing()`、`moveTo`/`copyTo`、回收站、`cacheDirectory`、`applicationStorageDirectory`
  全部继承同一错误，只是报错位置不同。

**修法（单一 seam，不做逐点判断）**：`RUNTIME_PREAMBLE` 增加一层 `as_p_*`，路径参数的唯一形状是 UTF-8，
进入 Win32 前用 `as_p_wide()`（`MultiByteToWideChar(CP_UTF8, ...)`）转一次，出来用 `as_p_utf8()` 回转。
覆盖：`as_p_fopen/stat/remove/rename/mkdir/rmdir/attr/attrs_ex/delete_file/remove_dir/create_dir/copy_file/`
`move_file/touch_new`，以及一个**目录游标** `as_p_dir_new/open/next/close`（Windows：`FindFirstFileW` +
`FindNextFileW` 并把每个名字转成 UTF-8；POSIX：`DIR*` 原样返回）。游标顺手清掉重复：五个目录遍历点
（递归删除、递归复制、同步列举、`AS_JOB_DIR` 异步列举、`File.getDirectoryListing`）此前各写一份
`FindFirstFileA`/`opendir` 分支，改成共用后**平台分支只剩游标内部一处**。

非路径的环境/系统信息同样不能走 CRT 的 ANSI 副本：`as_home_dir`（`USERPROFILE`）、`as_app_storage_dir`
（`APPDATA`）改 `GetEnvironmentVariableW` + CP_UTF8 转换，`as_app_dir` 改 `GetModuleFileNameW`，
`as_open_external` 改 `ShellExecuteW`，`as_file_temp_dir` 改 `GetTempPathW`，`spaceAvailable` 改
`GetVolumePathNameW`/`GetDiskFreeSpaceExW`，回收站的 `SHFileOperationW` 转换从 CP_ACP 改成 **CP_UTF8**
（原注释「其他调用都是 ANSI」随本次迁移失效）。

四个**必须逐条守住**的陷阱（都是这次改出来的真错，不是假想）：

1. `_wstat` 在 MSVC 里映射到 `_wstat64i32`，结构与 `struct stat` **不同**，不能直接传 `&st`；
   `as_p_stat` 用一个 `struct _stat64i32` 中转再赋值（`st_mode`/`st_size`/`st_mtime` 三个字段够用）。
2. `GetLastError()` 必须在 `free(wide)` **之前**读：`as_rmdir_empty` 的「目录非空 ⇒ #3010」判定读的就是它。
3. `createTempFile` 的「创建但不覆盖」依赖 `CreateFileW(..., CREATE_NEW)` 的**原子性**；写成 stat-then-open
   会把当初避开的竞态重新引入，所以 `as_p_touch_new` 保留 `CREATE_NEW` 形态。
4. `as_mkdir_one` 的调用方期望 **0 = 成功**，而 `CreateDirectoryW` 返回 BOOL ⇒ 包装要 `? 0 : -1`。

POSIX 分支**一位未动**（`as_p_remove` 内部仍是 `remove()`，游标内部仍是 `opendir`），所以 macOS/wasm
的行为与改动之前逐字节相同；跨端差异只存在于「Windows 现在把 UTF-8 当真」这一条，而那正是修复。
`as_trash_dir` 的 Windows 分支仍是 `return NULL` 的桩（回收站走 `SHFileOperationW`，不经垃圾目录），
这是既有设计，未因本次迁移改变。

**顺带修掉的两处 MSVC 噪声**（同一批构建里暴露）：`gc_dbg_inuse_count()` 是 `size_t`，帧统计行却用 `%ld`
打印（macOS 上 `size_t` 是 `unsigned long` 所以看不出来，Windows 上是 64 位的另一个类型，宽度和值都不对）
⇒ 改 `%zu`；`RUNTIME_PREAMBLE` 顶端补 `_CRT_SECURE_NO_WARNINGS`（必须在第一个 CRT 头之前），否则
`getenv`/`_wfopen` 这类本构建**有意使用**的调用会在每个 Windows TU 里刷 `-Wdeprecated-declarations`。

**实测（本机 Windows 10 / CP936）**：`temp/wintest/winpath.as` 纯 C 构建 → 目录 `Documents\asc-路径测试-中文`
（名字正确）、写入 `文件 甲 #1.txt`（18 字节 UTF-8）读回一致、`getDirectoryListing()` 返回该名。改前同一
探针：目录名乱码、`FileStream.open` 抛 #2038。注意 `String.length` 仍是 **UTF-8 字节长度**（该名 25 字节 →
17，实测 `FILE_NAME_LEN=17`），那是独立的既有偏差（见 `flash-text.md` D-T8），与路径层无关。

**回归钉**：`test/unit/file-ops.ts`（遍历游标仍按 lstat 判链接、#3010 只在非空目录）、`test/unit/emit.ts`
（`as_path_is_dir` 仍走跟随链接的 stat；`AS_JOB_DIR` 的枚举经游标、错误仍只认 stat 失败）、
`test/unit/platform.ts`（废纸篓 CP_UTF8 + DOUBLE-NUL、`spaceAvailable` 的盘卷映射与存在性门、游标的
`L'\\'`/`NUL` 转义层数）、`test/unit/file-stream.ts`（`GetTempPathW` + UTF-8 回转）、
`test/unit/transport.ts`（`APPDATA` 取宽字符版、`SharedObject.clear` 走 `as_p_remove`）。

## 4. 运行形态（D3D12 直连，缺省）

> WGL 那份（`vendor/gl_glue.cc`，§3.1.1）与这里**同形**：也是「进程级 `GrDirectContext` + 窗口级 surface +
> 每帧 begin/flush」，只是进程级是 `wglCreateContext` + `GrGLMakeNativeInterface`、窗口级是 FBO 0、
> 每帧末是 `SwapBuffers` 而不是 fence + `Present`。下文只说 D3D12 这条（它才是缺省路径）。

`vendor/d3d_glue.cc` 与 `vendor/metal_glue.mm` **结构同形**（一帧的目标是一次性资源，只有 begin/draw/present
循环），差别只在「一次性资源」是什么：

- **进程级**（首次 GPU 窗口时建、最后一个窗口关时拆）：`IDXGIAdapter1`（枚举 + `D3D12CreateDevice` 探针选
  硬件适配器）→ `ID3D12Device` → `ID3D12CommandQueue(DIRECT)` → `GrDirectContext::MakeDirect3D`。
  `GrD3DBackendContext::fMemoryAllocator` **留空**（Skia 自建 AMD 分配器；与 Skia 自带参考一致）。
- **窗口级**（`sk_gpu_init`）：`CreateSwapChainForHwnd`（`FLIP_DISCARD` + `R8G8B8A8_UNORM`）→ 两条 back buffer
  各包成 `GrBackendRenderTarget`/`SkSurface` → `ID3D12Fence` 帧同步。
- **每帧**：`sk_gpu_begin_frame(w,h)` 处理尺寸变化（`ResizeBuffers`）与 back buffer 等待；
  `sk_gpu_flush` 先 `flush(kPresent)` **再** `submit` **再** `Present(1,0)`，然后 `Signal` 该帧的 fence 值。
  **两半都不能省**——只 flush 不 submit 会上屏**旧** back buffer。

`sk_gpu_draw_texture`（Stage3D 合成用）**已实现**：把 Stage3D 的离屏渲染目标包成
`GrBackendTexture` → `SkImages::BorrowTextureFrom` → `SkCanvas::drawImageRect`（dst-only 重载 +
`SkSamplingOptions(kLinear,kNone)`，因为 HiDPI 下源是设备尺寸而目标是逻辑尺寸）。目标必须是 `R8G8B8A8`/`BGRA8`
且非多重采样，否则**响亮拒绝**（`unsupported render target (dxgi format %d, %u samples); nothing was drawn`，只打一次）。
包装时必须 `retain()` 而不是走裸指针构造器——**这是本项目踩过的最深的一个 Skia D3D 陷阱，单独记在 §2.9**。

---

## 5. Windows 首跑核对清单（**未验证假设**逐条）

在 Windows x64 机器上，按顺序做：

1. `pwsh vendor/provision/windows.ps1 -Arch x64`（可再跑 `-Arch x86`）。**核对**：ps1 在真实
   PowerShell 下的 `SetEnv.cmd` 探测、`Invoke-CmakeBuild` 的 `-Arch` 传递、以及 `Assert-LibBitness`
   不误报（macOS 侧只做到「便携 pwsh 解析 AST 通过 + `gn format` 通过 + 补丁对真实源命中且幂等」）。
2. 编一个 `<renderMode>direct</renderMode>` 的 `--air-app` 项目。**核对**：链接期不再出现
   `m.lib`/`z.lib`/`objc`/`framework`，四个 `lib*` 归档名以 `-llibpng` 形态解析成功。
3. 首跑看 **stderr**：`d3d_glue:` 前缀的文案区分了失败点（`CreateDXGIFactory1` / 无可用适配器 /
   `D3D12CreateDevice` / `CreateCommandQueue` / `MakeDirect3D` / `CreateSwapChainForHwnd` /
   `WrapBackendRenderTarget`）。黑窗而无声 = 渲染成功但没画内容，应查 AS3 侧。
4. **手动复验拖动/缩放与高清**（这两条只能人工看，见 §2.8）：
   - 拖主窗的标题栏、拉右下角缩放：动画应**继续**（既不冻住、也不变快），`Fps` 计数条应稳在
     `Stage.frameRate` 附近；点红块开第二个 NativeWindow 后，拖主窗时**第二扇窗照常动**。
   - 在 150% 缩放的屏上：`d3d_glue:` 应打**物理**像素（本机 `1500x1020`），而 `trace(stageWidth,
     stageHeight)` 仍打**逻辑**尺寸（`1000 680`）；用 `standard` 构建（`<requestedDisplayResolution>
     standard</requestedDisplayResolution>`）时两者应**相等**且进程保持 DPI-unaware（画面被 OS 放大，
     这是 AIR 对该档的定义）。

**逐条核对结果**（2026-10-10 实机 x86+`direct` 跑通：编译 1–3、链接 10–12、运行 4/9/11 均已确认；
5–8 已开窗无错、但「撕裂/帧率/退出」需肉眼复验；**阶段一百三十二 补 13/14 已确认、15 未验收**）：

| # | 假设 | 出错时的症状 |
|---|---|---|
| 1 | ✅ `gr_cp<T>` 的 `operator&` 可用于 `IID_PPV_ARGS(&x)` | （已实机确认：glue 层编译通过） |
| 2 | ✅ `GrD3DBackendContext` 可 `= {}` 后逐字段赋值（字段名 `fAdapter`/`fDevice`/`fQueue`/`fMemoryAllocator`/`fProtectedContext`） | （已实机确认：字段名无误） |
| 3 | ✅ `GrD3DTextureResourceInfo(resource, alloc, state, format, sampleCount, levelCount, sampleQualityLevel, protected)` **8 参**构造（旧文档误作 7 参，已按 Skia 参考修正，`sampleQualityLevel=0`） | （已实机确认：编译通过） |
| 4 | ✅ `SkSurfaces::WrapBackendRenderTarget` 能包住 swapchain back buffer（stderr 打出 `window N bound to WxH R8G8B8A8 swapchain`）；`kRGBA_8888_SkColorType` 与 `R8G8B8A8_UNORM` 配对**是否偏色仍待肉眼** | 画面偏色/全黑 |
| 5 | ⚠ `flush(kPresent)` 会让 Skia 做 PRESENT→RENDER_TARGET→PRESENT 的状态转换（已开窗，无 DXGI 报错；撕裂待肉眼） | DXGI 调试层报 resource state 冲突 / 画面撕裂 |
| 6 | ⚠ `Present(1,0)`（等 vsync）与 SDL 帧循环配合不造成额外节流（帧率待肉眼） | 帧率被腰斩 |
| 7 | ⚠ fence 协议正确（`buffer_index` 在 begin/flush 之间保持不变，已连续开两窗无错；黑带待肉眼） | 偶发撕裂/黑带 |
| 8 | ⚠ 最后关窗时拆进程级 context 不会撞上仍在飞的帧（headless 跑未关窗，退出路径未覆盖） | 退出时崩溃 |
| 9 | ✅ `SDL_GetWindowWMInfo` 给出 `SDL_SYSWM_WINDOWS` 与有效 HWND（SDL2 默认 win32 video driver，已成功绑窗） | `sk_attach_d3d` 响亮拒绝、窗口无 GPU |
| 10 | ✅ `clang --target=i686-pc-windows-msvc` 与 `clang-cl` 产的 `.lib` 互链成立（40+ 个 .lib 链接通过） | 链接期大量未解析符号 |
| 11 | ✅ `skia_use_direct3d=true` 的 gn 参数集与 `d3d12allocator` 产出一致（链接通过，`d3d12allocator.lib` 在线） | 链接期缺 `d3d12allocator.lib` |
| 12 | ✅ x86 的 `Repair-SkiaX86Toolchain` 补丁在真实 `BUILD.gn` 上幂等命中（已实机产出 x86 .lib 并链接） | gn 报 `clang_win` 未生效／x86 用 cl.exe 编出 ARM64 |
| 13 | ✅ **Stage3D 在 D3D12 上真的上屏**（阶段一百三十二）：`examples/shmup-stage3d` 跑到 **281 帧 / 5 s**（~56 fps）、零 PSO/合成错误，`ASC_GPU_DUMP` 导出的 **presented back buffer（1500x900 BMP，4,050,054 B）** 里能看到 demo 的 Stage3D 精灵 | Stage3D 层为空／渐变黑／无精灵（合成未落地） |
| 14 | ✅ 队列共享生效：`stage3d_d3d:` 打 `context 1000x600 ready (Direct3D 12)` 且**没有**「no shared D3D12 device」类的响亮告警 | 出现响亮告警 ⇒ Stage3D 自建设备、像素到不了窗口（黑屏但无错） |
| 15 | ⚠ `examples/air-starling-demo` 在 Windows 目标上的完整编译/链接/运行（外部依赖面最广的那个 demo） | 未跑；仍属未验收 |
| 16 | ⚠ **拖动缩放时画面不被拉伸**（阶段一百三十三）：`sd.Scaling = DXGI_SCALING_NONE` 是否真的去掉了 D3D12 侧的整幅重采样（是否还有重影/抖动，放开鼠标后是否停），以及 1:1 呈现时边上是否会露出未覆盖条 | 仍见重影/抖动（`Scaling` 未被 DXGI 采纳）；或新出现 1 px 未覆盖条。**判据**：真拖窗口（用户速度，非脚本慢拖）并肉眼比对；本 macOS 机上同一缺陷类的脚本判据见 [`skia.md`](skia.md) §6.7 的 15/93 vs 0/151 |
| 17 | ⚠ **arm64 依赖前缀真的能建出来**（§2.11）：在一台装了 `MSVC v143 - VS 2022 C++ ARM64/ARM64EC build tools` 的机器上跑 `-Arch arm64`，产物经 `Assert-LibBitness` 读出的 COFF 机器字段是 **ARM64**（`0xaa64`）而非 x64（`0x8664`） | 现在是**守卫已验证、产出未验证**：本机没有该工具集，故只证明了 `-Arch arm64` 会**退出 1 并指名缺失组件**、以及 x86 路径的正向分支真的通过自检 |

| 18 | ✅ **窗口限制的 Windows 列已实测**（阶段二百零四）：`minSize` 默认与**地板**都是 `136,39`（`minSize=(0,0)→136,39`、`(100,10)→136,39`；macOS 是 `78,32` / 地板 `2,32`）、`maxSize` `107374182,107374182`、`supportsMenu`/`supportsNotification` = `true`/`true`、钳制规则（min300/max100 ⇒ 两侧 `300,300`）与 macOS 同形、`w.minSize === w.minSize` 为 `false` | 读到别的数 ⇒ `sk_window_size_defaults`/`sk_window_size_floor` 的 `_WIN32` 分支被改错（见 `unit: platform/WindowLimitsAndEvents` 的 3 条新钉子） |
| 19 | ✅ **固定窗的 `maximize()` 真的生效**（阶段二百零四）：`<resizable>false</resizable>`（即 `ASC_WINDOW_FIXED`）的窗口调 `stage.nativeWindow.maximize()`，下一拍 `displayState == "maximized"`、画面铺满。修复前它是**静默 no-op**：SDL 的 win32 后端拒绝最大化无 `SDL_WINDOW_RESIZABLE` 的窗口，而 Cocoa 的 `zoom:` 不拒 | 窗口不动、`displayState` 恒 `normal`、且**无任何报错**＝又回到了静默状态：查 `sk_window_maximize` 的 `#ifdef _WIN32` 分支（借标志那三行）是否还在 |
| 20 | ✅ **程序显式 `resizable=true` 的子窗真的能拖边**（阶段二百零四）：`NativeWindowInitOptions` 里 `resizable = true` 建的窗，win32 样式应含 `WS_THICKFRAME`/`WS_MAXIMIZEBOX` | 拖不动边 ⇒ `ASC_WINDOW_FIXED` 又变成了**构建级**污染：`sk_window_create` 的 `SDL_SetWindowResizable(c->win, resizable ? SDL_TRUE : SDL_FALSE)` 被改回非对称的 `if (!resizable) … SDL_FALSE` |
| 21 | ✅ **最大化后的尺寸口径**（阶段二百零五 已定）：**不是 `bounds` getter 的另一套数，而是 `WS_MAXIMIZEBOX` 这一位**：该位**在** ⇒ 最大化尺寸取**可用区**（`2576x1675` = `1659` + 16）；**不在** ⇒ 取**整块显示器**（`2576x1723` = `1707` + 16，压住任务栏）。adl 跟着这一位走而与 `<resizable>` 无关：同一份 `W.as` 在 `<maximizable>false</maximizable>` 与默认描述符下分别落 `2576x1723` / `2576x1675`，我们**两格逐字相同**（含最大化原点的 `-8,-8` = 边框补偿） | 读到 `1675` 却应 `1723`（或反之）⇒ `sk_win_apply_style` 的 `WS_MAXIMIZEBOX` 映射丢了，或 `sk_window_maximize` 没有在 `SDL_MaximizeWindow` **之前**补上样式（SDL 的 `WIN_SetWindowResizable` 会把 MAXIMIZEBOX 加回去） |
| 22 | ✅ **`NativeWindow.x` / `bounds=` 的横向边框**（阶段二百零五 已修）：四处同一口径 —— `sk_window_set_bounds`（`x + c->b_left`）、`sk_window_get_bounds`（`*x = px - c->b_left`）、`sk_window_create` 的居中放置、**以及 `sk_sys_drag_step` 的 startMove 分支**（少于这一处，拖动会差 8px 且只在 Windows 上可见） | 与 adl 的孪生探针对 `x`/`bounds` 逐值差 **8** ⇒ 查上面四处是否同源补了 `b_left`/`b_top`（钉子 `unit: platform/InitialWindowStyle`） |
| 23 | ✅ **描述符只描述「第一扇窗」**（阶段二百零五）：`<maximizable>false</maximizable><minimizable>false</minimizable><resizable>false</resizable>` 的描述符下，主窗回读 `false/false/false`、`minSize 300,500`、`maxSize 800,900`，而**同一进程**里 `new NativeWindow(new NativeWindowInitOptions())` 仍回读 `true/true/true` 与 `minSize 136,39`（adl 与 AOT **逐字相同**） | 子窗也跟着变 `false` / `minSize` 变成描述符的数 ⇒ 构建级 define 又漏进 `sk_open_window`/`sk_window_create`（正是阶段二百零四 修掉的那类静默污染） |
| 24 | ✅ **描述符成员已接线**（阶段二百零五）：`<maximizable>`/`<minimizable>`/`<systemChrome>`/`<x>`/`<y>`/`<minSize>`/`<maxSize>` 七项解析进 `AirAppInfo.style` → 构建 define → 主窗的样式与几何（`systemChrome:none` 走 `SDL_WINDOW_BORDERLESS`）。**`<transparent>` 已接线（阶段二百五十七）**：解析进 `AirAppInfo.style.transparent` → `ASC_WINDOW_TRANSPARENT=1`，**macOS 真透传**（`NSWindow setOpaque:NO` + 清背景 + 内容视图及其子视图的 layer 全设非不透明）且合成步清 alpha 0；**GPU 窗（`direct`）另需两步**（阶段四百五十八：Metal 视图建好后重施 opacity + contentView 改 layer-hosting，缺一不可，见 [`skia.md`](skia.md) §6.19）；**Windows 端已实现（阶段四百五十四）**：`WS_EX_LAYERED` + 逐帧 `UpdateLayeredWindow`（`ULW_ALPHA` + `AC_SRC_ALPHA`）——透明窗**绕过 SDL renderer**（其交换链不透明，alpha-0 会画黑），改把 Skia `MakeN32Premul` surface 的像素（Windows N32 即 BGRA，**已是预乘 BGRA**，逐行直拷、不再预乘）拷进 32 位 top-down DIB section，按窗口实时屏幕位置合成；`sk_attach_cpu` 对透明窗跳过 renderer 创建，销毁时释放 DIB/DC。adl 51.4.1 双端探针四种 alpha 情形全匹配（不透明/alpha-0 透桌面/半透明叠不透明/半透明叠桌面，`temp/reviewwin`）。Linux 仍报明一次 | 写了 `<x>50</x><y>60</y>` 而窗口不在 `50,60` ⇒ 查 `ASC_WIN_X/Y` 是否落进 `sk_open_window` 的 `is_main` 分支（注意加的是**框**坐标 `+ c->b_left`） |
| 25 | ✅ **初始窗的 `<width>/<height>` 是「框」尺寸**（2026-11-08，v0.4.357 已修）：adl 对 `<width>366</width><height>630</height>` 回读 `bounds=366x630` 而 `stage=350x591`；我们此前回读 `bounds=382x669`（stage 仍是 `366x630`），差 **16x39 = 边框**。修复：`--air-app` 定义 `ASC_WINDOW_FRAME_SIZE`，`Stage_showWindow` 入口用 `sk_frame_insets_new_window` 量边框后把描述符外框减成客户区（舞台/表面/SDL 窗口同源），W1/W1b 与 adl 逐字一致；macOS 用 32pt 标题栏实测值（本机仅 Windows 实测） | 回读又变成 `bounds=382x669` / `stage=366x630` ⇒ `ASC_WINDOW_FRAME_SIZE` 没定义（查 `src/air-app.ts`）、`Stage_showWindow` 入口的减边框块被删（查 `src/emit.ts`），或 `sk_frame_insets_new_window` 与 `sk_measure_borders` 的边框归一化不再同源 |
| 26 | ✅ **`maximize()`/`restore()` 的时点**（阶段二百零五）：adl 两者**都是异步**的 —— 调用当拍 `ds` 与 `bounds` 都不变（`normal 366x630`），下一拍才 `maximized 2576x1723`；`restore()` 同理，须再等一拍才回 `normal`。我们**同拍即达**，**终态一致**（差异只在「调用后的那一瞬间」） | 只在「调用后立刻读状态」的代码里可观测（宿主的 `if (stage.displayState == NORMAL) maximize()` 不受影响）；若要逐字对齐须把这两次调用排到帧边界 |
| 27 | ✅ **显示度量：一个查询、一个写入者**（阶段二百零六）：150% 缩放下 `Capabilities.screenResolutionX/Y` 与 `Stage.fullScreenWidth/Height` 必须是**逻辑点**（`2560x1707`，与 adl 逐值相同），而 `Screen.bounds` 是**物理像素**（`3840x2560`） | 读到 `3840x2560`（1.5 倍，宿主窗口随之大 1.5 倍）⇒ 胶水里的 `g_display_w/h` **又被显示模式回填了**：它是个**缓存**，`sk_window_show*` 的任一条路径只要重新引入 `dm.w`/`dm.h` 写入，DIP 那条路立刻变死代码（钉 `unit: platform/DisplayMetrics`：一个查询 + 四个刷新点 + 无人从 `SDL_DisplayMode` 回填）。**注意**：100% 缩放的机器上**读数分不出**这两个空间 ⇒ 只能靠形状判 |
| 28 | ✅ **Lottie（`--features lottie`）已在 Windows 实机跑通**（阶段四百八十九，v0.4.471）：x64 上 `examples/lottie.as` 编+链+运行 **36/36**；与同平台 Skottie 直驱基准（`temp/lottie-probe/ref.cc`，GDI 字体管理器）逐字节比对 200×200 = 40000 像素 **0 差异**（文字层 f0 + 形状层 f0/f30/f45/f59.5 共 5 例）。文字层覆盖像素 **278**（GDI 主层）/ **275**（DirectWrite 臂），包围盒与 macOS **逐字相同**（60,139,83,99）；示例的像素数断言已按四端实测（259 / 263 / 275 / 278）重定为 **250..290** 跨度带，包围盒仍钉精确值。CI `windows-exe` 仍只编+链（不 `--run`）。**x86 也已实机**（阶段四百九十一，v0.4.473）：`architecture: "32"`（`i686-pc-windows-msvc`，产物为 `IMAGE_FILE_MACHINE_I386`）编+链+运行 `examples/lottie.as` **36/36**，文字层 `count=278 bbox=60,139,83,99` 与 x64/GDI 逐字相同；**阶段四百九十一·续**：窗口版 demo 已切 `<renderMode>direct</renderMode>`（D3D12）并实测上屏，`ASC_GPU_DUMP` 回读后备缓冲（464×321）核对五份素材中的三份，画面与 CPU 一致（`lottie.md` §6.9）；同轮实测两处**未修**的平台口径问题 —— 标点键（`[` / `]` 等 11 个）平台侧 `keyCode` 为 0（只有 `charCode`），而 `Keyboard.*` 常量已按 AIR 全表声明；描述符 480×360 含边框、客户区 464×321 而 `stage.stageWidth/Height` 仍报 480×360 ⇒ 内容等比缩放后左上对齐、右侧余约 36 px 纯白（CPU / GPU 两端一致）。详见 `lottie.md` §6.9 | 链接期缺 `skottie.lib`/`sksg.lib`/`skresources.lib`（或 `d3d12`/`d3dcompiler`）⇒ 查 `vendor/provision/windows.ps1` 的 `skia_enable_skottie` 与 `examples/lottie.build.json` 的 `${win:...}`；跑起来后文字层像素数为 0 ⇒ 字体表 / `fonts.list` 丢了（Skottie 报 "Unknown font" 并丢掉整层，见 `lottie.md` §6.5 坑 2）；像素数落在带外但包围盒不变 ⇒ 换了字体版本/光栅器，先与 `ref.cc` 同机 A/B 再谈容差，**不要改断言去迁就** |

> **阶段二百零四 补的实测证据（18–20 是修好后应对齐的口径）**：探针
> `temp/nwwin/probe.c`（**直驱 SDL 2.32.10，不经我们任何代码**）+ `temp/nwwin/{mx-def,mx-nomax,mx-fix}.xml`
> 三档描述符的 `adl 51.4.1` 运行（`temp/nwwin/out-mx-*.txt`）；同轮修复的端到端对照见 `TODO.md` 阶段二百零四。
> **取 trace 的两个坑**：Windows 上 `adl` 的 `trace()` 走 **stderr**（不是 stdout），且 SWF 必须用
> `mxmlc -debug=true` 编译，否则一行都收不到。
>
> **阶段二百零五 补的实测证据（21–24、26 是同一轮 A/B 出来的口径，25 是顺手量到的新欠账）**：同一份
> `temp/nwwin/W.as` 分别用 `mxmlc`+`adl` 与我们的 `--air-app` 构建（描述符 `temp/nwwin/w-{strict,def}.xml`，
> 后者即宿主 `application.xml` 的形状）跑一遍，**逐行对照** —— 两档描述符共 32 格，除 25 那一格与
> 「会话级级联放置」外**全部逐字相同**（`temp/nwwin/out-w-*.txt` 对 `temp/nwwin/wprobe/ours-w-*.txt`）。
> 同轮另有两个**只有端到端才能发现**的缺陷：`parseWindowInt`/`parseBoundsSize` 在 `<x>`/`<minSize>`
> **缺席**时对着 `null` 调 `.trim()`（`childText` 答 `null`，守卫写的是 `undefined`）⇒ **任何**没有这几项的
> 描述符都编不过，包括宿主自己的；以及 macOS 专属的 Metal 开窗路径仍停在旧参数个数上（Windows 编不到
> 那条分支，只有 CI 会红）。

**Stage3D 上屏的验证口径（重要）**：**不得**用屏幕截图判定——flip-model swapchain 的内容取不到
GDI/BitBlt（截到的是陈旧或全黑画面）。唯一客观判据是 `ASC_GPU_DUMP=<路径> ASC_GPU_DUMP_AT=<帧号>`
导出的 **back buffer BMP**（注意该环境变量的值是**文件路径**，不是开关），再肉眼/逐字节核对其中有 3D 内容。
注：该 dump 走 `d3d_dump_backbuffer`，每次提前返回都会打一行 `ASC_GPU_DUMP: <原因>`，故不存在「静默没导出」。

**已在 macOS 上验证过的部分**（不必重验）：`<architecture>` 解析与拒绝行为；win32 仿真下 32/64 两套清单
逐字段正确（无 `z`/无 `objc`/`frameworks: []`/路径随位宽切换/`sources` 含 `d3d_glue.cc`）；`-l` 名取自真实
Windows `build.ninja`；COFF 机器字段与 x86 旗标的关系；ps1 的 AST 解析、补丁锚点/幂等/`gn format`；后端中立
seam 在 macOS 上零回归（最终 `npm test` **258/258 全绿**；但本阶段开头同一套件曾报出 3 个不同的红、重跑全绿——
门禁不确定性已单独登记入 `TODO.md` 的 `### 遗留待开发`）。

**并且 GPU 窗口路径现已入测试**：`node src/index.ts --air-app examples/air-native/air-native-app.xml
--main-class Main --as-class-path examples/as-library --target native`（即用户命令形态；GreenSock 已移出
`src/`，见 [`compile.md`](compile.md) §3.5.2 阶段二百五十四）已在 `test/examples.ts` 里作为
`example: air-native (--air-app + renderMode=direct: compile+link only)` 自动跑（只验证编译+链接，
因为带 `--run` 会开真窗口不返回；vendor 库缺失时显式 SKIP）。这一条是**必要**的：在此之前没有任何测试
编译过该路径（目录型 air-native 单元不带 `--air-app`，`test/unit/build.ts` 的 `--air-app` 先例全带 `--dry`），
于是「中性 seam 只在 D3D12 侧实现、macOS 每个 GPU 构建都链不起来」这类缺陷能在**全套测试全绿**下溜过去
（2026-10-09 实测）。另有两道源级钉子钉住两个后端文件都必须实现中性五名（`unit: backendparity`）。

---

## 6. Windows 7：现在能证明什么、不能证明什么

Win7 是本项目唯一**没有实机**的平台结论，所以这一节只分「有证据的部分」与「还没有证据的部分」两类，
不写结论性承诺。

### 6.1 有证据：两种构建的导入面

| 构建 | 导入表（`node scripts/win7-imports.ts <exe>` 实测） | 结论 |
|---|---|---|
| `--gpu-backend gl` | 13 个 DLL / 408 个符号，含 `OPENGL32`；**无** `d3d12.dll`/`dxgi.dll`/`d3dcompiler_47.dll` | 加载器与导入面侧无 Win8+ 依赖 |
| 默认（D3D12） | 15 个 DLL，含 `d3d12.dll` 与 `D3DCOMPILER_47.dll` | Win7 上**必然**起不来（D3D12 本身要求 Win10 1507 + WDDM 2.0） |

两者 subsystem 版本都是 **6.0**（Vista），Win7 加载器不拦（它拦的是 > 6.1 —— ANGLE/Chromium M110 就是被
`,10.0` 拦死的）。

工具里的两张表是要维护的知识，不是启发式：**Win7 SP1 上不存在的 DLL**（`d3d12.dll`、`d3dcompiler_47.dll`、
`dxcompiler.dll`、`shcore.dll`、`ucrtbase.dll` …）与 **Win8+ 符号**（`user32!GetDpiForWindow`、
`kernel32!SetThreadDescription`、`kernel32!CreateFile2`、`ole32!RoInitialize` …）。`test/unit/win7.ts` 用
合成 PE 元数据钉住判定逻辑，表被清空或判定被改坏会在 CI（macOS arm64）上红。

### 6.2 有证据：没有驱动时是**有说明的失败**，不是黑屏

WGL 契约只保证 OpenGL 1.1，而 Win7 全新装机（或没装 Guest Additions 的虚拟机）跑的正是 Microsoft 的
软件光栅器：`Microsoft Corporation | GDI Generic | 1.1.0`。Ganesh 要 2.0（GLSL 1.10 + FBO）。
`vendor/gl_glue.cc` 在建上下文后**立刻**解析 `GL_VERSION`，`< 2.0` 时拒绝并报明「需要真实显卡驱动」以及
「改 `<renderMode>cpu</renderMode>` 或装驱动」，然后走该文件其它初始化失败同一条拆上下文路径。
它**不**回退到 CPU：GPU 构建里根本没编进 CPU 光栅路径（`sk_window_show_gpu` 的 attach 失败就是失败），
假装回退只会得到一个永不刷新的窗口。

### 6.3 没有证据（如实列，别当结论用）

- **没有真机**。6.1 的「能跑」推论全部来自导入面 + subsystem + API 版本，不是运行结果。
- **1.1 的拒绝分支没被真实 1.1 上下文跑过**：本机只有 RTX 4090 的 4.6 上下文，那段只做了编译与逻辑复核。
- Win7 上的老 Intel/AMD 驱动通常给 GL 3.x–4.x，但**没测**；compat profile 下 `glTexStorage2D` 之类快路径
  是否可用也没测。
- 远程桌面/虚拟机里 `wglCreateContext` 可能只给 1.1（RDP 会禁加速）——那正是 6.2 那道门要接的情况，但同样
  没有实机记录。
- AIR 在 Win7 上能否运行与本项目无关；这里只声明**我们的产物**的加载与 API 面。

### 6.4 拿到 Win7 SP1 机器时的验收步骤

1. `node scripts/win7-imports.ts <exe>` → 必须 PASS。这一步不需要 Win7，任何时候都能跑。
2. 装官方显卡驱动（别用系统自带的基本显示适配器），`ASC_GPU_TRACE=1` 启动，确认
   `gl_glue: window 0 on <vendor> | <renderer> | <version>` 里版本 ≥ 2.0。
3. 若第 2 步只拿到 1.1：记录 vendor/renderer，确认进程按 6.2 的文案退出，而不是黑屏。
4. `ASC_GPU_STATS=1` 跑一段，与 Win11 的同机数据（[`compile.md`](compile.md) §3.4.6）对照，记帧时与图形工作耗时。
5. 把这三条输出贴回本节，再把「未验证」的措辞改掉。

## 7. 后续

- **新开窗路径必须挂监听器 + 跑 `sk_pump_frame`**（§2.8）：拖动/缩放期间循环是被阻塞的，帧只能由
  `SDL_AddEventWatch` 的监听器驱动，而它必须调用共享 pump 而不是自己 tick 一次 —— 否则「多窗口」与
  「`frameRate` 不被拖动改写」两条会各自退化。`unit: platform/WindowFrame` 的 16 条钉子就是钉这个的
  （含「全应用只有**一处** `on_frame`」），加后端/加开窗路径时先看它。
- **Stage3D on Windows**：✅ **两段均已完成** —— **阶段一百三十一** 的 AGAL→HLSL 翻译器（单一 `target` 从两档扩到三档）
  + **阶段一百三十二** 的 `vendor/stage3d_d3d.cc`（D3D12 侧 buffer/texture/pipeline/离屏 RT/混合状态缓存）
  + 构建期接线（`ASC_S3D_HLSL`/`d3d12`/`dxgi`/`d3dcompiler`）。**剩下的是验证**：
  `examples/air-starling-demo` 在 Windows 目标上的完整运行，以及背面剔除/绕序的 A/B 实测。
- **`sk_gpu_draw_texture`**：✅ **已实现**（阶段一百三十二）—— render target 的 `DXGI_FORMAT` 与当前
  `D3D12_RESOURCE_STATE` 由 Stage3D 上下文提供（`s3d_get_render_target` 返回裸 `ID3D12Resource*`；
  合成临时 `retain()` 一份引用）。包装时必须 `retain()`，**不得**走 `gr_cp` 的裸指针构造器——见 §2.9。
- 账目见 `TODO.md` 的 `### 遗留待开发`（本轮新登记 5 行）与阶段一百二十六 节。
- **外部参照（调研，未落地）**：GPUI（Zed）的 Windows 后端用 **D3D11 + DXGI flip 交换链 + DirectComposition +
  DirectWrite**（**不用 D2D**），并把整屏压成 8 类 primitive、每批一次 `DrawInstanced(4,N)`，文字走字形图集、
  矢量整批进 4×MSAA 中间纹理。对我们最有用的一条是 **DComp 这条链**（`WS_EX_NOREDIRECTIONBITMAP` +
  `CreateSwapChainForComposition` + visual）——上方核对表第 24 行的 `<transparent>` 缺口**已由阶段四百五十四
  用 `WS_EX_LAYERED` + 逐帧 `UpdateLayeredWindow` 填上**（CPU 光栅路径足够）；DComp 是 GPU 合成路径下
  更干净的**可选替代**（免逐帧 DIB 拷贝、与 D3D 交换链共存），尚未落地。详见
  [`gpui-windows-renderer.md`](gpui-windows-renderer.md)。
- **D3D11 vs D3D12（决策记录）**：Windows 侧为什么只有 D3D12（Skia m124 在 Windows 上只有这一条
  Direct3D 后端；Stage3D 与合成必须共 device/queue）、我们为此手写了哪些 D3D11 免费给的机制（三缓冲槽 /
  常量缓冲版本化 / 延迟释放 / PSO 排错 / 上传资源 / 设备丢失停帧）、以及什么条件下才值得回头加 D3D11
  ——见 [`d3d11-vs-d3d12.md`](d3d11-vs-d3d12.md)。其中最该补的能力**不是 D3D11 而是软件光栅回退**
  （虚拟机/RDP 里现在直接失败，最小改动是 D3D12 WARP 适配器，未验证）。