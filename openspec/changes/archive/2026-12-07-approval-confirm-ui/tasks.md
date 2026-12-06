# Tasks

## 1. 配置与 UI 辅助

- [x] 1.1 在 `src/lib/tools-config.ts` 增加 `approvalUi`（`"select" | "confirm"`，缺省 `"confirm"`）与容错解析、警告文案；在 `test/tools-config.test.ts` 覆盖缺省值、合法值、非法值回退与警告，运行 `pnpm vitest run test/tools-config.test.ts` 通过。
- [x] 1.2 在 `src/lib/ui.ts` 增加两选项确认辅助（返回 approve / deny / `undefined`，透传 `signal`）；在 `test/ui.test.ts` 覆盖三条返回值路径，运行 `pnpm vitest run test/ui.test.ts` 通过。

## 2. 写保护审批

- [x] 2.1 在 `src/lib/write-guard.ts` 按 `WriteGuardOptions.approvalUi` 分流：`select` 保持现有列表与「Block with reason」取消回到列表，`confirm` 先两选项确认、拒绝后追问理由（空提交/取消回 `blocked`，首层 Esc 回 `cancelled`）；在 `test/write-guard.test.ts` 覆盖两种模式，运行 `pnpm vitest run test/write-guard.test.ts` 通过。
- [x] 2.2 把 `approvalUi` 沿 `createToolServices`、claude-code / opencode 文件工具集创建选项、`web_fetch`、`lsp-rename` 与 `src/index.ts` / `src/spawn-agent.ts` 注入到所有 `guardWriteAccess` 调用点；运行 `pnpm check` 确认类型贯通，并运行 `pnpm vitest run test/claude-code-tools.test.ts test/opencode-write.test.ts test/opencode-edit.test.ts test/web-fetch.test.ts` 通过。

## 3. bwrap 提权审批

- [x] 3.1 在 `src/bwrap/runtime.ts` 增加审批模式：`confirm` 先两选项确认，`Allow once` 直接放行，`Deny` 后展开现有完整动作列表，Esc 仍按取消处理；在 `test/bwrap-runtime.test.ts` 覆盖两种模式与规则持久化，运行 `pnpm vitest run test/bwrap-runtime.test.ts` 通过。
- [x] 3.2 把 `approvalUi` 经 `createBwrapRuntime` 注入主入口、独立工具集与子代理的 runtime；运行 `pnpm check` 与 `pnpm vitest run test/bwrap-runtime.test.ts test/claude-code-tools.test.ts test/opencode-write.test.ts` 通过。

## 4. 集成验证

- [x] 4.1 运行 `pnpm lint && pnpm check && pnpm test`，全部通过。
- [ ] 4.2 在 `settings.json` 设置 `personalExtensions.approvalUi: "confirm"` 后 `/reload`，手工触发一次工作区外写入与一次 `dangerouslyDisableSandbox` 提权，确认先弹两选项确认、拒绝后才出现理由/动作列表；改回 `"select"` 后行为与改动前一致。

## Workflow follow-up

- 评审通过后归档该 change，并按需同步主 spec。

## 5. 规范组织

- [x] 5.1 新增 `approval-ui` capability 承载共享审批协议，`write-guard` / `bwrap` / `tool-registration` 的 delta 改为引用它并只保留各自的动作与拒绝流程；`openspec validate` 通过。
