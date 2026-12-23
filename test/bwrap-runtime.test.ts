import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEventBus, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SANDBOX_NOTICE_ENTRY } from "../src/lib/sandbox-notice.js";

vi.mock("../src/bwrap/core.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/bwrap/core.js")>();
  return {
    ...actual,
    findBwrap: () => {
      throw new Error("bwrap (bubblewrap) not found in PATH");
    },
  };
});

// 本文件只验证审批流与结果拼装：沙箱执行路径降级为本地执行（真实 bwrap 行为由
// bwrap-sandbox.test.ts 覆盖）。bwrapOpsCreateMock / localOpsCreateMock 记录调用供
// 「走了哪条路径、注入了什么环境」断言，执行本身仍走真实实现。
vi.mock("../src/bwrap/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/bwrap/exec.js")>();
  return {
    ...actual,
    createBwrapBashOperations: (...args: unknown[]) => {
      bwrapOpsCreateMock(...args);
      return createLocalBashOperations();
    },
    createLocalBashOperations: (...args: unknown[]) => {
      localOpsCreateMock(...args);
      return actual.createLocalBashOperations(
        ...(args as Parameters<typeof actual.createLocalBashOperations>),
      );
    },
  };
});

const { localOpsCreateMock, bwrapOpsCreateMock } = vi.hoisted(() => ({
  localOpsCreateMock: vi.fn(),
  bwrapOpsCreateMock: vi.fn(),
}));

import type { BwrapConfig } from "../src/bwrap/core.js";
import {
  ALLOW_ONCE,
  BACK,
  BashInterruptedError,
  type BwrapRuntime,
  createBwrapRuntime,
  DENY,
  DENY_WITH_REASON,
  describeSandbox,
  EDIT_RULES,
  RUN_IN_SANDBOX,
} from "../src/bwrap/runtime.js";
import { createRequestPolicy, type RequestPolicy } from "../src/lib/request-policy.js";

beforeAll(() => {
  // Bash 输出运行时落盘到 agent-dir/tmp：测试环境指向可写的临时目录
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "cc-bwrap-agent-dir-"));
});

function setupRuntime(
  policy: RequestPolicy = createRequestPolicy(),
  config?: BwrapConfig,
  env?: Readonly<Record<string, string>>,
) {
  const runtime = createBwrapRuntime(policy, config, env);
  const pi = {
    getFlag: vi.fn(() => false),
    registerFlag: vi.fn(),
    on: vi.fn(),
    registerCommand: vi.fn(),
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
  };
  runtime.setup(pi as never);
  return { runtime, pi };
}

function fullAccessContext(ui: unknown, abort: () => void = vi.fn(), cwd = process.cwd()) {
  return {
    cwd,
    hasUI: true,
    sessionManager: { getSessionId: () => "test-session" },
    signal: undefined,
    abort,
    ui,
  } as never;
}

function sessionContext(
  branch: unknown[] = [],
  cwd = process.cwd(),
  hasUI = true,
): {
  cwd: string;
  hasUI: boolean;
  ui: unknown;
  sessionManager: { getBranch: () => unknown[] };
} {
  const ui = { notify: vi.fn(), setStatus: vi.fn(), theme: { fg: (_c: string, t: string) => t } };
  return { cwd, hasUI, ui, sessionManager: { getBranch: () => branch } };
}

function sessionStartHandler(pi: { on: ReturnType<typeof vi.fn> }) {
  const call = pi.on.mock.calls.find((c) => c[0] === "session_start");
  return call?.[1] as (event: unknown, ctx: unknown) => void;
}

function lastSandboxNotice(pi: { events: { emit: ReturnType<typeof vi.fn> } }) {
  return pi.events.emit.mock.calls.at(-1)?.[1] as { lines: string[] } | undefined;
}

function broadcastSandboxNotice(
  pi: { on: ReturnType<typeof vi.fn>; events: { emit: ReturnType<typeof vi.fn> } },
  hasUI = true,
): { lines: string[] } | undefined {
  sessionStartHandler(pi)({}, sessionContext([], process.cwd(), hasUI));
  return lastSandboxNotice(pi);
}

function startSession(
  runtime: BwrapRuntime,
  pi: { on: ReturnType<typeof vi.fn>; events: { emit: ReturnType<typeof vi.fn> } },
  branch: unknown[] = [],
): { lines: string[] } | undefined {
  sessionStartHandler(pi)({}, sessionContext(branch));
  return lastSandboxNotice(pi);
}

/** 调用已注册的 /bwrap-* 命令处理器（runCommand → handler(args, ctx)）。 */
async function runBwrapCommand(
  pi: { registerCommand: ReturnType<typeof vi.fn> },
  name: string,
  ctx: unknown,
): Promise<void> {
  const call = pi.registerCommand.mock.calls.find((c) => c[0] === name);
  if (!call) {
    throw new Error(`command not registered: ${name}`);
  }
  const { handler } = call[1] as { handler: (args: string, ctx: unknown) => Promise<void> };
  await handler("", ctx);
}

/** 命令 handler 的 ctx：只用到 cwd / hasUI / ui（notify + setStatus + theme）。 */
function commandContext() {
  const cwd = process.cwd();
  const ui = {
    notify: vi.fn(),
    setStatus: vi.fn(),
    theme: { fg: (_color: string, text: string) => text },
  };
  return { ctx: { cwd, hasUI: true, ui } as never, ui };
}

/** 调用 before_agent_start 处理器并返回注入后的 system prompt。 */

describe("BwrapRuntime", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localOpsCreateMock.mockReset();
    bwrapOpsCreateMock.mockReset();
  });

  it("registers lifecycle handlers and bwrap commands in setup", () => {
    const { pi } = setupRuntime();
    expect(pi.on).toHaveBeenCalledWith("session_start", expect.any(Function));
    expect(pi.on).toHaveBeenCalledWith("session_shutdown", expect.any(Function));
    expect(pi.registerCommand).toHaveBeenCalledWith("bwrap-fs-readonly", expect.any(Object));
    expect(pi.registerCommand).toHaveBeenCalledWith("bwrap-network-block", expect.any(Object));
    expect(pi.registerCommand).toHaveBeenCalledWith("bwrap-deny-request", expect.any(Object));
    expect(pi.registerCommand).toHaveBeenCalledWith("bwrap-allow-request", expect.any(Object));
    expect(pi.registerCommand).toHaveBeenCalledWith("bwrap-yolo", expect.any(Object));
  });

  it("persists the sandbox notice as a session entry", () => {
    const { runtime, pi } = setupRuntime();
    const notice = startSession(runtime, pi);

    expect(pi.appendEntry).toHaveBeenCalledWith(SANDBOX_NOTICE_ENTRY, notice);
  });

  describe("bwrap binary unavailable", () => {
    // Linux/macOS 语义：bwrap 缺失时 fail closed，普通命令一律拒绝。
    // Windows 上 bwrap 缺失是预期状态，走"每条命令人工审核"分支（见下方
    // "Windows" describe），此测试在 Windows CI 上跳过。
    it.skipIf(process.platform === "win32")(
      "refuses all commands instead of degrading to allow-all",
      async () => {
        const { runtime, pi } = setupRuntime();
        startSession(runtime, pi);
        await expect(
          runtime.execute({
            toolCallId: "test",
            command: "echo should-not-run",
            ctx: {
              cwd: process.cwd(),
              hasUI: true,
              sessionManager: { getSessionId: () => "test-session" },
            } as never,
          }),
        ).rejects.toThrow(/refusing to execute commands without sandboxing/);
      },
    );

    it("still runs commands after the user explicitly switches to allow-all", async () => {
      const { runtime, pi } = setupRuntime();
      startSession(runtime, pi);
      runtime.setMode(process.cwd(), { fs: "allow-all", network: "allow-all" });
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf runtime",
        ctx: {
          cwd: process.cwd(),
          hasUI: true,
          sessionManager: { getSessionId: () => "test-session" },
        } as never,
      });
      expect(result).toMatchObject({ exitCode: 0, output: "runtime" });
    });
  });

  it("配置注入的 env 同时到达沙箱与本地执行路径", async () => {
    const env = { GIT_EDITOR: "true" };
    const { runtime } = setupRuntime(createRequestPolicy(), undefined, env);
    runtime.setMode(process.cwd(), { fs: "workspace-write" });

    // 沙箱路径：用户在审批框选「Run this in sandbox」，命令进 bwrap
    await runtime.execute({
      toolCallId: "sandbox",
      command: "printf sandboxed",
      requestFullAccess: true,
      ctx: fullAccessContext({ select: vi.fn(async () => RUN_IN_SANDBOX), input: vi.fn() }),
    });
    expect(bwrapOpsCreateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
      env,
    );

    // 本地路径：fs 与 network 均 allow-all，执行层用同一份干净环境 + shell -lc
    runtime.setMode(process.cwd(), { fs: "allow-all", network: "allow-all" });
    const result = await runtime.execute({
      toolCallId: "local",
      command: "printf local",
      ctx: fullAccessContext({ select: vi.fn(), input: vi.fn() }),
    });

    // 本地路径拿到同一份注入项（合并进 shellBaseEnv，由 bash -lc 执行）
    expect(localOpsCreateMock).toHaveBeenCalledWith(env);
    expect(result).toMatchObject({ exitCode: 0, output: "local" });
  });

  it("executes through its selected allow-all policy", async () => {
    const { runtime } = setupRuntime();
    runtime.setMode(process.cwd(), { fs: "allow-all", network: "allow-all" });
    const result = await runtime.execute({
      toolCallId: "test",
      command: "printf runtime",
      ctx: {
        cwd: process.cwd(),
        hasUI: true,
        sessionManager: { getSessionId: () => "test-session" },
      } as never,
    });
    expect(result).toMatchObject({ exitCode: 0, output: "runtime" });
  });

  it("returns the full result for non-zero exit codes instead of throwing", async () => {
    const { runtime } = setupRuntime();
    runtime.setMode(process.cwd(), { fs: "allow-all", network: "allow-all" });
    const result = await runtime.execute({
      toolCallId: "test",
      command: "sh -c 'printf oops; exit 3'",
      ctx: {
        cwd: process.cwd(),
        hasUI: true,
        sessionManager: { getSessionId: () => "test-session" },
      } as never,
    });
    expect(result).toMatchObject({ exitCode: 3, output: "oops" });
  });

  it("attaches partial output to timeout errors", async () => {
    const { runtime } = setupRuntime();
    runtime.setMode(process.cwd(), { fs: "allow-all", network: "allow-all" });
    await expect(
      runtime.execute({
        toolCallId: "test",
        // 超时窗口要容得下登录 shell 加载 profile 的开销，否则 printf 还没跑就被杀了
        command: "printf partial; sleep 5",
        timeout: 1,
        ctx: {
          cwd: process.cwd(),
          hasUI: true,
          sessionManager: { getSessionId: () => "test-session" },
        } as never,
      }),
    ).rejects.toMatchObject({
      kind: "timeout",
      name: "TimeoutError",
      message: "Command timed out after 1 seconds",
      partial: { output: "partial" },
    });
  });

  it("attaches partial output to abort errors", async () => {
    const { runtime } = setupRuntime();
    runtime.setMode(process.cwd(), { fs: "allow-all", network: "allow-all" });
    const controller = new AbortController();
    const promise = runtime.execute({
      toolCallId: "test",
      command: "printf partial; sleep 1",
      signal: controller.signal,
      ctx: {
        cwd: process.cwd(),
        hasUI: true,
        sessionManager: { getSessionId: () => "test-session" },
      } as never,
    });
    // 等待窗口要容得下登录 shell 加载 profile 的开销，否则 printf 还没跑就被中断了
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    const abortError = (await promise.catch((error: unknown) => error)) as BashInterruptedError;
    expect(abortError).toBeInstanceOf(BashInterruptedError);
    expect(abortError).toMatchObject({
      kind: "aborted",
      name: "AbortError",
      message: "Command aborted by user",
    });
    expect(abortError.partial.output).toBe("partial");
    expect(abortError.elapsedMs).toBeGreaterThanOrEqual(300);
  });

  it("excludes the approval dialog wait from the aborted duration", async () => {
    const { runtime } = setupRuntime();
    runtime.setMode(process.cwd(), { fs: "workspace-write" });
    const controller = new AbortController();
    // 审批弹窗停留 200ms 才放行：这段等待是用户 UI 操作，不属于命令运行时间
    const select = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return ALLOW_ONCE;
    });
    const promise = runtime.execute({
      toolCallId: "test",
      command: "printf partial; sleep 5",
      requestFullAccess: true,
      signal: controller.signal,
      ctx: fullAccessContext({ select, input: vi.fn() }, vi.fn(), process.cwd()),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    const abortError = (await promise.catch((error: unknown) => error)) as BashInterruptedError;
    expect(select).toHaveBeenCalled();
    expect(abortError.kind).toBe("aborted");
    expect(abortError.elapsedMs).toBeLessThan(150);
  });

  it("rejects full-access requests before execution without a UI", async () => {
    const { runtime } = setupRuntime();
    await expect(
      runtime.execute({
        toolCallId: "test",
        command: "printf should-not-run",
        requestFullAccess: true,
        ctx: { cwd: process.cwd(), hasUI: false } as never,
      }),
    ).rejects.toThrow(/User denied unsandboxed execution/);
  });

  it("rejects full-access requests from a codemode call without a dialog", async () => {
    const { runtime } = setupRuntime();
    const select = vi.fn();
    const ctx = fullAccessContext({ select, notify: vi.fn(), input: vi.fn() });

    await expect(
      runtime.execute({
        toolCallId: "test",
        command: "printf should-not-run",
        requestFullAccess: true,
        ctx,
        unapprovable: true,
      }),
    ).rejects.toThrow(/codemode cannot ask for/);
    expect(select).not.toHaveBeenCalled();
  });

  it("runs headless sessions under the configured mode instead of forcing readonly", async () => {
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"),
      JSON.stringify({ fs: { mode: "allow-all" }, network: { mode: "allow-all" } }),
    );
    const { runtime } = setupRuntime();
    try {
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf runtime",
        ctx: {
          cwd: process.cwd(),
          hasUI: false,
          sessionManager: { getSessionId: () => "test-session" },
        } as never,
      });
      expect(result).toMatchObject({ exitCode: 0, output: "runtime" });
      // allow-all 不进沙箱：只有沙箱执行才会附沙箱状态块
      expect(result.sandboxHint).toBeUndefined();
    } finally {
      rmSync(join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"), { force: true });
    }
  });

  describe("approval rules", () => {
    beforeEach(() => {
      // 在测试 agent 目录写入带 approvalRules 的全局配置
      writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"),
        JSON.stringify({
          approvalRules: [
            { action: "allow", pattern: "git status *" },
            { action: "deny", pattern: "git push *" },
          ],
        }),
      );
    });

    it("auto-allows commands matching an allow rule without a dialog", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      // workspace-write + approvalRules.allow(git status *) → 直接放行，不弹框
      const select = vi.fn();
      const result = await runtime.execute({
        toolCallId: "test",
        command: "git status",
        requestFullAccess: true,
        description: "test",
        ctx: fullAccessContext({ select, input: vi.fn() }),
      });
      expect(result).toMatchObject({ exitCode: 0 });
      expect(select).not.toHaveBeenCalled();
    });

    it("auto-denies commands matching a deny rule without a dialog", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn();
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "git push origin main",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }),
        }),
      ).rejects.toThrow(/Command denied by bwrap approval rule/);
      expect(select).not.toHaveBeenCalled();
    });

    it("falls back to the dialog when no rule matches", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => ALLOW_ONCE);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "git rev-parse --abbrev-ref HEAD",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }),
      });
      expect(select).toHaveBeenCalled();
      expect(result).toMatchObject({ exitCode: 0 });
    });

    it("does not auto-allow a file redirect under an echo * rule", async () => {
      writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"),
        JSON.stringify({
          approvalRules: [{ action: "allow", pattern: "echo *" }],
        }),
      );
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => DENY);
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "echo '' > file",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }),
        }),
      ).rejects.toThrow(/User denied unsandboxed execution/);
      expect(select).toHaveBeenCalled();
      rmSync(join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"), { force: true });
    });

    it("shows only unallowed patterns in the edit submenu when part of a chain is pre-approved", async () => {
      // 覆盖全局规则：`echo *` 已 allow，`head *` 未允许
      writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"),
        JSON.stringify({
          approvalRules: [{ action: "allow", pattern: "echo *" }],
        }),
      );
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-partial-allow-"));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockImplementationOnce(async (_title: string, options: string[]) => {
          // 子菜单只列出未允许的 `head *`，不含已允许的 `echo *`
          expect(options).toEqual(["☐ head *", BACK]);
          return "☐ head *";
        })
        .mockResolvedValueOnce(BACK)
        .mockResolvedValueOnce(ALLOW_ONCE);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "echo hi && head -n 1 /dev/null",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
      });
      expect(result).toMatchObject({ exitCode: 0 });
      // 勾选持久化只写入未允许的 pattern，已 allow 的不重复写入
      const config = JSON.parse(readFileSync(join(directory, ".pi", "sandbox.json"), "utf8")) as {
        approvalRules: { action: string; pattern: string }[];
      };
      expect(config.approvalRules).toEqual([{ action: "allow", pattern: "head *" }]);
      // 重置全局规则，避免残留影响后续 describe 的审批断言
      rmSync(join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"), { force: true });
    });
  });

  describe("full-access approval dialog", () => {
    it("runs the command when the user approves once", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => ALLOW_ONCE);
      const abort = vi.fn();
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf approved",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }, abort),
      });
      expect(result).toMatchObject({ exitCode: 0, output: "approved" });
      expect(abort).not.toHaveBeenCalled();
    });

    it("runs the command in the sandbox and reports it when the user picks Run this in sandbox", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => RUN_IN_SANDBOX);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf sandboxed",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }),
      });
      // 提权被拒：命令走沙箱执行路径，而不是审批放行的本地路径
      expect(bwrapOpsCreateMock).toHaveBeenCalled();
      expect(result).toMatchObject({ exitCode: 0, output: "sandboxed" });
      // 沙箱作用域由提醒块说明：不再附失败时的状态块（会再提示 dangerouslyDisableSandbox）
      expect(result.sandboxHint).toBeUndefined();
      expect(result.sandboxReminder).toMatchInlineSnapshot(`
        "Warning: The user chose to run this command in the sandbox instead of approving unsandboxed execution.
        Reconsider whether this command needs full permissions before requesting them again."
      `);
    });

    it("does not persist allow rules when the user picks Run this in sandbox", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-sandbox-choice-"));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      // 子菜单勾选了 pattern，但主决策是「在沙盒内执行」：allow 规则会自动放行非沙盒
      // 执行，与该选择矛盾，不持久化
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockResolvedValueOnce("☐ printf *")
        .mockResolvedValueOnce(BACK)
        .mockResolvedValueOnce(RUN_IN_SANDBOX);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf choice",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
      });
      expect(result).toMatchObject({ exitCode: 0, output: "choice" });
      expect(existsSync(join(directory, ".pi", "sandbox.json"))).toBe(false);
    });

    it("folds the persistable patterns behind the edit option instead of listing them", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async (_title: string, options: string[]) => {
        // 主决策层只列动作：pattern 不再直接铺开，收进 Edit approval rules
        expect(options).toEqual([ALLOW_ONCE, RUN_IN_SANDBOX, DENY, DENY_WITH_REASON, EDIT_RULES]);
        return ALLOW_ONCE;
      });
      await runtime.execute({
        toolCallId: "test",
        command: "printf approved",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }),
      });
      expect(select).toHaveBeenCalledTimes(1);
    });

    it("returns to the main decision when the edit submenu is dismissed", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-back-"));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      // 子菜单关闭（Esc）= 回到主菜单：未勾选任何规则，Allow once 放行且不写配置
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(ALLOW_ONCE);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf back",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
      });
      expect(result).toMatchObject({ exitCode: 0, output: "back" });
      expect(existsSync(join(directory, ".pi", "sandbox.json"))).toBe(false);
    });

    it("shows the resolved exec cwd inside the approval dialog when workdir is provided", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => ALLOW_ONCE);
      // workdir 传相对路径（原始参数值），cwd 是 bash 工具解析后的实际执行目录
      const execCwd = mkdtempSync(join(tmpdir(), "cc-bwrap-workdir-"));
      await runtime.execute({
        toolCallId: "test",
        command: "printf wd",
        requestFullAccess: true,
        cwd: execCwd,
        ctx: fullAccessContext({ select, input: vi.fn() }),
      });
      expect(select).toHaveBeenCalledWith(
        expect.stringContaining(`Workdir: ${execCwd}`),
        expect.anything(),
        expect.anything(),
      );
    });

    it("uses plain paragraphs instead of --- separators under Paseo", async () => {
      vi.stubEnv("PASEO_AGENT_ID", "agent-1");
      try {
        const { runtime } = setupRuntime();
        runtime.setMode(process.cwd(), { fs: "workspace-write" });
        const titles: string[] = [];
        const select = vi.fn(async (title: string, options: string[]) => {
          expect(options).toContain(ALLOW_ONCE);
          titles.push(title);
          return ALLOW_ONCE;
        });
        await runtime.execute({
          toolCallId: "test",
          command: "printf paseo",
          description: "needs network",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }),
        });
        const title = titles[0];
        expect(title).not.toContain("---");
        expect(title).toBe(
          "Allow this command to run without sandbox?\n\n" +
            "Reason: needs network\n\n" +
            "```\nprintf paseo\n```",
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("omits the workdir line when the workdir argument is absent", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => ALLOW_ONCE);
      await runtime.execute({
        toolCallId: "test",
        command: "printf ok",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }),
      });
      expect(select).toHaveBeenCalledWith(
        expect.not.stringContaining("Workdir"),
        expect.anything(),
        expect.anything(),
      );
    });

    it("aborts and denies when the selection is dismissed", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn().mockResolvedValue(undefined);
      const abort = vi.fn();
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf should-not-run",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }, abort),
        }),
      ).rejects.toThrow(/User denied the command execution/);
      expect(abort).toHaveBeenCalled();
    });

    it("denies without feedback when the user denies", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => DENY);
      const abort = vi.fn();
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf should-not-run",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }, abort),
        }),
      ).rejects.toThrow(/User denied unsandboxed execution/);
      expect(abort).not.toHaveBeenCalled();
    });

    it("includes the typed reason when the user denies with reason", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => DENY_WITH_REASON);
      const input = vi.fn(async () => "too risky");
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf should-not-run",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input }),
        }),
      ).rejects.toThrow(/User denied command execution with reason: too risky/);
      expect(select).toHaveBeenCalledTimes(1);
      expect(input).toHaveBeenCalledTimes(1);
    });

    it("returns to the main decision when the reason input is cancelled", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      // 理由输入框 Esc = 回到主决策；第二次选择 Deny，按无理由拒绝
      const select = vi.fn().mockResolvedValueOnce(DENY_WITH_REASON).mockResolvedValueOnce(DENY);
      const input = vi.fn().mockResolvedValue(undefined);
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf should-not-run",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input }),
        }),
      ).rejects.toThrow(/User denied unsandboxed execution/);
      expect(select).toHaveBeenCalledTimes(2);
      expect(input).toHaveBeenCalledTimes(1);
    });

    it("denies without reason text when the reason input is blank", async () => {
      const { runtime } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const select = vi.fn(async () => DENY_WITH_REASON);
      const input = vi.fn(async () => " ".repeat(3));
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf should-not-run",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input }),
        }),
      ).rejects.toThrow(/User denied command execution\.$/);
    });

    it("persists rules picked in the edit submenu and auto-approves next time", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-forever-"));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      // 主菜单 Edit approval rules → 勾选 `printf *`（☐ 前缀）→ Back → Allow once
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockResolvedValueOnce("☐ printf *")
        .mockResolvedValueOnce(BACK)
        .mockResolvedValueOnce(ALLOW_ONCE);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf forever",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
      });
      expect(result).toMatchObject({ exitCode: 0, output: "forever" });
      // 项目配置只写入勾选的规则
      const config = JSON.parse(readFileSync(join(directory, ".pi", "sandbox.json"), "utf8")) as {
        approvalRules: { action: string; pattern: string }[];
      };
      expect(config.approvalRules).toEqual([{ action: "allow", pattern: "printf *" }]);
      // 同命令再次执行：命中规则，不再弹框
      const select2 = vi.fn();
      const result2 = await runtime.execute({
        toolCallId: "test2",
        command: "printf forever",
        requestFullAccess: true,
        ctx: fullAccessContext({ select: select2, input: vi.fn() }, undefined, directory),
      });
      expect(result2).toMatchObject({ exitCode: 0, output: "forever" });
      expect(select2).not.toHaveBeenCalled();
    });

    it("persists only the checked patterns of a pipeline command", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-partial-"));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      // `echo 1 | head` 识别出 `echo *` 与 `head *` 两个 pattern：
      // 主菜单 Edit approval rules → 子菜单只勾选 `echo *` → Back → Allow once
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockImplementationOnce(async (_title: string, options: string[]) => {
          expect(options).toEqual(["☐ echo *", "☐ head *", BACK]);
          return "☐ echo *";
        })
        .mockResolvedValueOnce(BACK)
        .mockResolvedValueOnce(ALLOW_ONCE);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "echo 1 | head",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
      });
      expect(result).toMatchObject({ exitCode: 0, output: "1\n" });
      const config = JSON.parse(readFileSync(join(directory, ".pi", "sandbox.json"), "utf8")) as {
        approvalRules: { action: string; pattern: string }[];
      };
      expect(config.approvalRules).toEqual([{ action: "allow", pattern: "echo *" }]);
      // 纯 head 命令仍未命中规则：需要重新审批
      const select2 = vi.fn(async () => ALLOW_ONCE);
      await runtime.execute({
        toolCallId: "test2",
        command: "head -n 1 file.txt",
        requestFullAccess: true,
        ctx: fullAccessContext({ select: select2, input: vi.fn() }, undefined, directory),
      });
      expect(select2).toHaveBeenCalled();
    });

    it("allow once without checking any rule runs without persisting", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-once-"));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      const select = vi.fn(async () => ALLOW_ONCE);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf once",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
      });
      expect(result).toMatchObject({ exitCode: 0, output: "once" });
      // 未勾选任何规则：不写入 sandbox.json
      expect(existsSync(join(directory, ".pi", "sandbox.json"))).toBe(false);
      // 同命令再次执行：无规则命中，仍需审批
      const select2 = vi.fn(async () => ALLOW_ONCE);
      await runtime.execute({
        toolCallId: "test2",
        command: "printf once",
        requestFullAccess: true,
        ctx: fullAccessContext({ select: select2, input: vi.fn() }, undefined, directory),
      });
      expect(select2).toHaveBeenCalled();
    });

    it("checked rules persist as allow even when the user denies", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-deny-allow-"));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      // 子菜单勾选 `printf *` 后回主菜单点 Deny：本次拒绝，但规则持久化为 allow
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockResolvedValueOnce("☐ printf *")
        .mockResolvedValueOnce(BACK)
        .mockResolvedValueOnce(DENY);
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf no",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
        }),
      ).rejects.toThrow(/User denied unsandboxed execution/);
      const config = JSON.parse(readFileSync(join(directory, ".pi", "sandbox.json"), "utf8")) as {
        approvalRules: { action: string; pattern: string }[];
      };
      expect(config.approvalRules).toEqual([{ action: "allow", pattern: "printf *" }]);
      // 同 pattern 命令后续自动放行，不再弹框
      const select2 = vi.fn();
      const result2 = await runtime.execute({
        toolCallId: "test2",
        command: "printf yes",
        requestFullAccess: true,
        ctx: fullAccessContext({ select: select2, input: vi.fn() }, undefined, directory),
      });
      expect(result2).toMatchObject({ exitCode: 0, output: "yes" });
      expect(select2).not.toHaveBeenCalled();
    });

    it("checked rules persist as allow even when the user denies with reason", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-deny-reason-"));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockResolvedValueOnce("☐ printf *")
        .mockResolvedValueOnce(BACK)
        .mockResolvedValueOnce(DENY_WITH_REASON);
      const input = vi.fn(async () => "risky args");
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf no",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input }, undefined, directory),
        }),
      ).rejects.toThrow(/User denied command execution with reason: risky args/);
      const config = JSON.parse(readFileSync(join(directory, ".pi", "sandbox.json"), "utf8")) as {
        approvalRules: { action: string; pattern: string }[];
      };
      expect(config.approvalRules).toEqual([{ action: "allow", pattern: "printf *" }]);
    });
  });

  describe("persisting approval rules", () => {
    it("preserves unrelated and unknown config fields when appending rules", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-keep-fields-"));
      const configPath = join(directory, ".pi", "sandbox.json");
      mkdirSync(join(directory, ".pi"), { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify({
          fs: { mode: "workspace-write" },
          futureField: { nested: true },
          approvalRules: [{ action: "allow", pattern: "echo *" }],
        }),
      );
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockResolvedValueOnce("☐ printf *")
        .mockResolvedValueOnce(BACK)
        .mockResolvedValueOnce(ALLOW_ONCE);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf keep",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
      });
      expect(result).toMatchObject({ exitCode: 0, output: "keep" });
      const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      expect(config.futureField).toEqual({ nested: true });
      expect(config.fs).toEqual({ mode: "workspace-write" });
      expect(config.approvalRules).toEqual([
        { action: "allow", pattern: "echo *" },
        { action: "allow", pattern: "printf *" },
      ]);
    });

    it("refuses to append rules to a config file whose shape became invalid", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cc-bwrap-invalid-config-"));
      const configPath = join(directory, ".pi", "sandbox.json");
      mkdirSync(join(directory, ".pi"), { recursive: true });
      // 会话开始时配置合法（setMode 会加载它），中途被改坏：形状非法时拒绝追加
      writeFileSync(configPath, JSON.stringify({ fs: { mode: "workspace-write" } }));
      const { runtime } = setupRuntime();
      runtime.setMode(directory, { fs: "workspace-write" });
      const broken = '{\n  "approvalRules": { "action": "allow" }\n}\n';
      writeFileSync(configPath, broken);
      const select = vi
        .fn()
        .mockResolvedValueOnce(EDIT_RULES)
        .mockResolvedValueOnce("☐ printf *")
        .mockResolvedValueOnce(BACK)
        .mockResolvedValueOnce(ALLOW_ONCE);
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf broken",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }, undefined, directory),
        }),
      ).rejects.toThrow(/Invalid bwrap configuration at .*sandbox\.json/);
      expect(readFileSync(configPath, "utf8")).toBe(broken);
    });
  });

  describe("sandbox notice", () => {
    it("broadcasts the filesystem and network modes", () => {
      const { pi } = setupRuntime();
      const notice = broadcastSandboxNotice(pi);
      expect(notice?.lines[0]).toMatch(
        /^Sandbox: filesystem \S+, network \S+, git paths are read-only$/,
      );
    });

    it("marks a fixed sandbox config", () => {
      const config: BwrapConfig = {
        fs: { mode: "readonly", writablePaths: [], extraWritablePaths: [], denyPaths: [] },
        network: { mode: "block", allowlist: [] },
        extraArgs: [],
        denyUnixSockets: false,
      };
      const { pi } = setupRuntime(createRequestPolicy(), config);
      const notice = broadcastSandboxNotice(pi);
      expect(notice?.lines[0]).toContain("fixed by the agent's declared sandbox config");
    });

    it("reports headless sessions", () => {
      const { pi } = setupRuntime();
      const notice = broadcastSandboxNotice(pi, false);
      expect(notice?.lines).toContainEqual(expect.stringContaining("headless session"));
    });

    it("reports YOLO mode", () => {
      const policy = createRequestPolicy();
      const { runtime, pi } = setupRuntime(policy);
      const notice = startSession(runtime, pi, [
        {
          type: "custom",
          customType: "bwrap:sandbox-state",
          data: { requestPolicy: "yolo" },
        },
      ]);
      expect(notice?.lines).toContainEqual(expect.stringContaining("YOLO mode"));
    });
  });

  describe("persisted sandbox state", () => {
    it("records mode switches in the session", async () => {
      const { pi } = setupRuntime();
      await runBwrapCommand(pi, "bwrap-fs-allow-all", commandContext().ctx);
      expect(pi.appendEntry).toHaveBeenLastCalledWith(
        "bwrap:sandbox-state",
        expect.objectContaining({ fs: "allow-all" }),
      );
    });

    it("records the deny-request toggle in the session", async () => {
      const { pi } = setupRuntime();
      await runBwrapCommand(pi, "bwrap-deny-request", commandContext().ctx);
      expect(pi.appendEntry).toHaveBeenLastCalledWith(
        "bwrap:sandbox-state",
        expect.objectContaining({ requestPolicy: "deny" }),
      );
    });

    it("records YOLO mode in the session", async () => {
      const { pi } = setupRuntime();
      await runBwrapCommand(pi, "bwrap-yolo", commandContext().ctx);
      expect(pi.appendEntry).toHaveBeenLastCalledWith(
        "bwrap:sandbox-state",
        expect.objectContaining({ requestPolicy: "yolo" }),
      );
    });

    it("restores the recorded modes on session start", () => {
      const { runtime, pi } = setupRuntime();
      const notice = startSession(runtime, pi, [
        {
          type: "custom",
          customType: "bwrap:sandbox-state",
          data: { fs: "allow-all", network: "allow-all" },
        },
      ]);
      expect(notice?.lines[0]).toBe("Sandbox: filesystem allow-all, network allow-all");
    });

    it("restores the deny-request toggle on session start", () => {
      const policy = createRequestPolicy();
      const { runtime, pi } = setupRuntime(policy);
      startSession(runtime, pi, [
        {
          type: "custom",
          customType: "bwrap:sandbox-state",
          data: { fs: "workspace-write", network: "block", denyRequests: true },
        },
      ]);
      expect(policy.deniesRequests()).toBe(true);
    });

    it("restores the YOLO policy on session start", () => {
      const policy = createRequestPolicy();
      const { runtime, pi } = setupRuntime(policy);
      startSession(runtime, pi, [
        {
          type: "custom",
          customType: "bwrap:sandbox-state",
          data: { fs: "workspace-write", network: "block", requestPolicy: "yolo" },
        },
      ]);
      expect(policy.yoloRequests()).toBe(true);
    });

    it("ignores recorded state for a fixed sandbox", () => {
      const config: BwrapConfig = {
        fs: { mode: "readonly", writablePaths: [], extraWritablePaths: [], denyPaths: [] },
        network: { mode: "block", allowlist: [] },
        extraArgs: [],
        denyUnixSockets: false,
      };
      const policy = createRequestPolicy();
      const { runtime, pi } = setupRuntime(policy, config);
      const notice = startSession(runtime, pi, [
        {
          type: "custom",
          customType: "bwrap:sandbox-state",
          data: { fs: "allow-all", network: "allow-all", requestPolicy: "yolo" },
        },
      ]);
      expect(notice?.lines[0]).toContain("filesystem readonly, network block");
      expect(policy.mode()).toBe("ask");
    });
  });

  describe("unsandboxed request policy", () => {
    it("denies a full-access request without a dialog after /bwrap-deny-request", async () => {
      const { runtime, pi } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const { ctx, ui } = commandContext();
      await runBwrapCommand(pi, "bwrap-deny-request", ctx);
      expect(ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("denied without approval"),
        "info",
      );
      expect(ui.setStatus).toHaveBeenCalledWith(
        "bwrap",
        "bwrap: fs=workspace-write net=block (requests denied)",
      );

      const select = vi.fn();
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf nope",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }),
        }),
        // 与用户在审批框点 Deny（无理由）完全相同的错误
      ).rejects.toThrow("User denied unsandboxed execution.");
      expect(select).not.toHaveBeenCalled();
    });

    it("denies full-access requests even when an allow rule matches", async () => {
      writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"),
        JSON.stringify({ approvalRules: [{ action: "allow", pattern: "printf *" }] }),
      );
      const { runtime, pi } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      await runBwrapCommand(pi, "bwrap-deny-request", commandContext().ctx);

      const select = vi.fn();
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf allowed-by-rule",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }),
        }),
      ).rejects.toThrow("User denied unsandboxed execution.");
      expect(select).not.toHaveBeenCalled();
      rmSync(join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"), { force: true });
    });

    it("leaves sandboxed commands untouched while requests are denied", async () => {
      const { runtime, pi } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      await runBwrapCommand(pi, "bwrap-deny-request", commandContext().ctx);
      // 策略只作用于非沙盒请求：普通命令仍走沙箱路径（沙箱可用时正常完成，
      // bwrap 缺失时以安装提示失败），两种结果都不是策略拒绝
      const select = vi.fn();
      const outcome = await runtime
        .execute({
          toolCallId: "test",
          command: "printf sandboxed",
          ctx: fullAccessContext({ select, input: vi.fn() }),
        })
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
      expect(select).not.toHaveBeenCalled();
      expect(outcome).not.toBe("User denied unsandboxed execution.");
    });

    it("restores the approval dialog after /bwrap-allow-request", async () => {
      const { runtime, pi } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      await runBwrapCommand(pi, "bwrap-deny-request", commandContext().ctx);
      const { ctx, ui } = commandContext();
      await runBwrapCommand(pi, "bwrap-allow-request", ctx);
      expect(ui.notify).toHaveBeenCalledWith(
        "Non-sandbox requests require user approval again.",
        "info",
      );

      const select = vi.fn(async () => ALLOW_ONCE);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf back",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }),
      });
      expect(select).toHaveBeenCalled();
      expect(result).toMatchObject({ exitCode: 0, output: "back" });
    });

    it("broadcasts the switch to other entries' policy copies", async () => {
      // web_fetch 之类独立扩展入口各有自己的一份策略，只有经 pi.events 广播后
      // 同一开关才对它们生效（pi 给每个入口单独建 jiti 实例，模块级状态不共享）。
      const bus = createEventBus();
      const otherEntry = createRequestPolicy(bus);
      const { runtime, pi } = setupRuntime(createRequestPolicy(bus));
      runtime.setMode(process.cwd(), { fs: "workspace-write" });

      await runBwrapCommand(pi, "bwrap-deny-request", commandContext().ctx);
      // /bwrap-deny-request 的拒绝生效在其它入口的写入审批上
      expect(otherEntry.deniesRequests()).toBe(true);

      await runBwrapCommand(pi, "bwrap-allow-request", commandContext().ctx);
      expect(otherEntry.deniesRequests()).toBe(false);
    });

    it("re-enables approval on the next session start", async () => {
      const policy = createRequestPolicy();
      const { runtime, pi } = setupRuntime(policy);
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      await runBwrapCommand(pi, "bwrap-deny-request", commandContext().ctx);
      expect(policy.deniesRequests()).toBe(true);
      startSession(runtime, pi);
      expect(policy.mode()).toBe("ask");
    });

    it("runs a full-access request without a dialog after /bwrap-yolo", async () => {
      const { runtime, pi } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      const { ctx, ui } = commandContext();
      await runBwrapCommand(pi, "bwrap-yolo", ctx);
      expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("YOLO mode"), "info");
      expect(ui.setStatus).toHaveBeenCalledWith(
        "bwrap",
        "bwrap: fs=workspace-write net=block (YOLO)",
      );

      const select = vi.fn();
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf yolo",
        requestFullAccess: true,
        ctx: fullAccessContext({ select, input: vi.fn() }),
      });
      expect(select).not.toHaveBeenCalled();
      expect(result).toMatchObject({ exitCode: 0, output: "yolo" });
    });

    it("allows a full-access request without UI in YOLO mode", async () => {
      const { runtime, pi } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      await runBwrapCommand(pi, "bwrap-yolo", commandContext().ctx);

      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf headless",
        requestFullAccess: true,
        ctx: {
          cwd: process.cwd(),
          hasUI: false,
          sessionManager: { getSessionId: () => "test-session" },
          signal: undefined,
          abort: vi.fn(),
          ui: {},
        } as never,
      });
      expect(result).toMatchObject({ exitCode: 0, output: "headless" });
    });

    it("still denies a matching deny rule in YOLO mode", async () => {
      writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"),
        JSON.stringify({ approvalRules: [{ action: "deny", pattern: "printf *" }] }),
      );
      const { runtime, pi } = setupRuntime();
      runtime.setMode(process.cwd(), { fs: "workspace-write" });
      await runBwrapCommand(pi, "bwrap-yolo", commandContext().ctx);

      const select = vi.fn();
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "printf blocked",
          requestFullAccess: true,
          ctx: fullAccessContext({ select, input: vi.fn() }),
        }),
      ).rejects.toThrow("Command denied by bwrap approval rule");
      expect(select).not.toHaveBeenCalled();
      rmSync(join(process.env.PI_CODING_AGENT_DIR!, "sandbox.json"), { force: true });
    });

    it("broadcasts YOLO mode to other entries' policy copies", async () => {
      const bus = createEventBus();
      const otherEntry = createRequestPolicy(bus);
      const { pi } = setupRuntime(createRequestPolicy(bus));

      await runBwrapCommand(pi, "bwrap-yolo", commandContext().ctx);
      expect(otherEntry.yoloRequests()).toBe(true);
      expect(otherEntry.deniesRequests()).toBe(false);

      await runBwrapCommand(pi, "bwrap-allow-request", commandContext().ctx);
      expect(otherEntry.mode()).toBe("ask");
    });
  });

  describe("fixed sandbox (explicit config)", () => {
    // 加载配置与创建解耦：创建时传入完整配置（如子代理元数据声明的 sandbox），
    // 沙箱随之固定——不注册 /bwrap-* 命令、非沙盒请求一律拒绝。
    const readonlyConfig: BwrapConfig = {
      fs: {
        mode: "readonly",
        writablePaths: [],
        extraWritablePaths: [],
        denyPaths: [],
      },
      network: { mode: "block", allowlist: [] },
      extraArgs: [],
      denyUnixSockets: false,
    };

    it("registers no bwrap commands so the sandbox cannot be loosened", () => {
      const { pi } = setupRuntime(createRequestPolicy(), readonlyConfig);
      expect(pi.registerCommand).not.toHaveBeenCalled();
    });

    it("denies unsandboxed execution requests without a dialog", async () => {
      const { runtime } = setupRuntime(createRequestPolicy(), readonlyConfig);
      await expect(
        runtime.execute({
          toolCallId: "test",
          command: "echo escalate",
          requestFullAccess: true,
          ctx: fullAccessContext({}),
        }),
      ).rejects.toThrow(/User denied unsandboxed execution/);
    });

    it("passes denyUnixSockets from the declared config to bwrap operations", async () => {
      const { runtime } = setupRuntime(createRequestPolicy(), {
        ...readonlyConfig,
        denyUnixSockets: true,
      });
      bwrapOpsCreateMock.mockClear();
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf fixed",
        ctx: {
          cwd: process.cwd(),
          hasUI: true,
          sessionManager: { getSessionId: () => "test-session" },
        } as never,
      });
      expect(result).toMatchObject({ exitCode: 0, output: "fixed" });
      expect(bwrapOpsCreateMock.mock.calls.at(-1)?.[0]).toMatchObject({ denyUnixSockets: true });
    });

    it("runs under the declared config with only the sandbox reminder", async () => {
      const { runtime } = setupRuntime(createRequestPolicy(), readonlyConfig);
      const result = await runtime.execute({
        toolCallId: "test",
        command: "printf fixed",
        ctx: {
          cwd: process.cwd(),
          hasUI: true,
          sessionManager: { getSessionId: () => "test-session" },
        } as never,
      });
      expect(result).toMatchObject({ exitCode: 0, output: "fixed" });
      expect(result.sandboxHint).toBe("Warning: This command ran in a sandbox.");
    });
  });
});

describe("describeSandbox", () => {
  it("returns the single-line reminder for sandboxed commands", () => {
    expect(describeSandbox(false)).toMatchInlineSnapshot(
      `"Warning: This command ran in a sandbox."`,
    );
  });

  it("returns no hint when the command ran outside the sandbox", () => {
    expect(describeSandbox(true)).toBeUndefined();
  });
});
