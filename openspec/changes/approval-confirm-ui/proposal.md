# Proposal

## Why

两处审批对话框（工作区外写入、bwrap 提权）都把「批准 / 拒绝 / 拒绝并附理由」放进同一个列表：最常见的批准路径也要在一屏选项里挑，且「拒绝并附理由」这种只有拒绝时才需要的选项一直占着一行。把一个纯是/否确认放到第一层，只有拒绝时才追问理由或展开其余选项，可以让常见路径更快，也让拒绝反馈更聚焦。

## What Changes

- 新增 `personalExtensions.approvalUi: "select" | "confirm"`，缺省 `"confirm"`（新交互）；`select` 保留改动前的完整列表行为。非法取值告警并回退 `confirm`。
- `confirm` 模式下的写保护审批：
  - 第一层是两选项确认（`Approve once` / `Block`）；对话框正文仍是工具名、路径与 diff 预览。
  - Esc/关闭 = `cancelled`（保留现有语义，并继续中止工具调用）。
  - 选 `Block` 后弹理由输入框：非空提交回给模型 `user deny <tool>: <reason>`，空提交或取消回 `blocked`。
- `confirm` 模式下的 bwrap 提权审批：
  - 第一层是两选项确认（`Allow once` / `Deny`）；对话框正文仍是 reason、命令、workdir。
  - `Allow once` 直接放行，不再进入规则子菜单。
  - `Deny` 后弹完整的现有动作列表（`Allow once` / `Deny` / `Deny with reason` / `Run this in sandbox` / `Edit approval rules`），保留「勾选规则后放行」这条路径；Esc = `cancelled`。
  - 与旧模式一致：`Deny` / `Deny with reason` 仍会持久化子菜单里勾选的规则。
- `select` 模式的两处审批行为保持不变。
- 两套模式共用同一份对话框正文与同一份拒绝文案来源，避免信息随模式变化。
- 共享交互协议（第一层两选项、`Esc` = `cancelled`、批准等价、正文一致）收敛到新的 `approval-ui` capability；`write-guard` / `bwrap` 只定义各自的动作集合与拒绝后流程，不再重复描述协议本身。

## Capabilities

### New Capabilities

- `approval-ui`: 审批交互的共享协议——`approvalUi` 取值的语义、`confirm` 第一层只有放行/拒绝两项、批准等价于 `select` 放行、两种模式取消都按 `cancelled`、共用对话框正文。

### Modified Capabilities

- `write-guard`: 外部路径审批按 `approval-ui` 协议分模式；`confirm` 模式下拒绝才追问理由，并定义本 capability 的动作标签与拒绝文案。
- `bwrap`: 提权审批按 `approval-ui` 协议分模式；`confirm` 模式的拒绝分支保留现有完整动作列表。
- `tool-registration`: `personalExtensions` 新增 `approvalUi` 字段与缺省值、非法值告警。

## Impact

- 配置：`src/lib/tools-config.ts`（schema、解析、`ToolsConfig`）。
- 审批对话框：`src/lib/ui.ts`（新模式的两步确认辅助）、`src/lib/write-guard.ts`、`src/bwrap/runtime.ts`。
- 模式注入：`src/lib/tool-services.ts`、`src/index.ts`、`src/spawn-agent.ts`、`src/claude-code/index.ts`、`src/claude-code/files.ts`、`src/opencode/index.ts`、`src/opencode/files.ts`、`src/web/fetch.ts`、`src/lib/lsp/rename-tool.ts`。
- 测试：`test/tools-config.test.ts`、`test/write-guard.test.ts`、`test/bwrap-runtime.test.ts`、`test/ui.test.ts`。
- 不改变审批触发条件、规则判定、批准后的指纹复查、headless/Windows 降级与请求策略。
