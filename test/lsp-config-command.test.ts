/**
 * `/lsp-config` 命令：按需把 `src/lib/lsp/lsp-config.md` 注入上下文。
 * 文档内容不进入默认上下文，命令本身在未启用 LSP 时也可用。
 */
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { createLspManager } from "../src/lib/lsp/lsp.js";

const failRead = vi.hoisted(() => ({ enabled: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (path: unknown, options?: unknown) => {
      if (failRead.enabled) {
        failRead.enabled = false;
        throw new Error("boom");
      }
      return actual.readFile(path as never, options as never);
    },
  };
});

interface RegisteredCommand {
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

function createFakePi(): {
  pi: ExtensionAPI;
  commands: Map<string, RegisteredCommand>;
  sendMessage: ReturnType<typeof vi.fn>;
} {
  const commands = new Map<string, RegisteredCommand>();
  const sendMessage = vi.fn();
  const pi = {
    on: vi.fn(),
    sendMessage,
    registerCommand: (name: string, command: RegisteredCommand) => {
      commands.set(name, command);
    },
  } as unknown as ExtensionAPI;
  return { pi, commands, sendMessage };
}

function createManager(): {
  commands: Map<string, RegisteredCommand>;
  sendMessage: ReturnType<typeof vi.fn>;
} {
  const { pi, commands, sendMessage } = createFakePi();
  createLspManager(
    pi,
    { onEnabled: vi.fn() },
    {
      globalConfigPath: join(tmpdir(), "pi-lsp-config-command-no-global.json"),
    },
  );
  return { commands, sendMessage };
}

describe("/lsp-config command", () => {
  it("把完整文档作为可见自定义消息注入，且不触发回合", async () => {
    const { commands, sendMessage } = createManager();
    const command = commands.get("lsp-config");
    expect(command).toBeDefined();

    const notify = vi.fn();
    await command!.handler("", { ui: { notify } } as unknown as ExtensionCommandContext);

    const expected = await readFile(
      new URL("../src/lib/lsp/lsp-config.md", import.meta.url),
      "utf8",
    );
    expect(sendMessage).toHaveBeenCalledOnce();
    const [message, options] = sendMessage.mock.calls[0] ?? [];
    expect(message).toMatchObject({ customType: "lsp-config", content: expected, display: true });
    // triggerTurn: false：idle 时只追加消息，流式时等本轮结束后追加，都不开始新回合
    expect(options).toEqual({ triggerTurn: false });
    expect(notify).not.toHaveBeenCalled();
  });

  it("未启用 LSP 时也能查阅，文档读取失败时 notify", async () => {
    const { commands, sendMessage } = createManager();
    const notify = vi.fn();
    failRead.enabled = true;
    await commands.get("lsp-config")!.handler("", {
      ui: { notify },
    } as unknown as ExtensionCommandContext);
    expect(failRead.enabled).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("boom"), "error");
  });
});
