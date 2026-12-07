# Spec Delta

## ADDED Requirements

### Requirement: 路径渲染与工作区无关

system prompt MUST 以会话 cwd 为基准渲染项目内资源路径，使同一项目在不同 worktree 生成相同文本。位于 cwd 内的 skills 与上下文文件路径 MUST 渲染为相对 cwd 的 POSIX 路径；cwd 外的路径 MUST 保持绝对路径。渲染 MUST NOT 输出 cwd 自身的绝对路径。按渲染后的路径排序，同一组输入在不同 worktree 下 MUST 逐字节相同。

#### Scenario: cwd 内的 skill 渲染为相对路径

- **WHEN** 会话 cwd 为 `/worktrees/a/proj`，某个 skill 文件为 `/worktrees/a/proj/.agents/skills/review/SKILL.md`
- **THEN** 该 skill 的 `<location>` 为 `.agents/skills/review/SKILL.md`

#### Scenario: cwd 内的上下文文件渲染为相对路径

- **WHEN** 会话 cwd 为 `/worktrees/a/proj`，上下文文件为 `/worktrees/a/proj/AGENTS.md`
- **THEN** 该文件的 `<project_instructions path>` 为 `AGENTS.md`

#### Scenario: cwd 外的路径保持绝对

- **WHEN** 某个用户级 skill 位于会话 cwd 之外，例如 `/home/user/.agents/skills/review/SKILL.md`
- **THEN** 该 skill 的 `<location>` 仍为该绝对路径

#### Scenario: 不输出工作目录绝对路径

- **WHEN** 生成任意 system prompt
- **THEN** 输出中不包含当前会话 cwd 的绝对路径字符串，也不包含 `Current working directory` 行

#### Scenario: 同一项目跨 worktree 渲染一致

- **WHEN** 同一项目分别在 `/worktrees/a/proj` 与 `/worktrees/b/proj` 渲染，两侧 cwd 内文件集合相同且 cwd 外路径相同
- **THEN** 两次生成的 system prompt 逐字节相同

#### Scenario: 排序不受 worktree 前缀影响

- **WHEN** cwd 内文件与 cwd 外文件混合，且两者的绝对路径前缀在不同 worktree 下排序关系相反
- **THEN** 渲染顺序按相对化后的路径决定，跨 worktree 保持一致
