---
name: toy-sdk
description: "B站 Toy 平台前端 JS SDK（window.toy）开发接入与能力参考指南。当用户在开发 Toy 前端页面时涉及接入或调试 Toy JS SDK 能力时自动使用，包括：window.toy、toy-sdk.js、isSupport、页面跳转（navigate）、保存图片/视频到相册（saveImageToAlbum/saveMediaToAlbum）、分享与二维码（share/sharePicture/getQrCode）、用户信息与身份令牌（getUserProfile/toyOpenId/getIdentityToken）、小站站友（getTribeeMembership）、作者信息与视频/互动（getAuthorProfile/getAuthorVideos/getAuthorVideoRange/getAuthorRelation/getVideoUserActions）、年度报告（getAnnualReport）、包月充电解锁（getChargeUnlock/openChargePanel/onChargeUnlockChange）、云存储与共享存档（CloudStorage/SharedStorage）、排行榜（submitScore/getRankList/getRankInfo/getMyRank/clearScore）、摄像头麦克风（requestCamera/requestMicrophone/stopMedia）、容器状态与安全区适配（safeArea/onContainerChange/setContainerMode）、宿主播放器控制（onPlayerChange/setPlayerState）、页面关闭监听（onPageClose）、玩家输入内容安全检测（checkInputSafety）、SDK 限流 307044 最佳实践，以及 Toy 前端构建打包规范。不要用于 Toy CLI 发布、更新、查统计、绑视频等创作者命令行操作（那些属于 toy skill）。"
---

# toy-sdk: B站 Toy JS SDK 开发指南

本 skill 提供 B站 Toy 前端 JS SDK（`window.toy`）的接入规范、高频坑点与完整能力索引。**不要凭记忆猜测 API 参数、返回值或错误码**——写代码前按下方索引读取 [references/toy-js-sdk-abilities.md](./references/toy-js-sdk-abilities.md) 对应行段。

## 基础接入

在 HTML `<head>` 中引入：

```html
<script src="//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js"></script>
```

- 加载后全局可用 `window.toy`。
- 除同步返回取消函数的 `onContainerChange`、`onPlayerChange`、`onPageClose`、`onChargeUnlockChange` 外，其余方法均返回 `Promise`。
- 仅 B站 App 内可用的能力（相册保存、分享、分享图片、关闭页面、容器控制、播放器控制、页面关闭通知）调用前先用 `await toy.isSupport(ability)` 判断；Web 端直接调用会 reject。
- 所有 SDK 错误均带 `[ToySDK]` 前缀。

## 能力索引（按需读取完整文档）

完整文档位于 [references/toy-js-sdk-abilities.md](./references/toy-js-sdk-abilities.md)（更新时间：2026-12-11），按需分段读取：

| 能力模块 | 核心方法 | 参考行段 |
| --- | --- | --- |
| 能力探测 | `isSupport` | L21–L35 |
| 站内与商业跳转 | `navigate`（视频/空间/直播/小店/商品等） | L37–L75 |
| 相册保存 | `saveImageToAlbum`、`saveMediaToAlbum` | L77–L119 |
| 分享与二维码 | `share`、`getQrCode`、`sharePicture` | L121–L173 |
| 关闭容器 | `closeBrowser` | L175–L183 |
| 用户资料与鉴权 | `getUserProfile`、`getIdentityToken`、`getTribeeMembership` | L185–L229 |
| 作者与视频互动 | `getAuthorProfile`、`getAuthorVideos`、`getAuthorVideoRange`、`getAuthorRelation`、`getVideoUserActions` | L231–L334 |
| 年度报告 | `getAnnualReport` | L336–L423 |
| 包月充电解锁 | `getChargeUnlock`、`openChargePanel`、`onChargeUnlockChange` | L425–L491 |
| 云存储与共享存档 | `set/get/removeCloudStorage`、`set/get/removeSharedStorage` | L493–L578 |
| 排行榜 | `submitScore`、`getRankList`、`getRankInfo`、`getMyRank`、`clearScore` | L580–L656 |
| 摄像头与麦克风 | `requestCamera`、`requestMicrophone`、`stopMedia` | L658–L698 |
| 容器状态与安全区 | `onContainerChange`、`getContainerState`、`setContainerMode`、`safeArea` | L700–L775, L874–L899 |
| 宿主播放器控制 | `onPlayerChange`、`getPlayerState`、`setPlayerState` | L777–L828 |
| 页面关闭通知 | `onPageClose` | L830–L844 |
| 输入内容安全检测 | `checkInputSafety` | L846–L872 |
| 环境支持与注意事项 | App/Web 支持矩阵、各接口红线 | L901–L979 |
| 频率限制与最佳实践 | 错误码 `307044` 退避与节流策略 | L981–L1005 |
| 构建与打包规范 | 相对路径、hash 路由、文件数与白名单后缀 | L1007–L1027 |

## 高频红线与开发铁律

1. **手势触发**：`navigate`、`openChargePanel`、`requestCamera`、`requestMicrophone` 以及首次需要弹窗授权的 `getUserProfile` 必须在用户手势事件（如 `click`）中调用。
2. **充电金额单位是「分」**：`minPrice` 传分（6 元 = `600`，18 元 = `1800`）；仅 `status === 'ok' && data.unlocked` 才放行付费内容；`openChargePanel` 完成不等于支付成功，需配合 `onChargeUnlockChange` 原地更新 UI（不要 `location.reload()`）。
3. **频率限制（`error.type === 'http_error' && error.code === 307044`）**：云存储、共享存档、排行榜、充电、内容检测、身份令牌、站友鉴权均受单 Toy 共享配额与单玩家配额限制。严禁轮询、严禁循环单 key 读写、严禁按键级调用 `checkInputSafety`；游玩中先改内存、结算/切后台再批量落盘，限流后指数退避并提示用户。
4. **云存储与共享存档限制**：单 Toy 最多 128 个 key；key 仅 `[A-Za-z0-9_-]`、≤128 字节且不能以 `__` 开头；value 为字符串 ≤1024 字节（对象自行 `JSON.stringify`）。
5. **排行榜判定**：`submitScore` 传绝对分数（整数，`-16777216 ~ 16777215`），服务端只保留历史最高；`getMyRank` 必须用 `ranked` 判断是否上榜，不能用 `score`。
6. **安全区适配**：App 内全屏展示，不要用 `env(safe-area-inset-*)` 估算，直接读 `getContainerState()` / `onContainerChange()` 返回的 `safeArea`（单位 CSS px，已含右上角胶囊）。
7. **内容安全检测**：`checkInputSafety` 返回 `unavailable` 表示没跑成，**不等于通过**，不要放行；`scene` 仅限 `[A-Za-z0-9_.:-]` 且不能含中文。
8. **构建产物规范**：静态资源全用相对路径（Vite 设 `base: './'`），路由用 hash 模式，关闭 sourcemap，合并零碎小文件，仅使用平台白名单后缀。
