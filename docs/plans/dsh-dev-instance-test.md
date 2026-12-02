# Dev Instance × DSH × NixOS 验收方案

> 状态：方案，尚未执行。关联 [DSH 一等集成实施计划](dsh-agent-integration.md) §7 和 [PROGRESS 待验收项](../PROGRESS.md)。
> 目标不是再跑一遍协议夹具，而是用本仓库的 Dev Instance 在真实 NixOS/Wayland 桌面上补齐 DSH → AskHuman 弹窗这段证据。

## 1. 目标与边界

要证明四件事：

1. `AskHuman dev enable` + `./scripts/install.sh` 在 NixOS 上建立的本树实例与正式 daemon/渠道完全隔离，并能打开真实弹窗。
2. 真实 DSH Host（不是模拟器）通过 `@askhuman/dsh` 把 `ask_user_question` 路由到该 Dev Instance，弹窗完成选项、自定义文字、跳过、取消和 Stop 撤卡。
3. NixOS 的 Wayland/WebKit、GSettings、GUI 启动环境和 systemd 用户服务不会让 Dev Instance 串到正式实例，也不会因缺少 Nix wrapper 环境而白屏/崩溃。
4. 失败路径可回退：旧 AskHuman、未授权 profile、未选会话、委派会话、混合选择批次和 DSH 停用插件仍走原生流程。

不做：真实 IM 渠道、macOS/iOS/Windows、W4/W5、生产 profile 安装、真实模型计费调用。

## 2. 当前环境事实

| 项 | 值 |
|---|---|
| 系统 | NixOS，Wayland 会话；`DISPLAY=:0`、`WAYLAND_DISPLAY=wayland-1`、`XDG_SESSION_TYPE=wayland` |
| 正式 AskHuman | `/home/yjin/.local/bin/AskHuman` → `/etc/profiles/per-user/yjin/bin/AskHuman`，Nix 包 `0.18.2` |
| 候选 AskHuman | `src-tauri/target/dsh-preview/bin/AskHuman`，`0.18.3`，能力 `dshBridgeVersion:1` |
| DSH | `dsh 0.2.2-rc.5`，runtime 根为 `$DSH_INSTALL_DIR/../..`（当前 `.../lib/deepseek-harness`） |
| 当前 Dev Instance | `.askhuman-dev/` 存在但 `AskHuman dev status` 显示 **not enabled**；`bin/`、`home/` 是旧空目录 |
| GUI | 有真实 Wayland 会话；agent 沙箱可读环境变量，但不保证能获得窗口焦点，弹窗点击由用户完成 |
| systemd | agent 沙箱内 `systemctl --user` 连不上用户 bus；涉及生产服务状态的命令由用户在普通终端执行 |

## 3. 安全边界

- 只使用本树 `.askhuman-dev/` 和 `src-tauri/target/dev-instance-test/`；不写 `~/.askhuman`、不写正式 DSH profile、不安装到 `~/.local/bin`。
- 所有 DSH 命令都带隔离的 `HOME`、`DSH_HOME`、`DSH_AGENTS_HOME`、`XDG_*`、`TMPDIR`；禁止在未隔离环境执行 `dsh web`（它会改写 `~/.dsh/profiles/web/cordis.yml`）。
- 不复制正式 DSH 凭据、不读钥匙串、不使用真实模型；用 DSH 自带的 `@deepseek-ai/dsh-llm-mock-server` 产生一次 `ask_user_question` 工具调用。
- 生产 daemon、systemd 服务、正式渠道和正式 GUI Host 在测试前后保持同一 PID/状态；发现变化立即停止并报告。
- 不把 Nix store 里的候选二进制复制到别的机器；Dev 二进制只在本机测试。
- 清理时先确认绝对路径，再执行 `dev disable --purge` 和删除测试根；不使用通配符删除。

## 4. 测试拓扑

```text
DSH headless (isolated DSH_HOME, mock LLM)
  └─ @askhuman/dsh bundle
       └─ AskHuman __dsh-bridge (dev bin via NixOS wrapper)
            └─ dev daemon (ASKHUMAN_HOME=<worktree>/.askhuman-dev/home)
                 └─ real AskHuman popup on Wayland

生产 daemon / 正式 GUI Host / systemd 服务：只读观察，不参与请求
```

DSH headless 用 mock LLM 发一次工具调用，不需要浏览器、模型账号或真实网络；弹窗仍是真实 WebKit 窗口。

## 5. 阶段与命令

### P0 — NixOS 与生产基线

在普通用户终端（不是 agent 沙箱）执行：

```sh
cd /home/yjin/codes/AskHuman
node scripts/machine-health.mjs
env | grep '^ASKHUMAN_' || true
AskHuman --version
AskHuman dev target                 # 期望 system，不是 dev
pgrep -af 'AskHuman.*(daemon|gui-host)' || true
ls -l ~/.askhuman/daemon.sock 2>/dev/null || true
systemctl --user is-active askhuman-daemon.service askhuman-guihost.service 2>/dev/null || true
```

记录：正式 daemon PID、正式 socket、两个 systemd 服务状态、当前 GUI Host PID。之后每一步都与这份基线比较。

**Gate P0**：没有 `ASKHUMAN_HOME` 泄漏；正式 daemon 可响应；Dev 未启用。

### P1 — 启用并安装 Dev Instance

使用候选 0.18.3 引导，避免正式 0.18.2 不认识新 manifest：

```sh
cd /home/yjin/codes/AskHuman
CANDIDATE="$PWD/src-tauri/target/dsh-preview/bin/AskHuman"
"$CANDIDATE" dev enable --system-binary /home/yjin/.local/bin/AskHuman
```

检查 `git status`：只应出现 `.askhuman-dev/`（gitignore）和必要的项目配置；DSH 不被 `dev enable` 识别，通常不会写项目 MCP。若出现不想要的项目配置，用 `dev disable` 清理后重新 enable。

在 Dev home 关闭托盘，避免与正式实例出现两个图标：

```sh
python3 - <<'PY'
import json, pathlib
p = pathlib.Path('.askhuman-dev/home/config.json')
data = json.loads(p.read_text())
data.setdefault('general', {})['menuBarIcon'] = 'off'
p.write_text(json.dumps(data, indent=2) + '\n')
PY
```

在 Nix 开发 shell 内构建并安装到本树：

```sh
nix develop '.?lfs=1' --command bash -lc '
  set -euo pipefail
  node scripts/machine-health.mjs
  ./scripts/install.sh
'
```

验证：

```sh
.askhuman-dev/bin/AskHuman --version          # 0.18.3
.askhuman-dev/bin/AskHuman --recovery-capabilities
.askhuman-dev/bin/AskHuman dev status
```

**Gate P1**：Dev 二进制存在；`dev status` 显示本树实例；正式 `~/.local/bin/AskHuman` 和正式 daemon 未被替换。

### P2 — 真实弹窗（不含 DSH）

在用户桌面终端运行，弹窗需要用户点击：

```sh
cd /home/yjin/codes/AskHuman
WEBKIT_DISABLE_DMABUF_RENDERER=1 \
  .askhuman-dev/bin/AskHuman dev ask --worktree "$PWD" --delivery local -- \
  "Dev Instance NixOS popup check"
```

用例：

- 单题选项：选一项提交，命令返回该选项。
- 自定义文字：不选选项，输入中文/空格/换行，确认原样到达。
- 单选互斥：先选选项再输入文字，选项应清除；先输入再点选项，文字应清除。
- 取消：弹窗取消，命令以取消结束，不产生答案。
- 第二次请求：确认同一 Dev daemon 可重复弹窗，不落到正式 daemon。

**Gate P2**：真实 Wayland 窗口可见、可输入、可提交；正式弹窗/正式 daemon 无变化。

### P3 — DSH headless + mock LLM + Dev 弹窗

#### P3.1 准备隔离根与测试 wrapper

```sh
cd /home/yjin/codes/AskHuman
TEST_ROOT="$PWD/src-tauri/target/dev-instance-test"
rm -rf "$TEST_ROOT"          # 执行前确认这是上面的绝对路径
mkdir -p "$TEST_ROOT"/{home,dsh,agents,config,cache,data,state,tmp,pkg}
```

NixOS 的正式包有 wrapper 设置 `WEBKIT_DISABLE_DMABUF_RENDERER`、`GDK_PIXBUF_MODULE_FILE`、`GIO_EXTRA_MODULES`、`XDG_DATA_DIRS` 和 `LD_LIBRARY_PATH`；Dev 二进制没有。测试先用最小 wrapper，至少设置 WebKit 的 DMA-BUF 规避：

```sh
cat > "$TEST_ROOT/askhuman-dev" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
export WEBKIT_DISABLE_DMABUF_RENDERER=1
exec "/home/yjin/codes/AskHuman/.askhuman-dev/bin/AskHuman" "$@"
SH
chmod +x "$TEST_ROOT/askhuman-dev"
```

若弹窗白屏、图标缺失或 GTK 报模块错误，再从正式 Nix wrapper 读取 `GDK_PIXBUF_MODULE_FILE`、`GIO_EXTRA_MODULES`、`XDG_DATA_DIRS`、`LD_LIBRARY_PATH` 并加入 wrapper；这是测试包装，不是产品修复。产品侧应另开任务决定是否为 Dev Instance 生成正式 wrapper，或把必要变量加入 DSH helper 的 allowlist。

#### P3.2 安装并登记 DSH 测试 profile

所有 `dsh` 命令都必须带隔离环境。先初始化 headless profile：

```sh
DSH_ENV=(env -i
  HOME="$TEST_ROOT/home"
  DSH_HOME="$TEST_ROOT/dsh"
  DSH_AGENTS_HOME="$TEST_ROOT/agents"
  XDG_CONFIG_HOME="$TEST_ROOT/config"
  XDG_CACHE_HOME="$TEST_ROOT/cache"
  XDG_DATA_HOME="$TEST_ROOT/data"
  XDG_STATE_HOME="$TEST_ROOT/state"
  TMPDIR="$TEST_ROOT/tmp"
  PATH="/etc/profiles/per-user/yjin/bin:/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin")

"${DSH_ENV[@]}" dsh headless --help >/dev/null
```

安装本仓库 bundle（离线/网络失败时，复制已验证的 `src-tauri/target/dsh-preview/web-home/profiles/web` 到 `$TEST_ROOT/dsh/profiles/headless`，并改 `package.json` 的 tarball 路径）：

```sh
npm_config_cache="$TEST_ROOT/npm-cache" npm pack ./integrations/dsh --pack-destination "$TEST_ROOT/pkg"
"${DSH_ENV[@]}" dsh plugin --profile headless add "$TEST_ROOT/pkg/askhuman-dsh-0.1.0.tgz"
```

登记 profile 到 Dev home：

```sh
ASKHUMAN_HOME="$PWD/.askhuman-dev/home" \
  "$PWD/.askhuman-dev/bin/AskHuman" dsh enable \
  --profile-dir "$TEST_ROOT/dsh/profiles/headless"
```

写测试 overlay（目标行已由 bundle 提供，不要重复 `insert`）：

```sh
cat > "$TEST_ROOT/enable.yml" <<YAML
- id: askhuman-dsh
  config:
    enabled: true
    executable: $TEST_ROOT/askhuman-dev
YAML
```

如果 headless profile 还生成标题或遥测请求，按 `dsh --profile headless --dump-config` 的实际 row id 追加 `disabled: true`，避免 mock 序列被标题请求消耗。

#### P3.3 启动 mock LLM

DSH 自带 `packages/test-support/llm-mock-server`。用 `$DSH_INSTALL_DIR` 推导 runtime 根（当前为 `.../lib/deepseek-harness`）：

```sh
DSH_ROOT="${DSH_INSTALL_DIR%/apps/cli}"
MOCK_KEY=not-a-real-key
[ -d "$DSH_ROOT/packages/test-support" ] || { echo "set DSH_INSTALL_DIR to the DSH apps/cli directory" >&2; exit 1; }
cat > "$TEST_ROOT/tool.json" <<'JSON'
{"questions":[{"id":"dev-popup","question":"Dev Instance NixOS：请在 AskHuman 弹窗回答","header":"Dev test","options":[{"label":"选项 A"},{"label":"选项 B"}],"multiSelect":false}]}
JSON
(cd "$DSH_ROOT" && node --import tsx packages/test-support/llm-mock-server/src/bin.ts \
  --host 127.0.0.1 --port 18080 --api-key "$MOCK_KEY" \
  --sequence tool_call_success,success \
  --tool-name ask_user_question \
  --tool-arguments "$(cat "$TEST_ROOT/tool.json")") \
  > "$TEST_ROOT/mock-llm.log" 2>&1 &
echo $! > "$TEST_ROOT/mock-llm.pid"
```

等待日志出现 ready 后，用固定端口 18080；若端口占用，改用空闲端口并同步 `DEEPSEEK_BASE_URL`。

#### P3.4 启动真实 DSH headless 并触发弹窗

```sh
env -i \
  HOME="$TEST_ROOT/home" \
  DSH_HOME="$TEST_ROOT/dsh" \
  DSH_AGENTS_HOME="$TEST_ROOT/agents" \
  XDG_CONFIG_HOME="$TEST_ROOT/config" \
  XDG_CACHE_HOME="$TEST_ROOT/cache" \
  XDG_DATA_HOME="$TEST_ROOT/data" \
  XDG_STATE_HOME="$TEST_ROOT/state" \
  TMPDIR="$TEST_ROOT/tmp" \
  PATH="/etc/profiles/per-user/yjin/bin:/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin" \
  DISPLAY=:0 WAYLAND_DISPLAY=wayland-1 XDG_RUNTIME_DIR=/run/user/1000 \
  DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus \
  ASKHUMAN_HOME="$PWD/.askhuman-dev/home" \
  DEEPSEEK_BASE_URL="http://127.0.0.1:18080/v1" \
  DEEPSEEK_API_KEY="$MOCK_KEY" \
  dsh --profile headless --patch "$TEST_ROOT/enable.yml" \
  "Call ask_user_question once, wait for the answer, then reply DONE."
```

真实 Host 执行 mock 的工具调用后，Dev daemon 应弹出真实 AskHuman 窗口。用户选择“选项 B”并提交。期望：

- 弹窗来源为 `DeepSeek Harness`，项目来自 DSH 会话 cwd，不是正式项目。
- headless 最终输出包含 `选项 B`；mock 日志出现第二次请求。
- `$TEST_ROOT/dsh` 的会话记录和 `.askhuman-dev/home/history.jsonl` 有本次请求，正式历史没有。

#### P3.5 变体

| 变体 | 操作 | 期望 |
|---|---|---|
| 自定义文字 | 不选选项，输入中文+换行 | DSH 工具结果原样包含文字 |
| 单选互斥 | 先选 A，再输入文字 | 选项清除；提交只有文字 |
| 跳过 | 不选不填，点提交 | 工具结果 `selected` 为空；不报错 |
| 取消 | 弹窗取消 | 工具结果 `ASK_CANCELLED`，无答案 |
| Stop | 弹窗等待时向 headless 发 `SIGINT`（模拟 DSH 回合停止） | 弹窗关闭，工具结果 `ASK_ABORTED`，迟答无副作用 |
| 插件停用 | DSH Web 的 Plugins 关闭 bundle | 待答弹窗撤回；新问题走原生流程 |
| 旧 daemon | 把 overlay 的 `executable` 换成正式 0.18.2 | 无 bridge 能力，原生流程，不弹 Dev 窗 |
| 未授权 profile | `dsh disable --profile-dir` 后重试 | 原生回退，不产生 Dev 请求 |
| 混合选择 | mock 的 `multiSelect` 与另一题不同 | Host 原生卡/错误，不路由到 AskHuman |

### P4 — DSH Web 原生卡与插件 UI（回归，可选但建议）

用隔离 DSH Web 和同一个 mock LLM 打开真实浏览器页：

- 插件 `enabled:false`：原生 Web 卡出现，选择后工具结果正确。
- 插件 `enabled:true`：原生卡消失，Dev 弹窗出现。
- Plugins 页显示 `@askhuman/dsh 0.1.0`、`fiberPhase=active`、中英标题/描述；停用/重启/再启用保持状态。
- 不在正式 `127.0.0.1:3080` 上做任何安装或切换。

### P5 — NixOS 专项检查

1. **Wayland/WebKit**：弹窗可见、可输入；若白屏，记录 `WEBKIT_DISABLE_DMABUF_RENDERER` 和 `GDK_BACKEND`，再试 `GDK_BACKEND=x11`。两者都失败则记为 NixOS 阻塞，不改生产。
2. **GSettings**：从 Nix dev shell 或包的 wrapper 提供 schema 和 pixbuf loader 路径，验证弹窗能加载主题、GTK 能读取 schema、pixbuf 能解码图标。
3. **systemd 隔离**：测试前后 `systemctl --user is-active askhuman-daemon askhuman-guihost` 不变；Dev daemon 不是 systemd 服务，不注册 unit。
4. **进程隔离**：`pgrep -af 'AskHuman.*daemon'` 中 Dev daemon 的 `ASKHUMAN_HOME` 指向 `.askhuman-dev/home`；正式 daemon 仍指向 `~/.askhuman`。
5. **socket 隔离**：Dev 使用 `.askhuman-dev/home/daemon.sock`；正式 `~/.askhuman/daemon.sock` 不被删除/替换。
6. **托盘**：`menuBarIcon=off` 后不应新增 Dev 托盘图标；`pgrep -af -- --gui-host` 只应看到正式宿主。
7. **Nix store**：Dev 二进制 RUNPATH 指向 `/nix/store`，不复制到其它机器；测试结束不 `nix-collect-garbage` 掉运行中的依赖。
8. **环境泄漏**：测试 shell 退出后 `env | grep '^ASKHUMAN_'` 仍为空；DSH 子进程的 `ASKHUMAN_HOME` 只通过显式 env 传递。

## 6. 证据清单

保存到 `src-tauri/target/dev-instance-test/evidence/`（gitignore）：

- P0/P1 前后正式 daemon PID、socket、systemd 状态、`AskHuman --version`。
- `dev status`、`--recovery-capabilities`、`install.log` 摘要。
- P2 弹窗截图/终端返回、取消结果。
- P3 mock LLM 日志、DSH headless stdout/stderr、AskHuman daemon 日志、history 片段、弹窗截图。
- P4 Plugins API/页面证据（如执行）。
- P5 `systemctl`、`pgrep`、`env` 前后对比。
- 失败项的完整错误和复现命令；不要只写“通过”。

## 7. 已知风险与前置决策

| 风险 | 影响 | 处理 |
|---|---|---|
| DSH helper 环境 allowlist 不含 `WEBKIT_DISABLE_DMABUF_RENDERER` | DSH 启动的 Dev daemon 在 Wayland 可能白屏/崩溃 | 本方案用测试 wrapper 规避；产品化前需决定加 allowlist 或生成正式 wrapper |
| Dev 二进制没有 Nix package wrapper 的 `GDK_PIXBUF_MODULE_FILE`/`GIO_EXTRA_MODULES`/`XDG_DATA_DIRS` | 图标、主题、文件对话框异常 | 最小测试先只加 WebKit 变量；异常时从正式 wrapper 取值补齐；不把测试 wrapper 当产品修复 |
| DSH mock LLM 的第一次请求可能是标题/模型列表，不是工具调用 | 序列错位，弹窗不出现 | 用 `--dump-config` 找到并禁用标题/遥测 row；按 mock 日志调整 sequence |
| headless profile 可能没有 `ask_user_question`/`user-questions` | P3 无法触发 | 回退到 DSH Web + 同一 mock；或先用 `dsh --profile headless --dump-config` 确认；不要改用真实模型 |
| agent 沙箱无窗口焦点/用户 bus | 弹窗无法自动点击、systemd 不可查 | 弹窗和 systemd 检查由用户在普通终端完成；agent 只跑 CLI/日志 |
| `dev enable` 自动识别客户端并写项目配置 | 工作树出现不想要的项目 MCP | enable 后检查 `git status`；不需要时 `dev disable` 后重来，或只保留 `.askhuman-dev` |
| 正式 0.18.2 与候选 0.18.3 的 recovery 兼容 | Dev 实例误连正式 daemon | 始终显式 `ASKHUMAN_HOME`；P0/P1 对比 PID/socket；旧 daemon 变体只读测试 |
| Nix 构建首次编译耗时/磁盘 | 安装失败或 target 膨胀 | 先 `machine-health`；`install.sh` 预算清理；必要时用 `seed-worktree-target.sh`（Linux 不适用 APFS clone，按实际磁盘处理） |

## 8. 清理

1. 关闭 DSH headless 和 mock LLM：`kill $(cat "$TEST_ROOT/mock-llm.pid")`，确认无子进程。
2. 停止 Dev daemon 并移除本树实例：`AskHuman dev disable --purge`（在 worktree 内；会保留正式实例）。
3. 确认测试根绝对路径后删除：`rm -rf "$TEST_ROOT"`。
4. 再跑 P0 的正式基线对比：正式 daemon PID/socket/systemd 不变，`env` 无 `ASKHUMAN_HOME`，`AskHuman dev status` 回到 not enabled。
5. 若执行过 DSH Web，确认隔离端口已关闭；不触碰正式 `3080`。

## 9. 执行顺序

建议先做 P0–P2（不依赖 DSH mock），确认 NixOS 弹窗和隔离成立；再决定是否投入 P3 的 mock/overlay 配置。P0–P2 通过前不要开始 P3，否则无法区分“Dev Instance 弹窗问题”和“DSH 路由问题”。

最小可交付证据：P0 基线 + P1 `dev status` + P2 一张真实弹窗截图/返回。完整验收：P3 的选项、文字、跳过、取消、Stop 五条，加 P5 隔离对比。

## 10. 2026-11-30 至 2026-12-01 执行记录（P0–P5 本机验收通过）

### 已完成

- **P0**：正式 `AskHuman v0.18.2`、正式 socket `~/.askhuman/daemon.sock` 存在；Dev 未启用。agent 沙箱内的 `systemctl --user` 仍无法连接用户 bus，生产服务状态需用户在普通终端确认；沙箱 PID namespace 也看不到正式 daemon 进程，只能通过 socket 和版本判断。
- **P1**：用候选 `0.18.3` 执行 `dev enable --system-binary /home/yjin/.local/bin/AskHuman`，再用已实现的 pinned Nix build env 执行 `./scripts/install.sh`（`nix develop` 在沙箱内被 `~/.cache/nix` 只读限制挡住，改用同一 dev shell 的已实现环境）。Dev 二进制 `0.18.3`，能力 `{"dshBridgeVersion":1,"maxSchema":5,"minSchema":1,"recovery":1}`，`dev status` 显示 enabled、build matches current inputs。正式 `~/.local/bin/AskHuman` 仍为 `0.18.2`。
- **P2**：真实 Wayland 弹窗两次成功：
  - 自定义文字：用户输入“没有选项可选，只有回复框”，Dev history `action=send`，答案原样保存。
  - 取消：用户点取消，Dev history `action=cancel`，无答案；CLI 输出取消确认提示。
  - 两次请求由同一 Dev daemon（pid 39）处理；Dev history 2 行；正式 history 最后一条仍为 `ab981116-c01e-4398-b8a1-c8899ab8ebd7`，正式 socket mtime 未变。
  - `dev ask` 只能发自由文本题，不能直接生成选项卡；直接带 `ASKHUMAN_HOME` 调用 `AskHuman -q ... -o ...` 被 Dev 保护拒绝（“Dev questions require dev ask or an isolated test profile”）。选项卡/单选互斥尚未在 P2 验证。

### P3 通过（选项路径）

2026-11-30 完成真实 DSH headless → Dev Instance 弹窗的选项路径：

1. **插件依赖**：bundle 不再导入 `@deepseek-ai/dsh-subprocess-local` 的类，也不再用 `instanceof` 判断运行时；改为能力检查（`spawn` + `resolveExecutable`）。`@deepseek-ai/schemastery` 改为普通 dependency。全新 profile `headless-clean` 用 `dsh plugin --profile headless-clean add askhuman-dsh-0.1.0.tgz` 安装成功（rc=0），`import('@askhuman/dsh')` 正常；不再需要把 runtime 的 peer 包链接进 profile。
2. **`invalidCall`**：不是 helper 协议或 birth 读取缺陷。agent 的 bash 工具与终端各自运行在独立的 bwrap PID namespace；从一个 namespace 启动 Dev daemon、从另一个 namespace 启动 DSH/helper 时，daemon 的 `process_alive(helper.pid)` 看不到 helper，于是拒绝 `invalidCall`。把 Dev daemon 和 DSH headless 放在同一个终端/namespace 后，预检 `ready`、`ask` 被 accepted。
3. **`noAnswerChannel`**：Dev 的 `validate_task` 对没有 `message.development` 的提问一律要求 test profile，DSH 桥任务被误拒；已让带 `dsh_origin` 的任务跳过该 Dev 测试门（桥自身有 profile binding 授权）。修复后 daemon 日志 `request ... accepted`，弹窗派发 `popup enabled=true ok=true display=true cfg=true dsh=true`。
4. **显示环境**：Dev daemon 必须在有 `DISPLAY`/`WAYLAND_DISPLAY` 的 shell 启动；从无显示环境启动时 daemon 会判定 `has_display=false`，只走 IM，最终 `noAnswerChannel`。本测试用 `DISPLAY=:0 WAYLAND_DISPLAY=wayland-1 XDG_RUNTIME_DIR=/run/user/1000` 启动。
5. **结果**：用户在弹出的 Dev 弹窗选择「选项 A」；DSH 工具结果 `{"answers":[{"id":"dev-popup","selected":["选项 A"]}]}`，Dev history 记录 `e35d67a2-c5ac-48c6-a6e4-f1c10c71e6ab`，来源 `DeepSeek Harness`，项目 `/home/yjin/codes/AskHuman`，daemon 日志 `accepted` → `done`。mock 的第二条回复是固定的 “mock response recovered”，不是字面 `DONE`；工具调用与答案回传已闭环。
6. **变体与 P4/P5**。P3 已验证自定义文字、跳过、取消和 Stop。P4 的原生卡与桌面弹窗均已回传选项。P5 补验 systemd、托盘和 GSettings，见下方执行记录。


### P3 变体（2026-11-30）

最终干净构建（Dev daemon pid 37，`DISPLAY=:0` / `WAYLAND_DISPLAY=wayland-1`）上完成：

| 变体 | 结果 |
|---|---|
| 自定义文字 | 请求 `b2ccdc21...`；工具结果 `selected: []`、`custom: "自定义文字"`；history `send`，`userInput` 原样保存。 |
| 跳过 | 请求 `b0f12a0d...`；工具结果 `selected: []`，无错误；history `send`，选项与文字都为空。 |
| 取消 | 请求 `6f5e5f1e...`；DSH 工具结果 `Error: The user cancelled the question in AskHuman.`；history `cancel`，无答案。 |
| Stop | 请求 `46544530...`；弹窗等待时向 DSH foreground process group 发 `SIGINT`，DSH exit 130；daemon 记录 `cli disconnected; cancelling` → `cancellation finalized`，history `cancel`。 |

未跑：单选互斥（先选 A 再输入文字）、插件停用、旧 daemon、未授权 profile、混合选择。证据见 `src-tauri/target/dev-instance-test/evidence/p3-variants.txt`。

### P4 隔离 DSH Web（2026-12-01）

- `enabled:false` 时，用户看到 DSH 原生卡并选择「选项 B」。会话 `session-ecfba867-b544-49f2-8722-2cfb18ada92e` 的工具结果为 `{"answers":[{"id":"dev-popup","selected":["选项 B"]}]}`，`isError=false`。工具结果已落盘，后续模型调用因 mock 序列耗尽而以 HTTP 500 结束。
- 同一个隔离 profile 以 `enabled:true` 重启，Web Host 和 Dev daemon 在同一 PID namespace。用户看到 AskHuman 桌面弹窗，网页无原生卡。Dev 请求 `f12c22aa-a8ec-4f76-a8cd-352e6db95ac9` 从 `accepted` 到 `done`，历史保存「选项 A」，来源为 `DeepSeek Harness`。Web 会话也收到「选项 A」，`isError=false`，回合正常结束。[P4 证据](../../src-tauri/target/dev-instance-test/evidence/p4-web.txt)
- 在网页点击「停止生成」后，待答桌面弹窗自动收起。Web 会话记录 `ASK_ABORTED`，回合由用户中止。Dev 请求 `c3011155-d6c3-4200-8bb9-9329d2567b14` 完成取消，历史只有一条 `cancel` 记录，答案为空。
- 用户确认隔离 Web 的 Plugins 页显示 AskHuman `0.1.0`。启停后的重启状态与中英文元数据已在 W3 通过 Host API 核对。

### P5 NixOS 检查（2026-12-01）

- Wayland 弹窗在 P3/P4 已完成真实交互。补验用同一个 `0.18.3` 候选二进制，在两个私有实例以 `GDK_BACKEND=wayland` 分别配置浅色和深色，弹窗均渲染并自动关闭。候选 RUNPATH 含 `/nix/store` 和测试 build/lib。
- `GSETTINGS_SCHEMAS_PATH` 和对应的 `XDG_DATA_DIRS` 由测试进程传入。Dev daemon 与 popup host 均继承路径，`gsettings` 读到桌面配色和 GTK 文件选择器 schema。使用 Nix wrapper 的 pixbuf loader cache 解码应用 PNG 和集成 SVG，均生成 32×32 PNG。验收范围是运行与解码，主题和图标未做像素对比。
- `systemctl --user` 直连失败，通过会话 D-Bus 读取 systemd 用户单元属性。Dev 启动前、运行中和停止后，正式 `askhuman-daemon.service` 与 `askhuman-guihost.service` 均为 `active/running`，MainPID（2512、2513）和 InvocationID 一致。
- Dev `menuBarIcon=off`，StatusNotifierWatcher 在三次快照都只登记原有的 AskHuman 托盘项。Dev daemon 和 popup host 的 `ASKHUMAN_HOME` 指向项目私有目录，外层 shell 无该变量，验证结束后 Dev socket 已移除。
- 正式 socket inode、mtime 及最后一条 history ID `ab981116-c01e-4398-b8a1-c8899ab8ebd7` 与验收前一致。[P5 证据](../../src-tauri/target/dev-instance-test/evidence/p5-summary.txt)

### 结论

- P0–P3 的选项路径已证明 NixOS Dev Instance 的真实 DSH 弹窗、答案回传、历史记录和实例隔离成立。
- 三个根因分别属于：插件 peer/类身份、agent 测试环境的 PID namespace、Dev 测试门与 DSH 桥任务的授权边界；均已在源码或测试方法上修正/说明。
- P4 和 P5 的本机验收已完成。独立 Telegram bot 也已通过作答与 Stop 撤卡，见下方记录。

### 独立 Telegram 真机验收（2026-12-01）

- 使用隔离 DSH Web、回环 mock 模型和用户配置的独立 Telegram bot。Dev Workbench 卡在 `Working / Worktree`，改用 Dev 二进制的 `--settings channel` 完成配置。Dev daemon 在无 `DISPLAY`/`WAYLAND_DISPLAY` 的环境中启动与连接 Telegram。
- 第一轮从 Telegram 提交「选项 B」。Dev history 的渠道为 `telegram`，DSH 工具收到同一答案，回合正常结束。
- 第二轮从 DSH 网页 Stop，用户确认 Telegram 卡撤回。对应请求完成 daemon 取消，Dev history 无答案，DSH 记录 `ASK_ABORTED` 与用户中止。[Telegram 证据](../../src-tauri/target/dev-instance-test/evidence/live-telegram.txt)
