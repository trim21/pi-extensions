# Spec Delta

## MODIFIED Requirements

### Requirement: 语义搜索只使用外部 embedding 后端

`aft_search` 的 embedding 计算 MUST 走外部 HTTP 后端（`openai_compatible` 或 `ollama`）；引擎默认的本地 ONNX `fastembed` 后端 MUST NOT 采用（内网镜像不提供 ONNX Runtime）。

embedding 密钥的值 SHALL 只来自扩展自有配置 `~/.pi/agent/aft.json`（`semantic.api_key`，可选）或 `api_key_env` 命名的环境变量；密钥值 MUST NOT 进入任何传给引擎的配置 tier。用户级 `aft.jsonc` 里的 `semantic.api_key` 不再被本扩展读取；该字段残留时，工具注册阶段 SHALL 给出迁移告警。

#### Scenario: 后端类型决定注册

- **WHEN** `indexes.semantic` 开启（默认开启）且 `semantic.backend` 缺省或为 `fastembed`
- **THEN** 不注册 `aft_search`

#### Scenario: 外部后端就绪即注册

- **WHEN** `semantic.backend` 为 `openai_compatible` 或 `ollama` 且给出非空 `semantic.base_url`
- **THEN** 注册 `aft_search`，尾部斜杠在判定前被忽略

#### Scenario: 密钥由配置文件提供、扩展负责送达

- **WHEN** 用户在 `~/.pi/agent/aft.json` 配了 `semantic.api_key`
- **THEN** 扩展把该值注入 aft 子进程的环境变量；用户未指定 `semantic.api_key_env` 时，扩展还以用户级 config tier 追加一个固定的内部变量名，使 aft 知道去读哪个变量

#### Scenario: 用户指定变量名时以其为准

- **WHEN** 配置给出 `semantic.api_key_env`
- **THEN** 值注入到该变量名下且不追加额外 config tier；只给 `api_key_env` 而不给密钥值时扩展不注入任何值，由 aft 自行读取 shell 里的同名变量

#### Scenario: 无鉴权端点

- **WHEN** `~/.pi/agent/aft.json` 未配密钥值、环境变量也没有值
- **THEN** `base_url` 就绪即注册 `aft_search`，且不注入任何凭据

#### Scenario: 密钥不外泄

- **WHEN** 扩展写日志、抛错或渲染 pendant
- **THEN** MUST NOT 出现密钥值；传给引擎的 config tier 中只允许出现变量名

#### Scenario: 自有配置文件缺失或损坏

- **WHEN** `~/.pi/agent/aft.json` 不存在、非法 JSON 或字段形状不符
- **THEN** 视为未配置密钥（整体回退空），扩展照常启动，不因该文件失败

#### Scenario: aft.jsonc 残留字面量密钥

- **WHEN** 用户级 `aft.jsonc` 的 `semantic` 下仍写着 `api_key` 字面量
- **THEN** 工具注册阶段 notify 迁移告警，说明新版 aft 引擎会因该字段 configure 失败，并指出两个去处（`~/.pi/agent/aft.json` 或 `api_key_env` 命名的环境变量）；扩展自身不读取该值
