/**
 * 扩展链 + 宿主真实组装的集成测试：同时加载本扩展与一个模仿 magic-context 的
 * 测试扩展，按 pi 的 handler 顺序跑完 `before_agent_start`，再用 pi 真实的
 * `buildSystemPromptSections` 组装、用 `getSystemMessageText` 渲染，断言最终
 * 发给模型的 system prompt。
 */
import { getSystemMessageText } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import systemPromptExtension, { stripCwdSection } from "../src/system-prompt/index.js";
import magicContextSectionsExtension, {
  MAGIC_CONTEXT_BLOCK,
} from "./fixtures/magic-context-sections.js";

type ExtensionFactory = (pi: ExtensionAPI) => void;
type Handler = (event: unknown) => unknown;

const noop = (): void => {};

const hostEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const host = (await import(new URL("core/system-prompt.js", hostEntry).href)) as {
  buildSystemPromptSections: (options: unknown) => Record<string, string>;
};

function hostOptions() {
  return {
    cwd: "/worktrees/proj",
    selectedTools: ["read"],
    toolSnippets: { read: "Read files" },
    toolGuidelines: {},
    promptGuidelines: [],
    appendSystemPrompt: "extra guidance",
    sections: {} as Record<string, string>,
    contextFiles: [{ path: "/worktrees/proj/AGENTS.md", content: "project rules" }],
    skills: [
      {
        name: "review",
        description: "Review a PR",
        filePath: "/worktrees/proj/.agents/skills/review/SKILL.md",
      },
    ],
  };
}

/** 按 pi 的顺序跑扩展的 before_agent_start：load order、同一份可变 options */
function runBeforeAgentStart(extensions: ExtensionFactory[], options: unknown) {
  const handlers: Handler[] = [];
  const pi = {
    on: (name: string, handler: Handler) => {
      if (name === "before_agent_start") {
        handlers.push(handler);
      }
      return () => handlers.splice(handlers.indexOf(handler), 1);
    },
    events: { emit: noop, on: () => noop },
  } as unknown as ExtensionAPI;
  for (const extension of extensions) {
    extension(pi);
  }

  const results = handlers.map((handler) => handler({ systemPromptOptions: options }));
  const forced = results.find(
    (result): result is { systemPrompt: string } =>
      typeof result === "object" && result !== null && "systemPrompt" in result,
  );
  return { handlers: handlers.length, forced };
}

function requestText(options: ReturnType<typeof hostOptions>): string {
  const sections = host.buildSystemPromptSections(options);
  const head = { role: "system" as const, content: "", sections, timestamp: 0 };
  const request = stripCwdSection([head]);
  return getSystemMessageText(request[0] as never);
}

describe("system prompt extension chain", () => {
  it("runs both extensions and keeps their sections in the real host assembly", () => {
    const options = hostOptions();
    const run = runBeforeAgentStart(
      [systemPromptExtension, magicContextSectionsExtension],
      options,
    );

    expect(run.handlers).toBe(2);
    expect(run.forced).toBeUndefined();

    const sections = host.buildSystemPromptSections(options);
    expect(Object.keys(sections)).toEqual([
      "preamble",
      "addendum",
      "project_context",
      "skills",
      "cwd",
      "magic_context",
    ]);
    expect(sections.magic_context).toContain(MAGIC_CONTEXT_BLOCK);

    const sent = requestText(options);
    expect(sent).toContain(MAGIC_CONTEXT_BLOCK);
    expect(sent).toContain("<addendum>\nextra guidance\n</addendum>");
    expect(sent).toContain("<available_skills>");
    expect(sent).toContain('<project_instructions path="./AGENTS.md">');
    expect(sent).toContain("Available tools:"); // sanity: preamble landed
    expect(sent).not.toContain("<cwd>");
    expect(sent).not.toContain("/worktrees/proj");
  });

  it("is byte-stable across two runs", () => {
    const first = runBeforeAgentStart(
      [systemPromptExtension, magicContextSectionsExtension],
      hostOptions(),
    );
    const second = runBeforeAgentStart(
      [systemPromptExtension, magicContextSectionsExtension],
      hostOptions(),
    );

    expect(first.forced).toBeUndefined();
    expect(second.forced).toBeUndefined();
    expect(requestText(hostOptions())).toBe(requestText(hostOptions()));
  });

  it("keeps the foreign section when the other extension registers first", () => {
    const options = hostOptions();
    runBeforeAgentStart([magicContextSectionsExtension, systemPromptExtension], options);

    const sent = requestText(options);
    expect(sent).toContain(MAGIC_CONTEXT_BLOCK);
    expect(sent).not.toContain("<cwd>");
  });

  it("matches a snapshot of what is sent to the model", () => {
    const options = hostOptions();
    runBeforeAgentStart([systemPromptExtension, magicContextSectionsExtension], options);

    expect(requestText(options)).toMatchSnapshot();
  });
});
