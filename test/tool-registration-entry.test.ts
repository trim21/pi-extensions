/**
 * 统一入口（src/index.ts）的注册行为：按配置选工具集、按模型判定、禁用/启用
 * 规则、模块失败隔离。
 *
 * 重模块（aft / talk / github / spawn-agent / web / vision）被 mock 掉：本文件
 * 测的是注册层，不测这些模块自身的行为。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 每个用例都要 vi.resetModules() 后重新 import 整个入口（含 codemode 注册时的 wasm 编译）：
// 第一条在 CI 冷缓存上要 5 秒上下，默认 5s 超时会随机判定失败。这是真实的加载成本，不是挂住，
// 因此只给本文件放宽超时。
vi.setConfig({ testTimeout: 30_000 });

const moduleRegistrations: { name: string; registered: string[] }[] = [];
let failingModule: string | undefined;

function fakeModule(name: string, toolNames: string[]) {
  return {
    register: () => {
      moduleRegistrations.push({ name, registered: toolNames });
      if (failingModule === name) {
        throw new Error(`${name} exploded`);
      }
    },
  };
}

vi.mock("../src/gh/index.js", () => ({
  createGithubTools: () => fakeModule("github", ["read-github-pr", "list-github-issues"]),
}));
vi.mock("../src/talk/index.js", () => ({
  createTalkTools: () => fakeModule("talk", ["talk-send", "talk-ask"]),
}));
vi.mock("../src/aft/index.js", () => ({
  createAftTools: () => ({
    registerForSession: async () => {
      moduleRegistrations.push({ name: "aft", registered: ["aft_outline"] });
      if (failingModule === "aft") {
        throw new Error("aft exploded");
      }
    },
  }),
}));
vi.mock("../src/spawn-agent.js", () => ({
  createSpawnAgentTool: () => fakeModule("spawn-agent", ["spawn-agent"]),
}));
vi.mock("../src/vision-agent.js", () => ({
  // 与真实模块同样的契约：工具定义常驻，按当前模型决定是否可见。
  createVisionTools: () => ({
    register: (bus: {
      register: (
        tool: { name: string; parameters: unknown },
        options?: { isAvailable?: (model?: { input?: readonly string[] }) => boolean },
      ) => void;
    }) => {
      moduleRegistrations.push({ name: "vision", registered: ["describe_image"] });
      bus.register(
        { name: "describe_image", parameters: Type.Object({}) },
        { isAvailable: (model) => !(model?.input?.includes("image") ?? false) },
      );
    },
  }),
}));
vi.mock("../src/web/search.js", () => ({
  createWebSearchTool: () => fakeModule("web_search", ["web_search"]),
}));
vi.mock("../src/web/fetch.js", () => ({
  createFetchTools: () => fakeModule("web_fetch", ["web_fetch"]),
  createWebFetch: () => fakeModule("web_fetch", ["web_fetch"]),
}));

interface ToolLoadoutChangesLike {
  descriptions?: Record<string, string>;
  hiddenDeclarations?: readonly string[];
}

interface RegisteredTool {
  name: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters?: unknown;
  defaultActive?: boolean;
  prepareLoadout?: (loadout: unknown) => ToolLoadoutChangesLike | undefined;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: Record<string, unknown>,
  ) => Promise<{ content: unknown; details: Record<string, unknown> }>;
}

interface Loaded {
  /** 按 pi 的请求投影规则，当前模型可见的工具名（active 去掉 hiddenDeclarations）。 */
  readonly toolNames: string[];
  /** 已注册到 pi 注册表的全部工具名。 */
  readonly registeredToolNames: string[];
  notifications: string[];
  tools: Map<string, RegisteredTool>;
  /** 触发一次 model_select，让扩展按新模型刷新 loadout。 */
  selectModel(model: { id: string; provider?: string; input?: readonly string[] }): Promise<void>;
  /** 模拟 pi 的请求工具声明（active 且未被 hiddenDeclarations 隐藏）。 */
  requestTools(): { name: string; description?: string }[];
}

let agentDir: string;
let realAgentDir: string | undefined;

/** 用给定配置加载入口，并按注册顺序派发一次 session_start。 */
const DEFAULT_MODEL = { id: "gpt-5.6" };

function createFakePi() {
  const tools = new Map<string, RegisteredTool>();
  const active: string[] = [];
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  let hidden = new Set<string>();
  let loadoutTools: RegisteredTool[] = [];

  /**
   * 模拟 pi 的 `_applyToolLoadout`：按 active 名称取工具，执行 prepareLoadout，
   * 记录 hiddenDeclarations / 覆盖后的描述；hidden 工具仍留在 active 集里。
   */
  function applyLoadout(names: readonly string[]): void {
    const requested = new Set(names);
    const kept = active.filter((name) => requested.has(name));
    const ordered = [...new Set([...kept, ...names])].filter((name) => tools.has(name));
    active.length = 0;
    active.push(...ordered);

    const declared = ordered.map((name) => tools.get(name)!);
    const loadout = {
      declared,
      callable: declared,
      registered: [...tools.values()],
      getExposure: () => "direct",
      getNamespace: () => undefined,
      getPromptGuidelines: (name: string) => tools.get(name)?.promptGuidelines ?? [],
    };
    const descriptions = new Map<string, string>();
    const nextHidden = new Set<string>();
    for (const tool of declared) {
      const changes = tool.prepareLoadout?.(loadout);
      for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
        descriptions.set(name, description);
      }
      for (const name of changes?.hiddenDeclarations ?? []) {
        nextHidden.add(name);
      }
    }
    hidden = nextHidden;
    loadoutTools = declared.map((tool) =>
      descriptions.has(tool.name) ? { ...tool, description: descriptions.get(tool.name) } : tool,
    );
  }

  const pi = {
    registerTool: (tool: RegisteredTool) => {
      if (tools.has(tool.name)) {
        throw new Error(`duplicate tool registration: ${tool.name}`);
      }
      tools.set(tool.name, tool);
      if (tool.defaultActive !== false) {
        active.push(tool.name);
      }
      applyLoadout(active);
    },
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    registerEntryRenderer: vi.fn(),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      applyLoadout(names);
    },
    appendEntry: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
    exec: vi.fn(),
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    tools,
    handlers,
    requestTools: () =>
      loadoutTools
        .filter((tool) => !hidden.has(tool.name))
        .map((tool) => ({ name: tool.name, description: tool.description })),
    hiddenNames: () => [...hidden],
  };
}

async function loadEntry(
  config: unknown,
  model: { id: string; provider?: string; input?: readonly string[] } | undefined = DEFAULT_MODEL,
): Promise<Loaded> {
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify(config === undefined ? {} : { personalExtensions: config }),
  );

  const { pi, tools, handlers, requestTools } = createFakePi();
  const notifications: string[] = [];
  const ctx = {
    model,
    cwd: process.cwd(),
    ui: {
      notify: (message: string) => {
        notifications.push(message);
      },
      setStatus: vi.fn(),
      theme: { fg: () => "" },
    },
    sessionManager: { getBranch: () => [] },
  };
  const dispatch = async (event: string, payload: unknown): Promise<void> => {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, ctx);
    }
  };

  vi.resetModules();
  const { default: entry } = await import("../src/index.js");
  entry(pi);

  await dispatch("session_start", { type: "session_start", reason: "startup" });

  const loaded: Loaded = {
    get toolNames() {
      return requestTools().map((tool) => tool.name);
    },
    get registeredToolNames() {
      return [...tools.keys()];
    },
    notifications,
    tools,
    async selectModel(nextModel) {
      const previousModel = ctx.model;
      ctx.model = nextModel;
      await dispatch("model_select", {
        type: "model_select",
        model: nextModel,
        previousModel,
        source: "set",
      });
    },
    requestTools,
  };
  return loaded;
}

describe("统一入口的注册行为", () => {
  beforeEach(() => {
    realAgentDir = process.env.PI_CODING_AGENT_DIR;
    agentDir = mkdtempSync(join(tmpdir(), "pi-ext-entry-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    moduleRegistrations.length = 0;
    failingModule = undefined;
  });

  afterEach(() => {
    if (realAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = realAgentDir;
    }
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("未配置时注册 claude-code 那套文件 IO 工具", async () => {
    const { toolNames } = await loadEntry(undefined);
    expect(toolNames).toContain("Read");
    expect(toolNames).toContain("Edit");
    expect(toolNames).toContain("Write");
    expect(toolNames).toContain("Grep");
    expect(toolNames).toContain("Bash");
    expect(toolNames).not.toContain("read");
    expect(toolNames).not.toContain("bash");
  });

  it("fileIo 选择 opencode 那套", async () => {
    const { toolNames } = await loadEntry({ fileIo: "opencode" });
    expect(toolNames).toContain("read");
    expect(toolNames).toContain("edit");
    expect(toolNames).toContain("write");
    expect(toolNames).toContain("bash");
    expect(toolNames).not.toContain("Read");
    expect(toolNames).not.toContain("Bash");
  });

  it("fileIoReadTracking 关闭后文件工具不再记账", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-ext-entry-files-"));
    const filePath = join(directory, "note.txt");
    writeFileSync(filePath, "hello world\n");
    const ctx = {
      cwd: directory,
      ui: { notify: vi.fn() },
      sessionManager: { getBranch: () => [] },
    };
    try {
      const tracked = await loadEntry(undefined);
      const trackedRead = await tracked.tools
        .get("Read")!
        .execute("id", { file_path: filePath }, undefined, undefined, ctx);
      expect(trackedRead.details.reads).toBeDefined();

      const untracked = await loadEntry({ fileIoReadTracking: false });
      const untrackedRead = await untracked.tools
        .get("Read")!
        .execute("id", { file_path: filePath }, undefined, undefined, ctx);
      expect(untrackedRead.details.reads).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fileIoByModel 按模型切换工具集", async () => {
    const config = {
      fileIo: "claude-code",
      fileIoByModel: [{ models: ["glm-*"], fileIo: "opencode" }],
    };
    const glm = await loadEntry(config, { id: "glm-4.6" });
    expect(glm.toolNames).toContain("bash");
    expect(glm.toolNames).not.toContain("Bash");

    const gpt = await loadEntry(config, { id: "gpt-5.6" });
    expect(gpt.toolNames).toContain("Bash");
    expect(gpt.toolNames).not.toContain("bash");
  });

  it("provider/id 形式的模型名同样命中", async () => {
    const config = { fileIoByModel: [{ models: ["zhipu/glm-*"], fileIo: "opencode" }] };
    const matched = await loadEntry(config, { id: "glm-4.6", provider: "zhipu" });
    expect(matched.toolNames).toContain("read");

    const unmatched = await loadEntry(config, { id: "glm-4.6", provider: "other" });
    expect(unmatched.toolNames).toContain("Read");
  });

  it("disabledTools 支持通配，命中的工具不注册", async () => {
    const { toolNames } = await loadEntry({ disabledTools: ["talk-*"] });
    expect(toolNames).not.toContain("talk-send");
    expect(toolNames).toContain("Read");
  });

  it("enabledTools 豁免被禁用的工具", async () => {
    const { toolNames } = await loadEntry({
      disabledTools: ["*"],
      enabledTools: ["Read", "Bash"],
    });
    expect(toolNames.toSorted()).toEqual(["Bash", "Read"]);
  });

  it("带 models 的规则只在命中时生效", async () => {
    const config = { disabledTools: [{ tools: ["*"], models: ["glm-*"] }] };
    const glm = await loadEntry(config, { id: "glm-4.6" });
    expect(glm.toolNames).toEqual([]);

    const gpt = await loadEntry(config, { id: "gpt-5.6" });
    expect(gpt.toolNames).toContain("Read");
  });

  it("调试：每个工具只注册一次", async () => {
    const { toolNames } = await loadEntry(undefined);
    expect(new Set(toolNames).size).toBe(toolNames.length);
  });

  it("模块注册失败不影响其他工具，并给出警告", async () => {
    failingModule = "talk";
    const { toolNames, notifications } = await loadEntry(undefined);
    expect(toolNames).toContain("Read");
    expect(toolNames).not.toContain("talk-send");
    expect(notifications.join("\n")).toContain("talk exploded");
  });

  it("非法配置给出警告但不影响其余配置", async () => {
    const { toolNames, notifications } = await loadEntry({
      fileIo: "vim",
      disabledTools: [{ tools: "Bash" }],
    });
    expect(toolNames).toContain("Read");
    expect(toolNames).toContain("Bash");
    expect(notifications.join("\n")).toContain("fileIo");
  });

  it("报告匹配不到任何工具的模式", async () => {
    const { notifications } = await loadEntry({ disabledTools: ["no-such-tool"] });
    expect(notifications.join("\n")).toContain("no-such-tool");
  });

  it("按会话模型决定 describe_image 是否注册", async () => {
    const textOnly = await loadEntry(undefined, { id: "deepseek-v4.1-flash", input: ["text"] });
    expect(textOnly.toolNames).toContain("describe_image");

    const multimodal = await loadEntry(undefined, { id: "gpt-5.6", input: ["text", "image"] });
    expect(multimodal.toolNames).not.toContain("describe_image");
  });

  it("model_select 后按新模型重算工具可见性，并可恢复", async () => {
    const loaded = await loadEntry(
      { disabledTools: [{ tools: ["Bash", "codemode"], models: ["glm-*"] }] },
      { id: "gpt-5.6" },
    );
    expect(loaded.toolNames).toContain("Bash");
    expect(loaded.toolNames).toContain("codemode");

    await loaded.selectModel({ id: "glm-4.6" });
    expect(loaded.toolNames).not.toContain("Bash");
    expect(loaded.toolNames).not.toContain("codemode");
    expect(loaded.registeredToolNames).toContain("Bash");
    expect(loaded.registeredToolNames).toContain("codemode");
    expect(loaded.toolNames).toContain("Read");

    await loaded.selectModel({ id: "gpt-5.6" });
    expect(loaded.toolNames).toContain("Bash");
    expect(loaded.toolNames).toContain("codemode");
  });

  it("model_select 后按 fileIoByModel 切换可见文件工具集", async () => {
    const loaded = await loadEntry(
      {
        fileIo: "claude-code",
        fileIoByModel: [{ models: ["glm-*"], fileIo: "opencode" }],
      },
      { id: "gpt-5.6" },
    );
    expect(loaded.toolNames).toContain("Bash");
    expect(loaded.toolNames).toContain("Read");
    expect(loaded.toolNames).not.toContain("bash");
    expect(loaded.toolNames).not.toContain("read");

    await loaded.selectModel({ id: "glm-4.6" });
    expect(loaded.toolNames).toContain("bash");
    expect(loaded.toolNames).toContain("read");
    expect(loaded.toolNames).not.toContain("Bash");
    expect(loaded.toolNames).not.toContain("Read");

    await loaded.selectModel({ id: "gpt-5.6" });
    expect(loaded.toolNames).toContain("Bash");
    expect(loaded.toolNames).toContain("Read");
    expect(loaded.toolNames).not.toContain("bash");
    expect(loaded.toolNames).not.toContain("read");
  });

  it("model_select 后 describe_image 按新模型可见性恢复或隐藏", async () => {
    const loaded = await loadEntry(undefined, { id: "deepseek-v4.1-flash", input: ["text"] });
    expect(loaded.toolNames).toContain("describe_image");

    await loaded.selectModel({ id: "gpt-5.6", input: ["text", "image"] });
    expect(loaded.toolNames).not.toContain("describe_image");

    await loaded.selectModel({ id: "deepseek-v4.1-flash", input: ["text"] });
    expect(loaded.toolNames).toContain("describe_image");
  });

  it("配置里的每个模块都注册一次", async () => {
    await loadEntry(undefined);
    expect(moduleRegistrations.map((entry) => entry.name).toSorted()).toEqual([
      "aft",
      "github",
      "spawn-agent",
      "talk",
      "vision",
      "web_fetch",
      "web_search",
    ]);
  });
});
