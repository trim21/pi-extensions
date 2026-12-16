# Spec Delta

## MODIFIED Requirements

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
- 超时与用户中止的状态行 MUST 位于命令输出之后，使用普通文本输出，MUST NOT 包在 `<system-reminder>` 等 XML 标签中；超时时 MUST NOT 附加沙箱状态提示或用户沙箱提醒，非零退出与用户中止路径的沙箱提示同样以普通文本附上。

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
- **THEN** 载荷的 `exitCode` 为 `null`、`output` 为已捕获的部分输出（超时与中止的区别在文本与 `details` 里）；文本中位于命令输出之后的状态行 MUST 为普通文本的 `Warning: Command timed out ...` / `Warning: Command aborted by user ...`；超时时 MUST NOT 附加沙箱状态提示或用户沙箱提醒，用户中止时的用户沙箱提醒同样为普通文本

#### Scenario: 声明结构不改变既有输出

- **WHEN** 比较改动前后的同一条命令结果
- **THEN** `details`（含 `truncation` / `fullOutputPath`）、结构化载荷与失败时的抛错行为都逐字/逐语义不变；除超时与中止的状态行及沙箱状态提示不再包在 `<system-reminder>` 中、改为普通文本，以及超时不再附带沙箱状态提示与用户沙箱提醒外，文本保持不变
