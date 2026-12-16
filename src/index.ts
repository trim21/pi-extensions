/**
 * 本仓库的统一扩展入口：所有工具都在这里注册。
 *
 * 为什么是单一入口：pi 给每个扩展入口单独的模块图，模块级状态不跨入口共享
 * （两套文件 IO 工具集、LSP 服务、bwrap runtime 都各自持有状态），而且只有集中
 * 在一处，`personalExtensions` 配置（`fileIo` / `fileIoByModel` / `fileIoReadTracking`
 * / `disabledTools` / `enabledTools`）才有一个唯一的求值点。
 *
 * 注册时机：pi 在每次会话启动（启动、/new、resume、fork、/reload）时重建扩展，
 * 所以在 `session_start` 里注册。模型在扩展加载期读不到（`ctx.model` 只在事件里），
 * 故按模型决定可见性的注册放在 `session_start`；同一会话内切换模型时由
 * `model_select` 动态重算隐藏集合，不需要重建扩展。
 *
 * 模块划分：两套文件 IO 工具集（claude-code / opencode）由 `ToolUnit` 表描述，
 * 其余工具模块暴露 `createXxx(pi)`；各模块的默认导出保留给「按路径单独加载」
 * （手工 `-e`），本入口直接调用 createXxx，因此一个实例里只有一份模块状态。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createAftTools } from "./aft/index.js";
import { CLAUDE_CODE_READ_TOOL_NAMES, createClaudeCodeFileTools } from "./claude-code/files.js";
import { createCodemodeTools } from "./codemode/tool.js";
import { createGithubTools } from "./gh/index.js";
import { createReadsState, restoreReads } from "./lib/file-reads.js";
import { createToolRegistration, type ToolModule } from "./lib/tool-registration.js";
import { createToolServices } from "./lib/tool-services.js";
import { TOOL_UNITS, type ToolUnitDeps } from "./lib/tool-units.js";
import { type FileIoToolset, resolveFileIoToolset } from "./lib/tools-config.js";
import { createOpencodeFileTools, OPENCODE_READ_TOOL_NAMES } from "./opencode/files.js";
import { createSpawnAgentTool } from "./spawn-agent.js";
import { createTalkTools } from "./talk/index.js";
import { createVisionTools } from "./vision-agent.js";
import { createWebFetch } from "./web/fetch.js";
import { createWebSearchTool } from "./web/search.js";

export default function personalExtensions(pi: ExtensionAPI): void {
  const registration = createToolRegistration(pi);
  // 共享服务要在 registration 之后创建：LSP manager 的 session_start handler 得
  // 排在「记录本会话模型」的 handler 之后。
  const services = createToolServices(pi, { shellEnv: registration.config.shellEnv });

  pi.on("model_select", (event, ctx) => {
    const previous = event.previousModel
      ? `${event.previousModel.provider}/${event.previousModel.id}`
      : "(none)";
    ctx.ui.notify(
      `personalExtensions: model_select ${previous} -> ${event.model.provider}/${event.model.id} (source: ${event.source})`,
      "info",
    );
  });

  // 与文件工具集无关的模块（各自在 create 里注册自己的会话钩子与提示）。
  const modules: { name: string; module: ToolModule }[] = [];
  const addModule = (name: string, module: ToolModule | undefined): void => {
    if (module) {
      modules.push({ name, module });
    }
  };
  addModule("github", createGithubTools());
  addModule("vision", createVisionTools());
  addModule("talk", createTalkTools(pi));
  addModule("spawn-agent", createSpawnAgentTool());
  addModule("web_search", createWebSearchTool());
  addModule("web_fetch", createWebFetch(pi));
  const aft = createAftTools(pi);
  const codemode = createCodemodeTools(pi);

  // 注册期的失败攒起来，在会话启动时一次性上报（那里才有 UI）。
  const warnings: string[] = [];

  /** 单个模块/单元注册失败不影响其余：记下失败，继续注册。 */
  function runModule<T>(name: string, run: () => T): T | undefined {
    try {
      return run();
    } catch (error) {
      warnings.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  async function runModuleAsync<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (error) {
      warnings.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  registration.onSessionStart(async (bus, ctx) => {
    // 配置解析期的警告是稳定的，注册期的失败每个会话重新收集（避免跨会话重复上报）。
    warnings.length = 0;
    warnings.push(...registration.config.warnings);

    const model = ctx.model;
    ctx.ui.notify(
      `personalExtensions: session_start model ${model ? `${model.provider}/${model.id}` : "(none)"}`,
      "info",
    );

    // 两套文件工具集都常驻总线，由当前模型决定哪一套可见；共享同一份已读记账，
    // 这样切换模型后 reads 状态和 codemode fs 原语保持一致。
    const reads = createReadsState();
    const fileTools: Record<FileIoToolset, ReturnType<typeof createClaudeCodeFileTools>> = {
      "claude-code": createClaudeCodeFileTools(pi, {
        policy: services.policy,
        bus,
        manager: services.manager,
        readTracking: registration.config.fileIoReadTracking,
        reads,
      }),
      opencode: createOpencodeFileTools(pi, {
        policy: services.policy,
        bus,
        manager: services.manager,
        readTracking: registration.config.fileIoReadTracking,
        reads,
      }),
    };
    services.setLspEnabledHandler((service) => fileTools["claude-code"].onLspEnabled(bus, service));
    runModule("reads", () => {
      if (!registration.config.fileIoReadTracking) {
        return;
      }
      restoreReads(
        reads,
        ctx.sessionManager,
        CLAUDE_CODE_READ_TOOL_NAMES.union(OPENCODE_READ_TOOL_NAMES),
      );
    });

    for (const kind of ["claude-code", "opencode"] as const) {
      const kindBus = bus.withAvailability(
        (model) => resolveFileIoToolset(registration.config, model) === kind,
      );
      const deps: ToolUnitDeps = {
        pi,
        bus: kindBus,
        policy: services.policy,
        runtime: services.runtime,
        fileToolset: fileTools[kind],
      };
      for (const unit of TOOL_UNITS[kind]) {
        runModule(unit.tools.join("/"), () => unit.register(deps));
      }
    }

    // aft 的二进制探测、bridge 状态与工具注册绑在一起（找不到二进制就不注册）。
    await runModule("aft", () => aft.registerForSession(bus, ctx));
    for (const { name, module } of modules) {
      runModule(name, () => module.register(bus, ctx));
    }
    // codemode 最后注册：它把总线上已有的工具写进自己的描述，并在注册时编译 wasm。
    // 脚本的 fs 原语与文件工具共用请求策略与已读记账，所以这里把工具集那两份注入过去。
    await runModuleAsync("codemode", () =>
      codemode.register(bus, { policy: services.policy, reads }),
    );

    // 注册期的可诊断问题（例如 codemode-only 命中但没有结构化输出的工具）与其它警告一起上报。
    warnings.push(...registration.diagnostics());

    for (const warning of warnings) {
      ctx.ui.notify(warning, "warning");
    }
    for (const { field, pattern } of registration.unmatchedPatterns()) {
      ctx.ui.notify(`personalExtensions.${field}: pattern "${pattern}" matches no tool`, "warning");
    }
  });
}
