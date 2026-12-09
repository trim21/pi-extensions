# Spec Delta

## ADDED Requirements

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
