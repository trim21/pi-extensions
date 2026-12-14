# Proposal

## Why

新版 aft 二进制在 configure 阶段拒绝用户级 `aft.jsonc` 里的字面量 `semantic.api_key`（要求 `{vault:<credential id>}` 引用，而 standalone pi 没有 vault），导致所有 aft 工具调用 configure 失败。同时 `aft.jsonc` 会被 bridge 原文作为 config tier 传给 Rust 进程，任何写进该文件的密钥都会到达 Rust 侧，本就不该作为扩展侧密钥的存放地。

## What Changes

- 新增扩展自有配置文件 `~/.pi/agent/aft.json`（永不传给 Rust）：`semantic.api_key` 存放 embedding 密钥字面量，字段可省略（无鉴权端点）。
- `src/aft/config.ts`：`rawConfigSchema` 移除 `semantic.api_key`（aft.jsonc 不再是密钥来源）；新增 `loadAftCredentials()` 按 typebox schema + `Value.Parse` 解析 `~/.pi/agent/aft.json`，文件缺失、非法 JSON 或形状不符时整体回退空。
- `src/aft/index.ts`：`SemanticRemote.apiKey` 改从 `~/.pi/agent/aft.json` 取；注入的环境变量名沿用 aft.jsonc 的 `semantic.api_key_env`，缺省 `AFT_SEMANTIC_API_KEY`（与现行为一致）。
- `src/aft/bridge.ts` 注入逻辑不变：值仍只进子进程环境变量，不进 config tier。
- 迁移提示：aft.jsonc 里残留 `semantic.api_key` 时，注册阶段 `ctx.ui.notify` 告警，说明新版 aft 会因此 configure 失败，指出两个去处（`~/.pi/agent/aft.json` 或 `api_key_env` 命名的环境变量）。
- **BREAKING**：aft.jsonc 里的 `semantic.api_key` 不再被本扩展读取；继续留在该文件还会让新版 aft 引擎 configure 失败，必须迁走。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `aft`: 语义搜索密钥的来源从用户级 aft.jsonc 改为扩展自有配置 `~/.pi/agent/aft.json`；新增「密钥值不得进入传给引擎的配置 tier」与「残留字面量密钥的迁移告警」要求。

## Impact

- 代码：`src/aft/config.ts`、`src/aft/index.ts`（`src/aft/bridge.ts` 不变）。
- 测试：`test/aft-config.test.ts`（credentials 解析）、`test/aft-bridge.test.ts`（注入来源）。
- 用户：需要在 aft.jsonc 里配过 `semantic.api_key` 的机器把值迁到 `~/.pi/agent/aft.json` 或环境变量，否则新版 aft 引擎 configure 失败。
