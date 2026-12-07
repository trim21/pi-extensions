# Tasks

## 1. 路径渲染

- [x] 1.1 在 `src/system-prompt/index.ts` 增加路径渲染辅助：`resolve(cwd, filePath)` 后用 `path.relative` 判断，cwd 内输出相对 cwd 的 POSIX 路径，cwd 外保留绝对 POSIX 路径；验证方式：新增单测覆盖 cwd 内、cwd 外、cwd 自身与 `..foo` 边界
- [x] 1.2 `formatSkills` 增加 `cwd` 参数，使用相对化后的 `<location>` 并按渲染后的路径排序；验证方式：`pnpm test test/system-prompt.test.ts` 中 skills 用例通过
- [x] 1.3 `formatContextFiles` 增加 `cwd` 参数，`<project_instructions path>` 使用相对化路径并按渲染后的路径排序；验证方式：对应单测通过
- [x] 1.4 `buildSystemPromptText` 把 `options.cwd` 传给上述格式化函数，从 `DynamicBlocks` 移除 `cwd`，删除 `prompt.md` 的 `Current working directory` 行与 `{{cwd}}` 占位符；验证方式：渲染结果不含 `Current working directory`、不含残留 `{{...}}` 占位符

## 2. 回归测试

- [x] 2.1 更新 `test/system-prompt.test.ts` 现有绝对路径断言，新增「同一项目两个不同 worktree 根渲染结果逐字节相同」用例（cwd 内 skills/AGENTS.md + cwd 外 skill 混合，且两者绝对路径前缀排序关系相反）；验证方式：该用例通过
- [x] 2.2 为完整 system prompt 增加跨机器稳定的 snapshot：固定时间、cwd 内文件使用相对路径、cwd 外使用与机器无关的绝对路径，验证方式：`pnpm test test/system-prompt.test.ts` 的 snapshot 精确匹配
- [x] 2.3 确认 `Read` 工具从 cwd 相对路径可读取 `.agents/skills/**/SKILL.md`；验证方式：现有 `test/claude-code-tools.test.ts` 相对路径用例通过
- [x] 2.4 运行 `pnpm test test/system-prompt.test.ts`、`pnpm check`、`pnpm lint`；验证方式：全部通过

## Workflow follow-up

- 实现完成并经用户确认后，用 openspec archive 归档本变更，把 delta 合并进 `openspec/specs/system-prompt/spec.md`。
