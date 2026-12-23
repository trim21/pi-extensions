## ADDED Requirements

### Requirement: 非零退出的沙箱提示

bash 工具在沙箱内的命令以非零退出码结束时，MUST 在输出后以普通文本附上且只附上一句 `Warning: This command ran in a sandbox.`。

#### Scenario: 沙箱内非零退出

- **WHEN** 沙箱内的命令以非零退出码结束
- **THEN** 命令输出后附带的普通文本块为 `Warning: This command ran in a sandbox.`

#### Scenario: 提示不重复状态与提权说明

- **WHEN** 沙箱内的命令以非零退出码结束
- **THEN** 提示 MUST NOT 包含文件系统写边界、网络层级或 `dangerouslyDisableSandbox` 等提权说明
