# 项目专用 PostgreSQL：无资金基础状态持久化

批次 07，2026-09-07。用户已确认落实本地 PostgreSQL、安装数据库访问依赖及建立项目专用运行环境。这里是单机技术模拟控制器，不是公开服务、业务账本或 V8 数据接口。

## 已实现的范围

| 文件 | 职责 |
| --- | --- |
| [config.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/config.ts) | 限定本机、固定项目数据库/角色/端口，读取受保护的本地凭据；不接受任意连接 URL |
| [schema.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/schema.ts) / [迁移](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/migrations/0001_local_snapshots.sql) | Drizzle 类型映射和版本化 SQL；按场景、命名空间、记录编号保存不可混用的快照 |
| [migrate.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/migrate.ts) | 显式执行迁移；记录并核对迁移摘要，不自动覆盖已有结构，不提供清库或回退命令 |
| [scoped-session.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/scoped-session.ts) | 将旧同步组件限制在一次事务工作区内；拒绝跨场景访问及关闭后的操作 |
| [scenario-store.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/scenario-store.ts) | 异步 PostgreSQL 事务、场景级写入串行化、版本比较、整批保存与安全错误 |
| [marker-state.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/marker-state.ts) | 从快照重建时钟、交易日志、封口源区块、事件和标记投影，核对关联及历史 |
| [marker-runtime.ts](/Users/hl/workspace/project/11、罗宾汉/play402_FE/src/server/local-pg/marker-runtime.ts) | 显式初始化、登记、观察、归档、时钟推进、投影同步及查询当前基础状态 |

数据表为 `play402_local_v1.snapshots` 和迁移记录表；这是无资金基础记录的第一版存储，不是最终购票、奖励、退款或身份关联表。旧同步 `SnapshotStore` 接口和前六批代码没有被改写。

## 写入与恢复规则

1. 可信本地调用方给出场景范围，数据库事务先取得该场景的事务锁，连首次创建也受保护。
2. 一次性读取该场景快照，校验摘要和键、版本，重建相关内部组件。
3. 在同步、限定场景的工作区中处理操作；任何异步回调都不作为受支持的工作区用法。
4. 复制待保存批次后立即关闭工作区，再进行异步 SQL 写入。保留旧工作区引用也不能继续修改。
5. 按原版本比较后，在同一事务提交所有变化；失败不留下部分写入。读取是单条查询的已提交快照，不把存储异常伪装为空数据。

数据库使用 Drizzle 的事务和参数绑定，场景写入采用 PostgreSQL 事务级咨询锁；锁碰撞最多导致额外串行，不合并数据身份。[Drizzle 事务](https://orm.drizzle.team/docs/transactions)、[参数绑定](https://orm.drizzle.team/docs/sql)、[PostgreSQL 锁说明](https://www.postgresql.org/docs/18/explicit-locking.html)。

调用操作仍保留原有幂等标识。若实际提交成功、但程序没有收到响应，返回 `WRITE_OUTCOME_UNKNOWN`，不能承诺“已回滚”，也不自动重复执行；应读取原场景和原操作确认。内部数据库错误不复制 SQL、参数或驱动堆栈。

重建时不信任已保存的最终交易状态：从原意图与观察逐条重放，校验上下文时间、回执和源事件。源区块保留离开当前分支的历史；查询投影必须能由完整源历史重算。缺失、损坏或不一致时报错，不自动清空或初始化。

每个快照继续受原有 JSON 64 KiB 等限制；每个场景最多读取/保存 1000 条记录，超过上限明确失败。当前每次操作重建整个小场景，不是长期大规模服务的性能方案。没有删除、用户回滚旧备份或重置场景接口。

## 使用与验收

完整启动、凭据、存储位置和停止说明见[本地数据库操作说明](/Users/hl/workspace/project/11、罗宾汉/play402_FE/infra/local-pg/README.md)。

```sh
cd '/Users/hl/workspace/project/11、罗宾汉/play402_FE'
pnpm local:db up
pnpm local:marker seed my-local-check
pnpm local:marker inspect my-local-check
pnpm local:marker advance my-local-check
pnpm test:all-local
```

`seed` 使用固定无资金标记和操作编号，可重复运行；`advance` 将该示例时钟推进到 2000 毫秒，可重复验证不二次推进。`inspect` 只读，不自动创建场景。演示运行入口只显示固定摘要，不打印账户凭据或任意 SQL 错误。

普通回归 `pnpm test` 不依赖数据库；显式数据库套件 `pnpm test:postgres` 必须连接真实本地 PostgreSQL，缺环境会失败，不跳过或替换成内存数据库。数据库测试使用唯一场景编号、保留小规模测试数据；临时故障触发器在测试后移除。不要同时启动多份数据库测试套件，它们会使用同名临时故障注入对象。

## 不应混淆的边界

- 仅 `test.record-marker` / `test.marker-recorded`；没有虚拟资金扣款、票号、开奖、奖励或退款。
- 当前命令入口不是 HTTP 服务，没有公开 API、网页会话、玩家权限或 V8/React 接入。
- 应用角色不能删除、清空或建表，但持有它的本机开发者可以访问所有测试场景；这不是多用户鉴权。配置校验和来源摘要也不证明恶意管理员无法修改数据库。
- 每个运行方法是一个独立事务；整条演示包含多个事务，可以出现“已确认但还未同步”。没有承诺整条示例或未来资金链路跨服务原子完成。
- 只归档完整封口块；未实现通用未封口事件缓冲、自动同步服务、调度任务、缓存持久化或分页 API。旧查询游标不随重启保存。
- 已验同一数据卷中的程序/数据库重启；未验独立备份还原、卷丢失、宿主机断电或异地灾备。
- 没有启动测试网、部署合约或进行独立安全审计。
