# Tasks

## 1. config.ts：自有配置解析

- [x] 1.1 `rawConfigSchema` 移除 `semantic.api_key` 字段及其注释，`SemanticRemote.apiKey` 文档注释改为「来自 ~/.pi/agent/aft.json」
- [x] 1.2 新增 credentials schema 与 `loadAftCredentials(credentialsPath)`：读 `~/.pi/agent/aft.json`（typebox + `parseWithSchema`，shape `{ semantic: { api_key?: string } }`），缺失 / 非法 JSON / 形状不符整体回退空；默认路径用 `getAgentDir()` 拼接
- [x] 1.3 `test/aft-config.test.ts` 补 `loadAftCredentials` 用例：正常解析、文件缺失、非法 JSON、`api_key` 带空白 trim、形状不符回退

## 2. index.ts：合并与告警

- [x] 2.1 `createAftTools` 里合并密钥来源：`cfg.semanticRemote` 存在时用 `loadAftCredentials()` 的 `api_key` 填 `SemanticRemote.apiKey`；`apiKeyEnv` 保持取 `cfg`（aft.jsonc）的值
- [x] 2.2 注册阶段检测 `semantic.api_key` 残留：给 `loadAftConfig` 增加残留标记（如 `semanticApiKeyLegacy`），存在时 `ctx.ui.notify` 迁移告警（写明 configure 失败后果与两个去处）
- [x] 2.3 更新 `src/aft/index.ts` 头部注释与 `config.ts` 顶部模块注释中关于密钥来源的描述

## 3. bridge 与测试

- [x] 3.1 确认 `bridge.ts` 无需改动；`test/aft-bridge.test.ts` 补一条「密钥值经 childEnv 注入、config tier 不含 api_key」的断言（如有现成注入测试则扩展之）
- [x] 3.2 补/改 `test/aft-config.test.ts`：aft.jsonc 含 `semantic.api_key` 时解析结果不再带 `apiKey`，且 `semanticApiKeyLegacy` 为 true

## 4. 验证

- [x] 4.1 `pnpm test`（至少 aft 相关测试文件）全绿
- [x] 4.2 `pnpm check` 与 `pnpm lint` 全绿
- [ ] 4.3 手工冒烟：本机 `~/.pi/agent/aft.json` 写入密钥、aft.jsonc 去掉 `api_key` 后，重启 pi 会话确认 `aft_outline` 不再报 configure rejected，迁移告警在残留字段出现时出现
