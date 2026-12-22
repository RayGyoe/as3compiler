# iOS 目标（`--target ios`）

把生成的 C 交给 `clang -target arm64-apple-ios[-simulator]` 编成 `.app`，可选安装并启动到
iOS 模拟器或真机。**iOS 目标只做翻译与装配**：编译、链接、签名、安装都走 Xcode 工具链
（`clang` / `codesign` / `simctl` / `devicectl`），本项目不自带 iOS 运行时。

> 触摸输入的口径见 `docs/zh-cn/touch.md`；本文件只讲 iOS 目标的装配与实测。

## 1. 三种宿主形态

| 形态 | 开关 | 入口 | 行为 |
|---|---|---|---|
| UIKit 宿主（默认） | —— | `vendor/ios_entry.mm` | 真实 app：scene 生命周期 + 屏幕文本视图，进程常驻 |
| 无窗口控制台 | `--ios-headless` | `vendor/ios_entry.c` | 程序跑完即退出，输出回到 console，供自动化断言 |
| 窗口臂 | `--ios-window` | `vendor/ios_entry.mm` + `ios_present.mm` | 链接 SDL2 + Skia（CPU 光栅），自建 CALayer 出帧，`SDL_FINGER*` 触摸派发 |

`--ios-headless` 与 `--ios-window` 互斥。

## 2. 依赖树（在仓库外，缺失即报错）

窗口臂需要按 ABI 分开的两套静态库，路径固定在 `../build-tools`：

* SDL2：`build-tools/sdl2-ios-sim-build` / `build-tools/sdl2-ios-device-build`
* Skia：`build-tools/skia-src/out/ios-arm64-sim` / `build-tools/skia-src/out/ios-arm64`

找不到就**报错**，绝不回退到宿主机的 macOS 归档。设备版与模拟器版都是 `platform 2` /
`platform 7` 的不同 ABI，混用会在安装时才失败。

两套归档的部署目标都已压到 **minos 16.0**，与 `src/ios.ts` 的 `-mios-version-min=16.0`
对齐；否则 ld 会对每个归档成员刷 "built for newer iOS version"。重编时有两个坑：

* **模拟器必须用 `-mios-simulator-version-min=16.0`**。实测在 `arm64-apple-ios-simulator`
  三元组下传 `-mios-version-min=16.0`，对象会被打成 `platform 2`（真机 ABI），模拟器
  链接直接失败；设备版才用 `-mios-version-min=16.0`。
* **ICU 数据块（`icudtl_dat.S`）走 asm 规则**，只吃 `asmflags` 不吃 `cflags`。`args.gn` 里
  漏掉 `extra_asmflags` 时，它会是 `libicu.a` / `libskunicode.a` 里唯一残留 27.3 的成员
  （其余成员都已是 16.0，链接也不一定报警 —— 那个成员没被拉进链接时 ld 是静默的）。

两套 Skia 都开了 `skia_enable_skottie`（`--features lottie` 在 iOS 可用）：窗口臂按 out 目录
枚举 `.a`，`libskottie.a` / `libsksg.a` / `libskresources.a` 自动进链接行，`src/ios.ts` 零改动；
iOS 的 include 根是 Skia 源码树，`modules/skottie/**` 直接可达，不需要 macOS/web 那 6 个
vendored 头。实测与缺口见 [`lottie.md`](lottie.md) §7.1 / §9。

非窗口形态（`--ios-headless` 与默认 UIKit 文本宿主）的链接集由 `applyIosBaseArm` 统一清洗：
只链 iOS Skia 树，且仅当配置真的要 Skia；窗口后端（`window_glue.cc` / `SDL2`）与预编译对象
一律丢弃并**报明**。窗口后端的 **define 跟着翻译单元一起走**：`--air-app` 为可见窗口塞的
`ASC_USE_WINDOW=1` 也被丢弃并报明，于是运行时里被 `#ifdef ASC_USE_WINDOW` 门住的
menu / Dock / clipboard / screen / touch seam 走各自的无后端 stub、答得诚实，而不是去链接
没人提供的符号（实测：修好前 `--air-app` + `--ios-headless` 挂在 `_sk_menu_install_app` /
`_sk_dock_bounce` / `_sk_clipboard_get_text` / `_sk_display_usable_bounds`；修好后可构建并
运行——`screens=1 bounds=0,0,0,0 visible=0x0 colorDepth=32`，`System.setClipboard` 报
「not implemented by this build: Clipboard.setData」）。丢弃后若程序确实需要某个被丢的
**库**，仍会在链接期以未定义符号响亮失败，而不是产出一个静默变小的二进制。修好前
`--manifest examples/lottie.build.json --target ios --ios-headless` 挂在
`ld: framework 'ApplicationServices' not found`（清单里的 macOS frameworks 与
`vendor/skia/lib/macos-arm64` 直接进了 iOS 链接）；现在 headless + Skia 清单可构建并运行。

窗口臂（`applyIosWindowedArm`）自己拥有三个翻译单元（`skia_glue.cc` / `window_glue.cc` /
`ios_present.mm`），但**不许让 define 活得比它的翻译单元久**：构建要文字（源里已有
`skia_text_glue.cc`，或 defines 里有 `ASC_HAVE_TEXT`）时保留/补上
`vendor/skia_text_glue.cc`，否则任何画文字的 iOS 窗口 app 都挂在
`ld: symbol(s) not found`（`_sk_textlayout_*`）。两个 arm 还会清洗**没有 iOS 树的后端
define**：`ASC_HAVE_CURL` / `CURL_STATICLIB` 被丢弃并**报明**
（`[ios] no iOS curl tree: dropped …`）——留着它，生成的 C 会 `#include <curl/curl.h>` 并在
编译期就死；丢掉后 `flash.net` 走运行时的诚实「无后端」路径（`as_http_perform` 报
`AS_JOB_ERR_UNSUPPORTED`）。实测：画文字且用到 `URLRequest` 的窗口臂 app 现可构建并运行。

`Screen.safeArea`（AIR 50.0）在 iOS 窗口臂答**真实**的 UIKit `safeAreaInsets`：由
`vendor/ios_present.mm` 的 `ios_safe_area_insets` 读出，再按窗口尺寸与 SDL 显示矩形的比例
换算进 `Screen` 自己的空间（实测 iPhone 16 Pro 模拟器：`bounds=0,0,402,874` →
`safeArea=0,62,402,778`，即灵动岛 62pt + home indicator 34pt）。**macOS 窗口臂也读平台真值**：
`NSScreen.safeAreaInsets`（adl 51.4.1 实测：有刘海的屏上 AIR 把 `visibleBounds` 的**左、上**两条边
各内缩 `safeAreaInsets.top`、右/下不动；无刘海的屏仍等于 `visibleBounds`）——所以桌面**不能**一律
答 `visibleBounds`（那是早先的实现，已改）。web 等没有切边查询的后端仍答 `visibleBounds`。窗口按
**面积优先**挑，再看 scene 活动态、最后才看 key：glue 自己
那个测边框用的临时窗口可能是 key window，而 SDL 的窗口在 scene host 下一直是 hidden（实测
`hidden=1 key=0`）——所以 hidden 不 disqualify，key 也不能单独说了算；早期按「跳过 hidden +
key 优先」挑，实测答成了 `bounds`。

`Screen.contentsScaleFactor`（AIR 50.0）与 `Screen.mode` / `Screen.modes`（AIR 31.0）在 iOS 上按
AIR 的**移动端**口径答：缩放因子读 UIKit `UIScreen.scale`（实测 iPhone 16 Pro 模拟器 `scale=3`），
而 `mode` 与 `modes` **同时**为 `null`、给 `mode` 赋值**无效果**且不抛错（实测
`mode=null modes=null / setter threw=false`）。两个 getter 共用同一个「后端是否支持显示模式」的
开关——早期版本只在 `modes` 上设闸门，而 SDL 在 iOS 上仍能答出当前显示模式，于是出现
`mode=402x874` 配 `modes=null` 的**半空对**，AIR 从不产生这种组合，已修。
`flash.display.ScreenMode` 只由 `mode` / `modes` 产出可用实例；`new ScreenMode()` **编译通过**、
运行期抛 AIR 自己的 `ArgumentError #2012`（文案恰为 `Error #2012`），带参构造在 mxmlc 与我们这里
都是**编译期**错。`flash.events.SoftKeyboardEvent`（AIR 2.6）有形状（三个常量 + 五个**全必填**构造
参数 + 读写 `relatedObject` / 只读 `triggerType`）**和** AIR 自己的 `toString()` / `clone()`
（`clone()` 返回 `SoftKeyboardEvent`，保留 `relatedObject` 的身份与 `triggerType`）；
`InteractiveObject.needsSoftKeyboard` 可读写（默认 `false`）、`requestSoftKeyboard()` 如实答 `false`
且**不伪造焦点**——本运行时没有任何后端弹虚拟键盘，故**不派发** `SoftKeyboardEvent`。

**这一面已用本机的 AIR SDK 51.4.1 实测**（探针 `temp/g54-air/`，2026-12-22；早先「本机没有 AIR
SDK、只读官方参考」的说明**已作废**）。实测同时抓出并修掉 7 处与 AIR 不符的地方：① 刘海屏上
`safeArea` 不等于 `visibleBounds`（AIR 把**左、上**两条边各内缩 `NSScreen.safeAreaInsets.top`，
右/下不动；无刘海屏仍等于 `visibleBounds`）——原先桌面一律答 `visibleBounds`；② `ms.mode === ms.mode`
在 AIR 为 **true**（原先每次读都新建）；③ `getQualifiedClassName(mode)` 是
`flash.display::ScreenMode`（原先是裸 `ScreenMode`）；④ 设 `mode` 在 AIR **不抛也不生效**（非全屏与
全屏都一样；参考文档写的「非全屏抛异常」在本机不成立，§2.4 以 adl 为准）——原先抛 `Error`；
⑤ `new ScreenMode()` 是 `ArgumentError #2012` / 文案 `Error #2012`（原先是 `Error` + 自造文案）；
⑥ `SoftKeyboardEvent.toString()` 有自己的形状（原先继承 `Event`）；⑦ `clone()` 返回
`SoftKeyboardEvent` 并保留两个自有字段（原先返回 `Event`）。**仍属参考口径的一条**：移动端
`mode` / `modes` 同时为 `null`——桌面 adl 的 `-profile mobileDevice` 仍报宿主屏幕，无法这样实测。
**后端口径差异（如实记录）**：`modes` 来自 SDL 枚举（本机 88 条、含当前模式），AIR 自己枚举 60 条且
**不含**当前模式；桌面 `ScreenMode.width/height` 是 SDL 口径（macOS 为点）。macOS 的
`safeArea` 只在 `safeAreaInsets.top` 非零这一种组合上实测过，其它 inset 组合未测。

## 3. 命令

```bash
# 模拟器 · 窗口臂（app 常驻，像素上屏）
node src/index.ts --air-app examples/ios/app.xml --main-class Main \
  --target ios --ios-window -o temp/ios-win

# 模拟器 · 无窗口断言
node src/index.ts examples/multitouch-caps.as --target ios --ios-headless -o temp/ios-headless --run

# 真机（开发签名：描述文件 + entitlements + 开发身份）
node src/index.ts --air-app examples/ios/app.xml --main-class Main \
  --target ios --ios-device --ios-window -o temp/ios-dev-win

# 设备归档（Payload/<name>.app）
node src/index.ts examples/multitouch-caps.as --target ios --ios-device --ios-headless \
  --package ipa -o temp/ios-ipa
```

`--target ios` 的 `--package` 只接受 `raw`（默认）与 `ipa`；`ipa` 必须配 `--ios-device`。
其余取值**显式报错**，不再被静默忽略。

## 4. 为什么不用 SDL 自带的 `main`

实测：SDL 的 `main`（`libSDL2main.a`）把 `SDL_main` 跑在
`application:didFinishLaunching` 里，帧循环一阻塞，app 永不 active、窗口永不成为 key
window —— Skia 像素与 `CGImage` 全对，屏幕全黑（trace：`key=0`、`UIApplication.windows`
为空）。因此：

1. `vendor/ios_entry.mm` 接管 `main` 与 scene 宿主，**不链接 `libSDL2main.a`**；
2. 程序从 `-sceneDidBecomeActive:` 启动（`willConnectToSession` 里启动同样拿不到 key
   window，scene 到不了 foreground-active）；
3. 宿主自己**不** `makeKeyAndVisible`（实测它会抢走 key 并盖住 SDL 的窗）；
4. `SDL_SetMainReady()` 先于 `SDL_Init`，否则 SDL 拒绝初始化；
5. SDL 用 `-initWithFrame:` 建的 `UIWindow` 在 scene 应用里挂不到活动 scene，
   `ios_present.mm` 把它重挂到 foreground-active `UIWindowScene` 再 `makeKeyAndVisible`；
6. 帧循环占住主线程，`ios_present.mm` 每帧泵一次 run loop，否则 CoreAnimation 不提交。

iOS 上 SDL 的 SIGINT/SIGTERM → `SDL_QUIT` 翻译**显式关闭**（`SDL_HINT_NO_SIGNAL_HANDLERS`），
不依赖外部环境变量。

## 5. 出帧路径

SDL 的 UIKit 驱动没有 framebuffer 路径，其 renderer 调用全成功也不上屏（实测
`SDL_UpdateTexture` / `SDL_RenderCopy` 均返回 0，屏幕仍黑）。iOS 因此**不用 SDL renderer**：
Skia CPU 光栅 → 拷贝像素 → 预乘 RGBA `CGImage` → `CALayer.contents`（左上对齐、1:1 像素）。
拷贝是必须的：CoreAnimation 可能持有该图像，而 Skia 下一帧会重写同一块 surface。

帧的落位用**显式几何**，画在**自建 sublayer** 上：`sub.frame` 取帧尺寸**换算成点**
（帧像素 ÷ 光栅 scale）、原点钉在根视图原点、`masksToBounds = NO`，`sub.contentsScale` 设为
同一个光栅 scale，帧像素才 1:1 落到设备像素上。实测（iPhone 16 Pro 模拟器，440×956 的帧放进
402×874 的 layer）：只设 `kCAGravityTopLeft` + `masksToBounds = YES` 时图像被**底对齐**，顶部
82 pt（帧高 − layer 高）整块落到屏幕外——一个只在 y=40 画文字的 app 看上去就是「iOS 不出字」；
真机上只靠重力同样底对齐（顶部 82 pt 黑）。超出屏幕的部分在右/下边缘裁掉（AIR 口径），不再裁顶。

**为什么必须是 sublayer、且绝不能写宿主视图的几何。** 呈现走的是**根视图自己的 layer**，它的
bounds 就是宿主视图的尺寸 —— 写进去什么，窗口就长多大。实测开
`requestedDisplayResolution=high`：把 1206×2622 的帧像素当 1206×2622 点写进 bounds，窗口被撑大
→ SDL 报 3 倍大的逻辑尺寸 → `do_resize` 按它重建 3 倍大的 surface → 下一帧再撑大，三帧内
402 → 1206 → 3618 → 10854 点，触摸坐标同时被越除越大（探针 1:1，随后的点击 `stageX = 201/9`）。
就算尺寸换算成点是对的，每帧写它仍会与 SDL 的 UIKit 布局打架：窗口逻辑尺寸在「注入触摸的那一
帧」与「泵出触摸的那一帧」之间漂移，触摸往返实测 **1.0011** 而不是 1.0。sublayer 有自己的几何、
不动宿主视图 ⇒ 往返恰好 1.0。

**光栅 scale 的取法（两种帧）。** `window_glue.cc` 在帧的像素尺寸确立处记下 `c->scale`：
帧像素尺寸**等于窗口自身像素尺寸**时（iOS + `high`：探针答的是窗口像素，真机 iPhone 17 Pro Max
= 1320×2868 对应 440×956 pt 的窗口，而入口的 w/h 仍是描述符的 402×874）按**窗口逻辑宽**换算；
否则帧是程序按自己 w×h 逻辑尺寸建的缓冲（standard 口径：402×874 px 的舞台放进 440×956 的窗口），
`pw / w` 就是它的光栅 scale；resize 后用 `do_resize` 自己量出的那一对重记。**不能**在呈现时用
`帧像素 ÷ 窗口逻辑宽` 一刀切：standard 口径下它答 0.914，会把 402 px 的帧拉伸铺满 440 pt；也
**不能**一律 `pw / w`：真机 high 下它答 3.28，呈现器把 1320 px 的帧缩进 1206 设备像素，实测每个
字形边缘都多出中间像素（平均 2.79，模拟器 1.64）。

**高分辨率实测**：不声明 `requestedDisplayResolution` 时窗口臂按 1 pt = 1 px 光栅
（`as_window_device_scale` 在没有 `ASC_DISPLAY_HIGH` 时答 1.0）、CoreAnimation 放大 3 倍——
模拟器上 appBar 标题边峰值对比 78、过渡带 6 个中间像素；声明 `high` 后是原生 3x，同一条边峰值
231、**0 个中间像素**，且全程无 `s3d_trace resize`。真机（iPhone 17 Pro Max）同样原生：标题墨边
平均中间像素 1.49（模拟器 1.64）、峰值 229、触摸往返 1.0、tour PASS 11 checks。不声明仍是 AIR 的
standard 口径（1x），清晰度差别是设计使然。

**舞台尺寸取屏幕，不取描述符（G57）。** 初始窗口的逻辑尺寸在 iOS 上改取 `UIScreen.bounds`
（点、当前接口方向）：`ios_present.mm` 的 `ios_screen_bounds` 读它，`window_glue.cc` 的
`sk_window_stage_size` **只在 `ASC_IOS` 下**改写这一对，其余平台与取不到屏幕时一律答 0、**不动
调用者的数**（描述符宽高仍是 design 尺寸与兜底）。web 胶水同样提供这个符号并答 0（canvas 才是
那里的舞台），纯 C 运行时亦然 —— 生成的 `Stage_showWindow` 无条件调用它，少一个桩就是全量
examples 编译不过（实测）。

实测 iPhone 17 Pro Max（屏幕 440×956）跑 402×874 的描述符：修前帧按 402×874 钉在左上角，
x≥402 pt / y≥874 pt 起全黑；修后 `stage 440x956` = 屏幕，standard 与 high 两种口径的截屏右/下
边缘采样均为 **0/40 黑**，触摸往返 1.0。**舞台坐标系仍由 `scaleMode` 决定**：noScale 的舞台就是
屏幕（1:1），showAll 仍是描述符 design 尺寸、内容按 `min(lw/dw, lh/dh)` 铺满 —— 两种都不再有
黑边。

## 6. 签名与 `.ipa`

* 模拟器：ad-hoc 签名。
* 真机：读 `~/Library/Developer/Xcode/UserData/Provisioning Profiles` 与
  `~/Library/MobileDevice/Provisioning Profiles`，用 `security cms -D` 解出描述文件
  （`plutil` 的 JSON 转换会拒绝 `<date>`/`<data>`），要求未过期、覆盖 bundle id、含设备
  UDID、且证书私钥在本机。entitlements 的 `application-identifier` 取**描述文件自己的
  AppID 前缀**（用 TeamIdentifier 会装成 `0xe8008015`）。
* `--package ipa`：把签名后的 `.app` 摆成 `Payload/<name>.app` 再用 `zip -r -X -y` 打包
  （`ditto -c -k` 会把扩展属性写成 `Payload` 里的 `._*` AppleDouble）。这是**归档布局**，
  仍是开发签名；分发签名（App Store / TestFlight）不在范围内。

## 7. 实测记录

* 模拟器（402×874 窗口，stage 300×200）：`iosprobe: stage 300x200` / `frames ok`；
  截图为白底 + 绿色矩形，颜色正确（无 R/B 互换）。
* 触摸（`examples/touch`，真实 SDL 队列）：7 个 begin/move/end 事件，双指 primary 闩锁
  正确；`Multitouch.maxTouchPoints` 如实答 `0`（SDL2 无硬件上限查询）。
* 真机（iPhone 17 Pro Max / iOS 27.3）：`devicectl` 安装 + `--console` 启动，
  `iosframe: stage 300x200` / `frames ok`，进程常驻，屏幕截屏确认（见下）。
* 真机截屏：`devicectl device capture screenshot --destination <png>`（实测 1320×2868，
  iPhone 17 Pro Max）——白底 + 绿色矩形，与模拟器一致。
* 真机触摸（XCUITest 驱动；探针与工程在 `temp/ios-touch/`，机器相关不入库）：runner
  `launch()` 后 3 次单点、1 次拖拽、1 次两指点击**全部到达**：
  * 单点：`touchBegin`/`touchEnd` 的 `stageX`/`stageY` 与屏幕点 1:1（探针 stage 440×956
    对齐窗口；~1e-6 误差来自 SDL 归一化坐标乘窗口尺寸）；
  * 拖拽：`touchBegin`(40,100) + 21 条 `touchMove`（x 单调 53→260，y 恒 100）+
    `touchEnd`(260,100)；
  * 两指点击：两个 finger id，**先落下者 `isPrimaryTouchPoint=true`、后落下者 `false`**，
    抬起时各自归位；
  * `pressure` 恒 0（`SDL_TouchFingerEvent` 不带压力）。
* 舞台尺寸（真机 + 模拟器，`ui-demo/ios-touch-demo`）：402×874 的描述符在 iPhone 17 Pro Max
  （屏幕 440×956）上修后报 `stage 440x956`，模拟器报 `stage 402x874`（屏幕同尺寸）；两种分辨率
  口径的 tour 均 PASS，截屏右/下边缘采样 0/40 黑（修前 standard 口径 x≥402 pt / y≥874 pt 全黑）。
* **`Multitouch.mapTouchToMouse`（AIR 3）**：默认 `true`，与 AIR 一致 —— 触摸**除了**
  `TouchEvent` 还会派发映射出来的鼠标事件。SDL 自己就在做这个映射
  （`src/events/SDL_touch.c`，那些事件带 `mouseID == SDL_TOUCH_MOUSEID`），所以这个开关是一条
  **按 mouseID 的过滤**：置 `false` 时丢掉映射出来的 motion / down / up，**真实鼠标不受影响**
  （鼠标的 id 是设备 id，不是 `SDL_TOUCH_MOUSEID`）。实测（`ui-demo/ios-touch-demo` 的 XCUITest
  真手指臂）：关掉之前一次真实点击会让控件触发**两次**（按钮 `clicks=2`、勾选框翻两次回到
  原状）；关掉之后 `clicks=1` / `cbA=true`，该臂 **31 项全绿**。合成触摸
  （`Stage.dispatchTouch`）只推手指事件，**看不到**这个差异。
* 能力面（真机）：`vendor/window_glue.cc` 在 `ASC_IOS` 下**按平台答**
  `supportsTouchEvents = true` / `touchscreenType = "finger"` —— SDL 的 UIKit 驱动在窗口
  创建时才注册触摸设备，按设备列表答会让 init 里的能力判断漏掉触摸（修复前真机启动瞬间答
  `false` / `"none"`、第 5 帧起才答对；修复后启动瞬间即答对）。`maxTouchPoints` 仍如实答
  `0`；无窗口形态不含 `window_glue.cc`，仍答「无触摸」。

## 8. 已知缺口

* **XCUITest 必须自己 `launch()`**：对 `devicectl device process launch` 已起的进程用
  `activate()`，XCTest 取不到无障碍主窗口（`Error getting main window kAXErrorServerNotFound`）；
  由 runner `launch()` 之后才可驱动（代价是 `--console` 流随旧进程结束，证据改从
  `<容器>/Documents` 取回）。
* **触摸派发按命中测试**：只有落在某个显示对象上的触点才派发 `TouchEvent`（与 AIR 同口径），
  探针若只有一块移动的图形，落在图形外的点击**不派发**——这不是丢事件。
* ~~**舞台尺寸取描述符而非屏幕**~~：**已修（§5 末段）** —— 初始窗口的逻辑尺寸在 iOS 上取
  `UIScreen.bounds`，`noScale` 的舞台即屏幕；`showAll` 仍保留描述符 design 尺寸（AIR 口径）。
* **透明窗口**：iOS 无 Cocoa layer-hosting，透明窗未支持（不静默降级，直接不提供）。
* AppKit 菜单 / 原生拖放不可用；窗口边框恒为 0；backing scale 走 SDL 查询。
* AIR 端到端未实测（本机无触摸屏，`adl` 不派发 `TouchEvent`）。
