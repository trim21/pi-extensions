# Spec Delta

## MODIFIED Requirements

### Requirement: 外部路径审批

workspace 外部的写入需经确认对话框由用户审批，对话框展示变更预览。对话框遵循 `approval-ui` capability 的返回契约；本 capability 定义返回值映射：`Approve once` 批准并继续复查；`Block` 以 `user deny <tool>: blocked` 拒绝；`Block with reason` 在提交非空文本时以 `user deny <tool>: <reason>` 拒绝、显式空提交按 `blocked` 处理；取消（对话框关闭 / 中止）中止本次工具调用并以 `user deny <tool>: cancelled` 拒绝。`/bwrap-yolo` 生效时跳过确认对话框直接放行（包括 codemode 嵌套调用与 Windows），但仍 MUST 在写入前做文件指纹复查。路径按词法解析（`resolve` 后与 cwd 比较），MUST NOT 跟随 symlink：工作区内指向外部的 symlink 仍视为工作区内。

#### Scenario: 外部写入弹审批框

- **WHEN** 写工具尝试写入 workspace 外部的路径
- **THEN** 弹出确认对话框，用户批准后写入，拒绝则中止

#### Scenario: 审批框展示 diff 预览

- **WHEN** 外部写入触发审批
- **THEN** 对话框以 diff 代码块展示变更预览；没有变更前后内容时只展示工具名、路径与审批选项

#### Scenario: symlink 按词法判断

- **WHEN** 工作区内存在指向外部的 symlink，写工具的目标路径经过该 symlink
- **THEN** 路径按词法视为工作区内，自动放行；工具 MUST NOT 为解析 symlink 目标而额外读取文件系统

#### Scenario: YOLO 模式直接放行外部写入

- **WHEN** `/bwrap-yolo` 生效且写工具写入 workspace 外部的路径
- **THEN** 不弹确认对话框直接写入；codemode 嵌套调用与 Windows 同样放行

#### Scenario: YOLO 模式仍做指纹复查

- **WHEN** `/bwrap-yolo` 生效但审批所用的文件内容已被外部修改
- **THEN** 写入仍被拒绝并提示重新读取

### Requirement: headless 会话拒绝外部写入

无 UI 会话中不存在审批交互，外部写入 MUST 直接拒绝；`/bwrap-yolo` 生效时不依赖 UI，外部写入 MUST 直接放行。

#### Scenario: headless 下外部写入被拒

- **WHEN** 会话处于 headless 模式、未开启 YOLO，且写工具尝试外部写入
- **THEN** 写入被拒绝，不弹确认框

#### Scenario: headless 下 YOLO 放行

- **WHEN** 会话处于 headless 模式且 `/bwrap-yolo` 生效
- **THEN** 外部写入直接放行
