import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { AftProjectTransport } from "@cortexkit/aft-bridge";
import type {
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, vi } from "vitest";

import { type AftState, callAftTool } from "../src/aft/bridge.js";
import {
  awaitSemanticIndexReady,
  buildOutlineSubtitle,
  buildZoomSubtitle,
  callCallgraphWithBuildRetry,
  compactArgs,
  createSemanticIndexProgressFormatter,
  formatSemanticIndexProgress,
  registerOutlineTool,
} from "../src/aft/tools.js";
import { resolvePathArg } from "../src/lib/path.js";
import type { ToolBus } from "../src/lib/tool-bus.js";
import { it } from "./temp-dirs.js";

vi.mock("../src/aft/bridge.js", () => ({
  callAftTool: vi.fn(),
  resolveSessionId: vi.fn(() => "session-test"),
  SEMANTIC_INDEX_WAIT_TIMEOUT_MS: 3_600_000,
}));

describe("compactArgs", () => {
  it("drops undefined and blank strings but keeps false and empty arrays", () => {
    expect(
      compactArgs({
        a: undefined,
        b: "",
        c: " ".repeat(3),
        d: false,
        e: [],
        f: 0,
        g: "x",
      }),
    ).toEqual({ d: false, e: [], f: 0, g: "x" });
  });

  it("keeps strings with non-whitespace content intact", () => {
    expect(compactArgs({ s: " spaced " })).toEqual({ s: " spaced " });
  });
});

describe("resolvePathArg", () => {
  const cwd = resolve("/work", "project");

  it("resolves relative paths against cwd", () => {
    expect(resolvePathArg(cwd, "src/app.ts")).toBe(resolve(cwd, "src/app.ts"));
    expect(resolvePathArg(cwd, "./src/app.ts")).toBe(resolve(cwd, "./src/app.ts"));
    expect(resolvePathArg(cwd, "../other/a.ts")).toBe(resolve(cwd, "../other/a.ts"));
  });

  it("keeps absolute paths unchanged", () => {
    expect(resolvePathArg(cwd, "/abs/path.ts")).toBe("/abs/path.ts");
  });

  it("expands ~ and ~/ prefixes to home", () => {
    expect(resolvePathArg(cwd, "~/config.json")).toBe(join(homedir(), "config.json"));
    expect(resolvePathArg(cwd, "~")).toBe(homedir());
  });

  it("resolves URLs as relative paths（URL 不再透传，文件工具只接受路径）", () => {
    expect(resolvePathArg(cwd, "https://example.com/a.md")).toBe(
      resolve(cwd, "https://example.com/a.md"),
    );
  });
});

describe("buildZoomSubtitle", () => {
  const cwd = resolve("/work", "project");

  it.skipIf(process.platform === "win32")("formats path + single symbol", () => {
    expect(buildZoomSubtitle(cwd, { path: "./src/app.ts", symbols: "main" })).toBe(
      'path="./src/app.ts" symbol="main"',
    );
  });

  it.skipIf(process.platform === "win32")("joins multiple symbols with comma", () => {
    expect(buildZoomSubtitle(cwd, { path: "src/app.ts", symbols: ["a", "b"] })).toBe(
      'path="./src/app.ts" symbol="a, b"',
    );
  });

  it("formats home paths as ~/…", () => {
    expect(buildZoomSubtitle(cwd, { path: "~/config.ts", symbols: "cfg" })).toBe(
      'path="~/config.ts" symbol="cfg"',
    );
  });

  it("keeps absolute paths outside cwd and home", () => {
    expect(buildZoomSubtitle(cwd, { path: "/etc/x.ts", symbols: "s" })).toBe(
      'path="/etc/x.ts" symbol="s"',
    );
  });

  it.skipIf(process.platform === "win32")("omits symbol when absent", () => {
    expect(buildZoomSubtitle(cwd, { path: "./src/app.ts" })).toBe('path="./src/app.ts"');
  });
});

describe("buildOutlineSubtitle", () => {
  const cwd = resolve("/work", "project");

  it.skipIf(process.platform === "win32")("formats target path", () => {
    expect(buildOutlineSubtitle(cwd, "./src/app.ts")).toBe('target="./src/app.ts"');
  });

  it.skipIf(process.platform === "win32")("falls back to parent/basename for long targets", () => {
    const longPath = resolve(
      cwd,
      "src/components/very-long-directory-name-here/deeper/another-long-name/App.module.spec.test.ts",
    );
    expect(buildOutlineSubtitle(cwd, longPath)).toBe(
      'target="another-long-name/App.module.spec.test.ts"',
    );
  });
});

describe("aft_outline 路径转发", () => {
  const callAftToolMock = vi.mocked(callAftTool);

  beforeEach(() => {
    callAftToolMock.mockReset();
    callAftToolMock.mockResolvedValue({ text: "outline", response: {} });
  });

  /** 用假的总线注册 aft_outline，跑一次 execute，取回转发给引擎的参数。 */
  async function forwardOutline(
    params: { target: string; files?: boolean },
    sessionCwd: string,
  ): Promise<Record<string, unknown>> {
    const state = {
      pool: {
        pool: { getBridge: () => ({}) as unknown as AftProjectTransport },
        projectRoot: sessionCwd,
      },
    } as unknown as AftState;
    const definitions: ToolDefinition[] = [];
    const bus = {
      register: (definition: ToolDefinition) => {
        definitions.push(definition);
        return true;
      },
    } as unknown as ToolBus;
    registerOutlineTool(bus, { getState: () => state });
    const definition = definitions[0];
    if (!definition) {
      throw new Error("aft_outline was not registered");
    }

    await definition.execute("call-outline", params, undefined, undefined, {
      cwd: sessionCwd,
    } as unknown as ExtensionToolContext);

    const call = callAftToolMock.mock.calls.at(-1);
    return call?.[2] ?? {};
  }

  it("把相对目录 target 解析成会话工作目录下的绝对路径", async ({ tempDirs }) => {
    const sessionCwd = await tempDirs.create("aft-outline-");
    await mkdir(join(sessionCwd, "pkg"));

    const args = await forwardOutline({ target: "pkg", files: true }, sessionCwd);

    expect(args.target).toBe(join(sessionCwd, "pkg"));
    expect(args.files).toBe(true);
  });

  it("未指定 files 而 target 是目录时，同样转发绝对路径", async ({ tempDirs }) => {
    const sessionCwd = await tempDirs.create("aft-outline-");
    await mkdir(join(sessionCwd, "pkg"));

    const args = await forwardOutline({ target: "pkg" }, sessionCwd);

    expect(args.target).toBe(join(sessionCwd, "pkg"));
    expect(args.files).toBe(true);
  });

  it("文件 target 转发绝对路径且不进入 files 模式", async ({ tempDirs }) => {
    const sessionCwd = await tempDirs.create("aft-outline-");
    await writeFile(join(sessionCwd, "app.ts"), "export const a = 1;\n");

    const args = await forwardOutline({ target: "app.ts" }, sessionCwd);

    expect(args.target).toBe(join(sessionCwd, "app.ts"));
    expect(args.files).toBeUndefined();
  });
});

const building = (semantic: Record<string, unknown>): Record<string, unknown> => ({
  semantic_index: { status: "building", ...semantic },
});

describe("formatSemanticIndexProgress", () => {
  it("formats stage, chunk percent and batch", () => {
    expect(
      formatSemanticIndexProgress(
        building({
          stage: "embedding_symbols",
          embedded_chunks: 6,
          total_chunks: 12,
          current_batch: 2,
          total_batches: 4,
        }),
      ),
    ).toBe("语义索引构建中 (embedding_symbols) · 6/12 chunks (50%) · batch 2/4");
  });

  it("caps percent at 100 for reporting overflow", () => {
    expect(
      formatSemanticIndexProgress(
        building({ stage: "embedding_symbols", embedded_chunks: 15, total_chunks: 12 }),
      ),
    ).toBe("语义索引构建中 (embedding_symbols) · 15/12 chunks (100%)");
  });

  it("omits numbers that are absent", () => {
    expect(formatSemanticIndexProgress(building({ stage: "refreshing_corpus" }))).toBe(
      "语义索引构建中 (refreshing_corpus)",
    );
  });

  it("ignores zero totals", () => {
    expect(
      formatSemanticIndexProgress(
        building({
          stage: "embedding_symbols",
          embedded_chunks: 3,
          total_chunks: 0,
          current_batch: 1,
          total_batches: 0,
        }),
      ),
    ).toBe("语义索引构建中 (embedding_symbols)");
  });

  it("returns undefined for non-building semantic status", () => {
    expect(formatSemanticIndexProgress({ semantic_index: { status: "ready" } })).toBeUndefined();
    expect(formatSemanticIndexProgress({ semantic_index: { status: "disabled" } })).toBeUndefined();
    expect(formatSemanticIndexProgress({})).toBeUndefined();
  });

  it("returns undefined when the snapshot shape mismatches", () => {
    expect(
      formatSemanticIndexProgress(
        building({ stage: "embedding_symbols", embedded_chunks: "6", total_chunks: 12 }),
      ),
    ).toBeUndefined();
  });

  it("formats data-layer chunk progress when files are absent", () => {
    expect(
      formatSemanticIndexProgress(
        building({ stage: "filling", chunks: 4215, chunks_embedded: 1000 }),
      ),
    ).toBe("语义索引构建中 (filling) · 1000/4215 chunks (24%)");
  });

  it("formats data-layer file progress", () => {
    expect(
      formatSemanticIndexProgress(building({ stage: "filling", files: 357, files_embedded: 120 })),
    ).toBe("语义索引构建中 (filling) · 120/357 files (34%)");
  });

  it("prefers file progress when chunks only count files cut so far", () => {
    expect(
      formatSemanticIndexProgress(
        building({
          stage: "filling",
          files: 357,
          files_embedded: 120,
          chunks: 74022,
          chunks_embedded: 74022,
        }),
      ),
    ).toBe("语义索引构建中 (filling) · 120/357 files (34%)");
  });

  it("formats a refreshing index as progress", () => {
    expect(
      formatSemanticIndexProgress({
        semantic_index: { status: "refreshing", files: 10, files_embedded: 2 },
      }),
    ).toBe("语义索引构建中 · 2/10 files (20%)");
  });
});

function statusTransport(snapshots: Record<string, unknown>[]): {
  transport: AftProjectTransport;
  send: ReturnType<typeof vi.fn>;
} {
  let index = 0;
  const send = vi.fn(async () => snapshots[Math.min(index++, snapshots.length - 1)]);
  return {
    transport: {
      send,
      toolCall: vi.fn(),
      getCwd: () => "/repo",
      getCachedStatus: () => null,
      cacheStatusSnapshot: () => {},
    },
    send,
  };
}

describe("awaitSemanticIndexReady", () => {
  it("waits through progress snapshots until the index is ready", async () => {
    const { transport, send } = statusTransport([
      building({ stage: "loading_embedding_model", filling: true }),
      building({ stage: "filling", chunks: 10, chunks_embedded: 4, filling: true }),
      { semantic_index: { status: "ready" } },
    ]);
    const seen: unknown[] = [];
    await awaitSemanticIndexReady(transport, {
      timeoutMs: 1_000,
      pollIntervalMs: 1,
      onSnapshot: (snapshot) => {
        seen.push(snapshot);
      },
    });
    expect(send).toHaveBeenCalledTimes(3);
    expect(seen).toHaveLength(3);
  });

  it("returns immediately when the index is ready", async () => {
    const { transport, send } = statusTransport([{ semantic_index: { status: "ready" } }]);
    await awaitSemanticIndexReady(transport, { timeoutMs: 1_000, pollIntervalMs: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not wait when semantic search is off", async () => {
    const { transport, send } = statusTransport([{}]);
    await awaitSemanticIndexReady(transport, { timeoutMs: 1_000, pollIntervalMs: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("treats failure statuses as settled", async () => {
    const { transport, send } = statusTransport([
      { semantic_index: { status: "backend_unavailable" } },
    ]);
    await awaitSemanticIndexReady(transport, { timeoutMs: 1_000, pollIntervalMs: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not wait on a cached plane whose fill is not running", async () => {
    // 已缓存向量、但本轮填充失败（或从未成功）时，引擎一直报 building/filling，
    // 状态不会自行推进：等下去只会空转到上限。
    const { transport, send } = statusTransport([
      building({
        stage: "filling",
        chunks: 2213,
        chunks_embedded: 2213,
        files: 400,
        files_embedded: 400,
        files_pending: 0,
        filling: false,
        error: "embedding endpoint unreachable",
      }),
    ]);
    await awaitSemanticIndexReady(transport, { timeoutMs: 1_000, pollIntervalMs: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("still waits when a fill is blocked on another fill", async () => {
    const { transport, send } = statusTransport([
      building({ stage: "filling", chunks: 10, chunks_embedded: 10, filling: true }),
      { semantic_index: { status: "ready" } },
    ]);
    await awaitSemanticIndexReady(transport, { timeoutMs: 1_000, pollIntervalMs: 1 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("stalls out when progress stops advancing", async () => {
    const { transport, send } = statusTransport([
      building({ stage: "filling", chunks: 10, chunks_embedded: 3, filling: true }),
    ]);
    const started = Date.now();
    await awaitSemanticIndexReady(transport, {
      timeoutMs: 10_000,
      pollIntervalMs: 5,
      stallMs: 20,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(send.mock.calls.length).toBeGreaterThan(1);
  });

  it("gives up at the timeout", async () => {
    const { transport, send } = statusTransport([building({ stage: "loading_embedding_model" })]);
    const started = Date.now();
    await awaitSemanticIndexReady(transport, { timeoutMs: 20, pollIntervalMs: 5 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(send.mock.calls.length).toBeGreaterThan(1);
  });
});

function createFormatter() {
  let now = 0;
  return {
    advance: (ms: number) => {
      now += ms;
    },
    format: createSemanticIndexProgressFormatter({ now: () => now }),
  };
}

describe("createSemanticIndexProgressFormatter", () => {
  it("extrapolates remaining time from the sliding window", () => {
    const { advance, format } = createFormatter();
    expect(format(building({ stage: "embedding", embedded_chunks: 0, total_chunks: 1000 }))).toBe(
      "语义索引构建中 (embedding) · 0/1000 chunks (0%)",
    );
    advance(10_000);
    expect(format(building({ stage: "embedding", embedded_chunks: 100, total_chunks: 1000 }))).toBe(
      "语义索引构建中 (embedding) · 100/1000 chunks (10%) · 剩余约 1m30s",
    );
  });

  it("extrapolates eta from data-layer chunk counts when files are absent", () => {
    const { advance, format } = createFormatter();
    expect(format(building({ stage: "filling", chunks: 1000, chunks_embedded: 0 }))).toBe(
      "语义索引构建中 (filling) · 0/1000 chunks (0%)",
    );
    advance(10_000);
    expect(format(building({ stage: "filling", chunks: 1000, chunks_embedded: 100 }))).toBe(
      "语义索引构建中 (filling) · 100/1000 chunks (10%) · 剩余约 1m30s",
    );
  });

  it("extrapolates eta from data-layer file counts over chunks", () => {
    const { advance, format } = createFormatter();
    expect(
      format(
        building({
          stage: "filling",
          files: 100,
          files_embedded: 0,
          chunks: 0,
          chunks_embedded: 0,
        }),
      ),
    ).toBe("语义索引构建中 (filling) · 0/100 files (0%)");
    advance(10_000);
    expect(
      format(
        building({
          stage: "filling",
          files: 100,
          files_embedded: 10,
          chunks: 1000,
          chunks_embedded: 1000,
        }),
      ),
    ).toBe("语义索引构建中 (filling) · 10/100 files (10%) · 剩余约 1m30s");
  });

  it("hides eta until the sample window is long enough", () => {
    const { advance, format } = createFormatter();
    format(building({ embedded_chunks: 0, total_chunks: 100 }));
    advance(1_000);
    expect(format(building({ embedded_chunks: 50, total_chunks: 100 }))).toBe(
      "语义索引构建中 · 50/100 chunks (50%)",
    );
  });

  it("recomputes eta against a new total without resetting samples", () => {
    const { advance, format } = createFormatter();
    format(building({ embedded_chunks: 0, total_chunks: 100 }));
    advance(10_000);
    format(building({ embedded_chunks: 50, total_chunks: 100 }));
    advance(1_000);
    // total 增长只改分母：批次速率稳定，保留样本、用新 total 重算剩余时间。
    expect(format(building({ embedded_chunks: 55, total_chunks: 200 }))).toBe(
      "语义索引构建中 · 55/200 chunks (28%) · 剩余约 30s",
    );
  });

  it("resets samples when the stage changes", () => {
    const { advance, format } = createFormatter();
    format(building({ stage: "embedding", embedded_chunks: 0, total_chunks: 100 }));
    advance(10_000);
    format(building({ stage: "embedding", embedded_chunks: 50, total_chunks: 100 }));
    advance(1_000);
    expect(format(building({ stage: "merging", embedded_chunks: 55, total_chunks: 100 }))).toBe(
      "语义索引构建中 (merging) · 55/100 chunks (55%)",
    );
  });

  it("resets samples when embedded chunks regress", () => {
    const { advance, format } = createFormatter();
    format(building({ stage: "embedding", embedded_chunks: 0, total_chunks: 100 }));
    advance(10_000);
    format(building({ stage: "embedding", embedded_chunks: 50, total_chunks: 100 }));
    advance(10_000);
    expect(format(building({ stage: "embedding", embedded_chunks: 40, total_chunks: 100 }))).toBe(
      "语义索引构建中 (embedding) · 40/100 chunks (40%)",
    );
  });

  it("returns undefined for non-building snapshots", () => {
    const { format } = createFormatter();
    expect(format({ semantic_index: { status: "ready" } })).toBeUndefined();
    expect(format({})).toBeUndefined();
  });
});

describe("callCallgraphWithBuildRetry", () => {
  const bridge = {} as AftProjectTransport;
  const extCtx = {} as ExtensionContext;
  const mockCallAftTool = vi.mocked(callAftTool);

  beforeEach(() => {
    mockCallAftTool.mockReset();
  });

  it("retries callgraph_building until a ready response arrives", async () => {
    mockCallAftTool
      .mockResolvedValueOnce({
        text: "callgraph_building — callgraph store is building in the background",
        response: { code: "callgraph_building" },
      })
      .mockResolvedValueOnce({ text: "3 callers", response: {} });

    const { text } = await callCallgraphWithBuildRetry(
      bridge,
      { op: "callers" },
      extCtx,
      undefined,
      { budgetMs: 5_000, intervalMs: 1 },
    );

    expect(text).toBe("3 callers");
    expect(mockCallAftTool).toHaveBeenCalledTimes(2);
    expect(mockCallAftTool.mock.calls[0]?.[1]).toBe("callgraph");
  });

  it("returns the building response once the budget is exhausted", async () => {
    mockCallAftTool.mockResolvedValue({
      text: "callgraph_building — callgraph store is building in the background",
      response: { code: "callgraph_building" },
    });

    const { response } = await callCallgraphWithBuildRetry(
      bridge,
      { op: "callers" },
      extCtx,
      undefined,
      { budgetMs: 30, intervalMs: 5 },
    );

    expect(response.code).toBe("callgraph_building");
    expect(mockCallAftTool.mock.calls.length).toBeGreaterThan(1);
  });

  it("returns symbol_not_found immediately without retrying", async () => {
    mockCallAftTool.mockResolvedValue({
      text: "symbol_not_found — no such symbol",
      response: { code: "symbol_not_found" },
    });

    const { text } = await callCallgraphWithBuildRetry(
      bridge,
      { op: "callers" },
      extCtx,
      undefined,
      { budgetMs: 5_000, intervalMs: 1 },
    );

    expect(text).toBe("symbol_not_found — no such symbol");
    expect(mockCallAftTool).toHaveBeenCalledTimes(1);
  });
});
