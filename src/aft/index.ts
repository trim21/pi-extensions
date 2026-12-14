/**
 * AFT 扩展入口：感知工具（aft_outline / aft_zoom / aft_callgraph / aft_search），
 * 全部只读。
 *
 * 感知工具不触碰本仓库自己的 read/write/edit/bash 工具及其安全机制
 * （bwrap 沙箱、write-guard、reads 记账）。aft_search 仅当用户级 aft.jsonc 的语义
 * 索引开关（`indexes.semantic`，旧键 `semantic_search` 兼容）开着且配好外部
 * embedding 后端（semantic.backend 为 openai_compatible / ollama 且有 base_url）
 * 时注册；aft 默认的本地 ONNX fastembed 后端不使用。
 *
 * 项目根是**会话工作目录**（`session_start` 的 `ctx.cwd`），不是 pi 进程的启动
 * 目录：引擎按项目根建索引与调用图存储，用错会把用户家目录当项目根并自动关闭这
 * 些能力。扩展自己只读用户级 aft.jsonc（路径与会话目录无关）与扩展自有凭据文件
 * `~/.pi/agent/aft.json`（密钥值，永不作为 config tier 传给引擎），项目级 aft.jsonc
 * 由 bridge 按项目根自行读取。
 *
 * bridge 状态（日志 + 常驻 aft 子进程）的生命周期跟 session 走：session_start
 * 时先解析 aft 二进制（含 GitHub release auto-download 兜底）——找不到就
 * notify warning 且不注册任何 aft 工具，避免模型看到只会抛 "not initialized"
 * 的死工具；找到则注册工具并创建 bridge 状态（日志落在
 * tmp/{sessionId}/aft-plugin.log），session_shutdown / 进程退出时释放。
 * 工具实现经 getState() 取状态。
 *
 * Usage:
 *   pi -e ./aft/index.ts
 */

import { resolveCortexKitUserConfigPath } from "@cortexkit/aft-bridge";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ToolBus } from "../lib/tool-bus.js";
import { registerToolsOnSessionStart } from "../lib/tool-registration.js";
import { createAftState, findBinary, resolveSessionId, shutdownAftPool } from "./bridge.js";
import { loadAftConfig, loadAftCredentials } from "./config.js";
import {
  type AftToolContext,
  registerCallgraphTool,
  registerOutlineTool,
  registerSearchTool,
  registerZoomTool,
} from "./tools.js";

/**
 * aft 工具集：入口用它。`registerForSession` 必须在会话启动时调用——二进制
 * 探测、语义搜索后端缺失的提示、bridge 状态（项目根 = 本会话的 `ctx.cwd`）的
 * 创建都在里面；找不到二进制就不注册任何工具（避免模型看到只会抛
 * "not initialized" 的死工具）。
 */
export function createAftTools(pi: ExtensionAPI): {
  registerForSession(bus: ToolBus, ctx: ExtensionContext): Promise<void>;
} {
  // 扩展自己的门控只读用户级配置：项目级 aft.jsonc 由 bridge 按会话工作目录读。
  const cfg = loadAftConfig(resolveCortexKitUserConfigPath());
  // bridge 状态跟 session 生命周期走，作用域就是本工厂闭包，不落到模块级。
  let state: Awaited<ReturnType<typeof createAftState>> | null = null;

  const getState = (): Awaited<ReturnType<typeof createAftState>> => {
    if (!state) {
      throw new Error(
        "AFT is not initialized for this session (no session_start event has fired yet)",
      );
    }
    return state;
  };

  const toolCtx: AftToolContext = { getState };

  async function registerForSession(bus: ToolBus, ctx: ExtensionContext): Promise<void> {
    if (!cfg.enabled) {
      return;
    }

    // aft.jsonc 里的字面量密钥是历史配置：新版 aft 引擎 configure 时直接拒绝，
    // 不告警的话用户只会看到每个工具调用报 configure rejected。
    if (cfg.semanticApiKeyLegacy) {
      ctx.ui.notify(
        "aft.jsonc still sets semantic.api_key: the AFT engine now rejects literal API keys " +
          "at configure time, so every aft tool call fails until it is removed. Move the value " +
          "to ~/.pi/agent/aft.json (semantic.api_key) or the environment variable named by " +
          "semantic.api_key_env.",
        "warning",
      );
    }

    const binaryPath = await findBinary();
    if (!binaryPath) {
      ctx.ui.notify(
        "AFT binary not found: aft_outline / aft_zoom / aft_callgraph are not registered. " +
          "Install the npm platform package (@cortexkit/aft-<platform>), run `cargo install agent-file-tools`, " +
          "or place `aft` on PATH, then restart pi.",
        "warning",
      );
      return;
    }

    // 用户显式开了语义索引、但外部 embedding 后端没配好：与其静默不注册，不如说明缺什么。
    if (cfg.semanticIndexExplicit && cfg.semanticIndex && !cfg.semanticRemote) {
      ctx.ui.notify(
        "aft_search is not registered: indexes.semantic needs an external embedding backend (aft.jsonc semantic.backend = openai_compatible | ollama, plus base_url). The local ONNX fastembed default is not used here.",
        "warning",
      );
    }

    // 密钥值来自扩展自有凭据文件，合并进 remote 后交给 bridge 注入环境变量。
    const credentials = await loadAftCredentials();
    const semanticRemote = cfg.semanticRemote && {
      ...cfg.semanticRemote,
      apiKey: credentials.apiKey,
    };

    // 先注册工具再建 bridge 状态：状态构建失败（如 bridge 起不来）时工具仍然
    // 可见，错误按原样浮出给用户，而不是变成「工具消失」。
    registerOutlineTool(bus, toolCtx);
    registerZoomTool(bus, toolCtx);
    registerCallgraphTool(bus, toolCtx);
    if (cfg.semanticIndex && cfg.semanticRemote) {
      registerSearchTool(bus, toolCtx);
    }

    state = await createAftState(ctx.cwd, resolveSessionId(ctx), binaryPath, semanticRemote);
  }

  // 释放当前 session 的 bridge 状态。session_shutdown 是 pi 的正常生命周期；
  // beforeExit 兜底进程自然退出（不能注册 SIGINT/SIGTERM——那会吞掉 pi 主进程
  // 自己的信号处理）。释放后下个 session_start 用新 session id 重建。
  const shutdown = async (): Promise<void> => {
    const current = state;
    state = null;
    if (!current) {
      return;
    }
    try {
      await shutdownAftPool(current.pool);
      await current.logger.drain();
    } catch {
      // 释放失败不影响退出流程
    }
  };
  process.once("beforeExit", () => void shutdown());

  pi.on("session_shutdown", async () => {
    await shutdown();
  });

  return { registerForSession };
}

export default function aftReadTools(pi: ExtensionAPI): void {
  const tools = createAftTools(pi);
  registerToolsOnSessionStart(pi, (bus, ctx) => tools.registerForSession(bus, ctx));
}
