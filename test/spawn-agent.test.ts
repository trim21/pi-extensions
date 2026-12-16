/**
 * Tests for the spawn_agent extension core:
 * - discoverAgents: frontmatter parsing and validation
 * - 子代理工具单元选择 / resolveModel: SDK session assembly
 * - runAgent: session lifecycle, progress log, abort, error handling
 * - tool registration metadata
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { completeBwrapConfig } from "../src/bwrap/core.js";
import { toolsetsForToolNames, unitsForToolNames } from "../src/lib/tool-units.js";
import {
  formatAgentListSection,
  formatSubagentError,
  PROGRESS_UPDATE_THROTTLE_MS,
  resolveModel,
  runAgent,
  type SubagentSession,
  subagentToolsExtension,
} from "../src/spawn-agent.js";
import {
  applyAgentDefaults,
  discoverAgents,
  loadSpawnAgentConfig,
  type SpawnAgentDefaults,
} from "../src/spawn-agent-agents.js";

interface SubagentTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: Record<string, unknown>,
  ) => Promise<{ details: Record<string, unknown> }>;
}

function withTempDir(files: Record<string, string>, fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "spawn-agent-test-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, "utf8");
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 最小 pi 桩：`on` 注册即触发 session_start（工具在 session_start 里按本会话
 * 模型注册）。
 */
function loadPi(overrides: Record<string, unknown>): never {
  return {
    registerTool: () => false,
    registerFlag: () => false,
    registerCommand: () => false,
    getActiveTools: () => [],
    setActiveTools: () => false,
    events: { emit: () => false, on: () => false },
    ...overrides,
    on: (event: string, handler: (...args: never[]) => unknown) => {
      if (event === "session_start") {
        void handler(
          { type: "session_start", reason: "startup" } as never,
          { model: undefined, cwd: process.cwd(), ui: { notify: () => false } } as never,
        );
      }
    },
  } as never;
}

const SCOUT = `---
name: scout
description: Fast codebase recon
tools:
  - read
  - grep
  - find
  - ls
  - bash
model: claude-haiku-4-5
thinkingLevel: high
---
You are a scout agent.
`;

describe("discoverAgents", () => {
  it("parses name, description, tools, model and thinkingLevel from frontmatter", () => {
    withTempDir({ "scout.md": SCOUT }, (dir) => {
      const agents = discoverAgents(dir);
      expect(agents).toHaveLength(1);
      expect(agents[0]).toMatchObject({
        name: "scout",
        description: "Fast codebase recon",
        tools: ["read", "grep", "find", "ls", "bash"],
        model: "claude-haiku-4-5",
        thinkingLevel: "high",
        systemPrompt: "You are a scout agent.",
      });
    });
  });

  it("leaves tools undefined when the agent declares none", () => {
    const md = `---
name: reader
description: Read-only reviewer
---
Just read files.
`;
    withTempDir({ "reader.md": md }, (dir) => {
      const [agent] = discoverAgents(dir);
      expect(agent.tools).toBeUndefined();
      expect(agent.model).toBeUndefined();
    });
  });

  it("skips files whose frontmatter fails typebox validation", () => {
    withTempDir(
      {
        "no-name.md": "---\ndescription: x\n---\nbody",
        "no-desc.md": "---\nname: x\n---\nbody",
        "tools-as-string.md": "---\nname: x\ndescription: y\ntools: read, grep\n---\nbody",
        "name-as-number.md": "---\nname: 123\ndescription: y\n---\nbody",
        "bad-thinking-level.md": "---\nname: x\ndescription: y\nthinkingLevel: extreme\n---\nbody",
        "notes.txt": "---\nname: x\ndescription: y\n---\nbody",
        "valid.md": "---\nname: v\ndescription: ok\ntools:\n  - read\n---\nbody",
      },
      (dir) => {
        const agents = discoverAgents(dir);
        expect(agents).toHaveLength(1);
        expect(agents[0].name).toBe("v");
      },
    );
  });

  it("returns an empty list for a missing directory", () => {
    expect(discoverAgents(join(tmpdir(), "definitely-not-here"))).toEqual([]);
  });

  it("parses provider from frontmatter", () => {
    withTempDir({ "p.md": "---\nname: p\ndescription: d\nprovider: openai\n---\nbody" }, (dir) => {
      const [agent] = discoverAgents(dir);
      expect(agent.provider).toBe("openai");
    });
  });

  it("accepts thinkingLevel off and rejects max", () => {
    withTempDir(
      {
        "off.md": "---\nname: off\ndescription: d\nthinkingLevel: off\n---\nbody",
        "max.md": "---\nname: max\ndescription: d\nthinkingLevel: max\n---\nbody",
      },
      (dir) => {
        const agents = discoverAgents(dir);
        expect(agents.map((a) => a.name)).toEqual(["off"]);
      },
    );
  });
  it("parses a complete sandbox config from frontmatter", () => {
    const md = `---
name: explorer
description: Read-only recon with shell access
tools:
  - bash
sandbox:
  fs:
    mode: readonly
    extraWritablePaths:
      - /tmp
---
Explorer prompt.
`;
    withTempDir({ "explorer.md": md }, (dir) => {
      const [agent] = discoverAgents(dir);
      expect(agent.sandbox).toMatchObject({
        fs: {
          mode: "readonly",
          writablePaths: [".", "/tmp"],
          extraWritablePaths: ["/tmp"],
        },
      });
    });
  });

  it("skips agents whose sandbox config fails validation", () => {
    const md = `---
name: broken
description: Bad sandbox mode
tools:
  - bash
sandbox:
  fs:
    mode: yolo
---
Prompt.
`;
    withTempDir({ "broken.md": md }, (dir) => {
      expect(discoverAgents(dir)).toEqual([]);
    });
  });
});

describe("loadSpawnAgentConfig", () => {
  it("returns undefined when spawn-agent.json is missing", () => {
    withTempDir({}, (dir) => {
      expect(
        loadSpawnAgentConfig(join(dir, "spawn-agent.json"), join(dir, "settings.json")),
      ).toBeUndefined();
    });
  });

  it("returns undefined on broken JSON or an empty config", () => {
    withTempDir({ "broken.json": "{ not json", "empty.json": "{}" }, (dir) => {
      expect(
        loadSpawnAgentConfig(join(dir, "broken.json"), join(dir, "settings.json")),
      ).toBeUndefined();
      expect(
        loadSpawnAgentConfig(join(dir, "empty.json"), join(dir, "settings.json")),
      ).toBeUndefined();
    });
  });

  it("parses provider/model/thinkingLevel from spawn-agent.json", () => {
    withTempDir(
      {
        "spawn-agent.json": JSON.stringify({
          provider: "axonhub",
          model: "deepseek-v4-flash",
          thinkingLevel: "high",
        }),
      },
      (dir) => {
        expect(
          loadSpawnAgentConfig(join(dir, "spawn-agent.json"), join(dir, "settings.json")),
        ).toEqual({
          provider: "axonhub",
          model: "deepseek-v4-flash",
          thinkingLevel: "high",
        });
      },
    );
  });

  it("falls back to settings.json top-level defaults per field", () => {
    withTempDir(
      {
        "spawn-agent.json": JSON.stringify({ model: "gpt-4o-mini" }),
        "settings.json": JSON.stringify({
          defaultProvider: "openai",
          defaultModel: "gpt-4o",
          defaultThinkingLevel: "high",
        }),
      },
      (dir) => {
        expect(
          loadSpawnAgentConfig(join(dir, "spawn-agent.json"), join(dir, "settings.json")),
        ).toEqual({
          provider: "openai",
          model: "gpt-4o-mini",
          thinkingLevel: "high",
        });
      },
    );
  });

  it("ignores invalid thinking levels from the settings fallback", () => {
    withTempDir(
      {
        "spawn-agent.json": JSON.stringify({ model: "gpt-4o-mini" }),
        "settings.json": JSON.stringify({ defaultThinkingLevel: "max" }),
      },
      (dir) => {
        expect(
          loadSpawnAgentConfig(join(dir, "spawn-agent.json"), join(dir, "settings.json")),
        ).toEqual({ model: "gpt-4o-mini" });
      },
    );
  });
});

describe("applyAgentDefaults", () => {
  const base = { name: "s", description: "d", systemPrompt: "", filePath: "/x/s.md" };
  const defaults = {
    provider: "axonhub",
    model: "deepseek-v4-flash",
    thinkingLevel: "high",
  } satisfies SpawnAgentDefaults;

  it("returns the agents unchanged when there are no defaults", () => {
    const agents = [base];
    expect(applyAgentDefaults(agents, undefined)).toBe(agents);
    expect(agents[0]).toEqual(base);
  });

  it("fills absent fields from the defaults", () => {
    const [agent] = applyAgentDefaults([base], defaults);
    expect(agent.provider).toBe("axonhub");
    expect(agent.model).toBe("deepseek-v4-flash");
    expect(agent.thinkingLevel).toBe("high");
  });

  it("lets frontmatter values win over the defaults", () => {
    const [agent] = applyAgentDefaults(
      [{ ...base, provider: "openai", model: "gpt-4o", thinkingLevel: "off" }],
      defaults,
    );
    expect(agent.provider).toBe("openai");
    expect(agent.model).toBe("gpt-4o");
    expect(agent.thinkingLevel).toBe("off");
  });

  it("merges field by field", () => {
    const [agent] = applyAgentDefaults([{ ...base, model: "gpt-4o" }], defaults);
    expect(agent.model).toBe("gpt-4o");
    expect(agent.provider).toBe("axonhub");
    expect(agent.thinkingLevel).toBe("high");
  });
});

describe("子代理工具单元选择", () => {
  it("按声明的工具名选出文件 IO 工具集", () => {
    // opencode 那套用全小写名字，claude-code 那套用首字母大写
    expect(toolsetsForToolNames(["read", "grep"])).toBe("opencode");
    expect(toolsetsForToolNames(["Read", "Grep"])).toBe("claude-code");
    expect(toolsetsForToolNames(["find", "ls"])).toBeUndefined();
  });

  it("rejects tools from both naming styles", () => {
    expect(() => toolsetsForToolNames(["read", "Bash"])).toThrow(/mix claude-code/);
    expect(() => toolsetsForToolNames(["read", "Bash"])).toThrow(/Use one naming style/);
  });

  it("只挑选被声明工具覆盖到的单元", () => {
    const units = unitsForToolNames("claude-code", ["Read", "Bash"]);
    const provided = units.flatMap((unit) => [...unit.tools]);
    expect(provided).toEqual(["Read", "Edit", "Write", "Bash"]);
    // 没声明的单元不注册（Glob/Grep、TodoWrite/AskUserQuestion 都不在内）
    expect(units.some((unit) => unit.tools.includes("Grep"))).toBe(false);
  });

  it("opencode 工具集按同样的规则挑单元", () => {
    const units = unitsForToolNames("opencode", ["grep"]);
    expect(units.flatMap((unit) => [...unit.tools])).toEqual(["glob", "grep"]);
  });

  it("bash 单元在 opencode 与 claude-code 下都覆盖声明", () => {
    expect(unitsForToolNames("opencode", ["bash"]).flatMap((u) => [...u.tools])).toEqual(["bash"]);
    expect(unitsForToolNames("claude-code", ["Bash"]).flatMap((u) => [...u.tools])).toEqual([
      "Bash",
    ]);
  });

  it("子代理扩展工厂只注册一次，且沙箱配置随闭包携带", async () => {
    const extension = subagentToolsExtension(
      {
        ...BASE_AGENT,
        tools: ["read", "bash"],
        sandbox: completeBwrapConfig({
          fs: { mode: "workspace-write" },
          network: { mode: "block" },
        }),
      },
      ["read", "bash"],
    );
    expect(typeof extension).toBe("function");
  });

  it("disabledTools 同样作用于子代理（配置在总线里求值）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-subagent-config-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ personalExtensions: { disabledTools: ["edit"] } }),
    );
    try {
      const tools = new Map<
        string,
        {
          name: string;
          prepareLoadout?: (loadout: unknown) => { hiddenDeclarations?: string[] } | undefined;
        }
      >();
      const handlers: ((event: unknown, ctx: unknown) => unknown)[] = [];
      const pi = {
        registerTool: (tool: typeof tools extends Map<string, infer T> ? T : never) => {
          tools.set(tool.name, tool);
        },
        registerFlag: vi.fn(),
        registerCommand: vi.fn(),
        getActiveTools: () => [],
        setActiveTools: vi.fn(),
        appendEntry: vi.fn(),
        events: { emit: vi.fn(), on: vi.fn() },
        exec: vi.fn(),
        on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
          if (event === "session_start") {
            handlers.push(handler);
          }
        },
      };
      const extension = subagentToolsExtension({ ...BASE_AGENT, tools: ["read", "edit"] }, [
        "read",
        "edit",
      ]);
      await extension(pi as never);
      const ctx = {
        model: undefined,
        cwd: dir,
        ui: { notify: () => false, setStatus: vi.fn(), theme: { fg: () => "" } },
        sessionManager: { getBranch: () => [] },
      };
      for (const handler of handlers) {
        await handler({ type: "session_start", reason: "startup" }, ctx);
      }
      expect(tools.has("read")).toBe(true);
      expect(tools.has("edit")).toBe(true);
      expect(
        new Set(
          [...tools.values()].flatMap(
            (tool) => tool.prepareLoadout?.({})?.hiddenDeclarations ?? [],
          ),
        ),
      ).toEqual(new Set(["edit"]));
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("fileIoReadTracking 同样作用于子代理的文件工具", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-subagent-reads-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ personalExtensions: { fileIoReadTracking: false } }),
    );
    const filePath = join(dir, "note.txt");
    writeFileSync(filePath, "hello\n", "utf8");
    try {
      const registered = new Map<string, SubagentTool>();
      const handlers: ((event: unknown, ctx: unknown) => unknown)[] = [];
      const pi = {
        registerTool: (tool: SubagentTool) => {
          registered.set(tool.name, tool);
        },
        registerFlag: vi.fn(),
        registerCommand: vi.fn(),
        getActiveTools: () => [],
        setActiveTools: vi.fn(),
        appendEntry: vi.fn(),
        events: { emit: vi.fn(), on: vi.fn() },
        exec: vi.fn(),
        on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
          if (event === "session_start") {
            handlers.push(handler);
          }
        },
      };
      const extension = subagentToolsExtension({ ...BASE_AGENT, tools: ["Read"] }, ["Read"]);
      await extension(pi as never);
      const ctx = {
        model: undefined,
        cwd: dir,
        ui: { notify: () => false, setStatus: vi.fn(), theme: { fg: () => "" } },
        sessionManager: { getBranch: () => [] },
      };
      for (const handler of handlers) {
        await handler({ type: "session_start", reason: "startup" }, ctx);
      }

      const result = await registered
        .get("Read")!
        .execute("id", { file_path: filePath }, undefined, undefined, ctx);
      expect(result.details.reads).toBeUndefined();
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function runtimeWith(models: Record<string, boolean>) {
  const getModel = vi.fn((provider: string, modelId: string) =>
    models[`${provider}/${modelId}`] ? ({ provider, id: modelId } as never) : undefined,
  );
  return {
    runtime: { getModel } as unknown as ModelRuntime,
    getModel,
  };
}

describe("resolveModel", () => {
  const settings = { getDefaultProvider: () => "openai" } as unknown as SettingsManager;

  it("returns undefined when the agent declares no model", () => {
    const { runtime, getModel } = runtimeWith({});
    expect(
      resolveModel(
        runtime,
        { name: "s", description: "d", systemPrompt: "", filePath: "" },
        settings,
      ),
    ).toBeUndefined();
    expect(getModel).not.toHaveBeenCalled();
  });

  it("splits a provider-prefixed model string", () => {
    const { runtime, getModel } = runtimeWith({ "openai/gpt-4o": true });
    const model = resolveModel(
      runtime,
      { name: "s", description: "d", systemPrompt: "", filePath: "", model: "openai/gpt-4o" },
      settings,
    );
    expect(getModel).toHaveBeenCalledWith("openai", "gpt-4o");
    expect(model).toBeDefined();
  });

  it("uses the declared provider for a bare model id", () => {
    const { runtime, getModel } = runtimeWith({ "axonhub/deepseek-v4-flash": true });
    const model = resolveModel(
      runtime,
      {
        name: "s",
        description: "d",
        systemPrompt: "",
        filePath: "",
        provider: "axonhub",
        model: "deepseek-v4-flash",
      },
      settings,
    );
    expect(getModel).toHaveBeenCalledWith("axonhub", "deepseek-v4-flash");
    expect(model).toBeDefined();
  });

  it("falls back to the settings default provider for a bare model id", () => {
    const { runtime, getModel } = runtimeWith({ "openai/gpt-4o": true });
    const model = resolveModel(
      runtime,
      { name: "s", description: "d", systemPrompt: "", filePath: "", model: "gpt-4o" },
      settings,
    );
    expect(getModel).toHaveBeenCalledWith("openai", "gpt-4o");
    expect(model).toBeDefined();
  });

  it("returns undefined when no provider can be resolved", () => {
    const runtime = runtimeWith({}).runtime;
    const model = resolveModel(
      runtime,
      { name: "s", description: "d", systemPrompt: "", filePath: "", model: "gpt-4o" },
      { getDefaultProvider: vi.fn() } as unknown as SettingsManager,
    );
    expect(model).toBeUndefined();
  });

  it("returns undefined when the model is not registered", () => {
    const runtime = runtimeWith({}).runtime;
    const model = resolveModel(
      runtime,
      {
        name: "s",
        description: "d",
        systemPrompt: "",
        filePath: "",
        provider: "openai",
        model: "gpt-4o",
      },
      settings,
    );
    expect(model).toBeUndefined();
  });
});

describe("formatAgentListSection", () => {
  it("lists agent names with their descriptions", () => {
    const section = formatAgentListSection([
      { name: "scout", description: "Fast codebase recon", systemPrompt: "", filePath: "" },
      { name: "reviewer", description: "Code review", systemPrompt: "", filePath: "" },
    ]);
    expect(section).toContain("### Available subagents");
    expect(section).toContain("`scout`: Fast codebase recon");
    expect(section).toContain("`reviewer`: Code review");
    expect(section).toContain("spawn-agent");
  });

  it("states the delegation criteria ahead of the agent list", () => {
    const section = formatAgentListSection([
      { name: "scout", description: "Fast codebase recon", systemPrompt: "", filePath: "" },
    ]);
    const criteria = section.indexOf("### Delegating to subagents");
    const list = section.indexOf("### Available subagents");
    expect(criteria).toBeGreaterThanOrEqual(0);
    expect(list).toBeGreaterThan(criteria);
    // 该委托：跨文件/位置未知、并发多个、省上下文
    expect(section).toContain("question that spans several files");
    expect(section).toContain("run concurrently");
    // 不该委托：即将自己编辑的单文件、需要逐字原文、写操作
    expect(section).toContain("Do not delegate work you are about to do yourself");
    // 结论只作定位线索
    expect(section).toContain("Treat its answer as a pointer");
  });
});

describe("tool registration", () => {
  // Windows 上扩展整体禁用（见下方 "Windows: spawn-agent disabled"），
  // 注册行为只属于非 Windows 平台语义。
  it.skipIf(process.platform === "win32")(
    "registers a spawn-agent tool with agent and task parameters",
    async () => {
      const { default: spawnAgent } = await import("../src/spawn-agent.js");
      let tool: { name: string; parameters: unknown } | undefined;
      spawnAgent(
        loadPi({
          registerTool: (def: { name: string; parameters: unknown }) => {
            tool = def;
          },
        }),
      );

      expect(tool?.name).toBe("spawn-agent");
      expect(tool?.parameters).toBeDefined();
    },
  );

  it.skipIf(process.platform === "win32")(
    "states the return contract, concurrency and a prompt snippet in the tool description",
    async () => {
      const { default: spawnAgent } = await import("../src/spawn-agent.js");
      let tool:
        | {
            promptSnippet?: string;
            description?: string;
            parameters?: { properties?: Record<string, { description?: string }> };
          }
        | undefined;
      spawnAgent(
        loadPi({
          registerTool: (def: never) => {
            tool = def;
          },
        }),
      );

      // 返回契约：子 agent 看不到本对话、中间工具调用不可见
      expect(tool?.description).toContain("not visible to you");
      expect(tool?.description).toContain("isolated session with its own context window");
      // 并发语义
      expect(tool?.description).toContain("run concurrently");
      // 进入 Available tools 清单
      expect(tool?.promptSnippet).toBeTruthy();
      // task 必须自包含，并说明期望返回内容
      const task = tool?.parameters?.properties?.task?.description;
      expect(task).toContain("Self-contained");
      expect(task).toContain("line numbers");
    },
  );

  it.skipIf(process.platform === "win32")(
    "injects the agent list via tool promptGuidelines",
    async () => {
      vi.resetModules();
      vi.doMock("../src/spawn-agent-agents.js", async (importOriginal) => {
        const mod = await importOriginal<typeof import("../src/spawn-agent-agents.js")>();
        return {
          ...mod,
          discoverAgents: () => [
            { name: "scout", description: "Fast recon", systemPrompt: "", filePath: "" },
          ],
        };
      });

      const { default: spawnAgent } = await import("../src/spawn-agent.js");
      let guidelines: string[] | undefined;
      spawnAgent(
        loadPi({
          registerTool: (def: { promptGuidelines?: string[] }) => {
            guidelines = def.promptGuidelines;
          },
        }),
      );

      expect(guidelines).toBeDefined();
      expect(guidelines?.[0]).toContain("### Delegating to subagents");
      expect(guidelines?.[0]).toContain("### Available subagents");
      expect(guidelines?.[0]).toContain("`scout`: Fast recon");
      vi.resetModules();
    },
  );
});

describe("Windows: spawn-agent disabled", () => {
  // 无论测试跑在哪个平台都模拟 win32：Windows 上扩展整体禁用，不注册
  // 任何工具，session 启动时提示禁用原因。
  it("registers no tool and notifies at session start", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const { default: spawnAgent } = await import("../src/spawn-agent.js");
      const tools: unknown[] = [];
      let sessionStart:
        | ((
            event: unknown,
            ctx: { ui: { notify: (message: string, type?: string) => void } },
          ) => void)
        | undefined;
      spawnAgent({
        registerTool: (def: unknown) => {
          tools.push(def);
        },
        on: (event: string, h: unknown) => {
          if (event === "session_start") {
            sessionStart = h as never;
          }
        },
      } as never);

      expect(tools).toHaveLength(0);

      const notify = vi.fn();
      sessionStart?.({}, { ui: { notify } });
      expect(notify).toHaveBeenCalledWith("spawn-agent is disabled on Windows.", "warning");
    } finally {
      vi.restoreAllMocks();
    }
  });
});

const BASE_AGENT = {
  name: "scout",
  description: "desc",
  systemPrompt: "",
  filePath: "/x/scout.md",
};

/** Fake session harness: runAgent drives this instead of the real SDK. */
function fakeSessionHarness(model?: { id: string }) {
  const listeners: ((event: never) => void)[] = [];
  let resolvePrompt: (() => void) | undefined;
  // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- lib 是 ES2023
  const promptPromise = new Promise<void>((resolve) => {
    resolvePrompt = resolve;
  });
  const subscribe = vi.fn((listener: (event: never) => void) => {
    listeners.push(listener);
    return () => {
      const index = listeners.indexOf(listener);
      if (index !== -1) {
        listeners.splice(index, 1);
      }
    };
  });
  // 挂起直到测试 settle()，与真实 SDK 中 prompt 在事件流之后才 resolve 的时序一致。
  const prompt = vi.fn(() => promptPromise);
  const abort = vi.fn(async () => resolvePrompt?.());
  const dispose = vi.fn();
  const session = {
    agent: { state: { messages: [] as AgentMessage[] } },
    model,
    subscribe,
    prompt,
    abort,
    dispose,
  } as unknown as SubagentSession;
  return {
    session,
    factory: vi.fn(async () => session),
    emit: (event: unknown) => {
      for (const listener of listeners) {
        listener(event as never);
      }
    },
    settle: () => resolvePrompt?.(),
    subscribe,
    prompt,
    abort,
    dispose,
  };
}

describe("subagent session", () => {
  it("prompts the session with the task", async () => {
    const h = fakeSessionHarness();
    const running = runAgent(
      BASE_AGENT,
      "task",
      "/cwd",
      undefined,
      undefined,
      undefined,
      h.factory,
    );
    h.settle();
    const result = await running;
    expect(h.prompt).toHaveBeenCalledWith("Task: task", { source: "rpc" });
    expect(result.exitCode).toBe(0);
  });

  it("records a session creation failure", async () => {
    const factory = vi.fn(async () => {
      throw new Error("boom");
    });
    const result = await runAgent(
      BASE_AGENT,
      "task",
      "/cwd",
      undefined,
      undefined,
      undefined,
      factory,
    );
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBe("boom");
    expect(result.stopReason).toBe("error");
  });

  it("records a prompt rejection as an error", async () => {
    const h = fakeSessionHarness();
    h.session.prompt = vi.fn(async () => {
      throw new Error("no api key");
    });
    const result = await runAgent(
      BASE_AGENT,
      "task",
      "/cwd",
      undefined,
      undefined,
      undefined,
      h.factory,
    );
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBe("no api key");
    expect(result.stopReason).toBe("error");
  });

  it("marks the result aborted when the abort signal fires", async () => {
    const h = fakeSessionHarness();
    const controller = new AbortController();
    const running = runAgent(
      BASE_AGENT,
      "task",
      "/cwd",
      controller.signal,
      undefined,
      undefined,
      h.factory,
    );
    controller.abort();
    const result = await running;
    expect(h.abort).toHaveBeenCalled();
    expect(result.stopReason).toBe("aborted");
    expect(result.exitCode).toBe(1);
  });

  it("keeps an existing stop reason when the abort signal fires after settling", async () => {
    const h = fakeSessionHarness();
    const controller = new AbortController();
    const running = runAgent(
      BASE_AGENT,
      "task",
      "/cwd",
      controller.signal,
      undefined,
      undefined,
      h.factory,
    );
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalled());
    h.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        usage: { cost: { total: 0 }, totalTokens: 0 },
        stopReason: "end_turn",
      },
    });
    controller.abort();
    const result = await running;
    expect(result.stopReason).toBe("end_turn");
    expect(result.exitCode).toBe(0);
  });
  it("passes the parent UI to the session factory", async () => {
    const h = fakeSessionHarness();
    const parentUI = { select: vi.fn() } as never;
    const running = runAgent(BASE_AGENT, "task", "/cwd", undefined, undefined, parentUI, h.factory);
    h.settle();
    await running;
    expect(h.factory).toHaveBeenCalledWith(BASE_AGENT, "/cwd", parentUI);
  });

  it("disposes the session after the prompt settles", async () => {
    const h = fakeSessionHarness();
    const running = runAgent(
      BASE_AGENT,
      "task",
      "/cwd",
      undefined,
      undefined,
      undefined,
      h.factory,
    );
    h.settle();
    await running;
    expect(h.dispose).toHaveBeenCalledOnce();
  });

  it("collects messages and usage from message_end events", async () => {
    const h = fakeSessionHarness();
    const running = runAgent(
      BASE_AGENT,
      "task",
      "/cwd",
      undefined,
      undefined,
      undefined,
      h.factory,
    );
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalled());
    h.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "found it" }],
        usage: { cost: { total: 0.0123 }, totalTokens: 456 },
        model: "claude-haiku-4-5",
        stopReason: "end_turn",
      },
    });
    h.settle();
    const result = await running;
    expect(result.usage.cost).toBe(0.0123);
    expect(result.usage.contextTokens).toBe(456);
    expect(result.model).toBe("claude-haiku-4-5");
    expect(result.stopReason).toBe("end_turn");
    expect(result.messages).toHaveLength(1);
  });

  it("reports the model the session runs rather than the declared frontmatter model", async () => {
    const h = fakeSessionHarness({ id: "actual-model" });
    const running = runAgent(
      { ...BASE_AGENT, model: "no-such-model" },
      "task",
      "/cwd",
      undefined,
      undefined,
      undefined,
      h.factory,
    );
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalled());
    h.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        usage: { cost: { total: 0 }, totalTokens: 1 },
        model: "fallback-model",
        stopReason: "end_turn",
      },
    });
    h.settle();
    const result = await running;
    expect(result.model).toBe("actual-model");
  });

  it("ignores non-assistant message_end events for usage", async () => {
    const h = fakeSessionHarness();
    const running = runAgent(
      BASE_AGENT,
      "task",
      "/cwd",
      undefined,
      undefined,
      undefined,
      h.factory,
    );
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalled());
    h.emit({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    h.settle();
    const result = await running;
    expect(result.usage.cost).toBe(0);
    expect(result.messages).toHaveLength(1);
  });
});

describe("subagent progress log", () => {
  it("logs completed text blocks as text: lines", async () => {
    const updates = await runWithEvents([
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "Let me inspect the config.",
        },
      },
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "Found the flag." },
      },
    ]);
    expect(updates.at(-1)).toContain("text: Let me in … e config.");
    expect(updates.at(-1)).toContain("text: Found the flag.");
  });

  it("logs tool executions as tool: lines", async () => {
    const updates = await runWithEvents([
      {
        type: "tool_execution_start",
        toolCallId: "1",
        toolName: "read",
        args: { path: "/x/config.ts" },
      },
    ]);
    expect(updates.at(-1)).toContain("tool: read");
  });

  it("merges consecutive executions of the same tool into a count", async () => {
    const updates = await runWithEvents([
      { type: "tool_execution_start", toolCallId: "1", toolName: "read", args: {} },
      { type: "tool_execution_start", toolCallId: "2", toolName: "read", args: {} },
      { type: "tool_execution_start", toolCallId: "3", toolName: "read", args: {} },
    ]);
    expect(updates.at(-1)).toContain("tool: read x 3");
  });

  it("lists different tools in call order, counting only consecutive repeats", async () => {
    // 工具名用单字符,让合并行(12 字符)不触发折叠,完整验证合并结果。
    const updates = await runWithEvents([
      { type: "tool_execution_start", toolCallId: "1", toolName: "a", args: {} },
      { type: "tool_execution_start", toolCallId: "2", toolName: "a", args: {} },
      { type: "tool_execution_start", toolCallId: "3", toolName: "b", args: {} },
      { type: "tool_execution_start", toolCallId: "4", toolName: "a", args: {} },
      { type: "tool_execution_start", toolCallId: "5", toolName: "c", args: {} },
    ]);
    expect(updates.at(-1)).toContain("tool: a x 2, b, a, c");
  });

  it("starts a fresh tool line after a text block", async () => {
    const updates = await runWithEvents([
      { type: "tool_execution_start", toolCallId: "1", toolName: "read", args: {} },
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Found it." },
      },
      { type: "tool_execution_start", toolCallId: "2", toolName: "read", args: {} },
    ]);
    const lines = updates.at(-1)!.split("\n");
    expect(lines[0]).toBe("tool: read");
    expect(lines[1]).toBe("text: Found it.");
    expect(lines[2]).toBe("tool: read");
  });

  it("keeps merging tool calls across a thinking block", async () => {
    // thinking 是瞬态状态行、不产生日志行，因此它横跨轮次边界时也不打断合并。
    const updates = await runWithEvents([
      { type: "tool_execution_start", toolCallId: "1", toolName: "read", args: {} },
      { type: "tool_execution_start", toolCallId: "2", toolName: "read", args: {} },
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
      },
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm" },
      },
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "hmm" },
      },
      { type: "tool_execution_start", toolCallId: "3", toolName: "grep", args: {} },
    ]);
    const lines = updates.at(-1)!.split("\n");
    expect(lines).toEqual(["tool: read x 2, grep", "`scout`"]);
  });

  it("folds long text block content to first/last 9 chars", async () => {
    const long = "a".repeat(120);
    const updates = await runWithEvents([
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: long },
      },
    ]);
    expect(updates.at(-1)).toContain(`text: ${"a".repeat(9)} … ${"a".repeat(9)}`);
    expect(updates.at(-1)).not.toContain(`text: ${"a".repeat(10)}`);
  });

  it("folds long merged tool lines to first/last 9 chars", async () => {
    const names = [
      "alpha-tool-with-a-very-long-name",
      "beta-tool-with-a-very-long-name",
      "gamma-tool-with-a-very-long-name",
    ];
    const updates = await runWithEvents(
      names.map((name, i) => ({
        type: "tool_execution_start",
        toolCallId: String(i),
        toolName: name,
        args: {},
      })),
    );
    expect(updates.at(-1)).toContain("tool: alpha-too … long-name");
    expect(updates.at(-1)).not.toContain("beta-tool");
  });

  it("interleaves tool: and text: lines in event order", async () => {
    const updates = await runWithEvents([
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Reading now." },
      },
      { type: "tool_execution_start", toolCallId: "1", toolName: "grep", args: { pattern: "x" } },
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Done." },
      },
    ]);
    const lines = updates.at(-1)!.split("\n");
    expect(lines[0]).toBe("text: Reading now.");
    expect(lines[1]).toBe("tool: grep");
    expect(lines[2]).toBe("text: Done.");
  });

  it("strips markdown markers and newlines from text lines", async () => {
    const updates = await runWithEvents([
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "**Bold**\n# H2" },
      },
      {
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "a\tb   c" },
      },
    ]);
    const lines = updates.at(-1)!.split("\n");
    expect(lines[0]).toBe("text: Bold H2");
    expect(lines[1]).toBe("text: a b c");
  });

  it("strips markdown markers from tool names", async () => {
    const updates = await runWithEvents([
      { type: "tool_execution_start", toolCallId: "1", toolName: "We*ird`Tool", args: {} },
    ]);
    expect(updates.at(-1)).toContain("tool: WeirdTool");
  });

  it("keeps only the most recent 4 log lines, below the agent footer", async () => {
    // 3 组「4 个连续工具调用 + 一个文本块」共产生 6 行;合并后的工具行按
    // 单行参与滚动窗口,最后只保留 4 行,组 0 的工具行与文本块都被挤掉。
    const events: unknown[] = [];
    for (let g = 0; g < 3; g++) {
      for (let i = 0; i < 4; i++) {
        events.push({
          type: "tool_execution_start",
          toolCallId: `${g}-${i}`,
          toolName: `tool${g * 4 + i}`,
          args: {},
        });
      }
      events.push({
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: `done${g}` },
      });
    }
    const updates = await runWithEvents(events);
    const lines = updates.at(-1)!.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("tool: tool4, to … l6, tool7");
    expect(lines[1]).toBe("text: done1");
    expect(lines[2]).toBe("tool: tool8, to … 0, tool11");
    expect(lines[3]).toBe("text: done2");
    expect(lines[4]).toBe("`scout`");
  });

  it("appends the subagent name as a code span on the last line", async () => {
    const updates = await runWithEvents([
      { type: "tool_execution_start", toolCallId: "1", toolName: "read", args: {} },
    ]);
    const lines = updates.at(-1)!.split("\n");
    expect(lines.at(-1)).toBe("`scout`");
  });

  it("appends the live usage stats to the agent footer", async () => {
    const updates = await runWithEvents([
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "found it" }],
          usage: { cost: { total: 0.0123 }, totalTokens: 456 },
          model: "claude-haiku-4-5",
          stopReason: "end_turn",
        },
      },
    ]);
    const lines = updates.at(-1)!.split("\n");
    expect(lines.at(-1)).toBe("`scout` $0.012 ctx:456 claude-haiku-4-5");
  });
});

async function runWithEvents(events: unknown[]) {
  const h = fakeSessionHarness();
  const updates: string[] = [];
  const running = runAgent(
    BASE_AGENT,
    "task",
    "/cwd",
    undefined,
    (u) => {
      const part = u.content[0];
      if (part.type === "text") {
        updates.push(part.text);
      }
    },
    undefined,
    h.factory,
  );
  await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalled());
  for (const event of events) {
    h.emit(event);
  }
  h.settle();
  await running;
  // 进度推送按 100ms 限流:窗口内被合并的事件由 trailing 帧补齐最终状态,
  // 等它送达后断言才能看到面板最终内容,否则只能看到窗口里的第一次推送。
  await new Promise((resolve) => setTimeout(resolve, PROGRESS_UPDATE_THROTTLE_MS + 20));
  return updates;
}

describe("formatSubagentError", () => {
  const base = {
    agent: "scout",
    task: "task",
    exitCode: 1,
    messages: [] as AgentMessage[],
    stderr: "",
    usage: { cost: 0, contextTokens: 0 },
  };

  it("falls back to (no output) when nothing is available", () => {
    expect(formatSubagentError(base)).toEqual({ reason: "exit 1", message: "(no output)" });
  });

  it("uses the stop reason and error message", () => {
    expect(formatSubagentError({ ...base, stopReason: "error", errorMessage: "boom" })).toEqual({
      reason: "error",
      message: "error: boom",
    });
  });

  it("combines error, stderr and output by source", () => {
    const { message } = formatSubagentError({
      ...base,
      errorMessage: "no api key",
      stderr: "some log line\nfatal: cannot start",
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "I looked but failed." }],
        } as AgentMessage,
      ],
    });
    expect(message).toBe(
      "error: no api key\nstderr: some log line\nfatal: cannot start\noutput: I looked but failed.",
    );
  });

  it("truncates long stderr to the tail with a marker", () => {
    const long = "x".repeat(10_000);
    const { message } = formatSubagentError({ ...base, stderr: `${long}\nerror at the end` });
    expect(message.startsWith("stderr: ")).toBe(true);
    expect(message).toContain("error at the end");
    expect(message).toContain("[stderr truncated]");
    expect(message.length).toBeLessThan(5_000);
  });
});
