/**
 * system-prompt —— 用 pi 的结构化 prompt sections 组合 system prompt。
 *
 * 不能从 `before_agent_start` 返回 `systemPrompt`：pi 会把它当 forceSystemPrompt
 * 整体替换请求头，其它扩展写进 `systemPromptOptions.sections` 的内容只会被记进
 * transcript，永远不会发给模型（magic-context 的 `magic_context` 就是这样丢的）。
 * 因此本扩展只写 `customPrompt`（静态主体 + 工具列表 + guidelines）和
 * `sections.project_context` / `sections.skills`（本扩展的相对路径渲染），
 * `addendum` 与其它扩展的 section 交给宿主拼装；没有 sections API 的旧宿主
 * 才回退成返回整段 `systemPrompt`。
 *
 * system prompt 保持逐字节静态：工作目录、OS、shell、日期与沙箱状态不写进
 * prompt，改由 `context_with_system` 阶段注入的一条 `<environment>` user 消息
 * 提供。内容在会话开始时定稿并作为 custom entry 持久化，resume / fork 时复用
 * 同一条记录，保证整段对话里环境消息逐字节不变。pi 无条件添加的 `<cwd>`
 * section 也在这里从请求消息中删掉；session 历史保持宿主写入的原样。
 */

import { readFileSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type ContextWithSystemEvent,
  type ExtensionAPI,
  getShellConfig,
  type NormalizedBuildSystemPromptOptions,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

import {
  parseSandboxNotice,
  SANDBOX_NOTICE_CHANNEL,
  SANDBOX_NOTICE_ENTRY,
} from "../lib/sandbox-notice.js";

// ── types ────────────────────────────────────────────────────────────────────

/** skills 所需的字段（duck typing，不绑定 pi 内部 Skill 类型，便于测试） */
export interface SkillLike {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation?: boolean;
}

/** 拼装 prompt 所需的动态数据（取自 before_agent_start 的 systemPromptOptions） */
export interface PromptInputs {
  selectedTools?: string[];
  /** 被 prepareLoadout 隐藏的工具声明：保留在 active 集里但不进入 prompt 与请求。 */
  hiddenTools?: readonly string[];
  toolSnippets?: Record<string, string>;
  /** 按工具分组的指引。pi 只在这里承载工具定义上的 promptGuidelines。 */
  toolGuidelines?: Record<string, readonly string[]>;
  /** 全局指引（不归属任何工具）。 */
  promptGuidelines?: string[];
  appendSystemPrompt?: string;
  cwd: string;
  contextFiles?: { path: string; content: string }[];
  skills?: SkillLike[];
}

type MutablePromptOptions = NormalizedBuildSystemPromptOptions;

/** 本扩展交给宿主拼装的 prompt 组成 */
export interface PromptSections {
  /** 静态主体加上工具列表与 guidelines，作为 prompt 的 preamble */
  customPrompt: string;
  /** 由本扩展渲染的具名 section（不含外层标签） */
  sections: Record<string, string>;
}

export type RequestMessages = ContextWithSystemEvent["messages"];

/** 会话里持久化的环境快照记录；不参与模型上下文，只在 resume/fork 时复用。 */
const ENVIRONMENT_ENTRY = "system-prompt:environment";

const environmentRecordSchema = Type.Object({ text: Type.String() });

type EnvironmentRecord = Static<typeof environmentRecordSchema>;

function findRecordedEnvironment(branch: readonly SessionEntry[]): string | undefined {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (
      entry.type === "custom" &&
      entry.customType === ENVIRONMENT_ENTRY &&
      Value.Check(environmentRecordSchema, entry.data)
    ) {
      return entry.data.text;
    }
  }
  return undefined;
}

/** 当前分支上最后一条沙箱通告；bwrap 在 session_start 写入，不依赖扩展加载顺序。 */
function findRecordedSandboxNotice(branch: readonly SessionEntry[]): readonly string[] | undefined {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry.type !== "custom" || entry.customType !== SANDBOX_NOTICE_ENTRY) {
      continue;
    }
    const notice = parseSandboxNotice(entry.data);
    if (notice) {
      return notice.lines;
    }
  }
  return undefined;
}

// ── 格式化（纯函数，可测试）─────────────────────────────────────────────────

/** XML 转义，格式与 pi 的 formatSkillsForPrompt 保持一致 */
function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * 渲染 Available tools 列表，与 pi 默认 buildSystemPrompt 一致：只列出有
 * snippet 的工具；一个都没有时显示 (none)。
 */
export function formatTools(
  selectedTools: string[] | undefined,
  toolSnippets: Record<string, string> | undefined,
): string {
  const names = (selectedTools ?? []).toSorted((a, b) => a.localeCompare(b));
  const lines: string[] = [];
  for (const name of names) {
    const snippet = toolSnippets?.[name];
    if (snippet) {
      lines.push(`- ${name}: ${snippet}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : "(none)";
}

/**
 * 渲染工具 guideline 块：先按 `selectedTools` 顺序取各工具的指引，再并入全局指引。
 * 工具定义上的 `promptGuidelines` 由 pi 收进 `toolGuidelines`，全局那组才在
 * `promptGuidelines` 里——只读后者会丢掉全部工具级指引。
 */
export function formatGuidelines(
  selectedTools: string[] | undefined,
  toolGuidelines: Record<string, readonly string[]> | undefined,
  promptGuidelines: string[] = [],
): string {
  const collected = (selectedTools ?? []).flatMap((name) => toolGuidelines?.[name] ?? []);
  collected.push(...promptGuidelines);

  const seen = new Set<string>();
  const items: string[] = [];
  for (const guideline of collected) {
    const trimmed = guideline.trim();
    if (trimmed === "" || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    items.push(trimmed);
  }
  if (items.length === 0) {
    return "";
  }
  return `## Guidelines\n\n${items.toSorted((a, b) => a.localeCompare(b)).join("\n\n")}`;
}

/**
 * 渲染给模型看的路径：cwd 内用 `./` 开头的相对 POSIX 路径，cwd 外保持绝对，
 * 使同一项目在不同 worktree 下得到相同文本。
 */
export function formatPromptPath(filePath: string, cwd: string): string {
  const root = resolve(cwd);
  const absolute = resolve(root, filePath);
  const rel = relative(root, absolute);
  const outside = rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return (outside ? absolute : `./${rel}`).replaceAll("\\", "/");
}

/**
 * 渲染 `project_context` section 的内容（外层标签由宿主添加）；为空时返回空串。
 */
export function formatContextSection(
  contextFiles: { path: string; content: string }[] | undefined,
  cwd: string,
): string {
  if (!contextFiles || contextFiles.length === 0) {
    return "";
  }
  const inner = contextFiles
    .map(({ path, content }) => ({ path: formatPromptPath(path, cwd), content }))
    .toSorted((a, b) => a.path.localeCompare(b.path))
    .map(
      ({ path, content }) =>
        `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
    )
    .join("\n\n");
  return `Project-specific instructions and guidelines:\n\n${inner}`;
}

/**
 * 渲染 `skills` section 的内容（外层标签由宿主添加）；disableModelInvocation
 * 的 skill 不展示，为空时返回空串。
 */
export function formatSkillsSection(skills: SkillLike[] | undefined, cwd: string): string {
  const visible = (skills ?? [])
    .filter((skill) => !skill.disableModelInvocation)
    .map((skill) => ({ ...skill, location: formatPromptPath(skill.filePath, cwd) }))
    .toSorted((a, b) => a.name.localeCompare(b.name) || a.location.localeCompare(b.location));
  if (visible.length === 0) {
    return "";
  }
  const lines = [
    "The following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
    "",
    "<available_skills>",
  ];
  for (const skill of visible) {
    lines.push(
      "  <skill>",
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      `    <location>${escapeXml(skill.location)}</location>`,
      "  </skill>",
    );
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

// ── 拼装 ─────────────────────────────────────────────────────────────────────

export interface PromptBlocks {
  tools?: string;
  guidelines?: string;
}

/**
 * 用工具块替换 `prompt.md` 中的 `{{tools}}` / `{{guidelines}}` 占位符。占位符
 * 缺失的块在非空时追加到末尾，这样删掉某个占位符只是把该块移到尾部。
 */
export function buildPrompt(staticText: string, blocks: PromptBlocks): string {
  let prompt = staticText;
  const entries: [string, string][] = [
    ["tools", blocks.tools ?? ""],
    ["guidelines", blocks.guidelines ?? ""],
  ];
  for (const [key, value] of entries) {
    const token = `{{${key}}}`;
    if (prompt.includes(token)) {
      prompt = prompt.split(token).join(value);
    } else if (value) {
      prompt += `\n${value}`;
    }
  }
  return prompt;
}

/** 生成 prompt 的 preamble：静态主体 + 工具列表 + guidelines */
export function buildCustomPrompt(promptMd: string, options: PromptInputs): string {
  const hidden = new Set(options.hiddenTools);
  const selectedTools = options.selectedTools?.filter((name) => !hidden.has(name));
  return buildPrompt(promptMd, {
    tools: formatTools(selectedTools, options.toolSnippets),
    guidelines: formatGuidelines(selectedTools, options.toolGuidelines, options.promptGuidelines),
  });
}

// ── 环境信息（纯函数，可测试）───────────────────────────────────────────────

export interface EnvironmentInfo {
  cwd: string;
  platform: string;
  shell: string;
  /** 本地时区的 YYYY-MM-DD */
  date: string;
  /** 沙箱模式与审批状态说明（由 bwrap 入口广播），无则省略 */
  sandbox?: readonly string[];
}

/** 渲染 <environment> 消息文本 */
export function formatEnvironment(info: EnvironmentInfo): string {
  return [
    "<environment>",
    `Working directory: ${info.cwd.replaceAll("\\", "/")}`,
    `OS: ${info.platform}`,
    `Shell: ${info.shell}`,
    `Date: ${info.date}`,
    ...(info.sandbox ?? []),
    "</environment>",
  ].join("\n");
}

/** 本地时区下的 YYYY-MM-DD（不能用 toISOString，那是 UTC） */
export function formatLocalDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 把环境消息插到 leading system message 之后；没有 system 头时插到最前面 */
export function insertEnvironmentMessage(messages: AgentMessage[], text: string): AgentMessage[] {
  const index = messages[0]?.role === "system" ? 1 : 0;
  const environment: AgentMessage = { role: "user", content: text, timestamp: Date.now() };
  return [...messages.slice(0, index), environment, ...messages.slice(index)];
}

/** 本扩展交给宿主的 prompt 组成：preamble 与两个由我们渲染的 section */
export function buildPromptSections(promptMd: string, options: PromptInputs): PromptSections {
  const sections: Record<string, string> = {};
  const projectContext = formatContextSection(options.contextFiles, options.cwd);
  if (projectContext) {
    sections.project_context = projectContext;
  }
  const skills = formatSkillsSection(options.skills, options.cwd);
  if (skills) {
    sections.skills = skills;
  }
  return { customPrompt: buildCustomPrompt(promptMd, options), sections };
}

/**
 * 从请求消息里删掉 `cwd` section：只改本次发送的消息，不动 transcript。
 * 写 `null` 会让 provider 渲染出「Removed system prompt section」，所以删键。
 */
export function stripCwdSection(messages: RequestMessages): RequestMessages {
  const next = messages.map((message) => {
    if (message.role !== "system") {
      return message;
    }
    const sections = message.sections;
    if (!sections || !("cwd" in sections)) {
      return message;
    }
    const rest = { ...sections };
    delete rest.cwd;
    const copy = { ...message };
    if (Object.keys(rest).length > 0) {
      copy.sections = rest;
    } else {
      delete copy.sections;
    }
    return copy;
  });
  return next.some((message, index) => message !== messages[index]) ? next : messages;
}

// ── extension ────────────────────────────────────────────────────────────────

/** prompt.md 相对本模块的路径（import.meta.url 保证打包/链接后仍可解析） */
const PROMPT_PATH = fileURLToPath(new URL("prompt.md", import.meta.url));

/**
 * 环境快照与逐请求注入，独立于 prompt 组合：主会话与子代理都注册，子代理只拿
 * 环境消息，不拿 project instructions / skills / prompt.md 的组合逻辑。
 */
export function registerEnvironmentMessage(pi: ExtensionAPI): void {
  // getShellConfig 在没有 bash 的机器上会 spawn which，只在首次请求解析一次
  let shellName: string | undefined;
  // 沙箱状态由 bwrap 入口在 session_start 广播；env 只汇报会话开始那一刻的
  // 快照，之后的模式切换通过命令结果里的 hint 与切换消息告知模型。
  let sandboxLines: readonly string[] = [];
  let sandboxNoticeSeen = false;
  pi.events.on(SANDBOX_NOTICE_CHANNEL, (data) => {
    const notice = parseSandboxNotice(data);
    if (!notice) {
      return;
    }
    sandboxLines = notice.lines;
    sandboxNoticeSeen = true;
  });
  // 环境消息在会话开始时定稿并写成 custom entry；若 system-prompt 的
  // session_start 先于 bwrap 执行（尚未看到沙箱通告），则推迟到首次请求，
  // 从当前分支读取 bwrap 写入的通告后再定稿。定稿后会话内不再变化，
  // resume / fork 时复用记录，保证整段对话里环境消息逐字节不变。
  let environmentText: string | undefined;
  let sessionCwd: string | undefined;
  let sessionDate: Date | undefined;
  function snapshotEnvironment(cwd: string): string {
    return formatEnvironment({
      cwd,
      platform: process.platform,
      shell: (shellName ??= basename(getShellConfig().shell)),
      date: formatLocalDate(sessionDate ?? new Date()),
      sandbox: sandboxLines,
    });
  }
  pi.on("session_start", (_event, ctx) => {
    sessionCwd = ctx.cwd;
    sessionDate = new Date();
    environmentText = findRecordedEnvironment(ctx.sessionManager.getBranch());
    const recordedSandbox = findRecordedSandboxNotice(ctx.sessionManager.getBranch());
    if (recordedSandbox !== undefined) {
      sandboxLines = recordedSandbox;
      sandboxNoticeSeen = true;
    }
    if (environmentText !== undefined || !sandboxNoticeSeen) {
      return;
    }
    environmentText = snapshotEnvironment(ctx.cwd);
    pi.appendEntry<EnvironmentRecord>(ENVIRONMENT_ENTRY, { text: environmentText });
  });

  // 环境消息只用于本次请求：pi 每轮 clone 消息列表再交给 handler，消息本身不落
  // 进聊天气泡；先去掉宿主无条件添加的 cwd section，再插入定稿的环境消息。
  pi.on("context_with_system", (event, ctx) => {
    if (environmentText === undefined) {
      const recordedSandbox = findRecordedSandboxNotice(ctx.sessionManager.getBranch());
      if (recordedSandbox !== undefined) {
        sandboxLines = recordedSandbox;
      }
      environmentText = snapshotEnvironment(sessionCwd ?? ctx.cwd);
      pi.appendEntry<EnvironmentRecord>(ENVIRONMENT_ENTRY, { text: environmentText });
    }
    return {
      messages: insertEnvironmentMessage(stripCwdSection(event.messages), environmentText),
    };
  });
}

export default function systemPromptExtension(pi: ExtensionAPI) {
  // 模块加载时读一次并缓存；prompt.md 随扩展分发，缺失时直接抛错（扩展
  // 加载失败会显示可定位的错误），不静默降级。
  const staticPrompt = readFileSync(PROMPT_PATH, "utf8");
  registerEnvironmentMessage(pi);

  pi.on("before_agent_start", (event) => {
    const options: MutablePromptOptions = event.systemPromptOptions;
    const { customPrompt, sections } = buildPromptSections(staticPrompt, options);
    options.customPrompt = customPrompt;
    Object.assign(options.sections, sections);
    return;
  });
}
