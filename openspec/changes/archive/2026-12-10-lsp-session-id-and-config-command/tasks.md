# Tasks

## 1. 会话标识注入 initializationOptionsCommand

- [x] 1.1 `LspServiceStartupOptions` 与 `LspState` 增加 `sessionId`，`startClient` 调 `adapter.spawn(root, cwd, sessionId)`，`LspServerAdapter.spawn` 增加可选第三参数；验证：`pnpm exec tsc --noEmit` 通过，现有 `test/lsp-config.test.ts` 不回归
- [x] 1.2 `createLspManager` 在 `session_start` 取 `ctx.sessionManager.getSessionId()` 并传入 `createLspService`；验证：新增测试用假 sessionManager 断言 adapter 收到的 session id，`pnpm exec vitest run test/lsp-config.test.ts` 通过
- [x] 1.3 `ConfigAdapter.spawn` 把 session id 传给 `resolveInitializationOptions`，仅在命令变量池追加 `PI_SESSION_ID`，不改 `resolveEnv` / setup / 服务器进程环境；验证：`test/lsp-server-config.test.ts` 新增用例断言命令读到 `PI_SESSION_ID`、静态 `${PI_SESSION_ID}` 插值生效、setup 与 env.sh 读不到、未配置命令时行为不变
- [x] 1.4 补充会话替换用例：新 service 使用新 session id；验证：`pnpm exec vitest run test/lsp-server-config.test.ts test/lsp-config.test.ts` 通过

## 2. LSP 配置文档改为按需命令

- [x] 2.1 把 `src/skills/lsp-config/SKILL.md` 移到 `src/lib/lsp/lsp-config.md`（去掉 frontmatter），删除 skill 目录；验证：`src/skills/lsp-config/` 不存在，`package.json` 的 `pi.skills` 扫描结果只剩其他 skill
- [x] 2.2 文档补充 `initializationOptionsCommand` 插件契约（cwd、env 含 `PI_SESSION_ID`、argv 插值、stdout JSON、失败行为），并把“skill”措辞改为命令注入；验证：人工核对文档覆盖 spec 的插件契约场景
- [x] 2.3 在 `createLspManager` 注册 `/lsp-config`：用 `fileURLToPath(new URL("lsp-config.md", import.meta.url))` + `node:fs/promises` 读取，`pi.sendMessage({ customType, content, display: true })` 注入且不触发回合；验证：新增命令测试断言注入内容等于文档、未传 `triggerTurn`，读取失败走 `ctx.ui.notify` 报错
- [x] 2.4 验证未启用 LSP 时命令仍可用、默认会话不含文档；验证：命令测试在 `service === undefined` 场景调用成功，并断言没有 skill 注册路径

## 3. 集成验证

- [x] 3.1 运行 `pnpm exec vitest run test/lsp-config.test.ts test/lsp-server-config.test.ts test/tool-services.test.ts` 全绿
- [x] 3.2 运行 `pnpm check` 与 `pnpm lint` 全绿

## Workflow follow-up

- 用户认可实现后，按 openspec 流程归档并同步 `openspec/specs/lsp/spec.md`。
