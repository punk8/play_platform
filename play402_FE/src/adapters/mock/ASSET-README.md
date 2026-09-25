# 虚拟账户与初始资产记录

批次 08，2026-09-07。用户已确认：虚拟账户、资产定义、显式初始余额、初始化记录、余额查询、重复操作保护、数据库保存与恢复；不涉及购票扣款、分账、领奖或 V8 改动。

当前是**初始余额记录器**，不是可转账的完整资金账本。所有数据均为本地测试资产，executionKind 为 initial-balances-only，不使用上一批无资金交易标记的类型伪装成资金交易。

## 文件与职责

| 文件 | 职责 |
| --- | --- |
| [asset-genesis.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/asset-genesis.ts) | 校验初始化清单、生成不可变初始记录、从原始记录重建账户/资产/余额和分资产合计 |
| [asset-runtime.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/asset-runtime.ts) | 在现有 PostgreSQL 场景事务中初始化，提供重新读取和指定账户资产查询 |
| [local-assets.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/scripts/local-assets.ts) | 可信本机命令入口；初始化必须显式输入 JSON，无内置默认发币 |
| [测试输入样例](/Users/hl/workspace/project/11、罗宾汉/play402_FE/verification/asset-initialization.fixture.json) | 明确指定两个账户、两种测试精度和四条余额，不是生产资产或 PLAY 发行配置 |

没有新增依赖、数据库表、SQL 迁移或数据库权限。使用现有快照表的 asset-genesis / initial 记录，修订固定为 0；一个场景只有一个初始记录。账户与资产标识在场景范围内生效，查询时同时核对资产精度及符号。

## 输入与不变量

初始化清单必须显式给出 initializationId、initializedAtMs、accounts、assets、balances：

- accounts 每项仅包含 accountId；不接受钱包地址、真实用户身份或权限。
- assets 每项包含 assetId、symbol、decimals；同名 symbol 可以代表不同资产，不能据此合并余额。
- balances 每项包含 accountId、assetId、amountAtoms。每个已声明的“账户 × 资产”组合必须恰好一条，零也写为字符串 "0"；不能以遗漏表示零。
- 金额为规范非负整数字符串，内部用 bigint；不接受浮点、科学计数法、正负号、前导零或数值类型。资产精度沿用原有 0–255 表示范围，不选择实际稳定币精度。
- 初始化时间是可信本地测试输入，非操作系统时间，也不证明用户身份；本批不创建或推进共享虚拟时钟。
- 明确提供空账户、空资产和空余额清单可以建立空测试场景；查询未知账户或资产仍报 NOT_FOUND，不凭空产生零余额。
- 输入按标识稳定排序；清单排序不同但内容相同的重试等价。重复标识会被拒绝，不合并或以最后一条覆盖。

原始初始化清单是本批唯一权威记录。返回的余额与资产合计每次从它重建，不另存一份可独立修改的余额。每条余额引用初始化编号；视图还包含输入摘要、记录摘要、场景和初始时间，可追溯到完整初始输入。摘要用于一致性检查，不证明恶意数据库管理员无法改写数据或备份一定最新。

同一场景的相同初始化返回 created: false，余额和修订不变；更换初始化编号、时间、金额、账户或资产定义都会冲突。没有追加发币、充值、修改初始余额、删除或重置命令；需要另一套测试输入时显式选择新场景编号，旧场景保留。

## 保存、读取与失败

复用批次 07 的场景事务锁和数据库提交边界。多个进程并发初始化，只能写入一份完整记录；输入在第一次异步数据库访问前就复制并冻结，调用方随后修改对象不会改变待保存数据或查询条件。

未初始化场景、未知账户/资产、显式零余额、非法输入、资产定义不匹配、数据库故障分别处理。读取不写库，不自动初始化。损坏快照、非规范原始记录、未知记录或其他运行器数据不能被忽略后继续返回“余额正常”。

提交成功但响应丢失时，仍沿用 WRITE_OUTCOME_UNKNOWN；先读取原场景再核对原初始化，不能把未知当成未发放。测试在真实 PostgreSQL 提交后注入客户端响应异常验证该路径，不声称模拟真实网络黑洞。

命令固定使用 local-assets 环境标识；资产运行器拒绝混入无资金 marker 场景，旧 marker 运行器及其数据不改写。未来将资产账、交易、时钟和参与整合时，需要另行设计相同场景内的职责与原子边界，本批没有提前兼容未知记录。

## 运行与复现

先按照[数据库说明](/Users/hl/workspace/project/11、罗宾汉/play402_FE/infra/local-pg/README.md)确认专用数据库已运行，然后在前端目录执行：

```sh
cd '/Users/hl/workspace/project/11、罗宾汉/play402_FE'
pnpm exec tsx scripts/local-assets.ts initialize my-assets < verification/asset-initialization.fixture.json
pnpm exec tsx scripts/local-assets.ts inspect my-assets
pnpm exec tsx scripts/local-assets.ts balance my-assets bob test-six
pnpm exec tsx scripts/local-assets.ts initialize my-assets < verification/asset-initialization.fixture.json
pnpm test:all-local
```

第一次初始化 created: true，重复为 false；示例中 bob 的 test-six 余额明确为 "0"。不传初始化 JSON、输入损坏或与原场景冲突会失败，不使用默认余额继续运行。输出仅为本地测试数据；数据库密码和原始驱动错误不写入输出。

CLI 原始 JSON 输入最多 64 KiB；解析还受现有 JSON 节点数、深度限制。完整持久记录连同场景等元数据也必须满足现有 64 KiB 快照限制，因此接近输入上限的清单可能在保存前被拒绝，且不会留下半条数据。这是小规模技术模拟边界，不是正式用户数、票数或参与额度上限。

## 已验证与仍未完成

23 项单元测试、15 项真实 PostgreSQL 测试已通过；累计回归 262 项通过。包括精度、完整余额矩阵、重复/并发初始化、冲突、跨场景、异步输入变更、SQL 失败、提交结果未知、损坏记录拒绝、独立进程读取及命令错误边界。同一数据卷的数据库重启后，完整状态逐字一致。

没有通用余额变更、授权额度、转账/支付、票据、资金总账、奖励、Gas、HTTP/API、玩家鉴权、V8 接入或测试网部署；初始金额不能导入真实钱包或未来测试网资产。没有独立备份还原、磁盘丢失恢复或安全审计。

完整证据与下一步见[批次 08 报告](/Users/hl/workspace/project/11、罗宾汉/output/development-batch-08/README.md)。
