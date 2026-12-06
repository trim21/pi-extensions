# Design

## Context

见 `proposal.md - Why`。当前两处审批都由代码直接调 `ctx.ui.select` / `ctx.ui.input` 实现：`src/lib/write-guard.ts` 的 `guardWriteAccess` 与 `src/bwrap/runtime.ts` 的 `approveFullAccessUI`；`personalExtensions` 的解析与求值集中在 `src/lib/tools-config.ts`，会话启动时由 `src/index.ts` / `src/spawn-agent.ts` 把需要的字段显式注入各模块。bwrap runtime 由 `src/lib/tool-services.ts` 创建并共享，文件工具集、`web_fetch`、`lsp-rename` 都走 `guardWriteAccess`。

## Goals / Non-Goals

**Goals:**

- 一个配置开关切换两处审批的交互模式，缺省启用新交互，`select` 保留旧行为。
- 新模式把「批准」压缩为一次确认，拒绝后才出现理由输入或完整动作列表。
- 取消（Esc）的既有语义在两种模式下一致。

**Non-Goals:**

- 不改变审批触发条件、规则判定、批准后的指纹复查、headless / Windows 降级与请求策略。
- 不做按工具或按路径粒度的 UI 模式配置。

## Decisions

### 1. 新模式的第一层用两选项 `select`，不用 `confirm`

pi 的 `ctx.ui.confirm` 内部就是 `select(["Yes", "No"])`，按 Esc 与选「No」都返回 `false`，无法区分拒绝与取消；而现有取消语义会中止工具调用并回给模型 `cancelled`。因此新模式第一层使用 `ui.select(title, [approveLabel, denyLabel], { signal })`：外观与 `confirm` 等价，Esc 返回 `undefined`，两个模式的取消分支可以共用。`blockedKind` 在 peer 下限（pi 1.4）与当前锁定版本（1.6.0）的 `ExtensionUIDialogOptions` 里都不存在，不依赖它。

备选：用 `confirm` 并只在 `signal.aborted` 时算取消——否决，因为按 Esc 会被误当成拒绝并弹理由。

### 2. 审批模式显式注入，不在 `guardWriteAccess` 里读配置

`personalExtensions` 已经在 `createToolRegistration` 解析一次；把 `approvalUi` 沿现有的 `createToolServices` / 文件工具集创建选项 / `WriteGuardOptions` 传递，测试可以显式构造两种模式，不会读到开发机的 `settings.json`。

备选：在 `guardWriteAccess` 内部 `readToolsConfig()`——否决，理由同上（测试不可控、每次审批多一次读盘）。

### 3. 拒绝理由的输入流程收在 `src/lib/ui.ts`

新增一个「两选项确认」辅助（返回 `"approve" | "deny" | undefined`），写保护的「拒绝后追问理由」与 bwrap 的拒绝分支都基于它组合；bwrap 的拒绝分支继续复用现有 `selectWithOptionalInput`（`Deny with reason` 的 Esc 回到列表），不重写。

### 4. bwrap 的拒绝分支保留完整动作列表

第一层 `Allow once` 直接放行；`Deny` 后展开与 `select` 模式相同的列表（含 `Allow once` 与 `Edit approval rules`），因此「勾选规则后放行」与「拒绝时持久化规则」两条既有路径都不丢，只是多一次点击。若拒绝分支去掉 `Allow once`，规范里「勾选规则后选择放行」的场景在新模式下不可达。

### 5. 共享交互协议独立成 `approval-ui` capability

`approvalUi` 的模式语义、confirm 第一层两选项、Esc 与批准语义、正文一致性都是跨 capability 的契约，写在 `approval-ui` 一份 spec 里；`write-guard` 与 `bwrap` 只声明自己的动作集合、标签与拒绝后流程，`tool-registration` 只声明配置字段与缺省值。这样以后新增审批点时不必复制协议描述，也不会出现两处写法漂移。仓库已有跨 capability 引用先例（`bwrap` 引用 `bwrap-network`，`tool-registration` 引用 `bwrap` / `write-guard`）。

备选：把协议放进 `tool-registration` 的 `approvalUi` 字段说明——否决，配置 capability 不应承载对话框行为。

### 6. 缺省 `confirm`，非法值告警后回退

与 `fileIo` / `fileIoReadTracking` 的既有容错一致：非法值推一条带字段路径与取值的 warning，其余配置照常生效。开关在扩展加载 / `session_start` 时求值，修改后需要 `/reload`，与其他 `personalExtensions` 字段一致。

## Risks / Trade-offs

- [拒绝路径多一次对话] → 这是需求本身（先确认、拒绝才展开）；批准路径仍是单次对话。
- [新模式用 `select` 而非 `confirm`，看起来像绕路] → 在代码注释与本文档记录原因（Esc 语义），行为与 `confirm` 的视觉一致。
- [配置字段分散注入，漏掉某个调用点时静默回退 `select`] → `WriteGuardOptions.approvalUi` 可选且缺省 `select`；测试覆盖两套工具集、`web_fetch`、`lsp-rename` 与 bwrap 的调用点，漏传会表现为新模式测试失败。
- [规则持久化在新模式的批准路径不可达] → 拒绝分支保留 `Edit approval rules` 与 `Allow once`，可在两次对话内完成；`select` 模式不受影响。

## Migration Plan

无数据迁移：缺省即 `confirm`，升级后 `/reload` 生效；需要旧交互时显式设为 `"select"`。
