# 本地状态、虚拟时钟与无资金事件投影

开发批次 03，2026-09-06。承接[批次 02 的交易日志与事件接收说明](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/README.md)，本目录新增的是同步、内存、无资金的参考组件，未接入页面或公开接口。

## 组件职责

| 文件 | 职责 | 明确不做什么 |
| --- | --- | --- |
| [snapshot-store.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/snapshot-store.ts) | 快照接口、作用域键、版本比较写入、校验及内存参考适配器 | 不读写磁盘，不定义正式 SQL 表，不承诺数据库事务 |
| [virtual-clock.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/virtual-clock.ts) | 显式初始化、读取已存时间、只向前快进、保留命令历史；按显式时间窗口生成预算周期标识 | 不读取真实时钟，不创建轮次，不计算/刷新奖励预算，不提供权限控制 |
| [block-archive.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/block-archive.ts) | 验证封口区块、父子连续性和事件归属；并存不同分支 | 不根据高度自动选主链，不提供真实链完整性或最终性证明 |
| [marker-projection.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/marker-projection.ts) | 按指定头部重建标记查询结果，把数据/进度/审查历史一起保存 | 不处理资金、票据、随机数、奖励、任务或退款 |

所有源区块和事件保留 `sourceKind: local-mock`、`executionKind: no-funds-test`。唯一投影处理器为 `test.marker-recorded`，版本 1，载荷仅 `{ marker: string }`；未知事件或版本必须报错，不跳过后推进游标。

## 写入和重试约定

- 快照按环境、场景及修订、命名空间和记录标识隔离。首次写入要求 `expectedRevision: null`，产生版本 0；后续写入必须匹配当前版本，再加 1。过期写入被拒绝。
- 快照值、查询结果和历史经过复制与冻结，调用者不能经返回对象改动内部状态。校验和绑定键、版本和值摘要；存储读取错误不转成“记录不存在”。
- `interruptNextCommit()` 仅模拟提交前抛错，整个旧快照保持不变；不模拟进程被杀、磁盘故障、数据库半提交或提交成功后的响应丢失。
- 时钟每次快进带当前上下文、虚拟操作人和原因。相同命令标识、相同参数重试返回最新状态，不再次快进；改参数则冲突。重新构造时钟对象必须读取已存状态，不能自动初始化为零。
- 投影命令的相同请求重试也返回最新状态，不退回该请求的历史头部。数据、已处理事件标识、游标和分支审查记录在同一快照中比较版本提交。

这些规则是内部测试组件契约，不是已批准的公开 API、正式数据库模型、鉴权方案或经济规则。`SnapshotStore` 为同步参考接口；未来异步数据库适配及多记录事务仍需单独设计和验证。

## 源事件、重放与恢复

区块存档只接收完整封口的技术样例：父区块已存在、高度严格递增、事件与区块身份一致。重复封口保持原值，内容冲突拒绝。`completeness: sealed` 是可信输入方的断言，不是从外部网络验证出的证明。

投影由调用方明确提供目标头部。实现计算共同祖先及脱离/接入分支，但为了小样例可核对，**每次从配置锚点完整重建**，不是增量执行账本回滚。旧分支源事件仍保留；重建另一投影标识不改原投影或其他快照。

读取投影快照时，除通用校验和外，还逐条核对历史分支切换、请求及版本，并验证每个历史头部都能被当前处理器重放，再重新计算当前数据和游标。不能用一个格式正确、校验和一致的错误查询结果冒充恢复成功。

`checkpoints(scope)` 只返回该作用域内存快照；由调用方序列化后，可构造一个全新的内存存储实例。时钟验证时间及修订历史；投影必须另行提供完整源区块存档。**没有实现源存档的文件备份、自动启动恢复或数据库持久化。**

这里只演示可信最新状态在新实例中的重新打开，保留原修订；不提供用户回滚旧备份或重置场景操作。正式回滚/重置应按已有设计创建新的 `scenarioRevision` 并校验权限，不能复用旧身份让旧命令重新生效。校验和不证明来源可信、最新性或防恶意修改。

## 时间与容量边界

`budgetPeriodAt` 要求显式提供 `scheduleId`、`anchorMs`、`durationMs`。周期身份不包含轮次标识；在同一时间窗口内快进不会产生新周期，只有跨过窗口边界才改变。测试中的一天长度仅验证窗口隔离，不授权具体奖励额度或并行轮次规则。

毫秒使用非负安全整数，周期边界计算使用 BigInt，超出安全范围拒绝。快照值继续采用现有 JSON 技术上限（64 KiB、深度 16、10,000 节点）；达到上限时报错并保留旧状态，不静默截断历史。分层摘要避免封装字段挤占有效载荷上限。全历史重算及内存保留只面向小规模测试输入，不代表容量、长期运行或生产性能验收。

## 测试入口

- [快照测试](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/mock-snapshot-store.test.mjs)：版本竞争、中断、隔离、重新打开、损坏与大小边界。
- [时钟测试](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/mock-virtual-clock.test.mjs)：快进重试、过期上下文、历史校验和独立预算周期。
- [源区块测试](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/mock-block-archive.test.mjs)：祖先缺失、分支并存、封口一致性与输入边界。
- [投影测试](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/mock-marker-projection.test.mjs)：原子进度、分支重建、历史恢复校验和交错写入。

完整结果与未验收范围见[批次 03 报告](/Users/hl/workspace/project/11、罗宾汉/output/development-batch-03/README.md)。
