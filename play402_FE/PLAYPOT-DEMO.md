# Playpot V8 前端预览

V8 娱乐风已设为默认首页。首页、购票、开奖结果、榜单、个人票券和玩法说明使用同一份本地模拟数据。旧版六套样式保留在 `/preview`，其模拟记录和样式偏好不受 V8 重置影响。

## 打开和运行

当前本地预览：[打开 Playpot](http://127.0.0.1:3000/)。

在本目录执行：

```sh
pnpm install
pnpm dev --hostname 127.0.0.1 --port 3000
```

生产打包与本地运行：

```sh
pnpm build
pnpm start --hostname 127.0.0.1 --port 3001
```

开发和打包脚本使用 Webpack；当前环境的 Turbopack 在处理旧钱包依赖时遇到进程端口绑定限制。使用 Webpack 已通过完整打包。

## 页面

| 页面 | 路径 | 可体验内容 |
| --- | --- | --- |
| V8 首页 | `/` | 今日奖池、倒计时、快捷购票、玩法步骤、奖励说明、近期结果、参与榜和个人票数；主视觉为可交互的 3D 抽奖箱（2026-09-13 接入），确认购票后票券从按钮飞入箱内 |
| 参与抽奖 | `/play` | 预设/自定义数量、增减票数、余额检查、确认、成功票号、模拟开奖、新轮和重置 |
| 开奖结果 | `/results` | 最近开奖结果、历史卡片、按轮次/获奖者搜索 |
| 轮次详情 | `/results/401` | 奖池、获奖者、中奖彩票、总票数、个人参与、缺失轮次状态 |
| 参与榜单 | `/leaderboard` | 日/周/总榜、搜索、翻页、个人排名和份额 |
| 我的票券 | `/activity` | 余额、票券统计、票号区间、轮次过滤、昵称修改、奖励状态 |
| 玩法与 FAQ | `/how-it-works` | 抽奖步骤、两类奖励说明、8 个可展开问题、参与入口 |
| 旧版预览 | `/preview` | 保留原有六套样式和旧版演示状态 |
| 3D 独立演示 | `/preview/drum-3d` | 交付包原版 3D 页面：飞票、转筒、骰子、暂停/重置/画质控制 |

## 推荐体验顺序

1. 首页选 `25`，点击 `Get 25 tickets`，先检查确认框，再确认模拟入场。
2. 首页 3D 场景就绪时，确认后不再弹成功框：25 张票从按钮飞进抽奖箱，页面顶部提示 `25 tickets added to round #402. Good luck!`，购票卡底部显示票号 `#19,201–19,225` 和 `View my tickets`。场景未就绪、正在飞票或转筒时，仍弹原成功框；`/play` 始终使用成功框。
3. 成功后查看票号 `#19,201–19,225`；个人页余额为 `$457.10`，本轮票数为 `50`。
4. 查看榜单与个人记录，刷新确认本地保存。
5. 在参与页展开 `Demo controls`，执行 `Run simulated draw`；等待约 1.3 秒后查看详情。
6. 本轮完成后不能继续入场。返回参与页选择 `Open next round`，可以体验零票数的新轮。
7. 需要回到效果图的初始状态时，选择 `Reset this preview` 并确认 `Reset V8 demo`。

## 数据边界

演示轮次不会停在 `Entries closed`：若保存的轮次已过截止时间但没有执行模拟开奖，页面加载或计时器走到截止时会自动把截止时间重设为 4:12:37 之后（2026-09-13 为内部演示决定）。执行模拟开奖后的 `Round complete` 状态下，首页和参与页购票卡的按钮变成 `Open round #N+1`，点击即开下一轮（与参与页 Demo controls 里的 `Open next round` 相同）。


- 初始轮次 `#402`：1,284 名玩家、19,200 张票、奖池 `$12,480`、个人 25 张票、演示余额 `$482.10`。
- 单张演示票为 `$1`；金额内部使用整数美分。本地奖池计算沿用项目演示模型的每票 65 美分，仅用于模拟，不是生产规则承诺。
- 本轮票号连续；确认购票会同步余额、个人票数、奖池、日/周/总榜。重复确认 ID 不会重复扣除。
- 模拟开奖使用浏览器随机数按票号选择，历史样例是展示数据。开奖结果不会转移资产。
- PLAY 奖励显示单独的轮次分配说明，尚未接入金额计算或领取。未擅自设定兑换比例或发放承诺。
- V8 存储键：`playpot.v8.demo.v1`。历史数据只保存在当前浏览器，损坏数据会恢复样例。没有服务端账户同步。
- 未调用真实钱包、支付、签名或链上开奖。原有 API 和旧钱包页面保留，未接入这些新增页面。

## 视觉与素材

参考图：`../mockups/out/v8-ticket-party-website-logo.png`。

网站页头/页脚 Logo 来自 `../Playpot-Logo-Assets/01-playpot-transparent.png`；主视觉票据、奖励币及票券印章中的 `p` 保留。插画按 V8 重新制作成独立 PNG，字体使用项目已有的 Figtree / JetBrains Mono，标准控件图标使用 Phosphor Icons。素材均位于 `public/playpot/`。

主要代码：`src/components/playpot/site.tsx`、`site.css`；纯模拟模型和浏览器状态位于 `src/lib/playpot/`。新版样式以 `.playpot-site` 为作用范围。

首页 3D 抽奖箱：`src/components/playpot/hero-drum.tsx` 挂载 `src/components/drum-3d/`（来自 `../Playpot-3D-交付包/nextjs-original`，改动见该目录 README 的 Homepage integration 一节）。运行时依赖 `three` 0.186.0 与 `@dimforge/rapier3d-compat` 0.20.0，场景代码按需加载（约 2.9 MB，gzip 约 1.2 MB），不进入首页首屏脚本；加载中显示 `Setting the scene…` 提示；无法运行（无 WebGL、省流量模式、资源失败）时该区域留空，不再使用原静态插画 `hero-drum-refined.png`（2026-09-13 决定）。飞票最多显示 25 张，箱内 176 张底票为示意，不是实时奖池计数。

## 验证

```sh
pnpm test
pnpm exec tsc --noEmit
pnpm build
```

28 项测试通过。新增页面相关文件的 ESLint 检查通过。浏览器已验证购票到开奖的完整流程、键盘关闭弹窗、空状态、错误提示和 5 个响应式宽度。

完整视觉验收、截图和保留差异见 [design-qa.md](./design-qa.md)。旧钱包依赖仍有可选模块和旧 middleware 约定警告，详见 `verification/build.log`；不阻止本次预览打包。
