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
一律丢弃并**报明**。丢弃后若程序确实需要，会在链接期以未定义符号响亮失败，而不是产出一个
静默变小的二进制。修好前 `--manifest examples/lottie.build.json --target ios --ios-headless`
挂在 `ld: framework 'ApplicationServices' not found`（清单里的 macOS frameworks 与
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
* **窗口臂文字不出字（未立项）**：构建与链接已通（见 §2），但模拟器实测 `TextField` 不出
  任何字形（深色底 + 绿色 24px `_sans`，`text`/`textColor`/`width`/`height` 都已设好，帧照常
  上屏）；换用库侧预编译的**同一份** `skia_text_glue.cc` 归档结果相同，所以不是链接修复引入
  的，而是 iOS 侧文字引擎（字体解析 / ICU）另有缺口。
* **透明窗口**：iOS 无 Cocoa layer-hosting，透明窗未支持（不静默降级，直接不提供）。
* AppKit 菜单 / 原生拖放不可用；窗口边框恒为 0；backing scale 走 SDL 查询。
* AIR 端到端未实测（本机无触摸屏，`adl` 不派发 `TouchEvent`）。
