# Spec Delta

## MODIFIED Requirements

### Requirement: 外部路径审批

workspace 外部的写入需经确认对话框由用户审批，对话框展示变更预览。审批交互遵循 `approval-ui` capability 的共享协议；本 capability 定义动作集合与拒绝后的流程：`confirm` 模式第一层为「Approve once / Block」两选项，选「Approve once」后仍按现有指纹复查决定是否落盘，选「Block」后弹理由输入框——非空提交以 `user deny <tool>: <reason>` 拒绝本次写入，空提交或取消输入框以 `user deny <tool>: blocked` 拒绝，不回第一层；`select` 模式为「Approve once / Block / Block with reason」列表，理由输入框取消则回到原审批框。两种模式的对话框正文相同（工具名、路径与 diff 预览），拒绝文案来源相同。路径按词法解析（`resolve` 后与 cwd 比较），MUST NOT 跟随 symlink：工作区内指向外部的 symlink 仍视为工作区内。

#### Scenario: 外部写入弹审批框

- **WHEN** 写工具尝试写入 workspace 外部的路径
- **THEN** 弹出确认对话框，用户批准后写入，拒绝则中止

#### Scenario: 审批框展示 diff 预览

- **WHEN** 外部写入触发审批
- **THEN** 对话框以 diff 代码块展示变更预览；没有变更前后内容时只展示工具名、路径与审批选项

#### Scenario: 拒绝理由输入框取消回到审批框

- **WHEN** `approvalUi` 显式设为 `select`，用户在审批框选「Block with reason」，随后在理由输入框按 Esc
- **THEN** 回到审批框重新选择，不把取消当成无理由拒绝；只有显式空提交才按无理由拒绝处理

#### Scenario: confirm 模式批准仍做指纹复查

- **WHEN** `approvalUi` 未配置或为 `confirm`，用户在第一层选「Approve once」，且审批期间文件被外部改动
- **THEN** 写入被拒绝并提示重新读取，与 `select` 模式选「Approve once」的结果一致

#### Scenario: confirm 模式拒绝后才追问理由

- **WHEN** `approvalUi` 未配置或为 `confirm`，用户在第一层选「Block」
- **THEN** 弹出理由输入框：非空提交以 `user deny <tool>: <reason>` 拒绝本次写入；空提交或取消输入框以 `user deny <tool>: blocked` 拒绝，不回到第一层

#### Scenario: symlink 按词法判断

- **WHEN** 工作区内存在指向外部的 symlink，写工具的目标路径经过该 symlink
- **THEN** 路径按词法视为工作区内，自动放行；工具 MUST NOT 为解析 symlink 目标而额外读取文件系统
