# Tasks

## 1. 组合方式改造

- [x] 1.1 调整 `src/system-prompt/prompt.md` 与 `buildPrompt`：正文只保留 `{{tools}}` 与 `{{guidelines}}`，删除 `{{project_context}}` / `{{skills}}` / `{{append}}`；`pnpm vitest run test/system-prompt.test.ts` 中 buildPrompt 相关用例通过
- [x] 1.2 把 `project_context` / `skills` 渲染器拆出 section 内容（不含外层标签），在 `before_agent_start` 中写入 `event.systemPromptOptions.customPrompt` 与 `options.sections`，不再返回 `systemPrompt`；当 `options.sections` 不存在时回退为返回 `systemPrompt`。单测断言：返回值为空、`customPrompt` 为拼装后的主体、`sections` 含两项且路径相对化

## 2. 请求期处理

- [x] 2.1 注册 `context_with_system`，删除所有 system 消息里的 `cwd` section（删键，不写 `null`），返回新数组而不原地修改输入。单测断言：请求里无 `<cwd>`、其余 section 与消息顺序不变、输入对象未被改写
- [x] 2.2 单测覆盖协作场景：后注册的 handler 写入 `sections.magic_context` 后，最终渲染的 system prompt 含该 section（用 fake `ExtensionAPI` 捕获 handler，模拟宿主 `buildSystemPromptSections` 的拼装顺序）

## 3. 文档

- [x] 3.1 更新 `README.md` 的 system-prompt 一节：改为 sections 组合、说明 cwd 在请求期被移除、`--append-system-prompt` 由宿主的 `<addendum>` 承载；`pnpm check` 的 prettier 通过

## 4. 验证

- [x] 4.1 更新快照测试并跑 `pnpm check`、`pnpm lint`、`pnpm test`，全部通过
- [x] 4.2 用假 provider（`test/system-prompt-provider.test.ts`）跑真实 pi 会话，同会话加载本扩展与模仿 magic-context 的测试扩展，确认 wire 上的 system prompt 含 `<magic_context>`、不含 `<cwd>`，且两轮之间逐字节相同

## Workflow follow-up

- 实现完成、用户 review 通过后归档本 change。
