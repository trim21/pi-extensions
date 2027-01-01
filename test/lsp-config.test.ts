/**
 * lsp.json 配置测试（全局 ~/.pi/agent/lsp.json + 本地 <cwd>/.pi/lsp.json）：
 * - mergeConfig / resolveConfig 纯函数（全局/本地合并 → ResolvedLspConfig：服务层字段用
 *   inline snapshot 断言，客户端参数与 clientDefaults 比对）
 * - loadLspConfig 文件 IO：缺失视为空配置、解析失败直接抛错
 * - filterAdapters 白名单与排除过滤
 * - 集成：配置过滤后未启用的 adapter 不 spawn（mock stdio LSP server 走真实握手）
 * - service watcher：注入 fake watcher 断言启停时机与 fan-out 过滤
 */
import { spawn as spawnProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LspServerAdapter } from "../src/lib/lsp/adapter.js";
import { clientDefaults } from "../src/lib/lsp/client.js";
import { EMPTY_DIAGNOSTIC_REPORT } from "../src/lib/lsp/diagnostic.js";
import { gitignoredDirectories } from "../src/lib/lsp/gitignore.js";
import {
  createLspManager,
  createLspService,
  filterAdapters,
  loadLspConfig,
  type LspService,
  mergeConfig,
  resolveConfig,
  type ResolvedLspConfig,
} from "../src/lib/lsp/lsp.js";
import { type FileChange, watchWorkspace } from "../src/lib/lsp/watcher.js";

vi.mock("../src/lib/lsp/watcher.js", () => ({
  watchWorkspace: vi.fn(),
}));

vi.mock("../src/lib/lsp/gitignore.js", () => ({
  gitignoredDirectories: vi.fn(async () => []),
}));

const fixture = fileURLToPath(new URL("fixtures/mock-lsp-server.mjs", import.meta.url));

function plainAdapter(id: string): LspServerAdapter {
  return {
    id,
    extensions: [],
    spawn: async () => {
      return;
    },
  };
}

/** 集成测试用：spawn 启动 mock stdio LSP server（root 即调用 cwd）。 */
function mockAdapter(id: string): {
  adapter: LspServerAdapter;
  spawn: ReturnType<typeof vi.fn>;
} {
  const spawn = vi.fn(async () => ({ process: spawnProcess(process.execPath, [fixture]) }));
  return {
    adapter: {
      id,
      extensions: [".py"],
      spawn,
    },
    spawn,
  };
}

/**
 * 拆开解析结果：服务层字段（servers / enabled / disabled / watch）用内联快照断言，
 * 客户端参数（clientDefaults 的字段集合）单独断言——新增一个客户端旋钮时只需要改
 * 「客户端参数缺省值」用例，不必改下面每处快照。
 */
function splitResolved(config: ResolvedLspConfig) {
  const { servers, enabled, disabled, watch, ...client } = config;
  return { service: { servers, enabled, disabled, watch }, client };
}

describe("mergeConfig + resolveConfig", () => {
  // 缺省值只在测试里钉这一处：下面各处断言客户端的解析结果与 clientDefaults 相等，
  // 新增一个旋钮时改这里一行即可，不必动每处用例的快照。
  it("客户端参数缺省值集中在 clientDefaults", () => {
    expect(clientDefaults).toMatchInlineSnapshot(`
      {
        "diagnosticsDebounceMs": 150,
        "diagnosticsDocumentWaitTimeoutMs": 5000,
        "diagnosticsFullWaitTimeoutMs": 10000,
        "diagnosticsRequestTimeoutMs": 3000,
        "diagnosticsSilentWaitTimeoutMs": 1500,
        "initializeTimeoutMs": 45000,
        "maxOpenDocuments": 32,
      }
    `);
  });

  it("解析配置：超时支持 number 和带单位的字符串，结果换算为 ms", () => {
    const { service, client } = splitResolved(
      resolveConfig({
        enabled: ["pyright"],
        initializeTimeoutMs: 10_000,
        diagnosticsDebounceMs: "5s",
      }),
    );
    expect(service).toMatchInlineSnapshot(`
      {
        "disabled": undefined,
        "enabled": Set {
          "pyright",
        },
        "servers": {},
        "watch": {
          "debounceMs": 300,
          "enabled": true,
          "flushMs": 1000,
          "ignore": [],
          "maxBatch": 500,
          "pollingFallback": true,
          "pollingIntervalMs": 5000,
          "useGitignore": true,
        },
      }
    `);
    expect(client).toEqual({
      ...clientDefaults,
      // 字符串时长 "5s" 换算为 ms；number 原样透传
      diagnosticsDebounceMs: 5_000,
      initializeTimeoutMs: 10_000,
    });
  });

  it("全局为基底、本地逐字段覆盖", () => {
    const { service, client } = splitResolved(
      resolveConfig(
        mergeConfig(
          {
            enabled: ["typescript", "pyright"],
            disabled: ["clangd"],
            diagnosticsDocumentWaitTimeoutMs: 3_000,
            initializeTimeoutMs: 60_000,
          },
          { disabled: ["ruff"], initializeTimeoutMs: 10_000 },
        ),
      ),
    );
    expect(service).toMatchInlineSnapshot(`
      {
        "disabled": Set {
          "ruff",
        },
        "enabled": Set {
          "typescript",
          "pyright",
        },
        "servers": {},
        "watch": {
          "debounceMs": 300,
          "enabled": true,
          "flushMs": 1000,
          "ignore": [],
          "maxBatch": 500,
          "pollingFallback": true,
          "pollingIntervalMs": 5000,
          "useGitignore": true,
        },
      }
    `);
    expect(client).toEqual({
      ...clientDefaults,
      // document 等待 3s；本地把全局的 60s 覆盖为 10s
      diagnosticsDocumentWaitTimeoutMs: 3_000,
      initializeTimeoutMs: 10_000,
    });
  });

  it("servers 全局与本地按 id 合并（同名 id 整体覆盖、新增 id，全局其余保留）", () => {
    const { service, client } = splitResolved(
      resolveConfig(
        mergeConfig(
          {
            servers: {
              a: { bin: "/global/a", args: ["--x"] },
              b: { bin: "/global/b" },
            },
          },
          {
            servers: {
              a: { bin: "/local/a" }, // 整体覆盖全局 a（args 不保留）
              c: { bin: "/local/c" }, // 新增 id
            },
          },
        ),
      ),
    );
    expect(service).toMatchInlineSnapshot(`
      {
        "disabled": undefined,
        "enabled": undefined,
        "servers": {
          "a": {
            "bin": "/local/a",
          },
          "b": {
            "bin": "/global/b",
          },
          "c": {
            "bin": "/local/c",
          },
        },
        "watch": {
          "debounceMs": 300,
          "enabled": true,
          "flushMs": 1000,
          "ignore": [],
          "maxBatch": 500,
          "pollingFallback": true,
          "pollingIntervalMs": 5000,
          "useGitignore": true,
        },
      }
    `);
    expect(client).toEqual(clientDefaults);
  });

  it("本地未写 servers 时全局 servers 保留", () => {
    const { service, client } = splitResolved(
      resolveConfig(mergeConfig({ servers: { a: { bin: "/global/a" } } }, { enabled: ["a"] })),
    );
    expect(service).toMatchInlineSnapshot(`
      {
        "disabled": undefined,
        "enabled": Set {
          "a",
        },
        "servers": {
          "a": {
            "bin": "/global/a",
          },
        },
        "watch": {
          "debounceMs": 300,
          "enabled": true,
          "flushMs": 1000,
          "ignore": [],
          "maxBatch": 500,
          "pollingFallback": true,
          "pollingIntervalMs": 5000,
          "useGitignore": true,
        },
      }
    `);
    expect(client).toEqual(clientDefaults);
  });

  it("本地未写 watch 段时全局 watch（含 ignore）保留", () => {
    const { service, client } = splitResolved(
      resolveConfig(
        mergeConfig(
          { enabled: ["pyright"], watch: { ignore: ["**/.git/**"] } },
          { enabled: ["typescript"] },
        ),
      ),
    );
    expect(service).toMatchInlineSnapshot(`
      {
        "disabled": undefined,
        "enabled": Set {
          "typescript",
        },
        "servers": {},
        "watch": {
          "debounceMs": 300,
          "enabled": true,
          "flushMs": 1000,
          "ignore": [
            "**/.git/**",
          ],
          "maxBatch": 500,
          "pollingFallback": true,
          "pollingIntervalMs": 5000,
          "useGitignore": true,
        },
      }
    `);
    expect(client).toEqual(clientDefaults);
  });

  it("watch.useGitignore 缺省开启，本地可覆盖全局", () => {
    expect(resolveConfig({}).watch.useGitignore).toBe(true);
    expect(resolveConfig({ watch: { useGitignore: false } }).watch.useGitignore).toBe(false);
    expect(
      resolveConfig(
        mergeConfig({ watch: { useGitignore: true } }, { watch: { useGitignore: false } }),
      ).watch.useGitignore,
    ).toBe(false);
    expect(
      resolveConfig(mergeConfig({ watch: { useGitignore: false } }, { watch: { maxBatch: 10 } }))
        .watch.useGitignore,
    ).toBe(false);
  });

  it("watch.pollingFallback 与 pollingIntervalMs 缺省值及本地覆盖", () => {
    expect(resolveConfig({}).watch.pollingFallback).toBe(true);
    expect(resolveConfig({}).watch.pollingIntervalMs).toBe(5_000);
    expect(resolveConfig({ watch: { pollingIntervalMs: "2s" } }).watch.pollingIntervalMs).toBe(
      2_000,
    );
    expect(resolveConfig({ watch: { pollingFallback: false } }).watch.pollingFallback).toBe(false);
    expect(
      resolveConfig(
        mergeConfig({ watch: { pollingIntervalMs: 1_000 } }, { watch: { pollingFallback: false } }),
      ).watch,
    ).toMatchObject({ pollingIntervalMs: 1_000, pollingFallback: false });
    expect(
      resolveConfig(mergeConfig({ watch: { pollingFallback: false } }, { watch: { maxBatch: 10 } }))
        .watch.pollingFallback,
    ).toBe(false);
  });

  it("watch 本地与全局按字段合并：本地逐字段覆盖，ignore 取并集去重（全局在前）", () => {
    const { service, client } = splitResolved(
      resolveConfig(
        mergeConfig(
          {
            watch: {
              debounceMs: "1s",
              maxBatch: 200,
              ignore: ["**/.git/**", "**/node_modules/**"],
            },
          },
          {
            watch: { enabled: false, maxBatch: 100, ignore: ["**/node_modules/**", "**/dist/**"] },
          },
        ),
      ),
    );
    expect(service).toMatchInlineSnapshot(`
      {
        "disabled": undefined,
        "enabled": undefined,
        "servers": {},
        "watch": {
          "debounceMs": 1000,
          "enabled": false,
          "flushMs": 1000,
          "ignore": [
            "**/.git/**",
            "**/node_modules/**",
            "**/dist/**",
          ],
          "maxBatch": 100,
          "pollingFallback": true,
          "pollingIntervalMs": 5000,
          "useGitignore": true,
        },
      }
    `);
    expect(client).toEqual(clientDefaults);
  });

  it("watch 与 maxOpenDocuments 可配置：debounceMs 字符串时长换算成 ms", () => {
    const { service, client } = splitResolved(
      resolveConfig({
        watch: { enabled: false, debounceMs: "5s", maxBatch: 100, ignore: ["**/*.log"] },
        maxOpenDocuments: 8,
      }),
    );
    expect(service).toMatchInlineSnapshot(`
      {
        "disabled": undefined,
        "enabled": undefined,
        "servers": {},
        "watch": {
          "debounceMs": 5000,
          "enabled": false,
          "flushMs": 1000,
          "ignore": [
            "**/*.log",
          ],
          "maxBatch": 100,
          "pollingFallback": true,
          "pollingIntervalMs": 5000,
          "useGitignore": true,
        },
      }
    `);
    expect(client).toEqual({ ...clientDefaults, maxOpenDocuments: 8 });
  });

  it("workingDir 与 rootMarkers 同时配置是配置错误", () => {
    expect(() =>
      resolveConfig({ servers: { a: { bin: "x", workingDir: "sdk/a", rootMarkers: ["go.mod"] } } }),
    ).toThrow('lsp.json: server "a": workingDir and rootMarkers are mutually exclusive');
    expect(() =>
      resolveConfig({ servers: { a: { bin: "x", workingDir: "sdk/a", rootMarkers: [] } } }),
    ).toThrow("mutually exclusive");
    expect(() =>
      resolveConfig({ servers: { a: { bin: "x", rootMarkers: ["go.mod"] } } }),
    ).not.toThrow();
    expect(() =>
      resolveConfig({ servers: { a: { bin: "x", workingDir: "sdk/a" } } }),
    ).not.toThrow();
  });

  it("未配置任何字段时解析为完整缺省配置", () => {
    const { service, client } = splitResolved(resolveConfig({}));
    expect(service).toMatchInlineSnapshot(`
      {
        "disabled": undefined,
        "enabled": undefined,
        "servers": {},
        "watch": {
          "debounceMs": 300,
          "enabled": true,
          "flushMs": 1000,
          "ignore": [],
          "maxBatch": 500,
          "pollingFallback": true,
          "pollingIntervalMs": 5000,
          "useGitignore": true,
        },
      }
    `);
    expect(client).toEqual(clientDefaults);
  });
});

describe("loadLspConfig 文件 IO", () => {
  it("配置文件缺失时按空配置解析", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    expect(await loadLspConfig(dir, join(dir, "nope.json"))).toEqual(resolveConfig({}));
    await rm(dir, { recursive: true, force: true });
  });

  it("配置文件解析失败（非法 JSON / 类型不符）时直接抛错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const globalFile = join(dir, "nope.json");
    await mkdir(join(dir, ".pi"), { recursive: true });

    await writeFile(join(dir, ".pi", "lsp.json"), "not json");
    await expect(loadLspConfig(dir, globalFile)).rejects.toThrow();

    // typebox 严格验证：字段类型不符 / number 小于 1 都直接抛错
    await writeFile(
      join(dir, ".pi", "lsp.json"),
      JSON.stringify({ enabled: 42, initializeTimeoutMs: -1 }),
    );
    await expect(loadLspConfig(dir, globalFile)).rejects.toThrow();

    await writeFile(
      join(dir, ".pi", "lsp.json"),
      JSON.stringify({ watch: { maxBatch: 0 }, maxOpenDocuments: 0 }),
    );
    await expect(loadLspConfig(dir, globalFile)).rejects.toThrow();

    await writeFile(
      join(dir, ".pi", "lsp.json"),
      JSON.stringify({ enabled: ["pyright", 1, null], disabled: ["ruff", {}] }),
    );
    await expect(loadLspConfig(dir, globalFile)).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
  });

  it("schema 外的未知字段经 onWarning 上报（顶层 / watch / server 逐个定位）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const globalFile = join(dir, "global.json");
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(globalFile, JSON.stringify({ legacyTopLevel: 1 }));
    await writeFile(
      join(dir, ".pi", "lsp.json"),
      JSON.stringify({
        watch: { debounceMs: 100, nope: true },
        servers: {
          pyright: { bin: "x", legacyServerField: ["pyproject.toml"] },
          ruff: { bin: "y", cwd: "{root}" },
        },
      }),
    );
    const warnings: string[] = [];
    await loadLspConfig(dir, globalFile, (message) => {
      warnings.push(message);
    });
    expect(warnings).toEqual([
      `${globalFile}: unknown field "legacyTopLevel" ignored`,
      `${join(dir, ".pi", "lsp.json")} watch: unknown field "nope" ignored`,
      `${join(dir, ".pi", "lsp.json")} (server "pyright"): unknown field "legacyServerField" ignored`,
      `${join(dir, ".pi", "lsp.json")} (server "ruff"): unknown field "cwd" ignored`,
    ]);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("lsp config validation", () => {
  it("全局配置 enabled 引用不存在的服务器 id 时创建 service 即报错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const globalFile = join(dir, "global.json");
    await writeFile(globalFile, JSON.stringify({ enabled: ["nope"] }));
    expect(() => createLspService(undefined, globalFile)).toThrow(/nope/);
    await rm(dir, { recursive: true, force: true });
  });

  it("全局配置 disabled 引用不存在的服务器 id 时创建 service 不报错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const globalFile = join(dir, "global.json");
    await writeFile(globalFile, JSON.stringify({ disabled: ["nope"] }));
    const service = createLspService(undefined, globalFile);
    await service.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("session 开始预加载配置：本地 enabled 引用未知 id 时 notify 并保持 disabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({ enabled: ["nope"] }));
    const on = vi.fn();
    createLspManager(
      { on, registerCommand: vi.fn() } as unknown as ExtensionAPI,
      { onEnabled: vi.fn() },
      { globalConfigPath: join(dir, "no-global.json") },
    );
    const call = on.mock.calls.find((c) => c[0] === "session_start");
    const handler = call?.[1] as (
      event: unknown,
      ctx: {
        cwd: string;
        sessionManager: { getSessionId: () => string };
        ui: { notify: ReturnType<typeof vi.fn> };
      },
    ) => Promise<void>;
    const notify = vi.fn();
    await handler(
      {},
      {
        cwd: dir,
        sessionManager: { getSessionId: () => "test-session" },
        ui: { notify },
      },
    );
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("nope"), "error");
    await rm(dir, { recursive: true, force: true });
  });

  it("no-op service 不读本地配置：LSP 未加载时文件诊断不抛错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(
      join(dir, ".pi", "lsp.json"),
      JSON.stringify({ enabled: ["clice", "pyright", "ruff"] }),
    );
    const file = join(dir, "a.py");
    await writeFile(file, "x = 1\n");
    const service = createLspService([], join(dir, "no-global.json"));
    await expect(service.lspDiagnosticsForFile(file, dir)).resolves.toEqual(
      EMPTY_DIAGNOSTIC_REPORT,
    );
    await service.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("session_start 取 session id 并传给 adapter.spawn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    await writeFile(join(dir, "a.py"), "x = 1\n");
    const globalFile = join(dir, "global.json");
    await writeFile(globalFile, JSON.stringify({ servers: { mock: {} } }));
    const spawn = vi.fn(async () => ({ process: spawnProcess(process.execPath, [fixture]) }));
    const adapter: LspServerAdapter = { id: "mock", extensions: [".py"], spawn };
    const on = vi.fn();
    const onEnabled = vi.fn();
    createLspManager(
      { on, registerCommand: vi.fn() } as unknown as ExtensionAPI,
      { onEnabled },
      { adapters: [adapter], globalConfigPath: globalFile },
    );
    const start = on.mock.calls.find((c) => c[0] === "session_start")?.[1] as (
      event: unknown,
      ctx: unknown,
    ) => Promise<void>;
    await start(
      {},
      {
        cwd: dir,
        sessionManager: { getSessionId: () => "session-abc" },
        ui: { notify: vi.fn() },
      },
    );
    const service = onEnabled.mock.calls[0]?.[1] as LspService;
    try {
      await service.touchFile(join(dir, "a.py"), dir);
      expect(spawn).toHaveBeenCalledWith(dir, dir, "session-abc");
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("session 替换后旧 ctx 失效（stale ctx）", () => {
  // pi 在会话替换 / reload 后把旧 ctx 标记 stale，ctx.ui getter 直接抛错；
  // LSP service 持有的闭包（status 渲染、sessionNotify）可能在此之后触发。
  const STALE_ERROR = new Error("This extension ctx is stale after session replacement or reload.");

  function staleCtx(cwd: string): { cwd: string; sessionManager: unknown; ui: never } {
    return {
      cwd,
      sessionManager: { getSessionId: () => "stale-session" },
      get ui(): never {
        throw STALE_ERROR;
      },
    };
  }

  it("session_shutdown 触发 shutdownAll 不产生 unhandled rejection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-stale-"));
    const globalFile = join(dir, "global.json");
    await writeFile(globalFile, JSON.stringify({ servers: { pyright: {} } }));
    const on = vi.fn();
    const onEnabled = vi.fn();
    createLspManager(
      { on, registerCommand: vi.fn() } as unknown as ExtensionAPI,
      { onEnabled },
      { adapters: [plainAdapter("pyright")], globalConfigPath: globalFile },
    );
    const start = on.mock.calls.find((c) => c[0] === "session_start")?.[1] as (
      event: unknown,
      ctx: unknown,
    ) => Promise<void>;
    const shutdown = on.mock.calls.find((c) => c[0] === "session_shutdown")?.[1] as () => void;
    await start({}, staleCtx(dir));
    expect(onEnabled).toHaveBeenCalledOnce();

    // 修复前 shutdownAll 内 updateStatusText 访问 stale ctx.ui 抛错，
    // 被 void 丢弃成 unhandled rejection（pi 因此整个退出）
    shutdown();
    await new Promise<void>((resolve) => setImmediate(resolve));

    await rm(dir, { recursive: true, force: true });
  });

  it("stale ctx 下 spawn 失败的 notify 与 status 渲染不向外抛错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-stale-"));
    await writeFile(join(dir, "a.py"), "x = 1\n");
    const globalFile = join(dir, "global.json");
    await writeFile(globalFile, JSON.stringify({ servers: { pyright: {} } }));
    const failingAdapter: LspServerAdapter = {
      id: "pyright",
      extensions: [".py"],
      spawn: async () => {
        return;
      },
    };
    const on = vi.fn();
    const onEnabled = vi.fn();
    createLspManager(
      { on, registerCommand: vi.fn() } as unknown as ExtensionAPI,
      { onEnabled },
      { adapters: [failingAdapter], globalConfigPath: globalFile },
    );
    const start = on.mock.calls.find((c) => c[0] === "session_start")?.[1] as (
      event: unknown,
      ctx: unknown,
    ) => Promise<void>;
    await start({}, staleCtx(dir));
    const service = onEnabled.mock.calls[0]?.[1] as LspService;

    // spawn 失败 → reportStartupFailure：updateStatusText + sessionNotify 都触碰 stale ctx，
    // 修复前 touchFile 直接 reject
    await expect(service.touchFile(join(dir, "a.py"), dir)).resolves.toBeUndefined();

    await rm(dir, { recursive: true, force: true });
  });
});

describe("filterAdapters", () => {
  const adapters = [plainAdapter("a"), plainAdapter("b"), plainAdapter("c")];

  it("无配置时全部启用", () => {
    expect(filterAdapters(adapters, resolveConfig({})).map((a) => a.id)).toEqual(["a", "b", "c"]);
  });

  it("enabled 白名单只保留列出的", () => {
    expect(
      filterAdapters(adapters, resolveConfig({ enabled: ["a", "b"] })).map((a) => a.id),
    ).toEqual(["a", "b"]);
  });

  it("disabled 排除列出的", () => {
    expect(filterAdapters(adapters, resolveConfig({ disabled: ["c"] })).map((a) => a.id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("enabled 与 disabled 同时作用", () => {
    expect(
      filterAdapters(adapters, resolveConfig({ enabled: ["a", "b", "c"], disabled: ["b"] })).map(
        (a) => a.id,
      ),
    ).toEqual(["a", "c"]);
  });

  it("enabled 引用不存在的服务器 id 时抛错", () => {
    expect(() => filterAdapters(adapters, resolveConfig({ enabled: ["a", "nope"] }))).toThrow(
      /nope/,
    );
  });

  it("disabled 引用不存在的服务器 id 时忽略", () => {
    expect(
      filterAdapters(adapters, resolveConfig({ disabled: ["nope", "c"] })).map((a) => a.id),
    ).toEqual(["a", "b"]);
  });
});

describe("lsp config integration", () => {
  it("超时配置传递到 client（initialize 不应答时按配置快速失败）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({ initializeTimeoutMs: "200ms" }));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    // spawn 一个不应答 initialize 的进程
    const spawn = vi.fn(async () => ({
      process: spawnProcess(process.execPath, ["-e", "setTimeout(() => process.exit(0), 1000)"]),
    }));
    const adapter: LspServerAdapter = {
      id: "a",
      extensions: [".py"],
      spawn,
    };

    const service = createLspService([adapter], join(dir, "no-global.json"));
    const start = Date.now();
    await service.touchFile(file, dir);
    expect(Date.now() - start).toBeLessThan(1_000);
    // 启动失败已记入 broken，第二次不再尝试 spawn
    await service.touchFile(file, dir);
    expect(spawn).toHaveBeenCalledOnce();
    await service.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("disabled 的 adapter 不被 spawn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({ disabled: ["b"] }));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    const a = mockAdapter("a");
    const b = mockAdapter("b");

    const service = createLspService([a.adapter, b.adapter], join(dir, "no-global.json"));
    await service.touchFile(file, dir);
    expect(a.spawn).toHaveBeenCalledOnce();
    expect(b.spawn).not.toHaveBeenCalled();
    await service.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("enabled 白名单外的 adapter 不被 spawn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({ enabled: ["a"] }));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    const a = mockAdapter("a");
    const b = mockAdapter("b");

    const service = createLspService([a.adapter, b.adapter], join(dir, "no-global.json"));
    await service.touchFile(file, dir);
    expect(a.spawn).toHaveBeenCalledOnce();
    expect(b.spawn).not.toHaveBeenCalled();
    await service.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("notifies when an LSP server fails to start", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    const boom = new Error("spawn ENOENT");
    const adapter: LspServerAdapter = {
      id: "a",
      extensions: [".py"],
      spawn: async () => {
        throw boom;
      },
    };

    const service = createLspService([adapter], join(dir, "no-global.json"));
    const notify = vi.fn();
    await service.touchFile(file, dir, undefined, { notify });
    expect(notify).toHaveBeenCalledWith(
      `LSP server "a" failed to start for ${dir}: spawn ENOENT. Fix the issue or run /lsp-reload a to retry now.`,
      "error",
    );
    // 启动失败进入冷却：第二次不 spawn，也不重复通知
    await service.touchFile(file, dir);
    expect(notify).toHaveBeenCalledOnce();
    await rm(dir, { recursive: true, force: true });
  });

  it("notifies when the LSP binary is unavailable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    const adapter: LspServerAdapter = {
      id: "a",
      extensions: [".py"],
      spawn: async () => {
        return;
      },
    };

    const service = createLspService([adapter], join(dir, "no-global.json"));
    const notify = vi.fn();
    await service.touchFile(file, dir, undefined, { notify });
    expect(notify).toHaveBeenCalledWith(
      `LSP server "a" failed to start for ${dir}: binary not found. Fix the issue or run /lsp-reload a to retry now.`,
      "error",
    );
    await rm(dir, { recursive: true, force: true });
  });

  it("stays silent on spawn failure without a notify callback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    const adapter: LspServerAdapter = {
      id: "a",
      extensions: [".py"],
      spawn: async () => {
        throw new Error("boom");
      },
    };

    const service = createLspService([adapter], join(dir, "no-global.json"));
    await expect(service.touchFile(file, dir)).resolves.toBeUndefined();
    await rm(dir, { recursive: true, force: true });
  });

  it("notifies startup failure via session notify even when the request carries none", async () => {
    // opencode 工具集等通道不带请求级 notify；配置会话通知后启动失败仍必须主动上报，
    // 不能静默 broken（否则用户开着 session 却不知道 TS server 是坏的）。
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    const adapter: LspServerAdapter = {
      id: "a",
      extensions: [".py"],
      spawn: async () => {
        throw new Error("boom");
      },
    };

    const sessionNotify = vi.fn();
    const service = createLspService([adapter], join(dir, "no-global.json"), {
      notify: sessionNotify,
    });
    await service.touchFile(file, dir); // 不传 options.notify
    expect(sessionNotify).toHaveBeenCalledOnce();
    expect(sessionNotify).toHaveBeenCalledWith(
      expect.stringContaining(`LSP server "a" failed to start for ${dir}: boom`),
      "error",
    );
    await service.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("retries after cooldown and recovers without /lsp-reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    let healthy = false;
    const spawn = vi.fn(async () => {
      if (!healthy) {
        throw new Error("boom");
      }
      return { process: spawnProcess(process.execPath, [fixture]) };
    });
    const adapter: LspServerAdapter = {
      id: "a",
      extensions: [".py"],
      spawn,
    };

    const sessionNotify = vi.fn();
    const service = createLspService([adapter], join(dir, "no-global.json"), {
      notify: sessionNotify,
      retryCooldownMs: 40,
      notifyIntervalMs: 40,
    });
    const statuses: (string | undefined)[] = [];
    service.attachStatus((text) => {
      statuses.push(text);
    });

    await service.touchFile(file, dir); // 失败：broken + 通知一次
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(sessionNotify).toHaveBeenCalledOnce();

    // 修好（用户装了二进制 / 补了 typescript）后冷却过期，下次触碰自动重试成功
    healthy = true;
    await new Promise((resolve) => setTimeout(resolve, 80));
    await service.touchFile(file, dir);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(statuses.at(-1)).toContain("a");
    expect(statuses.at(-1)).not.toContain("unavailable");
    // 恢复不再通知（成功路径静默）
    expect(sessionNotify).toHaveBeenCalledOnce();

    await service.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("throttles repeated failure notifications across cooldown retries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");

    const adapter: LspServerAdapter = {
      id: "a",
      extensions: [".py"],
      spawn: async () => {
        throw new Error("boom");
      },
    };

    const sessionNotify = vi.fn();
    const service = createLspService([adapter], join(dir, "no-global.json"), {
      notify: sessionNotify,
      retryCooldownMs: 40, // 冷却短：会反复重试
      notifyIntervalMs: 60_000, // 通知节流长：反复失败不刷屏
    });

    await service.touchFile(file, dir);
    await new Promise((resolve) => setTimeout(resolve, 80)); // 过冷却，重试又失败
    await service.touchFile(file, dir);
    expect(sessionNotify).toHaveBeenCalledOnce(); // 节流期内不重复报

    await service.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("配置按 cwd 缓存：修改配置文件后 touchFile 不重读，reload 后重新读盘", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const globalFile = join(dir, "global.json");
    await writeFile(globalFile, JSON.stringify({ disabled: ["a"] }));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const a = mockAdapter("a");
    const service = createLspService([a.adapter], globalFile);
    try {
      await service.touchFile(file, dir);
      expect(a.spawn).not.toHaveBeenCalled();

      // 同一 cwd 内配置已缓存：改盘上的文件不生效
      await writeFile(globalFile, JSON.stringify({}));
      await service.touchFile(file, dir);
      expect(a.spawn).not.toHaveBeenCalled();

      // reload 清缓存：下次工具调用重新读盘，新配置生效
      await service.reload("a");
      await service.touchFile(file, dir);
      expect(a.spawn).toHaveBeenCalledOnce();
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("cwd 变化时重新读盘（本地 .pi/lsp.json 按新 cwd 加载）", async () => {
    const dir1 = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const dir2 = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file1 = join(dir1, "x.py");
    const file2 = join(dir2, "x.py");
    await writeFile(file1, "x = 1\n");
    await writeFile(file2, "x = 1\n");
    await mkdir(join(dir2, ".pi"), { recursive: true });
    await writeFile(join(dir2, ".pi", "lsp.json"), JSON.stringify({ disabled: ["a"] }));

    const a = mockAdapter("a");
    const service = createLspService([a.adapter], join(dir1, "no-global.json"));
    try {
      await service.touchFile(file1, dir1);
      expect(a.spawn).toHaveBeenCalledOnce();

      // dir2 的本地配置禁用了 a：cwd 变化触发重读，不再 spawn
      await service.touchFile(file2, dir2);
      expect(a.spawn).toHaveBeenCalledOnce();

      // 回到 dir1：缓存里是 dir1 的配置（未禁用），但 client 已存在，不重复 spawn
      await service.touchFile(file1, dir1);
      expect(a.spawn).toHaveBeenCalledOnce();
    } finally {
      await service.shutdownAll();
      await rm(dir1, { recursive: true, force: true });
      await rm(dir2, { recursive: true, force: true });
    }
  });
});

describe("lsp service watcher", () => {
  const watchWorkspaceMock = vi.mocked(watchWorkspace);

  beforeEach(() => {
    watchWorkspaceMock.mockClear();
    vi.mocked(gitignoredDirectories).mockClear();
  });

  /** 每次启动返回一个可手动 emit / fail 的 fake watcher，记录监听目录与 stop 调用。 */
  function installFakeWatcher() {
    const fakes: {
      dir: string;
      stop: ReturnType<typeof vi.fn>;
      emit: (changes: FileChange[]) => void;
      fail: (message: string) => void;
    }[] = [];
    watchWorkspaceMock.mockImplementation(async (dir, onBatch, options) => {
      const fake = {
        dir,
        stop: vi.fn(async () => {}),
        emit: (changes: FileChange[]) => void onBatch(changes),
        fail: (message: string) => options?.onError?.(message),
      };
      fakes.push(fake);
      return fake;
    });
    return fakes;
  }

  /** 带 stderr JSONL 收集的 mock server adapter。 */
  function spyAdapter(
    id: string,
    root: string,
    options?: { env?: Record<string, string>; extensions?: string[] },
  ) {
    const notifications: { method: string; params: Record<string, unknown> }[] = [];
    let buffer = "";
    const spawn = vi.fn(async () => {
      const proc = spawnProcess(process.execPath, [fixture], {
        env: { ...process.env, ...options?.env },
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line.trim()) {
            notifications.push(JSON.parse(line));
          }
        }
      });
      return { process: proc };
    });
    return {
      adapter: {
        id,
        extensions: options?.extensions ?? [".py"],
        // 绝对路径 workingDir：root 恒等于该目录，与 cwd 无关
        workingDir: root,
        spawn,
      } satisfies LspServerAdapter,
      notifications,
    };
  }

  it("首个 client 建立时启动 watcher（监听其 root），closeAll 停止", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    const spy = spyAdapter("a", dir);
    const service = createLspService([spy.adapter], join(dir, "no-global.json"));
    try {
      await service.touchFile(file, dir);
      await vi.waitFor(() => expect(watchWorkspaceMock).toHaveBeenCalledOnce());
      expect(fakes[0].dir).toBe(dir);
      await service.shutdownAll();
      expect(fakes[0].stop).toHaveBeenCalledOnce();
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gitignore 目录作为 ignoreDirs 下传，.gitignore 变更后重建监听器", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    const spy = spyAdapter("a", dir);
    vi.mocked(gitignoredDirectories).mockResolvedValueOnce(["cache"]);
    const service = createLspService([spy.adapter], join(dir, "no-global.json"));
    try {
      await service.touchFile(file, dir);
      await vi.waitFor(() => expect(watchWorkspaceMock).toHaveBeenCalledOnce());
      expect(watchWorkspaceMock.mock.calls[0][2]?.ignoreDirs).toEqual([join(dir, "cache")]);
      expect(watchWorkspaceMock.mock.calls[0][2]?.pollingIntervalMs).toBe(5_000);

      fakes[0].emit([{ path: join(dir, ".gitignore"), type: "changed", isDirectory: false }]);
      await vi.waitFor(() => expect(fakes.length).toBe(2), { timeout: 2_000 });
      expect(fakes[0].stop).toHaveBeenCalledOnce();
      expect(vi.mocked(gitignoredDirectories).mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("watch.useGitignore / pollingFallback 关闭时不扫描 gitignore、不传轮询", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(
      join(dir, ".pi", "lsp.json"),
      JSON.stringify({ watch: { useGitignore: false, pollingFallback: false } }),
    );
    const fakes = installFakeWatcher();
    const spy = spyAdapter("a", dir);
    const service = createLspService([spy.adapter], join(dir, "no-global.json"));
    try {
      await service.touchFile(file, dir);
      await vi.waitFor(() => expect(watchWorkspaceMock).toHaveBeenCalledOnce());
      expect(fakes[0].dir).toBe(dir);
      expect(watchWorkspaceMock.mock.calls[0][2]?.ignoreDirs).toEqual([]);
      expect(watchWorkspaceMock.mock.calls[0][2]?.pollingIntervalMs).toBeUndefined();
      expect(gitignoredDirectories).not.toHaveBeenCalled();
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("监听范围是活跃 client 的 root，不是整个 cwd", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const a = join(dir, "packages", "a");
    const b = join(dir, "packages", "b");
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    await writeFile(join(a, "x.py"), "x = 1\n");
    await writeFile(join(b, "y.py"), "y = 1\n");
    const fakes = installFakeWatcher();
    const spyA = spyAdapter("a", a);
    const spyB = spyAdapter("b", b);
    const service = createLspService([spyA.adapter, spyB.adapter], join(dir, "no-global.json"));
    try {
      await service.touchFile(join(a, "x.py"), dir);
      await vi.waitFor(() => expect(fakes.length).toBe(1));
      expect(fakes[0].dir).toBe(a);

      // 新增 client 只增量添加自己的 root，不打断已有监听
      await service.touchFile(join(b, "y.py"), dir);
      await vi.waitFor(() => expect(fakes.length).toBe(2));
      expect(fakes.map((fake) => fake.dir).toSorted()).toEqual([a, b].toSorted());
      expect(fakes[0].stop).not.toHaveBeenCalled();

      // 重复触碰同一 root 不新建监听器
      await service.touchFile(join(a, "x.py"), dir);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fakes.length).toBe(2);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("被其他 root 包含的 root 不重复监听", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const sub = join(dir, "sub");
    await mkdir(sub, { recursive: true });
    const file = join(sub, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    const outer = spyAdapter("outer", dir);
    const inner = spyAdapter("inner", sub);
    const service = createLspService([outer.adapter, inner.adapter], join(dir, "no-global.json"));
    try {
      await service.touchFile(file, dir);
      await vi.waitFor(() => expect(fakes.length).toBe(1));
      expect(fakes[0].dir).toBe(dir);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("资源耗尽（ENOSPC）时停止该 root 的监听并提示，reload 后重试", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    const notify = vi.fn();
    const spy = spyAdapter("a", dir);
    const service = createLspService([spy.adapter], join(dir, "no-global.json"), { notify });
    try {
      await service.touchFile(file, dir);
      await vi.waitFor(() => expect(fakes.length).toBe(1));

      fakes[0].fail(
        `workspace watcher failed for ${dir}: Error: ENOSPC: System limit for number of file watchers reached`,
      );
      await vi.waitFor(() => expect(fakes[0].stop).toHaveBeenCalledOnce());
      expect(notify.mock.calls.some(([message]) => String(message).includes("ENOSPC"))).toBe(true);

      // 停用后再次触碰不重建该 root 的监听器
      await service.touchFile(file, dir);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fakes.length).toBe(1);

      // reload 是重试入口：清掉停用记录后重新建立
      await service.reload("a");
      await vi.waitFor(() => expect(fakes.length).toBe(2));
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("watcher 失败提示走 session notify，不捕获请求级 notify", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    const sessionNotify = vi.fn();
    const staleRequestNotify = vi.fn(() => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    });
    const spy = spyAdapter("a", dir);
    const service = createLspService([spy.adapter], join(dir, "no-global.json"), {
      notify: sessionNotify,
    });
    try {
      await service.touchFile(file, dir, undefined, { notify: staleRequestNotify });
      await vi.waitFor(() => expect(fakes.length).toBe(1));

      expect(() =>
        fakes[0].fail(`workspace watcher failed for ${dir}: Error: EACCES`),
      ).not.toThrow();
      await vi.waitFor(() => expect(fakes[0].stop).toHaveBeenCalledOnce());
      expect(sessionNotify.mock.calls.some(([message]) => String(message).includes("EACCES"))).toBe(
        true,
      );
      expect(staleRequestNotify).not.toHaveBeenCalled();
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("监听器非资源耗尽失败时关闭，并在下次 reconcile 重建", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    const notify = vi.fn();
    const spy = spyAdapter("a", dir);
    const service = createLspService([spy.adapter], join(dir, "no-global.json"), { notify });
    try {
      await service.touchFile(file, dir);
      await vi.waitFor(() => expect(fakes.length).toBe(1));

      fakes[0].fail(`workspace watcher failed for ${dir}: Error: EACCES`);
      await vi.waitFor(() => expect(fakes[0].stop).toHaveBeenCalledOnce());
      expect(notify.mock.calls.some(([message]) => String(message).includes("EACCES"))).toBe(true);

      // 失败后监听器已移出监听表；后续 reconcile（reload 是其中一个入口）会重建
      await service.reload("a");
      await vi.waitFor(() => expect(fakes.length).toBe(2));
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("会话 cwd 变化时重建 watcher（旧 watcher 停止）", async () => {
    const dir1 = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const dir2 = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file1 = join(dir1, "x.py");
    const file2 = join(dir2, "x.py");
    await writeFile(file1, "x = 1\n");
    await writeFile(file2, "x = 1\n");
    const fakes = installFakeWatcher();
    const spy1 = spyAdapter("a", dir1);
    const spy2 = spyAdapter("b", dir2);
    const service = createLspService([spy1.adapter, spy2.adapter], join(dir1, "no-global.json"));
    try {
      await service.touchFile(file1, dir1);
      await vi.waitFor(() => expect(watchWorkspaceMock).toHaveBeenCalledTimes(1));
      await service.touchFile(file2, dir2);
      await vi.waitFor(() => expect(watchWorkspaceMock).toHaveBeenCalledTimes(2));
      expect(fakes[0].stop).toHaveBeenCalledOnce();
    } finally {
      await service.shutdownAll();
      await rm(dir1, { recursive: true, force: true });
      await rm(dir2, { recursive: true, force: true });
    }
  });

  it("fan-out 按 cwd / root / 扩展名过滤，cwd 外路径不转发", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const root = join(dir, "proj");
    const other = join(dir, "other");
    await mkdir(root);
    await mkdir(other);
    const file = join(root, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    const spy = spyAdapter("a", root);
    const service = createLspService([spy.adapter], join(dir, "no-global.json"));
    try {
      await service.touchFile(file, dir);
      await vi.waitFor(() => expect(fakes.length).toBe(1));

      // 匹配：root 内 + .py + 非驻留（touchFile 只驻留了 x.py）
      const before = spy.notifications.length;
      fakes[0].emit([{ path: join(root, "y.py"), type: "changed", isDirectory: false }]);
      await vi.waitFor(() => {
        expect(
          spy.notifications
            .slice(before)
            .some((n) => n.method === "workspace/didChangeWatchedFiles"),
        ).toBe(true);
      });

      // cwd 外路径不转发
      fakes[0].emit([{ path: join(dir, "..", "outside.py"), type: "changed", isDirectory: false }]);
      // root 外（cwd 内其他目录）不转发
      fakes[0].emit([{ path: join(other, "x.py"), type: "changed", isDirectory: false }]);
      // 扩展名不匹配不转发
      fakes[0].emit([{ path: join(root, "x.ts"), type: "changed", isDirectory: false }]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(
        spy.notifications
          .slice(before)
          .filter((n) => n.method === "workspace/didChangeWatchedFiles").length,
      ).toBe(1);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fan-out 按服务器注册的 watchPatterns 过滤", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    // 服务器只注册 *.ts pattern
    const spy = spyAdapter("a", dir, {
      env: { MOCK_REGISTER_WATCHERS: "**/*.ts" },
      extensions: [],
    });
    const service = createLspService([spy.adapter], join(dir, "no-global.json"));
    try {
      await service.touchFile(file, dir);
      await vi.waitFor(() => expect(fakes.length).toBe(1));

      // 等注册生效（fail-open 期间 pattern 不匹配的事件也会被转发，见 WatchKind 用例）
      await vi.waitFor(
        async () => {
          const probe = spy.notifications.length;
          fakes[0].emit([{ path: join(dir, "y.nomatch"), type: "changed", isDirectory: false }]);
          await new Promise((resolve) => setTimeout(resolve, 400));
          expect(
            spy.notifications
              .slice(probe)
              .some((n) => n.method === "workspace/didChangeWatchedFiles"),
          ).toBe(false);
        },
        { timeout: 10_000 },
      );

      const before = spy.notifications.length;

      // pattern 不匹配（.py），不转发
      fakes[0].emit([{ path: join(dir, "x.py"), type: "changed", isDirectory: false }]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(
        spy.notifications.slice(before).some((n) => n.method === "workspace/didChangeWatchedFiles"),
      ).toBe(false);

      fakes[0].emit([{ path: join(dir, "x.ts"), type: "changed", isDirectory: false }]);
      await vi.waitFor(() => {
        expect(
          spy.notifications
            .slice(before)
            .some((n) => n.method === "workspace/didChangeWatchedFiles"),
        ).toBe(true);
      });
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fan-out 按注册的 WatchKind 位过滤事件类型", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.ts");
    await writeFile(file, "const x = 1;\n");
    const fakes = installFakeWatcher();
    // 服务器注册 *.ts 且只要 change 事件（kind 2）；驻留 x.py 避免 x.ts 被排除出 watchedFiles
    const spy = spyAdapter("a", dir, {
      env: { MOCK_REGISTER_WATCHERS: "**/*.ts:2" },
      extensions: [],
    });
    const service = createLspService([spy.adapter], join(dir, "no-global.json"));
    try {
      await service.touchFile(join(dir, "x.py"), dir);
      await vi.waitFor(() => expect(fakes.length).toBe(1));

      // 等注册生效：fail-open 期间（注册请求尚未被 client 处理）pattern 不匹配的
      // 事件也会被转发，注册生效后才会被过滤
      await vi.waitFor(
        async () => {
          const probe = spy.notifications.length;
          fakes[0].emit([{ path: join(dir, "y.nomatch"), type: "changed", isDirectory: false }]);
          await new Promise((resolve) => setTimeout(resolve, 400));
          expect(
            spy.notifications
              .slice(probe)
              .some((n) => n.method === "workspace/didChangeWatchedFiles"),
          ).toBe(false);
        },
        { timeout: 10_000 },
      );

      const before = spy.notifications.length;

      // created / deleted 不在注册的 kind 里，不转发
      fakes[0].emit([{ path: join(dir, "a.ts"), type: "created", isDirectory: false }]);
      fakes[0].emit([{ path: join(dir, "b.ts"), type: "deleted", isDirectory: false }]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(
        spy.notifications.slice(before).some((n) => n.method === "workspace/didChangeWatchedFiles"),
      ).toBe(false);

      // changed 在 kind 里，转发
      fakes[0].emit([{ path: file, type: "changed", isDirectory: false }]);
      await vi.waitFor(() => {
        expect(
          spy.notifications
            .slice(before)
            .some((n) => n.method === "workspace/didChangeWatchedFiles"),
        ).toBe(true);
      });
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lspDiagnosticsForFile：didOpen 后等待并报告诊断（read / edit / write 共用路径）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const fakes = installFakeWatcher();
    const spy = spyAdapter("a", dir);
    const service = createLspService([spy.adapter], join(dir, "no-global.json"));
    try {
      const report = await service.lspDiagnosticsForFile(file, dir);
      // read 与 edit / write 同一条驻留路径：先 didOpen 再取诊断
      expect(spy.notifications.some((n) => n.method === "textDocument/didOpen")).toBe(true);
      expect(report.text).toContain("mock error message");
      expect(report.errorCount).toBe(1);
      expect(report.warningCount).toBe(0);
      await service.shutdownAll();
      expect(fakes[0]?.stop).toHaveBeenCalledOnce();
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
