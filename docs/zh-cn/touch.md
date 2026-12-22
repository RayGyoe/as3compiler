# 触摸输入与手势类形状（实测口径与实现）

> 本文回答一个问题：**多点触摸输入在我们的 AOT 产物里到底怎么走** —— 原生 SDL 手指事件、
> 浏览器 DOM 触摸、能力面怎么回答，以及手势事件三类为什么**只有类形状**。
>
> 口径来源分两半：**可测的**用真注入 / 真 DOM 事件实测（native 走 `SDL_PushEvent` 注入合成
> `SDL_TouchFingerEvent`，真实穿过事件泵；web 走页面脚本在 `#canvas` 上派发的 `TouchEvent`，
> 经 Emscripten 注册的监听器进入同一个 C 回调）；**不可测的**如实标为未实测 —— 本机 macOS
> 没有触摸屏，`adl` 不派发 `TouchEvent`，故 AIR 基线只能按 airsdk.dev 文档 + 既有类形状定标。
>
> 一句话结论：**`MultitouchInputMode.TOUCH_POINT` 下 native 与 web 两条臂走同一个生成派发器、
> 字段口径一致；AIR 默认的 `gesture` 模式不派发任何东西，因为本后端不做手势识别**。

---

## 1. 范围与阶段

| 里程碑 | 阶段 | 版本 | 内容 |
|---|---|---|---|
| M1 | 四百八十三 | v0.4.465 | native 派发：`SDL_FINGERDOWN/MOTION/UP` → `TouchEvent` |
| M2 | 四百八十四 | v0.4.466 | 能力面如实回答 + AIR 契约补齐 |
| M3 | 四百八十五 | v0.4.467 | web 臂：DOM touch → 同一派发入口 |
| M4 | 四百八十六 | v0.4.468 | 手势事件三类 + `GesturePhase`：**只补类形状** |

**明确不做**：手势识别与派发、触摸→鼠标映射（`Multitouch.mapTouchToMouse`）、
`TOUCH_OVER`/`TOUCH_OUT`/`TOUCH_ROLL_OVER`/`TOUCH_ROLL_OUT`/`TOUCH_TAP` 派发、
`InteractiveObject.startTouchDrag`/`stopTouchDrag`、proximity 事件、`isTouchPointCanceled` 置位。

## 2. 派发链路

```
SDL_FINGERDOWN / SDL_FINGERMOTION / SDL_FINGERUP          （vendor/window_glue.cc）
  → sk_touch_cb(win, finger, x, y, pressure, is_primary, mod, type)
  → ASC_window_on_touch                                    （src/emit.ts，含帧缓冲 plant）
  → ASC_stage_dispatch_touch
       inputMode 闸门 → 命中测试 → 舞台兜底 → 局部换算 → 构造 TouchEvent → 冒泡
```

| 要点 | 为什么 |
|---|---|
| 窗口 id 取 `e.tfinger.windowID` | 省掉它 id 默认 0，**副窗口的触摸会落到主窗口** |
| SDL 手指坐标是**归一化** 0..1，乘逻辑窗口尺寸 | 不换算则所有触点都挤在左上角 |
| 每窗口一个主触点闩锁：第一个按下的手指独占 `isPrimaryTouchPoint` 直到抬起 | 否则每个手指都报主触点 |
| 闩锁用**显式标志**、不用 id 哨兵 | `SDL_FingerID` 为 0 是**合法 id**；用 `== 0` 当「没人按下」会让第二个手指与第一个**双双成为主触点**（M3 顺带修掉的真实缺陷） |
| `stageX`/`stageY` 是只读 getter ⇒ 派发器的舞台点写在私有 `_stageX`/`_stageY` | AIR 拒绝对它们赋值；公共字段会让写被静默接受 |
| 私有槽默认 `NaN` | 用户构造的事件保持实测规则（`localX` 为 `NaN` 时 `stageX` 回 `NaN`，否则 `0.0`）；只有**我们派发**的事件带真舞台点 |
| `Stage.dispatchTouch` → `sk_touch_inject` → `SDL_PushEvent` | 注入的是**真实 SDL 队列**，不是直派发捷径 —— 所以没有触摸硬件也能端到端验收 glue 与 AS3 两半 |
| 触摸回调与 mouse/wheel/key/frame/resize/close 同级，**也种帧缓冲** | 它是第八个可重入 AS3 的原生入口，监听器里抛错必须能回卷到帧 |

**帧入口 plant 计数 7 → 8**（`test/unit/reflect.ts` / `setjmp.ts` / `stacktrace.ts` 随之更新）。

## 3. `Multitouch.inputMode` 闸门

| 模式 | 本后端行为 |
|---|---|
| `gesture`（**AIR 文档的默认值**） | **不派发**：AIR 在该模式派发 `GestureEvent`，而本后端不做手势识别；凭空造 `TouchEvent` 属静默错语义 |
| `touchPoint` | 派发 `touchBegin` / `touchMove` / `touchEnd` |
| `none` | 不派发 |

应用必须显式设 `Multitouch.inputMode = MultitouchInputMode.TOUCH_POINT` 才会收到触摸。

## 4. 字段口径

| 字段 | native（SDL） | web（DOM） | 说明 |
|---|---|---|---|
| `touchPointID` | `SDL_FingerID` | DOM `identifier` | 抬起后不再出现 |
| `isPrimaryTouchPoint` | 每窗口闩锁 | 同一规则（显式标志） | 第一个按下者终身持有 |
| `localX` / `localY` | 窗口点 → 目标局部 | `targetX`/`targetY` → 同一换算 | 命中后按目标对象折算 |
| `stageX` / `stageY` | 真实舞台点（私有槽） | 同左 | 约 `1e-6` 的 float32 往返误差（SDL 手指坐标是 float32 归一化值） |
| `sizeX` / `sizeY` | 恒 `0.0` | 恒 `0.0` | `SDL_TouchFingerEvent` 无接触面积字段；DOM 侧同样不取 `radiusX/Y` |
| `pressure` | SDL `tfinger.pressure` | 恒 `1.0` | Emscripten 的触摸结构**没有 `force`**；AIR 文档写明设备测不出压力时为 `1.0` |
| `relatedObject` | 恒 `NULL` | 恒 `NULL` | `TOUCH_OVER/OUT/ROLL_*` 的触点跟踪未做 |
| `ctrlKey`/`altKey`/`shiftKey`/`commandKey` | `SK_MOD_*`（1/2/4/8） | 同布局 | 浏览器 Meta 只报 `commandKey`、**不**顺带置 `ctrlKey`（AIR 的 `ctrlKey` 规则平台相关，浏览器构建不知道宿主是不是 macOS） |
| `controlKey` | 恒 `false` | 恒 `false` | AIR 的 `ctrlKey`/`controlKey` 之分本机未实测 |
| `touchIntent` | `"unknown"` | `"unknown"` | 文档定标，非实测（AIR 页未印 `UNKNOWN` 的字面量） |
| `isTouchPointCanceled` | 不置位 | 不置位 | `touchcancel` 归为 `touchEnd`，但该字段目前不置真 |

## 5. 能力面（M2）

| 项 | 口径 | 本机实测（macOS arm64，`SDL_GetNumTouchDevices()==0`） |
|---|---|---|
| `Multitouch.inputMode` 默认值 | AIR 文档写的是 `gesture`（不是 `none`） | `default=gesture` |
| `maxTouchPoints` | `int`；Windows 取 `SM_MAXIMUMTOUCHES`、浏览器取 `navigator.maxTouchPoints`、**SDL2 量不出硬件上限时答 `0` 并一次性报明**（绝不猜数） | `0` |
| `supportsTouchEvents` | 环境能否送出触摸（有触摸设备即 `true`）；**iOS 窗口臂按平台答 `true`**（SDL 的 UIKit 驱动在窗口创建时才注册触摸设备，按设备列表答会让 init 里的能力判断漏掉触摸；真机实测启动瞬间即答 `true`） | `false` |
| `supportsGestureEvents` | 恒 `false`（AIR 文档说 macOS 恒 `true` ⇒ **刻意的已登记差异**：能力标志报 `true` 会把 `if` 变成静默空操作） | `false` |
| `supportedGestures` | 无手势环境按 AIR 文档答 `null` | `null` |
| `Capabilities.touchscreenType` | 只有 `SDL_TOUCH_DEVICE_DIRECT` 答 `"finger"`，轨迹板（`INDIRECT_*`）答 `"none"`；SDL2 区分不了笔与指，**永不报 `"stylus"`**；**iOS 窗口臂按平台答 `"finger"`**（同上） | `"none"` |
| `new Multitouch()` | 类不可实例化 ⇒ 抛 `Error #2012` | 抛 `#2012` |
| `Multitouch.mapTouchToMouse` | **刻意缺席**：映射未实现前不提供该属性 —— 报一个兑现不了的标志比不报更糟 | 不存在 |
| `flash.events.TouchEventIntent` | `ERASER="eraser"` / `PEN="pen"` / `UNKNOWN="unknown"`（`final` 常量类） | — |

## 6. web 臂（M3）

`vendor/web_glue.cc` 在 `#canvas` 上注册 `touchstart`/`touchmove`/`touchend`/`touchcancel`，
转成**与 native 完全相同的回调签名**（窗口 id 恒 0），因此生成的派发器（闸门、命中、舞台兜底、
构造、冒泡）**一行不改**。

- 只派发 `isChanged` 的触点：Emscripten 的列表里是**全部**活动触点，不筛会重复派发。
- 坐标取 `targetX`/`targetY`（相对画布的 CSS 像素，与鼠标回调同一约定）。
- 回调返回 `EM_FALSE`（`preventDefault`）：否则页面会为同一次接触**再合成一套鼠标事件**，
  而本后端没有触摸→鼠标映射，等于凭空多一路输入。
- `touchcancel` → `touchEnd`。
- web 侧**没有 SDL 队列**，故注入缝 `sk_touch_inject` 返回 `-1`（诚实报明，不是静默成功）。
- M2 顺带修掉 M1 的链接回归：M1 只改了 `window_glue.cc`，而生成的 C 在两个窗口后端下**无条件**
  注册触摸回调 ⇒ 每个 web 构建都 `wasm-ld: undefined symbol: sk_touch_set_cb / sk_touch_inject`。

**验证方式如实说明**：实测用页面脚本在 `#canvas` 上派发 `TouchEvent`，**不是** CDP
`Input.dispatchTouchEvent` 的浏览器级输入注入 —— 可用工具暴露的是页面脚本。两者从监听器往里
的路径完全相同，差别只在事件是否 `isTrusted`。

## 7. 手势类形状（M4）

**只有类形状，不派发、不识别**（与 M1 之前的 `TouchEvent` 同站立点：只有用户代码会构造）。

| 类 | 继承 | 构造器 | 自己的只读访问器 | 常量 |
|---|---|---|---|---|
| `GestureEvent` | `Event` | 11 参 `(type, bubbles=true, cancelable=false, phase=null, localX=0, localY=0, ctrlKey, altKey, shiftKey, commandKey, controlKey)` | `stageX` / `stageY`（派生） | `GESTURE_TWO_FINGER_TAP` |
| `TransformGestureEvent` | `GestureEvent` | 17 参（…`scaleX=1.0`, `scaleY=1.0`, `rotation=0`, `offsetX=0`, `offsetY=0`, 五个修饰键, `velocity=0`） | — | `GESTURE_DIRECTIONAL_TAP` / `GESTURE_PAN` / `GESTURE_ROTATE` / `GESTURE_SWIPE` / `GESTURE_ZOOM` |
| `PressAndTapGestureEvent` | `GestureEvent` | 13 参（…`tapLocalX=0`, `tapLocalY=0`, 五个修饰键） | `tapStageX` / `tapStageY`（派生） | `GESTURE_PRESS_AND_TAP` |
| `GesturePhase` | `Object` | — | — | `ALL` / `BEGIN` / `END` / `UPDATE` |

- 成员逐项取自 airsdk.dev 的类参考；**AIR 里没有 `PressAndHoldGestureEvent`**（参考页 404），
  真实类是 `PressAndTapGestureEvent`（`TouchEventIntent` 已在 M2 落地）。
- `updateAfterEvent()` 是渲染提示，本运行时从帧循环出图 ⇒ 空操作（与指针/键盘事件同口径）。
- `phase` 是存进类槽的 GC 字符串 ⇒ **带写屏障**。
- **未建模（已登记）**：`clone()` 的子类返回类型与 `toString()` 的 AIR 文案 —— 手势事件的
  `toString()` 从未在本机实测过，凭空造一个就是猜 AIR 行为 ⇒ 三个类继承 `Event.clone()` /
  `Event.toString()`。
- 派生 `stageX`/`stageY`/`tapStageX`/`tapStageY` 沿用 `TouchEvent` 的实测规则（`local*` 为
  `NaN` 时回 `NaN`、否则 `0.0`）；**手势事件上未实测**。
- 形状存在 ≠ 能力存在：`supportsGestureEvents` 仍恒 `false`、`supportedGestures` 仍答 `null`，
  派发器体内**不出现**任何手势类。

## 8. 复现

```sh
# native：编译 + 链接（窗口示例不能无头跑，判定看运行输出）
node src/index.ts --air-app examples/touch/app.xml --main-class Main \
  --target native -o temp/touch && ./temp/touch

# 能力面（无头，14 条断言）
node src/index.ts examples/multitouch-caps.as --run

# 手势类形状（无头，29 条断言）
node src/index.ts examples/gesture-shapes.as --run

# web：emcc 3.1.44
node src/index.ts --air-app examples/touch-web/app.xml --main-class Main \
  --target wasm --package web -o temp/touchweb
```

钉子：`test/unit/touch.ts`（`unit: touch/Dispatch`，63 条）、`test/unit/gesture.ts`
（`unit: gesture/Shapes`，24 条）。

## 9. 实测记录

native（macOS arm64，300×200 窗口，注入 7 个事件）：

```
touchprobe: start inputMode=touchPoint default=gesture
touchprobe: caps maxTouchPoints=0 supportsTouchEvents=false supportsGestureEvents=false supportedGestures=null touchscreenType=none
touchBegin id=7  primary=true  stage=40.000002,60.000002 pressure=0.5
touchMove  id=7  primary=true  stage=50.000001,69.999999 pressure=0.6
touchEnd   id=7  primary=true  stage=50.000001,69.999999 pressure=0
touchBegin id=9  primary=true  stage=120.000002,30.000001 pressure=0.4
touchBegin id=11 primary=false stage=200.000006,150      pressure=0.3
touchEnd   id=11 primary=false stage=200.000006,150      pressure=0
touchEnd   id=9  primary=true  stage=120.000002,30.000001 pressure=0
touchprobe: events=7 / OK
```

web（emcc 3.1.44 + 受管浏览器；画布 CSS 盒 1534×834、舞台 300×200 `showAll` ⇒ 缩放 4.17；
该无头浏览器 `navigator.maxTouchPoints == 0`，故能力面如实答「没有」）：

```
touchweb: ready caps maxTouchPoints=0 supportsTouchEvents=false touchscreenType=none stage=300x200
touchweb: touchBegin id=7  primary=true  stage=9.59232613908873,14.388489208633093 pressure=1
touchweb: touchMove  id=7  primary=true  stage=11.990407673860911,16.786570743405274 pressure=1
touchweb: touchEnd   id=7  primary=true  stage=11.990407673860911,16.786570743405274 pressure=1
touchweb: touchBegin id=9  primary=true  stage=28.776978417266186,7.194244604316546 pressure=1
touchweb: touchBegin id=11 primary=false stage=47.961630695443645,35.97122302158274 pressure=1
touchweb: touchEnd   id=11 primary=false stage=47.961630695443645,35.97122302158274 pressure=1
touchweb: touchEnd   id=9  primary=true  stage=28.776978417266186,7.194244604316546 pressure=1
touchweb: events=7 / touchweb: OK
```

`targetX 40 → stageX 9.59` 正是 `showAll` 的 4.17 倍缩放，说明窗口→舞台换算走的是同一条生成路径。

## 10. 已知缺口汇总

- **AIR 端到端未实测**（本机无触摸屏，`adl` 不派发 `TouchEvent`）；口径按 airsdk.dev 文档 +
  既有类形状定标，因此触摸**不进** `TODO.md` 的 `### 遗留待开发`（按 §1.5，欠账要 `adl` 实测）。
- 手势识别与派发不做；`clone()`/`toString()` 的手势形状未建模。
- `mapTouchToMouse` 缺席；`TOUCH_OVER/OUT/ROLL_OVER/ROLL_OUT/TAP`、`startTouchDrag`、
  proximity 未做；`isTouchPointCanceled` 不置位；`sizeX`/`sizeY`/`relatedObject`/`controlKey`
  恒为默认值。
- **web 构建没有进自动套件**（套件里没有 emcc），web 臂靠结构钉子 + §9 的人工实测。
- Windows 的 `SM_MAXIMUMTOUCHES` 分支本地未编译（由 Windows CI 覆盖）。
