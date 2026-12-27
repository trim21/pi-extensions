import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import paseoApproval, { PASEO_WRITE_TOOL_NAMES } from "../src/paseo-approval.js";

interface TestToolCallEvent {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

interface TestUi {
  select: (
    title: string,
    options: string[],
    opts?: { signal?: AbortSignal },
  ) => Promise<string | undefined>;
  input: (
    title: string,
    placeholder?: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<string | undefined>;
}

interface TestContext {
  hasUI: boolean;
  cwd: string;
  signal?: AbortSignal;
  abort: () => void;
  ui: TestUi;
}

type ToolCallHandler = (event: TestToolCallEvent, ctx: TestContext) => Promise<unknown>;

function createHarness(): {
  emitToolCall: (event: TestToolCallEvent, ctx: TestContext) => Promise<unknown>;
} {
  let handler: ToolCallHandler | undefined;
  const pi = {
    on(event: string, callback: ToolCallHandler) {
      if (event === "tool_call") {
        handler = callback;
      }
    },
  } as unknown as ExtensionAPI;
  paseoApproval(pi);

  return {
    async emitToolCall(event, ctx) {
      if (!handler) {
        throw new Error("tool_call handler was not registered");
      }
      return await handler(event, ctx);
    },
  };
}

function toolCall(toolName: string, input: Record<string, unknown> = {}): TestToolCallEvent {
  return { type: "tool_call", toolCallId: "call-1", toolName, input };
}

function testContext(
  options: {
    hasUI?: boolean;
    signal?: AbortSignal;
    select?: TestUi["select"];
    input?: TestUi["input"];
  } = {},
): TestContext {
  return {
    hasUI: options.hasUI ?? true,
    cwd: "/workspace",
    signal: options.signal,
    abort: vi.fn(),
    ui: {
      select: options.select ?? vi.fn<TestUi["select"]>(async () => undefined),
      input: options.input ?? vi.fn<TestUi["input"]>(async () => undefined),
    },
  };
}

const EXPECTED_WRITE_TOOLS = [
  "create_workspace",
  "archive_workspace",
  "rename_workspace",
  "update_workspace",
  "create_agent",
  "send_agent_prompt",
  "cancel_agent",
  "archive_agent",
  "kill_agent",
  "update_agent",
  "set_agent_mode",
  "respond_to_permission",
  "start_workspace_script",
  "stop_workspace_script",
  "create_terminal",
  "kill_terminal",
  "send_terminal_keys",
  "create_schedule",
  "create_heartbeat",
  "delete_heartbeat",
  "pause_schedule",
  "resume_schedule",
  "delete_schedule",
  "update_schedule",
  "run_schedule_once",
  "browser_new_tab",
  "browser_click",
  "browser_fill",
  "browser_type",
  "browser_keypress",
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_upload",
  "browser_hover",
  "browser_select",
  "browser_drag",
  "browser_evaluate",
  "browser_scroll",
  "browser_resize",
  "browser_close_tab",
];

describe("PASEO_WRITE_TOOL_NAMES", () => {
  it("覆盖 Paseo 内置的全部写操作工具", () => {
    expect([...PASEO_WRITE_TOOL_NAMES].toSorted()).toEqual(EXPECTED_WRITE_TOOLS.toSorted());
  });

  it("不包含只读工具和非 Paseo 工具", () => {
    const readOnlyOrForeign = [
      "list_workspaces",
      "inspect_workspace",
      "get_agent_status",
      "list_agents",
      "list_terminals",
      "capture_terminal",
      "list_pending_permissions",
      "list_schedules",
      "inspect_schedule",
      "schedule_logs",
      "subscribe_change_request",
      "unsubscribe_change_request",
      "browser_snapshot",
      "browser_logs",
      "speak",
      "bash",
      "read",
      "edit",
      "write",
    ];
    for (const name of readOnlyOrForeign) {
      expect(PASEO_WRITE_TOOL_NAMES.has(name)).toBe(false);
    }
  });
});

describe("paseoApproval", () => {
  it.each([...PASEO_WRITE_TOOL_NAMES])("拦截写操作工具 %s 并询问用户", async (toolName) => {
    const select = vi.fn<TestUi["select"]>(async () => "Approve once");
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(toolCall(toolName), testContext({ select }));

    expect(result).toBeUndefined();
    expect(select).toHaveBeenCalledOnce();
  });

  it.each([
    "list_workspaces",
    "inspect_workspace",
    "get_agent_status",
    "list_schedules",
    "inspect_schedule",
    "schedule_logs",
    "capture_terminal",
    "subscribe_change_request",
    "browser_snapshot",
    "speak",
    "bash",
    "read",
    "edit",
    "write",
  ])("不拦截只读或非 Paseo 工具 %s", async (toolName) => {
    const select = vi.fn<TestUi["select"]>(async () => "Approve once");
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(toolCall(toolName), testContext({ select }));

    expect(result).toBeUndefined();
    expect(select).not.toHaveBeenCalled();
  });

  it("在审批对话框里展示工具名和参数", async () => {
    const select = vi.fn<TestUi["select"]>(async () => "Approve once");
    const { emitToolCall } = createHarness();

    await emitToolCall(
      toolCall("create_workspace", { isolation: "worktree", title: "demo" }),
      testContext({ select }),
    );

    const call = select.mock.calls[0];
    expect(call?.[0]).toContain("create_workspace");
    expect(call?.[0]).toContain('"isolation": "worktree"');
    expect(call?.[0]).toContain('"title": "demo"');
    expect(call?.[1]).toEqual(["Approve once", "Block", "Block with reason"]);
  });

  it("过长参数会被截断", async () => {
    const select = vi.fn<TestUi["select"]>(async () => "Approve once");
    const { emitToolCall } = createHarness();

    await emitToolCall(
      toolCall("create_workspace", { title: "x".repeat(5000) }),
      testContext({ select }),
    );

    const title = select.mock.calls[0]?.[0] ?? "";
    expect(title).toContain("(truncated)");
    expect(title.length).toBeLessThan(4500);
  });

  it("Approve once 放行调用", async () => {
    const select = vi.fn<TestUi["select"]>(async () => "Approve once");
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(toolCall("create_agent"), testContext({ select }));

    expect(result).toBeUndefined();
  });

  it("Block 阻止调用并说明被拒绝", async () => {
    const select = vi.fn<TestUi["select"]>(async () => "Block");
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(toolCall("create_agent"), testContext({ select }));

    expect(result).toEqual({ block: true, reason: "user deny create_agent: blocked" });
  });

  it("Block with reason 收集拒绝理由", async () => {
    const select = vi.fn<TestUi["select"]>(async () => "Block with reason");
    const input = vi.fn<TestUi["input"]>(async () => "  use another branch  ");
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(toolCall("create_workspace"), testContext({ select, input }));

    expect(input).toHaveBeenCalledOnce();
    expect(input.mock.calls[0]?.[1]).toBe("Why was this denied?");
    expect(result).toEqual({
      block: true,
      reason: "user deny create_workspace: use another branch",
    });
  });

  it("Block with reason 输入空理由时按 blocked 处理", async () => {
    const select = vi.fn<TestUi["select"]>(async () => "Block with reason");
    const input = vi.fn<TestUi["input"]>(async () => " ".repeat(3));
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(toolCall("create_workspace"), testContext({ select, input }));

    expect(result).toEqual({ block: true, reason: "user deny create_workspace: blocked" });
  });

  it("输入框取消后回到动作列表重新选择", async () => {
    const select = vi.fn<TestUi["select"]>();
    select.mockResolvedValueOnce("Block with reason").mockResolvedValueOnce("Approve once");
    const input = vi.fn<TestUi["input"]>(async () => undefined);
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(toolCall("create_workspace"), testContext({ select, input }));

    expect(select).toHaveBeenCalledTimes(2);
    expect(result).toBeUndefined();
  });

  it("关闭对话框按取消拒绝", async () => {
    const select = vi.fn<TestUi["select"]>(async () => undefined);
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(toolCall("create_workspace"), testContext({ select }));

    expect(result).toEqual({ block: true, reason: "user deny create_workspace: cancelled" });
  });

  it("无 UI 时 fail closed，不弹框", async () => {
    const select = vi.fn<TestUi["select"]>(async () => "Approve once");
    const { emitToolCall } = createHarness();

    const result = await emitToolCall(
      toolCall("create_agent"),
      testContext({ hasUI: false, select }),
    );

    expect(select).not.toHaveBeenCalled();
    expect(result).toEqual({
      block: true,
      reason: "Paseo tool create_agent requires user approval, but no UI is available.",
    });
  });

  it("把当前 agent 的 abort signal 传给审批对话框", async () => {
    const controller = new AbortController();
    const select = vi.fn<TestUi["select"]>(async () => "Approve once");
    const { emitToolCall } = createHarness();

    await emitToolCall(
      toolCall("create_workspace"),
      testContext({ select, signal: controller.signal }),
    );

    expect(select).toHaveBeenCalledWith(expect.any(String), expect.any(Array), {
      signal: controller.signal,
    });
  });
});
