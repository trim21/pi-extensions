# Proposal

## Why

system-prompt 扩展在每轮请求前重新拼装 system prompt，当前把工作区绝对路径写进 skills 的 `<location>`、`<project_instructions path>` 和 `Current working directory`。同一个项目在不同 worktree 打开时，即使代码、配置与 skills 内容逐字相同，生成的 system prompt 也不同，破坏跨 worktree 的提示词一致性并让前缀缓存失效。

## What Changes

- skills 的 `<location>`：会话 cwd 内的文件渲染为相对 cwd 的 POSIX 路径；cwd 外的文件保持绝对路径（这类路径本身与 worktree 无关）。
- 项目上下文 `<project_instructions path="...">`：使用同一相对化规则。
- 移除 prompt 中的 `Current working directory: <绝对路径>` 行与 `{{cwd}}` 占位符，不再向模型输出工作区绝对路径。
- skills 与上下文文件按相对化后的路径排序，避免 worktree 前缀影响输出顺序。
- 模型改为通过工具的相对路径解析读取这些文件（Read/Edit 等已支持相对 cwd 的路径）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `system-prompt`: 新增「路径渲染与工作区无关」的要求，规定 cwd 内路径相对化、cwd 外保持绝对、不再输出 cwd。

## Impact

- `src/system-prompt/index.ts`：`formatSkills`、`formatContextFiles`、`buildSystemPromptText` 与 `DynamicBlocks`。
- `src/system-prompt/prompt.md`：删除 `Current working directory` 行。
- `test/system-prompt.test.ts`：更新 cwd 相关断言，补充相对化与跨 worktree 一致性的用例。
- 行为变化：模型看到的 skill/AGENTS.md 位置从绝对路径变为相对路径；不再看到当前工作目录的绝对路径。
