# claude-code-tools Specification

## Purpose

Claude Code 风格工具集（大写 `Read` / `Edit` / `Write` / `Bash` / `Grep` / `Glob` / `TodoWrite` / `AskUserQuestion`，外加 LSP 专属的 `lsp-rename` / `lsp-find-definition` / `lsp-find-reference` / `lsp-inspect`），聚合文件、搜索、shell 与 session 四组工具（LSP 工具族随文件组注册），与 opencode 风格工具集互斥（按预期只启用一套）。

## Requirements

### Requirement: 文件工具

读取、编辑、写入文件。`fileIoReadTracking` 生效时，编辑与写入 MUST 要求目标文件已在本会话读过且读后未变。

#### Scenario: Read 读取

- **WHEN** 读取文本文件
- **THEN** 返回文件内容并支持 `offset` / `limit` 分段；未指定 `limit` 且文件超过 256KB 或估算超过 25K tokens 时报错，要求用 `offset` / `limit` 读取指定范围；图片作为附件

#### Scenario: Edit 编辑

- **WHEN** 在文件中替换内容
- **THEN** 按匹配策略替换，自动处理 BOM 与行尾转换；`fileIoReadTracking` 生效时目标文件 MUST 已在本会话读过且读后未变，否则拒绝

#### Scenario: Write 写入

- **WHEN** 写入文件
- **THEN** 不存在则创建（自动建父目录）；覆盖已存在文件时，`fileIoReadTracking` 生效时 MUST 要求该文件已在本会话读过且读后未变；受写保护约束

#### Scenario: 关闭已读记账后的读写

- **WHEN** `personalExtensions.fileIoReadTracking` 为 `false`，Edit / Write 操作一个本会话没读过、或读后被外部修改过的文件
- **THEN** 不因「未读」或「读后已变」被拒绝，写保护审批照常；Read / Edit / Write 的工具结果都不带 `details.reads`，LSP rename 落盘的文件也不标记为已读

### Requirement: Bash 沙箱执行

命令在 bwrap 沙箱内执行。工具 MUST 声明输出结构，并在命令执行结束（含非零退出、超时、中止）时给出与该结构匹配的载荷（`structuredResult`）：

```ts
{
  exitCode: number | null;
  output: string;
}
```

- 载荷 MUST 只有这两个字段：MUST NOT 出现 `ok`、`status` 或其他成败/状态标志。
- `exitCode` MUST 是命令的退出码；命令被信号终止（超时、用户中止）或没有退出码时 MUST 为 `null`（原因由文本与 `details` 交代，脚本不需要区分）。
- `output` MUST 是命令的**完整**输出（stdout 与 stderr 已合并）：即使模型看到的文本因超出上限被截断，载荷 MUST 给出全文（截断时从落盘文件读回）。MUST NOT 混入工具自己追加的截断提示、退出码状态行或沙箱状态说明。
- 非零退出码 MUST 是成功的结构化结果，MUST NOT 用调用失败表达——命令跑了、只是返回非零，这是脚本要据以分支的正常结果，与今天的工具语义一致；载荷里 MUST NOT 另有成败标志。
- 工具自己出错（沙箱起不来等）仍然抛错，由总线转成失败结果。
- 超时与用户中止的状态行 MUST 位于命令输出之后，使用普通文本输出，MUST NOT 包在 `<system-reminder>` 等 XML 标签中；超时与用户中止时 MUST NOT 附加沙箱状态提示或用户沙箱提醒，非零退出路径的沙箱提示同样以普通文本附上。

#### Scenario: 沙箱执行

- **WHEN** 执行 bash 命令
- **THEN** 命令在 bwrap 沙箱内运行（文件系统 + 网络隔离按模式生效），文本输出与今天一致，同时给出 `{ exitCode, output }` 载荷

#### Scenario: 非零退出码是正常结果

- **WHEN** 命令以非零退出码结束（如 `rg` 没匹配到任何东西退出 1）
- **THEN** 载荷的 `exitCode` 就是该退出码，调用本身是成功的，脚本可以据它分支

#### Scenario: 输出被截断时载荷仍是全文

- **WHEN** 命令输出超过上限（文本被截断、完整输出落到文件）
- **THEN** 文本与今天一致（截断内容 + 截断提示），而载荷的 `output` 是完整输出，且不含工具追加的任何提示文本

#### Scenario: 超时与中止

- **WHEN** 命令超过超时上限或被用户中止
- **THEN** 载荷的 `exitCode` 为 `null`、`output` 为已捕获的部分输出（超时与中止的区别在文本与 `details` 里）；文本中位于命令输出之后的状态行 MUST 为普通文本的 `Warning: Command timed out ...` / `Warning: Command aborted by user ...`；超时与用户中止时 MUST NOT 附加沙箱状态提示或用户沙箱提醒

#### Scenario: 声明结构不改变既有输出

- **WHEN** 比较改动前后的同一条命令结果
- **THEN** `details`（含 `truncation` / `fullOutputPath`）、结构化载荷与失败时的抛错行为都逐字/逐语义不变；除超时与中止的状态行不再包在 `<system-reminder>` 中、改为普通文本，以及超时与用户中止不再附带沙箱状态提示与用户沙箱提醒外，文本保持不变

### Requirement: 非零退出的沙箱提示

Bash 工具在沙箱内的命令以非零退出码结束时，MUST 在输出后以普通文本附上且只附上一句 `Warning: This command ran in a sandbox.`。

#### Scenario: 沙箱内非零退出

- **WHEN** 沙箱内的命令以非零退出码结束
- **THEN** 命令输出后附带的普通文本块为 `Warning: This command ran in a sandbox.`

#### Scenario: 提示不重复状态与提权说明

- **WHEN** 沙箱内的命令以非零退出码结束
- **THEN** 提示 MUST NOT 包含文件系统写边界、网络层级或 `dangerouslyDisableSandbox` 等提权说明

### Requirement: 搜索工具

正则搜索与文件模式匹配。

#### Scenario: Grep 搜索

- **WHEN** 按正则搜索文件内容
- **THEN** 返回匹配结果（支持 `files_with_matches` / `content` / `count` 输出模式与行号）

#### Scenario: Glob 匹配

- **WHEN** 按 glob 模式查找文件
- **THEN** 返回匹配的文件路径

### Requirement: TodoWrite 任务列表

完整列表替换语义的任务列表工具。

#### Scenario: 完整替换

- **WHEN** 传入完整 todo 列表
- **THEN** 整体替换当前列表；每项含 `content` / `status`（`pending` / `in_progress` / `completed`）/ `activeForm`（无优先级字段）

#### Scenario: 输入归一化

- **WHEN** 传入的条目含首尾空白、空 `activeForm` 或空白 `content`
- **THEN** trim `content` 与 `activeForm`；`activeForm` 为空时回退到 `content`；trim 后为空的条目丢弃；`status` 原样保留

### Requirement: AskUserQuestion 提问

阻塞式提问工具。

#### Scenario: 提问并等待

- **WHEN** 提出一个问题或多个问题
- **THEN** 阻塞等待用户作答（支持单选/多选与自定义答案），答案返回给模型

#### Scenario: 取消自由输入不算作答

- **WHEN** 用户在 `Other` 的输入框按 Esc
- **THEN** 回到选项列表重新选择，不把取消当成一次空答案；在选项列表上再按 Esc 才跳过该问题（返回 `Unanswered`）。只有显式空提交才按 `Unanswered` 处理

## Implementation

入口 `src/claude-code/index.ts` 聚合四组工具：files（Read / Edit / Write）、search（Grep / Glob，`search.ts` 聚合 `grep.ts` / `glob.ts`）、shell（Bash）、session（TodoWrite / AskUserQuestion）。

- **files**：Edit 的匹配在 `src/claude-code/edit-match.ts`（精确匹配，Claude Code 语义）；Edit / Write 在 `personalExtensions.fileIoReadTracking` 生效时要求目标文件已在本会话读过且读后未变（`src/lib/file-reads.ts` 的记账，读后内容被外部改动即拒绝；该开关为 `false` 时不记账、不校验、结果不带 `details.reads`）；写保护经 `src/lib/write-guard.ts` 与 opencode 侧共享，审批展示的 diff 由本工具算好的「变更前后完整内容」直接渲染（见 `openspec/specs/write-guard/spec.md`）；Read 状态创建与 session 恢复归 files 模块所有。
- **LSP 工具族**：`lsp-rename` / `lsp-find-definition` / `lsp-find-reference` / `lsp-inspect` 由 files 模块的 LSP manager 在存在 enabled 服务器时注册（见 `openspec/specs/lsp/spec.md`），实现位于 `src/lib/lsp/`。
- **Grep**：`src/claude-code/grep.ts`，支持 `files_with_matches` / `content` / `count` 输出模式与行号。
- **Glob**：`src/claude-code/glob.ts`，文件模式匹配。
- **Bash**：与 opencode 风格 `bash` 共用 bwrap 沙箱实现（`src/bwrap/`）。
- **TodoWrite / AskUserQuestion**：`src/claude-code/session-tools.ts`。TodoWrite 是完整替换并做输入归一化（trim、`activeForm` 回退 `content`、空白条目不落盘，`status` 原样保留）；AskUserQuestion 为阻塞提问。两者不承诺与 opencode 风格逐点一致。

涉及文件：`src/claude-code/`（index.ts / common.ts / files.ts / edit-match.ts / edit-utils.ts / search.ts / grep.ts / glob.ts / shell.ts / session-tools.ts）。
