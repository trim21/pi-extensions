/**
 * Tests for the system-prompt extension:
 * - formatTools / formatGuidelines / formatPromptPath / formatContextSection /
 *   formatSkillsSection: block rendering
 * - buildPrompt: placeholder substitution and tail fallback
 * - buildPromptSections: preamble + our sections against the real prompt.md
 * - formatEnvironment / formatLocalDate / insertEnvironmentMessage: 环境消息
 * - extension handlers: structured sections, cwd stripping on the request
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SANDBOX_NOTICE_CHANNEL, SANDBOX_NOTICE_ENTRY } from "../src/lib/sandbox-notice.js";
import { formatAgentListSection } from "../src/spawn-agent.js";
import systemPromptExtension, {
  buildPrompt,
  buildPromptSections,
  formatContextSection,
  formatEnvironment,
  formatGuidelines,
  formatLocalDate,
  formatPromptPath,
  formatSkillsSection,
  formatTools,
  insertEnvironmentMessage,
  type PromptSections,
  registerEnvironmentMessage,
  type RequestMessages,
  stripCwdSection,
} from "../src/system-prompt/index.js";

const PROMPT_MD = readFileSync(
  fileURLToPath(new URL("../src/system-prompt/prompt.md", import.meta.url)),
  "utf8",
);

const AFT_GUIDELINES = readFileSync(
  fileURLToPath(new URL("../src/aft/guidelines.md", import.meta.url)),
  "utf8",
).trim();

afterEach(() => {
  vi.useRealTimers();
});

describe("formatTools", () => {
  it("lists only tools that have snippets", () => {
    const tools = ["read", "bash", "custom"];
    const snippets = { read: "Read files", custom: "Custom thing" };
    expect(formatTools(tools, snippets)).toBe("- custom: Custom thing\n- read: Read files");
  });

  it("sorts tools by name regardless of discovery order", () => {
    expect(formatTools(["write", "read"], { write: "Write files", read: "Read files" })).toBe(
      "- read: Read files\n- write: Write files",
    );
  });

  it("returns (none) when no tool has a snippet", () => {
    expect(formatTools(["read", "bash"], {})).toBe("(none)");
    expect(formatTools(undefined, undefined)).toBe("(none)");
  });
});

describe("formatGuidelines", () => {
  it("renders guidelines verbatim under a Guidelines heading, trimmed", () => {
    expect(
      formatGuidelines(undefined, undefined, ["Use custom_tool when scanning", "  padded  "]),
    ).toBe("## Guidelines\n\npadded\n\nUse custom_tool when scanning");
  });

  it("sorts guidelines regardless of discovery order", () => {
    expect(formatGuidelines(undefined, undefined, ["Use write", "Use read"])).toBe(
      "## Guidelines\n\nUse read\n\nUse write",
    );
  });

  it("omits the block when empty", () => {
    expect(formatGuidelines(undefined, undefined, undefined)).toBe("");
    expect(formatGuidelines(undefined, undefined, [])).toBe("");
    expect(formatGuidelines(undefined, undefined, [" ".repeat(3)])).toBe("");
    expect(formatGuidelines(["read"], {}, [])).toBe("");
  });

  it("keeps multi-line markdown guidelines verbatim, without bullet prefixes", () => {
    const section = formatAgentListSection([
      { name: "scout", description: "Fast recon", systemPrompt: "", filePath: "" },
    ]);
    const rendered = formatGuidelines(undefined, undefined, [section]);
    expect(rendered).toBe(`## Guidelines\n\n${section.trim()}`);
    expect(rendered).toContain("\n### Delegating to subagents\n");
    expect(rendered).toContain("\n### Available subagents\n");
    expect(rendered).not.toContain("- ### ");
  });

  it("renders guidelines grouped by tool, filtered by selected tools", () => {
    const rendered = formatGuidelines(
      ["read", "grep"],
      { read: ["Read before edit"], grep: ["Prefer the Grep tool"], bash: ["Prefer workdir"] },
      [],
    );
    expect(rendered).toBe("## Guidelines\n\nPrefer the Grep tool\n\nRead before edit");
  });

  it("ignores guidelines of tools that are not selected", () => {
    expect(formatGuidelines(["read"], { bash: ["Prefer workdir"] }, [])).toBe("");
  });

  it("deduplicates entries shared by a tool and the global list", () => {
    expect(formatGuidelines(["read"], { read: ["Be concise"] }, ["  Be concise  "])).toBe(
      "## Guidelines\n\nBe concise",
    );
  });
});

describe("formatPromptPath", () => {
  it("renders paths inside cwd relative to it", () => {
    expect(
      formatPromptPath("/worktrees/a/proj/.agents/skills/review/SKILL.md", "/worktrees/a/proj"),
    ).toBe("./.agents/skills/review/SKILL.md");
  });

  it("keeps paths outside cwd absolute", () => {
    expect(formatPromptPath("/home/user/.agents/skills/review/SKILL.md", "/worktrees/a/proj")).toBe(
      "/home/user/.agents/skills/review/SKILL.md",
    );
  });

  it("treats only real parent segments as outside cwd", () => {
    expect(formatPromptPath("/worktrees/a/proj/..foo", "/worktrees/a/proj")).toBe("./..foo");
    expect(formatPromptPath("/worktrees/a/proj", "/worktrees/a/proj")).toBe("/worktrees/a/proj");
  });
});

describe("formatContextSection", () => {
  it("renders the project instructions header and entries without the outer tag", () => {
    const out = formatContextSection(
      [{ path: "/a/AGENTS.md", content: "# Rules\n\nBe nice." }],
      "/a",
    );
    expect(out.startsWith("Project-specific instructions and guidelines:")).toBe(true);
    expect(out).toContain(
      '<project_instructions path="./AGENTS.md">\n# Rules\n\nBe nice.\n</project_instructions>',
    );
    expect(out).not.toContain("<project_context>");
  });

  it("sorts context files by rendered path regardless of discovery order", () => {
    const out = formatContextSection(
      [
        { path: "/root/b/AGENTS.md", content: "b" },
        { path: "/root/a/AGENTS.md", content: "a" },
      ],
      "/root",
    );
    expect(out.indexOf("./a/AGENTS.md")).toBeLessThan(out.indexOf("./b/AGENTS.md"));
  });

  it("omits the section when empty", () => {
    expect(formatContextSection(undefined, "/root")).toBe("");
    expect(formatContextSection([], "/root")).toBe("");
  });
});

describe("formatSkillsSection", () => {
  it("renders an available_skills block with name/description/location", () => {
    const out = formatSkillsSection(
      [{ name: "review", description: "Review a PR", filePath: "/s/review/SKILL.md" }],
      "/s",
    );
    expect(out.startsWith("The following skills")).toBe(true);
    expect(out).toContain("<available_skills>");
    expect(out).toContain("<name>review</name>");
    expect(out).toContain("<description>Review a PR</description>");
    expect(out).toContain("<location>./review/SKILL.md</location>");
    expect(out).toContain("</available_skills>");
  });

  it("escapes XML metacharacters", () => {
    const out = formatSkillsSection(
      [{ name: "a<b&c", description: 'quote " & <tag>', filePath: "/x" }],
      "/",
    );
    expect(out).toContain("<name>a&lt;b&amp;c</name>");
    expect(out).toContain("<description>quote &quot; &amp; &lt;tag&gt;</description>");
  });

  it("excludes skills with disableModelInvocation", () => {
    expect(
      formatSkillsSection(
        [{ name: "hidden", description: "d", filePath: "/h", disableModelInvocation: true }],
        "/",
      ),
    ).toBe("");
  });

  it("sorts skills by name then rendered path regardless of discovery order", () => {
    const out = formatSkillsSection(
      [
        { name: "write", description: "w", filePath: "/w" },
        { name: "read", description: "r2", filePath: "/r2" },
        { name: "read", description: "r1", filePath: "/r1" },
      ],
      "/",
    );
    expect(out.indexOf("<location>./r1</location>")).toBeLessThan(
      out.indexOf("<location>./r2</location>"),
    );
    expect(out.indexOf("<name>read</name>")).toBeLessThan(out.indexOf("<name>write</name>"));
  });

  it("omits the section when empty", () => {
    expect(formatSkillsSection(undefined, "/")).toBe("");
  });
});

describe("buildPrompt", () => {
  it("replaces placeholders with their blocks", () => {
    expect(
      buildPrompt("A {{tools}} B {{guidelines}}", { tools: "- read: x", guidelines: "G" }),
    ).toBe("A - read: x B G");
  });

  it("appends non-empty blocks whose placeholder is missing", () => {
    expect(buildPrompt("static text", { tools: "- read: x", guidelines: "G" })).toBe(
      "static text\n- read: x\nG",
    );
  });

  it("replaces empty blocks with empty string", () => {
    expect(buildPrompt("A {{guidelines}} B", { guidelines: "" })).toBe("A  B");
  });
});

function worktreeInputs(cwd: string) {
  return {
    cwd,
    selectedTools: ["Read"],
    toolSnippets: { Read: "Read files" },
    contextFiles: [
      { path: `${cwd}/AGENTS.md`, content: "project rules" },
      { path: "/home/user/.pi/agent/AGENTS.md", content: "user rules" },
    ],
    skills: [
      {
        name: "review",
        description: "Project review",
        filePath: `${cwd}/.agents/skills/review/SKILL.md`,
      },
      {
        name: "review",
        description: "User review",
        filePath: "/home/user/.agents/skills/review/SKILL.md",
      },
    ],
  };
}

/** 按 pi 的 buildSystemPromptSections 顺序拼出请求里的 system prompt */
function renderPrompt(sections: PromptSections): string {
  return [
    sections.customPrompt,
    ...Object.entries(sections.sections).map(([name, text]) => `<${name}>\n${text}\n</${name}>`),
  ].join("\n\n");
}

describe("buildPromptSections", () => {
  it("produces the preamble and our sections against the real prompt.md", () => {
    vi.setSystemTime(new Date("2026-04-16T12:34:56Z"));
    const out = buildPromptSections(PROMPT_MD, {
      cwd: "/home/user/proj",
      selectedTools: ["read", "bash"],
      toolSnippets: { read: "Read files", bash: "Run commands" },
      promptGuidelines: ["Use read for files"],
      contextFiles: [{ path: "/home/user/proj/AGENTS.md", content: "rules" }],
      skills: [{ name: "review", description: "Review a PR", filePath: "/s/SKILL.md" }],
      appendSystemPrompt: "extra",
    });

    expect(out.customPrompt).toContain("You are an expert coding assistant operating inside pi");
    expect(out.customPrompt).toContain("- bash: Run commands\n- read: Read files");
    expect(out.customPrompt).toContain("## Guidelines\n\nUse read for files");
    expect(out.customPrompt).not.toContain("{{");
    // --append-system-prompt 由宿主的 addendum section 承载，不再拼进正文
    expect(out.customPrompt).not.toContain("extra");
    expect(out.sections.project_context).toContain('<project_instructions path="./AGENTS.md">');
    expect(out.sections.skills).toContain("<location>/s/SKILL.md</location>");
    expect(out.sections.skills).toContain("<available_skills>");
    expect(renderPrompt(out)).not.toContain("/home/user/proj");
  });

  it("includes tool-level guidelines supplied by pi", () => {
    const agentList = formatAgentListSection([
      { name: "scout", description: "Fast recon", systemPrompt: "", filePath: "" },
    ]);
    const out = buildPromptSections(PROMPT_MD, {
      cwd: "/tmp",
      selectedTools: ["spawn-agent", "aft_outline"],
      toolGuidelines: { "spawn-agent": [agentList], aft_outline: [AFT_GUIDELINES] },
    });

    expect(out.customPrompt).toContain("## Guidelines");
    expect(out.customPrompt).toContain("### Available subagents");
    expect(out.customPrompt).toContain(AFT_GUIDELINES);
  });

  it("excludes prepareLoadout hiddenTools from the tool list and guidelines", () => {
    const out = buildPromptSections(PROMPT_MD, {
      cwd: "/tmp",
      selectedTools: ["Read", "Bash"],
      hiddenTools: ["Bash"],
      toolSnippets: { Read: "Read files", Bash: "Run commands" },
      toolGuidelines: { Read: ["use Read"], Bash: ["use Bash"] },
    });

    expect(out.customPrompt).toContain("- Read: Read files");
    expect(out.customPrompt).not.toContain("- Bash: Run commands");
    expect(out.customPrompt).toContain("use Read");
    expect(out.customPrompt).not.toContain("use Bash");
  });

  it("handles missing dynamic data gracefully", () => {
    vi.setSystemTime(new Date("2026-04-16T00:00:00Z"));
    const out = buildPromptSections(PROMPT_MD, { cwd: "/tmp" });

    expect(out.customPrompt).toContain("(none)");
    expect(out.customPrompt).not.toContain("## Guidelines");
    expect(out.customPrompt).not.toContain("{{");
    expect(out.sections).toEqual({});
  });

  it("renders the same prompt for the same project in different worktrees", () => {
    vi.setSystemTime(new Date("2026-04-16T12:34:56Z"));

    expect(
      renderPrompt(buildPromptSections(PROMPT_MD, worktreeInputs("/worktrees/aaa/proj"))),
    ).toBe(renderPrompt(buildPromptSections(PROMPT_MD, worktreeInputs("/worktrees/zzz/proj"))));
  });

  it("keeps the system prompt identical across dates", () => {
    vi.setSystemTime(new Date("2026-12-09T23:59:00Z"));
    const first = renderPrompt(buildPromptSections(PROMPT_MD, worktreeInputs("/worktrees/proj")));
    vi.setSystemTime(new Date("2026-12-10T00:01:00Z"));
    expect(renderPrompt(buildPromptSections(PROMPT_MD, worktreeInputs("/worktrees/proj")))).toBe(
      first,
    );
  });

  it("matches a machine-independent snapshot", () => {
    vi.setSystemTime(new Date("2026-04-16T12:34:56Z"));
    const out = buildPromptSections(PROMPT_MD, {
      cwd: "/worktrees/proj",
      selectedTools: ["Read"],
      toolSnippets: { Read: "Read files" },
      promptGuidelines: ["Use Read for files"],
      contextFiles: [
        { path: "/worktrees/proj/AGENTS.md", content: "project rules" },
        { path: "/home/user/.pi/agent/AGENTS.md", content: "user rules" },
      ],
      skills: [
        {
          name: "project-skill",
          description: "Project skill",
          filePath: "/worktrees/proj/.agents/skills/project-skill/SKILL.md",
        },
        {
          name: "user-skill",
          description: "User skill",
          filePath: "/home/user/.agents/skills/user-skill/SKILL.md",
        },
      ],
    });

    expect(renderPrompt(out)).toMatchSnapshot();
  });
});

function requestMessages(): RequestMessages {
  return [
    {
      role: "system",
      content: "",
      sections: {
        preamble: "You are a coding assistant",
        cwd: "/worktrees/proj",
        magic_context: "<magic-context>guidance</magic-context>",
      },
      timestamp: 1,
    },
    { role: "user", content: "hi", timestamp: 2 },
  ];
}

describe("stripCwdSection", () => {
  it("removes the cwd section and keeps the rest", () => {
    const messages = requestMessages();
    const out = stripCwdSection(messages);

    const head = out[0];
    expect(head?.role).toBe("system");
    expect(head?.role === "system" ? head.sections : undefined).toEqual({
      preamble: "You are a coding assistant",
      magic_context: "<magic-context>guidance</magic-context>",
    });
    expect(out[1]).toBe(messages[1]);
  });

  it("does not mutate the input messages", () => {
    const messages = requestMessages();
    stripCwdSection(messages);

    const head = messages[0];
    expect(head?.role === "system" ? head.sections?.cwd : undefined).toBe("/worktrees/proj");
  });

  it("returns the input unchanged when no system message carries cwd", () => {
    const messages: RequestMessages = [{ role: "user", content: "hi", timestamp: 1 }];
    expect(stripCwdSection(messages)).toBe(messages);
  });

  it("drops the sections field when cwd was the only section", () => {
    const messages: RequestMessages = [
      { role: "system", content: "", sections: { cwd: "/x" }, timestamp: 1 },
    ];
    const out = stripCwdSection(messages);

    const head = out[0];
    expect(head?.role === "system" ? head.sections : undefined).toBeUndefined();
  });
});

function createFakePi() {
  const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  const listeners = new Map<string, (data: unknown) => void>();
  const events = {
    emit: (channel: string, data: unknown) => {
      listeners.get(channel)?.(data);
    },
    on: (channel: string, listener: (data: unknown) => void) => {
      listeners.set(channel, listener);
      return () => {
        listeners.delete(channel);
      };
    },
  };
  const appendEntry = vi.fn();
  const pi = {
    on: (name: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
      handlers.set(name, handler);
      return () => {
        handlers.delete(name);
      };
    },
    appendEntry,
    events,
  } as unknown as ExtensionAPI;
  return { appendEntry, events, handlers, pi };
}

function sessionCtx(cwd: string, branch: unknown[] = []) {
  return { cwd, sessionManager: { getBranch: () => branch } };
}

interface PromptOptionsFixture {
  cwd: string;
  selectedTools: string[];
  toolSnippets: Record<string, string>;
  sections?: Record<string, string>;
  contextFiles: { path: string; content: string }[];
  skills: { name: string; description: string; filePath: string }[];
  customPrompt?: string;
  appendSystemPrompt?: string;
}

function promptOptions(overrides: Partial<PromptOptionsFixture> = {}): PromptOptionsFixture {
  return {
    cwd: "/worktrees/proj",
    selectedTools: ["Read"],
    toolSnippets: { Read: "Read files" },
    sections: {},
    contextFiles: [{ path: "/worktrees/proj/AGENTS.md", content: "project rules" }],
    skills: [
      {
        name: "review",
        description: "Review a PR",
        filePath: "/worktrees/proj/.agents/skills/review/SKILL.md",
      },
    ],
    ...overrides,
  };
}

describe("systemPromptExtension", () => {
  it("writes customPrompt and sections instead of forcing a prompt", () => {
    const { handlers, pi } = createFakePi();
    systemPromptExtension(pi);
    const options = promptOptions({});
    const result = handlers.get("before_agent_start")?.({
      systemPromptOptions: options,
      systemPrompt: "",
    });

    expect(result).toBeUndefined();
    expect(options.customPrompt).toContain("You are an expert coding assistant");
    expect(options.customPrompt).toContain("- Read: Read files");
    const sections = options.sections ?? {};
    expect(Object.keys(sections)).toEqual(["project_context", "skills"]);
    expect(sections.project_context).toContain('<project_instructions path="./AGENTS.md">');
    expect(sections.skills).toContain("<location>./.agents/skills/review/SKILL.md</location>");
  });

  it("keeps a section added by a later extension and strips cwd from the request", () => {
    const { handlers, pi } = createFakePi();
    systemPromptExtension(pi);
    const options = promptOptions({ appendSystemPrompt: "extra guidance" });
    handlers.get("before_agent_start")?.({ systemPromptOptions: options, systemPrompt: "" });
    // magic-context 在后面的 before_agent_start handler 里写入自己的 section
    const merged: Record<string, string> = {
      ...options.sections,
      magic_context: "<magic-context>use ctx_search</magic-context>",
    };

    const promptSections: Record<string, string> = {};
    if (options.appendSystemPrompt) {
      promptSections.addendum = options.appendSystemPrompt;
    }
    promptSections.project_context = "<host default>";
    promptSections.skills = "<host default>";
    promptSections.cwd = options.cwd;
    for (const [name, content] of Object.entries(merged)) {
      promptSections[name] = content;
    }
    const head = {
      role: "system" as const,
      content: "",
      sections: promptSections,
      timestamp: 1,
    };
    const request = stripCwdSection([head]);

    const headSections = request[0]?.role === "system" ? request[0].sections : undefined;
    expect(headSections).toMatchObject({
      project_context: expect.stringContaining('<project_instructions path="./AGENTS.md">'),
      skills: expect.stringContaining("<available_skills>"),
      magic_context: "<magic-context>use ctx_search</magic-context>",
      addendum: "extra guidance",
    });
    expect(headSections).not.toHaveProperty("cwd");
  });

  it("freezes the environment message at session start", () => {
    vi.setSystemTime(new Date("2026-12-09T23:59:00Z"));
    const startDate = formatLocalDate(new Date());
    const { appendEntry, events, handlers, pi } = createFakePi();
    systemPromptExtension(pi);
    events.emit(SANDBOX_NOTICE_CHANNEL, {
      lines: ["Sandbox: filesystem workspace-write, network block"],
    });
    handlers.get("session_start")?.({}, sessionCtx("/worktrees/proj"));

    // 会话内切模式、跨天：env 保持会话开始时的快照
    events.emit(SANDBOX_NOTICE_CHANNEL, {
      lines: ["Sandbox: filesystem allow-all, network allow-all"],
    });
    vi.setSystemTime(new Date("2026-12-10T08:00:00Z"));

    const messages: RequestMessages = [{ role: "user", content: "hi", timestamp: 1 }];
    const result = handlers.get("context_with_system")?.(
      { messages },
      sessionCtx("/worktrees/other"),
    ) as { messages?: RequestMessages } | undefined;
    const environment = result?.messages?.[0];

    const text =
      "<environment>\nWorking directory: /worktrees/proj\nOS: linux\nShell: bash\n" +
      `Date: ${startDate}\nSandbox: filesystem workspace-write, network block\n</environment>`;
    expect(environment?.role === "user" ? environment.content : undefined).toBe(text);
    expect(appendEntry).toHaveBeenCalledExactlyOnceWith("system-prompt:environment", {
      text,
    });
  });

  it("registers environment injection without the prompt-composition handlers", () => {
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    const { handlers, pi } = createFakePi();
    registerEnvironmentMessage(pi);
    expect(handlers.has("before_agent_start")).toBe(false);

    handlers.get("session_start")?.({}, sessionCtx("/sub/proj"));
    const messages: RequestMessages = [{ role: "user", content: "hi", timestamp: 1 }];
    const result = handlers.get("context_with_system")?.({ messages }, sessionCtx("/sub/proj")) as
      { messages?: RequestMessages } | undefined;

    expect(
      result?.messages?.[0]?.role === "user" ? result.messages[0].content : undefined,
    ).toContain("<environment>\nWorking directory: /sub/proj\n");
  });

  it("reads the sandbox notice from the branch when session_start ran first", () => {
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    const { appendEntry, handlers, pi } = createFakePi();
    registerEnvironmentMessage(pi);
    // system-prompt 的 session_start 先跑：此时还没有沙箱通告，先不定稿
    handlers.get("session_start")?.({}, sessionCtx("/proj", []));
    expect(appendEntry).not.toHaveBeenCalled();

    // bwrap 随后把通告写进当前分支
    const branch = [
      {
        type: "custom",
        customType: SANDBOX_NOTICE_ENTRY,
        data: { lines: ["Sandbox: filesystem readonly, network block"] },
      },
    ];
    const messages: RequestMessages = [{ role: "user", content: "hi", timestamp: 1 }];
    const result = handlers.get("context_with_system")?.(
      { messages },
      sessionCtx("/proj", branch),
    ) as { messages?: RequestMessages } | undefined;

    expect(
      result?.messages?.[0]?.role === "user" ? result.messages[0].content : undefined,
    ).toContain("Sandbox: filesystem readonly, network block");
    expect(appendEntry).toHaveBeenCalledWith("system-prompt:environment", {
      text: expect.stringContaining("Sandbox: filesystem readonly, network block"),
    });
  });

  it("reuses the recorded environment after resume", () => {
    const { appendEntry, handlers, pi } = createFakePi();
    systemPromptExtension(pi);
    const recorded =
      "<environment>\nWorking directory: /worktrees/proj\nOS: linux\nShell: bash\n" +
      "Date: 2026-12-01\n</environment>";
    handlers.get("session_start")?.(
      { reason: "resume" },
      sessionCtx("/worktrees/other", [
        { type: "custom", customType: "system-prompt:environment", data: { text: recorded } },
      ]),
    );

    const messages: RequestMessages = [{ role: "user", content: "hi", timestamp: 1 }];
    const result = handlers.get("context_with_system")?.(
      { messages },
      sessionCtx("/worktrees/other"),
    ) as { messages?: RequestMessages } | undefined;

    expect(appendEntry).not.toHaveBeenCalled();
    expect(result?.messages?.[0]?.role === "user" ? result.messages[0].content : undefined).toBe(
      recorded,
    );
  });

  it("requests a cwd-free prompt through context_with_system", () => {
    const { handlers, pi } = createFakePi();
    systemPromptExtension(pi);
    const messages: RequestMessages = [
      {
        role: "system",
        content: "",
        sections: { preamble: "p", cwd: "/worktrees/proj" },
        timestamp: 1,
      },
      { role: "user", content: "hi", timestamp: 2 },
    ];

    const result = handlers.get("context_with_system")?.(
      { messages },
      sessionCtx("/worktrees/proj"),
    ) as { messages?: RequestMessages } | undefined;
    const head = result?.messages?.[0];

    expect(head?.role === "system" ? head.sections : undefined).toEqual({ preamble: "p" });
  });
});

describe("formatEnvironment", () => {
  it("renders a single environment block", () => {
    expect(
      formatEnvironment({
        cwd: "/repo/proj",
        platform: "linux",
        shell: "bash",
        date: "2026-12-09",
      }),
    ).toBe(
      "<environment>\nWorking directory: /repo/proj\nOS: linux\nShell: bash\nDate: 2026-12-09\n</environment>",
    );
  });

  it("appends sandbox lines inside the block", () => {
    const out = formatEnvironment({
      cwd: "/repo/proj",
      platform: "linux",
      shell: "bash",
      date: "2026-12-09",
      sandbox: ["Sandbox: filesystem workspace-write, network block"],
    });
    expect(out).toBe(
      "<environment>\nWorking directory: /repo/proj\nOS: linux\nShell: bash\nDate: 2026-12-09\nSandbox: filesystem workspace-write, network block\n</environment>",
    );
  });

  it("renders Windows paths with forward slashes", () => {
    const out = formatEnvironment({
      cwd: String.raw`C:\work\proj`,
      platform: "win32",
      shell: "bash",
      date: "2026-12-09",
    });
    expect(out).toContain("Working directory: C:/work/proj\nOS: win32");
  });
});

describe("formatLocalDate", () => {
  it("formats local calendar fields as YYYY-MM-DD", () => {
    expect(formatLocalDate(new Date(2026, 11, 9, 23, 59))).toBe("2026-12-09");
    expect(formatLocalDate(new Date(2026, 0, 1, 0, 0))).toBe("2026-01-01");
  });
});

describe("insertEnvironmentMessage", () => {
  it("inserts the environment message after the leading system message", () => {
    vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
    const system = { role: "system", content: "prompt" } as AgentMessage;
    const user = { role: "user", content: "hi", timestamp: 1 } as AgentMessage;

    const messages = insertEnvironmentMessage([system, user], "env");

    expect(messages.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(messages[1]).toEqual({ role: "user", content: "env", timestamp: Date.now() });
    expect(messages[2]).toBe(user);
  });

  it("inserts at the front when there is no system message", () => {
    const messages = insertEnvironmentMessage([], "env");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
  });

  it("leaves the input list untouched", () => {
    const messages = [{ role: "system", content: "prompt" } as AgentMessage];
    insertEnvironmentMessage(messages, "env");
    expect(messages).toHaveLength(1);
  });
});

describe("extension handlers", () => {
  it("composes the prompt and adds exactly one environment message", () => {
    vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
    const { handlers, pi } = createFakePi();
    systemPromptExtension(pi);
    const options = promptOptions({});

    expect(handlers.get("before_agent_start")?.({ systemPromptOptions: options })).toBeUndefined();
    expect(options.customPrompt).toContain("- Read: Read files");

    const system = { role: "system", content: "", sections: { preamble: "prompt", cwd: "/proj" } };
    const user = { role: "user", content: "hi", timestamp: 1 };
    const context = handlers.get("context_with_system")?.(
      { messages: [system, user] },
      sessionCtx("/proj"),
    ) as
      | { messages?: { role: string; content?: unknown; sections?: Record<string, string> }[] }
      | undefined;

    expect(context?.messages).toHaveLength(3);
    expect(context?.messages?.[0]?.sections).not.toHaveProperty("cwd");
    expect(context?.messages?.[1]?.content).toMatch(
      /^<environment>\nWorking directory: \/proj\nOS: \S+\nShell: \S+\nDate: 2026-12-09\n<\/environment>$/,
    );
    expect(context?.messages?.[2]).toBe(user);
  });
});
