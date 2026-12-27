/**
 * AFT 感知工具：aft_outline / aft_zoom / aft_callgraph / aft_search。
 *
 * 全部只读，不经过写路径；路径参数在本地解析后透传给 AFT bridge，
 * 由 Rust 侧（tree-sitter 符号表 / trigram 索引 / 调用图）计算。
 */

import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  type AftProjectTransport,
  coerceBoolean,
  coerceOptionalInt,
  coerceTargetParam,
  formatCallgraphSections,
  PLAIN_CALLGRAPH_THEME,
  semanticIndexStatusKind,
  type StatusSnapshot,
} from "@cortexkit/aft-bridge";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { z } from "zod";

import { formatDisplayPath, formatSubtitlePath, resolvePathArg } from "../lib/path.js";
import { type ToolPendant } from "../lib/pendant.js";
import { defineStructuredTool, type ToolBus } from "../lib/tool-bus.js";
import { booleanParam, zodStructuredResult } from "../lib/zod-tool.js";
import {
  type AftState,
  callAftTool,
  resolveSessionId,
  SEMANTIC_INDEX_WAIT_TIMEOUT_MS,
} from "./bridge.js";
import {
  aftCallgraphStructuredSchema,
  aftOutlineStructuredSchema,
  aftSearchStructuredSchema,
  aftZoomStructuredSchema,
} from "./schemas.js";

/** 工具使用指南，以 markdown 形式维护，读起来像文档。 */
const OUTLINE_PROMPT = readFileSync(
  fileURLToPath(new URL("outline.md", import.meta.url)),
  "utf8",
).trim();
const ZOOM_PROMPT = readFileSync(fileURLToPath(new URL("zoom.md", import.meta.url)), "utf8").trim();
const CALLGRAPH_PROMPT = readFileSync(
  fileURLToPath(new URL("callgraph.md", import.meta.url)),
  "utf8",
).trim();
const SEARCH_PROMPT = readFileSync(
  fileURLToPath(new URL("search.md", import.meta.url)),
  "utf8",
).trim();
/**
 * 四个工具共用的使用准则，挂在结构入口 aft_outline 上注入一次：pi 的
 * promptGuidelines 是 per-tool 的，而这条讲的是整个 AFT 工具集的分工。
 */
const AFT_GUIDELINES = readFileSync(
  fileURLToPath(new URL("guidelines.md", import.meta.url)),
  "utf8",
).trim();

export interface AftToolContext {
  /** 当前 session 的 bridge 状态；session 未初始化时抛错。 */
  getState(): AftState;
}

function bridgeFor(ctx: AftToolContext): AftProjectTransport {
  const { pool } = ctx.getState();
  return pool.pool.getBridge(pool.projectRoot);
}

/**
 * 丢弃 undefined 与空白字符串字段：bridge 参数经 JSON.stringify 发给 Rust 侧，
 * 「缺 key」与「空字符串」在 Rust 端语义不同，这里把空串统一归一成缺省。
 * false / 空数组等是合法取值，保留。
 */
export function compactArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(
      ([, value]) => value !== undefined && !(typeof value === "string" && value.trim() === ""),
    ),
  );
}

/**
 * 结构化载荷的原始值：引擎自己的响应字段（去掉 envelope 的 request id）给脚本，外加我们
 * 渲染的文本。引擎的 `success` / `code` 保留在载荷里——软失败（symbol_not_found、
 * callgraph_building、search_lanes_unavailable）是「工具跑成了、引擎给出否定答案」，
 * 脚本据 `code` 分支，而不是被当成调用异常。schema 只声明我们确证过的字段，引擎多发的
 * 未声明字段在复核时被剥掉，因此这里只拼值，类型正确性由 schema 的解析负责。
 */
function aftPayloadValue(response: Record<string, unknown>, text: string): Record<string, unknown> {
  const value: Record<string, unknown> = { ...response, text };
  // envelope 的 request id 是传输层的事，不进载荷
  delete value.id;
  return value;
}

/** 人类视角的调用记录：input params + 与 LLM 相同的输出结果。 */
function buildPendantMarkdown(params: {
  title: string;
  input: unknown;
  output: string;
  truncated?: boolean;
}): string {
  const lines = [
    `## ${params.title}`,
    "",
    "**Input**",
    "",
    "```json",
    JSON.stringify(params.input, null, 2),
    "```",
    "",
    "**Output**",
    "",
    params.output,
  ];
  if (params.truncated) {
    lines.push("", "_输出已截断_");
  }
  return lines.join("\n").trim();
}

const OutlineParams = z.object({
  target: z
    .string()
    .describe(
      "要 outline 的对象：文件路径或目录路径。只接受单个 target；目录遍历上限由引擎决定（当前 10000 个文件）。",
    ),
  files: booleanParam()
    .describe(
      "为 true 时 target 必须是目录，返回带语言/符号数/字节大小的扁平文件树，而非符号大纲。默认：target 为目录时 true，为文件时 false。",
    )
    .optional(),
  includeTests: booleanParam()
    .describe("目录符号大纲（files: false）模式：包含测试文件。默认 false。")
    .optional(),
});

export function registerOutlineTool(bus: ToolBus, ctx: AftToolContext): void {
  bus.register(
    defineStructuredTool({
      name: "aft_outline",
      label: "aft_outline",
      description: [
        "输出代码文件、目录的结构化大纲：函数/类/类型等符号及其行号范围；Markdown/HTML 返回标题层级。",
        "用它在读取具体内容之前先了解文件结构。",
        "深入了解某个符号用 aft_zoom；看跨文件调用关系用 aft_callgraph。",
        "target 支持：文件路径（带签名的符号大纲）、目录路径（遍历上限由引擎决定，当前 10000 文件）。只接受单个 target。",
        "target 为目录时默认返回扁平文件树（语言、顶层符号数、字节大小）；传 files: false 可改回符号大纲。",
      ].join("\n"),
      promptSnippet: "Output structural outline of a file/directory",
      promptGuidelines: [OUTLINE_PROMPT, AFT_GUIDELINES],
      parameters: OutlineParams,
      structuredSchema: aftOutlineStructuredSchema,
      async execute(_id, params: z.infer<typeof OutlineParams>, signal, _onUpdate, extCtx) {
        const target = coerceTargetParam(params.target);
        if (typeof target !== "string" || target.length === 0) {
          throw new Error("'target' must be a single path (array targets are not supported)");
        }
        const resolved = resolvePathArg(extCtx.cwd, target);
        let filesMode = coerceBoolean(params.files);
        if (params.files === undefined) {
          const stats = await stat(resolved).catch(() => null);
          filesMode = stats?.isDirectory() ?? false;
        }
        const rawArgs = compactArgs({
          target: resolved,
          files: filesMode || undefined,
          includeTests: params.includeTests,
        });

        const subtitle = buildOutlineSubtitle(extCtx.cwd, target);

        const { text, response } = await callAftTool(
          bridgeFor(ctx),
          "outline",
          rawArgs,
          resolveSessionId(extCtx),
          undefined,
          AFT_SOFT_CODES,
          signal,
        );
        const truncated = response.truncated === true;
        return {
          content: [{ type: "text", text }],
          details: {
            truncated,
            params,
            pendant: {
              subtitle,
            } satisfies ToolPendant,
          },
          structuredResult: zodStructuredResult(
            aftOutlineStructuredSchema,
            aftPayloadValue(response, text),
          ),
        };
      },
    }),
  );
}

/** 构建 aft_outline pendant 的 subtitle：`target="…"`（路径过长时显示上一级目录加文件名）。 */
export function buildOutlineSubtitle(cwd: string, target: string): string {
  return `target="${formatSubtitlePath(cwd, resolvePathArg(cwd, target))}"`;
}

const ZoomParams = z.object({
  path: z.string().describe("文件路径（绝对或相对项目根）"),
  symbols: z
    .union([z.string(), z.array(z.string())])
    .describe("符号名（代码）或标题文本；字符串或数组（同文件批量查询）。")
    .optional(),
  contextLines: z
    .union([z.number().min(1), z.string()])
    .describe("符号前后上下文行数（默认 3）")
    .optional(),
  callgraph: booleanParam()
    .describe("附带调用图标注（同文件内 calls-out / called-by）。默认 false 保持输出精简。")
    .optional(),
});

export function registerZoomTool(bus: ToolBus, ctx: AftToolContext): void {
  bus.register(
    defineStructuredTool({
      name: "aft_zoom",
      label: "aft_zoom",
      description: [
        "查看命名符号（函数/类/类型）的完整源码，或 Markdown/HTML 的标题段落内容。",
        "需要理解某个具体符号时用它（读整个文件用 read）。",
        "callgraph: true 时附带同文件内的调用关系标注。",
        "同文件多符号用 `symbols` 数组。",
      ].join("\n"),
      promptSnippet: "Inspect the full source of a named symbol",
      promptGuidelines: [ZOOM_PROMPT],
      parameters: ZoomParams,
      structuredSchema: aftZoomStructuredSchema,
      async execute(_id, params: z.infer<typeof ZoomParams>, signal, _onUpdate, extCtx) {
        const rawArgs = compactArgs({
          filePath: resolvePathArg(extCtx.cwd, params.path),
          symbols: params.symbols,
          contextLines: coerceOptionalInt(
            params.contextLines,
            "contextLines",
            1,
            Number.MAX_SAFE_INTEGER,
          ),
          callgraph: coerceBoolean(params.callgraph) || undefined,
        });

        const subtitle = buildZoomSubtitle(extCtx.cwd, params);

        const { text, response } = await callAftTool(
          bridgeFor(ctx),
          "zoom",
          rawArgs,
          resolveSessionId(extCtx),
          undefined,
          AFT_SOFT_CODES,
          signal,
        );
        const truncated = response.truncated === true;
        return {
          content: [{ type: "text", text }],
          details: {
            truncated,
            params,
            pendant: {
              subtitle,
              markdown: buildPendantMarkdown({
                title: "aft_zoom",
                input: params,
                output: text,
                truncated,
              }),
            } satisfies ToolPendant,
          },
          structuredResult: zodStructuredResult(
            aftZoomStructuredSchema,
            aftPayloadValue(response, text),
          ),
        };
      },
    }),
  );
}

/** 构建 aft_zoom pendant 的 subtitle：`path="…" symbol="…"`。 */
export function buildZoomSubtitle(
  cwd: string,
  params: z.infer<typeof ZoomParams>,
): string | undefined {
  const symbols = params.symbols;
  const symbolStr = Array.isArray(symbols) ? symbols.join(", ") : symbols;
  const pathPart = `path="${formatDisplayPath(cwd, resolvePathArg(cwd, params.path))}"`;
  return symbolStr ? `${pathPart} symbol="${symbolStr}"` : pathPart;
}

const CALLGRAPH_OPS = [
  "call_tree",
  "callers",
  "trace_to",
  "trace_to_symbol",
  "impact",
  "trace_data",
] as const;

const CallgraphParams = z.object({
  op: z.enum(CALLGRAPH_OPS).describe("导航操作"),
  path: z.string().describe("包含目标符号的源文件（绝对或相对项目根）"),
  symbol: z.string().describe("要分析的符号名"),
  depth: z
    .union([z.number().min(1), z.string()])
    .describe("调用图最大遍历深度")
    .optional(),
  expression: z.string().describe("要追踪的表达式（op=trace_data 必填）").optional(),
  toSymbol: z.string().describe("目标符号（op=trace_to_symbol 必填）").optional(),
  toPath: z.string().describe("目标文件（toSymbol 存在歧义时指定）").optional(),
  includeTests: booleanParam().describe("callers/路径中包含测试文件。默认 false。").optional(),
  includeUnresolved: booleanParam()
    .describe("逐个显示未解析的外部/stdlib 调用。默认折叠为每父节点一条摘要。")
    .optional(),
});

/** 引擎的否定答案：这些码是一等结果，不应变成调用失败。 */
const AFT_SOFT_CODES = new Set([
  "symbol_not_found",
  "callgraph_building",
  "search_lanes_unavailable",
]);

/** 只读导航的合法"否定答案"：符号未定义或索引仍在构建——返回文本而非报错。 */
const CALLGRAPH_SOFT_CODES = new Set(["symbol_not_found", "callgraph_building"]);

/**
 * callgraph 查询的 building 重试总预算与间隔。Rust 侧内联等待窗口
 * （AFT_CALLGRAPH_BUILD_WAIT_MS）覆盖不到的场景会秒回 callgraph_building：
 * 语义索引冷种子 gate 激活期间 callgraph 冷构建被 defer（大仓库可持续数分钟），
 * 以及冷构建本身超过内联窗口。这里在扩展侧重试，预算耗尽才把 building
 * 文本交给模型。
 */
const CALLGRAPH_BUILD_RETRY_BUDGET_MS = 90_000;
const CALLGRAPH_BUILD_RETRY_INTERVAL_MS = 3_000;

export async function callCallgraphWithBuildRetry(
  bridge: AftProjectTransport,
  rawArgs: Record<string, unknown>,
  extCtx: ExtensionContext,
  signal?: AbortSignal,
  timing?: { budgetMs: number; intervalMs: number },
): Promise<{ text: string; response: Record<string, unknown> }> {
  const budgetMs = timing?.budgetMs ?? CALLGRAPH_BUILD_RETRY_BUDGET_MS;
  const intervalMs = timing?.intervalMs ?? CALLGRAPH_BUILD_RETRY_INTERVAL_MS;
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (signal?.aborted) {
      throw new Error("callgraph request aborted");
    }
    const { text, response } = await callAftTool(
      bridge,
      "callgraph",
      rawArgs,
      resolveSessionId(extCtx),
      undefined,
      CALLGRAPH_SOFT_CODES,
      signal,
    );
    const code = typeof response.code === "string" ? response.code : "";
    if (code !== "callgraph_building" || Date.now() >= deadline) {
      return { text, response };
    }
    await sleep(intervalMs);
  }
}

export function registerCallgraphTool(bus: ToolBus, ctx: AftToolContext): void {
  bus.register(
    defineStructuredTool({
      name: "aft_callgraph",
      label: "aft_callgraph",
      description: [
        "基于真实调用图回答代码关系问题（谁调用我、影响面、调用链），替代 grep + read 的链条式排查。",
        "op 语义：callers=调用点（改名/改签名前用）；impact=影响面（改一个符号会波及谁）；",
        "call_tree=该函数调用了什么；trace_to=从入口如何执行到某符号；",
        "trace_to_symbol=两符号间最短路径（需 toSymbol，歧义时需 toPath）；trace_data=追踪值在参数/赋值间的流转（需 expression）。",
        "标记：~ = 仅按名字解析的边（可能指向同名符号）；[unresolved] = 未解析到定义的调用点。",
      ].join("\n"),
      promptSnippet: "Call graph and data-flow navigation",
      promptGuidelines: [CALLGRAPH_PROMPT],
      parameters: CallgraphParams,
      structuredSchema: aftCallgraphStructuredSchema,
      async execute(_id, params: z.infer<typeof CallgraphParams>, signal, _onUpdate, extCtx) {
        const rawArgs = compactArgs({
          op: params.op,
          filePath: resolvePathArg(extCtx.cwd, params.path),
          symbol: params.symbol,
          depth: coerceOptionalInt(params.depth, "depth", 1, Number.MAX_SAFE_INTEGER),
          expression: params.expression,
          toSymbol: params.toSymbol,
          toFile: params.toPath ? resolvePathArg(extCtx.cwd, params.toPath) : undefined,
          includeTests: params.includeTests,
          includeUnresolved: params.includeUnresolved,
        });

        const { text, response } = await callCallgraphWithBuildRetry(
          bridgeFor(ctx),
          rawArgs,
          extCtx,
          signal,
        );
        const out =
          text ||
          formatCallgraphSections(params.op, response, PLAIN_CALLGRAPH_THEME, {
            includeUnresolved: coerceBoolean(params.includeUnresolved),
          }).join("\n");
        const truncated = response.truncated === true;
        return {
          content: [{ type: "text", text: out }],
          details: {
            truncated,
            pendant: {
              markdown: buildPendantMarkdown({
                title: "aft_callgraph",
                input: params,
                output: out,
                truncated,
              }),
            } satisfies ToolPendant,
          },
          structuredResult: zodStructuredResult(
            aftCallgraphStructuredSchema,
            aftPayloadValue(response, out),
          ),
        };
      },
    }),
  );
}

/**
 * Rust 侧 status 快照里语义索引构建进度（SemanticHealthComponentSnapshot 的
 * Building 分支）。上游控制的 schema：只声明真正读取的字段，未声明键忽略。
 *
 * data layer 的 meaning plane 用 `chunks` / `chunks_embedded` /
 * `files` / `files_embedded` 报进度；旧索引用 `embedded_chunks` /
 * `total_chunks` / `current_batch` / `total_batches`。两套都接。
 * data layer 的 `chunks` 只统计已经切过 chunk 的文件，剩余文件的 chunk
 * 数还没算进去，所以展示进度时优先用有固定分母的 files。
 */
const semanticIndexProgressSchema = Type.Object({
  // Rust 侧状态值：health report 用 "building"，subc 状态推送用 "loading"，
  // 已建索引刷新文件期间用 "refreshing"。
  status: Type.Union([
    Type.Literal("building"),
    Type.Literal("loading"),
    Type.Literal("refreshing"),
  ]),
  stage: Type.Optional(Type.String()),
  embedded_chunks: Type.Optional(Type.Integer()),
  total_chunks: Type.Optional(Type.Integer()),
  current_batch: Type.Optional(Type.Integer()),
  total_batches: Type.Optional(Type.Integer()),
  files: Type.Optional(Type.Integer()),
  files_embedded: Type.Optional(Type.Integer()),
  chunks: Type.Optional(Type.Integer()),
  chunks_embedded: Type.Optional(Type.Integer()),
  entries_done: Type.Optional(Type.Integer()),
  entries_total: Type.Optional(Type.Integer()),
  /** 本轮填充是否在进行中；false 而状态仍是 progress 表示平面只是没标成 ready。 */
  filling: Type.Optional(Type.Boolean()),
  /** 本轮填充在等同仓库的另一次填充发布。 */
  waiting_for_another_fill: Type.Optional(Type.Boolean()),
  /** 上一次填充的失败原因，填充成功后清除。 */
  error: Type.Optional(Type.String()),
});

type SemanticIndexProgress = Static<typeof semanticIndexProgressSchema>;

/** 解析快照里的语义索引构建进度；非构建中或形状不符返回 undefined（不显示）。 */
function parseSemanticIndexProgress(snapshot: StatusSnapshot): SemanticIndexProgress | undefined {
  const raw = snapshot.semantic_index;
  if (raw === undefined) {
    return undefined;
  }
  try {
    return Value.Parse(semanticIndexProgressSchema, raw);
  } catch {
    return undefined;
  }
}

interface SemanticProgressCounts {
  readonly unit: "files" | "chunks";
  readonly done: number;
  readonly total: number;
}

function semanticProgressCounts(
  progress: SemanticIndexProgress,
): SemanticProgressCounts | undefined {
  if (progress.files_embedded !== undefined && progress.files !== undefined && progress.files > 0) {
    return { unit: "files", done: progress.files_embedded, total: progress.files };
  }
  const chunksDone = progress.chunks_embedded ?? progress.embedded_chunks;
  const chunksTotal = progress.chunks ?? progress.total_chunks;
  if (chunksDone !== undefined && chunksTotal !== undefined && chunksTotal > 0) {
    return { unit: "chunks", done: chunksDone, total: chunksTotal };
  }
  return undefined;
}

function semanticIndexProgressParts(progress: SemanticIndexProgress): string[] {
  const parts = [`语义索引构建中${progress.stage === undefined ? "" : ` (${progress.stage})`}`];
  const counts = semanticProgressCounts(progress);
  if (counts !== undefined) {
    const percent = Math.min(100, Math.round((counts.done / counts.total) * 100));
    parts.push(`${counts.done}/${counts.total} ${counts.unit} (${percent}%)`);
  }
  if (
    progress.current_batch !== undefined &&
    progress.total_batches !== undefined &&
    progress.total_batches > 0
  ) {
    parts.push(`batch ${progress.current_batch}/${progress.total_batches}`);
  }
  if (
    progress.entries_done !== undefined &&
    progress.entries_total !== undefined &&
    progress.entries_total > 0
  ) {
    parts.push(`${progress.entries_done}/${progress.entries_total}`);
  }
  if (progress.error !== undefined) {
    parts.push(`上次填充失败: ${progress.error}`);
  }
  return parts;
}

/** status 快照 → 一行构建进度文本（不含 ETA）。 */
export function formatSemanticIndexProgress(snapshot: StatusSnapshot): string | undefined {
  const progress = parseSemanticIndexProgress(snapshot);
  if (progress === undefined) {
    return undefined;
  }
  return semanticIndexProgressParts(progress).join(" · ");
}

/** eta 速率估计的滑动窗口：只看最近这段时间的样本，丢弃更早的。 */
const ETA_WINDOW_MS = 15_000;
/** 样本跨度过短时速率噪声太大（快照约每秒一条），不显示 ETA。 */
const ETA_MIN_WINDOW_MS = 3_000;
/** 滑动窗口里最多保留的样本数，防快照异常密集时无界增长。 */
const ETA_MAX_SAMPLES = 30;

interface EtaSample {
  readonly at: number;
  readonly done: number;
  readonly unit: SemanticProgressCounts["unit"];
  readonly stage: string | undefined;
}

function formatEta(ms: number): string {
  // 取整到 5s 粒度，避免给出虚假的精确感。
  const seconds = Math.max(5, Math.round(ms / 1000 / 5) * 5);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`;
}

/**
 * 带剩余时间估计的进度格式化器。基于快照序列做滑动窗口速率外推
 * （embedding 批次速率受远端 API 波动影响并非线性，窗口越近越准）。
 * 总数变化只影响分母，批次处理速率不变，直接用新 total 重算 ETA，
 * 不清空样本；仅 stage 变化（换工作内容）、计数单位变化或 done 回退
 * （watcher 重建）时重置。工厂 + 闭包持有状态：每次工具调用 / CLI
 * 运行创建独立实例。
 */
export function createSemanticIndexProgressFormatter(options?: {
  now?: () => number;
}): (snapshot: StatusSnapshot) => string | undefined {
  const now = options?.now ?? Date.now;
  let samples: EtaSample[] = [];

  return (snapshot: StatusSnapshot): string | undefined => {
    const progress = parseSemanticIndexProgress(snapshot);
    if (progress === undefined) {
      return undefined;
    }
    const parts = semanticIndexProgressParts(progress);

    const counts = semanticProgressCounts(progress);
    const { stage } = progress;
    const last = samples.at(-1);
    if (last !== undefined && last.stage !== stage) {
      samples = [];
    }
    if (counts !== undefined) {
      const previous = samples.at(-1);
      if (
        previous !== undefined &&
        (previous.unit !== counts.unit || counts.done < previous.done)
      ) {
        samples = [];
      }
      const at = now();
      samples.push({ at, done: counts.done, unit: counts.unit, stage });
      samples = samples.filter((sample) => at - sample.at <= ETA_WINDOW_MS);
      if (samples.length > ETA_MAX_SAMPLES) {
        samples = samples.slice(-ETA_MAX_SAMPLES);
      }
    }

    const first = samples.at(0);
    const current = samples.at(-1);
    if (
      first !== undefined &&
      current !== undefined &&
      counts !== undefined &&
      first !== current &&
      current.at - first.at >= ETA_MIN_WINDOW_MS
    ) {
      const rate = (current.done - first.done) / (current.at - first.at);
      const remaining = counts.total - current.done;
      if (rate > 0 && remaining > 0) {
        parts.push(`剩余约 ${formatEta(remaining / rate)}`);
      }
    }
    return parts.join(" · ");
  };
}

const semanticIndexStatusSchema = Type.Object({
  status: Type.String(),
});

/** 快照里的语义索引状态词；没有 `semantic_index` 说明语义搜索未开启。 */
function parseSemanticIndexStatus(snapshot: StatusSnapshot): string | undefined {
  const raw = snapshot.semantic_index;
  if (raw === undefined) {
    return undefined;
  }
  try {
    return Value.Parse(semanticIndexStatusSchema, raw).status;
  } catch {
    return undefined;
  }
}

/**
 * 语义索引是否还需要等待。`semanticIndexStatusKind` 覆盖 daemon 的全部状态词：
 * progress 继续等，其余（ready / failure / inactive / 未知词）都直接放行，
 * 避免索引不可用时把搜索拖到超时。
 *
 * progress 里还要再区分一次：平面已经缓存了向量、却因为本轮填充失败（或
 * 从未在本进程成功过）而一直报 building/filling 时，`filling` 是 false，
 * 状态不会自行推进，等下去只会空转到上限。此时直接放行，用已缓存的向量
 * 搜索。
 */
function semanticIndexSettled(snapshot: StatusSnapshot): boolean {
  const status = parseSemanticIndexStatus(snapshot);
  if (status === undefined) {
    return true;
  }
  if (semanticIndexStatusKind(status) !== "progress") {
    return true;
  }
  const progress = parseSemanticIndexProgress(snapshot);
  if (progress === undefined) {
    return false;
  }
  const cached = progress.chunks !== undefined || progress.files !== undefined;
  return cached && progress.filling !== true && progress.waiting_for_another_fill !== true;
}

/** 进度签名：用于判断填充是否还在推进（把快照压成一个可比较的字符串）。 */
function semanticIndexProgressSignature(snapshot: StatusSnapshot): string {
  const progress = parseSemanticIndexProgress(snapshot);
  if (progress === undefined) {
    return parseSemanticIndexStatus(snapshot) ?? "";
  }
  return [
    progress.status,
    progress.stage,
    progress.chunks ?? progress.total_chunks,
    progress.chunks_embedded ?? progress.embedded_chunks,
    progress.files,
    progress.files_embedded,
    progress.entries_done,
    progress.entries_total,
    progress.filling,
    progress.waiting_for_another_fill,
    progress.error,
  ].join("|");
}

async function readStatusSnapshot(
  bridge: AftProjectTransport,
): Promise<StatusSnapshot | undefined> {
  try {
    return await bridge.send("status", {});
  } catch {
    // 状态读取失败不应阻塞搜索：直接放行，让 search 自己返回结果或错误。
    return undefined;
  }
}

export interface AwaitSemanticIndexOptions {
  /** 等待上限；超时后放行搜索（软降级，不报错）。 */
  timeoutMs: number;
  /** 用户中断：停止等待，把取消交给随后调用的工具。 */
  signal?: AbortSignal;
  /** 每收到一个 status 快照回调一次（首帧 + 轮询帧）。 */
  onSnapshot?: (snapshot: StatusSnapshot) => void;
  /** 测试用轮询间隔，默认 1s（与 daemon status 推送频率一致）。 */
  pollIntervalMs?: number;
  /** 进度多久没有变化就放行，默认 60s。 */
  stallMs?: number;
}

/** 进度停滞多久后放弃等待。填充在推进时每个快照都会变，卡住时不再变化。 */
const SEMANTIC_INDEX_STALL_MS = 60_000;

/**
 * 搜索前等待语义索引离开构建状态。等待的是 status 快照里的
 * `semantic_index.status`（0.64+ 由 data layer 的 meaning plane 提供），
 * 而不是 Rust 侧旧语义索引的 readiness 状态——后者在 worktree 等只读
 * checkout 上永远不进入 Building，等待会立即空转返回。
 *
 * 三种情况都会放行：状态不再是 progress、平面已缓存向量但本轮填充没有在
 * 进行（状态不会自行推进）、以及进度连续 `stallMs` 没有变化。
 */
export async function awaitSemanticIndexReady(
  bridge: AftProjectTransport,
  options: AwaitSemanticIndexOptions,
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const stallMs = options.stallMs ?? SEMANTIC_INDEX_STALL_MS;

  const initial = await readStatusSnapshot(bridge);
  if (initial === undefined) {
    return;
  }
  options.onSnapshot?.(initial);
  if (semanticIndexSettled(initial)) {
    return;
  }
  let signature = semanticIndexProgressSignature(initial);
  let lastChangeAt = Date.now();

  while (!options.signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return;
    }
    try {
      await sleep(
        Math.min(pollIntervalMs, remaining),
        undefined,
        options.signal === undefined ? undefined : { signal: options.signal },
      );
    } catch {
      return;
    }
    if (options.signal?.aborted) {
      return;
    }
    const snapshot = await readStatusSnapshot(bridge);
    if (snapshot === undefined) {
      return;
    }
    options.onSnapshot?.(snapshot);
    if (semanticIndexSettled(snapshot)) {
      return;
    }
    const next = semanticIndexProgressSignature(snapshot);
    if (next !== signature) {
      signature = next;
      lastChangeAt = Date.now();
      continue;
    }
    if (Date.now() - lastChangeAt >= stallMs) {
      return;
    }
  }
}

const SearchParams = z.object({
  query: z
    .string()
    .describe(
      "搜索意图：概念、标识符、错误串、正则、字面量或文件名。概念类查询用完整自然语言句子，精确的名字/字符串/正则保持简短。",
    ),
  topK: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .describe("最大结果数（默认 10，最大 100）")
    .optional(),
  includeTests: booleanParam().describe("包含测试文件。默认 false。").optional(),
});

export function registerSearchTool(bus: ToolBus, ctx: AftToolContext): void {
  bus.register(
    defineStructuredTool({
      name: "aft_search",
      label: "aft_search",
      description: [
        "一个工具完成代码搜索：概念、标识符、错误串、正则、字面量、文件名自动路由到合适的引擎并按相关度排序。",
        "概念类查询（'ORM 如何构建并执行查询'）用自然语言整句——语义通道理解意图并匹配 docstring 和注释；",
        "精确名字、字符串、正则保持简短（'^export'、'Cargo.lock'）。",
        "语义索引仍在构建时本调用会等待其就绪（最长 1 小时），超时后返回当时可用的结果。",
      ].join("\n"),
      promptSnippet: "Search code by meaning or exact text",
      promptGuidelines: [SEARCH_PROMPT],
      parameters: SearchParams,
      structuredSchema: aftSearchStructuredSchema,
      async execute(_id, params: z.infer<typeof SearchParams>, signal, onUpdate, extCtx) {
        if (typeof params.query !== "string" || params.query.trim().length === 0) {
          throw new Error("'query' must be a non-empty string");
        }
        const rawArgs = compactArgs({
          query: params.query,
          topK: params.topK,
          includeTests: params.includeTests,
        });

        const bridge = bridgeFor(ctx);
        const formatProgress = createSemanticIndexProgressFormatter();
        await awaitSemanticIndexReady(bridge, {
          timeoutMs: SEMANTIC_INDEX_WAIT_TIMEOUT_MS,
          signal,
          onSnapshot: (snapshot) => {
            if (onUpdate === undefined) {
              return;
            }
            const text = formatProgress(snapshot);
            if (text !== undefined) {
              onUpdate({ content: [{ type: "text", text }], details: undefined });
            }
          },
        });
        const { text, response } = await callAftTool(
          bridge,
          "search",
          rawArgs,
          resolveSessionId(extCtx),
          {
            // 默认 search 传输超时仅 60s，会早于索引等待触发；覆盖为等待
            // 上限 + 常规执行预算。超时只说明响应被挤掉而非 bridge 挂死，保留
            // 常驻的语义索引/LSP 状态。
            transportTimeoutMs: SEMANTIC_INDEX_WAIT_TIMEOUT_MS + 60_000,
            keepBridgeOnTimeout: true,
          },
          AFT_SOFT_CODES,
          signal,
        );
        const truncated = response.truncated === true;
        return {
          content: [{ type: "text", text }],
          details: {
            truncated,
            pendant: {
              markdown: buildPendantMarkdown({
                title: "aft_search",
                input: params,
                output: text,
                truncated,
              }),
            } satisfies ToolPendant,
          },
          structuredResult: zodStructuredResult(
            aftSearchStructuredSchema,
            aftPayloadValue(response, text),
          ),
        };
      },
    }),
  );
}
