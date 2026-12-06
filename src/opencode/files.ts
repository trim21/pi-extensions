/**
 * Opencode File Tools —— read / edit / write 统一构建点。
 *
 * read / edit / write 三个工具在同一个 registerFileTools(pi, service) 里注册，
 * 共享同一个 LSP service 实例（registerLsp 创建的闭包变量）；lsp-rename 的
 * 工具壳与 claude-code 共享，同样挂进 registerFileTools。
 *
 * 对齐官方 v1（packages/opencode/src/tool/{read,edit,write}.ts）：
 * - read：流式分行（LF / CRLF / CR）、每行 `N: ` 行号前缀、单行 2000
 *   字符截断、1 起始 offset、目录排序；读取后等待并报告该文档的诊断。
 *   不接 PDF、不接 <system-reminder>；图片 magic 检测保留。
 * - edit：匹配引擎 + 把 old/new 转到文件换行后再替换；写后等待文档诊断。
 *   edit 要求文件已被 read 读过且内容未变（read 记账见下）。
 * - write：BOM 保留（source.bom || next.bom）；写后同 edit 的诊断输出。write 不
 *   要求先 read（未读过的文件可直接写），但若已有读取记录而磁盘内容已变，则要求
 *   重新 read；写完刷新记账，保证紧接着的 edit 不必重新 read。
 *
 * read 记账：read / edit / write / lsp-rename 各自把受影响文件的内容指纹写进
 * details.reads（随 session 持久化），session_start / session_tree 时从当前分支
 * 重放。这是 edit 的 read-before-edit 守卫的基础。
 *
 * 匹配引擎在 edit-engine.ts，也被 lib/write-guard 复用。
 */

import { constants, createReadStream } from "node:fs";
import { access, mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, resolve as resolvePath, sep } from "node:path";
import { createInterface } from "node:readline";

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  generateDiffString,
  generateUnifiedPatch,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";

import {
  createReadsState,
  fileDigest,
  type FileSnapshot,
  type ReadsState,
  recordRead,
  recordReads,
  requireCurrentRead,
  requireUnchangedRead,
  restoreReads,
  snapshotOf,
} from "../lib/file-reads.js";
import { appendLspDiagnosticText } from "../lib/lsp/diagnostic.js";
import { registerLspInspectTools } from "../lib/lsp/inspect-tool.js";
import {
  createLspManager,
  type LspManager,
  type LspService,
  type LspServiceOptions,
} from "../lib/lsp/lsp.js";
import type { AppliedFileEdit } from "../lib/lsp/rename.js";
import { registerLspRenameTool } from "../lib/lsp/rename-tool.js";
import { formatSubtitlePath } from "../lib/path.js";
import { createRequestPolicy, type RequestPolicy } from "../lib/request-policy.js";
import type { ToolBus } from "../lib/tool-bus.js";
import { createToolRegistration } from "../lib/tool-registration.js";
import type { ApprovalUi } from "../lib/tools-config.js";
import { guardWriteAccess } from "../lib/write-guard.js";
import { booleanParam } from "../lib/zod-tool.js";
import { applyEdit, normalizeToLF, stripBom } from "./edit-engine.js";

// ── read 工具 ────────────────────────────────────────────────────────────────

const DEFAULT_MAX_LINES = 2000;
const DEFAULT_MAX_BYTES = 50 * 1024;
const MAX_LINE_LENGTH = 2000;
const MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`;
const MAX_BYTES_LABEL = `${DEFAULT_MAX_BYTES / 1024} KB`;
const SAMPLE_BYTES = 4096;

const SUPPORTED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

const BINARY_EXTENSIONS = new Set([
  ".zip",
  ".tar",
  ".gz",
  ".exe",
  ".dll",
  ".so",
  ".class",
  ".jar",
  ".war",
  ".7z",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".bin",
  ".dat",
  ".obj",
  ".o",
  ".a",
  ".lib",
  ".wasm",
  ".pyc",
  ".pyo",
]);

const IMAGE_SIGNATURES: {
  signature: Uint8Array | ((buf: Uint8Array) => boolean);
  mimeType: string;
}[] = [
  { signature: new Uint8Array([0xff, 0xd8, 0xff]), mimeType: "image/jpeg" },
  {
    signature: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    mimeType: "image/png",
  },
  {
    signature(buf) {
      return startsWithAscii(buf, 0, "GIF");
    },
    mimeType: "image/gif",
  },
  {
    signature(buf) {
      return startsWithAscii(buf, 0, "RIFF") && startsWithAscii(buf, 8, "WEBP");
    },
    mimeType: "image/webp",
  },
  {
    signature(buf) {
      return (
        startsWithAscii(buf, 0, "BM") &&
        buf.length >= 30 &&
        buf[28] === 1 &&
        [1, 4, 8, 16, 24, 32].includes(buf[28 + 1])
      );
    },
    mimeType: "image/bmp",
  },
];

function startsWithAscii(buf: Uint8Array, offset: number, text: string): boolean {
  if (buf.length < offset + text.length) {
    return false;
  }
  for (let i = 0; i < text.length; i++) {
    if (buf[offset + i] !== text.codePointAt(i)) {
      return false;
    }
  }
  return true;
}

function detectImageMimeType(buffer: Uint8Array): string | null {
  for (const { signature, mimeType } of IMAGE_SIGNATURES) {
    if (typeof signature === "function" ? signature(buffer) : startsWith(buffer, signature)) {
      return mimeType;
    }
  }
  return null;
}

function startsWith(buffer: Uint8Array, bytes: Uint8Array): boolean {
  if (buffer.length < bytes.length) {
    return false;
  }
  return bytes.every((b, i) => buffer[i] === b);
}

async function readSample(filePath: string): Promise<Uint8Array> {
  try {
    const fileHandle = await open(filePath, "r");
    try {
      const buf = Buffer.alloc(SAMPLE_BYTES);
      const { bytesRead } = await fileHandle.read(buf, 0, SAMPLE_BYTES, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fileHandle.close();
    }
  } catch {
    return new Uint8Array();
  }
}

async function detectImageMimeTypeFromFile(filePath: string): Promise<string | null> {
  return detectImageMimeType(await readSample(filePath));
}

function isBinaryExtension(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function isBinaryFileBySample(sample: Uint8Array): boolean {
  if (sample.length === 0) {
    return false;
  }
  let nonPrintableCount = 0;
  for (const byte of sample) {
    if (byte === 0) {
      return true;
    }
    if (byte < 9 || (byte > 13 && byte < 32)) {
      nonPrintableCount++;
    }
  }
  return nonPrintableCount / sample.length > 0.3;
}

interface TruncationResult {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  outputLines: number;
  outputBytes: number;
  offset: number;
}

export interface LinePage {
  raw: string[];
  count: number;
  cut: boolean;
  more: boolean;
  offset: number;
}

/**
 * Stream a text file the way opencode v1 ReadTool.lines does:
 * - readline with crlfDelay: Infinity (LF / CRLF / CR as one break)
 * - per-line truncation to MAX_LINE_LENGTH
 * - line cap via maxLines (more): keep scanning so count is the file total
 * - byte cap via maxBytes (cut): stop immediately
 *
 * offset 为负数时从文件末尾倒数（`offset=-2` 等价 `tail -n 2`）：流式单遍
 * 扫描全程只保留末尾窗口，返回前把 offset 换算为正的绝对起始行号
 * （`totalLines + offset + 1`，超出文件长度时钳到 1），行号/续读提示与
 * 正向语义一致。
 */
export async function readLines(
  filePath: string,
  opts: { offset: number; limit: number; maxBytes?: number; signal?: AbortSignal },
): Promise<LinePage> {
  if (opts.offset < 0) {
    return readTailLines(filePath, opts);
  }
  const start = opts.offset - 1;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const raw: string[] = [];
  let count = 0;
  let bytes = 0;
  let cut = false;
  let more = false;

  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const text of rl) {
      // 大文件的全量扫描可能持续数秒：每行检查一次取消，别等到读完才响应
      opts.signal?.throwIfAborted();
      count += 1;
      if (count <= start) {
        continue;
      }

      if (raw.length >= opts.limit) {
        more = true;
        continue;
      }

      const line =
        text.length > MAX_LINE_LENGTH ? text.slice(0, MAX_LINE_LENGTH) + MAX_LINE_SUFFIX : text;
      const size = Buffer.byteLength(line, "utf8") + (raw.length > 0 ? 1 : 0);
      if (bytes + size > maxBytes) {
        cut = true;
        more = true;
        break;
      }
      raw.push(line);
      bytes += size;
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return { raw, count, cut, more, offset: opts.offset };
}

/**
 * tail 语义的负 offset 实现：单遍流式扫描，环形缓冲只保留末尾 K 行
 * （K = -offset），扫完后对窗口应用 limit 与字节上限，避免为取末尾几行
 * 而把整个文件驻留内存。
 */
async function readTailLines(
  filePath: string,
  opts: { offset: number; limit: number; maxBytes?: number; signal?: AbortSignal },
): Promise<LinePage> {
  const windowSize = -opts.offset;
  const window: string[] = [];
  let head = 0;
  let count = 0;

  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const text of rl) {
      opts.signal?.throwIfAborted();
      count += 1;
      const line =
        text.length > MAX_LINE_LENGTH ? text.slice(0, MAX_LINE_LENGTH) + MAX_LINE_SUFFIX : text;
      window.push(line);
      if (window.length > windowSize) {
        head += 1;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const offset = Math.max(count + opts.offset + 1, 1);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const raw: string[] = [];
  let bytes = 0;
  let cut = false;
  let more = false;
  for (const line of window.slice(head)) {
    opts.signal?.throwIfAborted();
    if (raw.length >= opts.limit) {
      more = true;
      break;
    }
    const size = Buffer.byteLength(line, "utf8") + (raw.length > 0 ? 1 : 0);
    if (bytes + size > maxBytes) {
      cut = true;
      more = true;
      break;
    }
    raw.push(line);
    bytes += size;
  }

  return { raw, count, cut, more, offset };
}

function truncationFromPage(page: LinePage): TruncationResult {
  const content = page.raw.join("\n");
  return {
    content,
    truncated: page.more || page.cut,
    truncatedBy: page.cut ? "bytes" : page.more ? "lines" : null,
    totalLines: page.count,
    outputLines: page.raw.length,
    outputBytes: Buffer.byteLength(content, "utf8"),
    offset: page.offset,
  };
}

/** 同目录下名字相近的候选（供 read / edit / grep 的路径错误提示复用）。 */
export async function didYouMean(filePath: string): Promise<string> {
  const dir = dirname(filePath);
  const base = basename(filePath);

  let items: string[];
  try {
    items = await readdir(dir);
  } catch {
    return "";
  }

  const candidates = items
    .filter(
      (item) =>
        item.toLowerCase().includes(base.toLowerCase()) ||
        base.toLowerCase().includes(item.toLowerCase()),
    )
    .slice(0, 3)
    .map((item) => `${dir}${sep}${item}`);

  if (candidates.length > 0) {
    return `\n\nDid you mean one of these?\n${candidates.join("\n")}`;
  }
  return "";
}

async function formatDirectoryEntries(dirPath: string): Promise<string[]> {
  const items = await readdir(dirPath);
  const results: string[] = [];

  for (const item of items) {
    let isDir = false;
    try {
      const s = await stat(`${dirPath}${sep}${item}`);
      isDir = s.isDirectory();
    } catch {
      // Use name as-is if stat fails
    }
    results.push(item + (isDir ? "/" : ""));
  }

  // opencode: items.sort((a, b) => a.localeCompare(b))
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

// ── read-before-edit 记账 ────────────────────────────────────────────────────

/**
 * 会更新 reads 记账（src/lib/file-reads.ts）并随 details 持久化快照的工具名。
 *
 * 含 `codemode`：脚本的 `fs.read` / `fs.write`（src/codemode/fs.ts）与本工具集共用
 * 同一个 ReadsState，脚本记下的已读落在 codemode 自己的工具结果里，重放分支时要一起
 * 收回来（见 `restoreReads`）。
 */
const READS_TOOL_NAMES = new Set(["read", "edit", "write", "lsp-rename", "codemode"]);

function registerReadTool(
  bus: ToolBus,
  getService: () => LspService,
  state: ReadsState,
  readTracking: boolean,
): void {
  bus.register({
    name: "read",
    label: "read",
    description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp). Images are sent as attachments. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. A negative offset counts from the end of the file (offset=-2 reads the last 2 lines). When you need the full file, continue with offset until complete.`,
    promptSnippet: "Read file contents",
    promptGuidelines: [
      "Use read to examine files instead of cat, sed, or tail. A negative offset reads from the end of the file (offset=-2 reads the last 2 lines).",
    ],
    parameters: z.object({
      filePath: z
        .string()
        .describe(
          "The path to the file or directory to read (absolute or relative to the working directory)",
        ),
      offset: z.coerce
        .number()
        .int()
        .describe(
          "The line number to start reading from (1-indexed; 0 is treated as 1). A negative value counts from the end of the file (offset=-2 reads the last 2 lines).",
        )
        .optional(),
      limit: z.coerce
        .number()
        .int()
        .min(0)
        .describe("The maximum number of lines to read")
        .default(DEFAULT_MAX_LINES),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();

      const { filePath: rawPath, offset, limit } = params;

      const absolutePath = isAbsolute(rawPath) ? rawPath : resolvePath(ctx.cwd, rawPath);

      // Check if path exists
      let fileStat: Awaited<ReturnType<typeof stat>>;
      try {
        fileStat = await stat(absolutePath);
      } catch {
        const suggestion = await didYouMean(absolutePath);
        return {
          content: [{ type: "text", text: `File not found: ${absolutePath}${suggestion}` }],
          details: undefined,
        };
      }

      // --- Directory listing ---
      if (fileStat.isDirectory()) {
        const entries = await formatDirectoryEntries(absolutePath);
        const limitVal = limit;
        // opencode: params.offset || 1（0 视为 1）；负数从末尾倒数
        const offsetVal = offset || 1;
        const start = offsetVal < 0 ? Math.max(entries.length + offsetVal, 0) : offsetVal - 1;
        const sliced = entries.slice(start, start + limitVal);
        const totalEntries = entries.length;
        const truncated = start + sliced.length < totalEntries;

        let output = `<path>${absolutePath}</path>\n`;
        output += `<type>directory</type>\n`;
        output += `<entries>\n`;
        output += sliced.join("\n");
        if (truncated) {
          output += `\n(Showing ${sliced.length} of ${totalEntries} entries. Use 'offset' parameter to read beyond entry ${offsetVal + sliced.length})`;
        } else {
          output += `\n(${totalEntries} entries)`;
        }
        output += `\n</entries>`;

        return {
          content: [{ type: "text", text: output }],
          details: { pendant: { subtitle: formatSubtitlePath(ctx.cwd, absolutePath) } },
        };
      }

      // --- File read ---

      // Check accessibility
      try {
        await access(absolutePath, constants.R_OK);
      } catch {
        return {
          content: [{ type: "text", text: `File not readable: ${absolutePath}` }],
          details: undefined,
        };
      }

      let content: (TextContent | ImageContent)[];

      // Check for images
      const mimeType = await detectImageMimeTypeFromFile(absolutePath);
      if (mimeType && SUPPORTED_IMAGE_MIMES.has(mimeType)) {
        const buffer = await readFile(absolutePath);
        const base64 = buffer.toString("base64");
        content = [
          // opencode: output is "Image read successfully"
          { type: "text", text: "Image read successfully" },
          { type: "image", data: base64, mimeType },
        ];
        const reads = await trackedRead(
          state,
          readTracking,
          absolutePath,
          snapshotOf(buffer, false),
        );
        return {
          content,
          details: {
            ...reads,
            pendant: { subtitle: formatSubtitlePath(ctx.cwd, absolutePath) },
          },
        };
      }

      if (isBinaryExtension(absolutePath) || isBinaryFileBySample(await readSample(absolutePath))) {
        return {
          content: [{ type: "text", text: `Cannot read binary file: ${absolutePath}` }],
          details: undefined,
        };
      }

      // 记账指纹先于分页读取：文件若在读取期间被改动，指纹对应的是改动前的
      // 内容，后续 edit 会要求重新 read（失败方向安全）。
      const snapshot: FileSnapshot = { digest: await fileDigest(absolutePath), textEditable: true };

      const effectiveOffset = offset || 1;
      const page = await readLines(absolutePath, {
        offset: effectiveOffset,
        limit,
        signal,
      });

      if (page.count < page.offset && !(page.count === 0 && page.offset === 1)) {
        throw new Error(
          `Offset ${page.offset} is out of range for this file (${page.count} lines)`,
        );
      }

      const last = page.offset + page.raw.length - 1;
      const next = last + 1;
      const numbered = page.raw.map((line, i) => `${i + page.offset}: ${line}`).join("\n");
      const header = `<path>${absolutePath}</path>\n<type>file</type>\n<content>\n`;
      const footer = "\n</content>";

      let outputText: string;
      let details: { truncation?: TruncationResult } | undefined;
      if (page.cut) {
        outputText = `${header}${numbered}\n\n(Output capped at ${MAX_BYTES_LABEL}. Showing lines ${page.offset}-${last}. Use offset=${next} to continue.)${footer}`;
        details = { truncation: truncationFromPage(page) };
      } else if (page.more) {
        outputText = `${header}${numbered}\n\n(Showing lines ${page.offset}-${last} of ${page.count}. Use offset=${next} to continue.)${footer}`;
        details = { truncation: truncationFromPage(page) };
      } else {
        outputText = `${header}${numbered}\n\n(End of file - total ${page.count} lines)${footer}`;
      }

      const reads = await trackedRead(state, readTracking, absolutePath, snapshot);

      // opencode: 与 edit / write 同一条驻留路径：didOpen 后等待该文件的诊断并报告
      const diagnostics = await getService().lspDiagnosticsForFile(absolutePath, ctx.cwd, {
        signal,
      });
      content = [
        {
          type: "text",
          text: appendLspDiagnosticText(outputText, diagnostics.text),
        },
      ];

      return {
        content,
        details: {
          ...details,
          ...reads,
          pendant: {
            subtitle: formatSubtitlePath(
              ctx.cwd,
              absolutePath,
              diagnostics.errorCount,
              diagnostics.warningCount,
            ),
          },
        },
      };
    },
  });
}

// ── edit 工具 ────────────────────────────────────────────────────────────────

const editSchema = z.object({
  filePath: z.string().describe("The path to the file to modify (relative or absolute)"),
  oldString: z.string().describe("The text to replace"),
  newString: z.string().describe("The text to replace it with (must be different from oldString)"),
  replaceAll: booleanParam({ default: false }).describe("Replace all occurrences of oldString"),
});

function registerEditTool(
  bus: ToolBus,
  getService: () => LspService,
  policy: RequestPolicy,
  state: ReadsState,
  readTracking: boolean,
  approvalUi: ApprovalUi,
): void {
  bus.register({
    name: "edit",
    label: "edit",
    description:
      "Performs exact string replacements in an existing file.\n" +
      "The edit will FAIL if oldString is not unique in the file.\n" +
      " * Either provide a larger string with more surrounding context to make it unique, or use replaceAll to change every instance of oldString.",
    promptSnippet:
      "Make targeted string replacements in files using exact oldString/newString matching",
    promptGuidelines: [
      "Prefer editing existing files. Never write new files unless explicitly required.",
      "Use the edit tool for targeted changes. Use oldString/newString with exact matching content.",
      "Keep oldString as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
      "The edit will FAIL if oldString is not found or is found multiple times. Provide more context to make it unique or use replaceAll.",
      "Use replaceAll for renaming variables or replacing all instances of a string.",
    ],
    parameters: editSchema,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const filePath = params.filePath;
      const oldString = params.oldString;
      const newString = params.newString;
      const replaceAll = params.replaceAll;

      const absolutePath = isAbsolute(filePath) ? filePath : resolvePath(ctx.cwd, filePath);

      const [message, details, diagnostics] = await withFileMutationQueue(
        absolutePath,
        async () => {
          signal?.throwIfAborted();

          // opencode: 前置校验，先于空 oldString 分支
          if (oldString === newString) {
            throw new Error("No changes to apply: oldString and newString are identical.");
          }

          // opencode: 空 oldString + 文件不存在 → 创建新文件；文件存在 → 报错
          if (oldString === "") {
            let exists = true;
            try {
              await access(absolutePath, constants.F_OK);
            } catch {
              exists = false;
            }
            if (exists) {
              throw new Error(
                "oldString cannot be empty when editing an existing file. Provide the exact text to replace, or use write for an intentional full-file replacement.",
              );
            }
            // opencode: writeWithDirs 自动创建父目录；newString 开头的 BOM 原样保留
            // 审批在算完内容之后、产生副作用（建目录 / 写盘）之前：预览就是将要写入的内容
            await guardWriteAccess(ctx, {
              toolName: "edit",
              absolutePath,
              mutation: { contentOld: "", contentNew: newString },
              policy,
              signal,
              approvalUi,
            });
            await mkdir(dirname(absolutePath), { recursive: true });
            signal?.throwIfAborted();
            await writeFile(absolutePath, newString, "utf8");
            // 新建文件无需先 read（无处可读），写后记账
            const reads = await trackedRead(
              state,
              readTracking,
              absolutePath,
              snapshotOf(newString),
            );
            const diagnostics = await getService().lspDiagnosticsForFile(absolutePath, ctx.cwd, {
              signal,
            });
            return [
              "Edit applied successfully.",
              { ...reads, diff: "", patch: "", firstChangedLine: 0 },
              diagnostics,
            ] as const;
          }

          let fileStat: Awaited<ReturnType<typeof stat>>;
          try {
            fileStat = await stat(absolutePath);
          } catch {
            throw new Error(`File ${absolutePath} not found`);
          }
          if (fileStat.isDirectory()) {
            throw new Error(`Path is a directory, not a file: ${absolutePath}`);
          }
          try {
            await access(absolutePath, constants.R_OK | constants.W_OK);
          } catch (error: unknown) {
            const msg =
              error instanceof Error && "code" in error && typeof error.code === "string"
                ? `Error code: ${error.code}`
                : String(error);
            throw new Error(`Could not edit file: ${filePath}. ${msg}.`, { cause: error });
          }

          // 指纹校验必须发生在写入之前：未 read 或外部已改动都拒绝编辑
          const rawContent = await readFile(absolutePath, "utf8");
          if (readTracking) {
            await requireCurrentRead(state, absolutePath, rawContent);
          }

          const applied = applyEdit(rawContent, oldString, newString, replaceAll);
          signal?.throwIfAborted();
          await guardWriteAccess(ctx, {
            toolName: "edit",
            absolutePath,
            mutation: { contentOld: rawContent, contentNew: applied.finalContent },
            policy,
            signal,
            approvalUi,
          });
          await writeFile(absolutePath, applied.finalContent, "utf8");
          const reads = await trackedRead(
            state,
            readTracking,
            absolutePath,
            snapshotOf(applied.finalContent),
          );

          const diffOld = normalizeToLF(applied.contentOld);
          const diffNew = normalizeToLF(applied.contentNew);
          const diffResult = generateDiffString(diffOld, diffNew);
          const patch = generateUnifiedPatch(filePath, diffOld, diffNew);
          const diagnostics = await getService().lspDiagnosticsForFile(absolutePath, ctx.cwd, {
            signal,
          });
          return [
            "Edit applied successfully.",
            {
              ...reads,
              diff: diffResult.diff,
              patch,
              firstChangedLine: diffResult.firstChangedLine,
            },
            diagnostics,
          ] as const;
        },
      );

      const text = appendLspDiagnosticText(message, diagnostics.text);
      return {
        content: [{ type: "text" as const, text }],
        details: {
          ...details,
          pendant: {
            subtitle: formatSubtitlePath(
              ctx.cwd,
              absolutePath,
              diagnostics.errorCount,
              diagnostics.warningCount,
            ),
          },
        },
      };
    },
  });
}

// ── write 工具 ───────────────────────────────────────────────────────────────

/**
 * opencode: desiredBom = source.bom || next.bom —— 优先保留原文件 BOM，
 * 否则用新内容自带的 BOM。
 * @param existing - 旧文件前几个字节（undefined 表示文件不存在）
 * @param content - 要写入的完整内容
 */
export function resolveBom(
  existing: Buffer | undefined,
  content: string,
): { bom: string; text: string } {
  const sourceBom =
    existing !== undefined &&
    existing.length >= 3 &&
    existing[0] === 0xef &&
    existing[1] === 0xbb &&
    existing[2] === 0xbf
      ? "\uFEFF"
      : "";
  const { bom: nextBom, text } = stripBom(content);
  return { bom: sourceBom || nextBom, text };
}

function registerWriteTool(
  bus: ToolBus,
  getService: () => LspService,
  policy: RequestPolicy,
  state: ReadsState,
  readTracking: boolean,
  approvalUi: ApprovalUi,
): void {
  bus.register({
    name: "write",
    label: "write",
    description:
      "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    promptSnippet: "Create or overwrite files",
    promptGuidelines: ["Use write only for new files or complete rewrites."],
    parameters: z.object({
      filePath: z
        .string()
        .describe("The path to the file to write (absolute or relative to the working directory)"),
      content: z.string().describe("The content to write to the file"),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { filePath: rawPath, content } = params;
      const absolutePath = resolvePath(ctx.cwd, rawPath);
      const dir = dirname(absolutePath);

      const [message, details, diagnostics] = await withFileMutationQueue(
        absolutePath,
        async () => {
          signal?.throwIfAborted();

          // write 不要求先读过；但若已有读取记录，磁盘内容必须仍是读取时的样子，
          // 否则先重新 read（外部改动过的文件不让盲写覆盖）
          await requireTrackedRead(state, readTracking, absolutePath);

          // opencode: desiredBom = source.bom || next.bom —— 保留原文件 BOM，
          // 否则用新内容自带的 BOM。旧内容整读一次，既是 BOM 的来源，也是审批预览
          // 的「变更前内容」。
          let existing: Buffer | undefined;
          try {
            existing = await readFile(absolutePath);
          } catch {
            // 文件不存在：无旧文件
          }
          const { bom: desiredBom, text: nextText } = resolveBom(existing, content);
          const finalContent = desiredBom + nextText;

          // 审批在算完内容之后、产生副作用（建目录 / 写盘）之前：预览就是将要写入的内容
          await guardWriteAccess(ctx, {
            toolName: "write",
            absolutePath,
            mutation: { contentOld: existing?.toString("utf8") ?? "", contentNew: finalContent },
            policy,
            signal,
            approvalUi,
          });

          await mkdir(dir, { recursive: true });
          signal?.throwIfAborted();
          await writeFile(absolutePath, finalContent, "utf8");
          // 写后记账：紧接着的 edit 不该再要求重新 read
          const reads = await trackedRead(
            state,
            readTracking,
            absolutePath,
            snapshotOf(finalContent),
          );
          const diagnostics = await getService().lspDiagnosticsForFile(absolutePath, ctx.cwd, {
            signal,
          });

          return ["Wrote file successfully.", { ...reads }, diagnostics] as const;
        },
      );

      const text = appendLspDiagnosticText(message, diagnostics.text);
      return {
        content: [{ type: "text" as const, text }],
        details: {
          ...details,
          pendant: {
            subtitle: formatSubtitlePath(
              ctx.cwd,
              absolutePath,
              diagnostics.errorCount,
              diagnostics.warningCount,
            ),
          },
        },
      };
    },
  });
}

// ── 入口 ─────────────────────────────────────────────────────────────────────

/**
 * 已读记账片段：开启时记录已读并返回可直接展开进工具 `details` 的 `reads`，
 * `fileIoReadTracking` 关闭时返回空对象，结果里就没有 `details.reads`。
 */
async function trackedRead(
  state: ReadsState,
  readTracking: boolean,
  filePath: string,
  snapshot: FileSnapshot,
): Promise<{ reads?: Record<string, FileSnapshot> }> {
  return readTracking ? { reads: await recordRead(state, filePath, snapshot) } : {};
}

/** 读后未变的写前校验：只在已读记账开启时生效。 */
async function requireTrackedRead(
  state: ReadsState,
  readTracking: boolean,
  filePath: string,
): Promise<void> {
  if (readTracking) {
    await requireUnchangedRead(state, filePath);
  }
}

function registerFileTools(
  bus: ToolBus,
  getService: () => LspService,
  policy: RequestPolicy,
  state: ReadsState,
  readTracking = true,
  approvalUi: ApprovalUi = "select",
): void {
  registerReadTool(bus, getService, state, readTracking);
  registerEditTool(bus, getService, policy, state, readTracking, approvalUi);
  registerWriteTool(bus, getService, policy, state, readTracking, approvalUi);
  // lsp-rename / inspect 工具由 manager 的 onEnabled 回调注册，不在这里注册。
}

export interface OpencodeFileToolOptions extends LspServiceOptions {
  /** 与 bash runtime 共享的非沙盒请求策略；独立入口不传，自建一份。 */
  policy?: RequestPolicy;
  /** 聚合入口注入的总线（与同入口其他模块共享）；独立入口不传，自建一份。 */
  bus?: ToolBus;
  /** 聚合入口注入的共享 LSP manager（与另一套文件工具集共享同一份）。 */
  manager?: LspManager;
  /**
   * 是否维护 read-before-write 记账（已读快照、读后未变校验、details.reads 回放），
   * 来自 `personalExtensions.fileIoReadTracking`；缺省 true。
   */
  readTracking?: boolean;
  /** 写保护与 lsp-rename 审批的交互模式，来自 `personalExtensions.approvalUi`；缺省 select。 */
  approvalUi?: ApprovalUi;
  /**
   * 注入固定的 settings 来源（如测试指向必然不存在的路径以取默认配置）；
   * 缺省读用户 settings.json。
   */
  settingsPath?: string;
}

/** 一套文件工具集：reads state 归实例所有，LSP 与请求策略可以由入口注入共享。 */
export interface OpencodeFileToolset {
  register(bus: ToolBus): void;
  onLspEnabled(bus: ToolBus, service: LspService): void;
  restoreReads(ctx: ExtensionContext): void;
  /** 与工具共用的已读记账：codemode 的 fs 原语拿它做 stale 保护（两边互通）。 */
  readonly reads: ReadsState;
}

/**
 * 创建文件工具集。入口在会话启动、知道本会话模型之后再调用 `register`。
 */
export function createOpencodeFileTools(
  pi: ExtensionAPI,
  options?: OpencodeFileToolOptions,
): OpencodeFileToolset {
  // 聚合入口注入与 bash runtime 共享的那一份；独立入口自建并靠 pi.events 跟随
  // 同一开关。
  const policy = options?.policy ?? createRequestPolicy(pi.events);
  const state = createReadsState();
  const readTracking = options?.readTracking ?? true;
  const approvalUi = options?.approvalUi ?? "select";
  // 聚合入口注入自己的总线（与同入口其他模块共享）；独立入口自建一份。
  const bus = options?.bus ?? createToolRegistration(pi).bus;

  const toolset: OpencodeFileToolset = {
    register(currentBus) {
      registerFileTools(
        currentBus,
        () => manager.mustLazyGetService(),
        policy,
        state,
        readTracking,
        approvalUi,
      );
    },

    onLspEnabled(currentBus, service) {
      registerLspRenameTool(currentBus, service, {
        policy,
        approvalUi,
        ...(readTracking && {
          recordReads: (applied: readonly AppliedFileEdit[]) =>
            recordReads(
              state,
              applied.map((fileEdit) => ({
                path: fileEdit.path,
                snapshot: snapshotOf(fileEdit.newText),
              })),
            ),
        }),
      });
      registerLspInspectTools(currentBus, service);
    },

    // 扩展实例在进程启动 / /reload / /new / /resume / /fork 时重建，内存里的已读
    // 记账随之丢失，这里从当前分支的历史工具结果恢复；digest 仍是当时的值，文件
    // 若在此期间被外部修改，edit 时的指纹对比照样要求重新 read。
    restoreReads(ctx) {
      if (readTracking) {
        restoreReads(state, ctx.sessionManager, READS_TOOL_NAMES);
      }
    },

    reads: state,
  };

  const manager =
    options?.manager ??
    createLspManager(
      pi,
      { onEnabled: (_pi, service) => toolset.onLspEnabled(bus, service) },
      options,
    );

  return toolset;
}

/** 独立入口：创建文件工具集并在每次会话启动时注册。 */
export default function opencodeFileTools(
  pi: ExtensionAPI,
  options?: OpencodeFileToolOptions,
): void {
  const registration = createToolRegistration(pi, options?.settingsPath);
  const toolset = createOpencodeFileTools(pi, {
    ...options,
    bus: registration.bus,
    readTracking: registration.config.fileIoReadTracking,
    approvalUi: registration.config.approvalUi,
  });

  pi.on("session_start", (_event, ctx) => {
    toolset.restoreReads(ctx);
  });
  // rewind / 树内跳转走 branch()，只发 session_tree：重放当前分支，丢弃被抛弃
  // 分支的记账，避免 state 与当前分支脱节。
  pi.on("session_tree", (_event, ctx) => {
    toolset.restoreReads(ctx);
  });
  registration.onSessionStart(() => {
    toolset.register(registration.bus);
  });
}
