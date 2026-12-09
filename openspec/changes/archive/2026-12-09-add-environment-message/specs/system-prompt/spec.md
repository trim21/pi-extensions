# Spec Delta

## ADDED Requirements

### Requirement: 环境信息以独立 user 消息注入

system prompt MUST 保持静态，不因日期变化而改变。工作目录、OS、shell 与日期 MUST 作为一条独立的 `role: "user"` 合成消息，紧跟 leading system message 之后发给模型；每个 provider 请求重新渲染，日期 MUST 是请求发生时的本地日期。该消息 MUST NOT 替换或丢弃 leading system message。

#### Scenario: 环境消息紧跟 system prompt

- **WHEN** 一次请求的输入消息为 `[system, ...conversation]`
- **THEN** 发送给模型的消息为 `[system, <environment> 合成消息, ...conversation]`，conversation 内的消息顺序与内容不变

#### Scenario: system prompt 保持静态

- **WHEN** 同一会话分别在两个不同日期发起请求
- **THEN** 两次请求的 system prompt 逐字节相同，只有环境消息的 `Date` 行不同

#### Scenario: 长会话跨天后日期仍为当前值

- **WHEN** 同一会话在跨过本地午夜之后继续发起请求
- **THEN** 新请求的环境消息 `Date` 为当天日期，而不是会话开始时的日期

#### Scenario: leading system message 不被破坏

- **WHEN** 注入环境消息后返回消息列表
- **THEN** 第 0 条仍是原来的 leading system message，工具声明未受影响

### Requirement: 环境消息的渲染格式

环境消息 MUST 是单个 `<environment>` 块，块内每行一条字段：`Working directory:` 为会话 cwd 的绝对路径（反斜杠统一渲染为 `/`），`OS:` 为运行平台标识（`linux` / `darwin` / `win32`），`Shell:` 为 bash 可执行文件名，`Date:` 为本地时区下的 `YYYY-MM-DD`。字段顺序 MUST 与上述一致，块内 MUST NOT 含其它字段。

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
