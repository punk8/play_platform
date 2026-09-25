# 独立 V8 本地模拟入口

状态：批次 15。仅服务已批准的本机场景与固定轮次；原 Demo 首页、原独立只读/购买启动方式保留。不用于公开玩家鉴权或 Vercel 部署。

## 启动

使用已有依赖与已运行的项目专用 PostgreSQL，在 `play402_FE` 目录执行：

```sh
pnpm exec tsx scripts/local-v8-view.ts batch15-v8 4312 alice,bob,carol,zero alice,bob 1
```

五个参数依次为已有场景、本机端口、可查询账户、可购买账户、每页笔数。必须明确提供，不默认授权所有账户。示例购买仅授权 alice/bob，查询可查看四个账户；本轮榜单仍只显示有效票据汇总。启动只检查现有记录，不初始化、修复、重置、同步或购买。

一个进程提供三个独立页面：

- `/local-v8`：V8 风格总览，接当前轮、个人票据、交易状态和本轮测试榜。
- `/local-sim`：原只读查询页面。
- `/local-buy`：原独立购买页面。V8 的购买链接在新标签页打开，不传账户、金额、连接码或自动提交购买。

终端只显示网址和本次私有连接文件位置。`.local/v8-view-*/connection.json` 的 `read.accessCode` 用于 V8/原只读页面，`purchase.accessCode` 仅用于购买页；两码不同、互不授权。不要复制到聊天、日志或公共文档。文件权限为 600，上级目录 700。

普通 `pnpm dev` / `pnpm start` 只提供页面外壳，没有本地查询/购买 API；需要上述专用启动器。不要改用 localhost、转发端口或配置代理。

## 技术与边界

| 部分 | 技术及实现 | 边界 |
| --- | --- | --- |
| V8 页面 | Next.js App Router、React、局部 CSS；`src/app/local-v8/`、`src/components/local-v8/` | 复用原品牌图片和字体，不导入旧 Demo store、钱包、购买控制器或数据库模块 |
| 查询状态 | 原 `LocalViewController`、既有数据校验与分页 | 复用账户/请求隔离、错误处理、明确手动刷新；不新增业务计算或 API 返回字段 |
| 本机入口 | Node HTTP；`http.ts` 与 `scripts/local-v8-view.ts` | 精确分派原查询/购买处理器，仅增加新页面和一张原有品牌插画 |
| 只读授权 | 原 `LocalReadService` | `/local-sim/api`、原连接码和查询命令；无购买/同步/开奖权限 |
| 购买授权 | 原 `LocalPurchaseService` | `/local-buy/api`、独立连接码和账户列表；核对不扣款，确认才执行原交易 |
| 持久化 | 原 PostgreSQL 参与运行时与只读副本 | 同一显式场景；不新增表、迁移、角色、经济规则或依赖 |

为复用同一套已验收的 HTTP 守卫，原两个 `http.ts` 仅提取请求处理函数，原独立服务工厂和外部接口保持。新 V8 页面/插画仅在组合入口开启；原只读/购买监听器仍拒绝新增路径。旧 Demo、支付 API、图片代理、非批准路径均不向组合入口转发，不能用页面 POST 绕过原操作接口。

查询与购买 cookie 仍分别为 `HttpOnly; SameSite=Strict; Path=/local-sim` 和 `Path=/local-buy`。同一个本机网址不意味着两者权限合并；断开其中一项不会撤销另一项。页面对此明确提示。沿用精确 Host/Origin、代理头拒绝、8 KiB 请求、15 秒超时、查询端 64 KiB 流式响应上限及原容量边界。

## 页面数据口径

- 参与总额来自已同步轮次，不计算或冒充可领取奖金；没有真实余额或固定 PLAY 承诺。
- 个人总票数来自同一次完整榜单快照，不对当前分页相加。有效空榜时显示 0；未连接、加载中或错误时显示“—”。
- 轮次、榜单和票据各自标注同步状态，可能来自不同查询时点，不假设一致。页面刷新不触发同步。
- 模拟时钟显示快照毫秒值和截止值，由开发工具推进，不拿电脑时间制造倒计时或自动关轮。
- 现金大奖和 PLAY 均显示“尚未实现”，没有开奖、领取、退款、重置、跨轮或奖励计算入口。

## 独立演练与停止

`verification/local-v8-rehearsal.ts` 的写入目标固定为 `batch15-v8`，只提供明确的 `initialize` / `sync`；已有场景不能重新初始化。`inspect` 为只读核对；`retained` 只读取批次 10、13、14 的保留场景，不修改它们。

当前批次 15 场景已初始化，不能再次执行 initialize。再次测试会产生新的虚拟参与记录，不要为复现截图重置既有记录。一般只需启动、查询；需要同步时明确执行：

```sh
pnpm exec tsx verification/local-v8-rehearsal.ts inspect
pnpm exec tsx verification/local-v8-rehearsal.ts sync
```

中断本入口进程即可停止；不停止或删除数据库。重启生成新连接码并撤销旧进程内会话，持久记录保留，不自动恢复写入。过期私有连接文件仅对应旧进程。

自动测试入口为 `tests/local-v8-http.test.mjs`、`tests/local-v8-screen.test.mjs`、`tests/postgres/local-v8.test.mjs`。完整证据见项目 `output/development-batch-15/`。完整 P3–P5 业务、生产身份、云端和测试网部署不在本批交付范围。
