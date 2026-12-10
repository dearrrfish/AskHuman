# AskHuman × DeepSeek Harness Beta 交接

工作区为当前 AskHuman 检出。来源为当前 Beta 讨论及 DSH 会话 `session-a612baab-bb98-4ccd-acd9-47eb4813b4ff`。当前阶段是定范围与验收口径。

## 已定范围

- Alpha 正在 Minos（NixOS／Wayland）实机测试。Beta 同样暂缓非本机环境的实机验收。Beta 收尾须在同一候选提交上跑完桌面 CI 编译和测试、Nix CI，并纳入 DSH 专项回归。
- 基础菜单与设置纳入 Beta 验收。DSH 以 profile 和 Cordis Host 插件为接入单位。通用 Agent 状态入口可以复用，DSH 的授权和操作按自身能力呈现。
- Alpha 基线采用 `@askhuman/dsh 0.1.2`、DSH Web Standard `0.2.2-rc.5`、同机同 OS 账户、显式授权及可限单会话。普通阻塞问答已验本机弹窗和真实 Telegram，覆盖原工具答复、首答、DSH Stop 撤卡、迟答失效和不兼容回退。
- `confirmStop` 是 Alpha 已实现能力，默认关闭。自然结束时可以发确认卡。继续或回复指令在原回合续跑，结束或跳过关闭回合。DSH 已排队输入和活跃 Goal 优先。新消息、手动停止或停用撤卡。Minos 已通过真实 Telegram 验证续跑与结束，桌面确认卡待补验。记录为 41 项 Host 单测、30 项隔离冒烟通过。

## Beta 实现提案

| 入口 | 提案 |
|---|---|
| AskHuman 设置 → Agents → DeepSeek Harness | 专用卡片选择本机 DSH profile、查看／授予／撤销授权。分别呈现本机授权、Host 连接与实际接管能力，Host 状态缺失时显示未连接或未知。2026-12-03 起该卡同时编辑提问接管范围与回合结束确认，与 DSH 插件页共用 Host 保存的同一份配置。 |
| DSH Web → 插件 → AskHuman → 配置 | 复用原生插件配置，包含 `executable`、`enabled`、`confirmStop` 和 `sessionIds`。插件启用与问答启用分开。`confirmStop` 默认关闭。省略 `sessionIds` 覆盖符合条件的会话，空数组覆盖零会话。 |
| AskHuman 托盘 → Agent 状态／控制台 | 只读 Watch 仍是提案。展示已授权 DSH 会话的运行、待输入、空闲、断连及控制台入口。仅接入 DSH 时也应有入口。检查撤权、停用、重连和旧连接状态失效。 |

## 后置与待定

- `show_last` 的 DSH 会话精确查询、`whats_next` 的任务交接及 `todo_*` 的可信项目归属尚待定范围。Alpha 已保存问答历史和 DSH 工具结果。`confirmStop` 只提供原回合结束前的继续／结束语义。
- 主动中断、任意时点插话、唤醒、新建／Fork、聚焦终端、「要求提问」、会话级离开／静音及完整会话导出暂列后续。DSH `sessionController.cancel` 只绑定会话 ID，反向停止需要解决晚到动作命中新回合的竞态。审批、计划审阅、定时题沿用 DSH 原生路径。附件和附注尚未桥接。
- 非本机与其他渠道实测后置。Slack／飞书／钉钉和 iOS 有部分适配证据，尚缺 DSH 真机闭环。保持平台与渠道分项结论。

## 验收与接续

- 本机验收用一份干净的 Minos profile，覆盖插件安装、授权、限定单会话、弹窗与 Telegram 问答／撤卡、桌面自然结束确认，以及设置和托盘。覆盖仅 DSH 与其他 Agent 共存、撤权／停用和重连。
- 候选提交跑 `.github/workflows/build.yml` 的 macOS arm64／x64、Windows x64、Linux x64 构建与相应测试，并跑 `.github/workflows/nix-check.yml`。显式接入 DSH bundle 单测、打包和 Linux 隔离冒烟。先确认干净 runner 可获得固定版本 `0.2.2-rc.5` 的 DSH 安装。`pnpm test` 当前不执行 bundle 单测。
- 进入实现前核对工作树并按项目约定确认执行位置。交接时在 `fix/nix-relay-release-tests`，DSH bundle、冒烟脚本和集成计划仍有未跟踪文件，候选提交必须实际包含这些输入。
- 本会话已完成边界梳理与交接。新会话从确认只读 Watch 和设置提案的具体范围、列本机验收项及确认 CI 安装依赖开始。

## 实施状态（2026-12-02）

Beta 已在主工作树实施，Alpha 基线仍保留在同一候选内。

- 设置：Agents 页新增 DeepSeek Harness 卡片，可选择、填写和浏览本机 profile，分别显示本机授权、Host 连接与问答接管能力，并支持授予和撤销。Tauri 命令路由已纳入 integration 组并由现有穷举测试覆盖。
- Host：`@askhuman/dsh 0.2.0` 继续复用 DSH 原生配置，`enabled` 与问答路由分离，`confirmStop` 默认关闭，`sessionIds` 省略与空数组语义不变；新增只读 Watch 连接，按 profile 授权代次和连接代次隔离，撤权、停用、daemon 换代和旧连接失效都有回归。
- 托盘与控制台：已授权 profile 即使没有普通 Agent 也显示 DeepSeek Harness 子菜单；Agent 控制台新增只读会话列表，覆盖运行、待输入、空闲和断连。入口不提供反向控制。
- 自动化：`pnpm test`、`cargo clippy --all-targets -- -D warnings` 通过；DSH 相关 Rust 测试 16 项通过；隔离冒烟 36 项通过，使用官方 Node `24.21.0`、固定 DSH `0.2.2-rc.5`、干净 npm prefix 和真实安装版 Cordis，覆盖真实 DSH 的三种状态、撤权、停用、重连与 daemon 换代。完整 Rust 回归 3803 项通过，4 项失败均为本机环境限制（缺少 `/bin/sleep`、Cursor 本地数据库、popup reaper 计时），与 DSH 改动无关。
- 原生验收：私有 Sway 中的托盘 StatusNotifier/DBusMenu 与只读 Watch 已通过，截图和菜单 JSON 在 `src-tauri/target/dsh-beta/ui-settings-boECvR/`。在 Minos 的隔离 X11 显示中，用鼠标在候选的原生 Tauri 设置窗口选择测试 profile、点击授予和撤销。界面依次显示未授权、已授权、未授权；独立 CLI 状态确认同一绑定从启用变回停用。无 Host 连接时，三种状态分别显示。文件选择器和错误路径由组件测试覆盖。[授予截图](../../src-tauri/target/dsh-beta/native-grant.KZgwVt/settings-granted.png) · [撤销截图](../../src-tauri/target/dsh-beta/native-grant.KZgwVt/settings-revoked.png) · [权限状态](../../src-tauri/target/dsh-beta/native-grant.KZgwVt/acceptance.json)
- 候选 `4581ab6f` 已推送到公开 fork 的 `dsh-beta-ci`。桌面 CI [run 46865604972](https://github.com/dearrrfish/AskHuman/actions/runs/46865604972) 中，DSH bundle 单测 41/41、打包 12 个文件、Linux 26 项隔离冒烟、Windows x64 构建与测试通过；macOS x64／arm64 与 iOS 作业三次都没有分配到运行器，未执行任何步骤；另用 `macos-14` 最小探测工作流复现同样结果，确认是该 fork 没有可用 macOS 运行器，而不是 `macos-26` 标签问题。Nix CI [run 46865614796](https://github.com/dearrrfish/AskHuman/actions/runs/46865614796) 通过。
- 桌面自然结束确认卡已在本机私有 Sway、真实 DSH headless 和 mock LLM 上验证：第一张卡选择 Continue 后同一回合继续，第二张卡选择 End 后结束；AskHuman history 有两条 `popup` 记录，证据在 `src-tauri/target/dsh-beta/ui-stop-SRQsKn/`。
- 真实 Telegram 在 Minos 通过 Beta 重验（2026-12-02）。使用候选 `4581ab6f`、DSH Web Standard `0.2.2-rc.5`、`@askhuman/dsh 0.2.0`、回环 mock 模型和用户在私有设置窗口配置的独立 bot。第一轮 Telegram 提交「选项 B」，AskHuman 历史记录 `telegram/send`，DSH 工具收到相同的选项并正常结束。第二轮确认卡片已送达后从 DSH Web 执行 Stop，用户确认 Telegram 卡标为取消且作答按钮消失。AskHuman 历史记录 `caller/cancel`、无答案，DSH 记录 `ASK_ABORTED` 和用户中止。[AskHuman 证据](../../src-tauri/target/dsh-beta/telegram-live.cpHkr0/askhuman-evidence.jsonl) · [DSH 证据](../../src-tauri/target/dsh-beta/telegram-live.cpHkr0/dsh-evidence.jsonl)
- 待完成：macOS x64／arm64 与 iOS 的托管 CI（当前 fork 无运行器），以及非本机平台与其他渠道分项验收。

## 共享接管设置（2026-12-03）

提问接管不再只能在 `cordis.patch.yml` 里改。AskHuman 设置卡和 DSH 插件页使用同一份 Host 保存的配置，任一侧保存后另一侧读到相同结果。

- 界面：两侧都是「提问接管」[关闭｜指定会话｜全部]、会话范围选择、「回合结束确认」和「保存并应用」。DSH 插件页把程序路径移入折叠的「高级设置」。关闭保留已保存的范围；指定范围为空表示接管零个会话，不会退化成全部。
- 保存通路：桌面经已授权的本机连接协商 `dshSettingsVersion`，由 Daemon 转发给 Host；Host 用 `ctx.settings.mutate` 以读取时版本做冲突校验并写入 profile 补丁。桌面只写 `enabled`、`sessionIds`、`confirmStop` 三个字段，`executable` 仍归插件页。
- 会话候选：桌面选择弹窗通过 Host 搜索并分批读取未按接管范围过滤的会话，排除子 Agent、待迁移会话和非本机路径。搜索覆盖标题、工作区、路径和会话 ID，并按 DSH 工作区身份分组。确认弹窗只更新设置草稿，「保存并应用」才写入 Host。DSH Web 继续使用自己的会话目录。只读 Watch 使用接管范围过滤后的状态。
- 失效语义：版本冲突返回 `conflict` 并保留草稿，需要显式重读；可能已派发的写入在连接中断时返回 `uncertain`，不自动重试，也不回传旧数据。
- 兼容：`dshWatchVersion` 与 `dshSettingsVersion` 各自协商，IPC 协议号不变。会话搜索分页另以 `dshSettingsCatalogVersion: 1` 协商设置通道第 2 版，旧设置通道继续提供最多 128 条候选。旧 Host 没有设置能力时插件页仍可编辑，桌面显示「在 Harness 中管理」。

## 恢复记录与降级（2026-12-10）

- **PID 0 哨兵，不升 schema**：DSH 调用的真实调用方是插件的 helper 进程。`Store::accept` 写 `calls.caller_pid` 时，对带 `dshOrigin` 的任务写 0，真实 helper PID 只保存在 Daemon 按连接 `Call` 写入的 task JSON（`callerPid`）里。旧 Daemon（不认识 DSH）把 PID 0 视为已离开的调用方，在恢复通道前取消未决调用，不会留下无人认领的卡片或等待者；新 Daemon 从任务 JSON 取回真实 PID，继续按进程存续维护调用。没有新增列或 schema 版本：任务 JSON 本来就保存 helper PID，升 schema 只会让旧 reader 直接拒绝数据库，并不能让旧 Daemon 理解 DSH 调用；哨兵只是与旧 reader 的兼容约定，不是绕开数据缺失的补丁。
- **读回哨兵的三个查询**：`Store::process_calls`（`caller_pid=0` 且任务含 `dshOrigin` 时用 `$.task.task.callerPid` 还原真实 PID 做存活检查）、`Store::pending_dsh`（列出仍可撤销的 DSH 调用，按授权代次撤销时取消）、`Store::has_unsettled_dsh`（判断是否还有未完成或未确认的 DSH 结果）。
- **降级门只挡活体交接**：`Runtime::prepare` 只在目标二进制不报告 `dshBridgeVersion` 时调用 `has_unsettled_dsh`。命中时返回 `Ok(false)`，`live_update::begin` 每 2 秒重试；不调用 `begin_drain`、不触发 `shutdown.notify_one`、不置 `suspending`/`draining`，既有请求照常服务。期间只拒绝新的 DSH 提交（`daemonUpdating`，由 `dsh_draining` 标记），并让 profile 显示接管不可用；更新被放弃时 `begin` 复位标记并广播。所有 DSH 调用取消、答复并确认（或调用方退出）后，才走 main 的排空、暂停与提交路径。

## 基准对齐已发布的 main（2026-12-10）

Beta 原来基于 fork `main` 上的 Nix 改动（`ba5c8752`）继续提交。fork 的 `main` 已用 `sync-upstream` 整体对齐上游并发布了 v0.20.1，旧候选与它重叠了 9 个 Nix 提交、落后 177 个上游提交，所以这次把 Beta 改动整体移到 `37f70c30`（`origin/main`，v0.20.1）之上，旧分支 `dsh-beta-ci` 保留作对照。

- 冲突集中在四处：设置页已从 `IntegrationTab` 拆成 `pages/`（DSH 卡改为 `SPageHead` + `SGroup`，入口在 **Agents → DeepSeek Harness**，`integration#integration-dsh` 仍作兼容别名）；i18n 拆成主文件加 `*.secondary.ts`；弹窗 `AnswerComposer` 多了 `$slots.actions` 与语音；iOS `AskView` 多了 `awayReport`。恢复存储保持 main 的 schema v6，DSH 只加 `dshOrigin`／能力字段，桌面协议仍为 7。
- main 已删除 `docs/PROGRESS.md`、`docs/overview.md` 与 `docs/specs/`，本分支不再复活它们：计划文档里指向这些文件的链接改为指向现存的代码、[架构不变量](../architecture-invariants.md) 或旧分支上的历史记录。DSH 的跨模块约定（能力协商、bundle 打包来源、PID 0 哨兵）写进了 `docs/architecture-invariants.md`。
- 验证（本机 NixOS、Nix devShell、官方 Node `24.21.0`、固定 DSH `0.2.2-rc.5`）：`cargo clippy --all-targets -- -D warnings` 通过；`cargo test` 4187 项通过、7 项失败，逐项在干净 `37f70c30` 上复跑得到同样的 7 项（Cursor 本地数据库、缺 `/bin/sleep`、popup reaper 计时、读真实用户配置的协作风格断言），属本机环境限制；前端 `vue-tsc` 通过，Vitest 3525 项通过、231 项失败，同一份 `37f70c30` 上 3490 项通过、232 项失败，**候选没有新增失败**；`node --test scripts/*.node-test.mjs` 与仓库约束检查（含 rustfmt）通过；DSH bundle 单测 50 项与打包 14 个文件通过；`nix flake check --no-build` 求值通过；隔离桥接冒烟 26 项、Dev 路由隔离冒烟均通过。
- 没验的：iOS 的 `swift test` 与 App 构建（本机无 Swift 工具链，由 CI 的 `ios-kit` 与 `build.yml` 覆盖）、macOS／Windows 构建、真实桌面窗口里的新版设置页与托盘、非本机平台与其他渠道的分项验收。这些与上面「验收与接续」的待办相同。

## 依据

- [集成计划与 Alpha 证据](dsh-agent-integration.md#自然结束确认)
- [插件配置与结束确认](../../integrations/dsh/README.md)
- [原 Beta 分支的待验收项与 Minos 日用部署记录](https://github.com/dearrrfish/AskHuman/blob/04f8aa56959885591d7e16f872a1fa9506612f11/docs/PROGRESS.md#待验收deepseek-harness-一等问答集成nixos-与-telegram-已验)
- [桌面 CI](../../.github/workflows/build.yml) · [Nix CI](../../.github/workflows/nix-check.yml) · [隔离冒烟](../../scripts/dsh-bridge-smoke.mjs)
