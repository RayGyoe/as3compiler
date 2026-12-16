# touch — 多点触摸派发（阶段四百八十三 M1）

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
touchprobe: start inputMode=touchPoint maxTouchPoints=0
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
- **web 臂未做**（M3）；**能力面**（`maxTouchPoints`/`supportsTouchEvents`/`supportedGestures`/
  `touchscreenType` 走平台查询）未做（M2）。
