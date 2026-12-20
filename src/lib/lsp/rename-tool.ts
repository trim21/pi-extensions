/**
 * lsp-rename 工具壳，由 claude-code / opencode 两个工具集共享注册。
 *
 * rename 的纯逻辑（候选枚举、同名消歧、WorkspaceEdit 展开）在 ./rename.ts，
 * 这里只负责工具注册与执行编排：按行内候选逐个探测 → canonicalizeEdit 分组
 * 消歧 → expandWorkspaceEdit 内存展开 → 审批 → 写盘 → 诊断。
 *
 * 两个工具集行为一致，唯一差异是 reads 记账：跟踪已读快照的工具集通过
 * hooks.recordReads 把重命名文件标记为已读并随 details 持久化；不跟踪
 * 该状态的工具集不传 hook。
 */

import { readFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { generateDiffString, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

import { resolvePathArg } from "../path.js";
import type { ToolPendant } from "../pendant.ts";
import type { RequestPolicy } from "../request-policy.js";
import type { ToolBus } from "../tool-bus.js";
import { guardWriteAccess } from "../write-guard.js";
import { RenameNotPossibleError } from "./client.js";
import type { LspService } from "./lsp.js";
import {
  type AppliedFileEdit,
  canonicalizeEdit,
  expandWorkspaceEdit,
  type LspPosition,
  symbolCandidates,
} from "./rename.js";

export interface LspRenameOptions {
  /** 调用方所在扩展入口的非沙盒请求策略（与文件工具的 write-guard 同一份）。 */
  policy: RequestPolicy;
  /**
   * rename 落盘后对每个被修改文件做已读记账；返回的 map 随 details.reads
   * 持久化，供 session 恢复时重放。不跟踪已读状态的工具集不提供该 hook。
   */
  recordReads?: (applied: readonly AppliedFileEdit[]) => Promise<Record<string, unknown>>;
}

/**
 * 在 per-file mutation queue 内重新读盘再写：展开到写盘之间若文件被其他写工具
 * 改动，拒绝覆盖（多文件 rename 可能已有前序文件落盘，不回滚）。
 */
export async function writeRenamedFile(fileEdit: AppliedFileEdit): Promise<void> {
  await withFileMutationQueue(fileEdit.path, async () => {
    const current = await readFile(fileEdit.path, "utf8");
    if (current !== fileEdit.oldText) {
      throw new Error(
        `File has been modified since the rename was prepared: ${fileEdit.path}. Re-run the rename.`,
      );
    }
    await writeFile(fileEdit.path, fileEdit.newText, "utf8");
  });
}

const LSP_RENAME_PROMPT = readFileSync(
  fileURLToPath(new URL("lsp-rename.md", import.meta.url)),
  "utf8",
).trim();

export function registerLspRenameTool(
  bus: ToolBus,
  service: LspService,
  options: LspRenameOptions,
): void {
  bus.register({
    name: "lsp-rename",
    label: "Lsp Rename",
    description:
      "Rename a code symbol and update all references across the workspace via LSP. Writes the affected files and returns per-file diffs plus post-rename diagnostics; use lsp-find-reference first to confirm scope.",
    promptSnippet: "Workspace-wide symbol rename via LSP",
    promptGuidelines: [LSP_RENAME_PROMPT],
    parameters: z.object({
      file_path: z
        .string()
        .describe(
          "A file containing the symbol (absolute path, or relative / ~/ path resolved against the session cwd)",
        ),
      line: z.coerce
        .number()
        .int()
        .min(1)
        .describe(
          "1-based line number where the symbol appears (any occurrence works, not only the definition)",
        ),
      symbol: z.string().min(1).describe("The symbol's name exactly as it appears on that line"),
      new_name: z.string().min(1).describe("The new name for the symbol"),
      character: z.coerce
        .number()
        .int()
        .min(1)
        .describe(
          "1-based character offset of the symbol on that line. Only needed when the tool reports an ambiguity error on this line",
        )
        .optional(),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();

      const filePath = resolvePathArg(ctx.cwd, params.file_path);
      let content: string;
      try {
        await stat(filePath);
        content = await readFile(filePath, "utf8");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          throw new Error(`File does not exist: ${filePath}`, { cause: error });
        }
        throw error;
      }

      const notify = (message: string, level: "info" | "warning" | "error") =>
        ctx.ui.notify(message, level);
      const requestOptions = { notify, signal };

      // ── 按 symbol 名枚举行内候选，逐候选探测与消歧 ────────────────────────
      const candidates = symbolCandidates(
        content,
        params.line - 1,
        params.symbol,
        params.character === undefined ? undefined : params.character - 1,
      );
      if (candidates.length === 0) {
        throw new Error(
          `Symbol "${params.symbol}" not found on line ${params.line} of ${filePath}. Read the file again and locate the symbol.`,
        );
      }
      // 探测结果必须与候选成对记录：失败的候选不会进 successes，若按下标去取，
      // 后面的成功结果会被错配给前面的候选——消歧提示就会指向别的符号的列号。
      const successes: {
        candidate: LspPosition;
        result: Awaited<ReturnType<typeof service.rename>>;
      }[] = [];
      const notPossibleErrors: string[] = [];
      for (const candidate of candidates) {
        signal?.throwIfAborted();
        try {
          const result = await service.rename({
            file: filePath,
            cwd: ctx.cwd,
            line: candidate.line,
            character: candidate.character,
            newName: params.new_name,
            options: requestOptions,
          });
          successes.push({ candidate, result });
        } catch (error) {
          if (error instanceof RenameNotPossibleError) {
            notPossibleErrors.push(error.message);
            continue;
          }
          throw error;
        }
      }
      if (successes.length === 0) {
        throw new RenameNotPossibleError(
          notPossibleErrors.length > 0
            ? notPossibleErrors.join("; ")
            : `no renameable symbol "${params.symbol}" on line ${params.line} of ${filePath}`,
        );
      }

      // 同一符号的多次出现编辑集合一致；不一致即为不同符号 → 要求补 character
      const groups = new Map<
        string,
        { result: (typeof successes)[number]["result"]; candidates: LspPosition[] }
      >();
      for (const { candidate, result: probe } of successes) {
        const key = canonicalizeEdit(probe.edit);
        const group = groups.get(key);
        if (group) {
          group.candidates.push(candidate);
        } else {
          groups.set(key, { result: probe, candidates: [candidate] });
        }
      }
      if (groups.size > 1) {
        const listing = [...groups.values()]
          .map((group) =>
            group.candidates
              .map(
                (candidate) =>
                  `- line ${candidate.line + 1}, column ${candidate.character + 1} (rename target: ${group.result.placeholder ?? "unknown"})`,
              )
              .join("\n"),
          )
          .join("\n");
        throw new Error(
          `Ambiguous rename target on line ${params.line} of ${filePath}: several distinct symbols share the name "${params.symbol}". Retry with 'character' (1-based) to pick one:\n${listing}`,
        );
      }
      const firstGroup = [...groups.values()].at(0);
      if (!firstGroup) {
        throw new Error("LSP rename returned no target");
      }
      const { result } = firstGroup;

      // ── 内存展开 → 审批 → 写盘 → 诊断 ────────────────────────────────────
      signal?.throwIfAborted();
      const applied = await expandWorkspaceEdit(result.edit, (path) => readFile(path, "utf8"));
      if (applied.length === 0) {
        throw new Error("LSP rename returned no edits");
      }
      // 先逐个文件审批、再逐个写盘：用户在第二个文件上拒绝时不该留下半个 rename。
      // 变更前后内容已由 expandWorkspaceEdit 在内存里算好，审批框展示的就是要写入的
      // 内容；展开与写盘之间若有其他写工具改动，由 writeRenamedFile 在队列内复查。
      for (const fileEdit of applied) {
        await guardWriteAccess(ctx, {
          toolName: "lsp-rename",
          absolutePath: fileEdit.path,
          mutation: { contentOld: fileEdit.oldText, contentNew: fileEdit.newText },
          policy: options.policy,
          signal,
        });
      }

      const diffs: string[] = [];
      for (const fileEdit of applied) {
        await writeRenamedFile(fileEdit);
        diffs.push(
          `### ${fileEdit.path} (${fileEdit.changeCount} edit(s))\n\n\`\`\`diff\n${generateDiffString(fileEdit.oldText, fileEdit.newText).diff}\n\`\`\``,
        );
      }
      const reads =
        options.recordReads === undefined ? undefined : await options.recordReads(applied);

      let diagnosticText = "";
      for (const fileEdit of applied) {
        signal?.throwIfAborted();
        const diagnostics = await service.lspDiagnosticsForFile(fileEdit.path, ctx.cwd, {
          notify,
          signal,
        });
        if (diagnostics.text !== "") {
          diagnosticText += `${diagnostics.text}\n`;
        }
      }

      const renamed =
        result.placeholder === undefined || result.placeholder === params.new_name
          ? `to '${params.new_name}'`
          : `'${result.placeholder}' -> '${params.new_name}'`;
      const summary = `Renamed ${renamed} across ${applied.length} file(s).`;
      const text =
        diagnosticText === ""
          ? summary
          : `${summary}\n\nLSP diagnostics detected in renamed files:\n${diagnosticText.trimEnd()}`;

      return {
        content: [{ type: "text" as const, text }],
        details: {
          ...(reads !== undefined && { reads }),
          pendant: {
            title: "lsp-rename",
            subtitle: `${renamed} · ${applied.length} file(s)`,
            markdown: diffs.join("\n\n"),
          } satisfies ToolPendant,
        },
      };
    },
  });
}
