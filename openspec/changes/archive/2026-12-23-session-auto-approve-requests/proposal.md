# Proposal

## Why

当前非沙盒请求策略只有「需要审批」和「直接拒绝」两种状态：`/bwrap-fs-allow-all`、`/bwrap-network-allow-all` 只放宽沙箱能力，模型主动请求的 `dangerouslyDisableSandbox` 与工作区外写入仍会逐次弹审批框。用户无法为某个会话打开「请求即允许」的模式，在长任务中只能反复确认。

## What Changes

- 非沙盒请求策略增加第三种互斥状态 `yolo`（YOLO 模式）：开启后，会话内未命中规则的提权请求与工作区外写入不再弹审批框，直接放行。
- 新增 `/bwrap-yolo` 命令开启 YOLO 模式；`/bwrap-allow-request` 恢复为需要审批（`ask`），`/bwrap-deny-request` 保持直接拒绝（`deny`）。
- YOLO 状态随会话记录持久化，resume / fork 后恢复，并通过现有事件广播同步到同进程的所有扩展入口。
- YOLO 模式下：`bwrap` 未命中规则的提权请求直接按全权限执行（显式 deny 规则和固定沙箱配置仍生效）；`write-guard` 放行工作区外写入并保留批准后的文件指纹复查；headless 与 codemode 嵌套调用也不再因无法弹框而被拒。
- 状态栏与 system prompt 的沙箱说明标注 YOLO 模式。

## Capabilities

### New Capabilities

### Modified Capabilities

- `bwrap`: 提权审批与状态持久化支持 YOLO 模式（直接放行未命中规则的提权请求，新增 `/bwrap-yolo` 命令并持久化该状态）。
- `write-guard`: YOLO 模式下工作区外写入直接放行（仍做文件指纹复查），不再要求 UI 审批。

## Impact

- `src/lib/request-policy.ts`：请求策略改为三态 `ask | deny | yolo`，事件负载与广播更新。
- `src/bwrap/runtime.ts`：命令注册、审批分支、会话状态读写、状态栏与系统提示。
- `src/lib/write-guard.ts`：YOLO 放行路径。
- 相关测试：`test/request-policy.test.ts`、`test/bwrap-runtime.test.ts`、`test/write-guard.test.ts` 等。
