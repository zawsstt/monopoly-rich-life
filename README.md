# 富贵人生 WEB 版

> 3D 沙盘桌游 —— 一张书桌、一座城、六个奇人、一把骰子。
> 纯浏览器运行 · 无需安装 · 支持单人 / 同屏 2–4 人 / 联机对战

![style](https://img.shields.io/badge/style-low--poly_3D-blue) ![engine](https://img.shields.io/badge/engine-Three.js_r147-green) ![net](https://img.shields.io/badge/multiplayer-WebRTC+Supabase-orange) ![storage](https://img.shields.io/badge/storage-Supabase_Storage-success) ![license](https://img.shields.io/badge/license-学习专用·禁用商用-red)

![游戏海报](assets/img/scene_poster.jpg)

### 0x01 简介

传闻这座城里，六位奇人共守一张书桌沙盘——掷下骰子，买地起楼，坐地收租；哪怕进了局子，也只是命运的又一次洗牌。

整个棋盘微缩在书房的一张木桌上：22 块地产各有独属的建筑风格与四级成长（小屋 → 洋房 → 大厦 → 城堡），支持**经典古风**与**现代写实（22 座中国地标四代演进）**双棋盘主题，街区被环状马路环绕，升级时触发 3D 施工动效（地契卡支持回看重播）；有幸运格的横财，也有雷劈般的巨额账单。堆积木般写成的 Three.js 工厂让这座城在浏览器里流畅运转。

**Supabase 云底座**：战绩上云生成全网排行榜，联机信令直连 Supabase Realtime（摆脱第三方免费云）；静态素材默认直出本地副本（支持 `?cdn=1` 开启 Supabase Storage CDN 分发，失败自动降级本地）——详见 0x05 / 0x07。

### 0x02 玩法特性

- **双棋盘主题 & 3D 施工动效**：经典古风（青砖灰瓦）与现代写实（22 座中国地标）一键切换，按需懒加载；升级建筑时触发塔吊脚手架 3D 建造演出（`buildAnim3d.js`），自有地产点击地契可「🏗 重播建造」
- **双视角自由镜头 & 快捷键**：全局俯瞰 / 跟随角色视角，拖拽 360° 环绕、滚轮缩放、WASD / 方向键推镜、点击格子看地契；快捷键支持 `空格` 掷骰/跳过过场 · `Esc` 关闭弹窗/取消选格 · `1–6` 遥控骰子选点 · `V` 切换视角 · `M` 一键静音
- **六位奇人（独立 AI 性格）**：地产巨头 · 商界女强人 · 元气少女 · 囤地狂魔 · 神秘怪人 · AI 投资人，各自 3D 建模与差异化投资/道具策略

| 富老板 | 钱掌柜 | 糖糖 | 土老财 | 丧彪 | 豆豆 |
|:---:|:---:|:---:|:---:|:---:|:---:|
| ![富老板](assets/img/face3_boss.png) | ![钱掌柜](assets/img/face3_qian.png) | ![糖糖](assets/img/face3_tang.png) | ![土老财](assets/img/face3_tu.png) | ![丧彪](assets/img/face3_ren.png) | ![豆豆](assets/img/face3_doudou.png) |

- **22 街区 × 4 级建筑**：南锣鼓巷的灰瓦、武康路的洋楼、山塘街的水乡、大唐不夜城的唐风、铜锣湾的霓虹……每格独属一套成长族谱，从平地一路长成城堡：

<p>
<img src="assets/img/b_boss_1.png" width="120" alt="Lv1 小屋">
<img src="assets/img/b_boss_2.png" width="120" alt="Lv2 洋房">
<img src="assets/img/b_boss_3.png" width="120" alt="Lv3 大厦">
<img src="assets/img/b_boss_4.png" width="120" alt="Lv4 城堡">
</p>

- **道具体系 2.0（12 种互斥克制道具）**：🚧路障 / 🚛清障车、🔮遥控骰子、🧿护身符 / 📢强制收租令、💣拆迁令 / 📋保险单 / 🏗️加急施工令、⚖️均富卡 / 🐷私房钱、🦝窃贼卡、🕵️诬陷卡，商店展示克制提示
- **拍卖大厅**：破产清算触发全场竞拍——舞台大屏、主持人落槌、玩家举牌竞价，开局猜拳定出价顺序；退出后其余竞拍者照常轮转出价，价高者得
- **12 种入狱案由**：飙车、酒驾、遛恐龙不拴绳……警车押送全程只出警车不出人；拘留所（行政拘留 1 回合 + 罚款，不可保释）与监狱（刑事收监，可保释 / 许可证 / 蹲满释放）分流处置
- **多种对局模式**：单人 vs AI、**同屏热座（2–4 位真人轮流）**、4 AI 观战模式、以及 **WebRTC P2P 联机对战**（一键复制房间码与 `?join=CODE` 邀请链接）
- **移动端横屏适配**：触屏竖屏自动弹出横屏引导门禁，横屏适配刘海安全区（`safe-area-inset`）、侧栏玩家抽屉、顶栏折叠菜单与分档可读弹窗
- **生涯称号 & 双轨排行榜**：本机跨局生涯档案与稀有度徽章佩戴 + 本机榜 / 🌐 全网榜（Supabase）三榜 Top10（胜场榜 / 收租榜 / 监狱风云榜）

### 0x03 目录结构

```bash
.
├── index.html                  # 入口（大厅 + 对局 DOM + [SB] Supabase 引导段 + 分阶段加载器）
├── css/style.css               # 桌面 / 移动端横屏 / 无障碍全部样式
├── js/lib                      # three.min.js / GLTFLoader.js 等库
├── src
│   ├── data.js                 # 40 格棋盘 / 12 种道具 / 事件卡 / 角色 / 全部数值配置
│   ├── game.js                 # 游戏引擎：回合状态机 + 经济与道具结算（零渲染依赖）
│   ├── uix.js                  # DOM UI：面板 / 弹窗 / 拍卖大厅 / 排行榜 / 生涯图鉴 / 快捷键
│   ├── view3d.js               # 3D 引擎：场景 / 相机 / 行走 / 骑乘 / 特效
│   ├── buildings3d.js          # 参数化建筑工厂（回退方案）
│   ├── supa-rtc.js             # Supabase Realtime 信令层（Phoenix WS）+ WebRTC 封装
│   ├── net.js                  # 联机对战（房主权威，数据面走 WebRTC DataChannel）
│   ├── bgm.js                  # 双场景音乐播放器（淡入淡出 / 音量持久化 / 失败降级）
│   ├── sfx.js                  # 采样 + WebAudio 合成音效（Safari/iOS 自动兜底 / 音量持久化）
│   ├── ai.js                   # 6 角色差异化 AI 决策
│   ├── psa.js                  # 心灵净化系统（文字净化 30s 倒计时）
│   ├── career.js               # 生涯称号与成就档案
│   └── main.js                 # 入口、大厅与联机流程编排
├── assets
│   ├── img / audio / sfx       # 立绘 / 音乐 / 音效素材
│   └── models                  # 经典 & 现代双主题 3D 建筑、角色、特殊格与 buildAnim3d.js 施工动效
├── supabase
│   └── migrations              # 云端初始化 SQL：storage 桶 / 排行榜 / 联机房间表 + RLS
└── tools                       # 运维与自动化校验工具（静态检查 / 逻辑单测 / E2E / 缓存指纹 / 素材上传）
```

### 0x04 本地运行

任意静态服务器指向本目录即可（建议关闭缓存）：

```bash
python -m http.server 8123    # 或 npx serve .
# 浏览器打开 http://localhost:8123
```

调试与快捷参数：
- `?auto=1` 直接开局（配 `&rounds=6&money=9000&players=2&speed=2.4`）
- `?join=CODE` 自动填入 5 位房间码并打开联机加入框
- `?theme=modern` / `?theme=classic` 指定现代写实或经典古风棋盘
- `?cdn=1` 开启 Supabase Storage CDN 分发（默认本地素材，也可 `?cdn=0` 强制本地）
- `?nofly=1` 跳过开场飞掠 · `?auction=格号` 强制开拍 · `?legacychar=1` 回退旧角色模型 · `?quality=low` 低配画质

### 0x05 联机对战（Supabase 信令 + WebRTC 数据面）

主菜单 → 🌐 联机对战 → 房主「创建房间」得到 5 位房间码（可一键复制房间码或直达邀请链接）→ 朋友输入房间码或打开邀请链接加入（最多 3 位客人，空位自动补 AI）。

- **信令层**：房间码映射到 Supabase Realtime Broadcast 频道（`room:CODE`），offer / answer / ICE 经频道定向交换——不再依赖 PeerJS 免费云，信令可控可查
- **数据层**：游戏数据全程走 WebRTC DataChannel P2P 直连，房主权威结算，低延迟不打折
- **房间表**：`mp_rooms` / `mp_members` 记录房间状态与心跳（超时 3 分钟自动关闭）
- **断线宽限**：对局中断线 90 秒内可凭令牌重连续玩（刷新页面令牌自动恢复），宽限超时由 AI 接管
- 内置聊天与 8 个快捷表情

### 0x06 排行榜与名号（本机 + 全网）

大厅输入「你的名号」后开局，战绩自动计入两套排行榜：

- **本机榜**：localStorage 持久，离线可看
- **🌐 全网榜**：结算时经 `report_round` RPC 上报 Supabase（增量式防刷，RLS 收窄写路径），任何设备的玩家同榜竞技

### 0x07 素材与云底座

- 素材默认直接加载仓库本地文件，确保更新即时生效；传入 `?cdn=1` 时切至 **Supabase Storage 公开桶 `game-assets`** 分发，任一资源拉取失败自动整会话降级本地，游戏不白屏
- 棋盘主题模型按需加载：经典 / 现代两套 3D 资产只载当前主题的一套（省 ~3.5MB 首开流量），切换主题或联机跟随房主主题时并发补载；非首屏对局头像、过场图与音频在揭幕后后台静默预取
- 部署者可通过 `tools/upload-assets.mjs` 一键把 `assets/` 同步进自家 Supabase 项目（见 `supabase/migrations/` 初始化 SQL）

### 0x08 声明与许可

**本项目仅供学习、交流使用，严禁用于任何形式的商业用途。**

- 不得对本项目或其衍生作品进行销售、付费下载、广告变现、捆绑商业推广
- 二次创作（魔改、转载）请保留本声明并标注来源
- 游戏素材（立绘 / 建筑 / 音频）仅限本项目的学习演示场景

© 2026 富贵人生 WEB 版 — 学习交流项目，祝各位发财。
