# approval-ui Specification

## Purpose

定义所有需要用户审批的工具调用所共用的交互协议：审批模式的取值语义、`confirm` 第一层的两选项约束、批准与取消的共享语义，以及两种模式共用对话框正文的约束；具体动作与拒绝后流程由各审批 capability 定义。

## Requirements

### Requirement: 审批交互模式

需要用户审批的工具调用（工作区外写入、bwrap 提权等）SHALL 按 `personalExtensions.approvalUi` 选择交互模式。`"confirm"`（缺省）的第一层确认框 MUST 只提供「放行」与「拒绝」两个选项，MUST NOT 直接给出「拒绝并附理由」等其他动作；只有拒绝后才进入调用方 capability 定义的后续流程（追问理由或展开完整动作列表）。`"select"` 一次列出调用方 capability 定义的全部动作（含放行、拒绝与拒绝并附理由），行为与引入本 capability 前一致。

两种模式 MUST 共用同一份对话框正文，且批准后的处理（批准复查、执行与副作用）MUST 与 `select` 模式下选放行完全相同。取消（Esc / 对话框被中止）在两种模式下 MUST 都按 `cancelled` 处理，MUST NOT 产生放行、拒绝理由或持久化规则。

各 capability 自己定义放行的标签、动作集合与拒绝后的流程；本 capability 只约束上述共享协议与 `approvalUi` 取值的语义。

#### Scenario: confirm 模式第一层只有两项

- **WHEN** `approvalUi` 未配置或为 `confirm`，某工具调用触发审批
- **THEN** 第一层确认框只提供放行与拒绝两个选项，不提供「拒绝并附理由」等其他动作

#### Scenario: confirm 模式批准等价于 select 放行

- **WHEN** `approvalUi` 为 `confirm`，用户在第一层选放行
- **THEN** 按调用方 capability 的放行路径继续（批准复查、执行与副作用与 `select` 模式下选放行相同），不进入拒绝后的后续流程

#### Scenario: confirm 模式拒绝进入 capability 定义的后续流程

- **WHEN** `approvalUi` 为 `confirm`，用户在第一层选拒绝
- **THEN** 进入调用方 capability 定义的拒绝后续流程（追问理由或展开完整动作列表），不直接结束审批

#### Scenario: 两种模式取消语义一致

- **WHEN** 用户在审批框按 Esc，或对话框被工具调用中止
- **THEN** 按 `cancelled` 处理，与 `select` 模式一致，不产生放行、拒绝理由或持久化规则

#### Scenario: select 模式保持原有列表

- **WHEN** `approvalUi` 显式设为 `select`
- **THEN** 审批框一次列出调用方 capability 定义的全部动作（含放行、拒绝与拒绝并附理由），行为与引入本 capability 前一致

## Implementation

共享辅助是 `src/lib/ui.ts` 的 `confirmApproval`：用两选项 `select` 实现确认（Esc 返回 `undefined`），不用 `ctx.ui.confirm`（Esc 会被当成拒绝，丢失 `cancelled` 语义）。模式由 `personalExtensions.approvalUi` 经主入口、文件工具集与 bwrap runtime 显式注入。

涉及文件：`src/lib/ui.ts`。
