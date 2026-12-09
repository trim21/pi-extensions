/**
 * Tests for the system-prompt extension:
 * - formatTools / formatGuidelines / formatContextFiles / formatSkills: block rendering
 * - buildPrompt: placeholder substitution and tail fallback
 * - buildSystemPromptText: full assembly against the real prompt.md
 * - formatEnvironment / formatLocalDate / insertEnvironmentMessage: 环境消息
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatAgentListSection } from "../src/spawn-agent.js";
import systemPromptExtension, {
  buildPrompt,
  buildSystemPromptText,
  formatContextFiles,
  formatEnvironment,
  formatGuidelines,
  formatLocalDate,
  formatPromptPath,
  formatSkills,
  formatTools,
  insertEnvironmentMessage,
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

describe("formatContextFiles", () => {
  it("renders project instructions inside a project_context block", () => {
    const out = formatContextFiles(
      [{ path: "/a/AGENTS.md", content: "# Rules\n\nBe nice." }],
      "/a",
    );
    expect(out).toContain("<project_context>");
    expect(out).toContain(
      '<project_instructions path="./AGENTS.md">\n# Rules\n\nBe nice.\n</project_instructions>',
    );
    expect(out).toContain("</project_context>");
  });

  it("sorts context files by rendered path regardless of discovery order", () => {
    const out = formatContextFiles(
      [
        { path: "/root/b/AGENTS.md", content: "b" },
        { path: "/root/a/AGENTS.md", content: "a" },
      ],
      "/root",
    );
    expect(out.indexOf("./a/AGENTS.md")).toBeLessThan(out.indexOf("./b/AGENTS.md"));
  });

  it("omits the block when empty", () => {
    expect(formatContextFiles(undefined, "/root")).toBe("");
    expect(formatContextFiles([], "/root")).toBe("");
  });
});

describe("formatSkills", () => {
  it("renders an available_skills block with name/description/location", () => {
    const out = formatSkills(
      [{ name: "review", description: "Review a PR", filePath: "/s/review/SKILL.md" }],
      "/s",
    );
    expect(out).toContain("<available_skills>");
    expect(out).toContain("<name>review</name>");
    expect(out).toContain("<description>Review a PR</description>");
    expect(out).toContain("<location>./review/SKILL.md</location>");
    expect(out).toContain("</available_skills>");
  });

  it("escapes XML metacharacters", () => {
    const out = formatSkills(
      [{ name: "a<b&c", description: 'quote " & <tag>', filePath: "/x" }],
      "/",
    );
    expect(out).toContain("<name>a&lt;b&amp;c</name>");
    expect(out).toContain("<description>quote &quot; &amp; &lt;tag&gt;</description>");
  });

  it("excludes skills with disableModelInvocation", () => {
    expect(
      formatSkills(
        [{ name: "hidden", description: "d", filePath: "/h", disableModelInvocation: true }],
        "/",
      ),
    ).toBe("");
  });

  it("sorts skills by name then rendered path regardless of discovery order", () => {
    const out = formatSkills(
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

  it("omits the block when empty", () => {
    expect(formatSkills(undefined, "/")).toBe("");
  });
});

describe("buildPrompt", () => {
  it("replaces placeholders with their blocks", () => {
    expect(buildPrompt("A {{tools}} B {{append}}", { tools: "- read: x", append: "extra" })).toBe(
      "A - read: x B extra",
    );
  });

  it("appends non-empty blocks whose placeholder is missing", () => {
    expect(buildPrompt("static text", { tools: "- read: x", append: "extra" })).toBe(
      "static text\n- read: x\nextra",
    );
  });

  it("replaces empty blocks with empty string", () => {
    expect(buildPrompt("A {{skills}} B", { skills: "" })).toBe("A  B");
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

describe("buildSystemPromptText", () => {
  it("assembles the real prompt.md with all dynamic blocks", () => {
    vi.setSystemTime(new Date("2026-04-16T12:34:56Z"));
    const out = buildSystemPromptText(PROMPT_MD, {
      cwd: "/home/user/proj",
      selectedTools: ["read", "bash"],
      toolSnippets: { read: "Read files", bash: "Run commands" },
      promptGuidelines: ["Use read for files"],
      contextFiles: [{ path: "/home/user/proj/AGENTS.md", content: "rules" }],
      skills: [{ name: "review", description: "Review a PR", filePath: "/s/SKILL.md" }],
      appendSystemPrompt: "extra",
    });

    expect(out).toContain("You are an expert coding assistant operating inside pi");
    expect(out).toContain("- bash: Run commands\n- read: Read files");
    expect(out).toContain("## Guidelines\n\nUse read for files");
    expect(out).toContain('<project_instructions path="./AGENTS.md">');
    expect(out).toContain("<location>/s/SKILL.md</location>");
    expect(out).toContain("<available_skills>");
    expect(out).toContain("extra");
    expect(out).not.toContain("Current working directory");
    expect(out).not.toContain("/home/user/proj");
    expect(out).not.toContain("{{");
  });

  it("includes tool-level guidelines supplied by pi", () => {
    const agentList = formatAgentListSection([
      { name: "scout", description: "Fast recon", systemPrompt: "", filePath: "" },
    ]);
    const out = buildSystemPromptText(PROMPT_MD, {
      cwd: "/tmp",
      selectedTools: ["spawn-agent", "aft_outline"],
      toolGuidelines: { "spawn-agent": [agentList], aft_outline: [AFT_GUIDELINES] },
    });

    expect(out).toContain("## Guidelines");
    expect(out).toContain("### Available subagents");
    expect(out).toContain(AFT_GUIDELINES);
  });

  it("handles missing dynamic data gracefully", () => {
    vi.setSystemTime(new Date("2026-04-16T00:00:00Z"));
    const out = buildSystemPromptText(PROMPT_MD, { cwd: "/tmp" });

    expect(out).toContain("(none)");
    expect(out).not.toContain("<available_skills>");
    expect(out).not.toContain("<project_context>");
    expect(out).not.toContain("## Guidelines");
    expect(out).not.toContain("Current working directory");
    expect(out).not.toContain("{{");
  });

  it("renders the same prompt for the same project in different worktrees", () => {
    vi.setSystemTime(new Date("2026-04-16T12:34:56Z"));

    expect(buildSystemPromptText(PROMPT_MD, worktreeInputs("/worktrees/aaa/proj"))).toBe(
      buildSystemPromptText(PROMPT_MD, worktreeInputs("/worktrees/zzz/proj")),
    );
  });

  it("keeps the system prompt identical across dates", () => {
    vi.setSystemTime(new Date("2026-12-09T23:59:00Z"));
    const first = buildSystemPromptText(PROMPT_MD, worktreeInputs("/worktrees/proj"));
    vi.setSystemTime(new Date("2026-12-10T00:01:00Z"));
    expect(buildSystemPromptText(PROMPT_MD, worktreeInputs("/worktrees/proj"))).toBe(first);
  });

  it("matches a machine-independent snapshot", () => {
    vi.setSystemTime(new Date("2026-04-16T12:34:56Z"));
    const out = buildSystemPromptText(PROMPT_MD, {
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
      appendSystemPrompt: "extra guidance",
    });

    expect(out).toMatchSnapshot();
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

type AnyHandler = (event: any, ctx: any) => unknown;

function noop() {}

function recordHandler(handlers: Map<string, AnyHandler>) {
  return (name: string, handler: AnyHandler) => {
    handlers.set(name, handler);
    return noop;
  };
}

function loadHandlers() {
  const handlers = new Map<string, AnyHandler>();
  const pi = { on: recordHandler(handlers) } as unknown as ExtensionAPI;
  systemPromptExtension(pi);
  return handlers;
}

describe("extension handlers", () => {
  it("keeps the replaced system prompt and only adds one environment message", () => {
    vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
    const handlers = loadHandlers();
    const options = { cwd: "/proj", selectedTools: ["Read"], toolSnippets: { Read: "Read files" } };

    const started = handlers.get("before_agent_start")!({ systemPromptOptions: options }, {});
    expect(started).toEqual({ systemPrompt: buildSystemPromptText(PROMPT_MD, options) });

    const system = { role: "system", content: "prompt" };
    const user = { role: "user", content: "hi", timestamp: 1 };
    const context = handlers.get("context_with_system")!(
      { messages: [system, user] },
      {
        cwd: "/proj",
      },
    ) as { messages: any[] };

    expect(context.messages).toHaveLength(3);
    expect(context.messages[0]).toBe(system);
    expect(context.messages[1].content).toMatch(
      /^<environment>\nWorking directory: \/proj\nOS: \S+\nShell: \S+\nDate: \d{4}-\d{2}-\d{2}\n<\/environment>$/,
    );
    expect(context.messages[2]).toBe(user);
  });
});
