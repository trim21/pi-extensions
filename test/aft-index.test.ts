import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { AftTransportPool } from "@cortexkit/aft-bridge";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/aft/bridge.js", () => ({
  createAftState: vi.fn(),
  shutdownAftPool: vi.fn(),
  callAftTool: vi.fn(),
  resolveSessionId: vi.fn(() => "session-test"),
  findBinary: vi.fn(),
}));

vi.mock("../src/aft/config.js", () => ({
  loadAftConfig: vi.fn(),
  loadAftCredentials: vi.fn(),
}));

import { createAftState, findBinary } from "../src/aft/bridge.js";
import {
  type AftReadConfig,
  loadAftConfig,
  loadAftCredentials,
  type SemanticRemote,
} from "../src/aft/config.js";
import aftExtension from "../src/aft/index.js";

/** 不属于模型面的引擎能力：回滚、OS 级文件操作与巡检。 */
const NEVER_REGISTERED = [
  "aft_move",
  "aft_delete",
  "aft_safety",
  "aft_inspect",
  "aft_conflicts",
  "ast_edit",
];

const ALWAYS_REGISTERED = ["aft_callgraph", "aft_outline", "aft_zoom"];

const REMOTE: SemanticRemote = {
  backend: "openai_compatible",
  baseUrl: "https://gateway.internal/v1",
  apiKeyEnv: undefined,
  apiKey: undefined,
};

interface Surface {
  names: string[];
  descriptions: string[];
  notices: string[];
  startError: unknown;
}

const RESOLVED_BINARY = "/usr/local/bin/aft";

/** 会话工作目录：与进程启动目录（process.cwd()）不同，保证断言能区分两者。 */
const SESSION_CWD = "/work/session-project";

async function registerWith(
  config: Partial<AftReadConfig>,
  options?: {
    poolError?: Error;
    binary?: string | null;
    credentials?: { apiKey: string | undefined };
  },
): Promise<Surface> {
  const binary = options?.binary === undefined ? RESOLVED_BINARY : options.binary;
  vi.mocked(findBinary).mockResolvedValue(binary as unknown as string);
  vi.mocked(loadAftConfig).mockReturnValue({
    enabled: true,
    semanticIndex: true,
    semanticIndexExplicit: false,
    semanticApiKeyLegacy: false,
    semanticRemote: undefined,
    ...config,
  });
  vi.mocked(loadAftCredentials).mockResolvedValue(options?.credentials ?? { apiKey: undefined });
  if (options?.poolError) {
    vi.mocked(createAftState).mockRejectedValue(options.poolError);
  } else {
    vi.mocked(createAftState).mockResolvedValue({
      logger: {
        getLogFilePath: () => "/tmp/aft-plugin.log",
        log: () => {},
        warn: () => {},
        error: () => {},
        drain: async () => {},
      },
      pool: {
        pool: { getBridge: () => ({}) } as unknown as AftTransportPool,
        projectRoot: SESSION_CWD,
      },
    });
  }

  const names: string[] = [];
  const descriptions: string[] = [];
  const notices: string[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
  const pi = {
    registerTool: (tool: { name: string; description?: string }) => {
      names.push(tool.name);
      if (tool.description) {
        descriptions.push(tool.description);
      }
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  aftExtension(pi);
  const notifyCtx = {
    cwd: SESSION_CWD,
    ui: { notify: (message: string) => void notices.push(message) },
  };
  let startError: unknown;
  const startHandler = handlers.get("session_start");
  if (startHandler) {
    try {
      await startHandler({}, notifyCtx);
    } catch (error) {
      startError = error;
    }
  }
  return { names, descriptions, notices, startError };
}

describe("aft tool surface", () => {
  beforeEach(() => {
    vi.mocked(createAftState).mockReset();
    vi.mocked(findBinary).mockReset();
    vi.mocked(loadAftConfig).mockReset();
    vi.mocked(loadAftCredentials).mockReset();
    // 扩展会往 process 挂 beforeExit 兜底关闭 bridge；本文件只测注册决策，
    // 逐个用例真挂会撑爆默认 10 个 listener 上限。
    vi.spyOn(process, "once").mockImplementation(() => process);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("registers the five core tools when the semantic index is off", async () => {
    const { names, notices } = await registerWith({ semanticIndex: false });
    expect(names.toSorted()).toEqual(ALWAYS_REGISTERED.toSorted());
    expect(notices).toEqual([]);
  });

  it("registers aft_search when an external embedding backend is configured", async () => {
    const { names, notices } = await registerWith({ semanticRemote: REMOTE });
    expect(names).toContain("aft_search");
    expect(notices).toEqual([]);
  });

  it("skips aft_search with a reason when semantic search is explicitly on", async () => {
    const { names, notices } = await registerWith({
      semanticIndex: true,
      semanticIndexExplicit: true,
    });
    expect(names).not.toContain("aft_search");
    expect(notices.join("\n")).toContain("external embedding backend");
  });

  it("registers nothing when disabled", async () => {
    const { names } = await registerWith({ enabled: false });
    expect(names).toEqual([]);
  });

  it("keeps tools registered and surfaces the init error from session_start", async () => {
    const { names, notices, startError } = await registerWith(
      {},
      { poolError: new Error("bridge spawn failed") },
    );
    expect(names.toSorted()).toEqual(ALWAYS_REGISTERED.toSorted());
    expect(startError).toBeInstanceOf(Error);
    expect((startError as Error).message).toContain("bridge spawn failed");
    expect(notices).toEqual([]);
  });

  it("registers nothing and warns when the aft binary is missing", async () => {
    const { names, notices } = await registerWith({}, { binary: null });
    expect(names).toEqual([]);
    expect(notices.join("\n")).toContain("AFT binary not found");
    expect(createAftState).not.toHaveBeenCalled();
  });

  it("uses the session working directory as the bridge project root", async () => {
    const { names, notices } = await registerWith({});
    expect(names).toContain("aft_outline");
    expect(notices).toEqual([]);
    expect(SESSION_CWD).not.toBe(process.cwd());
    expect(createAftState).toHaveBeenCalledWith(
      SESSION_CWD,
      "session-test",
      RESOLVED_BINARY,
      undefined,
    );
  });

  it("warns when aft.jsonc still carries a legacy literal api key", async () => {
    const { notices, names } = await registerWith({ semanticApiKeyLegacy: true });
    expect(names).toContain("aft_outline");
    expect(notices.join("\n")).toContain("~/.pi/agent/aft.json");
  });

  it("passes the credentials-file api key into the bridge remote", async () => {
    await registerWith({ semanticRemote: REMOTE }, { credentials: { apiKey: "sk-cred" } });
    expect(createAftState).toHaveBeenCalledWith(SESSION_CWD, "session-test", RESOLVED_BINARY, {
      ...REMOTE,
      apiKey: "sk-cred",
    });
  });

  it("keeps the remote untouched when the credentials file has no key", async () => {
    await registerWith({ semanticRemote: REMOTE });
    expect(createAftState).toHaveBeenCalledWith(SESSION_CWD, "session-test", RESOLVED_BINARY, {
      ...REMOTE,
      apiKey: undefined,
    });
  });

  it.each(NEVER_REGISTERED)("never registers %s", async (name) => {
    const off = await registerWith({});
    const on = await registerWith({ semanticRemote: REMOTE });
    expect(off.names).not.toContain(name);
    expect(on.names).not.toContain(name);
  });

  it("keeps aft prompt and source text free of unregistered tool names", async () => {
    const text = readdirSync("src/aft")
      .filter((entry) => entry.endsWith(".md") || entry.endsWith(".ts"))
      .map((entry) => readFileSync(join("src/aft", entry), "utf8"))
      .join("\n");
    for (const name of NEVER_REGISTERED) {
      expect(text, `${name} must not be recommended to the model`).not.toContain(name);
    }
  });

  it("does not advertise self-service rollback in tool descriptions", async () => {
    const { descriptions } = await registerWith({});
    expect(descriptions.join("\n")).not.toMatch(/撤销|回退|恢复|undo|restore|checkpoint/i);
  });
});
