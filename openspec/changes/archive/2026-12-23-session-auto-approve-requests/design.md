# Design

## Context

See proposal.md - Why. 当前 `RequestPolicy`（`src/lib/request-policy.ts`）是单一的 `denyRequests` 布尔开关，由 `/bwrap-deny-request` / `/bwrap-allow-request` 设置，经 `pi.events` 广播，并持久化在 `SANDBOX_STATE_ENTRY`（`bwrap:sandbox-state`）的 `denyRequests` 字段中。消费方只有两处：`BwrapRuntime.execute` 的提权审批分支与 `guardWriteAccess` 的工作区外写入分支。YOLO 需要成为第三种互斥状态并沿用同一条广播与持久化通道。

## Goals / Non-Goals

**Goals:**

- 会话级 YOLO 模式对 `bwrap` 提权请求与 `write-guard` 工作区外写入统一生效，隐藏面（文件工具、web_fetch、lsp-rename、codemode）自动跟随。
- 状态可持久化、可恢复、跨入口同步；现有 `/bwrap-allow-request` 与 `/bwrap-deny-request` 语义不变。

**Non-Goals:**

- 不放宽固定沙箱（子代理声明的配置），不改变 `approvalRules` 的 `deny` 规则优先级。
- 不改变沙箱 fs/network 轴本身的含义；YOLO 只决定「需要审批的请求怎么处理」，不会自动切换沙箱模式。

## Decisions

- **策略值建模为 `ask | deny | yolo` 三态**。`RequestPolicy` 提供 `mode()`、`deniesRequests()`、`yoloRequests()` 与 `setMode(mode)`；事件负载改为 `{ requestPolicy: RequestPolicyMode }`。相比在现有布尔上叠加 `autoApproveRequests`，三态强制互斥，避免 deny 与 yolo 同时为真的非法组合。
- **持久化向后兼容**：`sandboxStateSchema` 增加可选 `requestPolicy`，保留旧 `denyRequests` 仅用于读取旧会话记录（`requestPolicy` 缺失且 `denyRequests === true` 时按 `deny` 解析）；新写入只写 `requestPolicy`。固定沙箱始终忽略记录。
- **命令命名**：新增 `/bwrap-yolo` 开启 YOLO；`/bwrap-allow-request` 设为 `ask`；`/bwrap-deny-request` 设为 `deny`。三者都调用同一个 `setRequestPolicy` 持久化与通知逻辑，状态栏与系统提示分别标注 `(YOLO)`。
- **bwrap 优先级**：固定沙箱或 `deny` 策略仍最先直接拒绝；随后规则集 `evaluate` 给出 `deny` 仍拒绝、`allow` 仍放行；只有 `evaluate` 返回未命中且策略为 `yolo` 时才跳过 `approveFullAccess` 直接按全权限执行。这样显式配置的 deny 规则不会被 YOLO 覆盖，headless 与 codemode 的 `unapprovable` 限制也因无需弹框自然解除。
- **write-guard 判定顺序**：`deniesRequests` → `yoloRequests`（先做 `requireApprovedContentStillCurrent` 指纹复查再放行）→ `unapprovable` → Windows → 无 UI → 弹窗。YOLO 放在平台/UI 限制之前，因为该模式不依赖审批交互，这也让 headless、codemode、Windows 的行为与条目描述一致。
- **状态展示**：`statusLabel` 与 `sandboxNoticeLines` 在 YOLO 时追加说明，使模型在 system prompt 中知道当前提权请求会被直接放行。

## Risks / Trade-offs

- [YOLO 关闭了所有交互式防线] → 这是用户显式开启的会话级选择；固定沙箱与显式 deny 规则仍保留，且命令命名/状态栏持续可见。
- [旧会话记录格式] → 读取时兼容旧 `denyRequests` 字段，新写入不依赖旧字段。
- [codemode/headless 也被放行] → 与 YOLO 语义一致（无需 UI 也能批准），在 spec 与 system prompt 中明确写出，避免误以为仍然拒绝。
