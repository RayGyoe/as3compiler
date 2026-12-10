# 无障碍（`flash.accessibility`）

> **状态横幅（2026-12-06 阶段四百七十三，v0.4.455 → v0.4.456；同日阶段四百七十四，v0.4.456 → v0.4.457）**：`flash.accessibility` 的
> **AS3 API 面已全量落地**——`Accessibility`（final、纯静态）、`AccessibilityProperties`（6 个公共字段）、
> `AccessibilityImplementation`（`stub`/`errno` + 12 个可覆盖方法）、`ISearchableText`、
> `ISimpleTextSelection`，以及 AIR 声明在显示类上的两个挂点
> （`DisplayObject.accessibilityProperties`、`InteractiveObject.accessibilityImplementation`）。
> **平台桥：Windows 已有，macOS 仍无。** 阶段四百七十四补上了 **Windows MSAA `IAccessible` 桥**
> （`vendor/a11y_win.cc` + `vendor/a11y_ops.h`，`ASC_USE_A11Y=1` **只在 Windows native desktop** 定义，
> 详见 §4）：`Accessibility.active` 读 `sk_a11y_is_active()`（首次 `WM_GETOBJECT` 之后为 `true`）、
> `sendEvent` 走 `NotifyWinEvent`、`updateProperties` 发 `EVENT_OBJECT_NAMECHANGE`、
> `Capabilities.hasAccessibility` 问 `as_cap_has_accessibility()`（桥链接时 `true`）。
> **macOS `NSAccessibility` 仍未实现**：darwin 构建不链接桥，因此 `Accessibility.active` 恒为 `false`、
> 两个静态方法**不回调任何** `AccessibilityImplementation`（这正是 adl 在无读屏器时的实测行为），
> 而 `Capabilities.hasAccessibility` 如实答 `false`（AIR 桌面端答 `true`）——**不谎报能力**（AGENTS.md §1.5）。
> 非 native / 非 Windows（wasm、web、纯 C）同样没有桥。
>
> 验收：`examples/accessibility.as`（63 条断言，end-to-end 跑真实生成物）+
> `test/unit/accessibility.ts`（生成 C 级结构钉 + 两条负例）。所有语义口径均以
> **adl 51.4.1 实测**为准（`temp/accprobe/adl/Probe{,2..8,10,11,12}.as`），不是照抄参考文档。

---

## 1. 实现的 API 面

| 类型 | 形态 | 备注 |
|---|---|---|
| `flash.accessibility.Accessibility` | `final`，**只有静态成员** | `active:Boolean`（只读 getter）、`updateProperties():void`、`sendEvent(source:DisplayObject, eventType:uint, childID:uint, nonStandard:Boolean = false):void` |
| `flash.accessibility.AccessibilityProperties` | 可继承，6 个公共字段 | `name`/`description`/`shortcut`（默认 `""`）、`silent`/`forceSimple`/`noAutoLabeling`（默认 `false`） |
| `flash.accessibility.AccessibilityImplementation` | 可继承，`stub:Boolean` + `errno:uint` + 12 个可覆盖方法 | 基类体是 AIR 实测的默认值，**不是** `as_shell_unsupported` 空壳 |
| `flash.accessibility.ISearchableText` | 只读 `searchText:String` | 接口，动态写为 `#1074`（消息点名**接收者**类） |
| `flash.accessibility.ISimpleTextSelection` | 只读 `selectionActiveIndex:int` / `selectionAnchorIndex:int` | 同上 |
| `DisplayObject.accessibilityProperties` | 可空、保持引用同一性 | AIR 声明在 **`DisplayObject`** 上，`Shape` 也有 |
| `InteractiveObject.accessibilityImplementation` | 可空、保持引用同一性 | AIR 声明在 **`InteractiveObject`** 上，`Shape` **没有** |

实现位置：`src/symbols.ts`（类/接口/字段声明）、`src/emit.ts`
（`SHELL_CTOR_EXTRA` 的三个空串默认值、`emitAccessibilityImplMethod` 的 12 个基类体、
`Accessibility` 的 `_new`/静态体、`emitCapabilitiesConst` 的 `hasAccessibility`）。
两个挂点是 `isAccessor` 字段：反射表按 AIR 输出 `<accessor … access="readwrite">`，
写入点带 `gc_write_barrier`，GC 走 props 表精确扫描（tag 11）。

## 2. AIR 51.4.1 实测口径

### 2.1 `Accessibility`

- `new Accessibility()` **能通过 `mxmlc` 编译**，运行时抛 `ArgumentError #2012`
  `Error #2012: Accessibility$ class cannot be instantiated.`（`$` 是 AIR 对「无实例化构造器」的写法）。
- 继承被拒：`mxmlc` 报 `Error: Base class is final.`
- `active` 是**只读**静态 getter：类型化写入是编译期错误，动态写入是
  `ReferenceError #1074: Illegal write to read-only property active on class flash.accessibility.Accessibility.`
- `updateProperties()` 在**没有读屏器**时不抛异常（见 §3 的文档分歧）。
- `sendEvent`：三个必填参数 + 第四个可选 `Boolean`；`source == null` 抛
  `TypeError #2007: Error #2007: Parameter source must be non-null.`；其它取值（无论是否在显示列表上、
  任意 `eventType`/`childID`）都被接受，且**回调 0 次**。
- `describeType(Accessibility)`：`active` 出现在**类层**（不是 factory 内），
  `sendEvent` 带 `<metadata name="Inspectable"><arg key="environment" value="none"/></metadata>`，
  factory 为空（无实例成员）。

### 2.2 `AccessibilityProperties`

- 六个字段全部可写；`name = null` 被接受且**读回 `null`**（不是 `""`）。
- 三个 `String` 默认 `""`，三个 `Boolean` 默认 `false`。
- 拼写是 **`noAutoLabeling`**（`noAutoLabel` 不存在）。
- 可继承：子类保留全部字段，且实例仍可赋给 `DisplayObject.accessibilityProperties`。
- `describeType` 把六个字段都打印为 `<variable>`（不是 accessor）。

### 2.3 `AccessibilityImplementation`

- 字段：`stub:Boolean`（默认 `false`）、`errno`——**实测是 `uint`**，不是参考文档写的 `int`
  （`describeType` 打印 `type="uint"`；`-1` 读回 `4294967295`，`4294967296` 读回 `0`）。
- 基类默认返回（**十个静默**）：

  | 方法 | 基类行为 |
  |---|---|
  | `get_accName` / `get_accValue` / `get_accDefaultAction` | `null` |
  | `get_accSelection` / `getChildIDArray` | `null`（**不是空 Array**） |
  | `accLocation` | `null` |
  | `get_accFocus` | `0` |
  | `isLabeledBy` | `false` |
  | `accDoDefaultAction` / `accSelect` | 正常返回（no-op） |
  | `get_accRole` | **抛 `Error #2143`** `AccessibilityImplementation.get_accRole() must be overridden from its default.` |
  | `get_accState` | **抛 `Error #2144`** `AccessibilityImplementation.get_accState() must be overridden from its default.` |

- `stub = true` **不改变** `#2143`/`#2144`；捕获 `#2143` 后 `errno` 仍为 `0`。
- 不校验参数：`get_accName(-1)` / `get_accName(4294967295)` 都返回 `null`，
  `isLabeledBy(null)` 返回 `false`。
- 全部 12 个方法可覆盖；`super.get_accName(0)` 走到基类体（`null`），
  `super.get_accRole(0)` 重新抛 `#2143`。
- 类是**密封**的：动态创建未知属性 `#1056`、动态读未知属性 `#1069`，
  消息点名 `flash.accessibility.AccessibilityProperties` / `…Implementation`；
  已知字段可动态读写并按声明类型强制转换（`p["name"] = 5` → `"5"`，
  `p["silent"] = "x"` → `true`，`p["silent"] = ""` → `false`）。

### 2.4 两个挂点

- `accessibilityProperties` 声明在 **`flash.display::DisplayObject`**（`describeType` 的
  `declaredBy`），`Shape` 也有；默认 `null`，接受 `null`，保持同一性，接受子类实例。
- `accessibilityImplementation` 声明在 **`flash.display::InteractiveObject`**，`Shape` **没有**：
  类型化访问是 `mxmlc` 编译错误（`Access of possibly undefined property accessibilityImplementation.`），
  动态读 `#1069`、动态写 `#1056`。
- 写错类型（数字）是 `#1034 TypeError`：
  `Error #1034: Type Coercion failed: cannot convert 5 to flash.accessibility.AccessibilityProperties.`

## 3. 与官方参考文档的三处分歧（以实测为准）

| 文档说法 | adl 51.4.1 实测 | 本实现 |
|---|---|---|
| `AccessibilityImplementation.errno` 是 `int` | `uint`（`-1` → `4294967295`） | `uint` |
| `Accessibility` 只有 `active` 与 `updateProperties` | 还有 `sendEvent(source, eventType, childID, nonStandard = false)` | 实现了 `sendEvent` |
| 无读屏器时 `updateProperties()` 抛 `IllegalOperationError` | **不抛** | 不抛 |

## 4. 平台桥现状（阶段四百七十四）

### 4.1 Windows：MSAA `IAccessible` 桥已落地

`vendor/a11y_win.cc` + `vendor/a11y_ops.h` 实现完整的 MSAA `IAccessible`。
`withNativeDesktopBackends` 在 **Windows native** 构建里自动把它连同
`oleacc` / `oleaut32` 一起链接，**不需要改任何 build manifest**；生成侧靠
`ASC_USE_A11Y=1` 得知桥存在（`generateC` 没有 target 参数，所以这是一个 define）。

- **为什么是 MSAA 而不是自建 UIA provider**：AIR 的 12 个方法本身就是 `IAccessible`
  的词汇（`get_accRole` / `accLocation` / `accDoDefaultAction` …），Windows 自带的
  UIA↔MSAA bridge 会把 MSAA 客户端翻译给 Narrator / NVDA / JAWS。自建 UIA 需要重新
  发明 AIR 未定义的映射。
- **WndProc 子类化**：`WM_GETOBJECT` 必须回一个 LRESULT，而 SDL 的
  `SDL_SetWindowsMessageHook` 返回 `void` 做不到；所以桥 `SetWindowLongPtr(GWL_WNDPROC)`
  并把其余消息 `CallWindowProc` 转回 SDL 原过程，`SDL_DestroyWindow` **之前**还原。
- **ops 契约（`asc_a11y_ops`）**：33 个函数指针，只携带标量、`const char*` 与 opaque
  `void*` —— 桥不理解 `as_array` / `as_value` / 生成 vtable / 类 struct。生成侧
  `src/emit.ts` 的 `emitA11yBridge()` 发射**同一张表**并 `sk_a11y_register` 注册它；
  桥**按位置**读表，所以 `test/unit/a11y-bridge.ts` 逐字段、逐顺序钉住两半。
- **异常隔离在生成侧**：每个可能跑 AS3 的 op 自己 `as_jmp_push` + `AS_SETJMP`，
  catch 路径由 `as_a11y_note_error()` 统一 `as_jmp_pop()` 并恢复 `as_astack_depth`
  （一次 throw 会跳过所有 callee 的 pop，不恢复就**每次调用泄漏一帧**）。桥从不碰
  `as_jmp_stack`，`longjmp` 也不会穿过 COM 边界。
- **节点保存 path，不缓存 `DisplayObject*`**：读屏器会长期持有 `IAccessible`，缓存
  GC 管理的指针会悬垂；每次调用按 stage-root child-index path 重新 resolve。
- **暴露规则**：有 `AccessibilityImplementation`、或 `AccessibilityProperties` 非
  `silent` 的元素才暴露；未暴露的**容器透明下钻**，其暴露的后代被提升。
- **`accLocation`** 把组件 stage rect、AIR 相对组件的 `accLocation` 与 HWND client
  origin 合成为**屏幕坐标**。
- **`Capabilities.hasAccessibility`** 答「runtime 能否与读屏器对话」（桥链接时
  `true`）；**`Accessibility.active`** 答「是否已有客户端请求过 accessible object」
  （首次 `WM_GETOBJECT` 后 `true`）。两者语义不同，都不静默。
- **文本契约的平台边界**：`ISearchableText` / `ISimpleTextSelection` 是 AIR 的接口，
  **MSAA 的 `IAccessible` 没有对应 COM 成员**。它们经 ops 暴露（`has_search_text` /
  `search_text` / `has_text_selection` / `selection_anchor` / `selection_active`），
  生成侧按 `cls_ifaces` 探测接口、用 `as_dyn_get` 读 getter。平台侧 MSAA 探针因此
  **不覆盖**它们 —— 这是平台边界，不是缺口。

**已修的三个 MSAA 缺陷**（由进程内 `WM_GETOBJECT` + `ObjectFromLresult` 白盒探针发现）：

| 缺陷 | 症状 | 修复 |
|---|---|---|
| 未初始化 COM | `LresultFromObject` 在窗口线程失败，`WM_GETOBJECT` 答 0，客户端拿不到任何对象 | `sk_a11y_attach_window` 里 `OleInitialize(NULL)`（引用计数，宿主已初始化时无副作用） |
| `get_accChild` 用 0-based 索引 | MSAA 的 childID **从 1 起**、`CHILDID_SELF=0` 是容器自身；第一个子元素不可达，`AccessibleChildren` 回退成裸 childID，客户端遂对**窗口**问 childID，拿到窗口自己的 role/state/name | `CHILDID_SELF` 回容器自身（`AddRef`），其余用 `entries[child - 1]` |
| 无 `IEnumVARIANT` | oleacc 的 fallback 枚举只能给序号（1..N），而 AIR 的 childID 空间来自 `getChildIDArray`（如 `[7]`） | 桥实现 `IEnumVARIANT`：窗口的子元素回 `VT_DISPATCH`，实现的子元素回 `getChildIDArray` 的真实 childID |

### 4.2 仍然**不做**什么（诚实报明）

- **macOS `NSAccessibility` 未做**：darwin 构建不链接桥，`ASC_USE_A11Y` 不定义，
  `Capabilities.hasAccessibility === false`，`active` 恒 `false`。
- **非 native / 非 Windows**（wasm、web、纯 C）同样没有桥，行为同上。
- `Accessibility.sendEvent` 的 `<metadata name="Inspectable">` 未发射（内建类不发 metadata）。

## 5. 已知残留（均为**先前存在**的通用缺陷，非本阶段引入）

| 残留 | 现状 | AIR 51.4.1 |
|---|---|---|
| `describeType` 不输出**静态成员**（任何类） | 用户类的 `static var/method/getter` 全部缺席 | 类层输出 `<accessor>`/`<method>`/`<variable>` |
| `describeType(接口)` 形态 | 打印 type 形态、无 `<factory>`、无成员、无 `uri=` | class-object 形态 + `<factory>` + 只读 accessor（带 `uri="flash.accessibility:ISearchableText"`） |
| `describeType` 成员顺序 | 声明顺序 | AIR 为哈希顺序（如 `forceSimple, description, shortcut, name, silent, noAutoLabeling`） |
| Class 对象上的动态建属性 | `K["zzz"] = 7` 是 `CodegenError` | 允许，且可读回 `7` |
| 通过 Class 值**动态读静态方法** | 生成 C 引用未声明的 `*_call` 符号 → **非法 C**（用户类与内建类同样中招） | 返回可调用的 Function |
| 通过 Class 值**动态写只读静态** | `#0 Error: Writing X through a Class value is not supported by this subset` | `#1074 ReferenceError … on class <FQN>.` |

## 6. 本阶段顺带修掉的共享缺陷：`String === null`

`flash.accessibility` 的可空 `String` 字段把一个**共享的语义缺陷**暴露出来：
`var s:String = null; s === null` 之前被**编译期折叠为 `false`**（`!==` 折叠为 `true`），
因为严格相等的「类型族不同 → false」规则把 `null` 与 `String` 判为不同族。
AIR 实测（`temp/accprobe/adl/Probe12.as`）：`s === null` / `s !== null` / `null === s` /
`t.fs === null` 分别是 `true` / `false` / `true` / `true`；宽松 `==` 一直是正确的。
修复见 `src/emit.ts` 的比较分支：**只对 `String` 与 `null` 的严格比较**改为指针测试，
基元（`int`/`Number`/`Boolean`）仍折叠为 `false`（它们永不为 `null`），
副作用保留（`f() === null` 仍调用 `f`）。这条修复影响所有 `String` 的空值守卫，
由全量回归验证。

## 7. 示例与单元钉

- `examples/accessibility.as`：63 条断言，覆盖默认值/写入/`null`/子类、两个挂点
  （含 `Shape` 的 `#1069`/`#1056` 与 `#1034` 强制转换）、GC 存活（只经挂点可达的对象
  在 `System.gc()` 后仍在）、12 个基类体、`#2143`/`#2144`、`errno` 的 uint 环绕、
  虚分派与 `super`、`sendEvent` 3/4 参 + `#2007`、`new Accessibility()` 的 `#2012`、
  两个接口的 `is`/接口调用/`#1074`、`describeType` 片段、`Capabilities.hasAccessibility`。
- `test/unit/accessibility.ts`：生成 C 级结构钉（两个类对象与 FQN、props 行 tag、
  12 个方法的反射表签名、基类体不是 `as_shell_unsupported`、挂点的 tag-11 props 行与
  `gc_write_barrier`、两个接口的 class object 与接口 vtable、`hasAccessibility` 现在
  问桥门而非折叠常量、`String === null` 的三种发射形态）+ 两条负例（final 继承、
  `Shape` 无该 trait）。
- `test/unit/a11y-bridge.ts`：桥的结构钉 —— ops 两半逐字段一致、initializer 数量、
  guard 的 pop / `as_astack_depth` 恢复与「catch 块自己不 pop」的负例、COM 初始化、
  childID 基数、`IEnumVARIANT`、WndProc 子类化与还原、build wiring、window 生命周期、
  生成侧 API 挂点、生成 C 的 `ASC_USE_A11Y` gate。ops ABI drift 在未链接桥的主机上
  不可见，所以这些钉是**结构性的**而非运行时断言。
- 进程内 MSAA 白盒探针（`temp/a11y-probe/`，验证用、不入库）：自己发 `WM_GETOBJECT`、
  用 `ObjectFromLresult` 取回 `IAccessible`，逐方法断言 role / name / value / state /
  defaultAction / location / focus / selection / childCount / childID / doDefaultAction /
  select，并确认两个 void 方法真的回到 AS3（`clicks=1` / `selects=1`）、以及二次
  `WM_GETOBJECT` 仍可用。**30 pass / 0 fail**。UI 自动化在这台主机上看不到 AIR 窗口，
  也没有装读屏器，所以这是唯一能证伪桥的手段。
