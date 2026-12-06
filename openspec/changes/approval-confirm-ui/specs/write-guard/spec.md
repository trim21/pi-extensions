# Spec Delta

## MODIFIED Requirements

### Requirement: 外部路径审批

workspace 外部的写入需经确认对话框由用户审批，对话框展示变更预览。审批交互按 `personalExtensions.approvalUi` 分两种模式：`confirm`（缺省）先给出「Approve once / Block」两选项确认，只有拒绝后才追问理由；`select` 在一个列表里给出「Approve once / Block / Block with reason」。两种模式下取消（Esc）都按 `cancelled` 处理。两种模式的对话框正文相同（工具名、路径与 diff 预览），拒绝文案来源相同。路径按词法解析（`resolve` 后与 cwd 比较），MUST NOT 跟随 symlink：工作区内指向外部的 symlink 仍视为工作区内。

#### Scenario: 外部写入弹审批框

- **WHEN** 写工具尝试写入 workspace 外部的路径
- **THEN** 弹出确认对话框，用户批准后写入，拒绝则中止

#### Scenario: 审批框展示 diff 预览

- **WHEN** 外部写入触发审批
- **THEN** 对话框以 diff 代码块展示变更预览；没有变更前后内容时只展示工具名、路径与审批选项

#### Scenario: 拒绝理由输入框取消回到审批框

- **WHEN** `approvalUi` 显式设为 `select`，用户在审批框选「Block with reason」，随后在理由输入框按 Esc
- **THEN** 回到审批框重新选择，不把取消当成无理由拒绝；只有显式空提交才按无理由拒绝处理

#### Scenario: confirm 模式先做两选项确认

- **WHEN** `approvalUi` 为 `confirm` 且外部写入触发审批
- **THEN** 第一层对话框只有「Approve once」与「Block」两个选项，不展示理由选项；选「Approve once」后仍按现有指纹复查决定是否落盘

#### Scenario: confirm 模式拒绝后才追问理由

- **WHEN** `approvalUi` 为 `confirm`，用户在第一层选「Block」
- **THEN** 弹出理由输入框：非空提交以 `user deny <tool>: <reason>` 拒绝本次写入；空提交或取消输入框以 `user deny <tool>: blocked` 拒绝，不回到第一层

#### Scenario: confirm 模式取消仍是 cancelled

- **WHEN** `approvalUi` 为 `confirm`，用户在第一层按 Esc 或对话框被中止
- **THEN** 工具调用被中止，错误以 `user deny <tool>: cancelled` 收尾，与 `select` 模式的取消一致

#### Scenario: symlink 按词法判断

- **WHEN** 工作区内存在指向外部的 symlink，写工具的目标路径经过该 symlink
- **THEN** 路径按词法视为工作区内，自动放行；工具 MUST NOT 为解析 symlink 目标而额外读取文件系统
