# Proposal

## Why

Bash 工具超时后会把沙箱状态块（写边界、网络层级、提权 escape hatch）和「用户选择了沙箱执行，重新考虑是否需要完整权限」的提醒一起附在输出后面。超时通常只是命令耗时超过上限，这两块会把模型引向申请非沙箱执行，而不是按超时提示调大 timeout；状态块里的 escape hatch 尤其与超时语义无关。

## What Changes

- claude-code 的 `Bash` 与 opencode 的 `bash` 在命令超时（`BashInterruptedError.kind === "timeout"`）时不再附加 `sandboxHint` 与 `sandboxReminder`，只保留输出与超时状态行。
- 非零退出、用户中止（aborted）与成功路径的沙箱提示行为保持不变：失败退出继续附带沙箱状态与用户沙箱提醒，用户中止继续只附带用户沙箱提醒。
- 更新两套工具对应的单测与规格。

## Capabilities

### New Capabilities

### Modified Capabilities

- `claude-code-tools`: Bash 超时路径不再附带沙箱状态提示与用户沙箱提醒。
- `opencode-tools`: bash 超时路径不再附带沙箱状态提示与用户沙箱提醒。

## Impact

- `src/claude-code/shell.ts`、`src/opencode/bash.ts`
- `test/claude-code-tools.test.ts`、`test/opencode-bash.test.ts`
- 无公共 API、依赖或 runtime 接口变更。
