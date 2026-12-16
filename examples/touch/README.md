# touch — 多点触摸派发（阶段四百八十三 M1）、能力面（阶段四百八十四 M2）、web 臂（阶段四百八十五 M3）与手势类形状（阶段四百八十六 M4）

`flash.events.TouchEvent` 此前只有类、没有输入源（`Multitouch.maxTouchPoints` 恒 `0`、
`vendor/window_glue.cc` 零命中 `SDL_FINGER*`）。M1 把 native 那条链接上：
`SDL_FINGERDOWN/MOTION/UP` → 归一化坐标换算 → 主触点闩锁 → `on_touch` → 命中测试 →
`TouchEvent` 构造与冒泡。

**不需要触摸硬件**：`Stage.dispatchTouch(finger, x, y, pressure, type)` 把一个合成的
`SDL_TouchFingerEvent` 推进 SDL 队列，事件仍然真实穿过 `sk_run_loop` 的事件泵，所以
glue 侧（坐标换算、主触点闩锁、路由）与 AS3 侧（命中、构造、冒泡）都被验到。

## 构建与跑

```sh
node src/index.ts --air-app examples/touch/app.xml --main-class Main \
  --target native -o temp/touch
./temp/touch        # 打印 7 个事件后自检，OK 则 System.exit(0)
```

回归里本例只做**编译 + 链接**（窗口示例不能无头跑，判定要看运行输出）。

## 本例断言的七件事

| 帧 | 注入 | 期望 |
|---:|---|---|
| 3 | finger 7 `touchBegin` @40,60 p=0.5 | 事件 1，主触点 |
| 5 | finger 7 `touchMove` @50,70 p=0.6 | 事件 2，主触点 |
| 7 | finger 7 `touchEnd` p=0 | 事件 3，主触点（抬起后闩锁释放） |
| 8 | finger 9 `touchBegin` @120,30 | 事件 4，**重新**成为主触点 |
| 9 | finger 11 `touchBegin` @200,150 | 事件 5，**非**主触点（9 还按着） |
| 10 | finger 11 `touchEnd` | 事件 6，非主触点 |
| 11 | finger 9 `touchEnd` | 事件 7，主触点 |
| 12 | `inputMode = NONE` 后注入 finger 13 | **不派发**（AIR 在该模式不派发任何触摸事件） |

实测（macOS arm64，300×200 窗口）：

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

## 口径与已知缺口（如实记录）

- **`Multitouch.inputMode` 只有 `TOUCH_POINT` 才派发**。AIR 默认是 `gesture`（派发
  `GestureEvent`），而本后端不做手势识别 ⇒ 默认模式下触摸是静默的，这是**对齐 AIR** 而不是
  降级；应用必须显式设 `MultitouchInputMode.TOUCH_POINT`。
- **`stageX/stageY` 有 ~1e-6 误差**：SDL 的手指坐标是 float32 归一化值，往返一次掉精度。
- **`sizeX/sizeY` 恒 `0.0`**：`SDL_TouchFingerEvent` 没有接触面积字段。
- **`relatedObject` 恒 `NULL`**：按触点的 `TOUCH_OVER/OUT/ROLL_OVER/ROLL_OUT` 跟踪未做。
- **`controlKey` 恒 `false`**：AIR 的 `ctrlKey`/`controlKey` 之分本机未实测。
- **AIR 端到端未实测**：macOS 无触摸屏，`adl` 不派发 `TouchEvent`；口径按 airsdk.dev 文档 +
  既有 `TouchEvent` 类形状定标。
- **web 臂**（M3 已落地，见下方「web 臂」小节）：`vendor/web_glue.cc` 定义同一套接缝（否则
  web 构建链接不过——M1 漏了它，实测 `wasm-ld: undefined symbol: sk_touch_set_cb /
  sk_touch_inject`），DOM 触摸回调与注入缝已在阶段四百八十五接线并实测。

## 能力面（M2，阶段四百八十四）

本例在 `report()` 里断言的契约（与设备无关，窗口臂与无头臂都成立）：

| 项 | 口径 | 本机实测（macOS arm64，`SDL_GetNumTouchDevices()==0`） |
|---|---|---|
| `Multitouch.inputMode` 默认值 | AIR 文档写的是 `gesture`（不是 `none`） | `default=gesture` |
| `maxTouchPoints` | `int`；Windows 取 `SM_MAXIMUMTOUCHES`、浏览器取 `navigator.maxTouchPoints`、SDL2 量不出硬件上限时答 `0` 并一次性报明（不猜数） | `0` |
| `supportsTouchEvents` | 环境能否送出触摸（有触摸设备即 `true`） | `false` |
| `supportsGestureEvents` | 本后端不做手势识别 ⇒ 恒 `false`（AIR 文档说 macOS 恒 `true`，这是**刻意的已登记差异**：能力标志报 `true` 会把 `if` 变成静默空操作） | `false` |
| `supportedGestures` | 无手势环境按 AIR 文档答 `null` | `null` |
| `Capabilities.touchscreenType` | 只有 DIRECT 触摸设备答 `"finger"`，轨迹板（`INDIRECT_*`）答 `"none"`；SDL2 区分不了笔与指，故永不报 `"stylus"` | `"none"` |
| `new Multitouch()` | AIR：类不可实例化 ⇒ 抛 `#2012` | 抛 `#2012` |

`flash.events.TouchEventIntent`（AIR 3）三个常量也在 M2 补齐：`ERASER="eraser"`、
`PEN="pen"`、`UNKNOWN="unknown"`（AIR 文档没印 `UNKNOWN` 的字面量，沿用本运行时既有的
`touchIntent` 默认值）。

## web 臂（M3，阶段四百八十五）

`examples/touch-web/` 是 web 侧的探针：浏览器没有 SDL 队列，所以它**不注入**，只等真实
DOM 触摸事件，断言与 native 同一套契约（类型集合、唯一主触点且终身持有、stage 坐标有限且
落在舞台内、`pressure == 1.0`、id 抬起后不再说话）。

```sh
node src/index.ts --air-app examples/touch-web/app.xml --main-class Main \
  --target wasm --package web -o temp/touchweb
# 起一个静态服务，然后在页面上对 #canvas 派发 DOM TouchEvent（见下方实测）
```

实测（emcc 3.1.44 + 受管浏览器，画布 CSS 盒 1534×834、舞台 300×200 `showAll`，缩放 4.17；
该无头浏览器的 `navigator.maxTouchPoints` 为 0，故能力面如实答「没有」）：

```
touchweb: ready caps maxTouchPoints=0 supportsTouchEvents=false touchscreenType=none stage=300x200
touchweb: touchBegin id=7  primary=true  stage=9.59232613908873,14.388489208633093 pressure=1
touchweb: touchMove  id=7  primary=true  stage=11.990407673860911,16.786570743405274 pressure=1
touchweb: touchEnd   id=7  primary=true  stage=11.990407673860911,16.786570743405274 pressure=1
touchweb: touchBegin id=9  primary=true  stage=28.776978417266186,7.194244604316546 pressure=1
touchweb: touchBegin id=11 primary=false stage=47.961630695443645,35.97122302158274 pressure=1
touchweb: touchEnd   id=11 primary=false stage=47.961630695443645,35.97122302158274 pressure=1
touchweb: touchEnd   id=9  primary=true  stage=28.776978417266186,7.194244604316546 pressure=1
touchweb: events=7
touchweb: OK
```

**口径**：

- 坐标走 `targetX/targetY`（相对画布的 CSS 像素，与鼠标回调同一约定），再由生成的派发器
  按窗口→舞台换算——上面 `targetX 40 → stageX 9.59` 正是 `showAll` 的 4.17 倍缩放。
- **`pressure` 恒 `1.0`**：Emscripten 的触摸结构没有 `force`，而 AIR 文档写明「设备测不出
  压力时为 `1.0`」。
- 回调返回 `EM_FALSE`（`preventDefault`）：否则页面会为同一次接触**再合成一套鼠标事件**，
  而本后端没有触摸→鼠标映射，等于凭空多一路输入。
- `touchcancel` 映射为 `touchEnd`（AIR 的 `isTouchPointCanceled` 只可能在 `touchEnd` 里为真，
  但本后端目前不置这个字段）。
- 修饰键位与 native 的 `SK_MOD_*` 同布局（1 ctrl / 2 alt / 4 shift / 8 command）；浏览器的
  Meta 键只报 `commandKey`，**不**顺带置 `ctrlKey`——AIR 的 `ctrlKey` 规则是平台相关的，
  而浏览器构建不知道宿主是不是 macOS。
- **验证方式如实说明**：实测用的是页面脚本在 `#canvas` 上派发的 `TouchEvent`（经 Emscripten
  注册的监听器进入同一个 C 回调），**不是** CDP `Input.dispatchTouchEvent` 的浏览器级输入注入
  ——可用工具暴露的是页面脚本。两者从监听器往里的路径完全相同；差别只在事件是否 `isTrusted`。

**仍然缺席、已登记**：`Multitouch.mapTouchToMouse`（AIR 3，默认 `true`，承诺触摸输入额外
派发鼠标事件）——映射未实现前**不提供这个属性**，报一个兑现不了的标志比不报更糟；同理
`TOUCH_OVER/OUT/ROLL_OVER/ROLL_OUT/TAP` 派发与 `InteractiveObject.startTouchDrag` 未做。

## 手势类形状（M4，阶段四百八十六）

本例之外的 `examples/gesture-shapes.as` 断言**只有类形状**的三类手势事件与一个常量类：

```bash
node src/index.ts examples/gesture-shapes.as --run    # 29 条断言
```

| 类 | 继承 | 构造器 | 自己的只读访问器 | 常量 |
|---|---|---|---|---|
| `GestureEvent` | `Event` | 11 参 `(type, bubbles=true, cancelable=false, phase=null, localX=0, localY=0, ctrlKey, altKey, shiftKey, commandKey, controlKey)` | `stageX` / `stageY`（派生） | `GESTURE_TWO_FINGER_TAP` |
| `TransformGestureEvent` | `GestureEvent` | 17 参（…`scaleX=1.0`, `scaleY=1.0`, `rotation=0`, `offsetX=0`, `offsetY=0`, 五个修饰键, `velocity=0`） | — | `GESTURE_DIRECTIONAL_TAP` / `GESTURE_PAN` / `GESTURE_ROTATE` / `GESTURE_SWIPE` / `GESTURE_ZOOM` |
| `PressAndTapGestureEvent` | `GestureEvent` | 13 参（…`tapLocalX=0`, `tapLocalY=0`, 五个修饰键） | `tapStageX` / `tapStageY`（派生） | `GESTURE_PRESS_AND_TAP` |
| `GesturePhase` | `Object` | — | — | `ALL` / `BEGIN` / `END` / `UPDATE` |

**不派发、不识别**：本后端没有手势识别，故这三个类与 M1 之前的 `TouchEvent` 同站立点——
只有用户代码会构造它们；`Multitouch.supportedGestures` 仍答 `null`、`supportsGestureEvents`
恒 `false`。**AIR 里没有 `PressAndHoldGestureEvent`**（参考页 404），真实类是
`PressAndTapGestureEvent`。

**未建模（已登记）**：`clone()` 的子类返回类型与 `toString()` 的 AIR 文案——手势事件的
`toString()` 从未在本机实测过，凭空造一个就是猜 AIR 行为，故三个类继承 `Event.clone()` /
`Event.toString()`。派生 `stageX`/`stageY`/`tapStageX`/`tapStageY` 沿用 `TouchEvent` 的实测
规则（`local*` 为 `NaN` 时回 `NaN`、否则 `0.0`），**手势事件上未实测**。
