## MODIFIED Requirements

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
