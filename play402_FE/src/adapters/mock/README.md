# 无资金 Mock 交易与事件基础模块（批次 02）

WP03 / WP07 的内部参考实现，仅供本地组件测试。当前没有装配到 V8、API、Keeper 或 Indexer，没有安装数据库，也没有执行支付或部署。

## 模块与调用边界

| 模块 | 当前作用 | 不代表什么 |
| --- | --- | --- |
| values.ts | 规范化 JSON、不可变快照、参数摘要、严格数组与模拟引用校验 | 摘要不是签名、批准凭据或访问权限 |
| MemoryIntentJournal | 单个场景中的意图注册、幂等冲突、状态观察和只读历史 | 不执行 actionType，不扣款、不计票、不持久化、不提供多进程锁 |
| MemoryEventInbox | 事件封装、分支身份、去重、区块内部一致性和批次原子接收 | 不是链完整性校验、规范分支选择、投影、数据库或资金对账 |

仅依赖第一批基础模块和 Node 内置 crypto；不读环境变量、系统时间、浏览器存储、文件、钱包或网络。时间由测试显式提供，所有回执/事件标记 executionKind=no-funds-test。不得把此处 confirmed 当作实际收款成功。

## 1. 意图与幂等

`new MemoryIntentJournal(scope)` 绑定一个经过校验的 local-mock 场景身份，不包含易变的 clockRevision。`register(currentContext, request)` 校验请求和当前上下文，返回 created 及不可变 transaction。

- request 包含 context、actor、requestId、actionType、ruleVersion、parameters 和 createdAtMs；不接受调用方提交 parametersDigest、executionKind 或自报成功。
- 唯一范围是环境/场景/修订 + 账户 + 动作 + requestId；参数摘要包含规则版本和规范化参数摘要。同编号改参数或规则返回 IDEMPOTENCY_CONFLICT。
- 相同请求返回原记录的最新状态，不重新创建。createdAtMs 和 clockRevision 不改变幂等身份；但每次注册仍须通过当前上下文检查。新请求编号允许合法的再次操作。
- 模拟交易 ID 从身份键确定性派生，不使用真实链 hash、随机钱包或系统当前时间。
- 内部 Map 是进程内私有字段；不暴露可修改集合。返回值及嵌套参数、引用和历史均为不可变快照。

currentContext 必须由未来服务端从可信状态取得；这两个参数若都来自浏览器，校验本身不会提供鉴权。actor 也需要真实会话绑定。created=true 仅表示日志中新建了意图，不能据此直接执行尚未批准的资金动作。

## 2. 状态观察

`observe()` 接受可信模拟执行源提供的观察，包含 eventId、transaction、expectedVersion、observedAtMs、type，以及对应原因或回执。它不是供用户自行申报交易成功的接口。

| 观察类型 | 允许的前置状态 | 附加依据 |
| --- | --- | --- |
| submitted | awaiting-confirmation | 只记录提交事实，不增加票数 |
| rejected | awaiting-confirmation | reasonCode；不产生执行回执 |
| unknown | submitted、unknown | reasonCode；不自动判失败或重提 |
| confirmed / failed | submitted、unknown | 同一模拟交易、对应 outcome、明确区块引用的无资金回执 |
| retracted | confirmed、failed | 必须指向当前 receiptId；当前有效回执移除，旧回执保留在历史中 |

- 同 eventId 和完全相同观察重复到达返回最新状态，即使该观察属于早期版本也不倒退状态；同 eventId 改内容返回 EVENT_CONFLICT。
- 新观察的 expectedVersion 必须匹配，时间不得早于上次观察；校验全部完成后才替换记录。
- 已确认/失败不接受第二个不同编号的成功结果。retracted 不自动重新提交、重抽、退款或认定新结果；后续恢复须接完整分支与执行账本机制。
- 被替换交易、nonce/Gas、真实链重新纳入区块等未实现，不把这些状态硬套到本地无资金动作上。
- 将 request 和 history 序列化后可在新的内存实例重放；这是数据重放测试，不是进程崩溃后的可靠持久恢复。

## 3. 事件接收

源事件需要明确场景、交易、blockNumber、blockHash、parentHash、transactionIndex、logIndex、eventType、payloadVersion、ruleVersion 和 payload。blockNumber 使用整数字符串；logIndex 定义为区块全局日志位置。

- eventId 由场景 + blockHash + logIndex 生成。输入不得自带 eventId；保存后的带 ID 对象不是本方法的原始输入格式，未来持久恢复适配器需按契约验证或重建来源封装，不能直接强制类型转换。
- 同区块日志位置内容不一致时拒绝，不把不同交易放进同一日志槽位；同一区块的高度、父引用、交易索引/身份及日志顺序须一致。
- 同高度不同 blockHash 的记录分别保留。没有选定 canonical head，也没有检查整个父子链、完整区块、最终性或回滚投影。
- ingestMany 先在副本中校验整批，任何错误都不提交该批新增记录。它只保证单个同步内存调用的完整性，不是数据库事务。
- eventsForBlock 只列出已收到的某分支日志，按 logIndex 排序；空列表表示当前内存中没有该区块的记录，不表示真实服务或数据库可用。

本实现为小规模参考组件，按区块检查其他事件使用内存扫描；不声明生产吞吐量、无限数据量或长期保留能力。未来持久层须提供唯一约束、索引、事务、完整游标和故障恢复。

## 4. 参数格式与保护

canonical-json-v1 采用固定键排序，保留数组顺序和字符串/数字差异；数字仅允许安全整数，金额按第一批规范使用字符串。浮点、BigInt、undefined、非普通对象、稀疏数组、访问器、循环和自定义数组遍历入口均拒绝；不执行 toJSON。共享但不循环的对象可按值复制。

技术上限：单个 payload 规范化后不超过 65,536 UTF-8 字节、深度 16、节点 10,000；单数组/批次最多 10,000 项。累计字节边读取边检查，不在构建巨量结果后才报错。它们不是票数、钱包或业务金额限额。任意 JavaScript Proxy 不是安全沙箱支持范围；未来网络入口只应解码受大小限制的 JSON，再做领域与身份检查。

参数与事件比较使用已验证 payload 的摘要，再绑定规则/封装字段；封装元信息不挤占 payload 的大小或深度额度，因此达到边界的有效输入仍能重复提交。

## 5. 验证与后续

在 play402_FE 使用现有工具，无需钱包或数据库：

```sh
node_modules/.bin/tsx --test tests/mock-*.test.mjs
node_modules/.bin/tsx --test tests/*.test.mjs
node_modules/.bin/tsc --noEmit --incremental false
node_modules/.bin/eslint src/modules/foundation src/adapters/mock tests/foundation-*.test.mjs tests/mock-*.mjs --max-warnings 0
```

批次 02 新增 33 项测试；总回归 92 项通过。状态矩阵测试含 42 种组合断言，不额外算作 42 项独立测试。全项目旧 eslint 问题仍单列，不改变规则掩盖问题。

下一步推进 WP04 的事件投影、游标、虚拟时钟及存储恢复接口。数据库安装/迁移、进程装配、入口和权限方案须在实际实施前明确。旧 V8、原始资料与其他场景仍须保留；完整支付、奖励和真实链验证仍未开始。
