// 端到端回归测试：真实 typescript-language-server（tsserver）下的只读 LSP 符号查询工具
// （lsp-find-definition / lsp-find-reference / lsp-inspect）。
// 工具壳由 claude-code / opencode 两个入口共享注册，对两个入口跑同一组场景。
// 项目结构来自 test/fixtures/lsp-project（拷贝到临时目录后运行），
// 需要 typescript-language-server 在 PATH；二进制缺失时整组跳过。
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import claudeCodeFileTools from "../src/claude-code/files.js";
import { which } from "../src/lib/lsp/bin.js";
import opencodeFileTools from "../src/opencode/files.js";

const hasTls = which("typescript-language-server") !== undefined;
const FIXTURE_PROJECT = new URL("fixtures/lsp-project", import.meta.url);

interface RegisteredTool {
  name: string;
  execute: (...args: any[]) => Promise<any>;
}

type ToolsetLoader = (pi: ExtensionAPI) => void;

function loadFileTools(loader: ToolsetLoader): {
  tools: Map<string, RegisteredTool>;
  emitSessionStart: (cwd: string) => Promise<void>;
} {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, ((...args: any[]) => unknown)[]>();
  loader({
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    on(event: string, handler: (...args: any[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    exec: vi.fn(),
  } as never);
  return { tools, emitSessionStart: (cwd: string) => emitSessionStart(handlers, cwd) };
}

/** 触发 session_start（pi 会 await 该事件）：加载并校验 lsp.json，注册 LSP 工具。 */
async function emitSessionStart(
  handlers: Map<string, ((...args: any[]) => unknown)[]>,
  cwd: string,
): Promise<void> {
  for (const handler of handlers.get("session_start") ?? []) {
    await handler(
      { type: "session_start", reason: "startup" },
      {
        cwd,
        ui: {
          notify: vi.fn(),
          setStatus: vi.fn(),
          theme: { fg: (_k: string, text: string) => text },
        },
        sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
      },
    );
  }
}

// 配置隔离：settings 与全局 lsp.json 注入必然不存在的路径（缺失文件按未配置
// 处理），不读本机用户配置。
const ISOLATION = {
  settingsPath: join(tmpdir(), "cc-lsp-e2e-inspect-settings-does-not-exist.json"),
  globalConfigPath: join(tmpdir(), "cc-lsp-e2e-inspect-lsp-does-not-exist.json"),
};

const ENTRIES: Record<string, ToolsetLoader> = {
  "claude-code": (pi) => claudeCodeFileTools(pi, ISOLATION),
  opencode: (pi) => opencodeFileTools(pi, ISOLATION),
};

function context(cwd: string) {
  return {
    cwd,
    hasUI: true,
    ui: {
      setWidget: vi.fn(),
      select: vi.fn(),
      input: vi.fn(),
      notify: vi.fn(),
    },
  };
}

async function call(
  tool: RegisteredTool,
  params: Record<string, unknown>,
  ctx: ReturnType<typeof context>,
) {
  return tool.execute("call-id", params, undefined, undefined, ctx);
}

// typescript-language-server 不内置 TS：直接用仓库的 tsserver.js 实体
//（typescript 依赖是 @typescript/typescript6 alias，实体在 .pnpm）作 tsserver.path。
const REPO_TSSERVER = fileURLToPath(
  new URL(
    "../node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/lib/tsserver.js",
    import.meta.url,
  ),
);

async function setupProject(): Promise<{ directory: string; cleanup: () => Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), "lsp-inspect-e2e-"));
  await cp(FIXTURE_PROJECT, directory, { recursive: true });
  // fixture 的 lsp.json 是静态文件：cp 后在临时副本注入仓库 tsserver.path
  const lspConfigPath = join(directory, ".pi", "lsp.json");
  const lspConfig = JSON.parse(await readFile(lspConfigPath, "utf8")) as {
    servers: Record<string, { initializationOptions?: Record<string, unknown> }>;
  };
  lspConfig.servers.typescript.initializationOptions = { tsserver: { path: REPO_TSSERVER } };
  await writeFile(lspConfigPath, JSON.stringify(lspConfig, null, 2));
  return {
    directory,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

/**
 * 只读查询没有 rename 那样的收敛校验：typescript-language-server 索引未加载完时会给出过时结果
 * （definition 停在 import 处、references 漏掉未入索引的文件）。轮询重试到
 * 出现跨文件结果，模拟用户看到旧结果后重试的行为。
 */
async function retryUntil(
  run: () => Promise<{ content: { text: string }[] }>,
  until: (text: string) => boolean,
): Promise<string> {
  const timeoutMs = 30_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await run();
    const text: string = result.content[0].text;
    if (until(text) || Date.now() >= deadline) {
      return text;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

describe.concurrent.each(Object.entries(ENTRIES))(
  "lsp-inspect tools + real typescript-language-server (%s)",
  (_name, loader) => {
    it.runIf(hasTls)(
      "lsp-find-definition：从 import 处定位到定义行并附行片段",
      async () => {
        const { directory, cleanup } = await setupProject();
        try {
          const libPath = join(directory, "lib.ts");
          const mainPath = join(directory, "main.ts");
          const { tools, emitSessionStart } = loadFileTools(loader);
          await emitSessionStart(directory);
          const ctx = context(directory);

          const text = await retryUntil(
            () =>
              call(
                tools.get("lsp-find-definition")!,
                { file_path: mainPath, line: 1, symbol: "greet" },
                ctx,
              ),
            (text) => text.includes(`${libPath}:1:`),
          );
          expect(text).toContain("export function greet");
        } finally {
          await cleanup();
        }
      },
      120_000,
    );

    it.runIf(hasTls)(
      "lsp-find-reference：跨文件引用按文件分组并含声明处",
      async () => {
        const { directory, cleanup } = await setupProject();
        try {
          const libPath = join(directory, "lib.ts");
          const mainPath = join(directory, "main.ts");
          const { tools, emitSessionStart } = loadFileTools(loader);
          await emitSessionStart(directory);
          const ctx = context(directory);

          // 声明处 + main.ts 的 import 与调用 = 3 处；轮询到 main.ts 入索引
          const text = await retryUntil(
            () =>
              call(
                tools.get("lsp-find-reference")!,
                { file_path: libPath, line: 1, symbol: "greet" },
                ctx,
              ),
            (text) => text.includes("2 file(s)"),
          );
          expect(text).toContain("3 reference(s) in 2 file(s)");
          expect(text).toContain(libPath);
          expect(text).toContain(mainPath);
          // 只读：文件未被修改
          expect(await readFile(mainPath, "utf8")).toContain("greet");
        } finally {
          await cleanup();
        }
      },
      120_000,
    );

    it.runIf(hasTls)(
      "lsp-inspect：hover 返回类型签名",
      async () => {
        const { directory, cleanup } = await setupProject();
        try {
          const libPath = join(directory, "lib.ts");
          const { tools, emitSessionStart } = loadFileTools(loader);
          await emitSessionStart(directory);
          const ctx = context(directory);

          const result = await call(
            tools.get("lsp-inspect")!,
            { file_path: libPath, line: 1, symbol: "greet" },
            ctx,
          );

          const text: string = result.content[0].text;
          expect(text).toContain("greet");
          expect(text).toContain("name: string");
          // 结构化载荷：文本 + 回答的服务器 id（hover 的内容本身仍在文本里）
          expect(result.structuredResult).toEqual({
            ok: true,
            value: { text, serverID: "typescript" },
          });
        } finally {
          await cleanup();
        }
      },
      120_000,
    );

    it.runIf(hasTls)(
      "该行没有目标符号时报可定位错误；同名歧义报错后补 character 消歧",
      async () => {
        const { directory, cleanup } = await setupProject();
        try {
          const mainPath = join(directory, "amb.ts");
          const { tools, emitSessionStart } = loadFileTools(loader);
          await emitSessionStart(directory);
          const ctx = context(directory);

          await expect(
            call(
              tools.get("lsp-find-definition")!,
              { file_path: mainPath, line: 1, symbol: "nonexistent" },
              ctx,
            ),
          ).rejects.toThrow(/Symbol "nonexistent" not found on line 1/);

          // 行内 "item" 既是变量声明又是对象属性，两个不同的符号 → 歧义报错
          await expect(
            call(
              tools.get("lsp-find-definition")!,
              { file_path: mainPath, line: 1, symbol: "item" },
              ctx,
            ),
          ).rejects.toThrow(/Ambiguous symbol[\s\S]*column 7[\s\S]*column 16/);

          // 补 character（1-based 第 16 列是对象属性 item）后正常返回且文件未被修改
          const result = await call(
            tools.get("lsp-find-definition")!,
            { file_path: mainPath, line: 1, symbol: "item", character: 16 },
            ctx,
          );
          expect(result.content[0].text).toContain(`${mainPath}:1:`);
          // 载荷里的位置是 1-based，与文本里的 path:line:col 同一套口径
          expect(result.structuredResult).toEqual({
            ok: true,
            value: {
              text: result.content[0].text,
              serverID: "typescript",
              locations: [{ path: mainPath, line: 1, character: 16 }],
            },
          });
          expect(await readFile(mainPath, "utf8")).toBe("const item = { item: 1 };\n");
        } finally {
          await cleanup();
        }
      },
      120_000,
    );
  },
);
