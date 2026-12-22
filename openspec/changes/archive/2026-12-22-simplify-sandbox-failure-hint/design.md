# Design

## Context

`BwrapRuntime.execute` 仍按本次是否真正进入沙箱计算 `sandboxHint`，失败时由两套 Bash 工具把 `sandboxHintBlock(sandboxHint)` 追加在输出后；真正的文案由 `src/bwrap/runtime.ts` 的 `describeSandbox(resolved, unsandboxed, fixed)` 生成。沙箱模式与限制已由会话开始时的 `<environment>` 消息提供，模式切换由 `pi.sendMessage` 通知，提权入口与禁止绕行原则已写在两套 `bash.md` 和 `dangerouslyDisableSandbox` 的参数描述里。

## Goals / Non-Goals

**Goals:**

- 沙箱内非零退出的提示只表示「命令跑在沙箱里」，不再重复限制或提权说明。
- 删除只为详细提示服务的派生逻辑，保持 `sandboxHint` 的「有/无」语义不变。

**Non-Goals:**

- 不改 `<environment>` 的生成与持久化。
- 不改超时、用户中止、审批拒绝和用户选择「Run this in sandbox」的现有提示。
- 不修改 `bin/prompt-eval.ts` 的评测变体。

## Decisions

- `describeSandbox` 保留 `unsandboxed` 判断，沙箱内返回固定单行 `Warning: This command ran in a sandbox.`；移除 `fixed` 参数、`SANDBOX_WRITE_RULES`、`describeNetwork`、`describeLimits` 和 `SANDBOX_ESCAPE_HATCH`。固定沙箱此前只是省略 escape hatch，现在与普通沙箱同一句提示，调用方无需再传 `fixed`。
- 保留 `sandboxHintBlock` 与两套工具的拼接路径：它仍区分「没进沙箱没有提示」和「进了沙箱附一句提示」，也保留固定沙箱子代理等现有行为。

## Risks / Trade-offs

- [模式切换后模型看不到当前限制] → 切换 `/bwrap-fs` / `/bwrap-network` 时已有切换消息，`<environment>` 仍提供会话开始状态；命令结果本身不再需要承担状态广播。
- [模型不知道可以申请提权] → `dangerouslyDisableSandbox` 参数描述与 `bash.md` 在每次请求里都可见；失败提示只负责让模型意识到本次命令受沙箱约束。
