/**
 * aft.jsonc 最小读取：只关心 JS 侧注册决策需要的字段（enabled / indexes.semantic /
 * semantic.backend / semantic.base_url），其余字段由 Rust 侧从配置 tier 自行读取。
 *
 * 只读用户级配置：语义搜索涉及外部 embedding 端点与密钥，按 AFT 的信任边界只允许
 * 用户级控制（项目级配置不应替用户开启语义搜索或注入 base_url）。
 *
 * 密钥值不放在 aft.jsonc：该文件会被 bridge 原文作为 config tier 传给 aft 引擎，
 * 而新版引擎拒绝字面量密钥。密钥值来自扩展自有配置 ~/.pi/agent/aft.json
 * （loadAftCredentials，本文件永不传给引擎），环境变量名仍由 aft.jsonc 的
 * `semantic.api_key_env` 决定；aft.jsonc 里残留 `semantic.api_key` 时报告为
 * `semanticApiKeyLegacy`，由入口在注册阶段给出迁移告警。
 *
 * 语义索引开关的规范键是 `indexes.semantic`（AFT 侧默认 true）；顶层
 * `semantic_search` 是 AFT 已退役的旧键（新版本加载时会拒绝并要求迁移），这里只为
 * 老配置保留读取，`indexes.semantic` 优先。
 *
 * 本仓库只接受外部 embedding 后端（openai_compatible / ollama）：aft 默认后端
 * fastembed 走本地 ONNX Runtime，内网镜像不提供该运行时，所以外部后端未就绪时
 * 不注册 aft_search（用户显式开过语义搜索时给出告警）。
 *
 * JSONC 解析用微软 jsonc-parser（vscode 同源，处理注释与尾逗号），不手写解析器；
 * 分两层：rawConfigSchema 只描述依赖的外部形状并做基础类型校验，toReadConfig 负责
 * 补默认值与后端语义判定。
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parse } from "jsonc-parser";
import { type Static, Type } from "typebox";

import { compileSchemaParser } from "../lib/parse-with-schema.js";

/** aft 侧走 HTTP embeddings 端点的后端；fastembed（本地 ONNX）有意排除在外。 */
const REMOTE_SEMANTIC_BACKENDS = ["openai_compatible", "ollama"] as const;

type RemoteSemanticBackend = (typeof REMOTE_SEMANTIC_BACKENDS)[number];

/** 就绪的外部 embedding 后端：类型受支持且配了 base_url。 */
export interface SemanticRemote {
  backend: RemoteSemanticBackend;
  baseUrl: string;
  /**
   * 用户自己指定的密钥环境变量名（可选覆盖）。配了就直接用该名，值由用户的
   * shell 提供，或由 `apiKey` 注入到同名变量。
   */
  apiKeyEnv: string | undefined;
  /**
   * 密钥值（可选）。来源是本扩展自有配置 `~/.pi/agent/aft.json` 的
   * `semantic.api_key`（见 loadAftCredentials），由入口合并进来；aft.jsonc 不承载
   * 密钥值。undefined = 无鉴权端点（自建网关、ollama 都可以不带 key）。
   */
  apiKey: string | undefined;
}

export interface AftReadConfig {
  enabled: boolean;
  /** 语义索引是否启用（`indexes.semantic`，缺省 true，与 AFT 侧默认一致）。 */
  semanticIndex: boolean;
  /** 配置里显式写过语义索引开关：只用于「开了但后端没配好」的告警判定。 */
  semanticIndexExplicit: boolean;
  /**
   * aft.jsonc 里残留 `semantic.api_key` 字面量：新版 aft 引擎会在 configure 时
   * 拒绝它，注册阶段据此给出迁移告警。扩展自身不读取该值。
   */
  semanticApiKeyLegacy: boolean;
  /** undefined = 外部后端未就绪（未配 backend、非远程后端、或缺 base_url）。 */
  semanticRemote: SemanticRemote | undefined;
}

const DEFAULTS: AftReadConfig = {
  enabled: true,
  semanticIndex: true,
  semanticIndexExplicit: false,
  semanticApiKeyLegacy: false,
  semanticRemote: undefined,
};

/** 上游（aft）控制的形状：只声明本仓库真正读取的字段，未声明的键由解析层忽略。 */
const rawConfigSchema = Type.Object({
  enabled: Type.Optional(Type.Boolean()),
  // AFT 已退役的旧键，新版本会在加载时要求迁移；仅为老配置保留读取。
  semantic_search: Type.Optional(Type.Boolean()),
  indexes: Type.Optional(
    Type.Object({
      semantic: Type.Optional(Type.Boolean()),
    }),
  ),
  semantic: Type.Optional(
    Type.Object({
      backend: Type.Optional(Type.String()),
      base_url: Type.Optional(Type.String()),
      api_key_env: Type.Optional(Type.String()),
    }),
  ),
});

type RawConfig = Static<typeof rawConfigSchema>;
const parseRawConfig = compileSchemaParser(rawConfigSchema);

function isRemoteBackend(value: string): value is RemoteSemanticBackend {
  return (REMOTE_SEMANTIC_BACKENDS as readonly string[]).includes(value);
}

function trimmedOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function remoteOf(semantic: RawConfig["semantic"]): SemanticRemote | undefined {
  const backend = trimmedOrUndefined(semantic?.backend);
  // 去掉尾斜杠：aft 侧按 base_url + /embeddings 拼请求。
  const baseUrl = trimmedOrUndefined(semantic?.base_url)?.replace(/\/+$/, "");
  if (backend === undefined || baseUrl === undefined) {
    return undefined;
  }
  if (!isRemoteBackend(backend)) {
    return undefined;
  }
  return {
    backend,
    baseUrl,
    apiKeyEnv: trimmedOrUndefined(semantic?.api_key_env),
    // 密钥值来自 ~/.pi/agent/aft.json，由入口合并，aft.jsonc 不承载。
    apiKey: undefined,
  };
}

function toReadConfig(raw: RawConfig, semanticApiKeyLegacy: boolean): AftReadConfig {
  // `indexes.semantic` 是规范键，旧键 `semantic_search` 只作回退。
  const semanticIndex = raw.indexes?.semantic ?? raw.semantic_search ?? DEFAULTS.semanticIndex;
  return {
    enabled: raw.enabled ?? DEFAULTS.enabled,
    semanticIndex,
    semanticIndexExplicit: raw.indexes?.semantic !== undefined || raw.semantic_search !== undefined,
    semanticApiKeyLegacy,
    semanticRemote: remoteOf(raw.semantic),
  };
}

/** aft.jsonc 里残留 `semantic.api_key`（非空字符串）时为 true，供迁移告警判定。 */
function hasLegacyApiKey(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null) {
    return false;
  }
  const semantic = (parsed as { semantic?: unknown }).semantic;
  if (typeof semantic !== "object" || semantic === null) {
    return false;
  }
  const apiKey = (semantic as { api_key?: unknown }).api_key;
  return typeof apiKey === "string" && apiKey.trim() !== "";
}

/**
 * 读用户级 aft.jsonc。文件缺失、非法 JSONC 或形状不符（含字段类型错误）时整体回退
 * 默认值：注册决策宁可保守，不该因配置写错而让扩展加载失败。
 */
export function loadAftConfig(userConfigPath: string): AftReadConfig {
  try {
    if (!existsSync(userConfigPath)) {
      return DEFAULTS;
    }
    const parsed: unknown = parse(readFileSync(userConfigPath, "utf8"));
    const raw = parseRawConfig(parsed ?? {});
    return toReadConfig(raw, hasLegacyApiKey(parsed));
  } catch {
    return DEFAULTS;
  }
}

/** 扩展自有凭据的形状：密钥值只放这里，文件永不传给引擎。 */
const credentialsSchema = Type.Object({
  semantic: Type.Optional(
    Type.Object({
      api_key: Type.Optional(Type.String()),
    }),
  ),
});
const parseCredentials = compileSchemaParser(credentialsSchema);

export interface AftCredentials {
  readonly apiKey: string | undefined;
}

export function defaultCredentialsPath(): string {
  return join(getAgentDir(), "aft.json");
}

/**
 * 读扩展自有凭据 `~/.pi/agent/aft.json`。文件缺失、非法 JSON 或形状不符时视为
 * 未配置密钥：该文件只影响密钥注入，不值得让扩展加载失败。
 */
export async function loadAftCredentials(
  credentialsPath: string = defaultCredentialsPath(),
): Promise<AftCredentials> {
  try {
    const raw: unknown = JSON.parse(await readFile(credentialsPath, "utf8"));
    const parsed = parseCredentials(raw);
    return { apiKey: trimmedOrUndefined(parsed.semantic?.api_key) };
  } catch {
    return { apiKey: undefined };
  }
}
