# Proposal

## Why

LSP 启动时通过 `initializationOptionsCommand` 计算初始化参数的脚本拿不到当前 pi 会话标识，无法按会话区分行为或共享进程外状态。另外 `lsp-config` 目前作为 skill 注册，其全文描述会无条件进入模型上下文，而它只在配置或排查 LSP 时才有用。

## What Changes

- `initializationOptionsCommand` 子进程的环境增加 `PI_SESSION_ID`，取当前 pi 会话的 session id；`setup`、`env.sh` 与语言服务器进程本身不受影响。
- 新增 `/lsp-config` 扩展命令：调用时把完整的 LSP 配置文档注入模型上下文，不触发新回合；平时不占用默认上下文。
- `src/skills/lsp-config/` 不再作为 skill 注册，文档移到 LSP 模块旁（`src/lib/lsp/lsp-config.md`），由命令按需读取。
- 文档补充 `initializationOptionsCommand` 的插件契约（cwd / env / stdout / `PI_SESSION_ID`）说明。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `lsp`: `initializationOptionsCommand` 的环境新增 `PI_SESSION_ID`；LSP 配置文档改为通过 `/lsp-config` 命令按需注入，不再作为 skill 常驻上下文。

## Impact

- 代码：`src/lib/lsp/lsp.ts`（session id 传递、`/lsp-config` 命令）、`src/lib/lsp/adapter.ts`（spawn 签名）、`src/lib/lsp/server-config.ts`（命令环境）、`src/lib/tool-services.ts`（startup options 透传）。
- 文档/注册：`package.json` 的 `pi.skills` 扫描结果变化（删除 `src/skills/lsp-config/SKILL.md`），文档迁移到 `src/lib/lsp/lsp-config.md`。
- 测试：`test/lsp-server-config.test.ts`、`test/lsp-config.test.ts`（或新增命令测试）。
- 兼容性：`PI_SESSION_ID` 与 pi 内置 Bash 工具导出的变量同名；未配置 `initializationOptionsCommand` 的服务器行为不变。
