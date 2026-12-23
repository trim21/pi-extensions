# opencode-tools Specification

## Purpose

opencode 风格工具集（小写 `read` / `edit` / `write` / `grep` / `glob` / `bash` / `todowrite` / `question`，外加 LSP 专属的 `lsp-rename` / `lsp-find-definition` / `lsp-find-reference` / `lsp-inspect`），一次加载全部注册，与 Claude Code 风格工具集互斥（按预期只启用一套）。

## Requirements

### Requirement: read 读取文件

读取文件内容，支持文本与图片。

#### Scenario: 文本文件读取

- **WHEN** 读取文本文件
- **THEN** 返回文件内容，输出截断到 2000 行或 50KB（先到为准）；大文件用 `offset` / `limit` 分段读取

#### Scenario: 图片读取

- **WHEN** 读取图片文件（jpg / png / gif / webp）
- **THEN** 图片作为附件发送（当前模型支持视觉时）

#### Scenario: 读取报告诊断

- **WHEN** 读取的文件匹配某个已启用的 LSP 服务器
- **THEN** 读取结果后附上该文件的 LSP 诊断（与 edit / write 同一条驻留路径）

### Requirement: edit 编辑文件

按 opencode 的 schema 与匹配引擎编辑文件。`fileIoReadTracking` 生效时（缺省），目标文件 MUST 已在本会话读过且读后未变。

#### Scenario: 多策略匹配

- **WHEN** 在文件中查找待替换内容
- **THEN** 按顺序尝试 8 种匹配策略（精确、行尾空白容差、块锚定、空白规范化、缩进灵活、边界修剪、上下文感知、多次出现），第一个匹配成功即替换；上游的转义规范化策略（`EscapeNormalizedReplacer`）有意省略（反转义 `\n` / `\t` 会把字面反斜杠序列改错）

#### Scenario: 编码规范化

- **WHEN** 编辑含 BOM 或 CRLF/LF 行尾的文件
- **THEN** 自动处理 BOM 与行尾转换，替换成功后恢复原格式

#### Scenario: 未读或读后被改动时拒绝

- **WHEN** `fileIoReadTracking` 生效，且目标文件未在本会话读过，或读取后磁盘内容发生变化
- **THEN** 拒绝编辑，提示先读或重读，文件不变

#### Scenario: 关闭已读记账后不拒绝

- **WHEN** `personalExtensions.fileIoReadTracking` 为 `false`，目标文件未在本会话读过或读后已被改动
- **THEN** 编辑照常进行，结果不带 `details.reads`；写保护审批照常

### Requirement: write 写入文件

创建或覆盖文件。`fileIoReadTracking` 生效时（缺省），新建文件不要求先读；覆盖已存在文件 MUST 要求该文件已在本会话读过且读后未变。该开关为 `false` 时不做任何已读状态校验，未读过或读后已变动的已存在文件照常覆盖。

#### Scenario: 创建与覆盖

- **WHEN** 写入文件
- **THEN** 文件不存在则创建（自动建父目录），存在则覆盖；写入受写保护约束（workspace 边界）

#### Scenario: 未读过时拒绝

- **WHEN** `fileIoReadTracking` 生效，且目标文件已存在但本会话从未读过
- **THEN** 拒绝写入，提示先读，文件不变

#### Scenario: 读后被改动时拒绝

- **WHEN** `fileIoReadTracking` 生效，且文件已被读过，但磁盘内容在读取后发生变化或被删除
- **THEN** 拒绝写入，提示重读，文件不变

#### Scenario: 关闭已读记账后不拒绝

- **WHEN** `personalExtensions.fileIoReadTracking` 为 `false`，覆盖一个未读过或读后已被改动的文件
- **THEN** 写入照常进行，结果不带 `details.reads`；写保护审批照常

### Requirement: grep / glob 搜索

基于 ripgrep 的内容搜索与文件模式匹配。

#### Scenario: grep 搜索内容

- **WHEN** 按正则搜索文件内容（可选 `path` / `include` 收窄范围）
- **THEN** 返回匹配的文件路径与行号；隐藏文件参与搜索、`.git` 排除在外，结果上限 100 条

#### Scenario: glob 匹配文件

- **WHEN** 按 glob 模式查找文件（如 `**/*.js`）
- **THEN** 返回匹配的文件绝对路径，结果上限 100 个

### Requirement: bash 沙箱执行

命令在 bwrap 沙箱内执行，内置默认超时。工具 MUST 声明输出结构，并在命令执行结束（含非零退出、超时、中止）时给出与该结构匹配的载荷（`structuredResult`）：

```ts
{
  exitCode: number | null;
  output: string;
}
```

字段语义与 claude-code 侧 `Bash` 完全一致（脚本换工具集不用改代码）：载荷只有这两个字段，没有 `ok` / `status` 之类的标志；`exitCode` 在被信号终止（超时、中止）或没有退出码时为 `null`；`output` 是命令的**完整**输出（stdout / stderr 已合并，文本被截断时从落盘文件读回全文），MUST NOT 混入工具追加的截断提示、退出码状态行或沙箱状态说明。非零退出 MUST 是成功的结构化结果，`details`（`exitCode` / `truncated` / `fullOutputPath` / `timeout`）与非超时/中止路径的文本 MUST 保持不变。超时与用户中止的状态行 MUST 位于命令输出之后，使用普通文本输出，MUST NOT 包在 `<system-reminder>` 等 XML 标签中；超时与用户中止时 MUST NOT 附加沙箱状态提示或用户沙箱提醒，非零退出路径的沙箱提示同样以普通文本附上。

#### Scenario: 沙箱执行命令

- **WHEN** 执行 bash 命令
- **THEN** 命令在 bwrap 沙箱内运行（文件系统 + 网络隔离按模式生效），内置默认超时，文本与 `details` 与今天一致，同时给出 `{ exitCode, output }` 载荷

#### Scenario: 非零退出码是正常结果

- **WHEN** 命令以非零退出码结束
- **THEN** 载荷的 `exitCode` 就是该退出码，调用本身是成功的，脚本可以据它分支

#### Scenario: 输出被截断时载荷仍是全文

- **WHEN** 命令输出超过上限（文本被截断、完整输出落到文件）
- **THEN** 文本与 `details` 与今天一致，而载荷的 `output` 是完整输出，且不含工具追加的任何提示文本

#### Scenario: 超时与中止

- **WHEN** 命令超过超时上限或被用户中止
- **THEN** 载荷的 `exitCode` 为 `null`、`output` 为已捕获的部分输出（超时与中止的区别在文本与 `details` 里）；文本中位于命令输出之后的状态行 MUST 为普通文本的 `Warning: Command exceeded timeout ...` / `Warning: Command aborted by user ...`，`details.timeout` 仍按原语义设置；超时与用户中止时 MUST NOT 附加沙箱状态提示或用户沙箱提醒

#### Scenario: 声明结构不改变既有输出

- **WHEN** 比较改动前后的同一条命令结果
- **THEN** `details`、结构化载荷与失败时的抛错行为都逐字/逐语义不变；除超时与中止的状态行不再包在 `<system-reminder>` 中、改为普通文本，以及超时与用户中止不再附带沙箱状态提示与用户沙箱提醒外，文本保持不变

### Requirement: 非零退出的沙箱提示

bash 工具在沙箱内的命令以非零退出码结束时，MUST 在输出后以普通文本附上且只附上一句 `Warning: This command ran in a sandbox.`。

#### Scenario: 沙箱内非零退出

- **WHEN** 沙箱内的命令以非零退出码结束
- **THEN** 命令输出后附带的普通文本块为 `Warning: This command ran in a sandbox.`

#### Scenario: 提示不重复状态与提权说明

- **WHEN** 沙箱内的命令以非零退出码结束
- **THEN** 提示 MUST NOT 包含文件系统写边界、网络层级或 `dangerouslyDisableSandbox` 等提权说明

### Requirement: todowrite 任务列表

完整列表替换语义的任务列表工具。

#### Scenario: 完整替换

- **WHEN** 模型调用 `todowrite` 传入完整 todo 列表
- **THEN** 整体替换当前列表（无单条增删改动作）；状态支持 `pending` / `in_progress` / `completed` / `cancelled`，优先级支持 `high` / `medium` / `low`

#### Scenario: 持久化与渲染

- **WHEN** 调用 `todowrite`
- **THEN** 列表存入工具结果 `details.todos`，跟随会话分支自动恢复；以完整 markdown 列表渲染（pendant 面板自动展开）

### Requirement: question 阻塞提问

阻塞式提问工具，等待用户作答。

#### Scenario: 提问并等待

- **WHEN** 模型调用 `question` 提出一个问题或多个问题
- **THEN** 工具挂起等待用户作答（单选 / `multiple: true` 时多选），答案返回给模型；跳过的问题返回空数组

#### Scenario: 自定义答案

- **WHEN** 用户不选预设选项
- **THEN** 可通过 `Type your own answer.` 自由输入

#### Scenario: 取消自由输入不算作答

- **WHEN** 用户在 `Type your own answer.` 的输入框按 Esc
- **THEN** 回到选项列表重新选择，不把取消当成一次空答案；在选项列表上再按 Esc 才跳过该问题（返回空数组）。只有显式空提交才按 `Unanswered` 处理

## Implementation

入口 `src/opencode/index.ts` 聚合注册六组工具：files（read / edit / write，统一构建并共享 LSP service）、grep / glob（ripgrep 搜索）、todo、question、bash。

- **read**：文本按 2000 行 / 50KB 截断（先到为准），支持 `offset` / `limit` 分段；图片（jpg / png / gif / webp）作为附件发送。
- **edit**：匹配引擎在 `src/opencode/edit-engine.ts`（核心 replacer 与 `replace()` 直接复制自 opencode），8 种匹配策略按顺序尝试、第一个成功即替换（有意省略上游的 `EscapeNormalizedReplacer`）；自动处理 BOM、CRLF/LF 行尾转换与文件写入队列（`withFileMutationQueue`）；目标文件 MUST 已在本会话读过且读后未变，否则拒绝；写入后报告 LSP 诊断。
- **grep / glob**：`src/opencode/grep.ts` / `src/opencode/glob.ts`，ripgrep 后端，各上限 100 条结果。
- **write**：`guardWriteAccess` 过写保护后写入，自动创建父目录；若该文件已被读过且磁盘内容在读取后发生变化（或被删除），拒绝覆盖。
- **bash**：走 bwrap 沙箱执行（与 Claude Code 风格 `Bash` 共用 `src/bwrap/` 实现）。
- **todowrite**：完整列表替换语义，列表存 `details.todos` 随会话分支恢复，用 `details.pendant.markdown` 渲染（`src/lib/pendant.ts` 约定）。
- **question**：交互走 pi 内置 `ctx.ui.select` / `ctx.ui.input`，阻塞等用户作答；追问输入统一经 `src/lib/ui.ts` 的 `selectWithOptionalInput`（Esc 回到选项列表），Claude Code 风格的 `AskUserQuestion` 共用同一实现。
- **LSP 工具族**：`lsp-rename` / `lsp-find-definition` / `lsp-find-reference` / `lsp-inspect` 由 files 模块的 LSP manager 在存在 enabled 服务器时注册（见 `openspec/specs/lsp/spec.md`）。

涉及文件：`src/opencode/`（index.ts / files.ts / edit-engine.ts / ripgrep.ts / grep.ts / glob.ts / bash.ts / todo.ts / question.ts）。
