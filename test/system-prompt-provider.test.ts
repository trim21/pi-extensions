/**
 * 端到端：起一个假的 OpenAI 兼容服务端，让 pi 用真实会话（真实扩展链、真实
 * prompt 组装、真实序列化）去请求它，断言真正发到 wire 上的 system prompt。
 */
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect } from "vitest";

import systemPromptExtension from "../src/system-prompt/index.js";
import magicContextSectionsExtension, {
  MAGIC_CONTEXT_BLOCK,
} from "./fixtures/magic-context-sections.js";
import { it, type TempDirs } from "./temp-dirs.js";

interface WireMessage {
  role: string;
  content: unknown;
}

interface RecordedRequest {
  messages: WireMessage[];
}

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type: string; text: string } => {
        return (
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          "text" in part &&
          typeof part.text === "string"
        );
      })
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

async function startFakeProvider() {
  const requests: RecordedRequest[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push(JSON.parse(body) as RecordedRequest);
      const chunk = (delta: unknown, finish: string | null): string =>
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 0,
          model: "fake-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ role: "assistant", content: "ok" }, null));
      response.write(chunk({}, "stop"));
      response.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 0,
          model: "fake-model",
          choices: [],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })}\n\n`,
      );
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    requests,
    port,
    close: (): Promise<void> =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

async function runPrompts(tempDirs: TempDirs, port: number, prompts: string[]): Promise<string> {
  const cwd = await tempDirs.create("pi-prompt-cwd-");
  const agentDir = await tempDirs.create("pi-prompt-agent-");
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${String(port)}/v1`,
          api: "openai-completions",
          apiKey: "test",
          models: [{ id: "fake-model" }],
        },
      },
    }),
  );

  const settingsManager = SettingsManager.create(cwd, agentDir);
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    extensionFactories: [systemPromptExtension, magicContextSectionsExtension],
  });
  await loader.reload();

  const modelRuntime = await ModelRuntime.create({
    modelsPath: join(agentDir, "models.json"),
    authPath: join(agentDir, "auth.json"),
  });
  const model = modelRuntime.getModel("fake", "fake-model");
  if (!model) {
    throw new Error("fake model was not registered by models.json");
  }

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model,
    tools: [],
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader: loader,
    modelRuntime,
  });
  await session.bindExtensions({ mode: "rpc" });
  try {
    for (const prompt of prompts) {
      await session.prompt(prompt);
    }
  } finally {
    session.dispose();
  }
  return cwd;
}

function systemPromptOf(request: RecordedRequest): string {
  const system = request.messages.filter((message) => message.role === "system");
  return system.map((message) => textOf(message.content)).join("\n\n");
}

describe("system prompt on the wire", () => {
  it("sends the magic-context section and no cwd section", async ({ tempDirs }) => {
    const provider = await startFakeProvider();
    try {
      const cwd = await runPrompts(tempDirs, provider.port, ["hello"]);
      expect(provider.requests).toHaveLength(1);

      const systemPrompt = systemPromptOf(provider.requests[0]);
      expect(systemPrompt).toContain(MAGIC_CONTEXT_BLOCK);
      expect(systemPrompt).toContain("Available tools:");
      expect(systemPrompt).not.toContain("<cwd>");
      expect(systemPrompt).not.toContain(cwd);
    } finally {
      await provider.close();
    }
  }, 30_000);

  it("keeps the system prompt byte-identical across turns", async ({ tempDirs }) => {
    const provider = await startFakeProvider();
    try {
      await runPrompts(tempDirs, provider.port, ["hello", "again"]);
      expect(provider.requests).toHaveLength(2);

      const first = systemPromptOf(provider.requests[0]);
      const second = systemPromptOf(provider.requests[1]);
      expect(second).toBe(first);
      expect(first).toContain(MAGIC_CONTEXT_BLOCK);
    } finally {
      await provider.close();
    }
  }, 30_000);
});
