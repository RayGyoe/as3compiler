# FFI：直调宿主 C 函数（E11 —— 设计规划）

> **状态：未排期 / 零实现。本文是设计规划，不是使用指南。**
>
> 截至 v0.4.447，`src/` 里**没有** `[Native]` 元数据、**没有** `ffi` 具名开关、**没有** FFI 示例，
> `TODO.md:21093` 的状态是「未排期」。本文给出**拟定**契约、与既有通道的选路、分里程碑落地路径，
> 以及不可兜底的安全边界。凡未实测的判断一律标注 **待实测**；已实测的只有 §1.2 的 `mxmlc` 三组探针
> 与 §3 的现行代码地标（逐条 grep 核过）。
>
> 唯一的前身正文是 [`enhancements.md`](enhancements.md) §4.6 的 4 行。本文是它的展开，
> 不替代它；判据与五条入库标准仍以那份文档 §1/§2 为准。

---

## 1. 判据：为什么这是增强，不是欠账

### 1.1 硬判据

[`enhancements.md`](enhancements.md) §2 的判据：**同一份输入，`adl` 能跑对而我们跑不出 ⇒ 遗留缺陷；
`adl` 本来就报错、或该 API 在 AIR 里压根不存在 ⇒ 才是增强。**

FFI 落在后者，而且不是「AIR 少了一个类」这种程度——**字节码解释器结构上做不到**：AVM2 的能力上限
被运行时里编进去的类锁死，没有「声明一个任意宿主符号并直调」的通道。AIR 唯一的正统原生互调是
**ANE**，而它要求打包（§2）。

### 1.2 `mxmlc 51.4.1` 实测（三组探针）

探针源在 `temp/ffidoc/P{1,2,3}.as`，命令 `mxmlc +configname=air -output … <file>`：

| 探针 | 形态 | `mxmlc` 结果 |
|---|---|---|
| **P1** | 文件级 `[Native("sin")] function sin(x:Number):Number;`（无体） | **拒绝**，两条错误：`错误: 函数没有返回值。`（元数据行）+ `错误: 函数没有过程体。`（声明行） |
| **P2** | 类方法 `[Native("sin")] public function sin(x:Number):Number;`（无体） | **拒绝**：`错误: 函数没有过程体。` |
| **P3** | 同 P2 但**带函数体** `{ return 0; }` | **编译通过**（440 字节 swf） |

两条结论：

1. **无体函数声明在 AS3 里非法**（接口除外）⇒ 我们要接受的这个输入，`mxmlc` 本来就拒绝。标准 (a) 成立。
2. **P3 通过 ⇒ `mxmlc` 忽略未知元数据**（`[Native]` 不报错）。这很重要：元数据名字本身**不构成**
   AIR 侧的拒绝理由，真正的拒绝来自「无体」。所以 §4.10 的默认关闭行为必须**我们自己报明**，
   不能指望 AIR 的语义帮我们兜底。

### 1.3 五条入库标准逐条对照

| # | 标准 | FFI 怎么满足 |
|---|---|---|
| a | 落在 AIR 语义之外 | §1.2 实测：无体声明 `mxmlc` 拒绝；AIR 无「直调任意宿主符号」API |
| b | 绝不静默 | 默认关闭时**硬报错**并点名开关（§4.10）；wasm/web **前置拒绝**并说明原因（§7）；回调槽耗尽**报明**不降级（§4.7） |
| c | 跨端差异显式列出 | 仅 native；wasm/web 的拒绝文案要说清「沙箱里没有宿主符号可解析」（§7） |
| d | opt-in 且不膨胀默认产物 | `--features ffi` 默认关；**不写 `[Native]` 的源码，产物与从前逐字节同构**（无新胶水、无新链接项） |
| e | 过 DoD | 每个里程碑配 `examples/*.as` + 断言回归 + 双语文档 + 版本递增（§8） |

---

## 2. 三条选路：FFI / ANE-FRE / 清单链接

**项目里已经有两条能跑的原生互调通道**，FFI 是第三条，不是第一条。三者的关系必须先说清，
否则就是两套重叠机制。

| | **ANE / FRE** | **清单链接 + `vendor/*_glue`** | **FFI（本文，未实现）** |
|---|---|---|---|
| 身份 | **AIR 正统**（`adl` 也认） | 我们的实现细节 | **纯超集**（AIR 无对应物） |
| 打包 | 要 `.ane` + `extension.xml` + 初始化器 | 无 | **无** |
| 谁写 C | 扩展作者（独立工程） | 我们（`vendor/*_glue.c`） | **无需人写**：直接声明既有符号 |
|  ABI | `FREObject` 窄 ABI，跨 DLL 边界 | 内部 `as_*` / `sk_*` 窄 ABI | **宿主 C 的真实 ABI** |
| 类型 | 经 `FREObject` 转换（有损/有开销） | 我们自己定 | 开发者显式写死 |
| 可分发性 | ✅ 可作为 `.ane` 分发给别的 AIR 项目 | ✗ 绑本仓库 | ✗ 绑目标机的库 |
| 现状 | **已实现**（[`ane.md`](ane.md) 920 行） | **已实现**（Skia/SQLite/FFmpeg/curl/glslang 全走这条） | **未排期** |
| 文档 | [`ane.md`](ane.md) | [`compile.md`](compile.md) §4 | 本文 |

### 2.1 选路表

| 你要做的事 | 走哪条 | 为什么 |
|---|---|---|
| 兼容既有 `.ane` 资产 / 要分发给别的 AIR 项目 | **ANE** | 只有它有 AIR 正统身份 |
| 接一个成熟库（Skia、SQLite、libcurl…） | **清单链接 + glue** | 要 `#include` 真实头文件、要 C++、要跨平台条件编译——**生成的 C 是 header-free 的**（§5.1），装不下 |
| 调几个现成 C 符号（`sin`/`getenv`/`SDL_GetTicks`/自家 `.dylib`） | **FFI** | 零打包、零 glue，一条声明 |
| 要 `struct` 布局与真实头文件一致 | **glue**（FFI 只能自检，见 §4.6） | header-free ⇒ 拿不到真实 `sizeof` |
| 目标含 web / wasm | **都不是** | 沙箱里没有宿主符号；FFI 前置拒绝（§7） |

**一句话分工**：**ANE 管「可分发的原生扩展」，glue 管「重活与真实头文件」，FFI 管「零打包直调现成符号」。**
FFI 不取代任何一条，也不该被用来重写 Skia 接入。

---

## 3. 已有地基（六块，逐条核过）

FFI 的工作量比「从零造互调」小得多，因为机制大都已在仓库里。

### 3.1 「直调宿主 C」其实已经在发生

`src/runtime.ts` 有 **358 行含 `extern`**。其中 `:751–754` 直接声明并调用 IOKit：

```c
extern const void* CFStringCreateWithCString(const void* alloc, const char* cStr, unsigned encoding);
extern void CFRelease(const void* obj);
extern int IOPMAssertionCreateWithName(const void* type, unsigned level, const void* name, unsigned* assertionId);
extern int IOPMAssertionRelease(unsigned assertionId);
```

`as_set_idle_mode`（`:757`）就这么防休眠。**FFI 要做的不是发明机制，是把这条已有通道交给用户。**

连「头文件里的宏常量拿不到符号」这种坑都已踩过并写在注释里（`:738–743`）：
`kIOPMAssertPreventUserIdleSystemSleep` 是 `CFSTR(...)` 编译期常量，框架**不导出符号**，
所以改成运行时造 `CFString` 再立刻释放。这条经验直接适用于 §4.9 的「哪些东西声明不出来」。

### 3.2 元数据载体现成

`src/ast.ts:44` `Metadata { name; args: string[]; named?: Record<string,string> }`，
parser 已处理声明前的 `[X]`（`parser.ts:362`、`:456` 位置参数与 `key=value` 两种写法），
`[WasmExport("alias")]` 是位置参数的先例。**`[Native(...)]` 不需要新解析机制。**

### 3.3 具名开关闸门现成，且必须走

`src/build.ts:1177` 的 `FEATURES` 注册表：`{ macro, targets, why, host? }`，已登记 6 个
（`svg`/`formats`/`raw`/`native-shader`/`tray`/`yuv420`）。三条硬约束现成：
未知名在 **codegen 前**硬报错（`featureSpec`，`:1278`）、目标不支持前置拒绝（`validateFeatures`）、
构建横幅点名。`--air-app` 会把选择持久化进生成的清单。

**FFI 只能是第 7 个名字**，否则违反标准 (d)。

### 3.4 链接面现成，不需要新字段

清单 `sources` / `objects` / `link-libs` / `link-paths` / `include-paths` / `frameworks` / `defines`
（`build.ts:61–118`）。Skia、SQLite、FFmpeg、curl、glslang 全走这条。**FFI 复用 `link-libs` 即可**（§4.9）。

### 3.5 `int64`/`uint64` 已完成 ⇒ 不透明指针有现成载体

E9 已落地（`runtime.ts:2189–2190`，box tag **8 / 9**）。用 `uint64` 承载 `void*` 可以**完全避开**
「新增 box tag 必须同步补 `as_v_typeof`/`as_v_truthy`/`as_v_eq`/`as_v_str_val` 四处 + `gc_mark_value`」
那条红线（AGENTS §2.4）。这是 FFI 与 E9 的真实协同，不是巧合。

### 3.6 `vendor/*_glue` 是逃生舱

需要真实头文件、C++、平台条件编译时，正确做法是写一个 glue TU（它是**唯一**`#include` 第三方头文件的
翻译单元），对外暴露窄 ABI。[`flash-data.md`](flash-data.md) §10.1 的 `vendor/sqlite_glue.c` 是范本。
**FFI 装不下的东西一律走这里**，不要为了塞进 FFI 而破坏 header-free。

---

## 4. 拟定契约

> 以下全部是**设计**，不是现状。名字与形状在实装阶段仍可能调整；调整须回写本文。

### 4.1 声明形状

```as3
// 最简：只给符号名，C 类型按 §4.2 的固定映射从 AS3 类型推出
[Native("sin")]
function sin(x:Number):Number;

// 显式：符号名 + C 返回类型 + 各 C 形参类型（覆盖固定映射）
[Native("SDL_GetTicks", "uint32_t")]
function sdlTicks():uint;

// 具名参数用于不规则 ABI（§4.7 回调、§4.8 varargs）
[Native("qsort", callback="compare")]
function qsort(base:ByteArray, n:uint64, size:uint64, compare:Function):void;
```

规则：

- **无函数体**是分界（`mxmlc` 正是拒绝这一点，§1.2）。有体 ⇒ 普通函数，元数据被忽略（与 AIR 同形）。
- 第一个位置参数是**符号名**，必填；其余位置参数是 C 类型 spelled out，按顺序覆盖返回类型与形参类型。
- **签名由开发者显式写死，不做自动推导**。C ABI 没有类型自省；自动推导要么解析头文件
  （等于自研 C 前端，违反 AGENTS §2.1 职责边界），要么猜（§2.5 禁止）。**这条没有商量余地。**
- 声明可以出现在文件级或包内；作用域规则与普通自由函数一致（含阶段四百七十一的 import 块作用域）。

### 4.2 类型边界表（全量）

| AS3 类型 | C 类型 | 方向 | 说明 |
|---|---|---|---|
| `Number` | `double` | 入 / 出 | 直传，不经装箱 |
| `int` | `int32_t` | 入 / 出 | |
| `uint` | `uint32_t` | 入 / 出 | |
| `Boolean` | `int` | 入 / 出 | C ABI 无 `bool`；规范化为 0/1 |
| `int64` | `int64_t` | 入 / 出 | E9 已有 |
| `uint64` | `uint64_t` | 入 / 出 | E9 已有；**不透明指针载体**（§4.5） |
| `String` | `const char*` | **仅入** | 借出 UTF-8；NUL 结尾有保证（§4.3） |
| `String` | `const char*` | 出 | **立即拷贝**成 GC 字符串（§4.3） |
| `ByteArray` | `void*` | 入 / 出 | 借出 `data` 指针；**长度由调用方显式传**（§4.4） |
| 不透明指针 | `void*` ↔ `uint64` | 入 / 出 | §4.5 |
| 结构体 | 自定义 POD | 入 / 出 | 按值或指针，§4.6 |
| 回调 | 函数指针 | 入 | 编译期 stub，§4.7 |
| `void` | `void` | **仅返回** | |
| `Object` / `Array` / `Class` / 裸 `Function` / `Dictionary` | — | **禁止** | GC 堆指针出了 C 的世界没人认；硬报错，不静默 |

**`float` 不在表里**：AS3 没有 32 位浮点类型，`Number` 恒 `double`。要调 `float` 参数的 C 函数，
必须显式写 `"float"` 并接受**精度损失**（`double`→`float` 舍入）；这属 §6.1 的不可兜底边界，
文档与构建横幅都要点名。**待实测**：是否需要在元数据里显式标注 `lossy` 才允许。

### 4.3 字符串

**入参**：`GCT_STRING` 的负载是裸 `char*`，且 **每个生产者都写自己的结尾 NUL**
（`runtime.ts:1634–1639` 的注释与 `memset` 豁免逐字写着这一点）⇒ 可以直接借出，不必拷贝。
有效期**仅限调用期间**（§6.2）。

**返回值**：C 返回的 `const char*` **立即拷贝**成 GC 字符串。理由：C 侧缓冲的生命周期我们无从得知
（`getenv` 指向环境块、`strerror` 可能是静态缓冲、`inet_ntoa` 下次调用就覆盖），拷贝是唯一 sane 的默认。

**因此有一类函数表达不出来**：返回 `malloc` 出来的缓冲、要求调用方 `free` 的（如 `strdup`）。
声明成 `String` 会**泄漏**。正确写法是返回 `uint64` 再显式声明一个 `free`：

```as3
[Native("strdup")] function strdup(s:String):uint64;
[Native("free")]   function cfree(p:uint64):void;
```

这条限制要写进报错文案：**当 C 返回类型是 `char*` 而 AS3 返回类型是 `String` 时，
提示「若该缓冲需调用方释放，请改用 uint64 + 显式 free」**。

### 4.4 `ByteArray`

映射到 **`void*` 单个参数**，不是「指针 + 长度」两个。理由：真实 C API 的长度语义千差万别
（`fread` 的 `size*count`、`snprintf` 的 `n-1`、`write` 的 `n`），自动展开成两个参数会**对不上**绝大多数签名。
长度由调用方显式传：

```as3
[Native("fread", "size_t", "void*", "size_t", "size_t", "void*")]
function fread(buf:ByteArray, size:uint64, count:uint64, stream:uint64):uint64;
```

三条必须报明的边界：

1. **编译器无法校验长度**。传 `size*count` 大于 `buf.length` 就是缓冲区溢出，拦不住（§6.1）。
2. **`length` setter 会 realloc** ⇒ 之前借出的指针失效。C 侧不得跨调用持有。
3. **空 `ByteArray` 的 `data` 可能是 `NULL`** ⇒ 传给不接受 `NULL` 的 C 函数是 UB。**待实测**：
   是否需要在借出点插一道「空则报明」的守卫（倾向于插，代价是一次分支）。

### 4.5 不透明指针

用 `uint64` 承载 `void*`，转换走 `(void*)(uintptr_t)p` / `(uint64)(uintptr_t)p`。
`uintptr_t` 需要 `<stdint.h>`——**但生成的 C 是 header-free 的**，所以沿用 `runtime.ts` 已有的
`int64_t`/`uint64_t` 定义方式（它已经在用这些类型，说明前导里已有等价定义）。**待核对**：
前导里 `uintptr_t` 是否已有；没有就用 `uint64_t` 直接转（native 目标指针 ≤ 64 位）。

```as3
[Native("fopen")]  function fopen(path:String, mode:String):uint64;
[Native("fclose")] function fclose(stream:uint64):int;
```

**这不是安全指针**：不校验、不是 GC 根、`fclose` 一个垃圾值就是 UB。文档必须直说
「`uint64` 里的指针和 C 里的指针一样危险」，不能包装成「安全句柄」。

### 4.6 结构体

**这是全量范围里最脆的一块**，因为 header-free（§5.1）⇒ 拿不到真实 `sizeof`/`offsetof`。

**拟定方案：字节布局 + 声明式校验，不造 AS3 对象。**

```as3
// 声明布局：字段名 + C 类型 + 声明的总大小
[NativeStruct(name="timespec", size=16)]
class Timespec {
    public var tv_sec:int64;    // offset 0
    public var tv_nsec:int64;   // offset 8
}
```

- 结构体**不进 GC 堆**：它就是 `ByteArray` 里的字节（POD），用 `ByteArray` 的
  `readInt`/`readUnsignedInt`/`readDouble`/`writeUTFBytes` + `endian` 按偏移访问。
  这样**零新装箱、零新 GC 类型**，也避开「类实例带 `gc_header`」与 POD 的冲突。
- 编译器按声明发射一份自己的 `typedef struct { … } asc_ffi_timespec;`，并附**布局自检**（§5.3）。
- 按值传参时发射真实结构体类型；按指针传参时借 `ByteArray.data`。

**必须如实报明的限制**：

| 限制 | 后果 | 怎么办 |
|---|---|---|
| 拿不到真实头文件 | 自检只能验「我们发射的结构体 == 你声明的布局」，**验不了「你声明的 == 库里的」** | 要真校验就写 glue TU（§3.6），在那里 `#include` 真实头文件做 `_Static_assert` |
| 对齐/填充由平台 ABI 决定 | 同一份声明在 x86-64 / arm64 / win32 上 `sizeof` 可能不同 | 自检会在**编译期**抓住我们自己发射的偏差；跨平台差异要逐端实测并登记 |
| 位域、`#pragma pack`、柔性数组成员 | 表达不出来 | **明确不支持**，报明并指向 glue |
| 嵌套结构体 / 数组成员 | 首版不支持 | 里程碑 M3 之后再评估 |

**可选验证辅助**（不进首版）：一个由构建层编译的探针 TU，`#include` 真实头文件并
`_Static_assert(sizeof(T) == N)`，用来核对开发者的声明。它是**工具**，不是产物的一部分。

### 4.7 回调（C 函数指针 ← AS3 闭包）

**不需要 libffi、不需要运行时 codegen**：按签名在**编译期**生成定长 C stub。

难点是**上下文传递**：`qsort` 的比较器**没有 user-data 参数**，所以不能靠「一个通用 stub + void* ctx」。
拟定方案：**stub 池 + 槽表**。

- 编译期生成 N 个 stub（N 拟定 64），每个硬绑槽号 `i`；
- 传闭包时占一个槽，槽表持有该闭包；调用结束后释放；
- **槽耗尽 ⇒ 大声报错**（`FFI callback slots exhausted (64)`），不降级、不静默丢弃。

四条红线：

1. **GC 根**：槽表里的闭包在注册期间必须是**永久根**（否则 C 持有期间被回收）。
2. **异常不得穿过 C 帧**：AS3 异常若 `AS_LONGJMP` 跳过持有锁/资源的 C 帧，后果不可控。
   stub 必须**在边界捕获**，转成错误返回或大声终止。**两半 `setjmp`/`longjmp` 不可混用**
   （AGENTS §2.4：POSIX `_setjmp`/`_longjmp`，Windows/wasm 原配对）。
3. **并发**：现有 4 worker 池只服务异步 IO；C 库可能从**别的线程**回调（如 FFmpeg 的日志回调）。
   首版**只支持同线程回调**，跨线程一律报明不支持。
4. **封闭编译面**：回调是新的 AS3 入口点。只要它走既有 `as_fn_apply_v` 动态分派，
   被调集合仍是封闭的；但**去虚化的直调证明必须重新审查**（AGENTS §2.4 明写引入新入口点时要重审）。
   **待审查**，不是「已确认无影响」。

### 4.8 varargs

`printf` 族。因为产物是 C，**调用点可以直接发射 `printf(fmt, a, b)`**，每个实参按其静态类型转换。

- 元数据标 `varargs=true`；固定参数照常声明，可变部分由**调用点的实参**决定。
- **默认实参提升**（C ABI）：`float`→`double`、`int8/16`→`int`。我们的 `Number` 本就是 `double`，
  `int` 本就是 `int32_t`，所以常见路径天然对齐。
- **格式串与实参不匹配是 UB**（`%d` 配 `double`）。clang 对 `printf` 这类**已知名字**有内建格式检查，
  但一般 varargs 函数没有，而 AGENTS §2.6 **禁止 `__attribute__((format))`** ⇒ 无法给任意函数加检查。
  **待实测**：clang 在 header-free 声明下对 `printf` 的内建检查是否仍生效。
  若生效，它是白送的安全网；若不生效，这条边界只能如实报明。

### 4.9 符号与链接

- **库走既有 `link-libs`**，不新增字段。元数据里可选的库名只用于**诊断与可读性**，不参与链接决策。
- 平台差异要写清：macOS 的 `libm` 在 `libSystem` 里（**不需要 `-lm`**），Linux 需要。
- 符号在链接期解析不了 ⇒ 链接器报错（已经是大声的）。改进点：生成的 `extern` 上方带
  **AS3 源码位置注释**，让用户能从链接器错误追回声明处（§5.5）。
- **撞名守卫**（新增，必须做）：符号名若落在我们自己的运行时标识符空间（`as_*` / `sk_*` / `gc_*`
  等保留名表，见 [`c-naming.md`](c-naming.md)）⇒ **硬报错**。否则用户一句 `[Native("as_alloc")]`
  就能悄悄改写运行时。
- **同一符号两份不同签名 ⇒ 硬报错**（C 侧冲突声明本身就是错）。
- **声明不出来的东西**：头文件里的宏常量（`#define`）、`static inline` 函数、C++ 修饰名。
  IOKit 的 `CFSTR` 常量就是实例（§3.1）。这类一律指向 glue。

### 4.10 默认关闭时的行为

`--features ffi` 未开而源码里出现 `[Native]` 无体声明 ⇒ **硬报错**，文案点名开关：

```
Codegen error at 12:1: [Native] requires the 'ffi' feature (an AIR-superset enhancement).
  enable it with --features ffi  (native only; see docs/zh-cn/ffi.md)
```

**不能静默忽略**：`mxmlc` 忽略未知元数据（§1.2 P3），但忽略之后那个无体函数在 AIR 里本就非法；
我们若静默忽略，就会产出「编译过但调用点没有定义」的 C —— 正是 §2.5 禁止的形态。

---

## 5. 生成 C 的形态

### 5.1 header-free 是硬约束

AGENTS §2.6：生成的 C **不写 `__attribute__`、不内联汇编**，且保持 header-free。
所以 FFI **不能** `#include <stdio.h>` 去拿真实原型——只能自己发射 `extern` 声明。
这条约束决定了 §4.6 的结构体方案与 §4.9 的「声明不出来的东西」。

### 5.2 命名豁免与消歧

FFI 符号必须**逐字发射**，不走 sanitize 通道（否则 `sin` 会被改成别的名字，链接就找不到）。
这是 [`c-naming.md`](c-naming.md) 的一个**新豁免类别**，须在该文档登记。
豁免不等于放任：§4.9 的撞名守卫是它的配套。

### 5.3 C99 布局自检

`build.ts:2322` 的纪律是「生成的 `.c` 保持 **C99**」（C++ glue 才用 `-std=c++17`）。
`_Static_assert` 是 C11，**不能用**。用 C99 的负数组长度技巧：

```c
/* [NativeStruct] timespec: declared size 16 */
typedef struct { int64_t tv_sec; int64_t tv_nsec; } asc_ffi_timespec;
typedef char asc_ffi_timespec_size_check[(sizeof(asc_ffi_timespec) == 16) ? 1 : -1];
```

声明大小对不上 ⇒ **编译期**报错（负数组长度），不用等到运行期踩内存。
注意它验的是「我们发射的 == 你声明的」，**不是**「你声明的 == 库里的」（§4.6）。

### 5.4 与 `static` tree-shake 的交互

AGENTS §2.6：非导出的文件作用域函数统一标 `static`，让 `-O2` 从 `main` 做调用图裁剪。
`extern` 声明**不受影响**（它不是定义），但**调用点必须可达**，否则整个 FFI 调用会被剪掉——
这是正确行为，不是缺陷。要在文档里说清「没人调的 `[Native]` 声明不会进产物」。

### 5.5 可读性

每个 `extern` 上方带来源注释，让 C 程序员能追回 AS3：

```c
/* [Native("sin")] declared at examples/ffi-math.as:7 */
extern double sin(double);
```

---

## 6. 红线与不可兜底的安全边界

**这一节是本文最重要的部分。FFI 本质上不安全，编译器兜不住，必须如实报明而不是假装安全。**

### 6.1 签名写错 = UB，拦不住

C ABI 没有类型自省。声明 `sin` 收 `int` 而实际收 `double`，产物照样编译链接通过，
运行结果是垃圾或段错误。**我们能做的只有**： arity 检查、类型表内的合法性检查、
撞名守卫、布局自检。**做不到**：验证声明与真实库一致。

文档、`--help`、构建横幅都要直说这一点。**不要**把 FFI 宣传成「安全的原生互调」。

### 6.2 GC：借出指针的有效期

- GC 是**非移动** Mark-Sweep ⇒ 借出的指针在对象存活期间地址稳定。
- 同步 C 调用期间，`ByteArray`/`String` 在 AS3 栈上 ⇒ **保守 C 栈扫描**会保住它。
- **但 C 侧长期持有的指针不是 GC 根**：保守扫描扫的是 C 栈，扫不到 C 堆里的指针变量。
  对象一旦被回收，那个指针就悬空。
- ⇒ **借出只在调用期间有效**；要跨调用持有，必须自己在 AS3 侧保住引用（且仍不保证 C 堆里的副本被追踪）。

### 6.3 回调重入与异常边界

见 §4.7 的四条。核心：**异常不得穿过 C 帧**，`setjmp`/`longjmp` 两半不可混用。

### 6.4 封闭编译面 / 去虚化

见 §4.7 第 4 条。**待审查**，不得预设「无影响」。

### 6.5 浮点口径

`-ffp-contract=off` 是**语义旗标**，不是优化项（AGENTS §2.4）。FFI 调用不改变这条：
C 函数内部的浮点行为由**那个库**决定，我们管不了，也不该假装管得了。
`Number`↔`double` 直传不引入额外舍入；`float` 参数会（§4.2）。

### 6.6 平台 ABI 差异

| 差异 | 影响 |
|---|---|
| x86-64 SysV vs Windows x64 调用约定 | 前 4/6 个整型参数走寄存器 vs RCX/RDX/R8/R9；**由 C 编译器处理**，我们不手写 |
| `long` 宽度 | Linux/macOS 64 位、Windows 32 位 ⇒ **`size_t`/`long` 一律用 `uint64` 显式声明并按端实测** |
| 结构体对齐/填充 | §4.6 |
| 32 位目标（windows-x86） | 指针 32 位；`uintptr_t` 转换要正确 |
| `libm` 是否独立 | macOS 在 `libSystem` 里 |

**每一端都要实测**，不能「按构造应该一样」就宣称对齐（这是项目既有纪律）。

---

## 7. 跨端：仅 native

| 目标 | 行为 |
|---|---|
| `native` | 支持（开关开启后） |
| `wasm`（WASI） | **前置拒绝**：WASI 沙箱里没有宿主符号可解析 |
| `web`（emcc） | **前置拒绝**：浏览器沙箱同上 |

拒绝文案按 `svg`/`raw` 的先例（`FEATURES.why`），在 **codegen 前**退出，直说缺什么：

```
feature 'ffi' is not available with --target wasm
  a wasm sandbox has no host symbols to resolve; [Native] declarations cannot link there
```

**不是**抛一屏 `undefined symbol`。这正是标准 (c) 的要求。

---

## 8. 分里程碑

每个里程碑独立过 DoD（AGENTS §4）：`examples/*.as` + 断言回归 + 双语文档同步 + 版本递增。
**一个里程碑一个阶段号**，按 `TODO.md` 的编号规范取已用最大 +1。

| 里程碑 | 范围 | 验收示例（拟定） | 关键钉子 |
|---|---|---|---|
| **M1** | 标量（`Number`/`int`/`uint`/`Boolean`/`int64`/`uint64`）+ `String` 入/出 + `void`；`--features ffi` 闸门；撞名守卫；默认关闭硬报错 | `examples/ffi-math.as`：调 `sin`/`pow`/`fabs` 与 AS3 `Math` 对账 | 开关未开硬报错、wasm 前置拒绝、`extern` 逐字发射、`static` 裁剪后调用点仍在 |
| **M2** | `ByteArray` 借出 + 不透明指针（`uint64`）+ 返回字符串拷贝 | `examples/ffi-file.as`：`fopen`/`fread`/`fclose` 读一个文件，与 `FileStream` 对账 | 借出指针不拷贝、返回字符串是拷贝、空 `ByteArray` 守卫 |
| **M3** | 结构体（字节布局 + C99 自检） | `examples/ffi-struct.as`：`clock_gettime` 填 `timespec`，与 `Date` 对账 | 布局自检负例（声明大小错 ⇒ 编译期红）、跨端 `sizeof` 实测表 |
| **M4** | 回调（stub 池）+ varargs | `examples/ffi-callback.as`：`qsort` 用 AS3 比较器排 `ByteArray` 里的 int32 | 槽耗尽报明、异常不穿 C 帧、槽表是 GC 根、varargs 提升 |

**M1 之前必须先做的两件事**：

1. **`adl` 对照基线**：本文 §1.2 只测了 `mxmlc` 的**编译期**拒绝。运行期对照（同一份数学结果
   AIR 侧怎么算）要在 M1 建起来，否则「对账」无从谈起。
2. **去虚化重审**（§6.4）：M4 之前必须给出结论，不能拖到实装后。

**每个里程碑收尾的文档同步**：除本文与 `enhancements.md` §4.6 外，**必须**往
[`compile.md`](compile.md) §3.4.2 的具名开关表加 `ffi` 行、核对该节报错例的 `known:` 列表与
`knownFeatures()` 一致，并同步 §3.4.2.1（`--air-app` 持久化）、§4（清单 `features` 取值）、
`enhancements.md` §1.4 那张表、两份 README 与 `TODO.md`。完整清单与理由见
[`lottie.md`](lottie.md) §8.2（两条增强共用同一套同步义务）。

---

## 9. 风险与待实测清单

| # | 项 | 性质 | 归属 |
|---|---|---|---|
| 1 | 签名与真实库不一致 ⇒ UB | **不可兜底**，只能报明 | §6.1 |
| 2 | 结构体声明与真实头文件不一致 | **不可兜底**（header-free）；glue 是唯一真校验路径 | §4.6 |
| 3 | `float` 参数的精度损失是否需要显式 `lossy` 标注 | **待实测/待定** | §4.2 |
| 4 | 空 `ByteArray` 的 `data` 是否 `NULL`、是否插守卫 | **待实测** | §4.4 |
| 5 | 前导里是否已有 `uintptr_t` 等价定义 | **待核对** | §4.5 |
| 6 | clang 在 header-free 声明下对 `printf` 的内建格式检查是否生效 | **待实测** | §4.8 |
| 7 | 回调对封闭编译面/去虚化的影响 | **待审查** | §6.4 |
| 8 | 跨线程回调 | **首版明确不支持** | §4.7 |
| 9 | 位域 / `#pragma pack` / 柔性数组 / 嵌套结构体 | **首版明确不支持** | §4.6 |
| 10 | 各端 `long`/`size_t` 宽度与结构体对齐 | **逐端实测**，不得按构造宣称 | §6.6 |
| 11 | 回调槽上界 N=64 是否够用 | **待实测**（按真实用例定） | §4.7 |
| 12 | `adl` 运行期对照基线 | **M1 前必须建** | §8 |

**明确不做**（不是「暂缓」，是范围外）：`dlopen`/动态加载、libffi、运行时 trampoline、
C++ 修饰名直调、自动头文件解析。前三个违反零第三方依赖或 header-free；后两个违反职责边界。

---

## 10. 文件索引与现有文档关系

| 文件 | 关系 |
|---|---|
| [`enhancements.md`](enhancements.md) §4.6 | **前身正文**（4 行）。本文是展开；判据与五条标准仍以那份 §1/§2 为准 |
| [`enhancements.md`](enhancements.md) §1.4 | 具名开关规则（`--features`）；FFI 是第 7 个名字 |
| [`ane.md`](ane.md) | ANE/FRE 的完整口径（920 行）。选路见 §2 |
| [`compile.md`](compile.md) **§3.4.2** | **具名开关表 + 未知名字报错例：实装 `--features ffi` 时必须加行并核对 `known:` 列表**。该表自称「全部」，漏行即正文说谎（同 [`lottie.md`](lottie.md) §8.2） |
| [`compile.md`](compile.md) §4 | 构建清单字段（`link-libs` 等）。FFI 复用，不新增 |
| [`c-naming.md`](c-naming.md) | 保留名表与消歧。FFI 符号是**新豁免类别**，实装时须登记 |
| [`flash-data.md`](flash-data.md) §10.1 | `vendor/sqlite_glue.c` 范本 —— glue 逃生舱怎么写 |
| `TODO.md:21093` | E11 清单行（未排期）。实装时按阶段更新 |
| `src/build.ts:1177` | `FEATURES` 注册表 —— `ffi` 名字登记处 |
| `src/ast.ts:44` | `Metadata` —— `[Native]` 的载体 |
| `src/runtime.ts:751` | IOKit `extern` 先例 —— 「直调宿主 C」已在发生 |
| `temp/ffidoc/P{1,2,3}.as` | §1.2 的 `mxmlc` 探针 |

**本文不复制**易漂移的完整清单（保留名表、清单字段全表、GC 类型账目）——那些各有权威文档，
本文只指向它们。