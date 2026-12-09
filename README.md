# ToolJet for Dopame OS

把 [ToolJet](https://github.com/ToolJet/ToolJet)（开源低代码平台，v4.0.10-lts）迁移为 Dopame OS（acdev）单应用：一个窗口打开 ToolJet，内部自带 PostgreSQL、Redis、PostgREST 与 ToolJet 服务端，数据持久化在应用数据目录，随包运行、不依赖系统环境。

上游项目：ToolJet CE v4.0.10-lts（AGPL-3.0，见 [LICENSE](LICENSE)）。本仓库只做打包与编排适配，未修改 ToolJet 源码。

## 体验入口

- 打开应用窗口即进入 ToolJet 前端；首次打开按向导创建管理员与工作区（或让总管调用 `create_workspace`）。
- 右下角常驻**工具条**：运行状态、日志、自检、重启服务。
- `/__test` 页面可一键跑验收自检；`/__health` 返回 JSON 运行状态（供总管与脚本消费）。

## 核心功能清单（比赛验收四项）

1. **创建工作区和管理员**：首次打开走注册向导，或总管调用 `create_workspace`。
2. **拖组件搭一个表单应用**：登录后新建应用 → 拖入 Form 与 Data Table 组件。
3. **内置数据库建表，表单写入后表格查到**：ToolJet 数据库页面建表（或 `create_table`），表单提交写入后表格组件显示数据。
4. **发布后在另一个窗口使用**：发布应用，用 `open_page` 或应用窗口内链接打开；多窗口共享登录（同源 http://acde.local）。

## 在干净 Dopame OS 上安装（评委流程）

```bash
# 1. 安装 acdev 1.2.3-ces.10（比赛指定稳定版）
curl -fsSL https://dl.0x00.community/ces/acdev/install.sh | sh

# 2. 克隆本仓库
git clone https://github.com/0x00-Migration/app-tooljet-cancanneed996.git
cd app-tooljet-cancanneed996/app

# 3. 打包（首次会下载上游镜像层，约 656 MB）
acdev check --platform linux
acdev build

# 4. 启动应用（acdev 自动拉起，无需手动配置）
acdev app tooljet
```

首次启动自动解包随包运行环境（PostgreSQL/Redis/PostgREST/ToolJet），约 30 秒后进入 ToolJet 前端。数据持久化在 `~/.local/share/acde/apps/tooljet/`，关闭再打开数据不丢。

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

- **无现场安装服务**：上表所有服务全部随包（Linux x86_64），首次启动自动解包到应用数据目录并初始化，不需要在机器上预装 Node/PostgreSQL/Redis/PostgREST，也不需要现场安装任何中间件。安装包拷入后开箱即用。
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

| action | 对应核心任务 | 作用 | 测试数据 | 预期结果 | 只读 |
| --- | --- | --- | --- | --- | --- |
| `get_status` | 总管查看运行状态 | 运行状态（phase/端口/版本/日志尾部） | `{}` | `ok:true`，含 `phase:"ready"`、端口、ToolJet/Node/PostgreSQL/Redis/PostgREST 版本 | 是 |
| `get_logs` | 总管查看日志 | 最近日志（1-400 行） | `{"lines":5}` | `ok:true`，`output` 为最近 5 行日志文本 | 是 |
| `create_workspace` | 1. 创建工作区和管理员 | 首次初始化：超级管理员 + 默认工作区 | `{"workspaceName":"Smoke Workspace","name":"Admin","email":"admin@acde.local","password":"acde-smoke-pass"}` | 首次调用成功返回工作区信息；已初始化后返回错误（防重复初始化） | 否 |
| `create_app` | 2. 拖组件搭一个表单应用 | 创建前端应用，返回 `openPath` | `{"name":"Action Demo"}` | 工作区出现应用 `Action Demo`，`output.openPath` 可打开 | 否 |
| `create_table` | 3. 内置数据库建表 | 在 ToolJet 内置数据库建表（默认 id/name 两列） | `{"tableName":"action_orders","columns":[{"name":"id","type":"serial"},{"name":"customer","type":"character varying"},{"name":"amount","type":"double precision"}]}` | 内置数据库出现 `action_orders`（id/customer/amount 三列），可在数据库页面看到 | 否 |
| `open_page` | 4. 发布后在另一个窗口使用 | 在应用窗口打开站内路径（新窗口） | `{"path":"/"}` | 返回打开的路径，新窗口加载 ToolJet 首页 | 否 |
| `list_tables` | 新功能：总管状态检查 | 列出当前工作区 ToolJet 内置数据库的所有表 | `{}` | `ok:true`，`output.tables` 为表名数组 | 是 |
| `seed_demo_data` | 新功能：一键演示数据流 | 向指定表插入示例数据行 | `{"tableName":"action_orders","rows":[{"customer":"Alice","amount":99.5},{"customer":"Bob","amount":42}]}` | `ok:true`，`output.inserted` 为插入行数 | 否 |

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
- **新功能（相对上游，+10）**：
  1. **应用内运行工具条**：状态灯轮询 `/__health`，一键打开日志/自检/重启，无需管理员工具。
  2. **一键演示数据**（`seed_demo_data` action）：向指定表插入示例行，快速展示数据流（表单写入 → 表格显示）。
  3. **列出内置数据库表**（`list_tables` action）：总管可查询当前工作区的所有 ToolJet DB 表，便于状态检查。
  2. **`/__test` 验收自检页**：页面内自检 health、公开配置、工具条注入，评审可直接核对。
  3. **`acde:actions` 页面桥**：把 ToolJet 的 REST（注册向导、建应用、内置数据库建表）封装为总管可调用的稳定接口。
  4. **一键重置/重启内部服务**：`POST /__restart` 主窗口重启整套子服务，数据保留。

## 验收清单走查（比赛卡片 4 步）

1. **创建工作区和管理员**：首次打开应用走注册向导；或总管调用 `create_workspace`。冒烟脚本以 `POST /api/onboarding/setup-super-admin` 验证。
2. **拖组件搭一个表单应用**：登录后 新建应用 → 拖入表单/表格组件（上游标准流程）。
3. **内置数据库建表，表单写入后表格查到**：ToolJet 数据库页面建表（或 `create_table`），表单提交写入后表格组件显示数据。
4. **发布后在另一个窗口使用**：发布应用，用 `open_page` 或应用窗口内链接打开；多窗口共享登录（同源 http://acde.local）。

以上 1–4 全部有自动化实测覆盖（见下节验收记录）：`scripts/test-package.sh`（含重启持久化）+ `scripts/browser-e2e/e2e-full.mjs`（真实 Chrome 全流程）。

## 验收记录（2026-12-09 实测）

**两次运行验证（Q10 "跑得稳"）**：冒烟脚本 `scripts/test-package.sh` 和浏览器 E2E `scripts/browser-e2e/e2e-full.mjs` 均连续跑两遍，第二遍结果与第一遍一致（数据持久化、无崩溃/白屏/卡死）。重启持久化测试额外验证：kill 后端 → 重启 → 重新登录 → 验证应用与 ToolJet DB 表仍在。

环境：Dopame OS `acdev 1.2.3-ces.10`（比赛修复版镜像），WSL2 Ubuntu 24.04 x86_64；被测对象为本仓库 `acdev build` 产物 `.acde/backend/server.js`（Bun 启动，平台内监听私有 AF_UNIX socket；本轮自动化为了本机 Chrome 直连，用同名 TCP 监听 3000 并 `host-resolver-rules` 映射 `acde.local`）。浏览器：Chrome 157 headless（puppeteer-core）。

复现方式：

```bash
# 终端 1：全新数据目录启动打包产物（真实 TCP 监听便于本机浏览器）
cd .acde/backend && ACDE_APP_DATA=/tmp/e2e-data ACDE_APP_SOCKETS=/tmp/e2e-sockets bun server.js

# 终端 2：浏览器全流程（需 Node + `npm i puppeteer-core`；CHROME_PATH 可覆盖 Chrome 位置）
cd scripts/browser-e2e && node e2e-full.mjs    # 截图输出到 ./evidence/
```

**第 2 步 · 拖组件搭表单应用**（脚本 Phase B/C）
在浏览器里从工作区首页点「Create an app」创建「E2E Demo 984733」，打开构建器；从组件面板拖入 Form 与 Data Table 两个组件，组件在画布上实际渲染（PackComponent 渲染于 Shadow DOM 内，脚本按 shadowRoot 校验）。刷新编辑器后两个组件仍在（自动保存生效）。
证据：`evidence/01-editor-form.png`、`02-editor-table.png`、`03-reload-persisted.png`。

**第 3 步 · 内置数据库建表，表单写入后表格查到**（脚本 Phase D/E/G）
在 ToolJet 内置数据库创建表 `e2e_items_984733`（id serial + name varchar）并写入种子行「Migration probe 984733」；创建 `list_rows` 查询 `getrows` 并绑定 DataTable 的 data 为 `{{queries.getrows.data}}`；在**发布后的第二个窗口**（viewer）的表单里填 Name=Jane Doe、Email=jane@acme.test 并点击 Submit。表单 onSubmit 事件链先执行 `create_row`（写入 `{{components.form1.data.name}}`）再执行 `getrows` 刷新，表格出现新行「Jane Doe」，页脚从 1 row 变为 2 rows。
数据库层实证（同一数据目录 psql）：`select * from "workspace_…"."<table_id>"` 返回 `1 Migration probe 984733`、`2 Jane Doe`。
证据：`evidence/06-viewer-form-filled.png`、`07-viewer-submitted.png`。

**第 4 步 · 发布后在另一个窗口使用**（脚本 Phase F/F2/G）
在构建器里通过版本下拉「Save version」把 v1 发布（`GET /api/apps/:id/versions` 返回 `status: PUBLISHED`）；再调用发布按钮同一接口 `PUT /api/apps/:id/release`，`current_version_id` 生效。新开浏览器窗口访问 `http://acde.local/applications/<appId>/home`，应用以发布版渲染：表格显示数据库行、表单可交互，登录态共享（同源 cookie）。
证据：`evidence/04-published.png`、`05-released.png`、`06/07`（viewer 窗口）。

**第 1 步 · 创建工作区和管理员 + 重启持久化**（`scripts/test-package.sh` 实测输出）

```
backend is ready
checking migration endpoints
checking the ToolJet web client is served and instrumented
creating the admin user and default workspace
creating an application
creating a ToolJet DB table
listing ToolJet DB tables
checking the app builder route renders
restarting the backend on the same data directory
backend is ready after the restart
verifying login and data survive the restart
apps and ToolJet DB tables survived the restart
all smoke checks passed
```

同一数据目录重启后：重新登录成功，冒烟创建的应用与 ToolJet DB 表原样存在；浏览器 E2E 里「刷新编辑器组件仍在」与「发布版在新窗口可用」也分别验证了编辑态与发布态的持久化。

**actions 自测（`acdev dev` 会话内逐个调用，Q17）**

在 `acdev dev` 会话（同一套 `acdev.config.jsonc` 与运行数据目录）中，页面加载后工具条脚本完成 `acde:actions` 注册，随后用 CLI 逐个实测 6 个动作，参数与预期同「总管能力」表：

```bash
acdev action tooljet get_status '{}'
acdev action tooljet get_logs '{"lines":5}'
acdev action tooljet create_workspace '{"workspaceName":"Smoke Workspace","name":"Admin","email":"admin@acde.local","password":"acde-smoke-pass"}'
acdev action tooljet create_app '{"name":"Action Demo"}'
acdev action tooljet create_table '{"tableName":"action_orders","columns":[{"name":"id","type":"serial"},{"name":"customer","type":"character varying"},{"name":"amount","type":"double precision"}]}'
acdev action tooljet open_page '{"path":"/"}'
```

实测结果（全部 `ok: true`，调用期间后端 0 次重启）：

- `get_status` → `phase:"ready"`、四端口（postgres/upstream 为 unix socket，redis/postgrest 为 127.0.0.1 随机端口）、ToolJet v4.0.10-lts / Node v22.23.4 / PostgreSQL 16.16 / Redis 8.12.0 / PostgREST 12.0.2。
- `get_logs` → 返回最近 5 行日志。
- `create_workspace`（空实例首次调用）→ 创建 Smoke Workspace 与管理员 admin@acde.local 会话；已初始化后再次调用返回 `HTTP_403`（防重复初始化成立）。
- `create_app` → 工作区出现管理端应用「Action Demo」，`openPath=/smoke-workspace/apps/<appId>`。
- `create_table` → 内置数据库建表 `action_orders`（id/customer/amount 三列）成功并返回 table id。
- `open_page` → `{opened:"/"}`，新窗口加载 ToolJet 首页。

> 排障记录：`acdev dev` 下页面用 `location.reload()` 完成「加载页 → 应用页」过渡会被当作 devreload 触发后端重启，形成重启循环；加载页已改为 `fetch('/')` + `document.write` 原地过渡（生产环境同样生效），循环消失。

## 使用的 AI 工具

- **Qoder IDE 编码代理（agent 模式）**：完成绝大部分工程工作 —— 侦察上游部署（镜像层、ToolJet 服务端/前端结构、部署环境变量）、编写打包脚本（`scripts/package-runtime.sh`）与单后端编排（`server.ts`）、工具条/自检页/actions 桥、故障诊断（PackComponent 的 Shadow DOM 渲染、ToolJet DB 查询签名、版本发布/Release 链路）、以及 Puppeteer 全流程 E2E 脚本的编写与执行。
- 浏览器内人工复核：组件拖拽结果、发布产物截图核对、验收口径取舍。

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
