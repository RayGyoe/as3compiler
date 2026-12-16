# touch — 多点触摸派发（阶段四百八十三 M1）与能力面（阶段四百八十四 M2）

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
- **web 臂未做**（M3）：`vendor/web_glue.cc` 已定义同一套接缝（否则 web 构建链接不过——M1
  漏了它，实测 `wasm-ld: undefined symbol: sk_touch_set_cb / sk_touch_inject`），DOM 触摸
  回调与注入缝的接线留到 M3。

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

**仍然缺席、已登记**：`Multitouch.mapTouchToMouse`（AIR 3，默认 `true`，承诺触摸输入额外
派发鼠标事件）——映射未实现前**不提供这个属性**，报一个兑现不了的标志比不报更糟；同理
`TOUCH_OVER/OUT/ROLL_OVER/ROLL_OUT/TAP` 派发与 `InteractiveObject.startTouchDrag` 未做。
