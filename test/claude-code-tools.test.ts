import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Bash 输出运行时落盘到 agent-dir/tmp：测试环境指向可写的临时目录
beforeAll(() => {
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "cc-tools-agent-dir-"));
});

const sleep = () => new Promise((resolve) => setTimeout(resolve, 50));

import {
  BashInterruptedError,
  type BwrapRuntime,
  createBwrapRuntime,
} from "../src/bwrap/runtime.js";
import { didYouMean, findSimilarFile, suggestPathUnderCwd } from "../src/claude-code/common.js";
import { applyExactEdit } from "../src/claude-code/edit-match.js";
import claudeCodeFileTools, {
  createClaudeCodeFileTools,
  formatReadOutput,
} from "../src/claude-code/files.js";
import claudeCodeGlobTool, { globFiles } from "../src/claude-code/glob.js";
import claudeCodeGrepTool, {
  sortFilesByMtime,
  summarizeCountOutput,
} from "../src/claude-code/grep.js";
import claudeCodeTools from "../src/claude-code/index.js";
import { buildGrepArguments, pageGrepOutput } from "../src/claude-code/search.js";
import { registerShellTools } from "../src/claude-code/shell.js";
import { deserializeReads } from "../src/lib/file-reads.js";
import { createToolBus } from "../src/lib/tool-bus.js";

/** 加载按路径独立加载的模块入口（spawn-agent -e 加载同一形态），并触发 session_start。 */
function loadStandaloneEntry(factory: (pi: never) => void): {
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, ((...args: any[]) => unknown)[]>;
} {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, ((...args: any[]) => unknown)[]>();
  factory({
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    on(event: string, handler: (...args: any[]) => unknown) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    appendEntry: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
    exec: vi.fn(),
  } as never);
  emitSessionStartSync(handlers);
  return { tools, handlers };
}

interface RegisteredTool {
  name: string;
  description: string;
  parameters: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  execute: (...args: any[]) => Promise<any>;
}

function loadTools(): Map<string, RegisteredTool> {
  // 工具在 session_start 里注册（禁用规则可以带 models，那时才知道模型）
  const { tools, handlers } = loadToolsWithHandlers();
  emitSessionStartSync(handlers);
  return tools;
}

/** 同 loadTools，额外捕获事件 handler（如 session_start）供测试触发。 */
function loadToolsWithHandlers(): {
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, ((...args: any[]) => unknown)[]>;
} {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, ((...args: any[]) => unknown)[]>();
  claudeCodeTools({
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    getFlag: vi.fn(),
    on: (event: string, handler: (...args: any[]) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
    exec: vi.fn(),
  } as never);
  return { tools, handlers };
}

/** 只装 files.ts 的工具与事件 handler；globalConfigPath 指向临时配置以隔离真实全局 lsp.json。 */
function loadFileToolsWithConfig(globalConfigPath: string): {
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, ((...args: any[]) => unknown)[]>;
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
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      appendEntry: vi.fn(),
      events: { emit: vi.fn(), on: vi.fn() },
      exec: vi.fn(),
    } as never,
    { globalConfigPath },
  );
  return { tools, handlers };
}

/** 直接建工具集并注册：默认导出会从 settings.json 读开关，不适合逐个用例覆盖。 */
function loadFileToolsWithoutReadTracking(): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const pi = {
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    on: vi.fn(),
    appendEntry: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
    exec: vi.fn(),
  } as never;
  createClaudeCodeFileTools(pi, {
    readTracking: false,
    globalConfigPath: join(process.env.PI_CODING_AGENT_DIR ?? tmpdir(), "lsp.json"),
  }).register(createToolBus(pi));
  return tools;
}

function sessionStartCtx(ctx: Record<string, unknown>): Record<string, unknown> {
  return {
    cwd: process.cwd(),
    hasUI: true,
    sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
    ...ctx,
    // ui 浅合并默认值：bwrap / lsp 的装配 handler 依赖 setStatus 与 theme.fg
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      theme: { fg: (_k: string, text: string) => text },
      ...(ctx.ui as Record<string, unknown> | undefined),
    },
  };
}

/** 依次触发 session_start handlers（manager 装配 + reads 恢复 + bwrap 装配等）。 */
async function emitSessionStart(
  handlers: Map<string, ((...args: any[]) => unknown)[]>,
  ctx: Record<string, unknown>,
): Promise<void> {
  const fullCtx = sessionStartCtx(ctx);
  for (const handler of handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, fullCtx);
  }
}

/**
 * 同步触发 session_start。工具注册本身是同步的，只有 LSP 装配是异步的；
 * 只关心「工具是否注册」的用例用这个，避免把测试改成 async。
 */
function emitSessionStartSync(handlers: Map<string, ((...args: any[]) => unknown)[]>): void {
  const fullCtx = sessionStartCtx({});
  for (const handler of handlers.get("session_start") ?? []) {
    void handler({ type: "session_start", reason: "startup" }, fullCtx);
  }
}

/** 用注入的 runtime 单独注册 Bash 工具，测试可预置沙箱模式。 */
function loadBashTool(runtime: BwrapRuntime): RegisteredTool {
  const tools = new Map<string, RegisteredTool>();
  const pi = {
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    on: vi.fn(),
    appendEntry: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
    exec: vi.fn(),
  } as never;
  // 不触发 session_start：runtime.setup 的 session_start handler 会把沙箱模式
  // 同步回配置值，抹掉用例预置的模式。
  registerShellTools(createToolBus(pi), pi, runtime);
  return tools.get("Bash")!;
}

function context(cwd: string, overrides: Record<string, unknown> = {}) {
  return {
    cwd,
    hasUI: true,
    ui: {
      setWidget: vi.fn(),
      select: vi.fn(),
      input: vi.fn(),
    },
    sessionManager: { getSessionId: () => "test-session" },
    ...overrides,
  };
}

async function call(
  tool: RegisteredTool,
  params: Record<string, unknown>,
  ctx: ReturnType<typeof context>,
  signal?: AbortSignal,
) {
  return tool.execute("call-id", params, signal, undefined, ctx);
}

describe("Claude Code tool registration", () => {
  it("registers the supported synchronous tool set", () => {
    expect([...loadTools().keys()]).toEqual([
      "Read",
      "Edit",
      "Write",
      "Glob",
      "Grep",
      "Bash",
      "TodoWrite",
      "AskUserQuestion",
    ]);
  });

  it("registers LSP tools only after session_start with a configured lsp.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-tools-lsp-"));
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(
      join(dir, ".pi", "lsp.json"),
      JSON.stringify({
        servers: { mock: { include: ["**/*"], bin: "definitely-not-a-real-bin" } },
      }),
    );
    const { tools, handlers } = loadToolsWithHandlers();
    expect(tools.has("lsp-rename")).toBe(false);
    expect(tools.has("lsp-inspect")).toBe(false);

    await emitSessionStart(handlers, {
      cwd: dir,
      ui: {
        notify: vi.fn(),
        setStatus: vi.fn(),
        theme: { fg: (_k: string, text: string) => text },
      },
      sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
    });

    expect(tools.has("lsp-rename")).toBe(true);
    expect(tools.has("lsp-find-definition")).toBe(true);
    expect(tools.has("lsp-find-reference")).toBe(true);
    expect(tools.has("lsp-inspect")).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps LSP tools unregistered when lsp.json validation fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-tools-lsp-bad-"));
    await mkdir(join(dir, ".pi"), { recursive: true });
    await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({ enabled: ["nope"] }));
    const { tools, handlers } = loadToolsWithHandlers();
    const notify = vi.fn();

    await emitSessionStart(handlers, {
      cwd: dir,
      ui: { notify },
      sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
    });

    expect(notify).toHaveBeenCalledWith(expect.stringContaining("nope"), "error");
    expect(tools.has("lsp-rename")).toBe(false);
    expect(tools.has("lsp-inspect")).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it("uses Claude Code snake_case schemas", () => {
    const tools = loadTools();
    expect(Object.keys(tools.get("Read")!.parameters.properties!)).toEqual([
      "file_path",
      "offset",
      "limit",
      "pages",
    ]);
    expect(tools.get("Read")!.parameters.required).toEqual(["file_path"]);
    expect(Object.keys(tools.get("Edit")!.parameters.properties!)).toEqual([
      "file_path",
      "old_string",
      "new_string",
      "replace_all",
    ]);
    expect(tools.get("Edit")!.parameters.required).toEqual([
      "file_path",
      "old_string",
      "new_string",
    ]);
  });

  it("does not expose background Bash parameters or task tools", () => {
    const tools = loadTools();
    expect(Object.keys(tools.get("Bash")!.parameters.properties!)).toEqual([
      "command",
      "timeout",
      "description",
      "workdir",
      "dangerouslyDisableSandbox",
    ]);
    expect(tools.has("TaskOutput")).toBe(false);
    expect(tools.has("TaskStop")).toBe(false);
  });
});

describe("Read, Edit, and Write", () => {
  it("formats Read output with colon-prefixed line numbers and no partial notice", () => {
    expect(formatReadOutput("one\ntwo\nthree\n", 2, 1)).toEqual({
      text: "2: two",
      totalLines: 4,
    });
    // limit 未指定时读取全部
    expect(formatReadOutput("one\ntwo\nthree\n", 2)).toEqual({
      text: "2: two\n3: three\n4: ",
      totalLines: 4,
    });
  });

  it("matches Claude Code line handling: BOM, CRLF, trailing empty line", () => {
    // 尾随换行产生一个尾随空行（totalLines 比编辑器行数多 1）
    expect(formatReadOutput("one\ntwo\n")).toEqual({
      text: "1: one\n2: two\n3: ",
      totalLines: 3,
    });
    // 无尾随换行同样补一个尾随空行（对齐 readFileInRange 的尾部 fragment）
    expect(formatReadOutput("one\ntwo")).toEqual({
      text: "1: one\n2: two\n3: ",
      totalLines: 3,
    });
    // CRLF 剥离 \r
    expect(formatReadOutput("one\r\ntwo\r\n")).toEqual({
      text: "1: one\n2: two\n3: ",
      totalLines: 3,
    });
    // UTF-8 BOM 剥离
    expect(formatReadOutput("\uFEFFone\ntwo\n")).toEqual({
      text: "1: one\n2: two\n3: ",
      totalLines: 3,
    });
  });

  it("keeps tab indentation distinct from the line number prefix (Go)", () => {
    const go = "package main\n\nfunc main() {\n\tprintln(1)\n}\n";
    expect(formatReadOutput(go)).toEqual({
      text: "1: package main\n2: \n3: func main() {\n4: \tprintln(1)\n5: }\n6: ",
      totalLines: 6,
    });
  });

  it("uses Claude Code warning wording for empty and out-of-range reads", () => {
    expect(formatReadOutput("")).toEqual({
      text: "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
      totalLines: 0,
    });
    expect(formatReadOutput("one\n", 5, 1)).toEqual({
      text: "<system-reminder>Warning: the file exists but is shorter than the provided offset (5). The file has 2 lines.</system-reminder>",
      totalLines: 2,
    });
  });

  it("reads from the end of the file with a negative offset (tail -n semantics)", () => {
    // offset=-1 等价 tail -n 1：只取最后一个真实行，不含尾随幻影空行
    expect(formatReadOutput("one\ntwo\nthree\n", -1)).toEqual({
      text: "3: three",
      totalLines: 4,
    });
    // offset=-2 等价 tail -n 2，行号仍为绝对行号
    expect(formatReadOutput("one\ntwo\nthree\n", -2)).toEqual({
      text: "2: two\n3: three",
      totalLines: 4,
    });
    // 负 offset + limit：取末尾窗口的前 limit 行
    expect(formatReadOutput("one\ntwo\nthree\n", -2, 1)).toEqual({
      text: "2: two",
      totalLines: 4,
    });
    // offset=-3 恰好取满全部真实行
    expect(formatReadOutput("one\ntwo\nthree\n", -3)).toEqual({
      text: "1: one\n2: two\n3: three",
      totalLines: 4,
    });
    // 负 offset 超出文件长度时钳到文件开头（与 tail 一致，不告警）
    expect(formatReadOutput("one\ntwo\nthree\n", -100)).toEqual({
      text: "1: one\n2: two\n3: three",
      totalLines: 4,
    });
    // 无尾随换行的文件同样按真实行倒数
    expect(formatReadOutput("one\ntwo\nthree", -1)).toEqual({
      text: "3: three",
      totalLines: 4,
    });
    // 只含一个换行的文件：倒数到的唯一真实行是空行
    expect(formatReadOutput("\n", -1)).toEqual({
      text: "1: ",
      totalLines: 2,
    });
  });

  it("keeps the last real line reachable with offset=-1 (no phantom trailing line)", () => {
    // 回归：倒数窗口曾把 splitFileLines 补出的尾随幻影空行也算作一行，
    // offset=-1 只读到那个空行、offset=-N 少读一行真实内容。
    expect(formatReadOutput("one\ntwo\nthree\n", -1).text).toBe("3: three");
    expect(formatReadOutput("only\n", -1).text).toBe("1: only");
  });

  it("performs only exact replacements and enforces uniqueness", () => {
    expect(applyExactEdit("a b a", "b", "B", false)).toBe("a B a");
    expect(() => applyExactEdit("a b a", "a", "A", false)).toThrow(/2 matches/);
    expect(applyExactEdit("a b a", "a", "A", true)).toBe("A b A");
    expect(() => applyExactEdit("hello", " hello", "x", false)).toThrow(
      /String to replace not found in file\.\nString: {2}hello/,
    );
  });

  it("restores the original CRLF line endings after matching on LF", () => {
    expect(applyExactEdit("a\r\nb\r\n", "b", "B", false)).toBe("a\r\nB\r\n");
  });

  it("deletes the following newline together with the removed line", () => {
    expect(applyExactEdit("keep\ndrop\nkeep2\n", "drop", "", false)).toBe("keep\nkeep2\n");
  });

  it("matches an LF old_string inside a CRLF file", () => {
    expect(applyExactEdit("a\r\nb\r\n", "a\nb", "x", false)).toBe("x\r\n");
  });

  it("requires a complete Read before Edit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-files-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "hello world\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);

    await expect(
      call(
        tools.get("Edit")!,
        { file_path: filePath, old_string: "world", new_string: "there" },
        ctx,
      ),
    ).rejects.toThrow(/not been read/);

    const readResult = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    expect(readResult.details).toMatchObject({ pendant: { subtitle: "./note.txt" } });
    const editResult = await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "world", new_string: "there" },
      ctx,
    );
    expect(editResult.details).toMatchObject({ pendant: { subtitle: "./note.txt" } });
    expect(await readFile(filePath, "utf8")).toBe("hello there\n");
  });

  it("skips read-before-write tracking when fileIoReadTracking is off", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-no-reads-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "hello world\n", "utf8");
    const tools = loadFileToolsWithoutReadTracking();
    const ctx = context(directory);

    const editResult = await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "world", new_string: "there" },
      ctx,
    );
    expect(editResult.details.reads).toBeUndefined();
    expect(await readFile(filePath, "utf8")).toBe("hello there\n");

    const writeResult = await call(
      tools.get("Write")!,
      { file_path: filePath, content: "no reads\n" },
      ctx,
    );
    expect(writeResult.details.reads).toBeUndefined();
    expect(await readFile(filePath, "utf8")).toBe("no reads\n");

    const readResult = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    expect(readResult.details.reads).toBeUndefined();
  });

  it("accepts paths relative to the working directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-relpath-"));
    await writeFile(join(directory, "note.txt"), "hello world\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);

    const readResult = await call(tools.get("Read")!, { file_path: "note.txt" }, ctx);
    expect(readResult.content[0].text).toContain("1: hello world");
    await call(
      tools.get("Edit")!,
      { file_path: "note.txt", old_string: "world", new_string: "there" },
      ctx,
    );
    expect(await readFile(join(directory, "note.txt"), "utf8")).toBe("hello there\n");

    // 相对路径的 Write：新建文件 + 自动创建父目录
    await call(tools.get("Write")!, { file_path: join("sub", "new.txt"), content: "x\n" }, ctx);
    expect(await readFile(join(directory, "sub", "new.txt"), "utf8")).toBe("x\n");
  });

  it("allows Edit after a partial Read while still checking the file fingerprint", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-partial-"));
    const filePath = join(directory, "large.txt");
    await writeFile(filePath, "one\ntwo\nthree\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: filePath, offset: 2, limit: 1 }, ctx);
    await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "three", new_string: "THREE" },
      ctx,
    );
    expect(await readFile(filePath, "utf8")).toBe("one\ntwo\nTHREE\n");
  });

  it("reads the end of a file with a negative offset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-tail-"));
    const filePath = join(directory, "log.txt");
    await writeFile(filePath, "one\ntwo\nthree\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);

    // 最后一行读到的必须是真实内容（回归：曾只读到尾随幻影空行）
    const last = await call(tools.get("Read")!, { file_path: filePath, offset: -1 }, ctx);
    const lastText = last.content[0].text as string;
    expect(lastText).toContain("3: three");
    expect(lastText).not.toMatch(/^4: /m);
    expect(lastText).not.toContain("2: two");

    const lastTwo = await call(tools.get("Read")!, { file_path: filePath, offset: -2 }, ctx);
    const lastTwoText = lastTwo.content[0].text as string;
    expect(lastTwoText).toContain("2: two");
    expect(lastTwoText).toContain("3: three");
    expect(lastTwoText).not.toContain("1: one");
    expect(lastTwoText).not.toMatch(/^4: /m);
  });

  it("requires a new Read after an external file change", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-stale-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "first\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: filePath }, ctx);
    await writeFile(filePath, "externally changed and longer\n", "utf8");

    await expect(
      call(tools.get("Write")!, { file_path: filePath, content: "overwrite\n" }, ctx),
    ).rejects.toThrow(/modified since read/);
  });

  // Windows 上创建目录 symlink 需要特权/开发者模式，且 read state 的
  // realpath 语义一致性问题不在此平台验证：只跑 Unix。
  it.skipIf(process.platform === "win32")(
    "treats a symlinked path and its real path as the same file for read state",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "cc-symlink-"));
      const realDir = join(base, "real");
      await mkdir(realDir);
      const realFile = join(realDir, "note.txt");
      await writeFile(realFile, "hello world\n", "utf8");
      const linkDir = join(base, "link");
      await symlink(realDir, linkDir, "dir");
      const linkFile = join(linkDir, "note.txt");
      const tools = loadTools();
      const ctx = context(base);

      // 经 symlink 路径 Read，经真实路径 Edit 应视为同一文件（不报 not read yet）
      await call(tools.get("Read")!, { file_path: linkFile }, ctx);
      await call(
        tools.get("Edit")!,
        { file_path: realFile, old_string: "world", new_string: "there" },
        ctx,
      );
      expect(await readFile(realFile, "utf8")).toBe("hello there\n");
    },
  );

  it("allows Write to create a new file without a prior Read", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-write-"));
    const filePath = join(directory, "nested", "new.txt");
    const tools = loadTools();
    await call(tools.get("Write")!, { file_path: filePath, content: "new\n" }, context(directory));
    expect(await readFile(filePath, "utf8")).toBe("new\n");
  });

  it("distinguishes create vs update wording for Write", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-write-wording-"));
    const filePath = join(directory, "note.txt");
    const tools = loadTools();
    const ctx = context(directory);

    const created = await call(tools.get("Write")!, { file_path: filePath, content: "x\n" }, ctx);
    expect(created.content[0].text).toBe(`File created successfully at: ${filePath}`);

    const updated = await call(tools.get("Write")!, { file_path: filePath, content: "y\n" }, ctx);
    expect(updated.content[0].text).toBe(`The file ${filePath} has been updated successfully.`);
  });

  it("uses Claude Code wording for no-op, unmatched, and multi-match edits", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-wording-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "a b a\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: filePath }, ctx);

    await expect(
      call(
        tools.get("Edit")!,
        { file_path: filePath, old_string: "same", new_string: "same" },
        ctx,
      ),
    ).rejects.toThrow(/No changes to make: old_string and new_string are exactly the same\./);

    await expect(
      call(tools.get("Edit")!, { file_path: filePath, old_string: "nope", new_string: "x" }, ctx),
    ).rejects.toThrow(/String to replace not found in file\.\nString: nope/);

    await expect(
      call(tools.get("Edit")!, { file_path: filePath, old_string: "a", new_string: "x" }, ctx),
    ).rejects.toThrow(
      /Found 2 matches of the string to replace, but replace_all is false\. To replace all occurrences, set replace_all to true\. To replace only one occurrence, please provide more context to uniquely identify the instance\.\nString: a/,
    );
  });

  it("reports all-occurrence wording when replace_all is set", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-replace-all-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "a b a\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: filePath }, ctx);

    const result = await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "a", new_string: "x", replace_all: true },
      ctx,
    );
    expect(result.content[0].text).toBe(
      `The file ${filePath} has been updated. All occurrences were successfully replaced.`,
    );
    expect(await readFile(filePath, "utf8")).toBe("x b x\n");
  });

  it("deletes a whole line without leaving a blank line (Claude Code applyEditToFile semantics)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-delete-line-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "a\nb\nc\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: filePath }, ctx);

    // old_string 不带换行但文件里是 "b\n"：连换行一起删，不留空行
    await call(tools.get("Edit")!, { file_path: filePath, old_string: "b", new_string: "" }, ctx);
    expect(await readFile(filePath, "utf8")).toBe("a\nc\n");

    // old_string 本身带换行：直接删，不叠加行尾删除
    await call(tools.get("Edit")!, { file_path: filePath, old_string: "a\n", new_string: "" }, ctx);
    expect(await readFile(filePath, "utf8")).toBe("c\n");
  });

  it("keeps tabs on disk but renders leading tabs as spaces in the displayed patch", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-tab-display-"));
    const filePath = join(directory, "main.go");
    await writeFile(filePath, "package main\n\nfunc main() {\n\tprintln(1)\n}\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: filePath }, ctx);

    const result = await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "\tprintln(1)", new_string: "\tprintln(2)" },
      ctx,
    );
    // 写盘保留 tab 缩进
    expect(await readFile(filePath, "utf8")).toBe(
      "package main\n\nfunc main() {\n\tprintln(2)\n}\n",
    );
    // 显示的 patch/diff 里前导 tab 转成 2 空格
    expect(result.details.patch).toContain("  println(2)");
    expect(result.details.patch).not.toContain("\tprintln(2)");
    expect(result.details.diff).not.toContain("\tprintln(2)");
  });

  it("creates and fills files with an empty old_string edit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-create-"));
    const newFile = join(directory, "nested", "created.txt");
    const emptyFile = join(directory, "empty.txt");
    await writeFile(emptyFile, "", "utf8");
    const tools = loadTools();
    const ctx = context(directory);

    const created = await call(
      tools.get("Edit")!,
      { file_path: newFile, old_string: "", new_string: "content\n" },
      ctx,
    );
    expect(await readFile(newFile, "utf8")).toBe("content\n");
    expect(created.content[0].text).toBe(`The file ${newFile} has been updated successfully.`);

    // 已存在的空文件也算覆盖：未读时拒绝，读后可以填充
    await expect(
      call(
        tools.get("Edit")!,
        { file_path: emptyFile, old_string: "", new_string: "filled\n" },
        ctx,
      ),
    ).rejects.toThrow(/File has not been read yet/);
    await call(tools.get("Read")!, { file_path: emptyFile }, ctx);
    await call(
      tools.get("Edit")!,
      { file_path: emptyFile, old_string: "", new_string: "filled\n" },
      ctx,
    );
    expect(await readFile(emptyFile, "utf8")).toBe("filled\n");

    // 非空文件上用空 old_string 拒绝
    const nonEmpty = join(directory, "non-empty.txt");
    await writeFile(nonEmpty, "existing\n", "utf8");
    await expect(
      call(tools.get("Edit")!, { file_path: nonEmpty, old_string: "", new_string: "x" }, ctx),
    ).rejects.toThrow(/Cannot create new file - file already exists\./);
  });

  it("refuses Write after the read file was deleted", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-write-deleted-"));
    const file = join(directory, "deleted.txt");
    await writeFile(file, "old\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);

    await call(tools.get("Read")!, { file_path: file }, ctx);
    await rm(file);

    await expect(
      call(tools.get("Write")!, { file_path: file, content: "new\n" }, ctx),
    ).rejects.toThrow(/File has been modified since read/);
    await expect(readFile(file, "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("matches quotes exactly, without normalization or style rewriting", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-quotes-"));
    const filePath = join(directory, "quote.txt");
    await writeFile(filePath, "He said \u201Chello\u201D world\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: filePath }, ctx);

    // 直引号 old_string 不再被当作文件里花引号的等价物
    await expect(
      call(
        tools.get("Edit")!,
        { file_path: filePath, old_string: '"hello"', new_string: '"goodbye"' },
        ctx,
      ),
    ).rejects.toThrow(/String to replace not found in file\./);
    expect(await readFile(filePath, "utf8")).toBe("He said \u201Chello\u201D world\n");

    // 精确匹配花引号后正常替换，new_string 原样写入（不按文件风格改写引号）
    await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "\u201Chello\u201D", new_string: '"goodbye"' },
      ctx,
    );
    expect(await readFile(filePath, "utf8")).toBe('He said "goodbye" world\n');
  });

  it("matches old_string without CR in CRLF files and preserves line endings", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-crlf-"));
    const filePath = join(directory, "crlf.txt");
    await writeFile(filePath, "one\r\ntwo\r\nthree\r\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: filePath }, ctx);

    await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "two", new_string: "TWO" },
      ctx,
    );
    expect(await readFile(filePath, "utf8")).toBe("one\r\nTWO\r\nthree\r\n");
  });

  it("rejects editing Jupyter notebooks and reports missing files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-misc-"));
    const notebook = join(directory, "notebook.ipynb");
    await writeFile(notebook, "{}", "utf8");
    const tools = loadTools();
    const ctx = context(directory);
    await call(tools.get("Read")!, { file_path: notebook }, ctx);

    await expect(
      call(tools.get("Edit")!, { file_path: notebook, old_string: "{", new_string: "[]" }, ctx),
    ).rejects.toThrow(/File is a Jupyter Notebook\. Use the NotebookEditTool to edit this file\./);

    const missing = join(directory, "missing.txt");
    await expect(
      call(tools.get("Edit")!, { file_path: missing, old_string: "x", new_string: "y" }, ctx),
    ).rejects.toThrow(/File does not exist\. Note: your current working directory is /);
  });

  it("suggests a same-base different-extension file for a missing edit target", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-edit-similar-"));
    await writeFile(join(directory, "note.js"), "x");
    const tools = loadTools();
    const missing = join(directory, "note.ts");
    await expect(
      call(
        tools.get("Edit")!,
        { file_path: missing, old_string: "a", new_string: "b" },
        context(directory),
      ),
    ).rejects.toThrow(`Did you mean note.js?`);
  });

  it("rejects whole reads over 256 KB but allows limited reads", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-read-size-"));
    const filePath = join(directory, "large.txt");
    const lines = Array.from({ length: 3000 }, (_, i) => `line-${i}-${"x".repeat(90)}`);
    await writeFile(filePath, lines.join("\n") + "\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);

    await expect(call(tools.get("Read")!, { file_path: filePath }, ctx)).rejects.toThrow(
      /exceeds maximum allowed size/,
    );
    const partial = await call(tools.get("Read")!, { file_path: filePath, limit: 10 }, ctx);
    expect(partial.content[0].text).toContain("1: line-0-");
  });

  it("rejects reads exceeding the token estimate", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-read-token-"));
    const filePath = join(directory, "dense.txt");
    await writeFile(filePath, "x".repeat(110 * 1024), "utf8");
    const tools = loadTools();
    await expect(
      call(tools.get("Read")!, { file_path: filePath }, context(directory)),
    ).rejects.toThrow(/exceeds maximum allowed tokens/);
  });

  it("suggests a similar file when reading a missing file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-read-similar-"));
    await writeFile(join(directory, "note.js"), "x");
    const tools = loadTools();
    const missing = join(directory, "note.ts");
    await expect(
      call(tools.get("Read")!, { file_path: missing }, context(directory)),
    ).rejects.toThrow(
      /File does not exist\. Note: your current working directory is .*Did you mean note\.js\?/,
    );
  });

  it("reports EISDIR when reading a directory (Claude Code wording)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-read-dir-"));
    const tools = loadTools();
    await expect(
      call(tools.get("Read")!, { file_path: directory }, context(directory)),
    ).rejects.toThrow(`EISDIR: illegal operation on a directory, read '${directory}'`);
  });

  it("accepts offset 0 and numbers lines from 0 (Claude Code semantics)", async () => {
    expect(formatReadOutput("one\ntwo\n", 0)).toEqual({
      text: "0: one\n1: two\n2: ",
      totalLines: 3,
    });
    const directory = await mkdtemp(join(tmpdir(), "cc-read-offset0-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "one\ntwo\n", "utf8");
    const tools = loadTools();
    const result = await call(
      tools.get("Read")!,
      { file_path: filePath, offset: 0 },
      context(directory),
    );
    expect(result.content[0].text).toBe("0: one\n1: two\n2: ");
  });

  it("returns full content on repeated reads of the same range", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-read-dedup-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "one\ntwo\nthree\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);

    const first = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    expect(first.content[0].text).toContain("1: one");
    const second = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    expect(second.content[0].text).toBe(first.content[0].text);
    // 文件被外部修改 → 返回新内容
    await writeFile(filePath, "changed\n", "utf8");
    const third = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    expect(third.content[0].text).toContain("1: changed");
  });

  it("re-reads after Edit instead of deduping", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-read-dedup-edit-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "one\ntwo\n", "utf8");
    const tools = loadTools();
    const ctx = context(directory);

    await call(tools.get("Read")!, { file_path: filePath }, ctx);
    await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "one", new_string: "ONE" },
      ctx,
    );
    // Edit 覆盖了 reads 记录 → 同范围 Read 返回新内容
    const result = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    expect(result.content[0].text).toContain("1: ONE");
  });
});

describe("did-you-mean suggestions", () => {
  it("suggests a same-base different-extension file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-similar-"));
    await writeFile(join(directory, "foo.js"), "x");
    await writeFile(join(directory, "bar.ts"), "x");
    expect(findSimilarFile(join(directory, "foo.ts"))).toBe("foo.js");
    expect(findSimilarFile(join(directory, "missing.ts"))).toBe(undefined);
  });

  // Windows 上 mkdtemp 返回 8.3 短路径名（RUNNER~1），realpath 会展开成完整名
  // （runneradmin），字符串前缀比较因此失效：这些路径重定位建议只跑 Unix。
  it.skipIf(process.platform === "win32")(
    "suggests a corrected path under cwd (dropped repo folder)",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "cc-suggest-"));
      const repo = join(base, "repo");
      await mkdir(repo);
      await writeFile(join(repo, "foobar.txt"), "x");
      // 请求 base/foobar.txt（不存在），但 repo/foobar.txt 存在
      await expect(suggestPathUnderCwd(join(base, "foobar.txt"), repo)).resolves.toBe(
        join(repo, "foobar.txt"),
      );
      // cwd 内的缺失路径不建议
      await expect(suggestPathUnderCwd(join(repo, "missing.txt"), repo)).resolves.toBe(undefined);
    },
  );

  it.skipIf(process.platform === "win32")(
    "prefers cwd relocation over same-base suggestion",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "cc-dym-"));
      const repo = join(base, "repo");
      await mkdir(repo);
      await writeFile(join(repo, "target.ts"), "x");
      await expect(didYouMean(join(base, "target.ts"), repo)).resolves.toBe(
        join(repo, "target.ts"),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "suggests a corrected path in Grep and Glob errors",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "cc-search-dym-"));
      const repo = join(base, "repo");
      const sub = join(repo, "sub");
      await mkdir(sub, { recursive: true });
      await writeFile(join(repo, "x.txt"), "needle\n");
      await writeFile(join(sub, "y.txt"), "needle\n");
      const tools = loadTools();
      const ctx = context(repo);

      // 请求 repo 父目录下的 x.txt（不存在）→ 建议 repo/x.txt
      const missingFile = join(base, "x.txt");
      await expect(
        call(tools.get("Grep")!, { pattern: "needle", path: missingFile }, ctx),
      ).rejects.toThrow(`Did you mean ${join(repo, "x.txt")}?`);

      // 请求 base/sub（不存在）→ 建议 repo/sub
      const missingDir = join(base, "sub");
      await expect(
        call(tools.get("Glob")!, { pattern: "*.txt", path: missingDir }, ctx),
      ).rejects.toThrow(`Did you mean ${join(repo, "sub")}?`);
    },
  );
});

describe("reads state restore on session_start", () => {
  it("deserializes reads snapshots and rejects malformed entries", () => {
    expect(
      deserializeReads({
        "/a.txt": { digest: "abc", textEditable: true },
        "/bad.txt": { digest: "x" },
        "/arr.txt": [{ digest: "y", textEditable: true }],
      }),
    ).toEqual(new Map([["/a.txt", { digest: "abc", textEditable: true }]]));
    expect(deserializeReads(null)).toEqual(new Map());
    expect(deserializeReads([{ digest: "x", textEditable: true }])).toEqual(new Map());
    expect(deserializeReads(undefined)).toEqual(new Map());
  });

  it("accepts legacy snapshots with stale Read range fields", () => {
    expect(
      deserializeReads({
        "/a.txt": { digest: "abc", textEditable: true, offset: 1, limit: 10 },
        "/b.txt": { digest: "def", textEditable: true, offset: 0 },
      }),
    ).toEqual(
      new Map([
        ["/a.txt", { digest: "abc", textEditable: true, offset: 1, limit: 10 }],
        ["/b.txt", { digest: "def", textEditable: true, offset: 0 }],
      ]),
    );
  });

  it("lets Edit proceed after restoring a prior Read from session history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-restore-ok-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "hello world\n", "utf8");
    const { tools, handlers } = loadToolsWithHandlers();
    const ctx = context(directory);
    // 工具在 session_start 里注册：先跑一次让 Read/Edit 可用，恢复逻辑在下面再触发一次
    await emitSessionStart(handlers, { cwd: directory });

    // 模拟历史会话：之前 Read 过，快照保存在 toolResult details 里
    const readResult = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "Read",
          details: { reads: readResult.details.reads },
        },
      },
    ];
    await emitSessionStart(handlers, {
      cwd: directory,
      ui: {
        notify: vi.fn(),
        setStatus: vi.fn(),
        theme: { fg: (_k: string, text: string) => text },
      },
      sessionManager: { getBranch: () => branch },
    });

    // 新进程没有重新 Read，直接 Edit 应成功
    await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "world", new_string: "there" },
      ctx,
    );
    expect(await readFile(filePath, "utf8")).toBe("hello there\n");
  });

  it("still requires a fresh Read when the file changed while the process was gone", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-restore-stale-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "first\n", "utf8");
    const { tools, handlers } = loadToolsWithHandlers();
    const ctx = context(directory);
    // 工具在 session_start 里注册：先跑一次让 Read/Edit 可用，恢复逻辑在下面再触发一次
    await emitSessionStart(handlers, { cwd: directory });

    const readResult = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "Read",
          details: { reads: readResult.details.reads },
        },
      },
    ];
    await emitSessionStart(handlers, {
      cwd: directory,
      ui: {
        notify: vi.fn(),
        setStatus: vi.fn(),
        theme: { fg: (_k: string, text: string) => text },
      },
      sessionManager: { getBranch: () => branch },
    });

    // 进程退出期间文件被外部修改
    await writeFile(filePath, "externally changed and longer\n", "utf8");
    await expect(
      call(tools.get("Write")!, { file_path: filePath, content: "overwrite\n" }, ctx),
    ).rejects.toThrow(/modified since read/);
  });

  it("re-syncs reads state on session_tree and drops abandoned-branch reads", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-tree-restore-"));
    const filePath = join(directory, "note.txt");
    await writeFile(filePath, "hello world\n", "utf8");
    const { tools, handlers } = loadToolsWithHandlers();
    const ctx = context(directory);
    // 工具在 session_start 里注册：先跑一次让 Read/Edit 可用，恢复逻辑在下面再触发一次
    await emitSessionStart(handlers, { cwd: directory });

    // 当前分支里有一次 Read，session_start 恢复后 Edit 成功
    const readResult = await call(tools.get("Read")!, { file_path: filePath }, ctx);
    const readBranch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "Read",
          details: { reads: readResult.details.reads },
        },
      },
    ];
    await emitSessionStart(handlers, {
      cwd: directory,
      ui: {
        notify: vi.fn(),
        setStatus: vi.fn(),
        theme: { fg: (_k: string, text: string) => text },
      },
      sessionManager: { getBranch: () => readBranch },
    });
    await call(
      tools.get("Edit")!,
      { file_path: filePath, old_string: "world", new_string: "there" },
      ctx,
    );
    expect(await readFile(filePath, "utf8")).toBe("hello there\n");

    // rewind：session_tree 切到一个不含该 Read 的分支，记账应被清空重建
    for (const handler of handlers.get("session_tree") ?? []) {
      await handler({}, { sessionManager: { getBranch: () => [] } });
    }
    await expect(
      call(tools.get("Write")!, { file_path: filePath, content: "x\n" }, ctx),
    ).rejects.toThrow(/not been read/);
  });
});

describe("Glob and Grep", () => {
  // buildGrepArguments 收的是总线补过默认值之后的形状
  type GrepArgsInput = Parameters<typeof buildGrepArguments>[0];
  function grepArgs(params: Partial<GrepArgsInput> & Pick<GrepArgsInput, "pattern">): string[] {
    return buildGrepArguments(
      { output_mode: "files_with_matches", "-n": true, head_limit: 250, offset: 0, ...params },
      "/repo",
    );
  }

  it("builds ripgrep arguments for Claude Code output modes", () => {
    expect(
      grepArgs({
        pattern: "hello",
        output_mode: "content",
        glob: "*.ts",
        "-i": true,
        context: 2,
        multiline: true,
      }),
    ).toEqual([
      "--color=never",
      "--hidden",
      "--max-columns",
      "500",
      "--glob",
      "!.git",
      "--glob",
      "!.svn",
      "--glob",
      "!.hg",
      "--glob",
      "!.bzr",
      "--glob",
      "!.jj",
      "--glob",
      "!.sl",
      "--no-heading",
      "--with-filename",
      "--line-number",
      "--context",
      "2",
      "--ignore-case",
      "--multiline",
      "--multiline-dotall",
      "--glob",
      "*.ts",
      "hello",
      "/repo",
    ]);
  });

  it("uses -c for count mode and splits comma/space globs like Claude Code", () => {
    expect(grepArgs({ pattern: "hello", output_mode: "count" })).toEqual([
      "--color=never",
      "--hidden",
      "--max-columns",
      "500",
      "--glob",
      "!.git",
      "--glob",
      "!.svn",
      "--glob",
      "!.hg",
      "--glob",
      "!.bzr",
      "--glob",
      "!.jj",
      "--glob",
      "!.sl",
      "-c",
      "hello",
      "/repo",
    ]);
    expect(grepArgs({ pattern: "hello", glob: "*.js,*.ts src/**" })).toContain("--glob");
    const globArgs = grepArgs({ pattern: "hello", glob: "*.js,*.ts src/**" });
    expect(globArgs.filter((arg) => arg === "--glob").length).toBe(6 + 3);
    expect(globArgs).toContain("*.js");
    expect(globArgs).toContain("*.ts");
    expect(globArgs).toContain("src/**");
    // pattern 以 - 开头时用 -e 显式声明
    expect(grepArgs({ pattern: "-foo" })).toEqual([
      "--color=never",
      "--hidden",
      "--max-columns",
      "500",
      "--glob",
      "!.git",
      "--glob",
      "!.svn",
      "--glob",
      "!.hg",
      "--glob",
      "!.bzr",
      "--glob",
      "!.jj",
      "--glob",
      "!.sl",
      "--files-with-matches",
      "-e",
      "-foo",
      "/repo",
    ]);
  });

  it("paginates Grep output with applied limit/offset like Claude Code", () => {
    expect(pageGrepOutput("a\nb\nc\n", 1, 1)).toEqual({
      lines: ["b"],
      appliedLimit: 1,
      appliedOffset: 1,
    });
    expect(pageGrepOutput("a\nb\nc\n", 0, 0)).toEqual({
      lines: ["a", "b", "c"],
      appliedLimit: undefined,
      appliedOffset: undefined,
    });
    expect(pageGrepOutput("a\nb\nc\n", 1, 0)).toEqual({
      lines: ["b", "c"],
      appliedLimit: undefined,
      appliedOffset: 1,
    });
    expect(pageGrepOutput("a\nb\n", 3, 1)).toEqual({
      lines: [],
      appliedLimit: undefined,
      appliedOffset: 3,
    });
  });

  it("summarizes count-mode output with an occurrence/file total", () => {
    expect(summarizeCountOutput("/a.ts:3\n/b.ts:2\n")).toBe(
      "/a.ts:3\n/b.ts:2\n\nFound 5 total occurrences across 2 files.",
    );
    expect(summarizeCountOutput("/a.ts:1\n")).toBe(
      "/a.ts:1\n\nFound 1 total occurrence across 1 file.",
    );
    expect(summarizeCountOutput("/a.ts:3\n", "limit: 1")).toBe(
      "/a.ts:3\n\nFound 3 total occurrences across 1 file. with pagination = limit: 1",
    );
  });

  it("sorts files_with_matches output by modification time", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-grep-sort-"));
    const older = join(directory, "older.txt");
    const newer = join(directory, "newer.txt");
    await writeFile(older, "x");
    await writeFile(newer, "x");
    await utimes(older, new Date(2020, 0, 1), new Date(2020, 0, 1));
    await expect(sortFilesByMtime(`${newer}\n${older}`)).resolves.toBe(`${newer}\n${older}`);
    await expect(sortFilesByMtime(`${older}\n${newer}`)).resolves.toBe(`${newer}\n${older}`);
  });

  it("globs via ripgrep: oldest first, hidden files included, absolute patterns", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-glob-rg-"));
    const older = join(directory, "older.txt");
    const dot = join(directory, ".hidden.txt");
    const newer = join(directory, "newer.txt");
    await writeFile(older, "x");
    await utimes(older, new Date(2020, 0, 1), new Date(2020, 0, 1));
    // 连续 writeFile 的 mtime 可能落在同一时间片，rg 对并列 mtime 的排序不稳定；
    // 创建时错开时间，保证 mtime 严格递增：older < dot < newer
    await sleep();
    await writeFile(dot, "x");
    await sleep();
    await writeFile(newer, "x");

    // 最旧在前（rg --sort=modified 升序）
    const { files, truncated } = await globFiles("*.txt", directory);
    expect(files).toEqual([older, dot, newer]);
    expect(truncated).toBe(false);

    // --hidden 包含隐藏文件，绝对 pattern 提取 baseDir 后同样生效
    const absolute = await globFiles(join(directory, "*.txt"), directory);
    expect(absolute.files).toEqual(files);
  });

  it("treats a glob with no matches as an empty result, not an error", async () => {
    // rg exit code 1 = no matches，应对齐 Claude Code 返回空结果而非 ripgrep failed
    const directory = await mkdtemp(join(tmpdir(), "cc-glob-empty-"));
    await expect(globFiles("*.txt", directory)).resolves.toEqual({
      files: [],
      truncated: false,
    });

    const tools = loadTools();
    const result = await call(tools.get("Glob")!, { pattern: "*.txt" }, context(directory));
    expect(result.content[0].text).toBe("No files found");
  });

  it("sorts and paginates Grep file matches with the default head limit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-grep-exec-"));
    const a = join(directory, "a.txt");
    const b = join(directory, "b.txt");
    await writeFile(a, "needle\n");
    await writeFile(b, "needle\n");
    await utimes(b, new Date(2020, 0, 1), new Date(2020, 0, 1)); // b is older than a
    let tool: RegisteredTool | undefined;
    const exec = vi.fn(async () => ({ code: 0, stdout: `${b}\n${a}`, stderr: "" }));
    const handlers = new Map<string, ((...args: any[]) => unknown)[]>();
    claudeCodeTools({
      registerTool: (registered: RegisteredTool) => {
        if (registered.name === "Grep") {
          tool = registered;
        }
      },
      registerFlag: vi.fn(),
      registerCommand: vi.fn(),
      on(event: string, handler: (...args: any[]) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      appendEntry: vi.fn(),
      events: { emit: vi.fn(), on: vi.fn() },
      exec,
    } as never);
    emitSessionStartSync(handlers);
    const result = await call(
      tool!,
      { pattern: "needle", output_mode: "files_with_matches" },
      context(directory),
    );
    // Most recently modified file first, then the older one; paths relative to cwd.
    expect(result.content[0].text).toBe("Found 2 files\na.txt\nb.txt");
    expect(exec).toHaveBeenCalledWith("rg", expect.any(Array), expect.any(Object));
  });
});

describe("Bash", () => {
  let bashTool: RegisteredTool;

  beforeEach(() => {
    // 直接执行命令，不走沙箱
    const runtime = createBwrapRuntime();
    runtime.setMode(process.cwd(), { fs: "allow-all", network: "allow-all" });
    bashTool = loadBashTool(runtime);
  });

  it("waits for command completion and returns output", async () => {
    const result = await call(
      bashTool,
      { command: "printf done", timeout: 5_000 },
      context(process.cwd()),
    );
    expect(result.content[0].text).toBe("done");
    expect(result.structuredResult).toEqual({
      ok: true,
      value: { exitCode: 0, output: "done" },
    });
  });

  it("injects personalExtensions shell env into the command", async () => {
    const runtime = createBwrapRuntime(undefined, undefined, { GIT_EDITOR: "true" });
    runtime.setMode(process.cwd(), { fs: "allow-all", network: "allow-all" });
    const tool = loadBashTool(runtime);

    const result = await call(
      tool,
      { command: 'printf %s "$GIT_EDITOR"', timeout: 5_000 },
      context(process.cwd()),
    );

    expect(result.structuredResult).toEqual({
      ok: true,
      value: { exitCode: 0, output: "true" },
    });
  });

  // Git Bash 的 pwd 输出 POSIX 风格路径（/c/...），与 Windows 绝对路径断言
  // 不兼容：此用例只跑 Unix。
  it.skipIf(process.platform === "win32")("runs commands in the given workdir", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-bash-workdir-"));
    const nested = join(directory, "nested");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(nested));
    const ctx = context(directory);
    const result = await call(bashTool, { command: "pwd", workdir: nested, timeout: 5_000 }, ctx);
    expect(result.content[0].text).toBe(`${nested}\n`);
  });

  it("rejects a missing workdir", async () => {
    await expect(
      call(
        bashTool,
        { command: "pwd", workdir: join(tmpdir(), "cc-bash-missing-workdir"), timeout: 5_000 },
        context(process.cwd()),
      ),
    ).rejects.toThrow(/Working directory does not exist/);
  });

  it("waits for shell jobs started with ampersand", async () => {
    const startedAt = Date.now();
    const result = await call(
      bashTool,
      { command: "sleep 0.05 & printf started", timeout: 5_000 },
      context(process.cwd()),
    );
    expect(result.content[0].text).toBe("started");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(40);
  });

  it("uses millisecond timeouts", async () => {
    const result = await call(
      bashTool,
      { command: "sleep 1", timeout: 20 },
      context(process.cwd()),
    );
    expect(result.content[0].text).toBe(
      "<system-reminder>\nCommand timed out after 20 milliseconds\n</system-reminder>",
    );
  });

  it("force-stops commands that ignore SIGTERM", async () => {
    const result = await call(
      bashTool,
      { command: "trap '' TERM; while :; do sleep 1; done", timeout: 20 },
      context(process.cwd()),
    );
    expect(result.content[0].text).toContain("Command timed out after 20 milliseconds");
  });

  it("includes partial output before the timeout message", async () => {
    // 超时窗口要容得下登录 shell 加载 profile 的开销，否则 printf 还没跑就被杀了
    const result = await call(
      bashTool,
      { command: "printf partial; sleep 5", timeout: 500 },
      context(process.cwd()),
    );
    expect(result.content[0].text).toBe(
      "partial\n\n<system-reminder>\nCommand timed out after 500 milliseconds\n</system-reminder>",
    );
    expect(result.details).toBeUndefined();
    expect(result.structuredResult).toEqual({
      ok: true,
      value: { exitCode: null, output: "partial" },
    });
  });

  it("returns partial output with an abort status when aborted", async () => {
    const controller = new AbortController();
    const promise = call(
      bashTool,
      { command: "printf partial; sleep 1", timeout: 5_000 },
      context(process.cwd()),
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    const result = await promise;
    expect(result.content[0].text).toMatch(
      /^partial\n\n<system-reminder>\nCommand aborted by user after \d+\.\d seconds\n<\/system-reminder>$/,
    );
    expect(result.structuredResult).toEqual({
      ok: true,
      value: { exitCode: null, output: "partial" },
    });
  });

  it("returns Exit code N for any non-zero exit, without command semantics", async () => {
    // grep 无匹配（exit 1）在 CC 里是"正常"，但我们不做语义化特判，一律按失败返回
    const result = await call(
      bashTool,
      { command: "grep definitely-not-present /dev/null", timeout: 5_000 },
      context(process.cwd()),
    );
    expect(result.content.map((block: { text: string }) => block.text)).toEqual(["Exit code 1"]);
    expect(result.details).toBeUndefined();
    // 非零退出是成功的结构化结果：脚本直接读 exitCode 分支，不把它当调用失败
    expect(result.structuredResult).toEqual({
      ok: true,
      value: { exitCode: 1, output: "" },
    });
  });

  it("includes the full output for failed commands", async () => {
    const result = await call(
      bashTool,
      { command: "sh -c 'echo boom; exit 4'", timeout: 5_000 },
      context(process.cwd()),
    );
    expect(result.content[0].text).toBe("Exit code 4\nboom\n");
  });

  it("appends the user sandbox reminder as an extra content block", async () => {
    const runtime = createBwrapRuntime();
    vi.spyOn(runtime, "execute").mockResolvedValue({
      exitCode: 0,
      sandboxHint: undefined,
      sandboxReminder: "user sandbox reminder",
      output: "done",
      truncation: { truncated: false } as never,
    });
    const result = await call(
      loadBashTool(runtime),
      { command: "printf done", timeout: 5_000 },
      context(process.cwd()),
    );
    expect(result.content.map((block: { text: string }) => block.text)).toEqual([
      "done",
      "user sandbox reminder",
    ]);
  });

  it("appends the user sandbox reminder to failed commands", async () => {
    const runtime = createBwrapRuntime();
    vi.spyOn(runtime, "execute").mockResolvedValue({
      exitCode: 1,
      sandboxHint: undefined,
      sandboxReminder: "user sandbox reminder",
      output: "denied\n",
      truncation: { truncated: false } as never,
    });
    const result = await call(
      loadBashTool(runtime),
      { command: "touch /etc/x", timeout: 5_000 },
      context(process.cwd()),
    );
    expect(result.content.map((block: { text: string }) => block.text)).toEqual([
      "Exit code 1\ndenied\n",
      "user sandbox reminder",
    ]);
  });

  it("appends the user sandbox reminder after a timeout", async () => {
    const runtime = createBwrapRuntime();
    vi.spyOn(runtime, "execute").mockRejectedValue(
      new BashInterruptedError(
        "timeout",
        "still here",
        { output: "partial", truncation: { truncated: false } as never },
        undefined,
        20,
        new Error("timed out"),
        "user sandbox reminder",
      ),
    );
    const result = await call(
      loadBashTool(runtime),
      { command: "printf partial; sleep 1", timeout: 20 },
      context(process.cwd()),
    );
    expect(result.content.map((block: { text: string }) => block.text)).toEqual([
      "partial\n\n<system-reminder>\nCommand timed out after 20 milliseconds\n</system-reminder>",
      "user sandbox reminder",
    ]);
  });

  it("appends the sandbox status as an extra content block for failures inside the sandbox", async () => {
    const runtime = createBwrapRuntime();
    // runtime 的沙箱状态文本由 bwrap-runtime 的单测断言，这里只验证它作为额外一块被附上
    vi.spyOn(runtime, "execute").mockResolvedValue({
      exitCode: 1,
      sandboxHint: "sandbox status",
      output: "denied\n",
      truncation: { truncated: false } as never,
    });
    const result = await call(
      loadBashTool(runtime),
      { command: "touch /etc/x", timeout: 5_000 },
      context(process.cwd()),
    );
    expect(result.content.map((block: { text: string }) => block.text)).toMatchInlineSnapshot(`
      [
        "Exit code 1
      denied
      ",
        "sandbox status",
      ]
    `);
  });

  it("reports the exit code of the last command in a pipeline", async () => {
    // 用 grep 而不是 rg：bash 工具的环境由执行层构造（不继承父进程 PATH），
    // 只有 profile 里的 PATH 能决定命令看到哪些工具，grep 一定在基础 PATH 上
    const result = await call(
      bashTool,
      { command: "printf x | grep definitely-not-present", timeout: 5_000 },
      context(process.cwd()),
    );
    expect(result.content[0].text).toBe("Exit code 1");
  });

  it("streams large output to a file and returns only the truncated tail", async () => {
    const result = await call(
      bashTool,
      { command: "seq 1 3000", timeout: 5_000 },
      context(process.cwd()),
    );
    const text = result.content[0].text;
    // 行数超限（3000 > 2000）→ 返回尾部 + 完整输出落盘
    expect(text).toMatch(/\[Showing lines 1001-3000 of 3000\. Full output: .+\]/);
    const path = text.match(/Full output: (.+)\]/)?.[1];
    expect(path).toBeTruthy();
    // 返回文本只含截断后的尾部
    expect(text.startsWith("1001\n")).toBe(true);
    expect(text.includes("1\n2\n")).toBe(false);
    // 文件是完整输出，且 details 携带路径
    const fileContent = await readFile(path, "utf8");
    const fileLines = fileContent.split("\n");
    expect(fileLines[0]).toBe("1");
    expect(fileLines[2999]).toBe("3000");
    expect(result.details?.fullOutputPath).toBe(path);
    // 载荷里的输出是完整输出（读回落盘文件），不含工具追加的截断提示
    const value = (
      result.structuredResult as { value: { exitCode: number | null; output: string } }
    ).value;
    expect(value.exitCode).toBe(0);
    expect(value.output).toBe(fileContent);
    expect(value.output).not.toContain("[Showing lines");
  });
});

describe("TodoWrite and AskUserQuestion", () => {
  it("uses activeForm for the in-progress widget row", async () => {
    const tools = loadTools();
    const ctx = context(process.cwd());
    await call(
      tools.get("TodoWrite")!,
      {
        todos: [
          { content: "Run tests", status: "in_progress", activeForm: "Running tests" },
          { content: "Build", status: "pending", activeForm: "Building" },
        ],
      },
      ctx,
    );
    expect(ctx.ui.setWidget).toHaveBeenCalledWith("claude-code-todos", [
      "Progress: 0/2 (0%)",
      "- [>] Running tests",
      "- [ ] Build",
    ]);
  });

  it("normalizes whitespace, blank activeForm and extra in_progress entries", async () => {
    const tools = loadTools();
    const ctx = context(process.cwd());
    const result = await call(
      tools.get("TodoWrite")!,
      {
        todos: [
          {
            content: " ".repeat(2) + "First" + " ".repeat(2),
            status: "in_progress",
            activeForm: " ".repeat(3),
          },
          { content: "Second", status: "in_progress", activeForm: "Doing second" },
          { content: " ".repeat(3), status: "pending", activeForm: "blank" },
        ],
      },
      ctx,
    );

    expect(result.details.todos).toEqual([
      { content: "First", status: "in_progress", activeForm: "First" },
      { content: "Second", status: "in_progress", activeForm: "Doing second" },
    ]);
  });

  it("re-renders the widget from the last TodoWrite on session_start", async () => {
    const { handlers } = loadToolsWithHandlers();
    const setWidget = vi.fn();
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "TodoWrite",
          details: {
            todos: [
              { content: "Run tests", status: "in_progress", activeForm: "Running tests" },
              { content: "Build", status: "pending", activeForm: "Building" },
            ],
          },
        },
      },
    ];
    await emitSessionStart(handlers, {
      sessionManager: { getBranch: () => branch },
      ui: { setWidget, notify: vi.fn() },
    });

    expect(setWidget).toHaveBeenCalledWith("claude-code-todos", [
      "Progress: 0/2 (0%)",
      "- [>] Running tests",
      "- [ ] Build",
    ]);
  });

  it("skips a corrupt todo payload when restoring the widget", async () => {
    const { handlers } = loadToolsWithHandlers();
    const setWidget = vi.fn();
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "TodoWrite",
          details: {
            todos: [{ content: "Run tests", status: "bogus", activeForm: "Running tests" }],
          },
        },
      },
    ];
    await emitSessionStart(handlers, {
      sessionManager: { getBranch: () => branch },
      ui: { setWidget, notify: vi.fn() },
    });

    expect(setWidget).not.toHaveBeenCalled();
  });

  it("asks a single-choice question and returns the answer", async () => {
    const tools = loadTools();
    const ctx = context(process.cwd());
    ctx.ui.select.mockResolvedValue("Postgres");
    const result = await call(
      tools.get("AskUserQuestion")!,
      {
        questions: [
          {
            question: "Which database?",
            header: "Database",
            options: [
              { label: "Postgres", description: "Relational" },
              { label: "SQLite", description: "Embedded" },
            ],
            multiSelect: false,
          },
        ],
      },
      ctx,
    );
    expect(result.content[0].text).toContain('"Which database?"="Postgres"');
  });

  it("falls back to free text when the Other option is chosen", async () => {
    const tools = loadTools();
    const ctx = context(process.cwd());
    ctx.ui.select.mockResolvedValue("Other");
    ctx.ui.input.mockResolvedValue("  TiDB  ");
    const result = await call(
      tools.get("AskUserQuestion")!,
      {
        questions: [
          {
            question: "Which database?",
            header: "Database",
            options: [
              { label: "Postgres", description: "Relational" },
              { label: "SQLite", description: "Embedded" },
            ],
            multiSelect: false,
          },
        ],
      },
      ctx,
    );
    expect(result.content[0].text).toContain('"Which database?"="TiDB"');
    expect(ctx.ui.input).toHaveBeenCalledWith("Database: Which database?", "Type your answer", {
      signal: undefined,
    });
  });

  it("goes back to the options when the Other input is cancelled", async () => {
    const tools = loadTools();
    const ctx = context(process.cwd());
    ctx.ui.select.mockResolvedValueOnce("Other").mockResolvedValueOnce("SQLite");
    ctx.ui.input.mockResolvedValue(undefined);
    const result = await call(
      tools.get("AskUserQuestion")!,
      {
        questions: [
          {
            question: "Which database?",
            header: "Database",
            options: [
              { label: "Postgres", description: "Relational" },
              { label: "SQLite", description: "Embedded" },
            ],
            multiSelect: false,
          },
        ],
      },
      ctx,
    );
    expect(result.content[0].text).toContain('"Which database?"="SQLite"');
  });

  it("records Unanswered when Other input is blank", async () => {
    const tools = loadTools();
    const ctx = context(process.cwd());
    ctx.ui.select.mockResolvedValue("Other");
    ctx.ui.input.mockResolvedValue(" ".repeat(3));
    const result = await call(
      tools.get("AskUserQuestion")!,
      {
        questions: [
          {
            question: "Which database?",
            header: "Database",
            options: [
              { label: "Postgres", description: "Relational" },
              { label: "SQLite", description: "Embedded" },
            ],
            multiSelect: false,
          },
        ],
      },
      ctx,
    );
    expect(result.content[0].text).toContain('"Which database?"="Unanswered"');
  });

  it("supports free text in multi-select via Other", async () => {
    const tools = loadTools();
    const ctx = context(process.cwd());
    ctx.ui.select
      .mockResolvedValueOnce("☐ Postgres")
      .mockResolvedValueOnce("☐ Other")
      .mockResolvedValueOnce("Submit");
    ctx.ui.input.mockResolvedValue("  CockroachDB  ");
    const result = await call(
      tools.get("AskUserQuestion")!,
      {
        questions: [
          {
            question: "Which databases?",
            header: "Databases",
            options: [
              { label: "Postgres", description: "Relational" },
              { label: "SQLite", description: "Embedded" },
            ],
            multiSelect: true,
          },
        ],
      },
      ctx,
    );
    expect(result.content[0].text).toContain('"Which databases?"="Postgres, CockroachDB"');
  });
});

describe("standalone extension entries (spawn-agent -e loading)", () => {
  // spawn-agent 子代理按工具名把 Read/Edit/Write/Grep/Glob 映射到
  // claude-code/files.ts / grep.ts / glob.ts 并经 `-e` 加载，因此这三个文件
  // 必须是有效的扩展入口：默认导出 factory 函数，且只注册自身工具
  // （--tools 白名单负责按需暴露，注册本身不越界）。
  it("files.ts default export registers Read/Edit/Write with its own state", () => {
    const { tools, handlers } = loadStandaloneEntry(claudeCodeFileTools);
    expect([...tools.keys()]).toEqual(["Read", "Edit", "Write"]);
    // state 恢复与 LSP 装配都依赖 session 事件，独立入口同样注册（与 index.ts 一致）
    expect(handlers.has("session_start")).toBe(true);
    expect(handlers.has("session_tree")).toBe(true);
  });

  it("grep.ts default export registers Grep only", () => {
    const { tools, handlers } = loadStandaloneEntry(claudeCodeGrepTool);
    expect([...tools.keys()]).toEqual(["Grep"]);
    expect(handlers.has("session_start")).toBe(true);
  });

  it("glob.ts default export registers Glob only", () => {
    const { tools, handlers } = loadStandaloneEntry(claudeCodeGlobTool);
    expect([...tools.keys()]).toEqual(["Glob"]);
    expect(handlers.has("session_start")).toBe(true);
  });
});

describe("Read reports LSP diagnostics", () => {
  const fixture = fileURLToPath(new URL("fixtures/mock-lsp-server.mjs", import.meta.url));

  it("appends the diagnostics block for the read file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-read-lsp-"));
    const configPath = join(dir, "lsp.json");
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        servers: {
          mock: {
            include: ["**/*.py"],
            bin: process.execPath,
            args: [fixture],
            languageIdByExtension: { ".py": "python" },
          },
        },
      }),
    );
    const filePath = join(dir, "x.py");
    await writeFile(filePath, "x = 1\n", "utf8");

    const { tools, handlers } = loadFileToolsWithConfig(configPath);
    const ctx = context(dir, {
      ui: { notify: vi.fn(), setStatus: vi.fn() },
      sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
    });
    try {
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({ type: "session_start", reason: "startup" }, ctx);
      }

      const result = await call(tools.get("Read")!, { file_path: filePath }, ctx);
      const text = result.content[0].text as string;
      expect(text).toContain("1: x = 1");
      expect(text).toContain("LSP diagnostics detected in this file\n<diagnostics file=");
      expect(text).toContain('<diagnostics file="');
      expect(text).toContain("mock error message");
      expect(result.details.pendant.subtitle).toBe("./x.py (ⓧ 1)");
    } finally {
      for (const handler of handlers.get("session_shutdown") ?? []) {
        await handler({ type: "session_shutdown", reason: "quit" }, ctx);
      }
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
