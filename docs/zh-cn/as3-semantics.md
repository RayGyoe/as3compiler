# AS3 语义查证基准

> 本文档是本编译器实现新特性前的**权威语义查证清单**，补齐 AGENTS.md §2.4「语义红线」所依赖的
> 规范来源，杜绝「凭记忆或 C 行为反推 AS3 语义」。
>
> **凡实现新特性，先查下表对应的权威源，把 AS3 与 C 的语义差异写进注释，再编码。**
>
> 结构：§1 权威源、§2 红线速查、§3 决策分歧点（**怎么和 AIR 对齐**）是主体；§4 保真与增强原则、
> §5 增强待做补上另一半（**对齐之外什么算增强**）。

---

## 1. 权威规范来源（分级）

### 第一级：语言正典（语法 + 类型系统 + 语义）

| 来源 | 覆盖内容 | 用途 |
|------|---------|------|
| [ES4 draft 规范（2006-01）](http://archives.ecma-international.org/2006/misc/es4lang-Jan06.pdf) | 语法、类型系统、名字解析、强制转换语义 | **主参考**——AS3 的语法与类型系统正典 |
| [ECMA-262 第 3 版（ES3, 1999）](https://ecma-international.org/wp-content/uploads/ECMA-262_3rd_edition_december_1999.pdf) | ES 基线（AS3 搭建其上） | 数值转换规则 `ToInt32`/`ToNumber`/`NaN`/`Infinity` 等的出处 |

### 第二级：对象模型与运行时语义

| 来源 | 覆盖内容 | 用途 |
|------|---------|------|
| [AVM2 Overview（Adobe, 2007）](http://hackipedia.org/raw/File%20formats/Containers/F4V,%20Flash%20Video/ActionScript%20Virtual%20Machine%202%20(AVM2)%20Overview%20by%20Adobe%20(2007-05).pdf) | 对象模型：trait/slot、多名字（multiname）、分派、verifier 时代语义 | 我们只借鉴**语义**，不生成 ABC 字节码 |
| [avmplus 源码](https://github.com/adobe/avmplus)（或 [adobe-flash 镜像](https://github.com/adobe-flash/avmplus)） | 参考实现「实际怎么做的」 | **tie-breaker**：规范含糊时的最终裁决 |
| [Ruffle 源码](https://github.com/ruffle-rs/ruffle)（`core/src/events.rs` / `display_object/interactive.rs` / `avm2/events.rs` 等，本地快照见 [`as3-docs/`](as3-docs/README.md)） | `flash.events.*` / `flash.display.*` 的**事件流、命中测试、焦点**参考实现 | **GUI/事件语义的 tie-breaker**：ES4/AVM2 Overview 不覆盖显示列表事件流，此领域以 Ruffle 与 avmplus 同级裁决 |

### 第三级：标准库与实用语义

| 来源 | 覆盖内容 | 用途 |
|------|---------|------|
| [AS3 语言参考（AIR SDK）](https://airsdk.dev/reference/actionscript/3.0/) | 标准库 surface 与内建类行为 | 已由 AGENTS.md §2.4 引用，本编译器现有约定 |
| [AS3 开发者指南 PDF](https://help.adobe.com/en_US/as3/dev/as3_devguide.pdf) | 内建类行为、语言用法 | 辅助 |
| [Apache Royale AS3 文档](https://apache.github.io/royale-docs/features/as3) | 现代、去 Flash 的 AS3 用法 | 参考「无 Flash 依赖」的实用语义 |

### 来源冲突时的优先级

```
AGENTS.md §2.4 语义红线（已定的硬性决策）
  > ES4 draft  >  AVM2 Overview  >  avmplus 行为  >  AS3 参考文档
```

> 对于 `flash.display.*` / `flash.events.*` 的**显示列表事件流、命中测试、焦点**语义，ES4 draft 与
> AVM2 Overview 均无详细覆盖，此领域以 **Ruffle 源码与 avmplus 同级**作为 tie-breaker（Ruffle 是社区
> 公认最忠实的开源实现，其 `interactive.rs` 的 `Avm2MousePick` 三态机、`handle_clip_event` inside-out
> 分发等算法是文档讲不清、只能看实现才能对齐的边界语义）。映射草案见 [`as3-docs/mapping.md`](as3-docs/mapping.md)。

本项目**不设「偏离 AS3」的决策层**——铁律是「AS3 语义优先于 C 语义」，不引入空安全、泛型具体化
等任何对 AS3 语义的偏离。

---

## 2. AS3 语义决策速查（与红线对照）

以下为 AS3 语义中「必须忠实实现」的高危点，直接对应 AGENTS.md §2.4 红线表（状态截至 v0.4.2）。

| AS3 语义 | 规范出处 | 我们的红线 | 状态 |
|---------|---------|-----------|------|
| `/` 恒为 `Number`（`int/int` 也是浮点） | ES4 draft + ECMA-262 §9 | 一律提升 `double` 再除 | ✅ 已实现 |
| `%` 的**零除数**有定义（AVM2 `OP_remainder` 不 trap）：`5 % 0` 得 **NaN**（是 `Number`），而 `var r:int = 5 % 0` 得 **0**（int 接收时 NaN 强制为 0）；`INT_MIN % -1` 得 **0**；非零除数时 `int % int` **是 int**（`(7 % 3) is int` == true）、`-7%3=-1`、`7%-3=1` | ES4 draft + AVM2；adl（AIR 51.4.1）实测（除数取数组元素使其不透明） | `int % int` → `as_int_rem`、`uint % uint` → `as_uint_rem`（`b==0` → 0、`INT_MIN % -1` → 0）；混合/Number 走 `fmod`（`fmod(x,0)` 本身就是 NaN，与 AS3 一致） | ✅ 已实现（阶段八十九·三十一） |
| `+` 遇字符串自动装箱拼接 | ES4 draft（ToPrimitive：任一侧为 String 即拼接；对象默认 hint → toString） | 静态任一侧是 `String` 走 `as_str_concat`/`as_str_from_*`；任一侧是 `any`/`null`（含 `*`、数组元素、动态属性）走**运行时**助手 `as_add_v`（按运行时 tag 判拼接 vs 相加，结果 box 成 `any`）。**禁止**把动态值直接当数字相加——`var a:Array=["x","y"]; a[0]+a[1]` 曾得 `0`，现得 `"xy"` | ✅ 已实现（阶段八十九·三十四；**对象**的文本自阶段一百一十二 起派发虚 `toString()`，见下一行；`Array`/`Function` 箱仍是 `as_v_str_val` 的简化名，故 `[Array] + 1` = `[Array]1` ≠ AS3 的 `1,21`，属已知简化） |
| **对象 → 字符串**一律走虚 `toString()`；未被覆写者得 AIR 的 `[object <本地类名>]`（不是 C 标识符） | AS3 参考 `Object.toString` + adl 12 例逐字对照（`temp/strprobe/`） | `as_obj_to_str` 经 **vtable 的 `toString` 槽**派发（`as_vtable_header` 与既有 vtable 尾部逐字对齐，故同一读取器同时服务生成类与预置箱 vtable）；默认 `Object.toString` = `as_obj_default_str`（按 `fqn` 取 `::` 之后）；`as_v_str_val` 的 object 分支同样派发；`String(x)`/`x+"b"`/`x.toString()`/数组元素/Dictionary 值全部命中同一条路 | ✅ 已实现（阶段一百一十二；`examples/strcoerce.as`，12 例与 adl 逐字相同） |
| 字符串 `==/!=` 是值比较 | ES4 draft | `strcmp` | ✅ 已实现 |
| **String 索引一律是 UTF-16 码元**：`length`/`charCodeAt`/`charAt`/`substr`/`substring`/`slice`/`indexOf`/`lastIndexOf`/`split("")` 同属一个索引空间；一个 astral 字符是 **2** 个码元，`charAt` 取到其中一半时是 1 码元的串 | AS3 参考 + `adl 51.4.1` 同源双端 **44 条断言**（`temp/g38u16/air/AirT2.as`，两臂逐行相同） | **存储仍是 UTF-8**，只翻译索引空间：`as_str_len`（ASCII 走字级快路，且**按指针记忆**——这是「`for (...; i < s.length; ...)` 不必做循环外提也线性」的原因）、两槽游标 `as_u16_locate`（升序扫描只走一遍）、`as_u16_take`（切在 astral 中间时两侧各发半个，C 侧 CESU-8）、`as_u16_decode` 的 4 字节分支**不加 0x10000**（payload 本身就是码点；加错会把 U+1F600 读成 U+2F600）。字节偏移切片保留为 `as_str_substring_b`，只服务索引域本来就是字节的两处：正则引擎的 match span、`TextField` 行表。缓存（游标 + 长度记忆）在**清扫每释放一块**与周期结束时作废——否则被复用的地址会让旧条目替新串作答 | ✅ 已实现（阶段三百九十；`examples/string-utf16-index.as` 44 断言 + `unit: emit/StringUtf16Index` 23 钉）。实测（`temp/g38/bench2.c`，200 字符）：`.length` ASCII **1.3ns**（原 1.5）、CJK **1.25ns**（原 1.3，但**答案是错的**：报 600 而非 200）、整串扫描 CJK **591ns**（原 808）、分词 CJK **328ns**（原 316）。**残留**：`TextField` 的编辑索引（`caretIndex`/选区/行表）仍是字节域，见 §3.2 已记账缺口。**表示变更已裁决（2026-11-19，阶段四百四十六 收尾复核）：不改 UTF-16 存储** —— `benchmarks/strings` 我们 202 ms、AIR（UTF-16 存储）904 ms，两者差别正是这两种表示；在 UTF-8 上模拟码元的语义税（G38 的 +18%）已由 ASCII 快路径 −12.3% 与 `gc_find_block` 探针 8→32 −17% 抵平 |
| `Number` 未初始化默认值 = **`NaN`** | ES4 draft + AVM2 | `defaultInit` 的 `number` 分支输出 `NAN` | ✅ 已实现（emit.ts `defaultInit`） |
| `int`/`uint` 默认值 = `0`，`Boolean` = `false` | ES4 draft | 类型一经推断不可变 | ✅ 已实现 |
| `String` 默认值 = `null`，引用类型 = `null` | ES4 draft | 已按 `null` 处理 | ✅ 已实现 |
| **可编辑文本的键入是「事件先于编辑」**（`keyDown` → `textInput` → 插入 → `change`），且两个事件都**可取消**：取消 `keyDown` ⇒ 整次文本都不派发；取消 `textInput` ⇒ 不插入不 `change`；改写 `e.text` **不**改变实际插入的文本 | AS3 参考（`TextEvent.TEXT_INPUT` 在插入前派发、`Event.CHANGE` 在文本真的改变后）+ `adl 51.4.1` 实测 | `Stage_dispatchKey`（keyDown 抑制位 `as_key_text_suppressed`）→ `as_tf_insert_text`（派 `textInput`、查 `cancelled`、按 `maxChars` 截断插入、`change`）；`EventDispatcher_dispatchEvent` 返回 `!cancelled` | ✅ 已实现（emit.ts；证据 `temp/editprobe/`） |
| 键盘与文本是**两条通道**：`KeyboardEvent.keyCode/charCode` 是按键，组合字符（非 US 布局/Option/IME）走 `TextEvent.TEXT_INPUT` | AS3 参考（`KeyboardEvent` vs `TextEvent`） | glue 把 `SDL_KEYDOWN` 发到 `on_key`、`SDL_TEXTINPUT` 发到保留类型 `textInput`（+ `sk_window_text_take` 取字节），由 `Stage_dispatchText` 进同一条插入路径 | ✅ 已实现（native）；**残留**：keyDown 的 `charCode` 仍按 US 基键近似（见 `TODO.md`） |
| `is`/`as` 是**运行时类型测试**（基于真实类身份） | ES4 draft + AVM2 | vtable `super` 链做 RTTI + 基本类型 `any` tag 运行时 | ✅ 已实现（对象 + 基本类型 + `any`） |
| `switch` 仅 `int`/`uint` 原生 fall-through，其余降级 `if/else` | ES4 draft + AS3 参考 | 非整型判别式降级严格相等链 | ✅ 已实现 |
| 默认参数值在**声明作用域**求值且须是编译期常量：`function f(x:int = K)` 的 `K` 取**被调方**类的常量 / 实例 `const` / 文件级 `const` / 常量算术 / `Math.PI`；调用方的同名局部或同名类常量**不**参与；实例字段、getter、方法调用、`this.v` 是编译错误 | `mxmlc` + `adl 51.4.1` 实测（`temp/refdefault/probe.cjs` c1–c20、`probe2.cjs` d1–d12） | `emitDefaultValue` 临时切到声明类作用域（清局部栈、禁用 `this`、无接收者），实例 `const` 折成初值 | ✅ 已实现（阶段四百九十八） |
| `a && b` / `a \|\| b` **返回操作数的值**（不是 C bool），且**短路透传的那个操作数不得被强制转换到另一侧的静态类型**（`var r:* = (ow > 1 && c && s && s.length > 1)` 在 `ow=0` 时结果就是 Boolean `false` 本身） | ES4 draft（§11.11/§11.12 逻辑运算符语义，同 ECMA-262）+ `adl 51.4.1` **4 轮 26 例**双端实测（`temp/logicrepro/`，`adl-truth.txt`） | `emit.ts` 的 `&&`/`\|\|` 分支只在**同类**（`bool && bool` / `int && int` / `Object \|\| Object`）与 **numeric** 时统一到具体 C 类型；**任一侧是 `any` 就两侧装箱成 `as_value`**（透传原样、不解箱）；`bool && bool` 仍走 C `&&` 快路径（避免左嵌套链指数展开）。**禁止**把 `any` 与具体类型统一——`unifyType(any, T)` 取的是**较窄**的 `T`，会把透传值解箱 + 运行时类型检查，`bool && Array` 于是抛 `#1034 cannot convert false to Array`（`TweenLite.as:399` 的守卫链，air-native TweenDemo 崩溃真根因） | ✅ 已实现（阶段一百二十五；`examples/logical-value.as` + 单元组 `logical/OperandPassThrough`） |
| **空字符串是假值**（`Boolean("")` 为 false，且 `("" && "hi")` 得 `""`），条件上下文全族一致 | ES4 draft（ToBoolean）+ `adl 51.4.1` 实测（`temp/logicrepro/adl-truth2.txt`、`adl-truth3.txt`） | 静态 `String` 条件经 **`as_str_truthy(const char* s)`**（`s != NULL && s[0] != 0`），与 boxed 路径 `as_v_truthy` 的 tag-3 分支同口径；覆盖 `if`/`while`/`do-while`/`for` 条件、`!`、`?:`、`&&`/`\|\|`。**helper 取参而非内联**（内联会两次提及操作数 ⇒ `if (f())` 调两次）。**禁止**直接用 C 的 `char*` 非空测试（`""` 是非空指针 ⇒ 判真；修前 `("" && "hi")` 得 `"hi"`） | ✅ 已实现（阶段一百二十五；`examples/string-truthy.as` + 单元组 `logical/StringTruthy`） |
| 方法闭包**正确绑定 `this`**（提取 `obj.method` 得到永久绑定 `obj` 的闭包） | ES4 draft | `as_fn_make(..., __bound, (void*)obj)` 绑定接收者 | ✅ 已实现（emit.ts 方法值/闭包） |
| 同一函数体内的嵌套函数**互相可见、可互递归**（函数声明提升；`isEven`/`isOdd` 互调、`g()` 调 `pad()` 都合法），且构造函数体与类体静态块里的同形状也一样 | ES4 draft（函数声明提升）+ `adl 51.4.1` 实测（`temp/nsfair/`，四行输出与我们对齐） | 兄弟互调走共享激活 cell：结构体 `_cellN`（每同胞一个 `as_fn` 槽）+ 所属函数体开头的 `_cellN* cellN = _cellN_alloc();`。**四条能持有 cell 的函数体路径（方法/自由函数/构造函数/类体静态块）都必须发这一行**——阶段三百五十 之前构造函数与静态块没发，于是 cell 只有结构体没有实例，C 里 `cellN` 是未声明标识符 ⇒ 编译失败（不是运行期偏差） | ✅ 已实现（阶段三百五十；`examples/nested-sibling-fn.as` 4 行 + 单元组 `unit: closure/sibling-cells` 11 钉，含「每个 `_cellN` 必须在某处被分配」的不变量） |
| **深层闭包按引用捕获，且 cell 指针只沿「拥有者 → 需要它的闭包」向下穿**（三层以上嵌套时，最内层捕获**中间闭包**的局部也共享同一个槽，写回能被声明体看到） | ES4 draft（闭包捕获变量而非快照）+ AVM2 activation object | `emit.ts` `buildVarCells()`：Pass A 按「谁被**直接**子闭包捕获」建 cell 字段；Pass B 给每个闭包算「需要哪些 cell 的指针」，**只吸收拥有者位于自己之上的后代需求**（`isStrictAncestorBody`）—— 向上越过拥有者会让祖先引用一个只在别人函数体里声明的 `cellN`（曾报 `undefined variable 'cellN'`，编译期失败） | ✅ 已实现（`examples/reg-closure-ref.as` 第 9 段；全量 `node test.ts` 416/416） |
| 类默认**密封**（sealed），`dynamic class` 才允许 expando | ES4 draft + AVM2 | 密封类固定 shape（字段平铺 + vtable，未声明动态写抛 `#1056`）；用户 `dynamic class`（含子类，沿继承链传递 `isDynamic`）在结构尾部追加 `as_object* _dyn` 动态槽表，未命中静态 trait 时走 `as_dyn_get/set/del/has` | ✅ 已实现（通用 `dynamic class` 机制自阶段 89-36 起落地；`examples/dyn-prop.as` 与 `scripts/probe-subset.ts` 实测动态属性读写通过） |
| 数值强制转换：`int↔uint↔Number` 回绕、`Number→int` 截断；`NaN`/`±Infinity` → 0 | ES4 draft + ECMA-262 §9 | `as_to_int32`/`as_to_uint32` 对应 AS3 `ToInt32`/`ToUint32`（NaN/Inf → 0，避开 C `(int)` 强转 NaN 的 UB） | ✅ 已实现（emit.ts 位运算/强制转换 + runtime.ts 助手） |
| `for-in`/`for-each` 的集合表达式**只求值一次** | ES4 draft | 先发射一次临时（`hoistCollection`），否则 getter 反复执行甚至死循环 | ✅ 已实现（阶段八十九·十九） |
| `typeof` 是**运行时**算子，看值的动态类型（`var o:Object = 1` → `"number"`；函数值 → `"function"`） | ES4 draft | `Object`/接口槽走 `as_ptr_typeof`（按 vtable 判号），`any` 走 `as_v_typeof`；**不按静态类型折叠** | ✅ 已实现（阶段八十九·十九） |
| `super.m` 作**值**使用时绑定超类实现（`var f:Function = super.m` 不等于 `this.m`） | ES4 draft + AVM2 | 发射 `${owner}_${mname}__superbound` thunk，`env` 造型为超类指针，不经接收者虚表 | ✅ 已实现（阶段八十九·十九） |
| **脚本只有一个作用域**：顶层任意位置（块 / `if` / `for` init / `switch` case / `try`）的 `var`/`const` 与顶层声明同为脚本作用域属性，同一名字只有一个槽；闭包读的是**属性**（共享），不是创建时刻的快照 | ES4 draft（script scope ≈ 全局对象属性）+ AVM2 | `collectScriptDecls()` 扫**整个顶层语句树**提升为 C 文件作用域全局，同时作为 `emitModuleVars` 与闭包 `scriptVarNames` 的唯一来源；发射期「顶层且是模块全局 → 只赋值」 | ✅ 已实现（阶段八十九·三十四）。例外：顶层 `for-in`/`for-each` 的**循环变量**留块内局部（元素类型发射期才定） |
| `hasOwnProperty`/`in` 对**本类与所有超类**声明的任意 trait（字段、访问器（getter 或 setter）、方法）为 `true` | AS3 参考（对照 `mxmlc`+`adl` 实测） | `Object_hasOwnProperty` 委托 `as_dyn_has`（同步走 props/getters/methods/**setters**），保证两算子永不矛盾 | ✅ 已实现（阶段八十九·十九） |
| **实例成员引用按 super 链上「最近的声明」解析**——本类自己的**访问器**（getter 或方法）盖住祖先的**同名字段**；而更近的 **setter** 只支配**写**、不遮蔽**读** | ES4 draft（沿 trait 链解析）+ AVM2 trait 解析 | `src/symbols.ts` 的 `shadowedForRead(cls, fieldOwner, name)` 沿 super 链**逐层**判定（走到声明该字段的那个类为止；**中间层**声明的 getter/方法同样生效 ⇒ `Entity`/`Mesh` 这类静态类型也对），`src/emit.ts` 五处解析点（3 处读取：成员访问 `obj.p` / 类内裸标识符 `p` / `Class` 型槽；另 2 处在 `walkInferType` 的类型推断侧，使推断与发射同答案）命中即跳过 `fields` 里的**扁平化**条目。**读侧刻意排除 setter**：内置类把 AIR 的**访问器对**保留为**存储字段**（`DisplayObject.x/y`），近处只有 setter 时**没有**祖先 getter 可回落（away3d `View3D` 的 `override set x` 之后在体内**读** `x` 正因此）。**触发实例**：`Intermediate_MD5Animation` 的 `#1009`——`ObjectContainer3D.get parent()` 被内置 `EventDispatcher` 的**同名字段 `parent`**（显示列表祖先链接；AIR 的 `EventDispatcher` 无此成员）盖住，而该槽 away3d 从不赋值 | ✅ 已实现（阶段一百二十三；示例 `examples/member-shadow.as` + 单元组 `reflection/MemberShadow`） |
| **点链的首段若是作用域内变量，整条链是「值上的成员走查」，不是包路径**（`var pkg:Object = null; pkg.C.field` ⇒ `#1009`） | ES4 draft（声明名遮蔽包名）+ `adl 51.4.1` 实测（`temp/fqnadl/`） | 单一判定 `chainRootIsValue`（`scopes` + `moduleScope`）挂在三处入口：全限定名静态读、全限定名的 Class 值解析、`classRefName` 裸名分支。把链当类引用会**静默读出静态值**，是最坏的一类错。`unit: fqn/BracketAndShadowing` 6 钉 | ✅ 已实现（阶段三百二十六） |
| **`Cls["name"]` 与 `Cls.name` 是同一个 trait 查询**（AIR 走类对象表） | AS3 参考 | 字符串**字面量**键在编译期规约成点式（先于接收者发射）；**计算**键仍走运行期 `as_class_member_value` —— 那张表只收 emit 阶段定型过的名字，故用户类的计算键读回 `undefined`（见 `TODO.md` 遗留表） | ✅ 字面量键已实现（阶段三百二十六），计算键为已登记残差 |
| **值位置的类名一律是真正的 Class 值**：`String`/`Number`/`int`/`uint`/`Boolean` 包装类、接口（`IEventDispatcher`）、`Vector.<T>`、`Function`/`Class` 都能取值、赋给 `Class` 槽、`is Class` 成立；每个都是**独立的类对象**（`V.<int> !== V.<uint>`），`getQualifiedClassName` 是反射全名（`__AS3__.vec::Vector.<int>`、`flash.events::IEventDispatcher`） | AS3 参考（类名是表达式）+ `adl 51.4.1` 实测（`temp/gprobe` A/B/C/N 系列、`Main6`/`Main7`） | `ast.ts` 的 `VectorClass` 节点 + `as_class` 的 `iface`/`vecfqn` 两槽；包装类与 `Function`/`Class` 走注册表项。`is` 的数值类值用**值域**判定（`5.5 is <int class>` 是 false，不是「box tag 是 Number」），接口类值走对象的接口表，`Vector.<T>` 走反射名精确匹配 | ✅ 已实现（阶段三百三十三；`examples/builtin-class.as` 第 10~13 节 + `unit: reflection/ClassValues`） |
| **数值的反射名是值域判定，不是静态类型**：`getQualifiedClassName` 对 int / Number / uint 一律按**值**回答 —— 整数值落在 **[-2^28, 2^28-1]** 给 `"int"`，其余给 `"Number"`；`-0.0` 是窗口内唯一例外（给 `"Number"`，而 `+0.0` 给 `"int"`）；`"uint"` **永不出现**（`uint(5)` 给 `int`、`uint.MAX_VALUE` 给 `Number`），尽管 `5 is uint` 为真。`Dictionary` 报 `flash.utils::Dictionary`（父类仍 `Object`）；`Vector.<接口>` 的元素名带包限定名（`flash.events::IEventDispatcher`），与类元素同口径 | `adl 51.4.1` 实测（`temp/qcn/` Main/Main2/Main4~Main7/Main12：字面量、变量、动态槽、数组元素、计算出的 double 全部按值回答；窗口边界 268435455/268435456/2147483647 逐个量过） | 窗口是 **2^28** 而非 int32：AVM2 的 int 原子用 3 个低位做 tag（32 位字），int 探针在 `2^28` 处饱和 —— 照 int32 写会与 AIR 在「大于 2^28 的 int 变量」上系统性不一致。实现是 `as_get_qualified_class_name` 的 tag-1 分支（`d == floor(d)` + 窗口 + `signbit` 排除负零）；`x is int` 保持自己的 int32 值域口径（`as_v_is_int32`），两者在 AIR 里本来就不是同一个问题。`GCT_DICT` 在 `qcn` 侧报 AS3 名、在 `qscn` 侧仍是 `Object`；Vector 元素名对接口改查 `interfaces` 表的 `reflectFqn`；`describeType(1).@name` 走同一个判定（`int`），`1.5`/`2^28` 仍是 `Number` | ✅ 已实现（阶段三百三十四；`examples/reflection-name.as` + `unit: reflection/NumericNameCaliber`） |
| **`Math.round` 是 ES3 的 `floor(x + 0.5)`，不是 C 的 `round()`**：`round(-0.5)` 是 **+0**（C 给 -1）、`round(-2.5)` 是 **-2**（C 给 -3）、`round(0.49999999999999994)` 是 **1**（C 给 0，因为 x+0.5 在 double 里先舍入成 1.0）；`NaN`/`±Infinity` 原样通过 | `adl 51.4.1` 实测（`temp/qcn/Main8.as`：14 个取整样本 + `1/r` 符号，逐行对照） | `emitMathMethod` 的 `round` 分支发 `floor((x) + 0.5)`。**只有这一处**取整口径不同：`ceil`/`floor` 与 AIR 在负零上已一致（`ceil(-0.5)` / `floor(-0.0)` 都是 `-0`） | ✅ 已实现（阶段三百三十四；`examples/math-round.as`） |
| **一个类的接口集合是它全部父类型声明的接口**：`EventDispatcher implements IEventDispatcher` ⇒ `new Sprite() is IEventDispatcher`、`x as IEventDispatcher` 对每个显示对象都为真 | AS3 参考（继承关系包含接口）+ `adl 51.4.1` 实测（`temp/gprobe` B 系列） | `symbols.ts` 把内建 `EventDispatcher` 的 `implements` 记成 `['IEventDispatcher']`，`info.implements` 的 `[..., ...super]` 合并让它沿继承链传下去；**每个类发自己的**接口 vtable（槽按**运行时类**的最近实现解析），查表 `as_iface_lookup` 保持**浅层**、不沿 super 链走——否则子类重写接口方法后会打到父类实现（静默错误派发） | ✅ 已实现（阶段三百三十三，修掉一个 AIR=true / 我们=false 的真 bug） |
| **括号读的接收者是实例属性（访问器）时，它仍是「值上的动态读」**：`base["nope"](...)`（`get base():TextureBase`）在 AIR 上抛 `ReferenceError #1069`，被调用方 catch；把它当类引用则是**编译期**错 | AS3 参考（裸名先解析到本类 trait，属性就是值）+ `adl 51.4.1` 实测；触发实例是 Starling `ConcretePotTexture.uploadAsync` | `varInScope` 同时认**实例访问器**（`findGetter`/`findSetter`，沿 super 链），于是 `chainRootIsValue` 闸门让字面量键**不**规约成点式，读落到 `as_dyn_get` | ✅ 已实现（阶段三百三十二；`unit: fqn/BracketAndShadowing` 7 钉 + `examples/fqn-static` ⑧ 段） |
| **动态读的解析顺序 = 逐层链上「最近的声明」**，与 trait 种类无关：某一层声明了该名字（字段 / 访问器 / 方法）就停在该层；**基类的字段不能压过派生类的 getter** | `adl 51.4.1` 实测（`f["parent"] === f.parent`，`File.parent` 是 getter 而 `EventDispatcher.parent` 是内部链接字段） | `as_dyn_get` 每个 vtable 层依次查 `props` → `getters` → `methods`，命中即返回，**只有一个链回边**；Proxy / `Object` / Array 子类 backing / `_dyn` 槽表兜底留在链后。`unit: reflection/DynGetTraitPriority` 钉住「链只走一遍」，防止退回成「整条链字段 → 整条链 getter」 | ✅ 已实现（阶段三百二十四） |
| 访问器属性可被**动态写入**（`o["alpha"] = v`，`o:Object`） | AS3 参考 | vtable 头部带 `setters` 反射表，`as_dyn_set` 查完 props 后走 setters 再回落动态槽 | ✅ 已实现（阶段八十九·十九） |
| **动态写一个「存在但不可写」的名字有专门的错误号**（`adl 51.4.1` 实测）：只读访问器（本类或继承来的）→ `ReferenceError #1074 "Illegal write to read-only property <key> on <接收者类>."`；方法名 → `ReferenceError #1037 "Cannot assign to a method <key> on <接收者类>."`；两者都不是（真正的未知名字、密封类）→ 原来的 `#1056 "Cannot create property …"`。三条都写**接收者**的类（`type` 写在 `ScreenMouseEvent` 上就报 `ScreenMouseEvent`，尽管 `Event` 才是声明者） | AS3 参考 + `adl 51.4.1` 实测（`temp/smeprobe/adl4.txt` 十例） | `as_dyn_set` 在「字段/访问器逐层走查」之后、`_dyn`/Array/proxy 兜底**之前**依次查 `getters` 与 `methods` 反射表，命中即抛 `as_throw_readonly_set`/`as_throw_method_assign`（都按 `hv->fqn` 报）；静态类型写入则由 codegen 直接报错 `cannot assign to read-only property 'X' of 'Y'`（`mxmlc` 的「属性 X 为只读」） | ✅ 已实现（阶段二百五十八；`unit: emit/ScreenMouseEvent` 三钉 + `examples/screen-mouse-event.as`）。**阶段三百二十五 收口**：`Event.type`/`bubbles`/`cancelable`/`target`/`currentTarget`/`eventPhase` 改为私有存储 + 只读访问器，动态写走同一条 `#1074`、静态写编译期拒绝；**残留**只剩三个内部传播标志（`cancelled`/`propStopped`/`immStopped`，见 `TODO.md`） |
| `Object`/接口槽内的原始值（`var o:Object = 1`）需**自动装箱**，取出时再拆箱 | ES4 draft + `adl 51.4.1` 的 26 格真值 A/B（`asaotui/probes/g9-adl/`） | `as_value_to_obj`/`as_obj_to_value` 成对；每个装箱类型有自己的 `GCT_*` 标记与 `gc_scan` 分支 | ✅ 已实现（阶段八十九·十九，含 boxed `Boolean`/`Function`）· ⚠️ **条件上下文与 `Boolean(o)` 一律先解箱**（阶段二百四十八补齐 `Boolean()` 这一个入口）：装箱后的 `false`/`0`/`NaN`/`""` 都是**非 NULL 对象**，指针测试会把它们判真；修后两臂 26 格 **0 差异**，钉子 `examples/object-truthy.as` + `unit: emit/ObjectTruthy` |
| **单参数类调用 `Type(expr)` 不是 C 强转**：native Error 家族（`Error`/`TypeError`/`RangeError`/`ArgumentError`/`SyntaxError`/`ReferenceError`/`DefinitionError`/`VerifyError`/`EvalError`/`URIError`/`UninitializedError`/`SecurityError`）、`RegExp`、`Namespace` 是**构造**（等价 `new`：`TypeError(5).name == "TypeError"`、`RegExp("a").source == "a"`、`Namespace("u") is Namespace`），而 `flash.errors.*` 子类（`IOError`/`EOFError`/…）与**用户 Error 子类**及其它一切类是**运行时强制转换**（`null`/`undefined` → `null`、同类或子类实例 → 该实例、否则 `#1034`） | AS3 参考（`Object`/`Error` 系列构造器）+ `adl 51.4.1` 实测（`temp/errcall`·`errcall4`·`errsub`·`errnew`；构造集合用**显式名字表**，**不是** superclass 链 —— 子类实测都 coerce） | `emit.ts` 的 `constructsOnCall()` 分流：构造走 `emitNew(...)`；其余走 **`((T*)as_v_req_inst(box(arg), &T_vt, "fqn"))`**（与「动态值落进具体类型槽」**同一条**运行时规则，不再另立一套）。**禁止**发裸指针 cast —— `(Error*)("msg")` 把字符串体当对象装箱，`catch (e:Error)` 读 vtable 即 **SIGSEGV**（talkmed-meeting「关窗即崩」的真根因；全仓 **473 处**非 `new` 的 `Error(`；无 `new` 的 `Date(…)` 因 `Date.toString` 是既有缺口，按 §2.5 **编译期响亮拒绝**） | ✅ 已实现（阶段一百五十二；`examples/error-call.as` 38 例、adl 侧 38/38 PASS + 单元组 `unit: emit/ClassCall` 16 钉） |
| **`new RegExp(不可编译的模式)` 不抛异常，得到「永不匹配」的对象**（ES3 说 SyntaxError，AIR 不抛）：对象照常存在、`source` 原样保留、`test`→`false`、`exec`→`null`、`String.replace/match/search` 视作无匹配 | AS3 参考 + avmplus 源码：`core/RegExpObject.cpp::completeInitialization` 调 `RegExp::compile()`（`core/RegExp.cpp` 把 PCRE2 报错写进 `*errorptr`）后**从不回读**该错误，`m_compiledData` 为空 ⇒ `exec()` 走 PCRE1 分支拿 `PCRE_ERROR_NULL` ⇒ `< 0` ⇒ 无匹配 | 构造侧**不抛**：`RegExp_ctor` 只记 `as_regex.err`；消费侧必须**先查 err**（`as_regex_search` 开头 `if (re == NULL \|\| re->err) return -1;`、`RegExp_exec`/`RegExp_test` 同理），否则零指令程序会「在 0 处匹配」；另：**顶层孤立的 `)` 必须记成编译错误**（PCRE2 `unmatched closing parenthesis`），否则序列编译器悄悄停在 `)` 会退化成「处处匹配空串」，`replace` 会把替换串插进每个字符之间 | ✅ 已实现（`examples/regexp.as` 14 例 + 单元组 `unit: runtime/RegExpInertConstruction` 8 钉）。真应用证据：talkmed-meeting 实时翻译的 `AISubTitleSetupWindow.sqliteEscape` 每句都构造 `new RegExp("[")`，此前因抛 `SyntaxError` 打断识别消息，字幕永远不显示 |
| 内建属性若 AS3 定义为**访问器**（如 `ByteArray.length`），赋值需触发副作用（重分配） | AS3 参考 | 同时在 `fields`（C 结构体需要）与 `getters`/`setters` 注册，手写 getter/setter | ✅ 已实现（阶段八十九·十九） |
| 构造函数实参（含副作用）**只求值一次**（`new XML(ba.readUTF())`） | ES4 draft | 单次求值 C 助手（`as_xml_parse_str_checked`），不用临时变量提升（会改变短路/三元/循环条件内的求值时机） | ✅ 已实现（阶段八十九·十九） |
| GC：写入**新生 GC 块**（尤其扩容 `memcpy`）的指针必须重新置灰 | 本项目 GC 不变式 | `gc_write_barrier`/`gc_write_barrier_value`；详见 [`gc.md`](gc.md) §6.5.1 | ✅ 已实现（阶段五十七 GC-4 增量标记的 Dijkstra 写屏障；`src/runtime.ts` 的 `gc_write_barrier`/`gc_write_barrier_value`，设计见 [`gc.md`](gc.md) §6） |
| `Context3DClearMask` 是 **uint 位掩码**（COLOR=1/DEPTH=2/STENCIL=4/ALL=7），不是字符串 | AS3 参考（adl 实测，`temp/refcheck/Mask.as`） | `intConstClass('Context3DClearMask', {...})`；`clear(..., mask)` 按位与 | ✅ 已实现（阶段八十九·二十；`src/symbols.ts` 的 `intConstClass('Context3DClearMask', {COLOR:1, DEPTH:2, STENCIL:4, ALL:7})`，`examples/stage81.as` 断言 adl 实测值） |
| `Context3D.clear(..., depth, stencil, mask)` 的 `stencil` 是**模板清屏值**（Starling 用 `DEFAULT_STENCIL_VALUE=127`，非 0） | AS3 参考 + Starling `Painter`/`RenderUtil` | 清屏值必须逐层转发到渲染后端（`as_s3d_clear` → `clearStencilValue`）；硬编码 0 会让整场遮罩失效 | ✅ 已实现（阶段八十九·二十；native `vendor/stage3d_glue.mm` 与 web `vendor/stage3d_webgl.cc` 都逐层转发清屏值——`v0.3.116` 前硬编码 0，曾致 Starling `Masks` 整场空白） |
| Stage3D 裁剪空间 **Y 向下**，与 Metal（Y 向上）相反 ⇒ 几何绕序整体相反，`cullMode=Back` 会剔掉该保留的面 | 后端适配（非 AS3 语义差异，但同属「不可静默透传」） | 每个绘制 `setFrontFacingWinding:MTLWindingClockwise`；`FRONT_AND_BACK` ≈ Metal `None`（不剔除） | ✅ 已实现（阶段八十九·二十；native 每个绘制 `setFrontFacingWinding:MTLWindingClockwise`，web 在 GLSL 顶点级反转裁剪空间 Y + `glFrontFace(GL_CCW)`） |
| 逐绘制状态设置器（`setDepthTest`/`setStencilActions`/`setSamplerStateAt`）被每批次调用 ⇒ **先比较再标脏** | 性能不变式（非语义） | 每次调用无脑重建 `MTLDepthStencilState`/采样器 = 每绘制一次驱动对象分配，渲染会掉到不可用 | ✅ 已实现（阶段八十九·十九，8 处扩容站点） |
| `DisplayObject.transform.matrix` 与 `x/y/rotation/scaleX/scaleY` 是**同一个 transform 的两种视图**：getter **返回拷贝**（改它不动对象）、setter 把矩阵**分解回字段** | AS3 参考 + `adl 51.4.1` 实测（`temp/xformcmp/Probe.as` 25 例，`adl` 写 `/tmp/xform_adl.txt`） | 读 = 由字段 + skew 残余**合成一份新 `Matrix`**（`Matrix_new`）；写 = `rotation=atan2(b,a)`、`scaleX=hypot(a,b)`、`scaleY=hypot(c,d)`（`det<0` 取负）分解回字段，分解不了的 skew 留在残余槽；`X.transform.matrix = m` 作**值**用时产出 `m`（含链式） | ✅ 已实现（阶段八十九·七十六）。实测要点：给 `(90,18)` 的对象赋 `get()->rotate(30deg)`，adl 落在 `(68.94228634059948, 60.58845726811989)`；`[2,0.5,0.4,3,11,13]` → `rot=14.036…`、`sx=2.061…`、`sy=3.026…`；零矩阵 → `rot=0/sx=0/sy=0` 且往返；零行列式与赋值当值均已对齐。**已知分歧**（只影响**字段分解选择**，矩阵往返与渲染均精确）：纯 flipX 与「零首列非零首行」——见 `TODO.md` 遗留表（含 adl 自相矛盾的证据） |
| **显示列表增删事件与 AIR 逐字对齐**：`addChild`/`addChildAt` 派发 `added`（`bubbles=true`）→ `ADDED_TO_STAGE`（`bubbles=false`，**整棵子树**先父后子各一次）；`removeChild`/`removeChildAt` 派发 `removed`（冒泡，且**子件此刻仍挂在父数组上** —— 处理器读到的 `parent`/`numChildren`/`getChildIndex` 都还是旧值）→ `REMOVED_FROM_STAGE`（子树）；容器**不在台上**时只派发非舞台事件；`childAdded`/`childRemoved` 播放器**从不派发**；`addChild` 一个**已有父**的对象会**先经旧父**派发 `removed`（+子树 `removedFromStage`）再 `added` | AS3 参考（`Event.ADDED`/`Event.REMOVED`）+ `adl 51.4.1` 10 例逐字实测（`temp/dlprobe/`） | `DisplayObjectContainer_addChild`/`addChildAt`/`removeChild`/`removeChildAt` + `as_disp_stage_walk`（子树预序，`as_is` 判容器）+ `as_on_stage`（**不回退 `ASC_root_stage`**：孤儿 Sprite 在 AIR 里不在台上，故对它 `addChild` 不派发 `addedToStage`）；`removeChildAt` 委托 `removeChild`，两条入口的事件与再入防护不漂移；`removed` 期间**不摘除**、派发后再按身份重新定位（处理器可能就地 re-parent，如 `ViewControl.removeAt()` 会在 `removed` 里销毁自己），仅在仍是本容器的子件时清父指针。**禁止**用 `DisplayObject_get_stage != NULL` 判在台（它对孤儿回退到根 Stage ⇒ 把离台容器当在台） | ✅ 已实现（阶段一百五十五；`examples/displaylist-events.as` 10 例与 adl 逐字一致 + 单元组 `unit: display/ListEvents` 6 钉） |

| **监听器注册的身份与目标相位**：① `addEventListener` **幂等**——「同一监听器」= 同函数 + 同接收者 + 同 `useCapture`（同一闭包加两次只跑一次；`this.m` 加两次得到的两个不同闭包同样只跑一次 ⇒ 判据是 **fn + env**），加两次 + `removeEventListener` 一次 ⇒ **零次**；`removeEventListener` 同样按 `useCapture` 分桶（用 `false` 摘不掉父节点上用 `true` 注册的那个）。② **`AT_TARGET` 只跑非捕获表**——AIR 的捕获阶段从根走到目标的**父节点**，注册在目标自身的 `useCapture` 监听器**永不触发**（裸 dispatcher 上捕获-only 得 0 次；`p→c` 链上从 `c` 派发得 `p.cap@1, c.bub@2, p.bub@3`） | AS3 参考（`EventDispatcher.addEventListener` 的「相同监听器不重复添加」+ 三阶段定义）+ `adl 51.4.1` **9 例双端实测**（`temp/dupprobe/`，`result.txt`） | `emit.ts` 的 `EventDispatcher_addEventListener` 在 push 前扫既有条目（`a->fn == listener->fn && a->env == listener->env` 即 `return`）；`as_disp_target` 只查 `as_listeners_get(..., false)`，捕获表只由祖先走查（`as_disp_phase(event, ancestors[i], true)`）消费。**禁止**盲追加——重复条目会让处理器跑两次，且 `removeEventListener` 只摘一个 ⇒ 残留监听器会在本次事件结束后**继续**执行（真应用：`ViewControl` 的子类化 `ADDED_TO_STAGE` 重复装 `MOUSE_DOWN` ⇒ 两对 stage `mouseMove`/`mouseUp`，一次 `mouseUp` 只摘一对，残留那对持续把滚动容器 `mouseEnabled=false` ⇒ 拖拽不回弹） | ✅ 已实现（阶段一百六十一；`examples/listener_identity.as` 9 例 + 单元组 `unit: emit/ListenerIdentity`；修前该示例 6 项变红） |

| **`#1063` 文案里 qname 的「类半」取自接收者的运行期类**，即沿 super 链上**最近声明该方法的那个类**；静态类型不参与（`var a:A = new B()` 报 `B/m`；`var c:C = new C()` 而 `m` 只在 `A` 声明时报 `A/m`；`Sprite` 继承来的 `dispatchEvent` 报 `flash.events::EventDispatcher/dispatchEvent`；接口类型引用 `W implements IFoo` 报 `W/n`） | AS3 参考 + `adl 51.4.1` **18 例**双端实测（`temp/qname/`，读数 `adl-out.txt`） | `as_method_owner_fqn(recv, name)` 从 `((as_object_header*)recv)->vtable` 沿 `as_vtable_header.super` 逐层查该层**自己**的 `as_method` 名表（首命中即声明类），`as_fn_arity_error_recv` 用它拼 `<owner>/<member>`，走查不到才回落实参里的静态 qname。**不需要新元数据**：类对象已带 `super` + `fqn`，方法名表本来就按类发射。绑定方法 thunk 与接口方法 thunk 都改走这条（`env` 就是接收者） | ✅ 已实现（阶段三百二十七；`examples/fn-qname.as` 12 例 + 单元组 `unit: emit/FunctionArityQName` 14 钉）。**两处刻意不逐字**：匿名闭包 AIR 打 `Function/<file>.as$N:anonymous`，其中 `N` 是**每文件方法序号**（实测首个为 `$0`、其后 `$2`/`$3` —— `$1` 被同文件一个具名同胞函数占掉），按构造不可复现 ⇒ 仍打 `Function/anonymous`；包级函数值 `mxmlc` 直接拒绝（Access of possibly undefined property），AIR 侧无法构造对照 ⇒ 保持 `Function/<name>`。**顺带修对**：嵌套**具名**函数此前被当匿名处理（打 `Function/anonymous`），`adl` 实测打 `Function/inner`，已按声明名发射 |
| **`String(Number)` 的输出必须是「能逐字读回的最短十进制」**：定长记数法需要的**小数位**可以超过 double 的 17 位有效数字（小数点后的前导零吃掉位数），1.2e-4 要 20 位才往返 | ECMAScript `Number::toString` + `adl 51.4.1` 9 值双端实测（`temp/rtprobe2/`，`rt2-out.txt` vs `rt2-ours.txt`） | `as_str_from_double` 的二分区间按**十进制量级**放宽（`t < 1` 起每十倍 `hi++`），谓词与格式串一字未改（仍 `%.*e`/`%.*f` + `strtod` 往返判据），故已能往返的输出逐字节不变。`String(0.00001*12)` 修前 `0.00012000000000000`（**读回是另一个 double**）→ 修后 `0.00012000000000000002`，与 AIR 逐字相同 | ✅ 已实现（阶段三百二十八；`examples/num-to-string.as` 9 值往返断言 + `unit: runtime/Dtoa` 区间钉）。**刻意不照抄 AIR 的三例**（口径见下方「决策分歧点」）：DBL_MAX / `1e+100` / `1.0000000000000002e-5` 上 AIR **打印出的字符串自己读不回**，我们九个值全部往返 |
| **`is int` / `is uint` 是值域测试，不是类型身份**：`int 5` 既是 int 也是 uint、`int -1` 是 int 不是 uint、`Number 5` 两者皆是、`Number 5.5` 两者皆非、`2^32` 不是 uint、`null` 两者皆非，`*` 槽同规则 | AS3 参考 + `adl 51.4.1` 13 例实测（`temp/rtprobe2/Lit.as`，`lit-out.txt`） | 数值操作数上 emit 走 `as_num_is_int32((double)x)` / `as_num_is_uint32(...)`（`floor` 相等 + 区间），`*` 操作数走 `as_v_is_int32` / `as_v_is_uint32`（先判数值 tag 再判值域）；`is Number` 仍是 tag 测试。原先按静态 C 类型折叠 ⇒ `int 5 is uint` 答 false、`Number 5.5 is int` 答 true，两条都与 AIR 相反 | ✅ 已实现（阶段三百二十八；`examples/num-to-string.as` 断言 int/uint/Number 三种静态类型 + 字面量） |
| **纯数字整数**字面量按**值**定型，不按拼写：`≤ 2^31-1` 是 `int`、`2^31..2^32-1` 是 `uint`、`≥ 2^32` 是 `Number` | AS3 参考 + `adl 51.4.1` 实测（同上 `Lit.as`：`2147483647` 两种 `is` 都真、`2147483648` `is int` 假、`4294967296` 是 Number） | `emit.ts` 的 `case 'Num'` 按 `expr.isInt` + 值分段：`int` 输出裸十进制、`uint` 输出 `<v>u`、`Number` 走 `formatDouble`。**旧规则一律当 `int`** ⇒ `3000000000` 变成**负** int、`is uint` 答 false，且 `123456789012345680000` 被打印成 C 整数常量，clang 直接报 `integer literal is too large to be represented in any integer type`（合法 AS3 编译不过） | ✅ 已实现（阶段三百二十八；`examples/num-to-string.as` + 实机编译通过） |
| **隐式强制转换按 mxmlc 的拒绝面拒绝**：`*` 源、`Object` 目标、`Boolean` 目标是放行的三角；数值族内部可互转但**与 String 不相通**；其余全部要求真实子类关系（`Object→Array/Number/String`、`DisplayObject→Sprite`、`XML→XMLList` 都是错误） | `mxmlc 51.4.1` 实测：`temp/coerce/` 的 12 目标 × 10 源矩阵、`Q.as`（`return` 位）、`X.as`（E4X 例外） | 新增 `checkImplicitCoercion`，只在**声明型强制点**调用（变量初始化、赋值到已声明槽、`return`、字段/静态初值）；**不放进 `convert()`**——那也是内部统一路径（三元两支合一等），放进去会把 `cond ? "s" : 5` 判成错误。E4X 例外：XML/XMLList→String 放行（mxmlc 实测允许）。接口目标**刻意不查**（我们的内建接口表比 playerglobal 窄，误判会拒绝合法 AIR 代码）。**实参位 class 目标门（阶段四百七十）**：`emitArgs` 实参绑定对 **class（`object`）目标**也调 `checkImplicitCoercion`——不相关类实参（`String→File`）此前被 `convert()` 裸指针强转、运行期把 `char*` 当 `File*` 解引用 ⇒ 0xC0000005（CutPilot R4）；object 目标分支同时补「非 Object 类拒绝标量/异类源」（`record`/`dict`/`interface` 源仍宽容）。**外科式只门 class 指针目标**：标量目标保留 `convert()` 的合法运行期转换（`Error.message` 的 Object 槽、geom no-new 便利、Object→Number 的 ToNumber），那些不是指针强转、与段错误无关（mxmlc 定标 `temp/coercearg/mx/`） | ✅ 已实现（阶段三百二十九；`unit: diagnostics/Codegen` 5 负例 + 4 正例钉；阶段四百七十补实参位 class 门 + 8 钉，组 81 钉）。修后 `examples/stage34.as` 的 `var removed:Sprite = s.removeChildAt(0)` 与 `examples/xml-dynamic-str.as` 的 `var s0:String = emptyList` 被正确定性为非法 AS3 并改写成 `DisplayObject` / `String(...)` |
| **脚本层给未声明名字赋值 = 隐式全局**（非严格）：`gvar = 42;` 之后 `gvar` 可读，初值 `undefined`；**类/包作用域保持严格**（同一个语句在类方法里是硬错误） | `mxmlc 51.4.1` 实测**严格半边**（`temp/implicit/`：类方法里 `gvar = 42` 报「所访问的属性 gvar 可能未定义」）；**非严格半边**帧脚本无法用 mxmlc 产出（时间轴脚本只能来自 `.fla`），故按 ES3 自身规则实现——全仓唯一一处「裁判是规范而非 adl 读数」 | `collectImplicitGlobals` 按 **fnDepth/withDepth** 双深度扫描：脚本层赋值恒收、闭包内**仅 `with` 体内**的赋值收（闭包里的裸赋值是局部，不是全局），命中的名字登记为 `*` 型模块变量，初值 `(as_value){5,…}`（**undefined**，不是 `*` 默认的 null——AS3 的 `===` 能区分二者）；函数/类/内建类同名者一律排除（`moduleScope` 的查找早于函数/类表，登记会遮蔽真名）。`with` 内给「对象没有、词法也没有」的名字赋值自然落回同一槽位（ES3：`with` 只在对象**有**该属性时把引用基址给它），且**跨闭包可见**（`temp/with3n`：闭包 A 的 with 体写、闭包 B 的 with 体读得到——AIR 实测它是模块级共享槽，不是闭包局部） | ✅ 已完成（阶段三百三十脚本层 / 阶段三百四十五函数体；`examples/implicit-global.as` 5 组断言 + `examples/with-fn-class-regexp.as` 隐式全局 3 断言 + `unit: emit/ImplicitGlobal` 6 钉） |
| **`TextFormat` 成员表 = AIR 全表（19 字段）+ 构造器 = AIR 的 13 参且**顺序一致** | `adl 51.4.1` 同源双端实测（`temp/implicit/Main.as` 同一份源码分别由 mxmlc 与我们编译，一次读回） | 补齐 `url`/`target`/`indent`/`blockIndent`/`bullet`/`display`/`tabStops`；构造器改为 `font,size,color,bold,italic,underline,url,target,align,leftMargin,rightMargin,indent,leading`。**旧的第 6 参是 `leading`、AIR 是 `underline`** —— 同一个调用在两端含义不同，`examples/textrich.as` 里唯一一处 6 参调用已改写为显式 `lf.leading = 8`。C 侧 `TextFormat_ctor/TextFormat_new` 同步扩到 13 参，`clone`/`empty` 同步搬新字段 | ✅ 已完成（阶段三百三十一）。**仍未做**：零参 `new TextFormat()` 在 AIR 里字段全 null、赋给 `defaultTextFormat` 时是逐字段「未设则保持」，我们仍填本构建的历史默认值 —— 见下一行 |
| **`Vector.<T>(v)` 在同元素类型时是恒等转换**（`Vector.<Number>(nv) === nv`，写回可见；Number / int / String / Object / 类 / 嵌套 Vector 一律如此），**元素类型不同才逐元素拷贝**（`Vector.<Number>(intVec)`、`Vector.<int>(numVec)` 仍是拷贝） | `mxmlc` + `adl 51.4.1` 实测（`temp/vec-cast/`） | 生成的 `as_vector_<T>_coerce_any` 先查 `v.tag == 4 && v.ptr != NULL && as_heap_kind(v.ptr) == GCT_CUSTOM && *(void**)v.ptr == (void*)as_vector_<T>_mark`，命中即返回原指针；其余（不同元素类型、Array、对象）仍走逐元素转换 | ✅ 已实现（阶段五百；`examples/vector-coerce.as` + 单元组 `vector/Coerce`） |

---

## 3. 决策分歧点（需项目内明确）

| 分歧 | AS3 语义 | 本项目现行 | 建议 |
|------|---------|-----------|------|
| `var x;`（无类型无初值）默认类型 | `*`（any）/ `undefined` | 无类型仍按 `int`（`symbols.ts` 约定）；显式 `*` 已建模为 `any`（`as_value` 装箱） | **维持现状**——无类型默认 `int` 是极简约定；但阶段十五起引用类型赋给推断 `int` 抛 `CodegenError`，不再静默截断 |
| **`Error` 实例的 `.message`** | AIR **不做任何转换**：实参原样存进**未类型化**的槽（`Error(5).message === 5`、`Error(null).message === null`、`Error(undefined).message === undefined`、`typeof` 随原值；只在**使用**时字符串化） | 构造期转成 `char*` String 槽（`NULL` → 字面 `"null"`）⇒ `Error(5).message` 是 `"5"`（String）、`Error(undefined).message` 是 `"null"` | **维持现状（已登记 `TODO.md` 遗留表）** —— 改成 `as_value` 原值槽会波及全仓上百处 `e.message` 读点（动态装箱 + 新的 `#1009` 面）；而保 String 槽正让 `e.message` **永不为 `NULL`**，避免把 AIR 的 `#1009` 降级成 `strlen(NULL)` |
| `Object(null)`/`Object(undefined)` 与 `typeof <XML>` | AIR：前者给**新空 Object**（不是 `null`）、后者给 **`"xml"`**（E4X 的独立 typeof 档） | ✅ 已对齐（阶段一百六十四，v0.4.135）：`Object(null|undefined)` 走新增的 `as_obj_conv`（null/undefined → 新空 Object，其余**值本身**，含 `new (Object Class)(5) === 5`）；`typeof` 的静态折叠与 `as_v_typeof`/`as_ptr_typeof` 两条运行时分派都加了 XML/XMLList 档 | **无需处理** —— 真值 = `adl 51.4.1` 数值 oracle（`temp/d31probe/`，八份双端同源输出逐行一致）；钉 `examples/typeof-xml.as` + `examples/object-box.as` 第 7 节 + `unit: e4x/TypeofXml`（6 钉） |
| `Number` 默认值 | `NaN` | ✅ 已修复（`defaultInit` 输出 `NAN`） | 无需处理 |
| `%` 零除数且结果落在**动态**类型使用点（`var x:* = a % 0`） | `NaN`（`Number`） | 守卫后的 int/uint `0`（未防护前是 UB：`-O2` 折成被除数 `5`，wasm 则 trap） | **维持现状**——要给出 NaN 就得把 `int % int` 整体变成 `double`，但那样 `7 % 3 is int` 会变 false（adl 实测为 **true**），静态类型反而更不忠实；零除数本身即 app 缺陷，而 AS3 在 int/uint 接收点（含 `var r:int = 5 % 0`）自己也给 0 |
| **帧率口径**（呈现节拍 vs 逻辑帧率） | `Stage.frameRate` 是**逻辑帧率**：`ENTER_FRAME` 按该频率派发计数，**不跟显示器刷新率**——阶段六十一/六十二 的 adl 对照实测：窗口移到 50 Hz 外接屏后 adl 的 FPS 读数仍约 **120**（靠 delta time 保持动画速度），而我们的实现读数降为 **50** | **跟随 vsync**：native 开 `SDL_RenderSetVSync(1)` 让 `SDL_RenderPresent` 阻塞到刷新周期；web 按**整 tick** 节拍（`skip = round(1000/frameRate / rAF周期)`，每 `skip` 个 vsync 呈现一帧，阶段八十九·二十九）。故帧间隔恒为刷新周期整数倍，`frameRate` 高于刷新率时封顶到刷新率（阶段四十七/六十一/六十二） | **维持现状**——这是 50 Hz 屏上唯一无拍频的物理正确做法（关 vsync 追 120 fps 会产生 120 vs 50 拍频、帧间隔在 8/20 ms 间剧烈抖动 → 卡顿）；native 与 web 两端已一致，且**这是呈现语义而非 AS3 语义**（`frameRate` 的读回值、`ENTER_FRAME` 回调行为、delta time 驱动的动画速度三者都仍正确）。**封顶现在受 `Stage.vsyncEnabled` 控制**（阶段一百二十九落地；AIR 本有此可写开关、实测默认 `true`）：`true` 时按上表封顶，`false` 时**去掉封顶**、按请求的 `frameRate` 节拍（AIR：「the player does not wait for the display's vertical refresh」）——即本行原先只能「维持现状」的拍频取舍，现在交回给 AIR 自带的退出阀。**可见口径差**只有两处：(a) 面板给不出的速率被量化到最近整数分之一（60 Hz 屏上 `frameRate=24` → 20 fps；另见 [`html5-web.md`](html5-web.md) §6.4）；(b) FPS 读数口径是「呈现帧数」而非 adl 的「`ENTER_FRAME` 派发数」。若要完全对齐 adl，需把**派发计数**与**呈现计数**解耦（按墙钟 deadline 派发 `ENTER_FRAME`/计时器，呈现仍每 vsync 一次），代价是引入「一帧内多次派发」或「派发与呈现不同步」的新语义面（`Stage_dispatchFrame` 开头的 `gc_step()` 安全点、`as_timer_tick`、脏矩形/增量重绘都要重新核对）——收益不值，故明确不做 |
| **多窗口下的帧派发**（`Stage.frameRate` 的作用域） | `Stage.frameRate` 是**整个应用一个值**（AS3 参考：任一 `Stage` 改动影响所有 `Stage`；`adl 51.4.1` 实测：主窗口设为 `4` 后**新开的 `NativeWindow.stage.frameRate` 也读 4**），`ENTER_FRAME`/计时器/`MovieClip` 每**应用帧**各推进一次——**不随窗口数叠加** | ✅ 已对齐（阶段八十九·七十三）：生成 C 里只有一个 `static double ASC_app_frame_rate`，每个 `Stage` 的 `frameRate` 访问器都代理它；`vendor/window_glue.cc` 的 `sk_run_loop` 每 tick 只跑**一个应用帧**（一个滚动 deadline + 一次 `on_frame` + 把每个可见窗口标脏），随后各窗口只做自己的光栅化与呈现 | **无需处理**——修复前是两处独立偏离：`NativeWindow_ctor` 硬写 `stage.frame_rate = 24`（把「应用当时的值」误当成每窗默认值），且 `Stage_dispatchFrame` 忽略传入的 Stage、向进程级 `as_ef_objs` 广播而 glue 又**每窗口调用一次** `on_frame`（N 窗 = N 次广播，实测主 120 + 2×24 = **168**，与用户截图一致）。现由 `[native-window]` 的 5 条钉子钉住（31 → 36 项） |
| **`Stage.frameRate` 的默认值与 `[SWF]` 元数据** | 未赋值时是 **24**（`adl 51.4.1` 实测：文档类构造器里 `stage.frameRate` 读 24）；`[SWF(frameRate = N)]` 元数据（放文档类上，talkmed-meeting `src/Main.as:105` 就是 `frameRate = 60`）是**应用启动时的初值**，之后 `stage.frameRate = x` 才能改；写入被**钳到 0.01..1000**（实测：`-5`/`0` → 0.01，`2000`/`1e9` → 1000，而 `0.005`/`0.01`/`12.5`/`1000` 原样通过，`NaN` 原样保留） | ✅ 已对齐（阶段一百四十八）：解析器把 `[SWF(frameRate=…)]` 记进 `Program.swfFrameRate`（三种写法 `60` / `"60"` / `12.5` 都认），codegen 用它初始化 `ASC_app_frame_rate`、缺省 24 并按同一张表钳位；`Stage_set_frameRate` 钳位、`NaN` 直通，而窗格节拍器用 `if (!(fr > 0.0))` 兜底（`NaN` 既不过 `<=` 也不过 `>`，取反比较才不会把 deadline 污染成 NaN） | **无需处理** |
| **`flash.net` 网络加载面** | AIR 的 `URLLoader`/`URLRequest` 支持 `http`/`https`/`file`/`app-storage`/`app` scheme，GET/POST（应用沙箱内可用任意 method、任意请求头），7 个事件（`complete`/`open`/`progress`/`ioError`/`httpStatus`/`httpResponseStatus`/`securityError`）、`bytesLoaded`/`bytesTotal`、`close()` 真中止；`URLRequestMethod` 6 常量（GET/POST/PUT/DELETE/HEAD/OPTIONS） | 本项目是**本地文件读取器套了一个 HTTP API 外壳**：URL 一律当文件系统路径 `fopen`（`URLLoader.load`）；`URLRequest.method`/`.data`/`.contentType` 可写但**从不被读**（**死字段**）；`URLRequestMethod`/`URLRequestHeader`/`URLRequestDefaults`/`URLStream` **四个类不存在**；`open`/`httpStatus`/`httpResponseStatus`/`securityError` **永不派发**；`close()` 是**空函数**；`bytesLoaded`/`bytesTotal` 缺失；**GET/POST 完全没有**（实测：设 `method="POST"` + `data` 后 `load()` 照样把 URL 当地路径读出本地文件） | **明确记录的差距（待实现，非「维持现状」）**——**其主体已于阶段八十九·四十八~五十三 闭合**（A/B 语义面与契约 → 四十八；G + native 探针 → 四十九；构建层 `targets` → 五十；C 内核 + D/E/F/H → 五十一；AIR 保真校正 + 验收 I → 五十二；**`Socket`/`ServerSocket`/`XMLSocket` + 静态自包含 + 代理/cookie/HTTP-2 → 五十三**；仍余 preview2 `wasi:http`、AMF、`SecureSocket` TLS、`DatagramSocket`，见 `TODO.md` 遗留表）。完整官方 API 面、现状偏差表、8 阶段路线与验收方案见 [`flash-net.md`](flash-net.md)（其中 **§4.1.2** 给出 libcurl 的**引入方式**：首期零 vendor 直接用系统库，要静态自包含才走 `build-tools/`→`vendor/`）。**A（语义层补全：常量类/字段/`decode()`）+ B（契约补全：`bytesLoaded`/`open`/`close` 真中止）无网络依赖、低风险，建议先做**（消除「设了 `POST` 却无反应」「`close()` 是空函数」等**误导性**偏差）；**C（HTTP/1.1 + TLS 客户端）之后是独立重工程**，难点是 HTTPS/TLS 与三目标分叉（native socket / web `fetch` / WASI 无 socket → 诚实 `ioError`） |
| **异步 IO 的执行位置与排空时机** | AIR 单线程 + 帧驱动事件：IO 在后台**确实并发**进行，事件按到达尽快派发；`URLLoader`/`FileStream` 在终态事件前先派 `PROGRESS`（可多次、带水位）；`Loader.load()` 对不可读 URL 与非图 payload 都派 `IOErrorEvent`（#2124「Loaded file is an unknown type」），**不**派 `COMPLETE`，数据/内容只随终态事件可见（`LoaderInfo.complete` = 「dispatched when data has loaded successfully」）；同一目标重复 `load()` 重启加载，旧请求不再派事件 | **执行位置**：native（macOS/Linux pthread）用 4 worker 池真后台 read+decode（`ASC_ASYNC_THREADS`），worker 绝不碰 GC 堆，输入提交时拷到 malloc；web/WASI/Windows 目标**同步内联**（`as_async_submit` 就地跑完，只推迟事件）。**排空时机**：结果落 malloc 暂存，只在**下一个帧边界**由 finish thunk 搬进 AS3 可见状态（`Stage_dispatchFrame` 先 `as_async_tick()` 再 `as_timer_tick()`）；headless `tickTimers()` = 等 worker 排空 + 一次排空全部 DONE（保持例程确定性）。`PROGRESS` 目前**只派一次**（`loaded == total`，读不分块无中间水位）；`LoaderInfo.PROGRESS` 仍不派发（Starling 监听的是 `URLLoader`）；`LoaderInfo.bytesTotal` 在终态才非 0 | **维持现状**——(a) 帧边界派发是 AIR 帧驱动模型的最接近实现，且「入表→thunk 跑完前不移出 job 表」是 GC 根不变式（提前移出会被 sweep 清零，已实测 SIGSEGV）；(b) native 与 web 的差别只在「读/解码是否占主线程」，web 无 worker 是既定取舍（wasm 单线程模型下 pthread 需 COOP/COEP，见 [`html5-web.md`](html5-web.md)）；(c) PROGRESS 单次是「读不分块」的直接后果，要报水位就得改分段读（N 次 read + 逐块重试语义），收益不值；(d) 纯 C 构建无解码器（`as_skia_image_decode_bytes_argb` 为返回 NULL 的桩）→ 图像加载报 IO_ERROR，解码成功路径由 skia 后端覆盖（native demo 验收）。详见阶段八十九·四十五与 `examples/async-io.as` |
| `adl` 把 `DisplayObject.x/y` 量化到 **1/20 px（twips）** | AS3 规范**无此约定**（avmplus 内部存储口径）：`Matrix.rotate` 算出 `tx=68.94228634059948`，一经 `transform.matrix =` 回来就成 `68.9`；`ty` 同理（`60.58845726811989` → `60.55`） | 保留全精度（`x/y` 就是 `double`） | **维持现状**——twip 量化不是规范语义而是实现细节，复刻它等于**降低**精度且会让所有布局数值被无意义地截断；验证时改用容差（`x/y ±0.05`、`rotation/scale ±2e-4`）而非比对字面量。另：`adl` 的分解中间量走单精度（`scaleX 1.6` → `1.5999908447265625`），同属内部口径 |
| **命中测试的贴边松紧**（不是「半像素容差」，而是位置相关的光栅化相位） | AS3 规范把命中定义为「点落在对象的**边界框/形状**内」，但未定义边界的浮点口径 | 本实现按**严格几何**（包围盒 `l <= x <= r && t <= y <= b`，形状判据同口径，全 `double`） | **维持现状，差异已量成上界**（阶段二百四十一，见 §3.4）：`adl` 的边界相对几何边有**位置相关**的锯齿——box 侧恒**更松**（−0.41…0.00 px）、region 侧两侧都有（−0.11…+0.31 px）、周期约 0.5 px。它是**纯函数**（重复 / 正反扫描 / 换序 / 插问邻居全一致）却**不是可抄的规则**：把 20x20 填充的左边缘按 1 twip 滑 6 步（`getBounds` 逐次证实边缘真的动了），`adl` 报出的左边界**六次完全相同**（钉在绝对网格上）。复刻只会给命中测试引入半像素模糊，而可见口径差 ≤ 半像素、且只在「边界 ±0.5px」这条测度为零的带上 ⇒ 示例/回归一律用**内部点**断言（如 `(328,142)` → local `(49.49,9.88)`）。旧口径「只在贴边 ~0.05px 内」已被本阶段推翻（那是 `temp/c1probe/` 单个旋转方块抽样的巧合，见 §3.4） |
| **AMF trait 成员序** | AMF3 的 `traits` 里成员顺序在规范里**无要求**（成员名与值同序出现，读取方按名配对；`describeType` 也未约定 `variable` 顺序） | 本实现按**声明序**（生成的 `Class_amf_members[]`，确定性、跨构建可复现） | **维持现状（已实测定案：无可对齐目标）**——`adl 51.4.1` 侧的序**不是**声明序，且**不可对齐**：① 把同一组四成员**反序声明**，`adl` 给出的序与正序**逐字相同**（⇒ 只由成员名字集合决定）；② 同一个 SWF 连跑三次一致（⇒ 由构建产物决定，非运行期随机）；③ 源码**只加一个未被引用的类**时序不变，但加 **3 个无关的（被 `registerClassAlias` 引用的）类**后、**未被触碰**的类 `Mix` 的序从 `n1 u1 s1 o1 s2 i2 i1 b1` 漂到 `o1 n1 s1 u1 i2 b1 i1 s2`，还原源码重建即复原（⇒ AVM2 内部 trait/多重名表布局的副产品）。连 `adl` 自己都不能在源码演进中保持稳定 ⇒ **不存在可对齐的语义目标**；互通不受影响（trait 自带成员名）。证据：`temp/a6probe/`、`examples/stage94e.as`、`test.ts` `[amforder]`。⚠️ 由此阶段九十四·四 的「AMF3 与 `adl` 逐字节一致」应读作「**trait 成员名/值的编码形态**逐字节一致」 |

---

### 3.1 可编辑文本与键盘（阶段九十四·七 · C2 实测）

以下几条是**AIR 内部的实现细节**，AS3 规范未约定，但两端口径必须一致才能做到双端零差异；本实现选择**逐字复刻 `adl`**（而非「更合理」的做法）。读法与下面 §3 的决策分歧点一致：**维持现状**或**如实记账**。

| 分歧点 | 规范/直觉做法 | `adl 51.4.1` 实测 | 本实现 |
|--------|--------------|------------------|--------|
| `setSelection(0, 0)` | 「把光标收缩到 0」（与 `(n,n)` 同构） | **空操作**：不改变原有选区（四种前态 4/4 复现） | 逐字复刻（`begin==0 && end==0` 直接 `return`）；`(3,3)`/`(0,1)` 等照常生效 |
| `Shift+Home` / `Shift+End` | 对称：两端都「拖选区 + 光标移到端点」 | **不对称**：`Shift+Home` 只把选区起点拖到 0、**光标留在原处**；`Shift+End` 把选区长到文本尾且**光标落到尾** | 逐字复刻（`as_tf_edit_key` 两者分开特判） |
| `Shift+Delete` | 等同 Apple 的「剪切」（删选区并写剪贴板） | **完全不动**：keyDown **不派发**、文本与选区不变（配对的 keyUp 照常派发） | 逐字复刻：输入字段获得焦点时吞掉该 keyDown |
| 菜单加速键下的 `keyUp` | `Cmd+←/→/Z` 是普通按键，down/up 应成对 | 字母/方向键的 keyDown 会到（`ctrlKey=true`，且光标真的动），但其 **keyUp 不到**；Cmd 自己的 keyUp 会到 | 逐字复刻：`mod & ASC_MOD_CMD` 下非修饰键的 keyUp 一律吞掉 |
| `new TextField().text` | 未设置时返回 `null` | **空字符串** `""`（`.length == 0`） | 构造时给空字符串（给 C `NULL` 会让 `text == ""` 为假、`.text.length` 解引用空指针） |
| `new TextField().tabEnabled` | 与可编辑性无关，默认 `false` | `type` **真的变化**时才跟到 `(type == "input")`；同值重赋**不动**手改过的值 | 默认 `false`（原写 `true` 是误读——探针里的 `true` 来自它自己设了 `type=INPUT`）；且 `type` 的 **setter** 复刻了联动（值真的变化时才写 `tabEnabled`，同值重赋不覆盖手工值） |

**已记账的近似/缺口**（逐条证据与修法见 `TODO.md` 遗留表）：编辑索引按 **UTF-8 字节**（AIR 是 UTF-16 码元）、`Tab`/`Shift+Tab` **不做焦点遍历**（Ed2 全回合唯一未对齐点）、`PageUp`/`PageDown` 只派发不改光标、`wordWrap` 下 `Up`/`Down` 的可视行列、输入法合成中态（marked text）、`restrict`/`displayAsPassword` 只存不生效、`MouseEvent.DOUBLE_CLICK` 从不派发（双击选词走引擎内部保留通道，不产生 `MouseEvent`）。⚠️ 本节曾有一处**误判**：C2 当时把「鼠标拖选只在 `type='input'` 生效」写进了实测口径，但那是**只做了一次合成拖拽**就下的结论；阶段九十四·八 用逐事件探针（`Ed5`）**推翻**了它——见下 §3.2。

---

### 3.2 文本边框与鼠标选区（阶段九十四·八 实测）

同样属于「规范未约定、但两端口径必须一致」的实现细节。**重点是一处口径的修正**：AIR 判定「按在选择区内」用的不是「点在字符间隙的闭区间」，而是**按像素高亮矩形**——高亮覆盖 `[x(begin), x(end))` 这段像素，左边界在内、右边界在外。换成索引口径就是**半开区间** `[begin, end)`。

| 分歧点 | 规范/直觉做法 | `adl 51.4.1` 实测 | 本实现 |
|--------|--------------|------------------|--------|
| 拖选门控 | 「只有可输入的字段才谈得上选区」（C2 曾据此只放行 `type='input'`） | `dynamic + selectable=true` 字段**同样**支持拖选，`mouseUp` 后 `Cmd+C` 能把选中文本复制走 | 门控只剩 `selectable`；**键入**仍限 `input`（`as_tf_is_input`） |
| 拖拽锚点 | 锚点 = 起拖字符，选区随拖拽扩展 | `mouseDown` 把光标**塌缩**到命中索引并设为锚；拖拽期 `begin=min(anchor,idx)`/`end=max(anchor,idx)`/`caret=end`（正/反向给**同一个**选区） | 逐字复刻 |
| 「按在既有选区内」 | 按字符间隙判定，两端都为闭 | 按**像素高亮矩形**：`idx >= begin && idx < end`（**左边界保留、右边界塌缩**，Ed5 step 8/11a/13b/13c 逐例锁定） | 逐字复刻（半开区间） |
| 双击选词与「按在选区内」的先后 | 双击落在既有选区内时，先塌缩再选词也无妨 | 双击的第二次 `mouseDown` 会先走「按在选区内」分支，若不禁用待塌缩态，随后的 `mouseUp` 会把**刚选中的词**塌缩掉 | 保留通道 `wordSelect` 桥接时清空待塌缩态（`drag_tf`/`drag_anchor` 提升为文件作用域 static） |
| `border` 默认值 / 几何 | 「1px 边框画在盒内」（常见 UI 直觉） | 默认 `false`；四条 1px 完全不透明**无抗锯齿**实线落在字段盒的**外沿像素**上（`x∈{0,width}`、`y∈{0,height}`），故 `BitmapData.draw` 源面是 `width+1 × height+1` | 逐字复刻：四个**像素对齐的填充矩形**（不用 `stroke`，它会把外沿像素半覆盖），`as_render_bounds`/`draw` 同步 +1；不影响 `textWidth`/`textHeight` |
| 颜色属性的位宽 | 「`uint` 就是 32 位，alpha 应该保留」（C2 前本实现不做掩码） | 三个颜色属性（`backgroundColor`/`textColor`/`borderColor`）都是 **24 位 RGB**：写入**丢弃 alpha 字节**，读回也看不到（`0x8000FF00` → `0xff00`、`0xFFFFFFFF` → `0xffffff`） | 写入掩码 `& 0xFFFFFFu`（渲染本就用独立 alpha 参数，故只影响读回） |

**已记账的近似/缺口**：`scale != 1` 时边框线宽**随对象缩放**（`adl` 恒 1 物理 px；`scale=1` 两侧完全一致）；光标落点的度量差（`adl` 21/26 vs 我们 18/23）与 §3.1 的字体度量行同源。逐条证据与修法见 `TODO.md` 遗留表。

---

### 3.3 内建签名的实参对齐（阶段一百九十五 · 全表实测）

AIR 的内建方法形参表**不能凭文档抄**：AS3 参考页会漏掉真实默认值（`DisplayObject.getBounds`、`IndexBuffer3D.uploadFromVector` 都显示「无默认」，而 `mxmlc` 实际接受少参调用），也会写错（`Context3D.configureBackBuffer` 的 `antiAlias` 看起来可选，实测**必填**）。故本阶段的口径是：**可选性（能否省略）以 `mxmlc 51.4.1` 接受与否为唯一权威**（它读的是 `airglobal.swc` 里的真实 trait），**默认值取文档给出的那个值**。做法：对每个内建类的每个实例方法/静态方法/构造器的**每一个实参个数** `j = 0..n+1` 各造一格，用 `mxmlc` 判接受、用本编译器判接受，逐格比对（共 4964 格；脚本、原始判定与逐类签名留档在 `temp/optarg/` 与 `temp/asdoc/`）。

| 类别 | 现象 | 数量 | 例子 | 处理 |
|------|------|------|------|------|
| A | AIR 接受，而**我们要求补齐实参** | 300 → 0 | `ctx.drawTriangles(ib)`、`ctx.configureBackBuffer(1, 1, 0)`、`new NativeMenuItem()`、`hasOwnProperty()` | ✅ 已修：按文档值补默认（`greq`/`gopt` 两组形参助手） |
| B | **我们发明了 AIR 没有的默认** | 48 → 0 | `g.moveTo(1)`、`m.rotate()`、`r.inflate(1)`、`p.normalize()`、`new ShaderData()` | ✅ 已修：改回必填（收紧——不再接受 `mxmlc` 拒绝的程序） |
| C | 我们声明了**多余的形参**（AIR 不许传这么多） | 9 → 6 | `File.moveTo` 的 `force`（阶段二百九十八删）、`FileListEvent` 的 `directory`（阶段二百九十九删）、`BitmapData.encode` 的 `byteArrayOffset`（阶段四百二十一改回三参） | 具名三例已修；余 6 条待逐条复核 C 侧签名 |
| D | AIR 接受**更多实参**（`...rest` 或更长的形参表） | 27+ | `NetConnection.connect(…rest)`；`MouseEvent` 构造器缺 `commandKey`/`controlKey`/`clickCount`；`TextFormat` 构造器缺 7 个尾参 | 登记遗留（需 C 侧接受并忽略多出的实参） |
| E | 成员**根本没实现**（与实参无关） | 3 | `BitmapData.floodFill`/`merge`、`SharedObject.name` | 登记遗留 |

**实测定案**（A/B 两类逐格清零，C/D/E 逐条记账）：

1. `Context3D.drawTrianglesInstanced` 的形参序是 `(indexBuffer, numInstances, firstIndex = 0, numTriangles = -1)`——`numInstances` 在**第二位**，与 `drawTriangles` 的 `firstIndex` 在前**不同**。我们此前序也错，于是 AIR 合法的两参调用 `drawTrianglesInstanced(ib, 3)` 会被读成 `firstIndex = 3`（静默几何错）；本阶段把**形参序与 C 侧签名**一起改齐，并用「两参调用发出 `numInstances`」的钉子锁住。
2. `Object.hasOwnProperty()`/`propertyIsEnumerable()` 允许**空参**调用（`mxmlc` 不报错），故形参是「可省、默认 null」；二者在 `Object` 上声明一次、被全部类继承，早期审计把 145 份继承副本误读成 145 处独立缺陷（按声明处改一次即可）。
3. `Stage3D.requestContext3D` 的形参名是 `context3DRenderMode`、默认 `"auto"`；AIR 还有第二形参 `profile = "baseline"`，本后端不消费（登记遗留）。
4. **文档不是可选性 oracle**：默认值抄文档，可选性必须实测。同理，内建形参表**斜**（我们比 AIR 短或长）时，靠「按我们的形参个数造格」的扫描**发现不了**——D 类因此是「文档形参数 vs 我们的形参数」的交叉比对补出来的。
5. **类值当函数用时，形参个数就是「构造 / 转型」的判据**（阶段三百一十四）。`flash.geom` 的 `Point`/`Rectangle`/`Matrix`/`ColorTransform`/`Transform` 在 AIR 里**不带 `new` 也能构造**（本编译器的宽容扩展），但**一元形式不是构造、是转型**：`mxmlc` 对 `Point(1, 2)` 报「参数的数量不正确。要求不超过 1 个」——一个类值当可调用对象用时**最多只收 1 个实参**，那一格就是 `Number(o)`/`String(o)` 式的转型。`adl 51.3.2` 实测 `Point(o).x` 读出的是**那个对象本身**的 `x`（探针 `temp/perf-b3/src/GeomProbe.as`，40 行与 AOT 逐字相同）；而旧写法把一元也喂给 `emitGeomConstructor`，生成 `Point_new(as_v_to_number(o), 0.0)` ⇒ `.x` 恒 `NaN`、`.y` 恒 `0`，**不报错、不警告**。钉子 `unit: emit/ValueClassCoercion`（12 条，其中 4 条直接断言生成的 C 里是 `as_v_req_inst(..., &Point_vt, "flash.geom::Point")` 而不是 `Point_new(...)`；`Point(o, 3)` 仍走构造，那条扩展不收回）。

---

### 3.4 命中测试边界的光栅化模糊带（阶段二百四十一 · 三组探针实测）

遗留表里两行（「box 边界在描边外缘外 0.25px 仍命中」、「贴边 ~0.05px 不一致」）此前只有
「42 行逐行对照里 2 行不同」这一条窄证据。本阶段用 `temp/hitprobe3/` 把它量透，**结论是两行都不必复刻**，但**旧口径的幅度说错了**（不是 0.05px / 0.25px 的容差，而是位置相关的锯齿）。

**探针 1：边界不是容差，而是绝对网格相位。** 一个 `(100,100)` 20x20 填充的边界，用 1 twip
（0.01px）阶梯扫描；随后把**左边缘本身**按 1 twip 从 `100.00` 滑到 `100.25`（`getBounds` 逐次
证实边缘真的动了），`adl` 报出的左边界**六次完全相同**（box `100.05`、region `100.20`）。
即：边界不跟着对象走，它钉在某个**绝对位置**上。

**探针 2：纯函数。** 同一查询点重复问 6 次、递增扫 vs 递减扫、两趟、两个对象交错换序、
中间插问第三个对象——结果全部一致。这排除了「上一次查询影响下一次」的缓存/状态 bug 假设
（否则它就是一个可修的缺陷，而不是平台口径）。

**探针 3：四边误差矩阵（量上界）。** 16 个 40x40 填充（左边缘 `200.13 + k*0.13`），每边扫
±1.2px、步长 0.01，记 `边界 − 几何边`（负 = `adl` 更松）：

| 边 / 判据 | 偏差范围 |
|---|---|
| box 左边 | −0.41 … 0.00 |
| region 左边 | −0.11 … +0.31 |
| box 上边 | −0.40 … 0.00 |
| region 上边 | −0.40 … +0.25 |

box 侧 `adl` 恒**更松或相等**（形状像 `floor` 到 0.5px 格子），region 侧两侧都有（抗锯齿覆盖率
判定偏移几十个百分之一像素）；周期约 **0.5px**，另叠一条更长的漂移。同一份几何在
`-default-size 500 375`（stage 缩放进 800x600 窗口，scale 1.6）与 `-default-size 800 600`（1:1）
量到**同一量级**的锯齿 ⇒ 与舞台缩放 / 设备像素无关。

**探针 4：交互拾取已经问的是内容区域**（遗留表第三行的决定性证据）。真鼠标点击六点：无图形的
`Sprite` 在**自己盒内、子件之外**的任何位置（横向缝 `(250,220)`、纵向缝 `(210,260)`）都不是目标
（`e.target` 落到 stage）；画了底板的容器在同样的缝里**是**目标；`Shape`（`Shape extends
DisplayObject`，不是 `InteractiveObject`）自己不可能是目标，事件落到最近的**可交互祖先**。
与本实现阶段二百三十三 的改法**逐点一致**，钉子= `examples/hit-pick-layer.as`（A/B/C/D 四节）。

**裁决**：维持严格几何，两行遗留按「平台侧不可抄的光栅化模糊带」结案，只把**上界**留在
本表；复刻它需要一张绝对网格表，且会把「贴边未中」变成「贴边中」的假阳性。我们的边界规则
（闭区间、含描边）由 `examples/hit-boundary.as` 钉住，防止后人在不知情的情况下改成模糊判定。

---

### 3.5 三条运行时契约：`setChildIndex` 判据顺序 / roll-over 对 / `drawPath` 解释器（阶段二百七十五 · adl 51.4.1 实测）

三条都是「API 在 AIR 里存在、我们的实现却在**语义**上不同」的缺陷（登记为 `asaotui/compiler-gaps.md` 的
G24 / G25 / G26）。它们的共同点是：**只有拿真 AIR 逐条量过，才知道正确的判据长什么样**——靠读文档
或凭直觉都会写错，其中 G24 的顺序甚至是**反直觉**的。

**① `DisplayObjectContainer.setChildIndex(child, index)` 的判据与顺序。**
实测（`temp/g242526/air-sem.txt`，探针 `AirSem.as`）三条错误**依次**是：

| 情形 | 抛出的错误 |
|---|---|
| `child == null` | `TypeError #2007`「Error #2007: Parameter child must be non-null.」 |
| `index < 0`、`index >= numChildren`（**空容器任意索引都算**） | `RangeError #2006`「Error #2006: The supplied index is out of bounds.」 |
| `child` 不是调用者的孩子 | `ArgumentError #2025`「Error #2025: The supplied DisplayObject must be a child of the caller.」 |

**顺序是 null → 索引 → 是否我的孩子**。决定性证据有两条：`setChildIndex(nonchild, 99)` 报的是
`#2006` 而**不是** `#2025` ⇒ 索引判定在孩子判定之前；`setChildIndex(null, 0)` 报 `#2007` ⇒ null 判定
在最前。另外 `getChildIndex(nonchild)` ⇒ `#2025`、`getChildAt(-1)` / `removeChildAt(-1)` ⇒ `#2006`，
与上表同源。三条判据都必须在**任何写入之前**：被拒绝的调用绝不改变子件顺序。

**为什么这条重要**：夹紧越界索引的实现「恰好」把最后一个孩子放到正确位置，画面**逐像素相同**，
所以任何截图门、任何 AOT 探针都看不见差别；只有真 AIR 会抛。见 `asaotui/reviews/air-sweep-2026-10-24.md`。

**② roll-over 事件对（`rollOver`/`rollOut`）与 mouse 对（`mouseOver`/`mouseOut`）的差别。**
用**真光标**驱动 `adl`（posted `WM_MOUSEMOVE` 会被物理光标重推，测不准）得到的契约：

- 进入：先 `rollOver`（`bubbles = false`、`eventPhase = 2`，从命中目标**逐个向祖先**发），再 `mouseOver`
  （`bubbles = true`，**从目标向外冒泡**，`currentTarget` 逐层换成祖先）；
- 离开：先 `mouseOut`（冒泡），再 `rollOut`（不冒泡，自内向外）；
- **目标不变则一个事件都不发**；
- **不发多余的 leave/enter**：只对「指针已不在其子树内」的节点发 `rollOut`，只对「指针原先不在其子树内」
  的节点发 `rollOver`。这条在「子件被摘出显示树」时尤其关键——AIR 是拿**移除之前的那条链**做抑制判定，
  所以我们把「刚被移出的容器」作为 `anchor` 参与判定，而不是把旧目标置空（置空会让祖先误以为指针是新进来的）；
- 链**止于 Stage**：Stage 只收到冒泡的那一对，不参与 roll 对；
- handle 从显示树摘掉的**下一拍**仍要对那个（已脱离的）节点投递 leave ⇒ 需要一个帧边界补发点，且该目标必须是
  **永久 GC 根**（应用可能已丢掉最后一个引用）；
- 窗口退出时离开对的坐标是 **`-1,-1`**（不是最后那个窗内坐标）。

**已知分歧**：对「已脱离节点的补发离开对」，AIR 报 `stageX/stageY = 3,3`——既不等于最后的窗内坐标，
也不等于移除位置，AIR 自身无法解释；我们报**真实指针位置**（如 `60,60`）。取可解释的那个，不模仿。
逐行对照：`temp/g242526/mouse2-air.txt` vs `mouse_aot.txt`（108 行，事件类型/顺序/target/currentTarget/
bubbles/phase 全同，仅上述坐标差 4 行）。

**③ `Graphics.drawPath(commands, data, winding)` 的解释器口径。**

| 情形 | AIR 行为 |
|---|---|
| 常量表 | `NO_OP=0 MOVE_TO=1 LINE_TO=2 CURVE_TO=3 WIDE_MOVE_TO=4 WIDE_LINE_TO=5 CUBIC_CURVE_TO=6` |
| `winding` 非法 | `ArgumentError #2008`「Error #2008: Parameter winding must be one of the accepted values.」 |
| `data.length` 为奇数 | `ArgumentError #2004`「Error #2004: One of the parameters is invalid.」（**在画之前**） |
| 短数据 / 空数据 / `null` 向量 / 未知命令值 / `NO_OP` | 不抛 |
| 命令表**只有** `MOVE_TO` + 一段曲线 | **不产生填充面**（0 ink），但**描边照画**（236 ink）。**这是 `drawPath` 独有的怪癖**：同一份几何走平 API（`moveTo` + `cubicCurveTo`）**会填** |

`cubicCurveTo.length == 6`、`drawPath.length == 3`（第三参默认 `evenOdd`），自身永不抛（NaN、作为首命令
都不抛）。`GraphicsPathWinding` 是**常量袋**（构造器不 public）：`EVEN_ODD="evenOdd"` / `NON_ZERO="nonZero"`，
winding 是**组级状态**（记在 `Graphics` 上，`endFill` 时重放）。

**「单段曲线不填」不是「未闭合不填」**（Pix8 七格实测）：`[MOVE_TO, LINE_TO, LINE_TO]` 的**未闭合**三角形填充 **248226**（平 API 同样 248226）；`[MOVE_TO, CUBIC_CURVE_TO, CUBIC_CURVE_TO]` 填充 **232198**；只有「正好一整条命令表 = `MOVE_TO` + 一段曲线」是 0。所以规则是**段数 ≥ 2 才填**，且**只在 `drawPath` 上成立**。我们这一格**不复刻**（会多填一块），理由与量值见 `compiler-gaps.md` G26。

**紧包围盒**（推翻本项目旧注释「控制点入包围盒，同 `SkPath::getBounds()`」）：AIR 的 `width/height` 是
**曲线的紧包围盒**。`moveTo(10,50) + cubicCurveTo(10,0, 90,0, 90,50)` ⇒ **80x37.5**（凸包会给 80x50）；
`curveTo(10,0, 90,50)` ⇒ **80x25**（凸包 50）。实现取**导数零点**（二次解一次方程、三次解 `A t²+B t+C`，
只有 `t∈(0,1)` 才取），于是纯 C 构建与 Skia 构建量到同一个盒子（`as_gpath_quad` / `as_gpath_cubic`）。

**已知残差**：`drawPath` 画出的三次曲线**描边** coverage 我们比 AIR 低约 7%（笔宽/AA 采样口径不同，未定位），
其余各格在 1% 内（AA 阈值，非几何差）；两条都不产生可见结构差异，登记在 `compiler-gaps.md` G26。

---

### 3.6 未捕获错误的报告：折叠重复，但绝不丢计数（阶段二百七十八）

**语义前提（不是我们的发明）：** 帧回调（`ENTER_FRAME` 等）里抛出的未捕获错误在**帧边界
恢复**，进程继续跑 —— AIR 也不会因此终止播放器。于是"帧里有个 null 接收者"这种 bug
不是崩一次，而是**每次调用抛一次**。实测（`temp/crashmon/session-A-20261025-2232.log`，
Windows AOT 真应用）：一轮会话 **623 条完全相同的 `#1009`**，40 秒内刷满 stderr，把后面
真正的死因（`Present failed 0x887A0005` → 386 ms 后 AV）挤出了日志窗口。

**报告策略（`as_report_uncaught`）：**

1. 一条消息的**第一次出现照原样完整打印**；
2. 之后**同一条消息**的重复只在**同一秒内**折叠，且**最多折叠 20 条**——到 20 条就打出
   `(20 more of the same)`，计数清零重新累计。所以风暴的**密度**始终可见；
3. 攒下的计数在 `exit` 时由 `atexit` 钩子补打一行。**程序结束前的那一批不会消失**：
   一个 1 秒内跑完的风暴，修复早期版本会报"1 条"，正是被这条钉住的（示例 50 次抛错 →
   1 + 21 + 21 + 7 行，合计恰好 50）；
4. 计时与计数是 `ASC_TLS` 的：帧线程和 IO 回调线程可能同时抛错，共用一份"上一条消息"
   缓冲会互相截断文本。代价是**其他线程**在退出时残留的计数会丢 —— 已经是诊断信息，
   不值得为它引一条 per-thread 退出钩子，这条限制写在源码注释里。

**这不改变控制流。** 折叠的是报告，不是抛出：`examples/uncaught-storm.as` 里 50 帧全部
跑完（`frames == 50`），每一帧都真的抛了，只是日志只留 4 行。

**归属：** 这不是一个 `adl` 对齐项 —— AIR 的错误/trace 输出格式本来就和我们的
`Uncaught exception: ...` 不同，这一节是我们的**诊断约定**。它不改变任何 `flash.*` 的
API 面、错误码或事件顺序，只决定同样的信息写进 stderr 时写几遍。

定位到**具体哪一行代码**用 `ASC_NULL_TRACE=1`（见 `docs/zh-cn/win32.md` §3.14），
那会把 `#1009` 的消息追加生成 C 的 `[文件:行]`。

### 3.7 对象 `alpha` 的合成口径：AIR 逐图元相乘，我们曾经逐对象隔离层（阶段三百一十五 · adl 51.3.2 实测）

**`adl` 的实测行为**：`DisplayObject.alpha < 1` **不是**一个「先把子树合成到一张图、再用这个 alpha
贴回去」的图层。AIR 把 alpha **乘进每一次绘制**，因此：

- 子树只画 **1 个**图元时，两种做法逐像素相同（我们的折叠就是按这个前提做的）；
- 子树画 **≥2 个重叠**图元时，两者不同。实测（`temp/alphafold/`，同一份 `.as` 分别 `adl` 与 AOT，
  `BitmapData.draw` 后逐点取样）：一个 `alpha=0.5` 的 Sprite 里两个**重叠的不透明矩形**，
  重叠点 `adl` 给 **`ff7f7f3f`**、我们（隔离层）给 **`ff7f7f00`**。分子式也对得上：
  AIR = 蓝 0.5 → 黄叠上去留下 63 的蓝；我们 = 重叠区先合成成纯黄，再整体乘 0.5 ⇒ 蓝 0。

**8 位覆盖度是截断，不是四舍五入**。同样由 oracle 抓出：`255 * 0.5 = 127.5`，`adl` 用 **127**，
而 `SkPaint::setAlphaf(0.5)` 四舍五入成 **128**（半透明填充 `ff800000` vs `ff7f0000`，
`0.5×0.5` 嵌套 `0x40` vs `0x3f`）。折叠 alpha 的胶水因此先量化为 `(int)(mul*255)/255` 再乘。

**当前实现与残余**：只有「子树恰好画 1 个图元」的对象折叠 alpha（其余仍走隔离层，这是阶段二百一十四
以来一直的行为，本阶段没有改动它）。所以**已知分歧只剩一条**：容器里 ≥2 个重叠图元 + `alpha<1`。
要整体对齐需要把全部绘制入口（`drawCircle`、九宫格、文本、Stage3D）都接进折叠通道，已登记在
`TODO.md` 的遗留表里；判据与取舍见 [`skia.md`](skia.md) §6.14。

### 3.8 `with` 的作用域、`in` 的成员判定、以及函数值里的 `this`（阶段三百三十八～三百四十一 · adl 51.4.1 实测）

三件事都围绕「一段名字到底在哪一层解析」，所以放在一起记。证据台 `temp/proxyany/`：`MainW.as`（`with`
接收者矩阵 W1–W8）、`MainI2.as`/`MainI3.as`/`MainI4.as`（`in` 的 J/K/L 三组）、`wcap/Main.as` 与
`wcap/Main2.as`（闭包捕获 A–N）、`thisbp/Main.as`（`this` 的 U1–U9），每份都有 `ours*.as` 镜像。

**1. `with` 只改「名字的基址」，不改对象**。`with (obj) { x }` 在 `obj` **有** `x` 时把引用基址交给
`obj`，否则落回词法作用域（ES3 原文）。因此接收者的成员面决定了一切：Array / `Dictionary` / 接口
走运行时的 `as_dyn_*`；`String` / `Vector` 是**编译期封闭集**（名字表 + 静态发射器，体内写形态暂不接，
见 `TODO.md` 遗留表）；**Function / 类 / RegExp 三类接收者的成员面已在阶段三百四十五 全部落地**
（证据台 `temp/with3/`，Main1..14 探针 + `ourall.as` 镜像双端 diff=IDENTICAL）：

- **Function 接收者**（`with (f2)`）：`length`=实参个数；`toString()`=`"function Function() {}"`；
  `call`/`apply` 是**绑定到接收者**的方法（arity 1，缺参按接收者 arity 报 `#1063`）；`valueOf()` 是
  函数本身（`valueOf() == f2` 为 true）；`hasOwnProperty('length'/'prototype')`=true、
  `propertyIsEnumerable` 恒 false；`prototype` 是**每函数独立**的空动态 Object（同一函数的两次读取
  同一身份，跨函数不相等——按 (fn, env) 身份缓存，与函数相等比较同口径）；`"call" in f2` 的成员集 =
  call/apply/length/toString/valueOf/hasOwnProperty/propertyIsEnumerable/prototype 八个（`name`/`arguments`
  **不是**成员）；未知名 → `#1065`；`length` 写 → `#1074`（"on Function."）；方法写 → `#1037`。
- **类接收者**（`with (KC)`）：静态字段/方法/getter/setter/const 全通（编译期直接发射）；实例字段
  不可见（`#1065`）；`toString()`=`"[class KC]"`、`valueOf()` 是类本身；`hasOwnProperty('toString')`
  =true 且**声明的静态成员也算 own**（`hasOwnProperty('sv')`=true）；`propertyIsEnumerable` 恒 false；
  const 写 → `#1074`（"on class <fqn>."）、方法写 → `#1037`、getter-only 写 → `#1074`；`delete` 静态
  成员 = **false**（不是编译错）；null Class 接收者 → `#1009`；`with (KC) { var t:Function = toString;
  t() }` → `#1006`（值形态不可调，只有 with 体内的调用形态是 `"[class KC]"`；隐式强制转换 `* →
  Function` 不检查）。
- **RegExp 接收者**（`with (re)`）：`source`/`global`/`ignoreCase`/`multiline`/`dotall`/`extended` 六个
  **只读 getter**（写 → `#1074`；此前是普通字段、写不报错）；`lastIndex` 可写；`exec`/`test` 共享
  lastIndex 状态；`toString()`=`"/ab/gi"`（无 flag 是 `"/cd/"`，保留斜杠）；**`flags` 从来不是成员**
  （`#1065`——此前我们暴露了 `flags`/`compiled` 可读字段，已移入内部槽 `_flags`/`_compiled`）；
  方法写 → `#1037`。

三类接收者之外的同批实测：`f2.call`/`f2.apply` 作为**值**是绑定方法（`c(1,2,3)`=接收者的 `(2,3)`
调用、`c.length`=1、`f2.toString.length`=0、`f2.call == f2.call`=true、apply 值第二参非数组且非
null/undefined → `#1116`）；`KC.prototype`/`f2.prototype` 是每类/每函数独立的空动态 Object；
Function 相等改 **(fn, env, arity)** 身份比较（原来对 `as_fn` 指针直接 `==`，两个材质化实例恒不等）；
密封实体的 `valueOf()` 静态路径返接收者本身（`Object` 槽仍走 `as_dyn_call` 保 §3.9 的盒装原始值契约）。
**with 体内给「对象没有、词法也没有」的名字赋值 = 隐式全局**（`with (KC) { noSuchStatic = 5 }` 不抛错、
跨闭包可见，见隐式全局行）。

**2. `key in value` 判的是「值的运行期类有没有这个成员」**，与 `value` 的静态类型无关。`adl` 的读数：
`"0" in "abc"` 与 `"x" in "abc"` 都是 **false**（`String` 只认方法名与 `constructor`）、
`"2" in [1,2]` 是 false（`Array` 只认方法与 `length`，**不认下标**）、`"bar" in obj` 在
`obj["bar"] = 1` 之后才变 true、`"x" in null` 是 `#1009`、`"x" in undefined` 是 `#1010`、
`"toString" in 5` 是 **true**（包装类成员）。**这一条同时修掉一个真崩溃**：盒化字符串进 `in`
时若按 record 走 `as_dyn_has`，就是把字符串体当结构体解引用 ⇒ 段错误。

**3. `with` 体内的闭包捕获的是**对象**，不是名字快照**。`with (o) { f = function(){ return x } }`
之后：`o.x` 改写对 `f()` 可见、`f` 里的 `x = v` 落到 `o` 上、嵌套 `with` 全被捕获且内层优先、
闭包能活过块的退出。**但**闭包体里 `var` 出来的东西仍是普通函数局部，`this` 也仍是**创建点**的
（见下一条）。

**4. 函数值里的 `this` 由呼叫点决定，我们对不上（已登记）**。`adl`：`o.cb()` → `this = o`、
裸 `fn()` → `this` 是**全局对象**、`fn.call(a)`/`apply(a,…)` → `a`（普通函数认 `thisArg`）、
`with (d) { cb() }` → `d`。同一个闭包里**不带 `this.` 前缀**的名字却仍走创建点的词法作用域，
两者可以不同（`name` 得创建者实例、`this.name` 得接收者）。本子集把 `this` 词法捕获进 `env->this`
⇒ 九个探针全不同。要忠实需要「`as_fn` 带 self 槽 + 全局对象」两件表示层改动，见 `TODO.md` 遗留表
（**未静默吞掉**：`examples/proxy.as` §12 的断言只钉我们自己的行为面，不假装对齐）。

### 3.9 盒化原始值的成员面：一个值、两套表示、一扇门（阶段三百四十四 · adl 51.4.1 实测）

证据台 `temp/dynnum/`：`body.inc` 是 90 条断言的公共探针体，`mk.sh` 把同一份探针体分别包成 AIR 的
包层类和我们的脚本文件，两端跑同一份源再 `diff`（本轮结论：**逐字节相同**）；`body5.inc` /
`ours5b.as` 是 `toFixed` 舍入的 27 例补充探针。

**1. `*` 槽与 `Object` 槽存的是同一个值，成员面必须相同。** 本运行时有两套表示：裸 box tag
（`as_value`，`*` / 数组槽用它）和堆上的盒对象（`as_number_vt` / `as_boolean_vt` / `as_string_vt` /
`as_function_vt`，`Object` 槽用它）。AIR 的规则是**类决定成员面**：`var o:Object = 12.345;
o.toFixed(2)` 是 `"12.35"`、`o.toString(16)` 是 `"c"`，与 `var n:* = 12.345` 完全一致 ——
包装类成员（`toFixed`/`toExponential`/`toPrecision`/`toString(radix)`/`valueOf`）对**两种接收者都可达**。
实现上两条门（`as_any_call` / `as_dyn_call`）共用同一个 `as_prim_call`，不允许各写一份。

**2. 盒子自己的 DATA trait 只有 `length`（以及函数的 `prototype`）。** `("abc" as Object).length` 是 3，
`hasOwnProperty("length")` 是 **true**、`hasOwnProperty("0")` 是 **false**（字符下标不是 own property），
`propertyIsEnumerable` 恒 false；函数值的 `length` 是**声明形参个数**（`hasOwnProperty("prototype")` 为
true、`"name"` 为 false），`toString()` 是常量 `"function Function() {}"`。这些读在属性表遍历**之前**
就要答，否则落到 `#1069`。

**3. 格式化契约由实参校验兜住，不能夹取。** `toString(radix)` 的 radix 出 2..36 ⇒ `RangeError #1003`
（消息带具体值）；`toFixed`/`toExponential` 位数 0..20、`toPrecision` 1..21，越界**或缺失**都是
`RangeError #1002`（三种格式化器共用一条消息，缺失等于传 0）。`toPrecision` 必须补到指定位数
（`(1.5).toPrecision(3)` = `"1.50"`，走 `%g` 会把尾零吃掉），且 AIR 对**所有小值都保持定点**
（`(1e-20).toPrecision(3)` 是 `"0.0000000000000000000100"`），只有小数指数 ≥ 位数才转指数；负零印成
`"0.00"` 而不是 `"-0.00"`。

**4. 字符串方法的缺参是「按文档默认」，不是 `null`。** `("abc":*).charAt()` 是 `"a"`、`substring()` 是
`"abc"`、`indexOf()` 是 `-1`（它搜的是文本 `"undefined"`）、`replace("a")` 是 `"undefinedbc"` ——
缺的实参按 `undefined` 走强制转换即可，无需逐方法特判。

**5. 未初始化的 `*` 是 `undefined`，不是 `null`。** `var u:*;`、类字段、静态字段、`new Array(n)` 的洞
在 AIR 上都是 `undefined`（`u === undefined` 为 true），而 `Object` 类型仍是 `null`；这个差别决定
`var x:Object; x.foo` 报 `#1009` 还是 `#1010`。

**6. `in` 运算符对原始值接收者答包装类的成员集（2026-11-08，v0.4.357 起）。** `"toString" in 5`、
`"toFixed" in 5`、`"constructor" in 5`、`"valueOf" in true`、`"apply" in f` 在 AIR 上都是 true —— `in`
查的是该值包装类的成员面，与上面的方法调用同一套成员：`Number/int/uint` 含
`toFixed`/`toExponential`/`toPrecision`（`Boolean` 不含这三个），共有 `toString`/`toLocaleString`/
`valueOf`/`constructor`/`hasOwnProperty`/`propertyIsEnumerable`/`isPrototypeOf`；`Function` 另含
`apply`/`call`/`length`/`prototype`（`name` 为 false）。实现上 `as_number_has_member`/
`as_bool_has_member`/`as_fn_has_member` 与 `as_str_has_member` 同形，`as_in_v` 按 box tag 分派，静态
`Number/int/uint`/`Boolean` 路径与动态 `as_in_v` 共用这些表（`examples/in-primitive.as` 与 adl 逐字一致）。

**7. `toFixed` 的舍入方向是「精确二进制展开上的半上入 + 前导零截断」（阶段四百一十九 · avmplus 源码 + adl 51.4.1 实测）。**
此前三轮（三百一十四 / 三百四十四 / 三百五十）凭十进制串反推，结论是「既非银行家也非半上入、规则不可命名」；
本轮拿到 avmplus 源码（`core/MathUtils.cpp` 的 `convertDoubleToString`/`kFixedFraction` + `core/d2a.cpp`）定案三条：
① AVM2 在 double 的**精确值**上舍入，不是在十进制字面量上——每个 double 都是有限位二进有理数，
`snprintf("%.1100f")` 在 UCRT/glibc/musl 上都把它的精确展开打印出来，对其做半上入（首个被丢弃位 `>= '5'` 进位），
解释 `2.675→2.67`、`9.995→9.99`（真值略低于平局）与 `2.5→3`、`0.25→0.3`（精确平局向上）；
② **bugzilla513039**：`|v|<1` 且所请求位全是前导零时**禁用舍入**（`kFixedFraction` 的
`if (precision == 0 && exp10 != 0) round = false;`），解释 `0.5.toFixed(0)→0`、`0.05.toFixed(1)→0.0`；
③ 符号由原值决定（`-0.05.toFixed(1)→-0.0`），`-0` 本身归一成 `0`。`as_num_toFixed` 按这三条实现，
**693 格双端矩阵全一致**（`temp/tofixed3/`），钉 `examples/tofixed-round.as` + `unit: prim/PrimMethods`。
**残留**：大数（`Number.MAX_VALUE`）AIR 的 D2A 只给约「最短往返位数 + precision」个有效位再补零（带 off-by-one/two），
我们给全部精确位——这是独立的「有效位截断」行为，需移植 D2A 的 BigInteger 停止边界，已另登记（与「数值解析/格式化极值」行同源但面不同）。

**8. `int`/`uint` 的 `+ - *` 在 double 上计算，只在落 int/uint 槽时回绕（阶段四百五十五 · adl 51.4.1 实测）。**
AIR 的整数算术不在 int32 上溢出回绕：`2147483647 + 1` 得 `2147483648`、`2000000000 * 2` 得 `4000000000`、
`4294967295u + 1` 得 `4294967296`、`-1 * 0` 得 `-0`（`1/(-1*0)` 为 `-Infinity`）——这些值在 Number 上下文
（装箱 / 比较 / 除法 / `String()` / `Number` 槽）里都是**未回绕**的；只有赋给 `int`/`uint` 槽（含复合赋值、索引、位运算操作数）
才按 ES3 `ToInt32`/`ToUint32` 回绕（`var x:int = 2147483647 + 1` 得 `-2147483648`）。`is int`/`is uint` 是**值域检查**
（`2147483648 is int` 为 false、`is uint` 为 true；`-0 is int` 为 true），与原子 tag 无关。实现采「反向双值」：默认发射
double 形态（结果类型 `number`，Number 上下文天然正确），另携 `intCode`（无符号回绕的 native int32 形态，**定义良好**，
取代旧的有符号溢出 UB）专供 int/uint 落槽 / 索引 / 位运算——`intForm` 沿嵌套 int 链（`h*31+k`）传播，真 `Number` 操作数断链，
故阶段四百五十一的整型快循环与 `(h*31+k)|0` 哈希热路径**性能零回归**（vecint 1ms、inthash 0–1ms 实测）。一元负对 `uint`
同样走 double（`-2147483649u` 不再回绕成 `2147483647`）；`int` 一元负保留 native `-1` 可读形态。钉 `unit: emit/IntArithOverflow`
（8 检查）+ `examples/int-overflow.as`，oracle `temp/qcn/adl`。

### 3.10 生成 C 的默认警告集归零（阶段三百六十四 · clang 默认诊断 + mxmlc 51.4.1 实测）

一份 41.4 万行的真实产物（`bin-aot/TalkMED Meeting.c`）用 `clang -O2` 编译时报了 **725 条警告**。它们
不是噪声：**默认打开的**诊断（`-Wparentheses-equality`、`-Wreturn-type`、`-Wunused-value`、
`-Wnull-character`、`-Wpointer-integer-compare`、`-Wmacro-redefined`）每一条都指向一处我们「翻译得像
C、而不是像 AS3」的地方，其中两条背后是**真的语义 bug**（`false == null` 的真值相反、`Number == null`
根本编不过）。所以处理方式是**改发射器**，不是加 `-Wno-*`。

修完的账：725 → **0**（剩下的是本编译器自己的 SWC 烘焙说明，不是 C 编译警告）。

| 警告 | 数量 | 根因 | 修法 |
|---|---|---|---|
| `-Wparentheses-equality` | 650 | 子句条件本身带括号（`(a == b)`），我们又包一层 → `if ((a == b))` | 发射子句前先看整段是否已是**单个平衡括号组**，是就不再加括号 |
| `-Wpointer-integer-compare` | 38 | `false == null` / `1 == null` 被直译成 C 的 `false == NULL`（真值相反）与 `0.0 == NULL`（**编译错误**） | 一侧是 `null` 字面量、另一侧是原始类型时**折成常量**（AS3 语义：原始值与 `null`/`undefined` 恒不相等，`adl` 实测 `bf==null → false`、`i==null → false`、`n==null → false`），副作用非纯时保留 `((expr), false)` |
| `-Wreturn-type` | 114 | ① 有返回类型的函数能落到 `}`；② 未类型化函数（含 SWC 帧脚本，返回 `any`）落空；③ 索引 `switch` 的链式 `if/else` 缺 `default` | ① 按 **mxmlc 同一条规则**在编译期报错（见下）；② 补 `return as_v_undefined();`；③ 非 void 函数补 `default: return <零值>;`（链上必然命中，clang 只是证不出穷尽） |
| `-Wunused-value` | 30 | 语句位置的值被丢掉，却仍造了中间量：`x[i]++`、`x[i] ||= v`、`x[i] &&= v`、`?:` 语句、纯读取语句、`for (i; …)` 的初始化子句 | 语句位置走**丢弃路径**（只发一句 store，不造 temp、不重复读元素），`?:`/纯读取语句加 `(void)`，`for` 初始化加 `(void)(…)` |
| `-Wnull-character` | 5 | TS 源码里的 `'\0'` 写成单反斜杠，生成的 C 里是**真的 NUL 字节**塞进 char 字面量 | 改成双反斜杠，生成 `'\0'` 两个字符 |
| `-Wincompatible-pointer-types-discards-qualifiers` | 2 | `Capabilities` 的实现返回 `const char*`，而 AS3 侧字段是 `char*` | 显式转 `(char*)`；拼接数组改 `const char* parts[]`（`as_str_concat_n` 收 `const char**`） |
| `-Wmacro-redefined` | 3 | 同一个翻译单元里两组同名宏，含义不同（键盘修饰位 vs AppKit 的 `NSEventModifierFlag`） | 后者更名 `SK_KEM_*` |

**「非 void 函数必须每条路径都返回值」的接受集与 mxmlc 逐字对齐**（`temp/warnprobe/mxmlcchk/RL1..RL8`）：

- `if (x) { return 1; }` 之后落到 `}`、`switch` 没有 `default` → **报错**（mxmlc：「函数没有返回值。」）；
- `try { return } catch { return }`、`switch` 的 `default: throw` → **接受**；
- 循环这条**不对称**，且必须照抄：`for (;;)`（省略条件）算「永不落下」而接受，而 `while (true) {}`、
  `do {} while (true)`、`for (; true; )` **一律报错** —— 参考编译器根本不推理循环条件，我们若自作聪明
  接受 `while (true)`，就是在编译 `mxmlc` 拒绝的程序；
- 未类型化与 `*`/`any` 返回的函数**豁免**（AS3 定义落空为 `undefined`），发射器补 `return as_v_undefined();`
  让 C 不再读脏栈。

链接侧的 `ld: warning: ignoring duplicate libraries: '-lz'` 也一并消掉：`--air-app` 的清单自带 `z`，
固定链接表里又有 `-lz`，去重时**保留清单写的那一个**（位置是用户的意思）。

回归钉子：`test/unit/c-warnings.ts`（把上述全部形态编进一支程序，用 clang **默认警告集**编译，断言
零警告；`-Wall` 刻意不用，否则会撞上运行时的 C89 结构初始化器噪声）、`test/unit/diagnostics.ts`
的 `r1..r9`（返回值路径的接受集）。

### 3.11 `setPixels` 的矩形裁剪：只为**落在位图内的格子**消耗一个字（阶段三百七十四 · adl 51.3.2 实测）

`BitmapData.setPixels(rect, inputByteArray)` 的说明是「按矩形逐像素读一个 32 位 ARGB 字」。
但矩形越界时「逐像素」指的是**谁**，规范没写。我们的旧实现选了「矩形里的每个格子都读一个字，
越界的格子丢掉写入」，于是：

| `64×48` 位图上的 rect | 重叠格子 | adl 消耗的字 | 我们修前消耗的字 |
|---|---|---|---|
| `(0,0,64,48)` | 64×48 | 3072 | 3072 |
| `(60,44,10,10)` | 4×4 | **16** | 100 |
| `(-3,-3,10,10)` | 7×7 | **49** | 100 |
| `(-5,5,20,20)` | 15×20 | **300** | 400 |
| `(63,47,2,2)` | 1×1 | **1** | 4 |
| `(100,100,10,10)` | 无 | **0，且不抛** | 0，但游标不动也不抛 ✓ |
| `(1,1,0,2)` / `(1,1,2,0)` | 无 | **0，不抛** | 0，不抛 ✓ |

也就是说 adl 先把矩形裁到位图内，再按**裁剪后的矩形**行优先读字节：越界的格子既不写也不占游标。
我们多读的那部分会让整帧字节错位（所以越界矩形写入的画面是斜的/花的），而且在帧长度只够裁剪后大小时
会抛 adl 不抛的 `EOFError #2030`。

真实应用里 `ANEVideo.as` 传的是 `videoBitmapData.rect`（永远不越界），所以这条没在线上暴露；
但只要有人传「摄像头的可见区域」而不是整幅，就会踩到。

实测方式与回归：`temp/vidcopy/` 19 个 case（含上表全部行）在 adl 与 AOT 上比游标位置和像素；
`examples/bitmap-setpixels-clip.as` 把它压成 7 组断言。同时保留 `examples/bitmap-setpixels-eof.as`
原意：短包先填能填的、再抛 `#2030`（那是 AIR 的真实契约，不是我们括的）。

同一轮实测还曝光了另一条**未修**的分歧：`transparent=false` 的位图，adl 在
`getPixel32`/`getPixels` 输出时把 alpha 强制成 `0xFF`，我们保留源字里的 alpha
（adl `FF030201` vs AOT `04030201`）——见 `skia.md` §6.18「如实报明」。

### 3.12 `import` 的作用域是「块」，自由函数的签名属于**声明它的那个作用域**（阶段四百七十一 · mxmlc 51.4.1 实测）

AS3 的 `import` 不是文件级指令：写在 `package p { ... }` 里的只对**那个包块**可见，写在包块之外的
只对**文件级声明**可见，两个方向都不泄漏；而且它对**整个块**生效，写在声明后面也算。七组探针
（`temp/impscope/adl/`）逐条实测：

| 探针 | 形态 | mxmlc 51.4.1 |
|---|---|---|
| a | 包内 `import alt.DisplayObject` + 包外 `import flash.display.DisplayObject`，文件级 helper 收 flash 的 `Stage` | **接受** |
| b | 文件级函数用**包内** import 的短名 | 错误：找不到类型 `DisplayObject` |
| c | 包内类用**包外** import 的短名 | 错误：找不到类型 `DisplayObject` |
| d | 把包内那个 `alt.DisplayObject` 传给文件级 helper | 错误：`DisplayObject` → 不相关类型 `DisplayObject` 的隐式强转 |
| e | 包外 import 写在 `package` **之前**，包内类用它 | 错误：找不到类型（位置不改变归属） |
| f | 包外 helper **类**用包内 import | 错误：找不到类型 |
| g / h | import 写在**声明之后**（文件级 / 包块内各一） | **接受**（块内提升） |

这不是学院派细节：Starling 的 `starling/core/Starling.as` 正是 a 的形状——包块 import
`starling.display.DisplayObject`，文件尾再 import `flash.display.DisplayObject` 给文件级 helper
`isNativeDisplayObjectEmpty` 用，源码注释写着「put here to avoid naming conflicts」。

我们此前有两处不符：

1. **parser 只有一张文件级 import 表**，包块内外的 import 混在一起，短名同名时后写的赢；
2. **自由函数不带 import 上下文**（`FuncInfo` 只有 `params` 的原始类型名），于是形参类型在
   **调用方**的作用域里解析——原型、定义、thunk、调用点四处一起解析成调用方那个类。

两者叠加的结果是 `helper(_nativeStage)` 被判成 `Stage → starling.display.DisplayObject` 的隐式强转。
注意这条**不是**阶段四百七十（实参类兼容性闸门）引入的缺陷：闸门只是把一个早就存在的错误解析
**暴露**出来——修前生成的 C 里，helper 的形参、thunk 的 `as_v_req_inst` 和调用点的强转全都写着
`starling_display_DisplayObject*`，四处一致地错，C 编译器当然不报错。

现按 AIR 口径落地：parser 为包块与文件级各记一张表、在块结束时**封定**（覆盖块内全部声明，
实现提升），`FuncDecl` 与 `ClassDecl`/`InterfaceDecl` 一样携带本作用域的 import 快照；
`FuncInfo.importAlias` 让原型/定义/thunk/调用点统一走**声明作用域**。这与既有的
「方法形参走声明类的 alias」（`declAliasOf`）是同一条规则，只是补上了自由函数这一半。

**未修（如实报明）**：短名在本作用域的 import 表里查不到时，`resolveType` 仍会退到全局短名表，
所以 b/c/e/f 四种**泄漏形态我们仍然接受**（mxmlc 拒绝）。这是「多接受非法程序」而不是
「把合法程序译错」，且全局兜底是脚本作用域与大量既有示例的承重墙，收紧它是独立工程——
已登记在 `TODO.md` 的遗留表。

回归：`examples/import-scope.as`（6 组断言，adl 51.4.1 逐条 PASS）、
`unit: parser/ImportScope`（9 钉）、`unit: emit/FreeFunctionImportScope`（8 钉）、
`unit: diagnostics/ImportScope`（3 钉，含 d 的拒绝文案与 a 的放行）。

### 3.13 默认参数值在**声明作用域**求值，且须是编译期常量（阶段四百九十八 · mxmlc + adl 51.4.1 实测）

`function f(x:int = K)` 里的 `K` 属于**被调方**（声明处）的名字，不属于调用处。AIR 在编译期把默认值
折成常量：`mxmlc 51.4.1` 只接受声明作用域里的编译期常量表达式（实例字段 / getter / 方法调用 /
`this.v` 报「参数初始值设定项未知或者不是一个编译时变量」），`adl 51.4.1` 逐条读回
（`temp/refdefault/probe.cjs` c1–c20、`probe2.cjs` d1–d12）：

| 形态 | AIR 结果 | 探针 |
|---|---|---|
| 本类 `static const` / 常量算术（`K * 2 + 1`）/ `String` 常量（含 `A + "b"`）/ `int.MAX_VALUE` / `uint` 常量 | 接受（5 / 7 / `"hi"` / `"ab"` / 2147483647 / 17） | c1 c2 c3 c13 c15 c17 |
| `Math.PI`、他类 `public static const`（`Holder.HK`）、文件级 `const`、`null` | 接受（3.141592653589793 / 21 / 11 / null） | c4 c5 c10 c16 |
| 实例 `const`（`private const IK:int = 14`） | 接受（14，折成初值） | c14 |
| 调用方有**同名局部** / 调用方类有**同名 `static const`** | **被调方的常量赢**（c18 = 18 而非调用方局部 999；c19 = 190 而非调用方类常量 555） | c18 c19 |
| 动态调用（`*` 接收者 / `Function` 值） | 同样补上被调方默认值 | c20 d7 d8 d9 |
| 构造函数默认值（直接 `new`、`_new_default` 壳、`ctorfn` thunk）、`super()`（显式与隐式） | 读**基类** / 本类常量（4 / 6） | d1 d2 d3 d4 d5 |
| 实例字段、getter、方法调用、`this.v` | **拒绝**：不是编译期常量 | c6 c7 c8 c9 |

我们此前把默认值表达式在**调用处**的作用域里发射：`DynMesh(..., shape:int = SHAPE_BOX)` 报
`undefined variable 'SHAPE_BOX' in class city_Crowd`；调用方局部 `K = 777` 时 `new Callee().f()`
静默得到 777 而不是 5；带 `this` 的默认值在 `_dyn` thunk 里发射出 `this->IK`，而 thunk 的接收者
叫 `_this`，C 直接编不过。阶段一百零九只补了「thunk 发射时临时进入属主类作用域」这一半，
调用点（`emitArgs`）与 `super()` / 构造器壳 / 静态方法值 thunk 都还没按声明作用域走。

现按 AIR 口径落地：新 `Emitter.emitDefaultValue(p, rt, declOwner, declAlias)` 在发射默认值表达式期间
临时切到**声明作用域**——`currentClass = declOwner`（属主既不是类也不是接口，如匿名函数的 C 名，按
「无类」= 模块作用域处理）、局部 `scopes` 置空、闭包捕获清空、`withScopes` 置空、`funcAlias` 取声明方
的 import 表（自由函数用 `FuncInfo.importAlias`），并置 `inDefaultValue` 标志：`this` 直接抛
`CodegenError`（不再把调用方的接收者发出来）、实例成员只接受 `const`（折成初值），其余（字段 /
getter / 方法值）抛错；错误文案追加 `(default value of a parameter of <声明类>)` 指明归属
（位置仍是所在语句的行列，AGENTS §2.5）。六处默认值发射点（`emitArgs`、方法 `_dyn` thunk、
通用 thunk、内置工厂 `_new_default`、构造器壳、构造器 `_new_default`）统一走它，所有
`emitArgs` 调用点补上声明属主（构造器调用点、`super(...)`、实例 / 静态方法、自由函数为
`null`），构造器 thunk 与静态方法值 thunk 补传 `declOwner`（前者原来「属主即声明类」，
后者原来只传了写出引用的那个类）。`emitVarLexical` 的 `self` 改成惰性求值：在默认值里查静态
`const` 不该顺手调 `emitVar('this')`（否则静态常量路径也会抛「不能使用 this」）。

**兼容性说明（如实报明）**：mxmlc 拒绝的四种形态我们现在也拒绝，但**文案是自定的**，不是 AIR 的中文原文；
方法调用形态落到 `undefined variable '<name>' in class <Cls>`（裸名在声明作用域里解析不到实例
方法）再追加归属后缀。

回归：`examples/default-arg-scope.as`（c1–c20 / d1–d12 的断言全在）、`unit: emit/DefaultArgScope`
（14 钉：调用点 / 调用方类常量 / 实例 `const` 折叠与 `_dyn` thunk / 构造器壳与 `ctorfn` /
显式与隐式 `super()` / 自由函数的文件级 `const` / 四种拒绝与归属文案 / 静态方法值 thunk 的声明属主）。

## 4. 保真与增强原则

§2 的红线与 §3 的分歧点都在回答「**怎么和 AIR 对齐**」。本节补上另一半：**对齐之外，什么算「增强」**。

1. **保真是底线（不可让的）。** AIR 已定义的语义必须**逐字**对齐——错误号、错误文案、事件顺序与次数、
   边界值、API 形状，一律以 `adl` 实测为准。增强**不得**改写任何 AIR 已定义行为：同一份 `.as` 在 `adl` 下
   是什么样，我们的产物里就必须是什么样。
2. **增强是增益（白名单，须论证）。** 只有当 AIR **未定义 / 明确不支持 / 没有对应物**时才允许增强，
   且**必须 opt-in**；不声明任何开关的默认产物保持与 AIR 同构。

**判据（很有用，且很硬）**：同一份输入，`adl` 能跑出正确结果而我们跑不出 → 那是**遗留缺陷**（入
`TODO.md` 的 `### 遗留待开发`）；`adl` 对同一输入**本来就报错**、或该 API 在 AIR 里压根不存在 → 我们做出来
才叫**增强**（入 `### 增强待做`）。

例：`Loader.load("*.svg")` 在 `adl 51.4.1` 下实测就是 `Error #2124: Loaded file is an unknown type.`——
AIR 的 `Loader` 规范三处一致地只支持 SWF / JPG / PNG / GIF，**SVG 从不在范围内**。故「支持 SVG」是**增强**，
不是补平差距。

**增强的五条判定标准**（落在 AIR 语义之外、绝不静默、跨端差异显式列出、opt-in 不膨胀默认产物、过 DoD
——逐条含反例）见 [`enhancements.md`](enhancements.md) §1.2。**为什么这里值得增强**（链接成熟生态、
吃编译器红利、与宿主 C 互调、跨出浏览器/桌面）见同文 §1.3。

**一处容易误判的「像增强但其实不是」**：`--air-app` 的**编译面**（阶段一百二十四）。此前它编译
`src/` 下全部 `.as`，如今按**主类的传递闭包**收面（`src/reach.ts`）——这**不是**增强，而是**停止过度近似
AIR**：`mxmlc`/`adl` 本来就只链从文档类可达的传递闭包（`-link-report` 实测 away3d 六个 demo 各
158–246 个 def，而 485 个文件里 198 个不被任何 demo 触及）。判据仍是上面那条，只是方向相反：`adl`
从不打包那些资源、从不因不可达类里的坏 `[Embed]` 报错，而**我们此前会** ⇒ 收面是**修掉过度近似**。
要让产物范围**超出** AIR（例如强制把整棵树都编进去）才需要 `--all-sources` 这种具名开关。

**另一类容易误判的「像新语义其实不是」**：`&&`/`||` 的**操作数透传**与**空串为假**（阶段一百二十五）。
两者都是 AIR/ES3 **已定义**的行为，只是我们此前译错了（`bool && Array` 把透传值解箱抛 `#1034`；静态
`String` 条件用 `char*` 非空测试把 `""` 判真）—— 按本节判据，这是**遗留缺陷被修对**，既不是增强、
也不新增缺口。口诀：**凡 `adl` 能跑出结果而我们跑不出的，一律先当遗留处理**，只有在 `adl` 本身就报错、
或该 API 在 AIR 里压根不存在时，才进 §5 的增强清单。

## 5. 增强待做（超出 AIR 的增强清单）

以下各项均满足「AIR 未定义 / 不支持」这一前提，属**增益**而非欠账；清单本身不含任何 AIR 语义改写。
完整动机、依赖、成本、目标端与逐项说明见 [`enhancements.md`](enhancements.md) §3/§4。

| 增强项 | AIR 现状 | 目标端 | 成本 |
|--------|---------|--------|------|
| SVG 运行时解码（`Loader.load("*.svg")`） | ✗ 从不支持（实测 `#2124`） | native：库已构建+已链接，缺胶水；web：需重编 Skia 开 expat | 中 |
| Lottie 矢量动画（Skottie） | ✗ 无对应物 | native：库已构建+已链接，缺播放器 API；web：需重编 | 中 |
| WebP / BMP / ICO 等格式解码 | 部分（仅 JPG/PNG/GIF） | 两端（`SkCodec` 已编入，**待实测**） | 低 |
| 相机 RAW / DNG 解码 | ✗ | native：`libpiex`/`libdng_sdk` 已构建；web：需重编 | 低-中 |
| 原生着色器直通（GLSL ES 3.00 源 → MSL/HLSL） | ✗（只有 AGAL 寄存器语言） | **进行中**：native 通路与 M3 能力面已真机验收（`shader-m30`/`shader-m31`）；**web 直通（M4）已落地**（wasm 直接吃 ES 3.00 源，五个 demo 真浏览器自检绿）；只剩 D3D12 待 M5 | 中 |
| FFI：直调宿主 C 函数 | ✗ | native（「直接转 C」的独有红利） | 中 |
| LTO / PGO 构建开关 | — | 两端 | 低 |

（上表是摘录；`enhancements.md` §3 的完整清单为 **15 项**，另含矢量图形上屏、GPU 通用计算、
无窗口/服务端出图、64 位整数、`Vector.<Number>` SIMD、真并发 `Worker`、帧录制/确定性重放、
可读 C 作为一等交付物等。）

---

## 6. 使用方式

1. 实现新特性前，查 §1 对应权威源，确认真实 AS3 语义；
2. 对照 §2 红线表，把「AS3 与 C 的差异」写进代码注释；
3. 遇到 §3 分歧点，先在本项目内确认决策；
4. 拟做 AIR 之外的增强前，先过 §4 的两条原则 + [`enhancements.md`](enhancements.md) §1.2 的五条标准
   （尤其「落在 AIR 语义之外」与「opt-in 不膨胀默认产物」）；
5. 若 `AIRSDK_HOME` 可用，用 `$AIRSDK_HOME/bin/mxmlc` 对同一 `.as` 输入做**对照验证**（AGENTS.md §2.4 已约定）。
