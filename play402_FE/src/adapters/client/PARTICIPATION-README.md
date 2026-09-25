# 参与查询客户端契约（批次 11）

范围：仅对第 10 批现有本地模拟查询结果做浏览器端结构/语义校验和请求隔离。不是 React 状态管理、登录、HTTP API、支付控制器或 V8 页面接入。批次 05 的 marker 示例保持原样。

## 入口与数据

| 入口 | 接收内容 | 核对重点 |
| --- | --- | --- |
| `parseParticipationRoundResult(raw)` | 现有 `round(scope)` 原始 JSON | 场景/轮次/资产、票价与精度、票数与总额、人数/成功笔数、截止状态、同步进度 |
| `parseParticipationPage(raw, { round, asset })` | 现有账户票据分页 JSON + 当前选定轮次/资产 | 账户、轮次/规则、资产 ID/精度对应金额、连续票号范围、顺序/重复、固定快照及分页元数据 |
| `parseParticipationTransactionResult(raw)` | 现有 `transaction(scope, input)` 原始 JSON | 意图、批准金额、状态、回执和票号一致，交易确认与票据同步分开 |
| `parseParticipationRequest(input)` | 本地客户端请求描述 | 场景与账户引用，资源类型，所选交易/轮次/资产或分页参数 |
| `ParticipationResponseGate` | 当前调用专属 ticket + 原始响应 | 新请求取代旧请求、关联响应、翻页保持旧快照、安全查询失败 |

金额和票数是规范十进制整数字符串，内部 BigInt 精确运算；不接受浮点数、指数记法、前导零或隐式转换。单票价格沿用批次 09 已实现的一个完整配置资产单位，不选择真实稳定币或新经济参数。轮次状态依照查询副本的观测时间，副本落后时不会用浏览器时钟擅自改成已截止。

输入先复制为独立、深冻结的普通 JSON：UTF-8 编码后最多 64 KiB，深度最多 16、节点最多 10,000；拒绝访问器、隐藏字段、稀疏数组、自定义迭代属性、循环、非法数字和未知字段。这是内部表示保护，不是业务限额或正式 HTTP 请求体配置。超限应作为本次结果被拒绝，不能显示为零值。

## 请求形状与调用纪律

三个请求共享 `{ kind, requestId, scope, viewer }`。除此之外：

- `kind: 'round'` 没有额外字段；当前实现每个场景只有一个固定轮次。
- `kind: 'transaction'` 带 `{ round, asset, transaction }`。
- `kind: 'entries'` 带 `{ round, asset, sort, pageSize, cursor }`；排序只能为 `source-asc / source-desc`。首次查询 `cursor: null`。
- `round`、`asset` 是完整的已选定引用，例如来自已经校验的当前轮结果，而不是票据行的裸 ID。
- 这些是客户端内部请求描述，不能原封不动传入现有后端方法；后端签名不变。

每个结果位置使用独立 gate；同时显示轮次、票据、交易时分别维护，不能共用一个槽。先 `begin(request)` 捕获 ticket，再发起对应读取，将该调用的完成结果交给 `receive(ticket, raw)`。不要在旧请求完成时去取“最新 ticket”再塞入旧结果。

返回值：

- `accepted`：经过校验且仍属当前调用；附资源类型和冻结值。必须在同一同步处理步骤内消费；若再等待其他异步任务，需要另做当前性检查。
- `ignored`：过时、已消费、取消、已销毁或其他 gate 的 ticket；不读取其响应内容。
- `rejected`：当前响应有问题，不消费当前 ticket，也不猜测任何购买结果。
- `accepted-error`：已校验的当前查询错误，仅暴露安全码及请求 ID，原消息/堆栈不向外传。
- `accepted-transport-error`：本次读取未取得可验证结果，不表示交易失败、已退款或未扣款。

`begin` 中有效的新请求会替代旧请求，即便重复使用 requestId 或切走再切回；无效新请求不会破坏当前请求。离开页面、断开账户或切换身份而不开始新请求时，调用 `invalidate()`；只取消指定当前请求用 `cancel(ticket)`；不可复用的槽用 `dispose()`。这些不会中止网络调用，也不会自动清空已显示内容——页面层仍需在身份切换时同步清理旧账户内容。当前没有实现页面层。

后续翻页用 `begin(nextRequest, previousAcceptedPage)`；只允许重读前页自身游标或其 nextCursor。响应必须保持完全相同的快照、观测进度、总数和目标位置；跨页票号不能重叠/逆序，上一页事件和交易不能重复；重读同页时条目和 nextCursor 必须完全一致。这里只保留前一页证据，不是整段历史或全局缓存校验器。

## 必须保留的边界

1. **原始 round / transaction 结果没有查询 requestId 回显。** 本批不增加后端 envelope。它们依靠调用闭包捕获的 ticket 关联异步尝试，并核对可用身份。交易内部 requestId 是购买意图 ID，不是查询 ID。客户端无法识别调用方主动把旧结果错误配给新 ticket；未来网络协议/会话设计应另行确认。
2. **原始票据页没有独立的轮次/资产定义字段。** 非空行可以核对轮次、规则、资产 ID 和金额/精度；空页只能核对场景和查询元数据，不能单独证明选定轮次和资产定义，资产 symbol 也不是行上证据。不据此宣称身份认证或资产真实性已验证。
3. **本地查询账户过滤不是登录或权限。** 摘要与事件 ID 只校验格式，不在浏览器重算或认证服务端历史。资金真值仍在已验证的本地源记录中；不接收链上交易伪装。
4. 查询失败与购买失败分开。保留已有 9 种 query error code；未知错误不能凭自带 code 获得信任。本次 PostgreSQL 混合 ESM/CJS 测试中，游标失效异常由现有模块私有注册表包装成 `INTERNAL_ERROR`，客户端接受其安全降级；原生 `CURSOR_UNAVAILABLE` 也有测试。没有更改后端错误映射或定义 HTTP 状态。
5. 固定分页缓存仍仅属于创建它的查询实例；失效不会自动刷新、同步或重试购买。查询结果可能随源更新而落后，客户端不隐式轮询、写库、推进时钟或运行交易。
6. 仅验证 ES2022 浏览器构建目标及无 Node 全局的隔离 JavaScript 执行（需要 TextEncoder、BigInt、Object.hasOwn 等）。不是实际浏览器兼容矩阵、DOM/React 集成、V8 点击测试或生产 Next.js 构建。

## 验证与复查

本批 54 项测试：16 契约、20 请求隔离、6 复核反例、4 浏览器目标构建/隔离执行、8 PostgreSQL 实际结果兼容测试。后者只在随机技术测试场景生成虚拟数据，读取及客户端处理前后核对全部数据库快照不变；未改表、迁移、权限和依赖。

在前端工程目录运行：

```sh
node_modules/.bin/tsx --test tests/client-participation-*.test.mjs tests/postgres/participation-client.test.mjs
pnpm test:all-local
node_modules/.bin/tsc --noEmit --incremental false
node_modules/.bin/tsx verification/check-participation-client.ts batch10-recovery
```

最后一条只读核对显式已存在的场景；不补数据、不初始化、不同步、不恢复/清空。分页缓存仅在本次进程内生成并主动释放。没有对应原场景时直接报错。

证据见[批次 11 报告](/Users/hl/workspace/project/11、罗宾汉/output/development-batch-11/README.md)。现有参与查询约定见[第 10 批模块说明](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/adapters/mock/PARTICIPATION-QUERY-README.md)。下一步接入 V8、会话/权限或公开服务前，按用户确认规则先明确入口及相关交互。
