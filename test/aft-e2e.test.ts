/**
 * 真实 AFT 引擎 + 真实仓库的响应 schema 契约测试。
 *
 * 单元测试（`aft-structured.test.ts`）用 mock 响应固定已知形状；这里改用已安装的
 * `aft` 二进制在 CI clone 的真实仓库上实际执行 outline / zoom / callgraph，再用
 * `src/aft/schemas.ts` 复核原始响应。这样 AFT 升级后响应形状变化（字段改类型、
 * 新增字段被静默剥掉）会直接出现在 CI 里。
 *
 * 三个仓库由 CI 的 `aft-e2e` job clone 到 `$AFT_E2E_ROOT/<name>`（固定 commit）：
 * `magnet-uri`（JS）、`flood-client-py`（Python）、`tomlq`（Rust）。本地不设置
 * `AFT_E2E_ROOT` 时整组跳过，普通的 `pnpm test` 仍然离线、无需二进制。
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  type AftProjectTransport,
  type AftTransportPool,
  createAftTransportPool,
  findBinarySync,
  inlineUserConfigTier,
  type Logger,
  setActiveLogger,
} from "@cortexkit/aft-bridge";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ZodType } from "zod";

import {
  aftCallgraphStructuredSchema,
  aftOutlineStructuredSchema,
  aftZoomStructuredSchema,
} from "../src/aft/schemas.js";

const REPO_ROOT = process.env.AFT_E2E_ROOT;
const BINARY_PATH = findBinarySync();
const ENABLED = REPO_ROOT !== undefined && BINARY_PATH !== null;

/** callgraph 索引冷构建可能先返回 building；与扩展侧的重试预算保持一致。 */
const CALLGRAPH_BUILD_BUDGET_MS = 120_000;
const CALLGRAPH_RETRY_INTERVAL_MS = 1_000;
const TEST_TIMEOUT_MS = 180_000;

const logger: Logger = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

interface AftCase {
  label: string;
  command: "outline" | "zoom" | "callgraph";
  args: Record<string, unknown>;
  schema: ZodType;
  assert(value: Record<string, unknown>): void;
}

function expectText(value: Record<string, unknown>): void {
  expect(value.success).toBe(true);
  expect(typeof value.text).toBe("string");
  expect((value.text as string).trim()).not.toBe("");
}

function expectZoomContent(value: Record<string, unknown>): void {
  const targets = value.targets as { response?: Record<string, unknown> }[] | undefined;
  expect(targets?.length).toBeGreaterThan(0);
  expect(typeof targets?.[0]?.response?.content).toBe("string");
  expect((targets?.[0]?.response?.content as string).trim()).not.toBe("");
}

const REPOS: { name: string; cases: AftCase[] }[] = [
  {
    name: "magnet-uri",
    cases: [
      {
        label: "outline 单文件",
        command: "outline",
        args: { target: "index.js" },
        schema: aftOutlineStructuredSchema,
        assert: expectText,
      },
      {
        label: "outline 目录 files 模式",
        command: "outline",
        args: { target: ".", files: true },
        schema: aftOutlineStructuredSchema,
        assert(value) {
          expect(value.success).toBe(true);
          expect((value.files as unknown[] | undefined)?.length).toBeGreaterThan(0);
        },
      },
      {
        label: "zoom 符号源码",
        command: "zoom",
        args: { filePath: "index.js", symbols: "magnetURIDecode" },
        schema: aftZoomStructuredSchema,
        assert: expectZoomContent,
      },
      {
        label: "zoom callgraph 注解",
        command: "zoom",
        args: { filePath: "index.js", symbols: "magnetURIDecode", callgraph: true },
        schema: aftZoomStructuredSchema,
        assert(value) {
          expectZoomContent(value);
          const response = (value.targets as { response?: Record<string, unknown> }[])[0]?.response;
          expect(response?.annotations).toBeTypeOf("object");
        },
      },
      {
        label: "callgraph callers",
        command: "callgraph",
        args: {
          op: "callers",
          path: "index.js",
          symbol: "magnetURIDecode",
          includeTests: true,
        },
        schema: aftCallgraphStructuredSchema,
        assert(value) {
          expectText(value);
          expect((value.callers as unknown[] | undefined)?.length).toBeGreaterThan(0);
        },
      },
      {
        label: "callgraph call_tree",
        command: "callgraph",
        args: { op: "call_tree", path: "index.js", symbol: "magnetURIDecode" },
        schema: aftCallgraphStructuredSchema,
        assert(value) {
          expectText(value);
          expect(value.resolved).toBe(true);
          expect((value.children as unknown[] | undefined)?.length).toBeGreaterThan(0);
        },
      },
    ],
  },
  {
    name: "flood-client-py",
    cases: [
      {
        label: "outline 单文件",
        command: "outline",
        args: { target: "flood_client/api.py" },
        schema: aftOutlineStructuredSchema,
        assert: expectText,
      },
      {
        label: "zoom 类源码",
        command: "zoom",
        args: { filePath: "flood_client/api.py", symbols: "Client" },
        schema: aftZoomStructuredSchema,
        assert: expectZoomContent,
      },
      {
        label: "callgraph callers",
        command: "callgraph",
        args: { op: "callers", path: "flood_client/api.py", symbol: "_request" },
        schema: aftCallgraphStructuredSchema,
        assert(value) {
          expectText(value);
          expect((value.callers as unknown[] | undefined)?.length).toBeGreaterThan(0);
        },
      },
    ],
  },
  {
    name: "tomlq",
    cases: [
      {
        label: "outline 单文件",
        command: "outline",
        args: { target: "src/lib.rs" },
        schema: aftOutlineStructuredSchema,
        assert: expectText,
      },
      {
        label: "zoom 符号源码",
        command: "zoom",
        args: { filePath: "src/lib.rs", symbols: "extract_pattern" },
        schema: aftZoomStructuredSchema,
        assert: expectZoomContent,
      },
      {
        label: "callgraph callers",
        command: "callgraph",
        args: { op: "callers", path: "src/lib.rs", symbol: "extract_pattern" },
        schema: aftCallgraphStructuredSchema,
        assert(value) {
          expectText(value);
          expect((value.callers as unknown[] | undefined)?.length).toBeGreaterThan(0);
        },
      },
      {
        label: "callgraph trace_to",
        command: "callgraph",
        args: { op: "trace_to", path: "src/lib.rs", symbol: "extract_pattern" },
        schema: aftCallgraphStructuredSchema,
        assert(value) {
          expectText(value);
          expect((value.paths as unknown[] | undefined)?.length).toBeGreaterThan(0);
        },
      },
    ],
  },
];

/** 与 `aftPayloadValue` 相同：去掉传输层 id，补上渲染文本。 */
function payload(raw: Record<string, unknown>): Record<string, unknown> {
  const value: Record<string, unknown> = {
    ...raw,
    text: typeof raw.text === "string" ? raw.text : "",
  };
  delete value.id;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 原始响应里有、schema 解析后消失的字段路径。引擎新增字段时这里会报出来，
 * 提示把它声明进 schema（或确认确实需要剥掉）。
 */
function droppedFields(raw: unknown, parsed: unknown, path = ""): string[] {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    return raw.flatMap((value, index) =>
      index < parsed.length ? droppedFields(value, parsed[index], `${path}[${index}]`) : [],
    );
  }
  if (!isRecord(raw) || !isRecord(parsed)) {
    return [];
  }
  const dropped: string[] = [];
  for (const [key, child] of Object.entries(raw)) {
    const childPath = path === "" ? key : `${path}.${key}`;
    if (key in parsed) {
      dropped.push(...droppedFields(child, parsed[key], childPath));
    } else {
      dropped.push(childPath);
    }
  }
  return dropped;
}

async function callAft(
  bridge: AftProjectTransport,
  command: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + CALLGRAPH_BUILD_BUDGET_MS;
  for (;;) {
    const response = await bridge.toolCall("aft-e2e", command, args);
    if (response.code !== "callgraph_building" || Date.now() >= deadline) {
      return response;
    }
    await sleep(CALLGRAPH_RETRY_INTERVAL_MS);
  }
}

describe.skipIf(!ENABLED)("aft e2e schema contract", () => {
  let home: string | undefined;
  let pool: AftTransportPool | undefined;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "aft-e2e-"));
    const storage = join(home, "storage");
    await mkdir(storage, { recursive: true });
    setActiveLogger(logger);
    pool = await createAftTransportPool({
      harness: "pi",
      binaryPath: BINARY_PATH!,
      poolOptions: {
        logger,
        childEnv: {
          HOME: home,
          XDG_DATA_HOME: join(home, "data"),
          XDG_CACHE_HOME: join(home, "cache"),
          AFT_CALLGRAPH_BUILD_WAIT_MS: "30000",
          AFT_WAIT_FOR_SEMANTIC_READY: "0",
        },
      },
      configOverrides: {
        storage_dir: storage,
        cortexkit_user_config_path: join(home, "aft.jsonc"),
        config: [inlineUserConfigTier({ indexes: { semantic: false } }, "aft-e2e")],
      },
    });
    pool.setConfigureOverride("harness", "pi");
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await pool?.shutdown().catch(() => {});
    if (home === undefined) {
      return;
    }
    // shutdown 后 aft 侧可能仍有后台任务在写缓存（LSP 包安装），rm 与其竞态会抛
    // ENOTEMPTY（force 只吞 ENOENT），重试几轮等写入结束。
    for (let attempt = 0; ; attempt++) {
      try {
        await rm(home, { recursive: true, force: true });
        return;
      } catch (error) {
        if (attempt >= 4 || (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") {
          throw error;
        }
        await sleep(500);
      }
    }
  }, TEST_TIMEOUT_MS);

  for (const repo of REPOS) {
    const repoDir = REPO_ROOT === undefined ? undefined : join(REPO_ROOT, repo.name);
    describe.skipIf(repoDir === undefined || !existsSync(repoDir))(repo.name, () => {
      for (const testCase of repo.cases) {
        it(
          testCase.label,
          async () => {
            if (pool === undefined || repoDir === undefined) {
              throw new Error("aft e2e pool is not initialized");
            }
            const raw = await callAft(pool.getBridge(repoDir), testCase.command, testCase.args);
            const value = payload(raw);
            const parsed = testCase.schema.parse(value) as Record<string, unknown>;
            testCase.assert(parsed);
            const dropped = droppedFields(value, parsed);
            if (dropped.length > 0) {
              throw new Error(`schema 未声明引擎返回的字段：${dropped.join(", ")}`);
            }
          },
          TEST_TIMEOUT_MS,
        );
      }
    });
  }
});
