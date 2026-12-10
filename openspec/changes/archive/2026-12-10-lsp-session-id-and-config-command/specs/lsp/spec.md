# Spec Delta

## ADDED Requirements

### Requirement: initializationOptions 命令可读取会话标识

执行 `initializationOptionsCommand` 时，系统 SHALL 在进程环境中提供当前 pi 会话的标识变量 `PI_SESSION_ID`。该变量 MUST 只影响 `initializationOptionsCommand` 的环境与静态 `initializationOptions` 的环境变量插值，MUST NOT 注入 `setup`、`env` 的 `sh` 命令或语言服务器进程。未配置 `initializationOptionsCommand` 时启动行为不变。

#### Scenario: 命令环境携带 session id

- **WHEN** 服务器配置了 `initializationOptionsCommand` 并即将启动一个实例
- **THEN** 该命令的环境为 process env 叠加已解析的 `env`，并额外包含 `PI_SESSION_ID`，值为当前 pi 会话的 session id
- **WHEN** 命令读取 `process.env.PI_SESSION_ID`
- **THEN** 得到当前会话的 session id

#### Scenario: 静态初始化参数可引用 session id

- **WHEN** 静态 `initializationOptions` 的字符串值包含 `${PI_SESSION_ID}`
- **THEN** 插值结果为当前会话的 session id

#### Scenario: 其他子进程不受影响

- **WHEN** 服务器配置了 `setup` 或 `env` 的 `{sh}` 命令
- **THEN** 这些命令的环境中不包含系统注入的 `PI_SESSION_ID`
- **WHEN** 语言服务器进程启动
- **THEN** 其环境中不包含系统注入的 `PI_SESSION_ID`

#### Scenario: 会话替换后使用新标识

- **WHEN** 会话被替换（resume / new / fork / reload）并重新创建 LSP service
- **THEN** 之后由该 service 启动的 `initializationOptionsCommand` 携带新会话的 session id

### Requirement: LSP 配置文档按需注入

系统 SHALL 提供 `/lsp-config` 扩展命令；命令可随时调用（包括未启用任何 LSP 服务器时），把完整的 LSP 配置文档作为自定义消息注入模型上下文并显示给用户，且 MUST NOT 触发新的 agent 回合。该文档 MUST NOT 注册为 skill，因此会话启动时默认不进入模型上下文。

#### Scenario: 命令注入完整文档

- **WHEN** 用户执行 `/lsp-config`
- **THEN** 完整的 LSP 配置文档以可见的自定义消息进入模型上下文
- **THEN** 不因该命令自动开始新的 agent 回合

#### Scenario: 默认不占用上下文

- **WHEN** 用户启动会话且未执行 `/lsp-config`
- **THEN** LSP 配置文档不出现在模型上下文中

#### Scenario: 未配置 LSP 时仍可查阅

- **WHEN** 当前会话没有启用任何 LSP 服务器
- **THEN** `/lsp-config` 仍可执行并注入同一份完整文档

#### Scenario: 文档覆盖插件契约

- **WHEN** 文档描述 `initializationOptionsCommand`
- **THEN** 说明其 cwd、环境（含 `PI_SESSION_ID`）、argv 插值、stdout JSON 契约与失败行为
