# 鲸鱼 · 安卓应用

把 `../html5/whale.html` 封装成安卓应用：养殖鲸鱼的游戏、可以互动的动态壁纸和屏保。
网页只有一份源码（`html5/`），构建时由 `core` 模块复制进 APK；以后做 iOS 时，网页层可以原样复用。

## 结构

```
html5/whale.html        画面（three.js）。带 ?stage=game|wallpaper 时由 game/app.js 接管界面
html5/game/             跨平台的网页层
  farm.js                 养殖规则（纯函数，node --test html5/game/farm.test.mjs）
  app.js / app.css        游戏界面、壁纸画面的控制
  host.js                 网页 ↔ 应用的 JSON 消息（安卓 / iOS / 浏览器）
android/
  core/        舞台 StageView（WebView + 本地资源 + 桥接）、键值存储
  game/        游戏系统：GameActivity、存档 FarmStore、game.*
  wallpaper/   壁纸系统：动态壁纸、屏保、录制、导出到相册、设为壁纸，wallpaper.*
  commerce/    商业系统：Google Play 结算、AdMob 激励广告、权益、账本，commerce.*
  app/         组装三个子系统（VivorbApplication），图标、清单
```

三个子系统互不依赖，只依赖 `core`；需要协作的地方（例如会员才能录高清）在 `app` 里接上。
每个子系统通过一个 `BridgeModule` 向网页开放方法，网页调用 `call('wallpaper.record', {...})`。

### 游戏系统
- 鲸鱼会饿（24 小时饿光）、会不开心（48 小时降完），吃得饱、心情好就长得快，约一周从幼鲸长成成年鲸，体型随之变大。
- 投喂：消耗一群沙丁鱼，鲸鱼游过去张嘴捕食，每吃一口按比例结算；中途退出，下次打开时补结算。
- 沙丁鱼每 30 分钟游来一群，最多攒 10 群；点鲸鱼抚摸、唱歌提升心情；成年后可以再领养一头。
- 关着应用的时间在下次打开时一次补算（最多 30 天）；存档用 AtomicFile 写，随系统备份。

### 壁纸系统
- **实时渲染**：`VirtualStage` 建一个私有虚拟显示屏，把 WebView 画在壁纸的 Surface 上；触摸转发给网页（拖动转镜头、双击放鱼群）。看不见时暂停，省电模式降到 15 帧。
- **录制的视频**：`SceneRecorder` 另开一份画面，接着游戏里按下录制时的状态（场景、镜头、鲸鱼、鱼群，不含按钮）往下演，画在 MediaRecorder 的输入 Surface 上，录成 H.264 MP4（720p，会员 1080p），壁纸和屏保可以改为循环播放视频，省电；视频放不了时自动改为实时渲染。
- **立体图层**（测试）：`LayerPlayer` 解码一段预先渲染好的循环动画（远、中、近三层沙丁鱼，颜色和透明度拼在一个视频里），按 `Tilt` 读到的倾斜程度错开后叠在背景上，不跑 3D。素材用 `node html5/tools/layers/build.mjs` 生成。
- 导出到相册 `Movies/Vivorb`；设为桌面壁纸走系统的动态壁纸预览；屏保（DreamService）在系统的屏幕保护程序设置里选择。

### 商业系统
| 商品 ID | 类型 | 内容 |
|---|---|---|
| `whale_food_pack` | 消耗品 | 20 群沙丁鱼 |
| `whale_pass` | 永久 | 全部场景、高清录制、每日补给免广告 |
| `whale_guardian_monthly` | 订阅 | 通行证全部权益 + 沙丁鱼产量翻倍 |

每日补给：看一段激励广告得 2 群鱼，每天 5 次。
发放先写进账本（`Ledger`），再向商店确认消耗；游戏领取时按编号去重，崩溃也不会丢失或重复。
订阅离线最多继续有效 7 天，联网核对后以商店为准。

## 构建

需要 JDK 17 和 Android SDK（compileSdk 36）。

```sh
cd android
./gradlew assembleDebug            # 开发调试：app/build/outputs/apk/debug/
./gradlew assembleBeta             # 内测包，发给人安装试用：app/build/outputs/apk/beta/
./gradlew :commerce:testDebugUnitTest lintDebug
./gradlew assembleRelease          # 未签名，签名见下
```

安装包的文件名是 `vivorb-版本名-构建类型.apk`，不要手工改名。版本名取自 `*-android` 标签之后的提交次数（如 `0.1.13`）；
有未提交的改动时自动加上构建时间（如 `0.1.13-dev.12191540`）。发出去的包一律用 `assembleBeta`，不临时改构建设置或素材。

调试版和内测版的应用 ID 是 `com.wangfeiping.vivorb.debug`（可以互相覆盖安装），商店和广告是模拟的（弹对话框，不扣款），
可以用 `-Pvivorb.simulateCommerce=false` 改用真的 Play 结算和 AdMob。

## 上架前要做的

1. **签名**：生成上传密钥，在 `app/build.gradle.kts` 的 release 里配置 `signingConfig`（密钥文件不要提交）。
2. **Google Play 控制台**：按上表建商品和订阅；把“许可密钥”填到 `vivorb.playLicenseKey`（`~/.gradle/gradle.properties`）。
   不填时正式版不开放购买。购买现在在本机核对签名；有服务器后建议改为服务器核实 purchaseToken。
3. **AdMob**：填 `vivorb.admobAppId`、`vivorb.admobRewardedId`，并在 AdMob 里配置隐私与消息（UMP）。不填广告单元则不显示广告入口。
4. 隐私政策、数据安全表单（广告 SDK 会收集广告 ID）。
5. 国内安卓商店没有 Google Play：实现一个新的 `Store` / `RewardedAds`（如华为 IAP、穿山甲），在 `CommerceSystem` 里按渠道选择。

## 以后做 iOS

网页层（`html5/`）不用改：在 WKWebView 里注册名为 `whaleHost` 的 `WKScriptMessageHandler`，
按 `host.js` 的协议回应 `game.*`、`wallpaper.*`、`commerce.*`，回应时调用 `window.whaleHostReceive(json)`。
iOS 没有动态壁纸，壁纸系统对应为“录视频 → 存为实况照片 / 视频”（`env/livephoto.js` 已能生成实况照片）。
