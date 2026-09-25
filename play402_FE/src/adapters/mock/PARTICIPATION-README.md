# 本地模拟参与模块（开发批次 09）

本模块只执行受信任的本机测试场景，标识为 `local-mock / simulated-participation`。没有真实钱包、公开 HTTP、用户会话或 V8 接入；调用参数中的账户编号不是签名或身份认证。不得将此控制器直接开放给玩家。

## 已确认的行为

- 每笔购买单独确认本次精确金额；不能无限授权，也不能复用一次确认购买另一笔。
- 一票消耗一个完整的指定虚拟支付资产单位，最小单位价格为 `10 ** decimals`；复用 R01 的 1 U 一票依据，不选择真实稳定币或支付协议。
- 账户、资产、初始余额、轮次、规则版本、开放/截止时间、单次/账户本轮/全轮票数上限必须由测试清单明确给出，没有产品默认值。余额矩阵沿用批次 08，零也必须提供。
- 一个场景只装配一个固定轮次；允许多账户、批量和追加购买。票号从 1 开始，连续且不重叠；截止后不自动转入下一轮。
- 时间窗口为 `opensAtMs <= nowMs < closesAtMs`，执行读取已保存的虚拟时钟。
- 成功时，扣除账户虚拟余额、金库入账和连续票据作为一次原子提交的结果。金额以最小单位十进制整数字符串交换，内部使用 bigint。
- 金库状态为 `held-unsettled`：只保存未结算本金，不允许转账、分账、退款、领奖、发币或开奖。

## 操作和查询

实现入口为 [PersistentParticipationRuntime](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/participation-runtime.ts)，核心为 [StoredParticipation](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/participation-ledger.ts)，严格输入结构见 [participation-values.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/participation-values.ts)。

| 操作 | 输入与结果 |
| --- | --- |
| initialize(scope, input) | input 含 assets 初始化清单和 round 固定配置；相同初始化返回原状态，不重置余额/时间，变更配置拒绝覆盖 |
| apply(scope, submit) | context、requestId、actor、round、asset、ticketCount；生成 awaiting-confirmation 意图，服务端计算金额，不预占余额或票额 |
| apply(scope, decide) | context、commandId、actor、transaction；approve 必须另含精确 amountAtoms；reject 不含金额，不生成票据 |
| apply(scope, execute) | context、commandId、transaction；只执行 approved 意图，重新检查时间、余额和限额，返回 confirmed 或 failed 回执 |
| inspect(scope) | 返回时钟、轮次、逐资产余额、金库、交易、票据、本地事件、对账及历史 |
| transaction(scope, ref) | 返回原交易最新状态；查不到、跨场景和存储故障不当作成功 |
| balance(scope, query) | query 含完整 account、asset 引用；校验身份与精度，返回初始和当前余额 |
| advanceClock(scope, input) | 使用已有受信任时钟命令，记录推进历史；与参与执行共用场景事务锁，不接受过期新操作 |

批准/拒绝只能作用于原参与账户和原交易。无论确认时是否满足余额、限额或截止条件，执行时都会重查；未确认请求不预留余额或票数。业务失败会保存失败回执但不扣款、不增票、不生成成功事件。失败或拒绝是终态，不能改回成功；新的购买必须提供新的 requestId。

业务失败按时间、单次上限、账户本轮上限、全轮上限、余额的顺序判定，代码分别为 `ROUND_NOT_OPEN`、`ROUND_CLOSED`、`PURCHASE_LIMIT`、`ACCOUNT_LIMIT`、`ROUND_LIMIT`、`INSUFFICIENT_BALANCE`。格式错误、错误资产/轮次/上下文及非法状态转换直接拒绝，不记作有效购买。

## 幂等与恢复

submit 的重试键是“场景 + 账户 + requestId”；decide/execute 共用“场景 + commandId”命令键空间。相同键且内容相同返回原交易最新状态，`applied: false`；内容不同报冲突。已保存操作的重试允许时钟已推进，但仍严格校验场景；尚未保存的新操作必须使用当前 clockRevision。不要为同一未知结果另造新请求标识。

三个原始快照使用现有 PostgreSQL 表：`asset-genesis/initial`、`clock/default`、`participation/default`，初次装配在同一事务完成。批次 10 仅在显式同步时允许同场景增加可选的 `participation-read-model/default` 查询副本；原始三个记录仍全部必需，旧场景不自动新增。参与历史仍是权威执行记录，余额、金库和票据由初始化与历史重建核验，资金和票据是同一次提交不可分割的效果。

写入失败或写入进程在 COMMIT 前中断时，已批准意图保留，资金与票据不变。COMMIT 确已发生但客户端丢失响应时，沿用 `WRITE_OUTCOME_UNKNOWN`，应先查询原意图，再按同一标识核对；系统不会自动补发购买。完整性摘要和重放用于检查损坏，不是防数据库管理员篡改的密码学认证。

恢复拒绝缺少或损坏的原始记录、多出的未知记录，不自动修复/删除。批次 10 的已知可选查询记录不替代任何原始记录；副本内容由查询模块独立验证，不参与余额或票权计算。不能把旧 `initial-balances-only` 或 `no-funds-test` 场景转换为参与场景。更改测试配置请使用新场景编号。

## 本机复现

在前端工程目录运行，专用数据库未运行时先按既有说明启动：

```sh
pnpm local:db status
pnpm exec tsx verification/run-local-participation.ts my-participation-rehearsal
pnpm exec tsx scripts/local-participation.ts inspect my-participation-rehearsal
pnpm test:all-local
```

演练脚本必须明确场景编号，使用固定技术清单：Alice 买 2 票、Bob 买 3 票、拒绝一笔、批准后逾期一笔，并重复首笔执行。它会写入本地虚拟状态，内置同意动作仅用于技术测试，不是实际玩家授权界面。相同场景可重放，不自动清空或补充值。

通用命令为 `pnpm exec tsx scripts/local-participation.ts <操作> <场景编号>`。操作支持 initialize、inspect、apply、advance、transaction、balance；除 inspect 外均须从标准输入提供显式 JSON，不提供则失败。该命令固定 environmentId 为 local-participation，scenarioRevision 为 0。完整测试输入及命令构造示例见 [fixtures](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/participation-fixtures.mjs) 和 [独立进程测试](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/postgres/participation.test.mjs)。命令失败只输出安全概述；通过模块错误类型及原场景查询进一步核对。

## 验证与限制

本批 26 项内存测试、20 项真实 PostgreSQL 测试通过，全量 308 项通过。包含并发重试、余额/票额竞争、实际写入子进程中断、真实提交后响应丢失注入、并发关轮、独立进程查询和正常数据库重启恢复；证据见 [批次 09](/Users/hl/workspace/project/11、罗宾汉/output/development-batch-09/README.md)。

仍是小型本地测试运行器：沿用单快照 64 KiB 等输入/节点限制，全历史重放，不承诺生产吞吐量或大规模历史容量。只验证同数据卷的正常数据库重启，不是断电、数据卷丢失或独立备份还原。

`local.participation-recorded` 是由已确认记录重建的本地源事件，不是链日志。批次 10 已增加基于参与历史的独立同步副本、账户票据分页及轮次/交易查询，累计 360 项测试通过，详见[参与查询说明](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/PARTICIPATION-QUERY-README.md)。仍没有链上事件适配、榜单、V8、自动轮次、跨轮历史、随机、结算、奖励或真实支付；这些模块继续按对应规则与权限确认后实施。
