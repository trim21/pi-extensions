# Design

## Context

密钥链路现状（`src/aft/`）：

- `config.ts` 的 `loadAftConfig()` 读用户级 `~/.config/cortexkit/aft.jsonc`，`rawConfigSchema` 声明了 `semantic.api_key`（注释称「本扩展独有」），`remoteOf()` 把它放进 `SemanticRemote.apiKey`。
- `bridge.ts` 的 `createAftPool()` 拿到 `semantic.apiKey` 后注入 `childEnv[apiKeyEnv ?? SEMANTIC_API_KEY_ENV]`，`apiKeyEnv` 缺省时追加一份 inline user tier（`api_key_env: AFT_SEMANTIC_API_KEY`）让引擎知道去哪个变量取值。
- 问题：`readConfigTiers()` 把 aft.jsonc **原文**（含 `api_key` 字面量）作为 config tier 交给 Rust；新版 aft 的 `handle_vault_config_keys`（`crates/aft-base/src/config_resolve.rs`）对 `semantic.api_key` 字面量直接报错，standalone 模式只接受 `api_key_env`。

本仓库扩展自有配置的既有模式：`~/.pi/agent/` 下每个需要自己配置的扩展一个 JSON 文件（`openai-cost.json`、`proxy.json`、`lsp.json`、`sandbox.json`），解析用 typebox schema + `Value.Parse`（`parseWithSchema`）。

## Goals / Non-Goals

**Goals:**

- 密钥值永远不进入传给引擎的 config tier，只走子进程环境变量。
- aft.jsonc 中任何影响 Rust 行为的字段继续由 Rust 自己读，扩展不重复搬运。
- 密钥来源单一：`~/.pi/agent/aft.json`，行为与文件缺失/损坏可预期。

**Non-Goals:**

- 不做从 `~/.pi/agent/models.json` 按路径引用密钥（曾讨论过，用户裁定不做）。
- 不改 `api_key_env` 的解析来源（仍在 aft.jsonc，Rust 原生消费）。
- 不自动改写或删除用户 aft.jsonc 里的残留字段，只告警。

## Decisions

1. **新增 `~/.pi/agent/aft.json` 作为密钥存放地，而不是让 bridge 剔除 tier 里的 `api_key` 后沿用 aft.jsonc。**
   剔除方案（曾考虑）能让旧配置继续工作，但要在 JS 侧重新序列化 JSONC（丢注释）、还要区分 user/project tier 的信任边界，且「密钥写在会被原文转发给 Rust 的文件里、靠调用方自觉剔除」的模式太脆弱—— aft 端一次 schema 变更就会再坏一次。独立文件让「这文件永远不传给 Rust」成为结构保证而非约定。
2. **`rawConfigSchema` 直接删除 `semantic.api_key`，而不是保留读取但仅用于兼容。** 读取但不用只会掩盖迁移问题；显式告警 + 不读取逼出干净的迁移路径。
3. **告警放在 `registerForSession`（`src/aft/index.ts`），复用 `loadAftConfig` 判定。** 与现有「indexes.semantic 开了但后端没配好」的告警同一位置、同一模式；`ctx.ui.notify` 一次性提示，不重复刷屏。
4. **`loadAftCredentials()` 只负责密钥值，合并逻辑放 `index.ts`。** `config.ts` 保持「读文件、schema 校验、回退默认」的纯函数形态；`SemanticRemote` 形状不变，`apiKey` 字段换数据源，变量名仍完全由 aft.jsonc 的 `semantic.api_key_env` 决定（缺省 `SEMANTIC_API_KEY_ENV`），`bridge.ts` 零改动。
5. **解析容错沿用仓库惯例**：文件缺失、非法 JSON、形状不符都整体回退空（不配密钥），不抛错——注册决策宁可保守，不因配置写错让扩展加载失败（与 `loadAftConfig` 注释同一原则）。

## Risks / Trade-offs

- [用户升级后语义搜索静默失效（没看到告警就重启）] → 告警文案写明后果（configure 失败 / 密钥缺失退化为词法）与两个去处；`indexes.semantic` 开着且 aft.jsonc 残留 `api_key` 时告警必然出现。
- [`~/.pi/agent/aft.json` 里明文密钥的文件权限] → 与 `openai-cost.json` 等既有用户配置同级风险；aft 引擎对 `~/.config/cortexkit` 的要求（secret 不进 settings 文件夹）由「该文件永不传给 Rust」缓解，文件权限遵循用户目录默认（不额外 chmod，与既有配置文件一致）。
- [aft 端未来把 `api_key_env` 也退役] → 非本变更范围；届时 Rust 侧要求 `{vault:...}` 引用，standalone 模式将需要新的注入协议，另立变更。

## Migration Plan

1. 实现后，配过 `semantic.api_key` 的机器把值移到 `~/.pi/agent/aft.json` 的 `semantic.api_key`（或直接依赖 `api_key_env` 环境变量），并从 aft.jsonc 删除该行。
2. 回滚：还原 `src/aft/config.ts` / `index.ts` 即恢复旧行为；`~/.pi/agent/aft.json` 多出的文件无副作用。

## Open Questions

（无）
