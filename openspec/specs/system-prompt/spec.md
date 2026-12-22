# system-prompt Specification

## Purpose

本仓库用 pi 的结构化 prompt sections 组合 system prompt 的契约：静态主体与工具清单由本扩展渲染，项目上下文、skills、环境消息与其它扩展的 section 按宿主机制拼接成每轮请求的系统提示。

## Requirements

### Requirement: 工具级 guidelines 进入 system prompt

system prompt 渲染 MUST 收集本次会话可用工具的 `promptGuidelines`，并把它们与全局 guidelines 一起渲染进 guidelines 块。工具级指引的来源 MUST 是 pi 在 `before_agent_start` 事件中提供的按工具分组的指引集合；渲染 MUST NOT 依赖只承载全局条目的字段。渲染 MUST 只包含 `selectedTools` 中列出的工具的指引，MUST NOT 引入未激活或未注册工具的指引。条目 MUST 去除首尾空白、丢弃空串、按内容去重。没有任何条目时 MUST 省略整个 guidelines 块（含标题），保持与改动前一致。

#### Scenario: 工具声明的指引出现在 system prompt

- **WHEN** 某个已激活的工具声明了 `promptGuidelines`
- **THEN** 生成的 system prompt 的 guidelines 块包含这些指引的原文

#### Scenario: 未激活的工具不贡献指引

- **WHEN** 一个工具声明了 `promptGuidelines`，但它不在本次会话的 `selectedTools` 中（例如 `--tools` 限定或子代理白名单）
- **THEN** 生成的 system prompt 不包含该工具的指引

#### Scenario: 全局与工具级指引合并去重

- **WHEN** 全局 guidelines 与某个工具的 guidelines 含有同一条内容
- **THEN** 该内容在 guidelines 块中只出现一次

#### Scenario: 没有指引时省略块

- **WHEN** 本次会话没有任何工具声明 guidelines，也没有全局 guidelines
- **THEN** system prompt 中不出现 guidelines 标题，其余块的位置不受影响

### Requirement: 路径渲染与工作区无关

system prompt MUST 以会话 cwd 为基准渲染项目内资源路径，使同一项目在不同 worktree 生成相同文本。位于 cwd 内的 skills 与上下文文件路径 MUST 渲染为以 `./` 开头、相对 cwd 的 POSIX 路径；cwd 外的路径 MUST 保持绝对路径。渲染 MUST NOT 输出 cwd 自身的绝对路径。上下文文件按渲染后的路径排序；skills 按 name 排序，同名时按渲染后的路径排序。同一组输入在不同 worktree 下 MUST 逐字节相同。

#### Scenario: cwd 内的 skill 渲染为 ./ 相对路径

- **WHEN** 会话 cwd 为 `/worktrees/a/proj`，某个 skill 文件为 `/worktrees/a/proj/.agents/skills/review/SKILL.md`
- **THEN** 该 skill 的 `<location>` 为 `./.agents/skills/review/SKILL.md`

#### Scenario: cwd 内的上下文文件渲染为 ./ 相对路径

- **WHEN** 会话 cwd 为 `/worktrees/a/proj`，上下文文件为 `/worktrees/a/proj/AGENTS.md`
- **THEN** 该文件的 `<project_instructions path>` 为 `./AGENTS.md`

#### Scenario: cwd 外的路径保持绝对

- **WHEN** 某个用户级 skill 位于会话 cwd 之外，例如 `/home/user/.agents/skills/review/SKILL.md`
- **THEN** 该 skill 的 `<location>` 仍为该绝对路径

#### Scenario: 不输出工作目录绝对路径

- **WHEN** 生成任意 system prompt
- **THEN** 输出中不包含当前会话 cwd 的绝对路径字符串，也不包含 `Current working directory` 行

#### Scenario: 同一项目跨 worktree 渲染一致

- **WHEN** 同一项目分别在 `/worktrees/a/proj` 与 `/worktrees/b/proj` 渲染，两侧 cwd 内文件集合相同且 cwd 外路径相同
- **THEN** 两次生成的 system prompt 逐字节相同

#### Scenario: 排序不受 worktree 前缀影响

- **WHEN** cwd 内文件与 cwd 外文件混合，且两者的绝对路径前缀在不同 worktree 下排序关系相反
- **THEN** 渲染顺序按相对化后的路径决定，跨 worktree 保持一致

### Requirement: 环境信息以独立 user 消息注入

system prompt MUST 保持静态，不因日期变化而改变。工作目录、OS、shell 与日期 MUST 作为一条独立的 `role: "user"` 合成消息，紧跟 leading system message 之后发给模型。内容 MUST 在会话开始时定稿（日期取会话开始时的本地日期）；若沙箱通告此时尚未写入，则推迟到首次请求，仍使用 session_start 捕获的 cwd 与日期。会话内 MUST NOT 随请求变化；每次 provider 请求注入一条，MUST NOT 写入聊天历史，MUST NOT 替换或丢弃 leading system message。定稿内容 MUST 作为不进入模型上下文的会话记录持久化；resume / fork 时 MUST 复用该记录，不重新取日期、cwd 或沙箱状态。只有记录不存在（新会话，或记录已被压缩裁掉）时才重新生成并写入。

#### Scenario: 环境消息紧跟 system prompt

- **WHEN** 一次请求的输入消息为 `[system, ...conversation]`
- **THEN** 发送给模型的消息为 `[system, <environment> 合成消息, ...conversation]`，conversation 内的消息顺序与内容不变

#### Scenario: system prompt 保持静态

- **WHEN** 同一会话分别在两个不同日期发起请求
- **THEN** 两次请求的 system prompt 逐字节相同，只有环境消息的 `Date` 行不同

#### Scenario: 跨天后日期保持会话开始值

- **WHEN** 同一会话在跨过本地午夜之后继续发起请求
- **THEN** 环境消息的 `Date` 仍是会话开始时的日期，不随请求变化

#### Scenario: resume 后复用快照

- **WHEN** 恢复一个已有会话，且其分支上已有环境快照记录
- **THEN** 环境消息与该会话首次生成的内容逐字节相同，不重新取当前的日期、cwd 或沙箱状态

#### Scenario: leading system message 不被破坏

- **WHEN** 注入环境消息后返回消息列表
- **THEN** 第 0 条仍是原来的 leading system message，工具声明未受影响

### Requirement: 环境消息的渲染格式

环境消息 MUST 是单个 `<environment>` 块，块内每行一条字段：`Working directory:` 为会话 cwd 的绝对路径（反斜杠统一渲染为 `/`），`OS:` 为运行平台标识（`linux` / `darwin` / `win32`），`Shell:` 为 bash 可执行文件名，`Date:` 为本地时区下的 `YYYY-MM-DD`；存在沙箱通告时，`Date:` 之后追加沙箱说明行（见「沙箱状态随环境消息下发」）。字段顺序 MUST 与上述一致，块内 MUST NOT 含其它字段。

#### Scenario: 标准渲染

- **WHEN** cwd 为 `/repo/proj`、OS 为 `linux`、shell 为 `bash`、本地日期为 `2026-12-09`
- **THEN** 消息文本恰为
  ```
  <environment>
  Working directory: /repo/proj
  OS: linux
  Shell: bash
  Date: 2026-12-09
  </environment>
  ```

#### Scenario: Windows 路径与平台标识

- **WHEN** cwd 为 `C:\work\proj`、OS 为 `win32`、shell 为 `bash`
- **THEN** `Working directory` 行渲染为 `C:/work/proj`，`OS` 行为 `win32`

#### Scenario: 日期取本地时区

- **WHEN** 进程本地时区（如 UTC+8）下的日期与 UTC 日期不同
- **THEN** `Date` 行为本地时区日期，不是 UTC 日期

### Requirement: 沙箱状态随环境消息下发

bwrap 的运行状态 MUST NOT 写入 system prompt；它 MUST 以 `Sandbox:` 说明行出现在 `<environment>` 消息里，取会话开始时的快照，会话内模式切换 MUST NOT 改变它。bwrap MUST 把说明行写成不进入模型上下文的会话记录；`<environment>` 生成时 MUST 从当前分支读取最后一条说明，MUST NOT 依赖扩展加载顺序。说明行 MUST 至少给出文件系统与网络模式，并在文件系统模式不是 `allow-all` 时标注 git 路径只读；会改变模型可选行为的限制（bwrap 不可用、headless 无法审批）MUST 各占一条说明行。会话内后续的模式或审批变化 MUST 通过切换消息与审批结果告知模型，不重复写进环境消息；命令失败时的沙箱提示 MUST 只说明命令跑在沙箱里，MUST NOT 重复模式或限制描述。

#### Scenario: 模式行

- **WHEN** bwrap 可用且会话未固定沙箱配置
- **THEN** 环境消息含一行 `Sandbox: filesystem <fs>, network <network>`；文件系统模式不是 `allow-all` 时追加 `, git paths are read-only`

#### Scenario: 通知晚于 system-prompt 的 session_start

- **WHEN** system-prompt 的 session_start 先于 bwrap 执行，沙箱通知随后才写入分支
- **THEN** 首次请求仍从分支读到该通知，`<environment>` 包含对应的 `Sandbox:` 行

#### Scenario: 固定沙箱标注

- **WHEN** 会话由显式传入的沙箱配置固定（如子代理）
- **THEN** 模式行标注 `fixed by the agent's declared sandbox config`

#### Scenario: 限制说明

- **WHEN** 会话开始时 bwrap 不可用，或会话没有交互 UI
- **THEN** 环境消息分别追加对应的说明行

#### Scenario: 模式切换后环境消息不变

- **WHEN** 会话开始后用户用 `/bwrap-fs` 或 `/bwrap-network` 切换模式
- **THEN** 后续请求的环境消息 `Sandbox:` 行仍是会话开始时的值，新状态由切换消息传达

#### Scenario: 不进 system prompt

- **WHEN** 任意请求发出
- **THEN** system prompt 中不含沙箱说明，也不含 `Command Execution` 区块

### Requirement: prompt 以结构化 sections 与其它扩展组合

system prompt MUST 通过 pi 的结构化 prompt 机制组合，MUST NOT 使用整体替换（`before_agent_start` 返回 `systemPrompt`）。本扩展的静态主体与工具块 MUST 经由 `customPrompt` 提供，项目上下文与 skills MUST 由本扩展以同名 section 提供，`--append-system-prompt` 内容 MUST 由宿主的 section 机制渲染。其它扩展写入的 section MUST 原样出现在最终发给模型的 system prompt 中。

#### Scenario: 其它扩展的 section 进入请求

- **WHEN** 另一个扩展在 `before_agent_start` 里设置 `sections.magic_context`
- **THEN** 最终发给模型的 system prompt 包含该 section 的原文

#### Scenario: 不使用整体替换

- **WHEN** 本扩展处理 `before_agent_start`
- **THEN** 返回值中没有 `systemPrompt`，本扩展的静态主体写在 `event.systemPromptOptions.customPrompt` 里

#### Scenario: 项目上下文与 skills 用本扩展的渲染

- **WHEN** 会话有 skills 与 AGENTS.md
- **THEN** 请求里的 `<skills>` 与 `<project_context>` 使用本扩展的相对路径渲染，而不是宿主默认渲染

#### Scenario: append 内容成块渲染

- **WHEN** 用户传入 `--append-system-prompt`
- **THEN** 请求中出现 `<addendum>` 块，其内容为传入的文本

### Requirement: 请求中不包含 cwd 区块

发给模型的 system prompt MUST NOT 包含宿主自动生成的 `cwd` 区块。该信息由环境消息提供，system prompt 里重复出现既无信息增益，也让 prompt 依赖工作区路径。请求期处理 MUST 只修改本次发送的消息，MUST NOT 改写 session 历史中的 system 消息。

#### Scenario: 请求里没有 cwd

- **WHEN** 一次请求发出
- **THEN** 其 system prompt 中不含 `<cwd>` 区块，也不含工作目录绝对路径

#### Scenario: 历史不被改写

- **WHEN** 请求期删掉 cwd 区块后
- **THEN** session transcript 里的 system 消息仍保留宿主写入的 cwd 区块，后续请求的行为不受影响

#### Scenario: 所有携带 cwd 的 system 消息都处理

- **WHEN** 请求的消息列表里有多个 system 消息，其中一个携带 cwd 区块
- **THEN** 该消息在本次请求中不带 cwd 区块，其余 section 原样保留
