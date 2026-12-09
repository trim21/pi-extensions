# Design

## Context

`src/system-prompt/index.ts` 用 `before_agent_start` 返回 `systemPrompt`，把整段 system prompt 换成 `prompt.md` 渲染结果。该返回值在 pi 里是 `forceSystemPrompt`：请求头部的 system 消息会在 `context` / `context_with_system` 两个 hook 执行之后被强制文本整段替换，且只剩一条 head system message，其余 `role: "system"` 消息被丢弃（`agent-session.ts` 的 forced prompt projection）。

`context` hook 看到的消息列表不含 system 消息，返回后 pi 把当前 system 头重新放到前面；`context_with_system` 在 `context` 之后运行，看到含 system 头的完整 transcript，返回什么就发什么。magic-context 注册在 `context` 阶段，用 `syntheticLeadingCount = 插入位置 + 2` 认定头部两条是它自己的 m0/m1，并把它们排除在历史索引之外。

## Goals / Non-Goals

**Goals:**

- 环境信息每条请求重新计算，且不影响 `prompt.md` 渲染结果的静态性。
- 与 magic-context 的头部合成前缀记账互不干扰。

**Non-Goals:**

- 不改 `prompt.md` 的占位符体系，不做环境信息的配置项（不按模型/按项目开关）。
- 不改 magic-context，也不依赖它。

## Decisions

**用 `context_with_system`，不用 `context`。** magic-context 在 `context` 阶段插入 m0/m1，并用 `syntheticLeadingCount = 插入位置 + 2` 声明头部哪些消息属于自己：`isSyntheticMessage` 只按这个下标判合成，其它位置的消息按真实用户发言计数（`realUserTurnCount`）并进入 tail hygiene 的计量与裁剪范围；它的 prefix 恢复路径还会用「头部哪些消息没有 session 条目 id」重算这个长度。我们的扩展在 packages 里排在 magic-context 之前，若在 `context` 阶段插入，环境消息会落在 m0/m1 之后、被当成真实用户发言，并把重算出来的合成前缀长度顶大 1，使 `messages.slice(N-2, N)` 不再是 `[m0, m1]`。注入消息不落库，所以不会进 magic-context 的历史 compartment（那来自持久化的 session 分支）；要避免的是被误分类与干扰它的头部计数，因此选择在 magic-context 收工之后的 `context_with_system` 阶段注入。

**用 `role: "user"` 而不是 system 消息。** forced prompt projection 会丢弃所有非头部 system 消息；user 消息会被保留并在强制 system 头之后按原顺序发送。

**插在 index 1（leading system message 之后）。** forced prompt projection 保留非 system 消息的相对顺序，所以最终请求里的顺序是 `[强制 system 头, environment, ...conversation]`。若头部没有 system 消息则插在 index 0。

**不落库、不累积。** pi 的 `emitContext` 每次请求都对消息列表做 `structuredClone` 后再交给 handler，handler 的返回值只用于本次请求，不写回 agent 状态；因此不需要「去重已有环境消息」的逻辑。

**渲染抽成纯函数。** `formatEnvironment({ cwd, platform, shell, date })` 负责文本，`insertEnvironmentMessage(messages, text)` 负责插入；handler 只做取值。测试不依赖真实 cwd / 平台 / 时钟。

**取值来源：** cwd 用 `ctx.cwd`（会话 cwd，`/resume`、worktree 切换后仍是当前值）；OS 用 `process.platform`；shell 取 pi 的 `getShellConfig().shell` 的 basename（与 Bash 工具实际使用的 shell 一致，`/bin/bash` → `bash`），在工厂闭包里缓存一次；日期用进程本地时区拼 `YYYY-MM-DD`，不用 UTC。cwd 的反斜杠统一渲染为 `/`，与 pi 默认 prompt 的 `<cwd>` section 一致。

## Risks / Trade-offs

- [每日零点后首个请求会让前缀缓存整体失效一次] → 无法避免：日期本身就在最前面的消息里；按天粒度而非分钟粒度，把失效降到每天一次。
- [环境消息对模型是一个「用户发言」，可能被当成任务上下文] → 内容限定为 `<environment>` 块，不放指令性文字；magic-context 的 m0 已经采用同样形态，模型对这类头部块有稳定预期。
- [`getShellConfig()` 在没有 `/bin/bash` 的机器上会 spawn `which`] → 只在工厂闭包里取一次，且不是每条请求执行。
- [第三方扩展若也注册 `context_with_system` 并整体替换消息，可能丢掉环境消息] → 与 magic-context 共存无此问题；若将来出现冲突扩展，按加载顺序插入即可，不额外加固。
