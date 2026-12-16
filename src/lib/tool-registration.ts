/**
 * 工具注册上下文：把「配置 + 当前会话模型 → 总线 → 注册」这条链路收在一处。
 *
 * 约定：模块里的 registerXxx(bus, ...) 只收发工具的总线，需要宿主 API（pi.exec、
 * pi.on、runtime.setup 等）时把 `pi` 作为后续参数显式传入；扩展入口/默认导出
 * 用本文件的 createToolRegistration 把「当前会话模型」接上，并在 session_start
 * 里调用这些 registerXxx。
 *
 * 为什么总线要先建、注册要晚于 `session_start`：
 * - 禁用规则可以带 `models`，只有在 `session_start` 才能拿到本会话的模型，
 *   因此注册发生在 `session_start` 里（总线在加载期先建好，规则在注册和模型切换时
 *   动态求值）。
 * - LSP manager 在加载期创建、并在它自己的 `session_start` handler 里启用服务器
 *   后回调注册 lsp 工具，所以它必须在加载期就能拿到同一个总线；模型由本文件
 *   注册的 handler 更新，且它排在所有注册 handler 之前。
 *
 * 工具定义全部常驻总线，模型决定的是可见性：`model_select` 时更新模型并让 pi
 * 重新执行 loadout（同一 active 列表会重新跑 `prepareLoadout`，刷新隐藏声明与
 * system prompt 选项），因此同一会话内切换模型也能按新模型重新计算可用工具。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createToolBus, type ToolBus, type ToolBusModel } from "./tool-bus.js";
import {
  readToolsConfig,
  resolveToolAvailability,
  type ToolsConfig,
  type UnmatchedPattern,
} from "./tools-config.js";

/**
 * 工具集入口形态：工具模块从它取注册函数，入口在 `session_start` 里连带本会话的
 * `ctx` 调用它（按模型决定可见性的模块应通过总线的可用性谓词表达）。
 */
export interface ToolModule {
  register(bus: ToolBus, ctx: ExtensionContext): void;
}

export interface ToolRegistration {
  /** 与同入口其他模块共享的总线。 */
  readonly bus: ToolBus;
  /** 本次配置解析结果（含解析期警告）。 */
  readonly config: ToolsConfig;
  /**
   * 在每次会话启动时注册工具；回调拿到本会话的 ctx（reads 记账恢复等需要
   * sessionManager）。
   */
  onSessionStart(register: (bus: ToolBus, ctx: ExtensionContext) => void | Promise<void>): void;
  /** 哪些配置模式没命中过任何工具（在注册完成后调用）。 */
  unmatchedPatterns(): UnmatchedPattern[];
  /** 注册期发现的可诊断问题（去重），与 unmatchedPatterns 一样在注册完成后上报。 */
  diagnostics(): readonly string[];
}

/**
 * 独立入口（按路径加载的模块、或只有一组工具的入口）的注册接线：
 * 每次会话启动时用本会话模型建好的总线注册工具。
 */
export function registerToolsOnSessionStart(
  pi: ExtensionAPI,
  register: (bus: ToolBus, ctx: ExtensionContext) => void | Promise<void>,
): void {
  createToolRegistration(pi).onSessionStart(register);
}

export function createToolRegistration(pi: ExtensionAPI, settingsPath?: string): ToolRegistration {
  const config = readToolsConfig(settingsPath);
  let model: ToolBusModel | undefined;

  const bus = createToolBus(pi, {
    isDisabled: (name) => resolveToolAvailability(config, model).isDisabled(name),
    isCodemodeOnly: (name) => resolveToolAvailability(config, model).isCodemodeOnly(name),
    currentModel: () => model,
  });

  pi.on("session_start", (_event, ctx) => {
    model = ctx.model;
  });

  pi.on("model_select", (event) => {
    model = event.model;
    // 用同一 active 列表触发一次 loadout 重建：prepareLoadout 会按新模型重新计算
    // hiddenDeclarations，system prompt 的 hiddenTools 也在同一处刷新。
    pi.setActiveTools(pi.getActiveTools());
  });

  return {
    bus,
    config,
    onSessionStart(register) {
      pi.on("session_start", async (_event, ctx) => {
        await register(bus, ctx);
      });
    },
    unmatchedPatterns() {
      return resolveToolAvailability(config, model).unmatchedPatterns(bus.declaredNames());
    },
    diagnostics() {
      return bus.diagnostics();
    },
  };
}
