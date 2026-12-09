# ToolJet for Dopame OS

把 [ToolJet](https://github.com/ToolJet/ToolJet)（开源低代码平台，v4.0.10-lts）迁移为 Dopame OS（acdev）单应用：一个窗口打开 ToolJet，内部自带 PostgreSQL、Redis、PostgREST 与 ToolJet 服务端，数据持久化在应用数据目录，随包运行、不依赖系统环境。

上游项目：ToolJet CE v4.0.10-lts（AGPL-3.0，见 [LICENSE](LICENSE)）。本仓库只做打包与编排适配，未修改 ToolJet 源码。

## 体验入口

- 打开应用窗口即进入 ToolJet 前端；首次打开按向导创建管理员与工作区（或让总管调用 `create_workspace`）。
- 右下角常驻**工具条**：运行状态、日志、自检、重启服务。
- `/__test` 页面可一键跑验收自检；`/__health` 返回 JSON 运行状态（供总管与脚本消费）。

## 随包服务

| 服务 | 版本 | 来源 | 通信方式 |
| --- | --- | --- | --- |
| ToolJet 服务端（NestJS） | v4.0.10-lts | 上游发布镜像 `tooljet/tooljet-ce:v4.0.10-lts` 的 `/app` | 私有 AF_UNIX socket（`upstream-listen.cjs` 重定向监听） |
| ToolJet 前端 | 同上 | 同上（`frontend/build`，由服务端直接提供） | 经后端代理，同源 |
| PostgreSQL | 16（Ubuntu 24.04 包） | `scripts/package-runtime.sh` 从系统包暂存 | AF_UNIX（`-k $ACDE_APP_SOCKETS`，仅本机） |
| Redis | 随镜像（packages.redis.io 构建，`usr/bin/redis-server`） | 从同一 ToolJet 镜像抽取 | 127.0.0.1 随机端口 + 随机密码 |
| PostgREST（ToolJet 内置数据库网关） | v12.0.2 | 上游部署钉死的 `postgrest/postgrest:v12.0.2` | 127.0.0.1 随机端口，仅本机 |
| Node.js | 22.23.4（镜像 engine 钉死版本） | 从同一 ToolJet 镜像抽取 | - |
| patchelf | 0.18.0 | 构建机系统包 | 解包后给随包二进制指向随包 glibc |

设计要点：

- 单后端单端口：只有 `server.ts`（Bun）监听平台端口 3000；其余进程全部由它拉起并监督。
- 首次启动把 `runtime/runtime.tar.gz` 解到数据目录（校验 sha256），用随包 patchelf 把 node/postgres/redis 的 ELF 解释器指向随包 glibc（PostgREST 是静态链接二进制，无需处理），随后依次启动 PostgreSQL → Redis → 数据库迁移 → ToolJet 服务端 → PostgREST（网关的 `pre_config` 函数由服务端启动时创建，故最后启动）。
- 多窗口：每个窗口一个 Bun 后端，用 `flock` + `.service-socket` 选出主窗口起一套服务，其余窗口把 HTTP/WebSocket 代理到主窗口的 socket，登录态共享。

## 构建与运行

需要：Linux x86_64（WSL 可用）、`bun` 1.4+、`postgresql-16` 系统包（`scripts/package-runtime.sh` 从中暂存随包 PostgreSQL 二进制）、能访问容器镜像站（默认 `dockerproxy.net, docker.1panel.live, docker.1ms.run`，可用 `DOCKER_MIRRORS` 覆盖）。

```bash
# 1. 生成/校验随包运行环境（下载上游镜像层、PostgREST、暂存 PostgreSQL 16/Redis/Node）
bash scripts/package-runtime.sh        # 产物：runtime/runtime.tar.gz + runtime.sha256 + manifest.json

# 2. 安装依赖（@acde/api 来自仓库内 .acde-sdk）
bun install --frozen-lockfile

# 3. 本地开发 / 检查 / 打包
acdev dev                              # http://acde.local
acdev check --platform linux
acdev build                            # 产物在 .acde/

# 4. 冒烟：起打包产物，全新数据目录，跑完整核心流程
bash scripts/test-package.sh
```

CI（[.github/workflows/check.yml](.github/workflows/check.yml)）在 ubuntu-24.04 上完成同样的构建 + 冒烟，并上传 `.acde/` 包。

## 数据布局

全部持久数据在 `$ACDE_APP_DATA`（开发默认 `./app-data`；桌面端为 profile 存储目录）：

```
$ACDE_APP_DATA/
  config.json          首次启动生成的密钥（0600）：LOCKBOX_MASTER_KEY、SECRET_KEY_BASE、JWT、Redis 密码
  runtime-<sha>/       解包后的随包运行环境（含 .ready 标记）
  postgres/            PostgreSQL 数据目录（initdb：tooljet 用户，本地 trust）
  redis/               Redis AOF
  postgrest.conf       ToolJet 内置数据库网关配置（指向 AF_UNIX socket）
  .service-socket     主窗口的上游 socket 路径（多窗口共享）
```

数据库：`tooljet_production`（应用数据）、`tooljet_database`（ToolJet 内置数据库，workspace 级 schema）、`sample_db`（上游示例数据特性）。

## 路由（后端代理）

| 路径 | 去向 | 说明 |
| --- | --- | --- |
| `/`、静态资源 | ToolJet 服务端 | 服务端 `SERVE_CLIENT=true` 直接提供前端构建；HTML 注入工具条脚本 |
| `/api/*` | ToolJet 服务端 | 认证、应用、组织、数据查询等全部 REST |
| `/ws`、`/ws/notifications`、`/yjs` | ToolJet 服务端 | WebSocket：多人协作编辑、通知 |
| `/__health` | 本地 | JSON：phase/stage/端口/版本/日志尾部 |
| `/__status`、`/__logs`、`/__test` | 本地 | 状态页、日志页、验收自检页 |
| `/__toolbar.js` | 本地 | 注入页面的工具条脚本（含 `acde:actions` 注册） |
| `/__restart` | 本地 | POST：重启内部服务（主窗口有效） |

## 总管能力（actions）

`acde.config.jsonc` 声明，页面内注册（工具条脚本里 `await import('acde:actions')`），同源调用、复用当前窗口登录态：

| action | 作用 | 只读 |
| --- | --- | --- |
| `get_status` | 运行状态（phase/端口/版本/日志尾部） | 是 |
| `get_logs` | 最近日志（1-400 行） | 是 |
| `create_workspace` | 首次初始化：超级管理员 + 默认工作区 | 否 |
| `create_app` | 创建前端应用，返回 `openPath` | 否 |
| `create_table` | 在 ToolJet 内置数据库建表（默认 id/name 两列） | 否 |
| `open_page` | 在应用窗口打开站内路径（新窗口） | 否 |

示例（总管调用 `create_table`）：

```json
{ "tableName": "orders", "columns": [
  { "name": "id", "type": "serial" },
  { "name": "customer", "type": "character varying" },
  { "name": "amount", "type": "double precision" }
] }
```

覆盖比赛核心功能的操作：初始化管理员/工作区（`create_workspace`）、建应用（`create_app`）、内置数据库建表（`create_table`）、打开/使用页面（`open_page`）。

## 操作加成说明（对应比赛加分项）

- **总管能操作（无障碍/语义化）**：注入的工具条是 `role="toolbar"` 的原生按钮/链接集合，带 `aria-label`、`aria-live` 状态、键盘焦点样式；"重启服务"采用二次点击确认（平台内 `confirm()` 恒为 false，不能依赖）。页面内提供状态/日志/自检直达入口，全部动作也可由 actions 触发。
- **总管能调用**：6 个 actions（见上表），其中 4 个覆盖核心业务流程；只读动作已标 `annotations.readOnly`。
- **新功能（相对上游）**：
  1. **应用内运行工具条**：状态灯轮询 `/__health`，一键打开日志/自检/重启，无需管理员工具。
  2. **`/__test` 验收自检页**：页面内自检 health、公开配置、工具条注入，评审可直接核对。
  3. **`acde:actions` 页面桥**：把 ToolJet 的 REST（注册向导、建应用、内置数据库建表）封装为总管可调用的稳定接口。
  4. **一键重置/重启内部服务**：`POST /__restart` 主窗口重启整套子服务，数据保留。

## 验收清单走查（比赛卡片 4 步）

1. **创建工作区和管理员**：首次打开应用走注册向导；或总管调用 `create_workspace`。冒烟脚本以 `POST /api/onboarding/setup-super-admin` 验证。
2. **拖组件搭一个表单应用**：登录后 新建应用 → 拖入表单/表格组件（上游标准流程）。
3. **内置数据库建表，表单写入后表格查到**：ToolJet 数据库页面建表（或 `create_table`），表单提交写入后表格组件显示数据。
4. **发布后在另一个窗口使用**：发布应用，用 `open_page` 或应用窗口内链接打开；多窗口共享登录（同源 http://acde.local）。

`scripts/test-package.sh` 自动覆盖 1、2（创建应用）、3（建表并列出）与工具条注入；表单拖拽/发布流程需在浏览器中人工体验。

## 已知边界

- 未打包 Marketplace 插件（数据库连接器之外的第三方插件市场），社区版核心功能完整。
- 企业版（EE）功能不可用（`TOOLJET_EDITION=ce`）；Workflows 以单进程 `WORKER=true` 运行。
- 外发邮件、外部 OAuth/SSO 未配置；如需，请在应用数据目录的 `config.json` 同层补充环境变量（后续版本提供设置页）。
- 首次启动迁移约 2-5 分钟（取决于磁盘），期间状态页会显示进度。

## 升级上游

1. 修改 `scripts/package-runtime.sh` 里的 `TOOLJET_TAG`（并同步 `acde.config.jsonc` 说明与 CI 缓存键）；
2. 重新 `bash scripts/package-runtime.sh && acdev build && bash scripts/test-package.sh`；
3. 数据目录保持兼容：迁移由服务端启动时自动执行。

## 许可

ToolJet Community Edition 以 AGPL-3.0 发布（[LICENSE](LICENSE)）。本仓库的打包脚本与编排代码同样以 AGPL-3.0 提供。PostgreSQL（PostgreSQL License）、Redis（RSALv2/SSPLv1 双许可）、PostgREST（Apache-2.0）、Node.js（MIT）与 patchelf（GPL-3.0）分别遵循各自许可。
