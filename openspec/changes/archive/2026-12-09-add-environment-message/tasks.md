# Tasks

## 1. 环境消息渲染与注入

- [x] 1.1 在 `src/system-prompt/index.ts` 增加 `formatEnvironment` 纯函数，按 `<environment>` 块渲染 cwd（反斜杠转 `/`）、OS、shell、本地日期；在 `test/system-prompt.test.ts` 覆盖标准渲染、Windows 路径与平台标识、本地时区日期，`pnpm test test/system-prompt.test.ts` 通过
- [x] 1.2 增加 `context_with_system` handler：取 `ctx.cwd`、`process.platform`、缓存的 `getShellConfig().shell` basename 与本地日期，把环境消息插到 leading system message 之后并返回；单测断言 `[system, env, ...conversation]` 顺序与 system 头未被改动
- [x] 1.3 验证 system prompt 静态性：单测断言不同日期下 `buildSystemPromptText` 输出逐字节相同，只有环境消息的 `Date` 行变化

## 2. 文档

- [x] 2.1 更新 `README.md` 的 system-prompt 一节：说明环境信息走独立 user 消息、system prompt 保持静态，并去掉「cwd 属于动态部分」的过时描述；`pnpm check` 的 prettier 检查通过

## 3. 验证

- [x] 3.1 运行 `pnpm check`、`pnpm lint`、`pnpm test`，全部通过
- [x] 3.2 在真实 pi 会话里验证请求（axonhub 请求 350571）：环境消息紧跟 system prompt、`Date` 为请求当天、system prompt 不含 cwd，且其它扩展的 `<magic_context>` section 保留

## Workflow follow-up

- 实现完成、用户 review 通过后归档本 change。
