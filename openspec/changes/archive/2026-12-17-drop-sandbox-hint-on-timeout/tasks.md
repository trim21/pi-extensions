# Tasks

## 1. claude-code Bash 超时路径

- [x] 1.1 在 `src/claude-code/shell.ts` 的超时分支去掉 `sandboxHintBlock(error.sandboxHint)` 与 `sandboxHintBlock(error.sandboxReminder)`，保持 aborted 与失败退出路径不变；在 `test/claude-code-tools.test.ts` 更新超时提醒测试并补充「超时不附沙箱状态与提醒」断言，运行 `pnpm vitest run test/claude-code-tools.test.ts` 验证通过

## 2. opencode bash 超时路径

- [x] 2.1 在 `src/opencode/bash.ts` 的超时分支不再附加 `sandboxHint` 与 `sandboxReminder`，保持 aborted 仍只附加用户沙箱提醒；在 `test/opencode-bash.test.ts` 替换超时沙箱状态/提醒测试并断言超时无任何沙箱提示、aborted 仍有提醒，运行 `pnpm vitest run test/opencode-bash.test.ts` 验证通过

## 3. 整体验证

- [x] 3.1 运行 `pnpm test`、`pnpm check`、`pnpm lint` 验证全绿

## Workflow follow-up

- Archive the change after implementation and verification are complete.
