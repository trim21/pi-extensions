# Design

## Context

见 `proposal.md`。当前 `src/system-prompt/index.ts` 的 `buildSystemPromptText` 把 pi 提供的 `systemPromptOptions` 渲染进 `prompt.md` 的占位符；其中 skills 的 `<location>`、上下文文件的 `<project_instructions path>` 与 `Current working directory` 都直接输出 pi 给出的绝对路径。pi 传入的 `skills[].filePath` 与 `contextFiles[].path` 均为绝对路径，`cwd` 为会话工作目录。

## Goals / Non-Goals

**Goals:**

- 同一项目、相同动态输入在两个 worktree 下渲染出的 system prompt 逐字节相同。
- 模型仍能通过现有工具（支持相对 cwd）读取 skills 与上下文文件。

**Non-Goals:**

- 不改变 tools、guidelines、date、append 块的现有行为。
- 不让不同用户或不同机器之间的 prompt 一致（cwd 外的用户级路径仍可能是绝对路径）。
- 不改变 `prompt.md` 的静态主体（除删除 cwd 行）。

## Decisions

### 以会话 cwd 作为相对化基准

pi 给的文件工具与 Bash 都以 cwd 解析相对路径，`systemPromptOptions` 也直接带 cwd。选择 cwd 而不是 git root 或项目根：不需要额外发现逻辑，worktree 场景下 cwd 就是该 worktree 的根，且与工具行为一致。备选方案是相对 git root，但需要处理非 git 项目与子目录会话，收益不足。

### cwd 内相对、cwd 外保持绝对

对每个路径先 `resolve(cwd, p)`，再用 `path.relative(cwd, resolved)` 判断：结果为空、以 `..` 段开头或本身是绝对路径时视为 cwd 外，保持绝对路径；否则渲染相对路径并转 POSIX 分隔符。cwd 外路径（用户级 `~/.agents/skills`、扩展安装目录）在不同 worktree 下本来就相同，保持绝对既满足一致性又避免 `../../../` 这类随 worktree 深度变化的相对路径或跨盘问题。

### 按渲染后的路径排序

现有 `formatSkills` 按 `name` 再按 `filePath` 排序，`formatContextFiles` 按 `path` 排序。直接按绝对路径排序时，cwd 内文件与 cwd 外文件的先后关系取决于 worktree 绝对前缀，跨 worktree 可能反转。改为按相对化后的字符串排序，保证顺序只取决于渲染结果。

### 删除 cwd 行而不是渲染相对占位

`prompt.md` 中的 `Current working directory: {{cwd}}` 唯一的信息就是绝对路径；渲染为 `"."` 没有意义，渲染为其他相对形式也会随位置变化。删除该行与 `{{cwd}}` 占位符，并从 `DynamicBlocks` 移除 `cwd`；`PromptInputs.cwd` 保留，用于相对化。模型需要工作目录时可执行 `pwd`，日常读写则直接用相对路径。

### 函数签名调整

`formatSkills(skills, cwd)`、`formatContextFiles(files, cwd)` 增加 cwd 参数；`buildSystemPromptText` 把 `options.cwd` 传下去。两者仍为纯函数，便于单测覆盖相对化与排序。

### 用 snapshot 固定完整渲染结果

除断言个别路径外，用固定时间与机器无关输入（cwd 内文件用相对路径、cwd 外路径取 `/home/user/...` 这类稳定值）渲染完整 prompt.md 并保存 snapshot。这样任何影响输出的改动（或重新引入绝对路径）都会让 snapshot 失败，也保证同一份代码在不同机器上生成相同文本。

## Risks / Trade-offs

- [模型按绝对路径使用 skill 文件] → Read/Edit/Bash 都支持相对 cwd；prompt 中明确提示 skill 内相对路径按 skill 目录解析，模型可组合出 `dirname(location)`。
- [cwd 外路径在不同 worktree 下仍是绝对] → 这是期望行为，这些路径与 worktree 无关；若用户级目录本身位于某个 worktree 内属于异常配置。
- [路径经 `resolve` 后可能丢失符号链接形态] → 仅用于判断内外与渲染；pi 提供的 `filePath` 本身不是 realpath，cwd 内符号链接仍按 cwd 内路径渲染。
- [旧会话的 prompt 在新一轮被整体替换] → `before_agent_start` 每轮重算，属于预期；旧 transcript 中的历史 system message 不动。

## Migration Plan

无持久化数据迁移。发布后下一轮请求即使用新渲染；如需回滚，恢复 `formatSkills`/`formatContextFiles` 的绝对路径输出与 `prompt.md` 的 cwd 行即可。
