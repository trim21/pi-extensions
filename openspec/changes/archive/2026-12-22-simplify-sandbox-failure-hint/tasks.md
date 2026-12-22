# Tasks

## 1. 收敛沙箱失败提示

- [x] 1.1 修改 `src/bwrap/runtime.ts`：`describeSandbox` 对沙箱内命令返回固定单行 `Warning: This command ran in a sandbox.`，移除 `fixed` 参数及不再使用的限制/网络/escape hatch 常量与辅助函数，并简化 `execute` 调用点；用 `pnpm check` 确认无残留引用、无类型错误
- [x] 1.2 更新 `test/bwrap-runtime.test.ts` 的 `describeSandbox` 与固定沙箱用例：断言沙箱内各模式都只返回单句提示、非沙箱返回 `undefined`；运行 `pnpm vitest run test/bwrap-runtime.test.ts` 确认通过
- [x] 1.3 同步 `openspec/specs` 中 claude-code-tools、opencode-tools、system-prompt 的最终规格描述（按本 change 的 spec delta 落盘）；用 `openspec validate simplify-sandbox-failure-hint --strict` 确认通过

## Workflow follow-up

- 运行 `pnpm test`、`pnpm check`、`pnpm lint` 做整体回归验证。
- 按 openspec 流程归档 change 并同步主 spec。
