// 端到端回归测试：真实 typescript-language-server（tsserver）下，外部写入者（git pull / 并发 agent）
// 修正错误后，本 agent 后续 pull 诊断是否仍拿到旧结果。
// 需要 typescript-language-server 在 PATH；二进制缺失时整组跳过。
// 服务器定义写进临时项目的 .pi/lsp.json，不依赖全局 ~/.pi/agent/lsp.json。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, vi } from "vitest";

import claudeCodeFileTools from "../src/claude-code/files.js";
import { which } from "../src/lib/lsp/bin.js";
import { it, type TempDirs } from "./temp-dirs.js";

const hasTls = which("typescript-language-server") !== undefined;

interface RegisteredTool {
  name: string;
  description: string;
  parameters: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  execute: (...args: any[]) => Promise<any>;
}

// 配置隔离：settings 与全局 lsp.json 注入必然不存在的路径（缺失文件按未配置
// 处理），不读本机用户配置。
const ISOLATION = {
  settingsPath: join(tmpdir(), "cc-lsp-e2e-tsls-settings-does-not-exist.json"),
  globalConfigPath: join(tmpdir(), "cc-lsp-e2e-tsls-lsp-does-not-exist.json"),
};

function loadFileTools(): {
  tools: Map<string, RegisteredTool>;
  emitSessionStart: (cwd: string) => Promise<void>;
} {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, ((...args: any[]) => unknown)[]>();
  claudeCodeFileTools(
    {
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
    } as never,
    ISOLATION,
  );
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

const SERVERS = {
  typescript: {
    include: ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    bin: "typescript-language-server",
    args: ["--stdio"],
    languageIdByExtension: {
      ".ts": "typescript",
      ".tsx": "typescriptreact",
      ".js": "javascript",
      ".jsx": "javascriptreact",
    },
    initializationOptions: {
      tsserver: { path: REPO_TSSERVER },
    },
  },
};

async function setupProject(tempDirs: TempDirs) {
  const directory = await tempDirs.create("cc-lsp-e2e-tsls-");
  // root marker + tsconfig，避免 tsserver 把临时目录之外的文件当项目根
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "e2e" }));
  await writeFile(join(directory, "pnpm-lock.yaml"), "");
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true }, include: ["*.ts"] }),
  );
  await mkdir(join(directory, ".pi"), { recursive: true });
  await writeFile(
    join(directory, ".pi", "lsp.json"),
    JSON.stringify({
      diagnosticsDocumentWaitTimeoutMs: "30s",
      servers: SERVERS,
    }),
  );
  return { directory };
}

describe.concurrent("cc Edit/Write + real typescript-language-server LSP", () => {
  it.runIf(hasTls)(
    "外部修正被依赖文件后，Edit 上层文件的诊断反映新磁盘状态",
    async ({ tempDirs }) => {
      const { directory } = await setupProject(tempDirs);
      const libPath = join(directory, "lib.ts");
      const mainPath = join(directory, "main.ts");
      await writeFile(
        libPath,
        'export function greet(name: string): string {\n  return "hi " + name;\n}\n',
      );
      await writeFile(mainPath, 'import { greet } from "./lib";\ngreet("world");\n');
      const { tools, emitSessionStart } = loadFileTools();
      await emitSessionStart(directory);
      const ctx = context(directory);

      // 建立 client 并驻留 main.ts（引入自身错误拿到基线诊断）
      await call(tools.get("Read")!, { file_path: mainPath }, ctx);
      // 基线断言用「语法错误」而不是 undefined_name：typescript-language-server 对一次
      // didOpen 分语法 / 语义两段推送，冷启动时语义阶段可能晚于等待窗口（CI 上实测会
      // 迟到），只有语法阶段的诊断一定在第一次推送里，断言它才不受服务器时序影响。
      const baseline = await call(
        tools.get("Edit")!,
        {
          file_path: mainPath,
          old_string: 'greet("world");',
          new_string: "greet(undefined_name);\nconst broken: = 1;",
        },
        ctx,
      );
      expect(baseline.content[0].text).toContain("LSP diagnostics detected in this file");
      expect(baseline.content[0].text).toMatch(/Type expected/);

      // 外部写入者（git pull / 对方 agent push）改写被依赖的 lib.ts：参数改为 number
      await writeFile(
        libPath,
        "export function greet(name: number): string {\n  return String(name);\n}\n",
      );
      // 等 watcher 去抖（300ms）+ fan-out + tsserver 刷新磁盘快照
      await new Promise((resolve) => setTimeout(resolve, 3_000));

      // 修复 main.ts 自身错误：诊断应反映 lib.ts 的新签名（string 不能赋给 number）
      // 若拿到旧结果（旧签名 string），此处将不会有任何诊断
      const fixed = await call(
        tools.get("Edit")!,
        {
          file_path: mainPath,
          old_string: "greet(undefined_name)",
          new_string: 'greet("world")',
        },
        ctx,
      );
      const text: string = fixed.content[0].text;
      expect(text).toContain("LSP diagnostics detected in this file");
      expect(text).toMatch(/not assignable|2345/);
      expect(text).not.toContain("undefined_name");
    },
    120_000,
  );

  it.runIf(hasTls)(
    "文件自身被外部改写修正（git pull 覆盖）后，后续 Write 不报旧错误",
    async ({ tempDirs }) => {
      const { directory } = await setupProject(tempDirs);
      const mainPath = join(directory, "main.ts");
      await writeFile(mainPath, 'const x: number = "not a number";\n');
      const { tools, emitSessionStart } = loadFileTools();
      await emitSessionStart(directory);
      const ctx = context(directory);

      // Edit 触碰文件使其驻留（磁盘本身就有类型错误，Edit 不改内容也行，用无操作替换）
      await call(tools.get("Read")!, { file_path: mainPath }, ctx);
      const broken = await call(
        tools.get("Edit")!,
        {
          file_path: mainPath,
          old_string: 'const x: number = "not a number";',
          new_string: 'const x: number = "still not a number";',
        },
        ctx,
      );
      expect(broken.content[0].text).toContain("LSP diagnostics detected in this file");

      await new Promise((resolve) => setTimeout(resolve, 2_000));

      // 外部写入者把错误修掉（git pull 覆盖磁盘）
      await writeFile(mainPath, "const x: number = 42;\n");
      // 等 watcher 去抖 + 驻留文档退场（didClose）+ didChangeWatchedFiles
      await new Promise((resolve) => setTimeout(resolve, 3_000));

      // pull 之后重新 Read（read-before-write 守卫 + 触发文件事件）
      await call(tools.get("Read")!, { file_path: mainPath }, ctx);

      // 磁盘已干净，再触发一次 Write（内容不变），不应再报旧错误
      const clean = await readFile(mainPath, "utf8");
      const recheck = await call(tools.get("Write")!, { file_path: mainPath, content: clean }, ctx);
      expect(recheck.content[0].text).not.toContain("LSP diagnostics detected");
    },
    120_000,
  );
});
