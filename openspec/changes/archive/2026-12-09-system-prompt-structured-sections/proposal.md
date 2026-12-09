# Proposal

## Why

我们的 system-prompt 扩展用 `before_agent_start` 返回 `systemPrompt`，pi 会把它当成 `forceSystemPrompt`：请求头部的 system 消息被整段替换，其余 system 消息全部丢弃。结果是**任何后注册扩展设置的 system prompt section 都不会发给模型**——最直接的受害者是 magic-context 的 `sections.magic_context`（ctx_* 工具引导、memory 规则），它会被记进 transcript 但从未进入请求。pi 的文档也明确建议用 `sections` 组合，而不是返回 `systemPrompt`。

## What Changes

- system-prompt 扩展不再返回 `systemPrompt`，改为写 `event.systemPromptOptions`：
  - `customPrompt` = `prompt.md` 静态主体 + 工具列表 + guidelines；
  - `sections.project_context` / `sections.skills` 用我们自己的渲染器（相对路径、跨 worktree 一致）；`addendum`（`--append-system-prompt`）交给 pi 自己渲染。
- 新增 `context_with_system` 处理器，在请求阶段把 system 消息里的 `cwd` section 删掉：pi 无条件添加 `<cwd>` 且无法关闭，我们不要它出现在发给模型的 prompt 里。
- `prompt.md` 只保留 `{{tools}}`、`{{guidelines}}` 两个占位符；`{{project_context}}`、`{{skills}}`、`{{append}}` 改由 pi 的 section 机制追加。
- 行为结果：最终请求里的 system prompt 由 preamble、`<addendum>`、`<project_context>`、`<skills>`、其它扩展的 section（如 `<magic_context>`）组成，不含 `<cwd>`；transcript 里仍然记录 pi 生成的 cwd section（我们只改请求，不改历史）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `system-prompt`: 从「返回 `systemPrompt` 完全替换 prompt」改为「用 `customPrompt` + `sections` 与其它扩展组合」，并新增「请求中不包含 cwd section」「其它扩展的 section 必须保留」两条行为。

## Impact

- 代码：`src/system-prompt/index.ts`、`src/system-prompt/prompt.md`。
- 测试：`test/system-prompt.test.ts`（快照与新增处理器测试）。
- 文档：`README.md` 的 system-prompt 一节。
- 与 magic-context 的协作：MC 的 `sections.magic_context` 恢复生效；MC 自身不需要改动。
- 与 `add-environment-message` change 的关系：本 change 先行，env 消息仍然通过 `context_with_system` 注入，两者共用同一个请求期处理器。
