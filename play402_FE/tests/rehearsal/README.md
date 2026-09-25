# 无资金本地联调演练

批次 06：将已有内部组件串成 10 条固定、可重复的演练。只记录 `test.record-marker` / `test.marker-recorded` 技术标记，不是购票、支付、派奖或实际玩家数据。

## 职责

| 文件 | 作用 |
| --- | --- |
| [harness.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/rehearsal/harness.ts) | 为每个场景创建独立时钟、记录、事件、源区块、投影、查询和响应隔离组件；提供跨模块关联断言及新实例重开工具 |
| [scenarios.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/rehearsal/scenarios.ts) | 10 个固定输入场景，逐项断言实际状态；不在导入时执行演练 |
| [runner.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/rehearsal/runner.ts) | 执行可信同步用例，汇总通过/失败和有限标量证据；拒绝空目录、重复编号与无效结果，不写文件 |
| [local-rehearsal.test.mjs](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/local-rehearsal.test.mjs) | 10 个联调场景及 10 个目录、报告、关联校验与隔离测试 |
| [run-local-rehearsal.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/verification/run-local-rehearsal.ts) | 显式运行入口，输出 JSON；全部通过退出 0，报告有失败退出 1 |

调用链为：虚拟时钟提供上下文和时间，交易日志登记意图与回执，事件与源区块保留证据，投影生成标记列表，查询固定快照，客户端组件判定响应是否仍属当前请求。全部在一个本地进程内调用，没有 HTTP、后台进程或真实页面。

## 复现

使用项目现有依赖，不安装或升级：

```sh
cd '/Users/hl/workspace/project/11、罗宾汉/play402_FE'
node_modules/.bin/tsx verification/run-local-rehearsal.ts
node_modules/.bin/tsx --test tests/local-rehearsal.test.mjs
node_modules/.bin/tsx --test tests/*.test.mjs
node_modules/.bin/tsc --noEmit --incremental false
```

演练脚本只向标准输出打印结果。每次创建全新内存实例，不沿用上次的运行数据，不读取凭据、环境配置、网络或磁盘快照。查询内部使用随机游标；报告不包含这些游标及快照随机编号，因此相同场景的断言摘要可以逐字比较。报告相同不表示所有运行时标识相同。

运行器只面向代码中定义的可信同步测试，不是用户脚本执行器或通用日志脱敏器。断言失败只报告 `CHECK_FAILED`，无效证据报告 `EVIDENCE_INVALID`；不会复制异常消息或堆栈。标量事实本身仍须由测试作者保证不含敏感数据。需要定位失败断言时运行单元测试，测试文件会直接执行对应场景并提供位置。

## 固定输入和边界

- 模式固定 `local-mock` / `no-funds-test`；虚拟账户 alice、bob；规则标识 `technical-v1` 只是测试标签，不是已批准的经济规则。
- 初始时间 1000 毫秒、每页 2 条、最多 4 条/页及缓存 32 个快照均为小样本测试输入，不是产品默认值或容量承诺。
- 每个成功标记对应实际登记的同一交易引用；额外断言事件载荷、规则和历史确认回执的区块信息一致。基础事件/归档组件本身不负责证明这些跨日志关系。
- 模拟确认、故障、源分支选择及回执撤销由场景显式驱动；不自动根据经过时间判定成功/失败、不自动重发，不实现共识或业务补偿。
- `reopenHarness` 把调用方持有的可信当前检查点、历史意图/观察与源区块通过 JSON 往返放入**新内存实例**。历史登记使用原上下文，只是回放，不是向原实例重新提交执行。旧实例不变，旧查询游标不转移。
- 源事件回放移除派生 `eventId` 后由原校验器重建。原分支和已撤销回执仍保留；缺少历史源时不接受投影恢复。
- 这不是磁盘持久化、数据库事务、进程崩溃恢复、备份认证或任意旧快照安全回滚。测试辅助步骤没有跨存储原子性保证，不可直接当服务装配代码使用。
- 响应隔离结果在同一个同步处理步骤中消费；没有选择 UI 的清空、保留旧数据、加载或重试体验。标记列表无账户资产含义，viewer 绑定不等于私有记录权限。
- 没有公开 API、React/V8 接入、钱包、资金、合约、测试网或真实业务 T01–T18 的验收。

本批完成结果、审查说明和历史问题见[批次 06 报告](/Users/hl/workspace/project/11、罗宾汉/output/development-batch-06/README.md)。
