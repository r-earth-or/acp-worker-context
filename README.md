# Superagent ACP 插件

`@cross-device-superagent/acp-worker-context` 为一个 Worker 接入多个使用 ACP v1 标准输入输出的本地助手。每个助手单独接入、断开、停用和派工。ACP SDK、助手启动参数及会话适配随插件发布。

## 接入 DeepSeek Harness

1. 首次使用时先将中心和 Worker 升级到 0.3.0 或更高版本，确保两端都支持 `createWorkerProvider`。让运行 Worker 的系统用户能在 PATH 找到 `dsh`，并按 DSH 的要求配置模型。
2. 在工作台「设备 → 插件与版本」安装 ACP。正式安装需要已发布且通过来源校验的 npm 版本。本地开发请按下文加载构建目录。
3. 在 ACP 下找到 DeepSeek Harness，点击「接入」。此时才会启动 `dsh --profile acp` 并协商能力。接入成功后可以在已有工作区向 `dsh` 派工。
4. ACP 总开关可以同时暂停所有已接入的助手，重新打开后会恢复原来的接入选择。暂停单个助手的派工可以关闭它自己的开关。点击「断开」会取消这个助手的接入。关闭总开关、更新或卸载整个 ACP 包需等相关任务结束。卸载保留接入选择，若不想在重装后恢复，请先断开。

## 发现与配置

加载插件时只检查本机可执行文件，不运行版本命令，也不下载助手。安装新的 CLI 或修改配置后，重启 Worker 重新发现。Codex 只通过专属插件接入，ACP 不列出 Codex，且保留 `codex` 和 `codex-acp`，自定义配置无法直接注册这两个 ID 或命令。检测到 Claude Code 或 Antigravity CLI 时仅推荐对应的专属插件。已安装的专属插件继续管理原生会话。

| 助手 | 派工 ID | 预设启动命令 |
| --- | --- | --- |
| DeepSeek Harness | `dsh` | `dsh --profile acp` |
| OpenCode | `opencode` | `opencode acp` |
| Gemini CLI | `gemini` | `gemini --acp` |
| Kimi CLI | `kimi` | `kimi acp` |
| Qwen Code | `qwen-code` | `qwen --acp` |
| Devin | `devin` | `devin acp` |
| Grok Build | `grok-build` | `grok agent stdio` |
| WorkBuddy、Cline、GitHub Copilot、Qoder、Goose 等 | 由发现结果决定 | 采用各自 ACP 注册表中的 CLI 参数 |

只有 DSH 在本机做过集成验证。其他预设需要所装 CLI 版本支持对应参数和 ACP v1。插件会检查 PATH、常见 npm/NVM 全局目录和 `acp-agents.json`，不会运行版本命令或下载助手。命令行与预设不符时，可在 Worker 的 `SUPERAGENT_STATE_DIR`（默认 `~/.superagent-worker`）内创建 `acp-agents.json`。同 ID 可覆盖普通预设，最多 32 条。例如

```json
[
  {
    "id": "example",
    "label": "Example",
    "command": "/opt/example/bin/example",
    "args": ["acp"]
  }
]
```

命令使用绝对路径或 PATH 中的程序名，参数逐项传入。只配置可信的本地程序。助手以 Worker 用户身份运行，继承除 `SUPERAGENT_*` 外的环境变量。不要把密钥写在参数中。中心只能选择本机发现的 ID。接入选择单独保存在 `provider-acp.json`，由 Worker 管理。

ACP 初始化仅在执行派工时向助手提供工作区范围内的文本文件读写（支持 `line`/`limit`）和终端接口，探测、列表与回放等只读操作不开放写文件或终端能力。文件请求不能越过工作区（拒绝悬空软链逃逸），终端默认使用非 shell 子进程并继承 Worker 环境，Windows 的 `.cmd` 入口优先解包为 Node 直接启动 JS 入口。启动失败会归类为参数不支持、认证缺失、依赖缺失或运行时不兼容，同时将脱敏后的 stderr 写入 Worker 本地日志（不会将 stderr 原文回传到中心）。

## 会话与权限

- 开启 `autoPlugins` 时，ACP 会从 `session/list` 自动发现本机已有项目目录，并跳过临时目录（`/tmp`、`$TMPDIR`）、`$HOME` 下的隐藏工具状态目录（如 `~/.codex/...`、`~/.dsh/...`）、根目录和已不存在的目录。ACP 0.1.4 起还会跳过 `Documents/Codex` 及其子目录，由 Codex 专属插件归组非项目会话。过滤只作用于自动发现，仍可复用 Worker 配置或专属插件已授权的工作区。列表按会话的 `cwd` 精确匹配工作区，忽略附带额外目录的记录。在已授权工作区内，声明了 `session_read` 能力的 ACP 助手（如 DSH 或支持 `loadSession` 的助手）可正常参与项目摘要和做梦。
- 默认按助手声明的 ACP 能力列出、续接或回放会话。列表最多取 64 页、1024 条，结果短时缓存 5 秒。回放时只返回用户与助手的文本，分段传输并脱敏；`tail: true` 模式在超 4 MiB 时自动保留末尾窗口。旧会话无法恢复时直接报错，避免新建会话丢失上下文。
- DSH 0.2.2-rc.5 的 ACP 接口仅提供会话 ID、工作目录和续接能力。插件对 `dsh` 增加本机只读适配，在 `$DSH_HOME/sessions`（默认 `~/.dsh/sessions`）中读取 ACP 已列出的会话。读取时校验工作目录与 ID，只解析最新一代 JSONL 或 Zstd 压缩日志（同版本优先 `.zstd`，兼容跳过单行损坏记录），单份日志解压前后上限均为 128 MiB。
- 会话标题取自 DSH 的标题事件，缺失时取第一条用户消息。更新时间取自日志事件时间。只显示用户输入和助手的可见回复，忽略运行环境、工具和推理记录。只有初始化配置的记录不显示，原始文件保留。ACP 列表缓存 5 秒（DSH 全局快照触达 1024 条上限时自动按工作区重查），本机标题和时间按文件变更刷新。
- ACP 单次权限请求转交中心，仅在助手提供 `allow_once` 选项且中心明确同意（如「仅允许这一次」「允许」「同意」「yes」）时放行。缺失 `title` 时依次回退使用工具名、类别或 `rawInput`。没有答复或超时时取消，未提供审批回调或明确拒绝时拒绝或取消。助手本身的权限设置仍然生效。
- 当前不支持交互式 attach、强制先计划后执行或额度查询。改用专属插件时先断开对应助手，历史派工绑定不会自动迁移。

## 本地开发与测试

使用 Node.js 24 或更新版本。在插件目录执行

```sh
npm ci
npm test
export SUPERAGENT_PLUGIN_PATHS="$PWD"
```

让 Worker 进程继承这个变量后启动。已有插件目录时保留原配置，按系统路径分隔符追加。直载的本地插件通过重新构建和重启 Worker 更新。要测试工作台的安装、升级和卸载流程，可在同级 `superagent-core` 中使用 `compose.dev.yaml` 的开发分发源。

本机已安装 `dsh` 时，可运行集成测试

```sh
(cd ../superagent-core && npm ci && npm run build && npm run build:worker)
npm run test:dsh
```

测试使用真实 DSH、临时 DSH_HOME、回环地址上的模拟模型服务和隔离的中心及 Worker 状态。覆盖发现、派工、跨目录过滤、重启后续接与断开。无需真实云端模型凭据。
