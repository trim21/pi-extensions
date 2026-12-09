# Design

## Context

详见 proposal.md 的 Why。实现约束来自 pi 1.8.0：

- `before_agent_start` 的任何 handler 返回 `systemPrompt` 都会写入 `forceSystemPrompt`，请求由 forced prompt 投影生成：头部换成该文本，其余 `role: "system"` 消息全部丢弃（`packages/coding-agent/src/core/system-prompt.ts` 的 `buildSystemPromptState` 与 `agent-session.ts` 的 `_installAgentForcedPromptProjection`）。所以后注册扩展写入的 `sections` 永远不会出现在请求里。
- 不走 forced prompt 时，prompt 由 `buildSystemPromptSections` 生成：`preamble` 加若干具名 section，每个 section 存成 `<name>\n...\n</name>`；`sections` 集合在 `customPrompt` 分支下可变，且 `customSections` 的赋值发生在宿主默认 section 之后，可以覆盖同名项。
- `customPrompt` 存在时宿主不生成 tools / rules / docs section；`addendum`（`appendSystemPrompt`）、`project_context`（`contextFiles`）、`skills`、`cwd` 仍会生成。
- `cwd` section 由 `buildSystemPromptSections` 无条件赋值，且 `customSections` 只在内容非空时覆盖，因此无法通过选项去掉。
- `context_with_system` 拿到完整 transcript（含 system 消息），返回值即本次请求发送的消息；`context` 阶段的处理先于它，forced prompt 投影后于它。

## Goals / Non-Goals

**Goals:**

- magic-context 以及任何其它扩展写在 `sections` 里的内容进入最终请求。
- 请求中的 system prompt 不含 `cwd` 区块，且不改写 session 历史。
- 保持现有的路径渲染契约（cwd 内相对、跨 worktree 逐字节一致）与工具/guidelines 渲染。

**Non-Goals:**

- 不改 magic-context，也不依赖它的私有字段。
- 不引入配置项（不按项目/模型开关组合方式）。
- 不在本 change 里加环境消息，那是 `add-environment-message` 的职责。

## Decisions

**用 `customPrompt` + 同名 section 覆盖，不再整体替换。** 这是 pi 文档推荐的组合方式，也是唯一能让其它扩展的 section 生效的路径。静态主体与 `{{tools}}` / `{{guidelines}}` 拼成 `customPrompt`；`project_context` 与 `skills` 用本扩展现有的渲染器生成内容后写入 `options.sections`，从而覆盖宿主默认渲染（宿主会把内容包进 `<tag>`，所以我们的渲染器不再输出外层标签）。

**`addendum` 交给宿主。** `appendSystemPrompt` 由 `buildSystemPromptSections` 渲染成 `<addendum>` 块，我们不再拼进正文，`prompt.md` 里删掉 `{{append}}` 占位符。

**cwd 在 `context_with_system` 里从请求中删除。** 只改发送的消息：遍历 `event.messages`，对 `role === "system"` 且 `sections` 含 `cwd` 的消息删掉该键（不写 `null`——provider 侧 `renderSystemMessageUpdate` 会把 `null` 渲染成「Removed system prompt section "cwd"」发给模型）。transcript 不动，所以 pi 的 section diff 认为 cwd 没变化，不会产生补丁，也不会造成 cache 抖动。

**旧宿主回退。** `event.systemPromptOptions.sections` 不存在（pi < 0.87 或没有 sections API 的宿主）时退回当前行为：返回 `systemPrompt`。这样 peerDependency 声明的旧版本不会直接坏掉。

**渲染器复用而不是改输入。** 不改 `options.contextFiles` / `options.skills` 里的路径字段，而是自己渲染整段 section 内容：宿主默认的 skills 文案要求「tool calls 用绝对路径」，与我们的相对化契约冲突，改输入字段无法修正这段文案。

## Risks / Trade-offs

- [请求内容与 transcript 记录的 sections 不一致（少一个 cwd）] → 这是本 change 的目的；文档与 spec 里写明只有请求期才会删除，历史保持宿主原样。
- [pi 未来把 cwd section 做成可关] → 届时删掉 `context_with_system` 里的删除逻辑即可，其余设计不受影响。
- [其它扩展也覆盖同名 section（`project_context` / `skills`）] → 按 pi 的规则后者生效，属于预期行为，不额外协调。
- [section 顺序变化：`<addendum>` 现在排在 `<project_context>` 之前] → 内容不变，只影响展示顺序；快照与文档同步更新。
- [pi 的 `cwd` section 仍会写进 transcript，占用少量 token] → 可接受：它不进请求，不产生计费与缓存影响。
