# Spec Delta

## MODIFIED Requirements

### Requirement: 提权审批

模型需要全权限（`dangerouslyDisableSandbox: true`）时，命令 MUST 由审批规则集判定：链上任一命令命中 `deny` 规则即整体拒绝；链上所有命令都命中 `allow` 规则才整体自动放行；含写入文件的重定向（`>` / `>>` / `&>` / `>&file` 等）的命令即使规则全匹配也不自动放行；其余情况弹确认框交用户决定。确认框遵循 `approval-ui` capability 的返回契约；本 capability 定义返回值映射：`Allow once` 以全权限执行；`Run this in sandbox` 改为沙盒内执行；`Deny` 拒绝；`Deny with reason` 拒绝并附上提交的理由（显式空提交按无理由处理）；`Edit approval rules` 打开规则多选子菜单、关闭后回到主决策；取消（对话框关闭 / 中止）中止本次调用并按拒绝处理，不持久化任何规则。子菜单勾选的规则在放行与拒绝时都持久化（见「审批规则的持久化」）。同一条命令同时命中多条规则时，规则数组中靠后的那条决定其动作（项目规则排在全局规则之后）。`/bwrap-yolo` 生效且命令未命中规则时，提权请求直接以全权限执行，不弹确认框、不依赖 UI；`deny` 规则的拒绝仍然优先。`/bwrap-deny-request` 生效或运行在固定沙箱时，非沙箱请求直接拒绝，规则与确认框都不参与。

#### Scenario: 命中 allow 规则自动放行

- **WHEN** 命令的每条子命令（含 `$(...)` 与管道两端）都命中 `approvalRules` 中的 `allow` 规则
- **THEN** 直接以全权限执行，不弹确认框

#### Scenario: 链上有一条命令未命中 allow 规则则需确认

- **WHEN** 命令链中有一条子命令没有命中任何 `allow` 规则
- **THEN** 弹出确认框（未允许的命令不会被同链的其他规则带过）

#### Scenario: 命中 deny 规则直接拒绝

- **WHEN** 命令链中任一子命令命中 `approvalRules` 中的 `deny` 规则
- **THEN** 命令被拒绝执行，不弹确认框

#### Scenario: 后写的规则优先

- **WHEN** 同一条命令同时命中先出现的 `allow` 规则与后出现的 `deny` 规则（或反之）
- **THEN** 以数组中靠后的那条规则为准；项目配置的规则排在全局配置的规则之后

#### Scenario: 含输出重定向的命令不自动放行

- **WHEN** 命令含文件输出重定向（`>` / `>>` / `&>` / `>&file` 等）
- **THEN** 即使命令文本匹配 `allow` 规则也不自动放行（防止 `echo *` 类规则被 `echo '' > file` 或 `echo '' >& file` 带过）

#### Scenario: 仅 fd 复制的 `>&` 不算文件写入

- **WHEN** 命令只用 `>&<fd>` / `>&-` 复制或关闭文件描述符（例如 `2>&1`、`echo hi >&2`、`echo hi >& -`）
- **THEN** 按普通命令处理，命中 `allow` 规则时仍可自动放行

#### Scenario: 目标不明确的 `>&` 保守处理

- **WHEN** `>&` 的右操作数不是 fd 号或 `-`（例如 `echo hi >& file`、`echo hi >&$fd`）
- **THEN** 视为含写入文件的重定向，不自动放行，交用户确认

#### Scenario: 未命中规则需用户确认

- **WHEN** 命令未命中任何审批规则
- **THEN** 弹出确认框，用户批准后以全权限执行

#### Scenario: 请求被拒绝时规则不参与

- **WHEN** 用户已执行 `/bwrap-deny-request`，或当前运行在固定沙箱（子代理声明的配置）中，且模型请求非沙箱执行
- **THEN** 请求直接按拒绝处理，不弹确认框；即使命令命中 `allow` 规则也不放行

#### Scenario: YOLO 模式直接放行未命中规则的请求

- **WHEN** `/bwrap-yolo` 生效、命令未命中审批规则且不在固定沙箱中
- **THEN** 直接以全权限执行，不弹确认框；headless 会话与 codemode 嵌套调用同样放行

#### Scenario: YOLO 模式下 deny 规则仍拒绝

- **WHEN** `/bwrap-yolo` 生效且命令链命中 `approvalRules` 中的 `deny` 规则
- **THEN** 命令被拒绝执行，不弹确认框

### Requirement: 沙箱状态在会话内持久化

fs / network 模式、`/bwrap-deny-request` 与 `/bwrap-yolo` 开关 MUST 作为不进入模型上下文的会话记录持久化；resume / fork 时 MUST 恢复记录中的值，MUST NOT 回到配置文件默认值。没有记录（新会话，或记录被压缩裁掉）时 MUST 按全局/项目配置解析。没有用于丢弃会话内覆盖值的命令：要回到配置文件的值需新建会话。固定沙箱 MUST NOT 恢复记录值，始终以声明配置为准。

#### Scenario: resume 恢复切换后的模式

- **WHEN** 会话内切到 `allow-all`、执行 `/bwrap-deny-request` 或 `/bwrap-yolo` 后退出，再 resume 或 fork 该会话
- **THEN** 沙箱模式与请求策略状态均保留

#### Scenario: 固定沙箱忽略记录

- **WHEN** 固定沙箱（子代理声明的配置）的会话分支上存在更宽松的记录
- **THEN** 模式仍按声明配置执行，YOLO 状态不生效

#### Scenario: 新会话使用配置默认值

- **WHEN** 新建一个没有任何记录的会话
- **THEN** 模式按全局/项目配置文件解析，请求策略为需要审批（ask）

## ADDED Requirements

### Requirement: YOLO 模式开关

用户可通过 `/bwrap-yolo` 开启本会话的 YOLO 模式，使未命中规则的提权请求与工作区外写入直接放行。`/bwrap-allow-request` 恢复为需要审批（ask），`/bwrap-deny-request` 切换为直接拒绝（deny），三者互斥。固定沙箱不注册这些命令且不生效。状态栏与 system prompt 的沙箱说明 MUST 标注 YOLO 模式。

#### Scenario: 开启与恢复

- **WHEN** 用户执行 `/bwrap-yolo`，之后又执行 `/bwrap-allow-request`
- **THEN** 前者使非沙盒请求自动放行，后者恢复逐次审批

#### Scenario: 固定沙箱不提供 YOLO

- **WHEN** 会话运行在固定沙箱（子代理声明的配置）中
- **THEN** 不注册 `/bwrap-*` 命令，非沙箱请求始终拒绝
