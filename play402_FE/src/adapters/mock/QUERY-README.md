# 内部模拟查询：固定快照分页

批次 04，2026-09-07。用户已确认：翻页保持首次查询的数据快照，刷新后才获取最新数据；本批只实现内部模拟查询及测试，不接公开接口、V8 或数据库。

## 组件与责任

| 文件 | 已实现 | 不属于本批 |
| --- | --- | --- |
| [marker-query.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/marker-query.ts) | 内存查询快照、稳定分页、查询条件绑定、显式缓存释放 | 公开 HTTP 接口、数据库查询、账户鉴权、真实票据/奖励查询 |
| [query-errors.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/query-errors.ts) | 安全错误类别、固定提示、请求关联标识 | HTTP 状态码、权限策略、日志系统或最终页面文案 |

`MemoryMarkerQuery` 读取第三批 `MarkerProjection` 的测试标记。调用方注入可信投影读取器、固定场景身份、显式技术限额和虚拟时间读取函数。不读取系统时间，不写源区块、投影快照、业务账本或旧 V8 存储；仅维护自身查询缓存。

## 调用与分页约定

构造参数中的 `maxSnapshots` 和 `maxPageSize` 都必须显式传入正安全整数；每次查询的 `pageSize` 也必须显式指定且不超过限额。测试中的数值只用于边界验证，不是产品默认页大小、购票限额或正式服务器容量。

`read(currentScope, request)` 中的 `currentScope` 必须由未来可信运行时取得，不能从同一请求复制。请求字段包含 `requestId`、`scope`、`viewer`、`filter`、`sort`、`pageSize`、`cursor`：

- `cursor: null` 表示新查询/刷新，会重新读取源投影，并创建新的查询快照。
- 响应的 `page.cursor` 可重读当前页，`page.nextCursor` 用于下一页；末页为 `null`。重复读取返回同一批内容和同一个后续游标，仅请求关联标识随请求变化。
- 游标由随机标识引用本实例缓存，不包含账户、筛选或可自行修改的页码。它绑定场景及修订、虚拟查看者、筛选、排序、页大小与特定快照。
- 场景变化或条件不匹配时拒绝复用；未知、已释放或来自另一实例的游标明确失败，不能自动按新数据续页。
- `requestId` 只用于关联本次读取/错误，不是查询快照身份，也不自动去重新查询。重试原页必须使用返回的 `page.cursor`。

测试筛选只支持 `marker` 与 `blockHash` 的精确匹配，`null` 表示不筛选；排序只支持已验证事件顺序的 `source-asc` / `source-desc`。这不是玩家榜排序、并列规则或公开业务筛选的决定。

`viewer` 的绑定仅验证游标不可换账户复用；测试标记没有账户所有权字段，**不能据此宣称“我的票据”、私有记录过滤或用户鉴权已经完成**。随机游标不是登录凭据，也不是授权证明。

## 快照状态与生命周期

每页保留相同 `snapshotId`、投影版本、区块游标、`observedAtMs`、`consistency: fixed-snapshot` 和 `freshness: not-rechecked`。读取时间由注入的虚拟时钟提供；继续翻页不会读取新时间或源投影。

新增记录、源分支切换或源暂时不可用，都不会改写已捕获的页面。旧快照只是当时查询结果，不证明当前规范分支、资金权益或最新状态；刷新开启新查询，重新验证源投影和采集时间。数据损坏、未初始化和读取失败不能包装成空列表。

缓存不会自动淘汰或到期：达到显式容量后拒绝新查询，既有快照仍可继续读。`release(currentScope, request)` 要求非空当前页或后续页游标及相同查询条件，仅释放匹配快照及其游标；不删除原件、投影、业务记录或其他查询。请求释放不存在的游标会报错。

销毁实例/结束进程会丢失查询缓存；重启后旧游标不可用。本批没有持久化缓存、TTL、跨进程共享、自动回收或生产容量策略；未来公开服务接入前另行设计。限额为每实例快照数量和每页条数，状态仍受既有 JSON 64 KiB、深度 16、10,000 节点技术限制；不是全系统内存预算或性能验收。

## 错误与来源校验

| 类别 | 含义 |
| --- | --- |
| `INVALID_INPUT` | 输入结构、页大小或标识格式不合法 |
| `CONTEXT_MISMATCH` | 场景、环境或修订不匹配 |
| `QUERY_MISMATCH` | 游标与查看者、过滤、排序或页大小不匹配 |
| `CURSOR_UNAVAILABLE` | 快照/游标未知或已释放，需要显式新查询 |
| `SOURCE_NOT_READY` | 投影还没有初始化 |
| `SOURCE_UNAVAILABLE` | 源读取抛出异常；不返回假空列表 |
| `SOURCE_INVALID` | 源表示或观察时间校验不通过 |
| `QUERY_CAPACITY_EXCEEDED` | 新查询会超过显式缓存限额 |
| `INTERNAL_ERROR` | 无法识别的异常，返回通用安全提示 |

`queryFailure` 返回不可变错误对象，只使用固定提示和已验证的 `requestId`；无效关联标识返回 `null`，不复制异常原文、堆栈或任意对象提供的错误类别。已知查询错误记录原始类别；基础输入/上下文错误仅接受有限的安全映射，兼容当前测试加载器产生的不同模块实例。这种映射不作鉴权或业务授权判断。

查询层复制并检查源表示的结构、版本、场景、游标、审查长度和事件标识一致性。完整源历史与分支验证仍由可信 `MarkerProjection.read()` 负责，不能用任意客户端对象替换它。

## 证据

- [分页与查询测试](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/mock-marker-query.test.mjs)：23 项。
- [错误处理测试](/Users/hl/workspace/project/11、罗宾汉/play402_FE/tests/mock-query-errors.test.mjs)：6 项。
- [本批开发报告](/Users/hl/workspace/project/11、罗宾汉/output/development-batch-04/README.md)：包含完整回归、静态检查和未验收范围。
