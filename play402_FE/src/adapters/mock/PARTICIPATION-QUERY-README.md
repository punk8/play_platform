# 本地参与同步与查询（开发批次 10）

本批把第 09 批的已保存参与历史接入独立、可重建的查询副本。仅限受信任本机测试，不提供公开 HTTP、玩家登录、真实钱包、V8 页面或自动后台任务，不新增付款行为。

## 数据与同步边界

原始三个记录仍为 `asset-genesis/initial`、`clock/default`、`participation/default`。显式同步才在同一场景新增可选的 `participation-read-model/default`；不增加 SQL 表或迁移，不自动给旧场景加记录。

[StoredParticipationReadModel](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/participation-read-model.ts) 先使用既有参与账本校验源历史，再从指定历史位置完整重建轮次汇总、交易状态和成功票据：

- 同步位置包含参与日志修订及虚拟时钟修订。只推进时钟或确认状态变化也会使旧副本落后，不只追踪成功事件数量。
- 参与票据保留本地事件、交易、账户、资产、轮次和规则引用，包含首末票号、票数、金额及记录时间。拒绝和失败不进入成功票据。
- 汇总金额是有效参与额，**不是 65% 大奖或任何已结算奖励**；参与人数是不同虚拟账户数，不是经主体核验的合格人数，也不决定榜单排名。
- 副本数据、同步位置及检查点历史在同一快照、同一 PostgreSQL 事务内写入。与购买共用场景锁，不能读到半次购买或部分副本。
- 同一源位置重复同步是 no-op，不增加副本修订。源变更后再次同步到最新已验证位置；不会回退到某个旧请求的历史结果。
- 读取时重放验证保存的检查点及副本内容；不能用合法校验和包装错误金额、归属或未来进度。缺失原始记录和多出的未知记录均拒绝，不自动修复/删除。

重建是从原始历史计算查询数据，不重新执行购买。本地测试用不含查询副本的原始测试记录，在新内存实例重建出同样的查询结果；运行中的数据库没有提供删除、强制覆盖损坏副本或重置场景命令。现存损坏证据会保留并明确报错。

## 持久化接口

[PersistentParticipationReadRuntime](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/participation-read-runtime.ts) 使用已有 PgScenarioStore：

| 接口 | 行为 |
| --- | --- |
| sync(scope) | 显式创建/更新查询副本，返回 applied 和完整 view；不创建原始场景，不调用扣款、授权、关轮或其他资金操作 |
| inspect(scope) | 查询完整内部副本及当前同步进度；原始场景存在但未同步时返回 null，原始场景不存在或数据异常时失败 |
| round(scope) | 返回副本中的轮次汇总、检查点和新鲜度；未同步返回 SOURCE_NOT_READY |
| transaction(scope, {viewer, transaction}) | 从原始日志读取该测试账户的最新交易状态，另附票据是否同步；找不到或归属不符返回 NOT_FOUND |
| entries(scope, limits) | 创建一个账户票据固定快照查询实例；不进行同步或购买 |

副本 `freshness.state` 为 current/behind，表示**本次读取**对比源日志和时钟修订的结果，不承诺随后一直最新。旧副本的轮次状态及总量保持原样并标记 behind，不用新的截止状态包装旧数据。

交易状态与票据同步分开：交易已 confirmed 但还未进入副本时，`recordSync.state = not-synced`；进入副本后为 synced；非成功交易为 not-applicable。交易查询使用一次一致读取中的源记录和副本，不把同步失败解释为付款失败。

`viewer` 只用于严格过滤指定虚拟账户及绑定查询身份，**不代表登录或鉴权**。本机 inspect 是受信任的全场景检查入口，不能直接开放给玩家。查询副本不可用于授权扣款、判定可支配余额或发放奖励。

## 固定快照分页

[MemoryParticipationQuery](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/participation-query.ts) 沿用已确认的分页语义：

```ts
const query = readRuntime.entries(scope, { maxSnapshots: 4, maxPageSize: 20 });
const request = {
  requestId: 'read-one',
  scope,
  viewer: virtualAccount(scope, 'alice'),
  sort: 'source-asc',
  pageSize: 10,
  cursor: null,
};
const first = await query.read(scope, request);
if (first.page.nextCursor) {
  const next = await query.read(scope, { ...request, cursor: first.page.nextCursor });
}
query.release(scope, { ...request, cursor: first.page.cursor });
```

示例中的容量和页大小是技术示例，不是产品默认值；构造限额及每次页大小都必须显式给出。可信 scope 应来自运行时，不从同一外部请求复制。

- cursor 为 null 时从已验证的持久副本新建快照；刷新**只读副本，不自动同步**。
- 只返回 viewer 对应账户的成功票据；注册账户无票可返回空列表，未知账户不能伪装为空。
- 排序只支持 source-asc/source-desc，即有效参与记录的正/逆序，不是玩家榜的产品排序。
- 游标绑定场景、修订、账户、排序、页大小和快照；切换条件不能复用。每页总数和内容固定，新增购买或后续同步不改变旧页。
- `snapshot.checkpoint` 是副本所覆盖的源位置与虚拟时间；`syncAtCapture` 保存首次读取时的同步比较；所有页标记 `freshness: not-rechecked`。翻页不重查源，旧页不能代表当前权益。
- 新查询在源离线/未初始化/损坏时明确失败；已缓存的历史页仍可读取，不伪装成最新页。
- 缓存无自动到期或淘汰；达到显式上限拒绝新查询（也检查并发读取），完成后显式释放。释放只删对应内存查询缓存，不动原始记录或数据库副本。
- 查询实例重建/进程结束会丢失游标。重启后需明确刷新，不以旧游标偷偷续接新数据；副本在 PostgreSQL 中的恢复不等于分页缓存也持久化。

源读取器只接受本模块实际验证并创建的不可变 view，内部使用对象来源标记，不能传入任意 JSON 或把反序列化对象冒充可信副本。这个约束不是网络响应协议；将来接公开 API/客户端时需另做响应解析及身份设计。

## 本机运行与演练

在前端工程目录，先确保既有专用数据库运行：

```sh
pnpm local:db status
pnpm exec tsx verification/run-local-participation-query.ts prepare my-query-rehearsal
pnpm exec tsx scripts/local-participation-read.ts round my-query-rehearsal
pnpm exec tsx scripts/local-participation-read.ts inspect my-query-rehearsal
pnpm exec tsx scripts/local-participation-read.ts sync my-query-rehearsal
pnpm test:all-local
```

prepare 必须明确新场景编号，使用批次 09 的显式技术清单：Alice 购买 2、1、1 票，Bob 购买 3 票，模拟同意金额在脚本中逐笔给出；其中同意不是玩家授权 UI。演练检查同步延迟、翻页/刷新差异、关轮和原始记录不变。已有场景只核对完整预期状态，不自动补齐、覆盖或重置中断场景。

命令入口仅支持 sync、inspect、round、transaction；transaction 从标准输入读取显式 `{viewer, transaction}` JSON。环境固定为 local-participation，场景修订为 0。分页需要同一运行时实例，因此不把临时进程游标包装成可跨进程的命令接口。

## 验证与限制

本批新增 34 项内存/查询/会话边界测试、18 项真实 PostgreSQL 测试，全量 360 项通过。包含并发同步和购买、SQL 失败、真实 SQL 后 COMMIT 前终止写入子进程、真实 COMMIT 后客户端响应丢失注入、重连及正常数据库重启。证据见[批次 10](/Users/hl/workspace/project/11、罗宾汉/output/development-batch-10/README.md)。

仅支持一个场景一个固定轮次；仍使用单快照 64 KiB、深度及节点限制，全历史重建和历史检查点复核只面向小测试。容量超限拒绝保存，未验证生产性能。没有独立备份/数据卷丢失恢复、自动同步调度、链重组参与适配、公开 API、玩家权限、V8、榜单、奖励、合约或部署；不把旧 marker 的区块同步测试声称为真实参与链上索引验收。
