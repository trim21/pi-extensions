# Design

## Context

见 `proposal.md`。当前 LSP 启动链路是：`createLspManager` 的 `session_start` 创建 `LspService`，`startClient` 调 `adapter.spawn(root, cwd)`；`ConfigAdapter.spawn` 在 spawn 前执行 `setup` 与 `initializationOptionsCommand`，两者共用 `process.env + env` 构造的环境（`server-config.ts`）。`session_start` 的 `ctx.sessionManager.getSessionId()` 是会话标识的唯一来源。

LSP 配置文档目前是 `src/skills/lsp-config/SKILL.md`，由 `package.json` 的 `pi.skills: ["src/talk/skills", "src/skills"]` 扫描注册，skill 的 name/description 随会话无条件进入模型上下文。

## Goals / Non-Goals

**Goals:**

- 当前会话标识随 service 创建时捕获，并只交给 `initializationOptionsCommand`。
- LSP 配置文档改为按需命令注入，默认零上下文成本。
- 保持现有 LSP 配置 schema、启动顺序与失败路径不变。

**Non-Goals:**

- 不把 `PI_SESSION_ID` 注入语言服务器、`setup`、`env.sh` 或其他工具子进程。
- 不改变 skill 机制本身，也不迁移其他 skill。
- 不为命令增加章节筛选或交互式浏览。

## Decisions

### 会话标识沿 service 创建链路显式传递

`createLspManager` 在 `session_start` 取 `ctx.sessionManager.getSessionId()`，作为 `LspServiceStartupOptions.sessionId` 传给 `createLspService`，存入闭包状态；`startClient` 调 `adapter.spawn(root, cwd, sessionId)`。`LspServerAdapter.spawn` 增加可选的第三个参数。

- 为什么不用 `process.env.PI_SESSION_ID`：pi 只把它注入 Bash 工具的子进程，扩展进程自身没有该变量；即使有，也会在 resume / new 后过期。
- 为什么不放模块级变量：仓库约定状态放工厂闭包；service 生命周期与会话一致，天然隔离。
- 为什么不改 `spawn` 为对象参数：目前只有一个字段，按最小改动传 string；将来有第二个字段时再收敛。

### 只在 initializationOptions 环境注入

`resolveInitializationOptions` 已有的 `variables = { ...process.env, ...env }` 在传入 `sessionId` 时追加 `PI_SESSION_ID`，同一个对象用于静态 `initializationOptions` 插值与命令的 `env`。`resolveEnv`、`runSetupCommand` 与 `spawnProcess` 的 `env` 保持原样，因此 `setup`、`env.sh` 和服务器进程都看不到系统注入的值。

- 静态 `initializationOptions` 与命令共享变量池，`${PI_SESSION_ID}` 在静态值里也可用；这是同一路径的自然结果，不需要额外分支。
- 会话切换后 service 重建，新值自然生效；`/lsp-reload` 复用当前 service，session id 不变。

### `/lsp-config` 在 LSP manager 中无条件注册

命令注册放在 `createLspManager`，与 `/lsp-stop`、`/lsp-start`、`/lsp-reload` 并列；它不依赖 `service` 是否存在，未配置 LSP 时也能查阅。

文档文件从 `src/skills/lsp-config/SKILL.md` 移到 `src/lib/lsp/lsp-config.md`（去掉 skill frontmatter），用 `fileURLToPath(new URL("lsp-config.md", import.meta.url))` 定位，与 `system-prompt/prompt.md`、`aft/*.md` 的做法一致；命令每次调用用 `node:fs/promises` 的 `readFile` 读取，失败时 `ctx.ui.notify` 报错。

注入方式为 `pi.sendMessage({ customType: "lsp-config", content, display: true }, { triggerTurn: false })`：idle 时 pi 只把自定义消息追加进上下文并展示；流式时等本轮结束后再追加，都不会启动新回合。选择 `sendMessage` 而不是 `appendEntry` 是因为后者明确不进入 LLM 上下文；选择自定义消息而不是 user message 是因为后者必然触发回合。

删除 `src/skills/lsp-config/` 后 `src/skills` 下仍有其他 skill，`package.json` 的 skills 列表不用改。

### 文档补充插件契约

`lsp-config.md` 在 `initializationOptionsCommand` 的字段说明之外增加一段插件契约：argv 不经 shell、支持 `{root}` / `{cwd}` 与 `${VAR}`、cwd 为服务器 root、环境含已解析 `env` 与 `PI_SESSION_ID`、stdout 必须是 JSON 对象并与静态值深合并、失败即启动失败。正文按命令注入场景改写措辞，不再自称 skill。

## Risks / Trade-offs

- [`PI_SESSION_ID` 与 pi Bash 工具变量同名] → 这是有意的：插件作者只需记一套名字；作用域仍限制在 `initializationOptionsCommand`。
- [命令消息会写入 session JSONL 并在 resume 后重放] → 属于“按需注入一次”的预期成本；重复执行 `/lsp-config` 会产生多条文档消息。
- [文档内容与 schema 漂移] → 文档已声明 schema 为权威来源；本次只补环境变量与命令入口，不改字段语义。
- [删除 skill 后模型不再主动知道 `/lsp-config`] → 命令描述会出现在命令列表中，且用户只在配置 LSP 时才需要它，符合“不进默认上下文”的目标。

## Migration Plan

无持久化数据或配置格式变化。已有 `lsp.json` 无需修改；删除 `src/skills/lsp-config/SKILL.md` 后重新加载扩展即可。回滚只需恢复该文件并撤回命令注册。
