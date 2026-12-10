# AskHuman × DSH 一等集成实施方案

> 状态　评审草案。基线为 AskHuman 主工作树 `ba5c8752`（源码版本 `0.18.3`）、已实测 AskHuman `0.18.2`、DSH Web `0.2.2-rc.5`。已有隔离实验证明普通问答、撤卡与迟到回调失效。以下命令和接线点用来定义交付，实施和正式安装待开工。

## 1. 产品范围

用户在 DSH 插件管理器里安装 AskHuman bundle，在指定 profile 启用。此后，DSH Web 普通会话调用原生 `ask_user_question` 时，用户可在 AskHuman 桌面弹窗或所配置渠道回答。答复回到原来的 DSH 工具调用。用户停掉 DSH 回合，AskHuman 卡片随之撤回。

首发目标是同一台机器、同一 OS 账户下的 DSH Web Standard preset。bundle 安装后默认禁用，支持启用整个 profile 的普通会话或指定的 session ID。Linux 是首个自动化和实机环境。macOS 在走通 DSH Web、原生弹窗和一条远程渠道后列入支持范围。Windows、PTC、ACP、headless、跨机器 Host、定时问答、附件、审批和计划审阅独立验收。AskHuman 和 DSH 各保留已有的配置与渠道所有权。 DSH Standard preset（`packages/bundle/web-app/presets/standard.patch.yml`） · Web 兼容规则（`packages/boot/app-boot/README.md`）

| 编号 | 首发要求 | 验收 |
|---|---|---|
| R1 | 用户显式选择接管范围，DSH 的普通工具名、参数和答案结构保持一致。 | A1、A2 |
| R2 | 可信项目和会话关联。同 Host 两个工作区、不同 profile 的同名会话均隔离。 | A3 |
| R3 | 题干、标题、选项描述、选项顺序、单选/多选、自定义文本和跳过可预测。 | A2、A4 |
| R4 | 一道题只走一个答题入口。同一个请求的恢复只保留一张卡，新请求独立。 | A4、A5 |
| R5 | 停止、卸载和进程退出均撤回待答，旧答案无法唤醒会话。 | A5、A6 |
| R6 | 旧 AskHuman、旧客户端、新旧 daemon 换代和已在途的其他 Agent 请求保持兼容。 | A6、A7 |
| R7 | 本机可诊断版本、授权、投递和取消。日志仅记录请求标识及状态。 | A7、A8 |

## 2. 组件与安装

| 所有者 | 计划中的落点 | 职责 |
|---|---|---|
| AskHuman 的 DSH bundle | `integrations/dsh/`，含 `package.json`、`cordis.patch.yml`、Host 模块、双语 locale、图标和 README | 订阅 Cordis、维护 profile 路由、调用桥接命令、校验答复、跟随 Host 生命周期。根目录可打包。`engines.dsh` 首次只声明已验收的版本。 |
| AskHuman CLI 与客户端 | `src-tauri/src/cli/dsh_bridge.rs` 和现有客户端模块 | 规划内部 `AskHuman __dsh-bridge` 命令，读取受限 JSON、调用本机 IPC，输出带版本和 ID 的结果。正常 AskHuman CLI 和 MCP 参数继续沿用现有契约。 |
| AskHuman daemon | 专用接入模块加现有 Status、Recover、普通问答 handler | 校验 profile 启用和调用，规范化 project，交给现有 Coordinator、历史和渠道。支持停止及同 call ID 恢复。 |
| 已有渠道客户端 | 现有 Popup、iOS 和 IM 问答；有必要时扩充可选校验元数据 | 复用普通问答与撤卡，展示 DSH 来源，校验选择与纯文本约束。首版继续用现有问答 UI。 |

bundle 的 Config 草案为 `enabled=false`、`executable`（用户指定的稳定 AskHuman 绝对路径）、`sessionIds`（未指定时为该 profile 的普通根会话）。profile 的本机标识由 DSH profile 根规范化后在 AskHuman 中显式登记，首次登记生成稳定随机 `bindingId`，到卸载撤销前保持稳定。路径、会话 ID 从 Host 运行时取，配置只表达接管授权。预览拟提供 `AskHuman dsh enable --profile-dir <absolute-dir>`、`AskHuman dsh status --profile-dir <absolute-dir>`、`AskHuman dsh disable --profile-dir <absolute-dir>`，通过现有用户私有配置写入方式更新登记。`disable` 禁止后续接单并按绑定撤销还在等待的调用，保留稳定 `bindingId` 及历史归属供重新启用。若 Host 无可验证 profile、受管进程执行世界与本机 AskHuman 目录不一致，或本机绑定撤销，保留原生答题器。生产包通过 DSH Plugin Manager 安装。AskHuman 负责本机授权与版本诊断，DSH 管理 bundle 安装启用，两个发布件分别升级。 Host bundle 规则（`packages/preset/agent-preset/skills/dsh-doc/references/host-plugin.md`） · DSH 配置归属（`packages/preset/agent-preset/skills/dsh-doc/references/configuration.md`）

**本机信任模型。** 首版走 AskHuman 现有用户私有 socket/pipe，同一账户内由用户登记 profile，隔离普通 DSH 参数和 MCP 参数携带的同名字段。`__dsh-bridge` 受控地接收来自 Host 的上下文，daemon 在收单时重新验证登记。此授权的边界是 OS 用户，拥有同用户任意文件/进程权限的代码属于同一信任域。等实现远程控制时再设计独立的连接身份与命令授权。 [AskHuman 进程和 IPC 边界](../architecture-invariants.md#process--ipc-topology)

## 3. 问答接口

### 3.1 路由与保真

Host 注册 `user-questions/request` waterfall 的前置监听器。申领条件同时满足以下各项：当前配置已启用，`request.agent` 为注册表中的当前实例、非委派子会话、落在配置范围内；`wait` 缺省；所有题目没有 `intent`；批次可映射；本机桥通过预检。未申领即调用 `next()`。任何路由判定均先于卡片创建，启用后不会在同一道提问上同时打开 Web 原生卡和 AskHuman 卡。Web 只看到工具等待，AskHuman 是此时的答题入口。 DSH 请求类型（`packages/interaction/user-questions/src/types.ts`） · DSH 根会话检查（`packages/interaction/user-questions/src/index.ts`）

- 首批支持全批同一种选择模式的有选项题和自由文本题。带选项的单选题只接受一个选项或自由文本，多选题可组合选项与自由文本。只有自由文本的题目不参与批次模式计算。混合选择模式、空白或重复 ID、归一化后有冲突的标签，整批走原生 DSH。保留可自由输入和跳过的语义，映射测试须覆盖 AskHuman 单选 UI 在「自定义」下不会保留旧选项。
- 问题标题、题干、详情及选项描述放入各自的问题展示文字，按安全的纯文本顺序呈现，选项显示标签保持原样。映射必须基于不可变原始批次与索引。超过选定渠道已支持的表示长度时遵循已有渠道能力和失败呈现，接管前已知不能保真的批次走原生 DSH。
- AskHuman 在提交终态前按原始批次验证，允许用户改正并重新提交。按现有问答卡提供纯文字回复能力。附件、带段落批注、待办指令这类超出工具输出版式的输入，在支持的渠道客户端隐藏或拒绝，daemon 统一拒绝无效结果并保留原卡。缺项表示跳过，只有实际用户作答能形成 `answers`。初版沿用 Away/Mute 是否阻止通知的规则，若 AskHuman 给出系统自动答复，DSH 显示「AskHuman 暂停了此问题」工具错误，避免模型误作人类确认。产品帮助要写清这项行为。 [AskHuman 题目模型](../../src-tauri/src/models.rs:224) · [AskHuman JSON 的索引行为](../../src-tauri/src/cli/output.rs:427)

### 3.2 子进程协议 v1（草案）

通过受管子进程直接执行固定 argv `[executable, '__dsh-bridge']`。stdin/stdout 用 UTF-8 NDJSON，stderr 单独输出诊断。进程启动只继承必要环境，用经校验的本机目录。题面、结果和身份均由管道传输。每次工具调用先生成一个随机 `operationId`。Helper 在存续期间按原 `Call` 恢复连接，重连复用其 ID、凭据和正文。Helper 本身崩溃后 Host 本期不重启该调用，只给出未知终态并触发清理。问题正文与选项只可出现在 `ask` 中。

```text
Host -> Helper   check(version, profileDir)
Helper -> Host   ready(version, bindingId) | rejected(reason, submitted=false)
Host -> Helper   ask(operationId, sessionId, sessionCwd, cwd, questions)
Helper -> Host   accepted(operationId, requestId)
Helper -> Host   final(operationId, status, answers?)
Host -> Helper   delivered(operationId)
Host -> Helper   cancel(operationId)
Helper -> Host   final(operationId, status=aborted)
```

`questions` 使用已验证的 `id/question/header/detail/options[label,description]/multiSelect`。`sessionCwd` 取会话最初项目目录，`cwd` 取 `workingDirectory.get(agent.session)`，daemon 使用既有 project key 算法计算稳定归类，防止 `chdir` 将同一会话挂到另一个项目。Helper/daemon 各自验证帧版本、字段范围与 ID，每条 Helper 管道只接一个 `ask`，恢复握手拒绝同一 ID 对应不同正文。拒绝重复题目/索引、越界、非法组合和未知结果码。进程绑定 Host 和请求取消信号。预检和停机等待先按各 5 秒设计，正式值以隔离集成测量确认。正常等人期间可持续阻塞。桥接版本或能力不匹配时返回结构化原因。 DSH 工作目录契约（`packages/session/working-directory/README.md`） · [AskHuman 项目归类](../../src-tauri/src/project.rs:46)

| 状态 | 事实和动作 |
|---|---|
| 未提交 | 本地验证未过、程序缺失、未登记、不兼容或明确收到提交前拒绝时，由仍存活的请求调用 `next()` 一次。 |
| 已提交 | daemon 接受后分配 AskHuman `requestId`。AskHuman 拥有渠道和投递。直到明确终态，DSH 不再展示第二张卡。 |
| 人工答复 | 通过 daemon 协调首答及校验，将题目/选项索引映射回 DSH 的 ID/标签，在 Host 校验并确认该请求仍存活后发送 `delivered`，再返回 `{answers}`。Helper 收到才向 daemon 确认 Host 已接收。该回执只确认桥接交付，DSH 自行提交工具结果，AskHuman 历史独立记录首答。 |
| 人工取消 | 返回 DSH 的 `ASK_CANCELLED`，不返回默认选项。 |
| DSH 取消或停用 | 停止向 DSH 交付，显式发送 `cancel`。优先等待恢复协议撤销回执，截止后终止受管子进程，由 daemon 的连接/进程归属规则清理。取消后忽略旧回执。已有人工首答可保留在 AskHuman 历史。 |
| 自动答复 | 返回可识别的工具错误，区分 Away、Mute 和通道不可用，不构造人类答案。 |
| 结果未知 | 写入开始后遇断连、超时或非法回执，先按原恢复身份对账。对账失败，工具返回「AskHuman 投递状态未知」。禁止用新 ID 重发或 `next()`。 |

### 3.3 复用 AskHuman 恢复与存储

- Helper 在发送 `ask` 前读 daemon Status，检查兼容的恢复能力和独立 `dshBridgeVersion`。新增接入仅在能力匹配时发送，避免旧进程收到未知变体。复用恢复模块 `Call`、`Submit`、`Resume`、`Cancel`、`Delivered` 的持久语义。按现有 daemon 换代规则重连，避免凭 helper 二进制指纹要求旧 daemon 让位。编码时若需要 DSH 专用准入帧，在能力协商后进入同一恢复存储，而不是另建请求或渠道数据库。 [IPC 协议版本](../../src-tauri/src/ipc/mod.rs#L20) · [恢复调用与回执](../../src-tauri/src/daemon/recovery.rs)
- AskHuman 对 DSH 问答保存稳定会话键 `dsh:<bindingId>:<encodedSessionId>`。沿用项目和会话历史索引，原始 DSH ID 只供 Host 上下文关联，活动 Host/插件实例用临时 ID。首版问答不自动登记为活跃控制会话。后续控制连接再持有代次并授权动作。DSH 不参与普通 CLI 的文字指纹合流与五分钟重放，只使用同一恢复调用身份收敛。Away/Mute 仍按会话归属判定，与 `nativeRequestId` 分开。 [问题判重](../../src-tauri/src/daemon/ask_dedup.rs:25) · [Away 判断](../../src-tauri/src/daemon/away.rs:416) · [持久化同一调用的准入](../../src-tauri/src/daemon/recovery.rs:534)
- 预期无需改 SQLite 表。若 `TaskRequest` 增加 DSH 来源/约束元数据，默认 `None` 并省略序列化，锁定旧任务序列化和哈希。未通过新桥接准入的请求不能声明 DSH 来源。评审旧 daemon 能否恢复包含 DSH 约束的在途任务，若会忽略约束，禁止向该版本即时接班，走排空或遵循恢复版本协商。数据库若实际改结构，按项目约定新增事务迁移和固定版本夹具。 [恢复存储](../../src-tauri/src/daemon/recovery.rs) · [Daemon 换代](../../src-tauri/src/daemon/runtime/live_update.rs)

## 4. 实施工作包

| 工作包 | 责任范围 | 依赖与完成条件 |
|---|---|---|
| W0　固定契约 | 双方一起评审。创建版本化 JSON 夹具，覆盖题目、索引、取消、未知、断线。确认 DSH 诊断码、纯文本约束在三种默认渠道的提交点、旧 daemon 换代的协商行为。 | 先做。输出一份接口夹具和针对当前 runtime 的证据，收敛第 3 节仍待确认的接入签名。 |
| W1　AskHuman bridge | Rust CLI、Status 能力、调用准入、取消及恢复、会话键和历史、共用渠道终态校验。正常 CLI 和 MCP 用新旧端成对回归。 | W0。先用脚本驱动真实私有 daemon 打通检查、原请求恢复、答复、自动答复及撤卡。 |
| W2　Host bundle | DSH 增量注册、会话及有效目录提取、纯函数映射、结构化协议客户端、退出清理。与 W1 各拿一端夹具可并行。 | W0。以安装版 Cordis 和原生工具启动集成测试。通过 Gateway 按序注册、选择性路由、失效后原生回退。 |
| W3　合并与预览 | 打包后在隔离 DSH Web profile 安装验证，使用私有 AskHuman daemon、真实弹窗、独立测试远程渠道。整理双语安装、状态和回滚文档。 | W1、W2。A1–A8 有证据后才标预览版兼容。首期只有本地问答能力入口。 |
| W4　状态和反向控制 | 独立的认证长连接、能力注册、代次隔离和游标续读。观察 `turn/end` 等持久事件，增加 Watch，复用 AskHuman 控制 operation ID 与 DSH `sessionController`。远程 `steer` 同回合接续，常规 follow-up 开新回合。 | 以 W3 会话身份为前提。先交付只读状态/Watch，再验远程插话和主动 Stop；回执区分已受理、已消费、已结回合和未知。自然结束确认已通过 Host 的 `agent/turn-stopping` 单独交付。 |
| W5　扩展 | 新建/Fork/取消、定时题、计划与一次性审批各自立项。Fork 绑定持久游标；迟答走 `userQuestions.answer`；权限沿用 DSH 一次性审批审计，未知时拒绝放行。 | 各自补齐平台、状态机和授权测试后启用。 |

## 5. 验收与回滚

| 验收项 | 做法和可观察结果 |
|---|---|
| A1 安装与接管 | 在隔离 Web profile 中由 Plugin Manager 安装打包后的 bundle。`application: applied` 且插件元数据正确。默认禁用时从 Web 回答，启用指定 session 后在浏览器断开时从 AskHuman 回答。未选会话及定时/计划题由原生路由处理。 |
| A2 内容保真 | 合成一个多题批次，含中文、重复题面不同 ID、标题/描述、多选、自定义、跳过。卡片看到相同语义，DSH 捕获完全一致的 ID/标签/文本；单选、多选混合批次整批从 Web 回答。 |
| A3 会话隔离 | 两个项目各问同样的题，换子目录后历史项目不漂移。两个 profile 输入同 session ID、同题时，各自产生一张卡。伪造身份、委派子 Agent 和未启用 profile 不发 AskHuman 卡。 |
| A4 首答与约束 | 两渠道对同一请求并发作答，只产生一个终态和一条历史记录。非法答案、附件和不允许的指令在投票前拒绝。相同题面发起两个独立调用均需要人工答复。Away/Mute 场景得到专用错误并无人工答案。 |
| A5 停止与迟答 | 单测验证主动 cancel，私有 daemon 冒烟覆盖工具中止、bundle 停用、Helper 被杀、已开始写入但回执丢失。验证撤卡和迟答无效，无活跃请求泄漏、无第二张卡。模拟已提交/未提交两种断线，分别验证状态未知与 native fallback。 |
| A6 进程换代 | 有待答时交换兼容的私有 daemon，保留原卡及请求 ID，完成后一条历史。停止与换代竞态仍撤卡。换成不支持 DSH 能力的版本，已提交请求安全排空，新请求由原生路由接管。普通 CLI/其他 Agent 在途请求继续工作。 |
| A7 兼容与监测 | 使用旧二进制、未配对 profile、缺程序、已撤销授权测试预检。验证旧 IPC/恢复夹具、原 CLI/MCP。日志可按 call/request ID 对账，排查日志不含题面、目录全文、答案和凭据。 |
| A8 实际用户体验 | 一个原生桌面弹窗加一条独立远程测试渠道作答和撤卡。核对本地化标签、DSH 来源与项目。每个声称支持的 OS 记一组结果，机器人与手机分别记录。 |

计划的检查入口如下。W0–W2 创建对应命名的用例和脚本。回环 daemon 脚本沿用现有回环 Telegram 夹具，只在该环境随机创建数据目录和端口。Rust、前端、真实宿主、实际渠道独立记录验证结果。 [已有渠道夹具](../../scripts/away-escalation-smoke.mjs:14) · [开发实例与隔离安装](../../src-tauri/src/development/verification.rs)

```sh
node scripts/machine-health.mjs
cargo test --manifest-path src-tauri/Cargo.toml dsh_bridge
cargo test --manifest-path src-tauri/Cargo.toml daemon::recovery
node --test integrations/dsh/test/*.test.mjs
pnpm run typecheck
node --expose-internals scripts/dsh-bridge-smoke.mjs --askhuman "$ASKHUMAN_TEST_BINARY" --dsh-install "$DSH_TEST_INSTALL"
git diff --check
```

功能实施后用项目安装脚本构建验证，目标选择本树 Dev Instance 或经确认的部署环境。先隔离安装，A1–A8 完成后再决定试用 profile。回滚从 DSH 停用 bundle 开始，等待在途撤卡，然后撤销 AskHuman profile 登记。历史保留。若回滚 AskHuman 二进制，先排空有新约束的在途请求，并验证旧端可读取当前数据。回滚只影响 DSH adapter，MCP 和其他 Agent 集成照常。

## 6. 预览产品假设

1. **初次启用的范围。** 推荐预览只在显式配置的一个 profile 开启；该 profile 默认接管普通根会话，并支持 session ID 缩小到单个会话。这样浏览器离线时也有明确路由。
2. **首个预览验收端。** 推荐 Linux DSH Web Standard 加真实桌面弹窗及一个用户指定的独立远程渠道。macOS 和 iPhone 实测完成后分别声明支持。

开工顺序为 W0 → W1/W2 → W3。首个合并点是启动隔离 profile 后可以从 AskHuman 完成一次正常答复、一次 DSH Stop 撤卡，并证明普通 Web 问答与旧 AskHuman 仍可用。

## 7. 实施状态（2026-11-30）

W0–W2 的代码、共享夹具和独立测试已落地。W3 的隔离安装、真实 Host 组成、端到端冒烟和 NixOS 桌面作答已通过。网页 Stop 已验证能撤回待答桌面弹窗。独立 Telegram bot 已通过作答与撤卡，其他真实外部渠道仍待验收。预览版兼容声明尚未发布。

| 工作包 | 状态 | 已核验 |
|---|---|---|
| W0 固定契约 | 完成 | `scripts/fixtures/dsh-bridge-v1.json` 被 Rust 与 Host 测试共同读取；帧、索引、取消、未知、断线和旧二进制回退均有断言。 |
| W1 AskHuman bridge | 完成（Linux 隔离） | `dsh enable/status/disable`、Status `dshBridgeVersion`、私有 daemon 准入、恢复、取消、Away/Mute、IM 预校验和 popup/iOS 纯文本约束。 |
| W2 Host bundle | 完成 | 41 个 Node 测试；真实安装版 Cordis、`ask_user_question`、原生工具执行器、`subprocess-local` 和 `schemastery` 组成；bundle 不依赖 optional peer 或 `LocalSubprocessRuntime` 类身份，全新 profile 可直接安装；旧二进制、未授权 profile、未选会话、委派子会话和混合选择批次均回退。 |
| W3 合并与预览 | 部分完成 | 2026-11-30 真实 DSH headless → NixOS Dev Instance 弹窗的选项路径通过（见 [`dsh-dev-instance-test.md`](dsh-dev-instance-test.md) §10）；打包后的 `@askhuman/dsh` 在隔离 Web profile 中由 CLI 预装；真实 Host 的 `pluginManager/listBundles` 与 `listPlugins` 返回正确版本、启用状态、`fiberPhase=active`、中英标题/描述和 SVG 图标，`setBundleEnabled` 可实时停用并在两次重启后保持，再启用同样保持。真实浏览器中默认禁用时由原生 Web 卡作答；启用并把 `executable` 指向候选后，同一题不再出现原生卡，隔离 AskHuman daemon 收到 `accepted`，因该 headless 环境没有弹窗/IM 而以 `unavailable` 结束。隔离 Host 另通过回环 Telegram 完成答复、撤卡、迟答、双 profile 隔离和同代次 exec 换代。2026-12-01 用真实浏览器完成 NixOS 桌面弹窗作答，网页回传「选项 A」，浏览器里没有出现原生卡。网页 Stop 自动撤回待答弹窗，会话记录 `ASK_ABORTED`。用户确认 Plugins 页显示 AskHuman `0.1.0`。同日用独立 Telegram bot 完成一次「选项 B」作答与一次网页 Stop 撤卡。Slack、飞书、钉钉及 Plugins 页安装向导和视觉细节仍待验证。 |

核验命令与结果：

```sh
node scripts/machine-health.mjs
node --test integrations/dsh/test/*.test.mjs        # 41 passed
node node_modules/vue-tsc/bin/vue-tsc.js --noEmit   # passed
cargo test --manifest-path src-tauri/Cargo.toml --profile local-install --features custom-protocol dsh_bridge
# 11 passed
cargo test --manifest-path src-tauri/Cargo.toml --profile local-install --features custom-protocol 'daemon::recovery'
# 22 passed
cargo test --manifest-path src-tauri/Cargo.toml --profile local-install --features custom-protocol 'channels::'
# 54 passed
cargo test --manifest-path src-tauri/Cargo.toml --profile local-install --features custom-protocol 'models::tests'
# 35 passed
TMPDIR="$PWD/src-tauri/target/dsh-preview" node --expose-internals scripts/dsh-bridge-smoke.mjs \
  --askhuman src-tauri/target/dsh-preview/bin/AskHuman --dsh-install "$DSH_INSTALL_DIR" \
  --legacy-askhuman /absolute/path/to/old-AskHuman   # 12/12 cases
```

### 2026-12-01 A1–A7 本机验收

Host 单测 41 项、隔离冒烟 26 项和 Nix flake checks 11 项通过。隔离冒烟用 Alpha Nix 包的可执行映像，另用真实 Nix wrapper 和私有 profile 链接演练安装替换。[冒烟证据](../../src-tauri/target/dsh-preview/ahd-WF2G8z/evidence.json) · [Nix 检查](../../src-tauri/target/dev-instance-test/alpha.JSrLSQ/flake-check.log)

| 验收项 | 已核对 |
|---|---|
| A1 | Plugins 页在空白隔离 profile 安装本地 `@askhuman/dsh 0.1.0`，默认问答路由关闭。浏览器关闭后，桌面弹窗提交「选项 B」，DSH 持久化原问题 ID、单条工具结果和正常结束的回合。原生卡、接管和未选会话回退均实测。 |
| A2 | 真实 Host 与回环 Telegram 验证中文、多题重复文本、标题和描述、原始 ID、自定义文本、跳过和混合批次回退。 |
| A3 | 双 profile 同会话 ID 同题隔离、子目录项目归属、委派拒绝、未授权及撤销授权均覆盖。 |
| A4 | DSH Coordinator 使用真实 SQLite，从 `popup`、`telegram` 两个线程同时提交，只有首答持久化和交付，历史记录路径只调用一次。另验同会话同题独立作答，Away 和 Mute 均返回 `ASKHUMAN_AUTO_REPLY`。 |
| A5 | Web Stop、bundle 卸载、迟答和受理后真实 Helper 终止均通过。有回执和模拟丢失受理回执两种断线都返回 `ASKHUMAN_UNKNOWN`，只撤原卡并留一条取消记录。明确未提交回退由 Host 单测覆盖。 |
| A6 | 兼容 daemon 换代保留 DSH 与普通 CLI 原卡及身份。换代待处理时发送 Stop，原卡撤回，迟答无效。降级时旧版等已受理的 DSH 回答完成才接管，排空期间和接管后新 DSH 问题回到原生卡。 |
| A7 | 旧程序、缺程序、未授权和撤权回退，恢复夹具与 MCP 握手已覆盖。旧客户端直连候选 daemon、候选客户端直连私有旧 daemon 的 CLI 和 MCP 均完成作答。Away/Mute 日志只写状态，冒烟确认题面、项目路径、回复、操作员备注及 bot token 均未出现。 |

私有 Nix profile 从 `0.18.2` 切到 `0.18.3` 再切回，daemon PID 和历史均保留，Alpha wrapper 的 Wayland 弹窗通过。[换代日志](../../src-tauri/target/dev-instance-test/alpha.JSrLSQ/profile-switch-evidence/daemon.log)

本机候选保存在 [Nix 包](../../src-tauri/target/dev-instance-test/alpha.JSrLSQ/package/bin/AskHuman)与 [DSH bundle](../../src-tauri/target/dev-instance-test/alpha.JSrLSQ/bundle/askhuman-dsh-0.1.0.tgz)。Minos 的 [Home Manager 覆盖](../../src-tauri/target/dev-instance-test/alpha.JSrLSQ/minos-alpha.nix)将 CLI、systemd daemon、GUI host 和 managed integrations 指到同一个已测包，AskHuman 设置和 secret 文件引用与基础配置相同。两个 unit 和激活 manifest 均已实际构建。完整 generation 的构建计划还包含 DSH、浏览器、Telegram Desktop 等与 AskHuman 无关的更新。本轮替换和回滚在私有 profile 演练，日用 generation 218 仍运行 `0.18.2`。[入口对照](../../src-tauri/target/dev-instance-test/alpha.JSrLSQ/home-manager-entry-diff.json) · [完整 generation 构建计划](../../src-tauri/target/dev-instance-test/alpha.JSrLSQ/home-manager-build-plan.log)

### 自然结束确认

`@askhuman/dsh 0.1.2` 提供 `confirmStop`，默认关闭，沿用已启用 profile 和会话范围。Host 在主 Agent 的 `agent/turn-stopping` 等待已授权 AskHuman 绑定的答复。选择继续或回复后续指令时，`agent.steer()` 将已验证的人工输入交给同一回合；下一次自然结束可再次确认。DSH 已排队的消息及仍在续跑的 Goal 优先。收到 DSH 新输入、手动停止或插件停用时撤卡。没有可用答复时放行，避免把正常结束改为错误。

使用当前 Minos Alpha 的 DSH bridge v1 和普通问答卡，继续与结束只用现有文本及单选能力。隔离冒烟由真实 DSH Agent Loop 运行模拟模型，以回环 Telegram 作答并核对事件持久化。最终版 41 项 Host 单测和 30 项冒烟通过，新增场景覆盖原回合续跑并再次确认、DSH 新消息替代确认、手动停止撤卡以及输出截断放行。[Minos Alpha 冒烟证据](../../src-tauri/target/dsh-preview/ahd-eH5jZ5/evidence.json) · [隔离安装构建冒烟证据](../../src-tauri/target/dsh-preview/ahd-giYyCv/evidence.json)

Minos 日用 Web profile 已安装 `0.1.2`。用户批准只测试一个会话，该会话从真实 Telegram 选择继续后在原回合进入第 2 步，下一张确认卡收到空答复后正常结束。临时验证插件和 profile 授权已撤销，daemon 无待答请求。桌面未作为此次确认卡的答复渠道。[日用事件证据](../../src-tauri/target/dsh-preview/minos-stop.21ksrA/live-events-continued.jsonl) · [插件包](../../src-tauri/target/dev-instance-test/alpha.JSrLSQ/bundle/askhuman-dsh-0.1.2.tgz)

### 既有全量回归

全量前端 Vitest 2317 通过；全量 Rust 测试在同一隔离构建中 3792 通过、10 失败，失败项是 `gitutil`（测试内 `git commit` 无身份）、`prompts`（本机协作风格配置）和 inbox/git 既有环境相关用例，均不在本改动的模块内。`node --test scripts/*.node-test.mjs` 在 PATH 含 `rustc` 时 259 通过、34 跳过；首次 258 通过、1 失败仅因 `todo-sync-release` 找不到 `rustc`。独立 Telegram bot 的作答与撤卡已真机验证。Slack、飞书、钉钉及各渠道的边界文案仍缺真机覆盖。

已暂缓 A8 剩余实测和非 NixOS 平台实测。NixOS 桌面与独立 Telegram 的既有证据保留。PTC/ACP/headless/远程 Host 的支持验收仍待完成；W4 的只读 Watch 已在 Beta 实现，远程插话、主动 Stop 与游标续读仍待完成；W5 新建/Fork/审批/定时题/附件仍待完成。没有弹窗或 IM 的 headless 环境（例如 Dev daemon 从无 `DISPLAY` 的 shell 启动）里，已接受的 DSH 问题仍返回 `ASKHUMAN_UNAVAILABLE`，不会回退到原生卡；这是首版“接受后不再产生第二张卡”的既定行为，启用前应确认 AskHuman 弹窗或渠道可用。
