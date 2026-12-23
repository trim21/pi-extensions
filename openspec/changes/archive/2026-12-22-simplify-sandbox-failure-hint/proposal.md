# Proposal

## Why

非零退出时，Bash 结果后附带的沙箱提示仍在重复会话开始时 `<environment>` 已经给出的写边界、网络层级，并带上带安装/git 例子的提权说明。这份提示既与 `<environment>` 重复，又让每次普通失败都携带较长且容易把模型引向无关提权的文本。此前已经决定把限制说明集中到 `<environment>`，失败提示只负责提醒命令跑在沙箱里，但生产实现一直没有落地。

## What Changes

- 沙箱内命令非零退出时，失败提示只保留 `Warning: This command ran in a sandbox.`；不再重复文件系统/网络限制，也不再附带 `dangerouslyDisableSandbox` 的 escape hatch 说明与示例。
- 去掉只为上述详细提示服务的 `describeLimits` / `describeNetwork` / `SANDBOX_ESCAPE_HATCH` 逻辑及固定沙箱特判。
- 非沙箱执行仍不附加提示；超时与用户中止的现有行为不变。
- 更新相关单元测试与规格。

## Capabilities

### New Capabilities

### Modified Capabilities

- `claude-code-tools`: Bash 非零退出的沙箱提示收敛为单句提醒，不再包含限制描述与提权说明。
- `opencode-tools`: bash 非零退出的沙箱提示与 claude-code 侧一致，收敛为单句提醒。
- `system-prompt`: 沙箱限制由 `<environment>` 提供，会话内模式/审批变化由切换消息告知；命令结果提示不再承担状态描述。

## Impact

- `src/bwrap/runtime.ts` 的 `describeSandbox` 及其常量
- `test/bwrap-runtime.test.ts`、`test/claude-code-tools.test.ts`、`test/opencode-bash.test.ts`
- `openspec/specs` 对应规格
