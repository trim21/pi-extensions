# Spec Delta

## MODIFIED Requirements

### Requirement: 提权审批

模型需要全权限（`dangerouslyDisableSandbox: true`）时，命令 MUST 由审批规则集判定：链上任一命令命中 `deny` 规则即整体拒绝；链上所有命令都命中 `allow` 规则才整体自动放行；含写入文件的重定向（`>` / `>>` / `&>` / `>&file` 等）的命令即使规则全匹配也不自动放行；其余情况弹确认框交用户决定。同一条命令同时命中多条规则时，规则数组中靠后的那条决定其动作（项目规则排在全局规则之后）。`/bwrap-deny-request` 生效或运行在固定沙箱时，非沙箱请求直接拒绝，规则与确认框都不参与。确认框交互按 `personalExtensions.approvalUi` 分 `select`（缺省）与 `confirm` 两种模式：两种模式共用同一份对话框正文（reason、命令、workdir），取消（Esc）都按 `cancelled` 处理；交互差异见下方场景。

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

#### Scenario: 拒绝理由输入框取消回到主决策

- **WHEN** `approvalUi` 为 `select`（或缺省），用户在主决策选「Deny with reason」，随后在理由输入框按 Esc
- **THEN** 回到主决策重新选择，不把取消当成空理由拒绝；只有显式空提交才按无理由拒绝处理

#### Scenario: confirm 模式先做两选项确认

- **WHEN** `approvalUi` 为 `confirm`，命令未命中任何审批规则且需要用户确认
- **THEN** 第一层对话框只有「Allow once」与「Deny」两个选项，对话框正文与 `select` 模式相同

#### Scenario: confirm 模式批准直接放行

- **WHEN** `approvalUi` 为 `confirm`，用户在第一层选「Allow once」
- **THEN** 命令以全权限执行，不进入规则子菜单

#### Scenario: confirm 模式拒绝后展开完整动作列表

- **WHEN** `approvalUi` 为 `confirm`，用户在第一层选「Deny」
- **THEN** 弹出与 `select` 模式相同的动作列表（`Allow once` / `Deny` / `Deny with reason` / `Run this in sandbox` / `Edit approval rules`），可继续勾选规则后放行或拒绝

#### Scenario: confirm 模式取消仍是 cancelled

- **WHEN** `approvalUi` 为 `confirm`，用户在第一层按 Esc 或对话框被中止
- **THEN** 按取消处理，与 `select` 模式的取消一致，不产生放行或持久化规则

#### Scenario: 请求被拒绝时规则不参与

- **WHEN** 用户已执行 `/bwrap-deny-request`，或当前运行在固定沙箱（子代理声明的配置）中，且模型请求非沙箱执行
- **THEN** 请求直接按拒绝处理，不弹确认框；即使命令命中 `allow` 规则也不放行
