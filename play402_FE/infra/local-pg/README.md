# 本地数据库启动与停止

只用于 PLAY402 的无资金技术模拟。不会修改 V8、旧浏览器存储或旧网络配置，不会连接钱包或部署测试网。

## 已锁定的环境

| 项目 | 当前配置 |
| --- | --- |
| 本地运行实例 | Colima `play402-local-pg`；不切换默认 Docker context |
| Docker context | `colima-play402-local-pg`，启动脚本核对其专用本地 socket |
| 数据库容器 | `play402-local-pg-db` |
| 数据卷 | `play402-local-pg-data`，在该专用运行实例内保存 |
| PostgreSQL | 18.6，镜像同时锁定 SHA-256 摘要 |
| 网络 | 仅 `127.0.0.1:55432` 映射到容器 5432，不绑定所有网卡 |
| 数据库 / 结构 | `play402_local` / `play402_local_v1` |
| 应用角色 | `play402_app`，无管理员、建库、建角色、删除或清空权限 |
| 迁移角色 | `play402_owner`，仅本机环境准备/迁移使用，不进入网页 |
| 资源 | 2 个 CPU、2 GiB 内存、12 GiB 数据盘；Colima 另有默认 20 GiB 系统盘，磁盘为按需占用 |
| 项目依赖 | `pg 8.23.0`、`drizzle-orm 0.45.2`、`@types/pg 8.23.1` |

PostgreSQL 18 是当前受支持的正式版本，18.6 为核对时的维护版本；镜像 18 系列的数据卷需挂载到 `/var/lib/postgresql`，本项目已按此配置。[PostgreSQL 版本说明](https://www.postgresql.org/support/versioning/)、[官方镜像说明](https://hub.docker.com/_/postgres)。Drizzle 使用已发布的稳定版本，不跟随官网示例的 RC 标签；其 PostgreSQL 驱动路径为 node-postgres。[Drizzle 接入说明](https://orm.drizzle.team/docs/get-started-postgresql)。

沿用机器实际已有 Node 20.20.2 和 pnpm 9.15.9，没有升级原前端依赖或切换系统运行时。`package.json` 原有 packageManager 声明为 pnpm 10.10.0，本批保留；当前实测与冻结锁文件校验使用现有 pnpm 9.15.9。安装关闭生命周期脚本；旧依赖的兼容性/弃用提示已记录，未在本批顺带升级解决。

## 启动与检查

```sh
cd '/Users/hl/workspace/project/11、罗宾汉/play402_FE'
pnpm local:db up
pnpm local:db status
pnpm local:marker seed my-local-check
pnpm local:marker inspect my-local-check
```

首次 `up` 创建随机凭据、启动专用运行实例和容器，显式应用第一版迁移。再次 `up` 复用数据卷和凭据，并核对迁移摘要，不重新初始化已有数据。

凭据位于项目忽略目录 `.local/play402-pg/credentials.json`：目录权限 700、文件 600，包含应用与本地迁移凭据，**不要提交、截图、粘贴或共享此文件**。文件缺失但数据库卷仍存在时，不要删除卷重新开始；应先恢复原凭据或单独安排恢复。Docker 管理权限拥有者仍能查看容器配置，因此该环境只适用于受信任的本机开发者，不是生产密钥管理方案。

虚拟机不挂载项目目录；数据库只使用自己的命名卷。不要手工复用其他项目的 Docker context、数据库、角色或卷。默认 Docker context 不会被此脚本激活/替换。

## 测试

```sh
pnpm test
pnpm test:postgres
pnpm test:all-local
```

分别运行普通回归、真实 PostgreSQL 集成、全部本地测试。数据库集成套件不自动安装或启动数据库；数据库不可用会明确失败。故障注入套件应单独串行启动，不并发运行多份。

## 安全停止和重新启动

```sh
pnpm local:db stop
pnpm local:db up
pnpm local:marker inspect my-local-check
```

`stop` 只停止专用容器和专用 Colima 实例，**保留数据卷和凭据**，不停止其他项目环境。只重启数据库可以使用 `pnpm local:db restart-db`。本批没有提供清库、删卷、任意数据库连接或自动重置命令。

不要使用 `docker compose down -v`、`docker volume rm` 或删除 Colima 实例来代替停止：这些操作可能删除模拟数据，必须另行确认及备份。

## 常见失败的处理

- 端口被占用：先识别占用者，不自动停止其他程序或改用未知服务。
- Docker/Colima 不可用：核对上述专用实例；不要切到其他项目环境执行迁移。
- 迁移摘要不一致：停止写入并核对文件版本；不修改已应用迁移来“强行通过”。
- 凭据权限过宽、内容错误或数据库无法登录：保留现有数据和文件，核对来源；不自动更换数据库密码或重建数据卷。
- 写入结果未知：先 `inspect` 原场景及原操作，不认为一定未保存，不自动生成新请求重做。

这里的停止/恢复是同一数据卷继续运行，不是磁盘损坏恢复或数据库备份方案。最新实际结果见[批次 07 报告](/Users/hl/workspace/project/11、罗宾汉/output/development-batch-07/README.md)。
