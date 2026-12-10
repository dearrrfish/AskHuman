# AskHuman for DeepSeek Harness

AskHuman can answer eligible `ask_user_question` requests from the desktop popup or a configured channel. Answers return to the DSH tool call that asked the question. AskHuman can also ask whether to continue when a root agent is about to finish its turn. Both features start off. The preview targets DSH Web Standard `0.2.2-rc.5` with DSH and AskHuman running on the same machine and OS account, and requires an AskHuman build that includes the DSH bridge.

## Set up

1. In **AskHuman → Settings → Agents → DeepSeek Harness → Details**, choose **Copy package path**. In the corresponding DSH profile, open **Plugins → Add plugin**, paste the path, and select **Install**, then **Enable now** on first install. The package comes from the installed AskHuman build. For a source checkout, you can also enter the absolute path to this directory or to a packed tarball.
   To update, use the same steps with the new AskHuman package path. DSH 0.2.2-rc.5 keeps the profile's plugin selection and takeover settings when installing a newer tarball from a different path.
2. In **AskHuman → Settings → Agents → DeepSeek Harness**, use **DSH profile** to select the target profile, then open **Details** to grant access. If the profile is absent from the list, select **Choose another directory…**. Browse to the folder or enter its absolute path and click **Use this directory**. `printf '%s\n' "$DSH_PROFILE_DIR"` in the target profile’s shell prints that directory. The CLI equivalent is `AskHuman dsh enable --profile-dir <absolute-directory>`.
3. Set **Question takeover** in that card, or in **DSH Web → Plugins → AskHuman** by opening the AskHuman component's settings. Choose **Off**, **Selected sessions** or **All**, then click **Save and apply**. **All** includes future eligible sessions. With **Selected sessions** and an empty selection, questions stay in DSH. Choose **End-of-turn confirmation** to receive confirmation cards in the same sessions. Both pages use the Host’s saved configuration. Desktop editing requires an authorized, connected local Host and an AskHuman build with settings-bridge support.
4. In the DSH plugin’s **Advanced settings**, choose **Automatic discovery** or enter an absolute path for **Specify manually**. Discovery searches absolute directories in the Host’s `PATH`. If the chosen executable is absent or incompatible, questions stay in DSH. Ask a regular blocking question from an eligible session to check delivery. Stop the turn in DSH to withdraw a pending card. The tray and Agent Console show read-only session status for authorized profiles.

On desktop, **Choose sessions** opens a picker grouped by DSH workspace. Search by session title, workspace name, path or session ID, or show only selected sessions. The Host searches across all eligible sessions and loads results in pages. **Confirm selection** updates the draft in Settings. **Save and apply** sends the draft to the Host. With an older settings bridge, the picker indicates that search is limited to the available session list.

For manual configuration in the profile’s `cordis.patch.yml`, use `enabled`, `sessionIds`, `confirmStop` and `executable`. Omitting `sessionIds` or setting it to `null` covers all eligible sessions, and `[]` covers zero. An omitted or empty `executable` uses discovery.

Timed questions, approvals, plan reviews and unsupported batches follow the native DSH flow. Eligible batches contain up to 12 questions with up to 12 options each and use one selection mode. A reply can include selections and up to 8 KiB of plain text across the batch. Attachments, passage notes and todo actions are not available for these questions.

Channel limits apply to the card itself:

- Telegram cards are limited to 4,096 characters. Text that starts with `/` is treated as a bot command, so send it without the leading slash or use the card buttons.
- Slack refuses a card whose question section would exceed 2,900 characters, and its checkbox labels are limited to 75 characters. That surface is skipped rather than showing truncated content.
- Feishu and DingTalk trim surrounding whitespace from custom text.

Enable routing only while the AskHuman desktop popup or a configured channel is available. After AskHuman accepts a question it owns delivery; if no surface can answer, the tool reports `ASKHUMAN_UNAVAILABLE` and DSH does not show a second native card. If AskHuman sends an automatic reply while you are away or muted, the tool reports a paused question. An uncertain delivery after submission returns a tool error to prevent two answer cards for the same request.

## Confirm turn completion

Set `confirmStop: true` with `enabled: true` for the same `sessionIds` scope. When an eligible root agent reaches a natural stop, AskHuman sends a card with an excerpt of its latest response to the configured channels. Select **Continue conversation** to ask the agent to keep working on the current task, or send a text reply to give a specific instruction. Both continue in the same turn, and the next natural stop can ask again. **End conversation** or **Skip** lets the turn close. On Telegram, tap **Submit** after selecting an option or replying with text. The question and option labels follow the AskHuman language setting, so the card, the channel controls such as **Submit**, and your own interface all speak the same language. An older AskHuman that does not report its language keeps the Harness Host locale.

Queued Harness input and armed goals take precedence. A new Harness message, manual Stop, or unloading the plugin withdraws a waiting card. With an automatic reply, no available delivery, or 24 hours without a reply, the turn closes on its own. Model errors, token truncation, delegated sessions and tool-driven turn conclusions do not ask for confirmation. The card uses the existing DSH bridge and supports its text and selection actions. Set `confirmStop: false` to turn off completion confirmation alone.

## Turn off

Switch off AskHuman in **Plugins** to disconnect the Host and cancel pending bridge requests. To remove the profile from Watch and disallow question routing, click **Revoke access** in AskHuman Settings or run `AskHuman dsh disable --profile-dir <absolute-directory>`. AskHuman retains reply history.

## 中文设置

1. 在 **AskHuman → 设置 → Agents → DeepSeek Harness → 详情** 点击 **复制包路径**。在对应的 DSH 配置档打开 **插件 → 添加插件**，粘贴路径并安装。首次安装时点击 **立即启用**。安装包随 AskHuman 一起分发。使用源码时，也可以输入本目录或打包文件的绝对路径。
   更新时复制新版 AskHuman 的包路径，走同一个「添加插件」入口。DSH 0.2.2-rc.5 安装来自不同路径的新包时会保留插件启用状态和接管配置。
2. 在 **AskHuman → 设置 → Agents → DeepSeek Harness** 的 **DSH 配置档** 下拉框选择目标配置档，打开 **详情** 并授予权限。列表未找到时，选择「选择其他目录…」，浏览到目标文件夹，或填写绝对路径后点击「使用此目录」。在目标 profile 的 DSH shell 工具调用中执行 `printf '%s\n' "$DSH_PROFILE_DIR"` 可查看该路径。也可用 `AskHuman dsh enable --profile-dir <绝对目录>` 授权。
3. 在该设置卡，或 **DSH Web → 插件 → AskHuman** 中打开 AskHuman 组件的设置，配置 **提问接管**。选择 **关闭**、**指定会话** 或 **全部**，再点 **保存并应用**。全部包括今后创建的符合条件的会话。指定范围为空时，提问仍由 DSH 处理。两边共用 Host 保存的配置。桌面设置需要已授权、已连接的本机 Host，以及支持设置桥接的 AskHuman 版本。
4. 在 DSH 插件的 **高级设置** 中，程序路径可选 **自动发现** 或 **手动指定**。自动发现只搜索 Host `PATH` 中的绝对目录。手动指定时填写程序的绝对路径。程序缺失或不兼容时，提问由 DSH 处理。配置生效后，可从接管范围内的会话发起普通阻塞问答。托盘和 Agent 控制台提供已授权 profile 的只读会话状态。
5. 打开 **回合结束确认** 后，确认卡沿用同一会话范围。主 Agent 自然结束前，AskHuman 会把最后回复的摘录和确认卡发到已配置的渠道。选择「继续对话」或直接回复后续指令会在原回合继续，下次自然结束时可再次确认。选择「结束对话」或「跳过」即可关闭回合。在 Telegram 上，选择选项或回复文字后，还需点击「提交」。题面和选项跟随 AskHuman 的语言设置，与「提交」等渠道按钮及你的界面保持一致；旧版 AskHuman 不上送语言时仍用 Harness Host 的区域设置。
6. 已排队的 DSH 消息和已激活的 Goal 优先。等待期间发来新的 DSH 消息、点击停止或停用插件会撤回确认卡。离开或静音自动回复、没有可投递渠道、24 小时未回复时会放行。模型错误、输出截断、子 Agent 和工具主动结束的回合不发确认卡。设置 `confirmStop: false` 可单独关闭结束确认。在 **插件** 中关闭插件包后，可用 `dsh disable --profile-dir` 撤销本机登记。AskHuman 保留答复历史。

在桌面点击 **选择会话** 可打开按 DSH 工作区分组的弹窗。可按会话标题、工作区、路径或会话 ID 搜索，也可仅看已选。Host 搜索全部符合条件的会话并分批返回结果。点击 **确认选择** 更新草稿，点击 **保存并应用** 才写入 Host。旧版桥接会提示搜索仅限已加载的会话列表。

定时问题、权限审批、计划审阅和无法完整转接的题目继续由 DSH 处理。可转接的批次最多 12 题、每题最多 12 个选项，整批使用同一种选择模式；答复可含选项和最多 8 KiB 纯文本。附件、段落附注和待办动作不可用。Telegram 卡片上限 4,096 字符，以 `/` 开头的文字会被当作命令；Slack 的题目区超过 2,900 字符或复选标签超过 75 字符时跳过该渠道，不显示截断内容；飞书和钉钉会去掉自定义文本首尾空白。启用前请确认 AskHuman 桌面弹窗或已配置的渠道可用：AskHuman 接受问题后由它负责投递，若没有任何答题面，工具会返回 `ASKHUMAN_UNAVAILABLE`，DSH 不会再显示第二张原生卡。离开或静音期间，AskHuman 的自动回复会让工具报告问题已暂停。提交后无法确认投递状态时，工具会返回错误，避免同一个请求产生两张答题卡。

## Verified scope

The integration is verified on Linux with DSH Web Standard `0.2.2-rc.5`, an isolated profile and a private AskHuman daemon. The packed bundle installs, enables, disables and survives a Host restart; a real installed Cordis Host routes eligible questions and preserves the tool call, question IDs, labels, custom text and skipped questions. Read-only Watch reports running, waiting and idle sessions, hides them when local authorization is revoked, disconnects on plugin unload, and recovers after a compatible daemon replacement. A private Sway session verified the native tray submenu and Agent Console list. Pointer testing in a private X11 display verified profile selection, grant and revoke in the native Settings window. The CLI confirmed the stored authorization after each click.

The end-to-end fixture uses a loopback Telegram Bot API, not a real remote bot. A real browser session on NixOS Wayland used the native Web card with routing off and returned a desktop popup answer with routing on. Clicking Stop in the browser withdrew a pending desktop popup and recorded `ASK_ABORTED`. The Beta bundle passed live Telegram answer delivery and card withdrawal on browser Stop using a dedicated bot and a private DSH Web profile. The desktop natural-Stop confirmation card is verified with a private Sway session, a real headless DSH agent and a mock model. Hosted macOS CI and non-Linux device tests remain pending.

## Local verification

From the repository root, run `node --test integrations/dsh/test/*.test.mjs`, `node --expose-internals scripts/dsh-bridge-smoke.mjs --askhuman <installed-AskHuman> --dsh-install "$DSH_INSTALL_DIR"`, and `npm pack --dry-run ./integrations/dsh`.
