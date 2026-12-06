# approval-ui Specification

## Purpose

定义工作区外写入与 bwrap 提权共用的审批对话框契约：调用方给出对话框正文与动作列表，UI 层返回「选中某个动作」或「取消」；带输入的动作在选中后收集一段文本。各调用方在自己的 capability 里定义每个返回值对应怎么处理。

## Requirements

### Requirement: 审批对话框的返回契约

审批对话框 MUST 由调用方给出的动作列表构成（每个动作有 label，可带输入提示 `inputPrompt`），并 MUST 只以以下结果之一返回：

- 选中不带输入的动作：返回该动作的 label；
- 选中带输入的动作：先弹自由文本输入框，提交后返回该 label 与 trim 后的文本（空串是合法的显式空提交）；
- 取消：动作列表被关闭 / Esc，或整个对话框被中止。

输入框的取消（Esc）MUST 回到动作列表重新选择，MUST NOT 被当成空提交，也 MUST NOT 结束整个对话框；只有输入框随整个对话框一起被中止时才返回取消。取消 MUST 与选中任何拒绝动作区分开：调用方 MUST NOT 把取消当成显式拒绝理由，也 MUST NOT 在取消时持久化审批规则。

#### Scenario: 选中动作直接返回

- **WHEN** 用户在动作列表选中一个不带输入的动作
- **THEN** 调用方拿到该动作的 label，对话框不再要求额外输入

#### Scenario: 带输入的动作先收集文本

- **WHEN** 用户选中一个带输入提示的动作并提交文本
- **THEN** 调用方拿到该动作的 label 与 trim 后的文本；只含空白字符的提交按空串返回

#### Scenario: 输入框取消回到动作列表

- **WHEN** 用户选中带输入的动作，随后在输入框按 Esc
- **THEN** 回到动作列表重新选择，不返回空串，也不结束对话框；只有显式空提交才产生空串

#### Scenario: 动作列表取消

- **WHEN** 用户在动作列表按 Esc，或工具调用的中止信号关闭了对话框
- **THEN** 返回取消；调用方按自己 capability 的取消语义处理，不产生拒绝理由，也不持久化规则

## Implementation

共享实现在 `src/lib/ui.ts` 的 `selectWithOptionalInput`（组合 `ui.select` 与 `ui.input`）：选中 `inputPrompt` 动作时进入输入框，输入框 Esc 用 `continue` 回到选择列表；`signal` 中止时直接返回 `undefined`。当前调用方是 bwrap 提权审批；写保护在 `src/lib/write-guard.ts` 内有等价的内联循环。

涉及文件：`src/lib/ui.ts`。
