# Proposal

## Why

完全接管 system prompt 后，模型拿不到工作目录、操作系统、shell 与当前日期：这些信息在 pi 默认 prompt 里由 `<cwd>` section 承载，我们的模板里没有，日期在 pi 中根本不存在。把它们补回 system prompt 会让整段 system prompt 随日期变化，跨日整体缓存失效；放进每条请求的独立消息则能让 system prompt 保持逐字节静态，同时保证长会话与 resume 后日期仍然准确。

## What Changes

- 新增一条 `context_with_system` 请求期注入：在 leading system message 之后插入一条 `role: "user"` 的合成消息，内容是 `<environment>` 块，含工作目录、OS、shell 与本地日期。
- 该消息每个请求重新渲染，因此日期始终是请求发生时的本地日期。
- system prompt 本身保持静态：`prompt.md` 与既有占位符渲染不变，仍不输出 cwd 绝对路径。
- 环境渲染抽成纯函数，OS / shell / 日期 / cwd 由调用方注入，便于测试与跨机器一致的快照。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `system-prompt`: 新增「环境信息以独立 user 消息注入」的 requirement，并明确 system prompt 文本不受影响。

## Impact

- 代码：`src/system-prompt/index.ts`（新增 `context_with_system` handler 与可测试的渲染函数）。
- 测试：`test/system-prompt.test.ts`。
- 依赖：沿用 `@earendil-works/pi-coding-agent` 的 `context_with_system` 事件（pi 1.8.0 已提供）。
- 其它扩展：该消息在 `context` 阶段之后注入，magic-context 的 m0/m1 合成前缀记账看不到它，无需改动该扩展。
