import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import {
  type CodemodeToolDefinition,
  createToolBus,
  defineStructuredTool,
  type StructuredResult,
  type ToolExecutionResult,
} from "../src/lib/tool-bus.js";

const ctx = { cwd: "/tmp" } as unknown as ExtensionToolContext;

const echoParameters = Type.Object({ text: Type.String() });
const echoStructuredSchema = Type.Object({ text: Type.String() });

type EchoExecute = ToolDefinition<typeof echoParameters>["execute"];

const noopExecute: EchoExecute = async () => ({
  content: [{ type: "text", text: "ok" }],
  details: {},
});

function echoTool(execute: EchoExecute = noopExecute) {
  return {
    name: "echo",
    label: "Echo",
    description: "echo text back",
    parameters: echoParameters,
    execute,
  };
}

/** 仍是 pi 工具、但带 structuredSchema 的 echo：配置路径把普通工具转成 codemode-only 时用它。 */
function structuredEcho() {
  return defineStructuredTool({
    name: "echo",
    label: "Echo",
    description: "echo text back",
    parameters: echoParameters,
    structuredSchema: echoStructuredSchema,
    execute: async (_id, params) => ({
      content: [{ type: "text", text: params.text }],
      details: {},
      structuredResult: { ok: true, value: { text: params.text } },
    }),
  });
}

/** 脚本工具：`execute` 直接返回结构化结果，没有 pi 的 content / details。 */
function codemodeEcho(
  execute: (params: { text: string }) => Promise<StructuredResult<{ text: string }>> = async (
    params,
  ) => ({ ok: true, value: { text: params.text } }),
): CodemodeToolDefinition<typeof echoParameters, typeof echoStructuredSchema> {
  return {
    name: "echo",
    label: "Echo",
    description: "echo text back",
    parameters: echoParameters,
    structuredSchema: echoStructuredSchema,
    execute: async (_id, params) => execute(params),
  };
}

/** 工具结果里的文本内容拼接，断言错误信息时不用关心 JSON 转义。 */
function textOf(result: ToolExecutionResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function createFakePi(): { registered: Map<string, ToolDefinition>; pi: never } {
  const registered = new Map<string, ToolDefinition>();
  return {
    registered,
    pi: {
      registerTool: (tool: ToolDefinition) => {
        registered.set(tool.name, tool);
      },
    } as never,
  };
}

function hiddenOf(tool: ToolDefinition | undefined): string[] {
  return [...(tool?.prepareLoadout?.({} as never)?.hiddenDeclarations ?? [])];
}

describe("tool bus 注册", () => {
  it("注册通过的工具进入 pi 与总线", () => {
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi);
    const tool = echoTool();

    expect(bus.register(tool)).toBe(true);
    expect(registered.has("echo")).toBe(true);
    expect(bus.list().map((item) => item.name)).toEqual(["echo"]);
    expect(bus.get("echo")).toBe(tool);
    expect(bus.get("missing")).toBeUndefined();
  });

  it("被禁用的工具仍保留定义，但当前不可用且被隐藏", () => {
    let disabled = true;
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, {
      isDisabled: (name) => disabled && name === "echo",
    });

    expect(bus.register(echoTool())).toBe(true);
    expect(registered.has("echo")).toBe(true);
    expect(hiddenOf(registered.get("echo"))).toEqual(["echo"]);
    expect(bus.list()).toEqual([]);
    expect(bus.get("echo")).toBeUndefined();
    expect(bus.declaredNames()).toEqual(["echo"]);

    disabled = false;
    expect(hiddenOf(registered.get("echo"))).toEqual([]);
    expect(bus.list().map((item) => item.name)).toEqual(["echo"]);
    expect(bus.get("echo")?.name).toBe("echo");
  });

  it("codemode-only 工具仍交给 pi 但声明被隐藏，总线侧标记为 codemode-only", () => {
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, { isCodemodeOnly: (name) => name === "echo" });
    const tool = structuredEcho();

    expect(bus.register(tool)).toBe(true);
    expect(registered.has("echo")).toBe(true);
    expect(hiddenOf(registered.get("echo"))).toEqual(["echo"]);
    expect(bus.list().map((item) => item.name)).toEqual(["echo"]);
    expect(bus.get("echo")).toBe(tool);
    expect(bus.isCodemodeOnly("echo")).toBe(true);
    expect(bus.diagnostics()).toEqual([]);
  });

  it("codemode-only 命中但没有结构化输出时照常交给 pi，并给出诊断", () => {
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, { isCodemodeOnly: (name) => name === "echo" });

    expect(bus.register(echoTool())).toBe(true);
    expect(registered.has("echo")).toBe(true);
    expect(hiddenOf(registered.get("echo"))).toEqual([]);
    expect(bus.get("echo")?.codemodeOnly).toBeUndefined();
    expect(bus.isCodemodeOnly("echo")).toBe(false);
    expect(bus.diagnostics()).toEqual([
      'personalExtensions.codemodeOnlyTools: tool "echo" declares no structuredSchema; it stays directly available.',
    ]);
  });

  it("禁用优先于 codemode-only：当前不可用且无诊断", () => {
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, {
      isDisabled: (name) => name === "echo",
      isCodemodeOnly: (name) => name === "echo",
    });

    expect(bus.register(echoTool())).toBe(true);
    expect(hiddenOf(registered.get("echo"))).toEqual(["echo"]);
    expect(bus.list()).toEqual([]);
    expect(bus.get("echo")).toBeUndefined();
    expect(bus.diagnostics()).toEqual([]);
  });

  it("withAvailability 让工具按当前模型动态隐藏与恢复", () => {
    let model: { id: string; input?: readonly string[] } = { id: "a", input: ["text"] };
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, { currentModel: () => model });
    const scoped = bus.withAvailability((current) => current?.input?.includes("image") !== true);

    expect(scoped.register(echoTool())).toBe(true);
    expect(bus.list().map((item) => item.name)).toEqual(["echo"]);
    expect(hiddenOf(registered.get("echo"))).toEqual([]);

    model = { id: "b", input: ["text", "image"] };
    expect(bus.list()).toEqual([]);
    expect(hiddenOf(registered.get("echo"))).toEqual(["echo"]);

    model = { id: "a", input: ["text"] };
    expect(bus.list().map((item) => item.name)).toEqual(["echo"]);
    expect(hiddenOf(registered.get("echo"))).toEqual([]);
  });

  it("合并已有 prepareLoadout 的描述修改与隐藏声明", () => {
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, { isDisabled: () => true });
    bus.register({
      ...echoTool(),
      prepareLoadout: () => ({ descriptions: { echo: "changed" } }),
    });

    expect(registered.get("echo")?.prepareLoadout?.({} as never)).toEqual({
      descriptions: { echo: "changed" },
      hiddenDeclarations: ["echo"],
    });
  });

  it("同一轮 loadout 的多个 hook 共享一次隐藏声明计算，下一轮新 loadout 重算", () => {
    let disabled = false;
    const isDisabled = vi.fn((name: string) => disabled && name !== "t0");
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, { isDisabled });
    for (const name of ["t0", "t1", "t2"]) {
      bus.register({ ...echoTool(), name });
    }
    isDisabled.mockClear();

    const loadout = {} as never;
    const hooks = ["t0", "t1", "t2"].map((name) => registered.get(name)?.prepareLoadout);
    const first = hooks[0]?.(loadout)?.hiddenDeclarations;
    disabled = true;
    expect(hooks[1]?.(loadout)?.hiddenDeclarations).toEqual(first);
    expect(hooks[2]?.(loadout)?.hiddenDeclarations).toEqual(first);
    expect(first).toBeUndefined();
    expect(isDisabled).toHaveBeenCalledTimes(3);

    expect(hooks[1]?.({} as never)?.hiddenDeclarations).toEqual(["t1", "t2"]);
  });

  it("registerCodemodeOnly 不问配置，工具只留在总线", () => {
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi);

    expect(bus.registerCodemodeOnly(codemodeEcho())).toBe(true);
    expect(registered.has("echo")).toBe(false);
    expect(bus.get("echo")?.codemodeOnly).toBe(true);
    expect(bus.list().map((item) => item.name)).toEqual(["echo"]);
    expect(bus.diagnostics()).toEqual([]);
  });

  it("registerCodemodeOnly 也受当前模型禁用影响，切换模型后恢复", async () => {
    let disabled = true;
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, {
      isDisabled: (name) => disabled && name === "echo",
    });

    expect(bus.registerCodemodeOnly(codemodeEcho())).toBe(true);
    expect(registered.size).toBe(0);
    expect(bus.list()).toEqual([]);
    expect(bus.declaredNames()).toEqual(["echo"]);
    expect(await bus.executeCodemodeTool("echo", { text: "hi" }, { ctx })).toEqual({
      ok: false,
      error: 'Tool "echo" is not available.',
    });

    disabled = false;
    expect(bus.list().map((item) => item.name)).toEqual(["echo"]);
    expect(await bus.executeCodemodeTool("echo", { text: "hi" }, { ctx })).toEqual({
      ok: true,
      value: { text: "hi" },
    });
  });
});

describe("tool bus 执行", () => {
  it("校验参数后执行，并透传 ctx / signal / toolCallId", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    const execute = vi.fn(
      async (toolCallId: string, params: { text: string }, ...rest: unknown[]) => ({
        content: [{ type: "text" as const, text: `${toolCallId}:${params.text}` }],
        details: { params, rest },
      }),
    );
    bus.register(echoTool(execute));
    const signal = new AbortController().signal;

    const result = await bus.executeTool(
      "echo",
      { text: "hi" },
      { ctx, signal, toolCallId: "call-1" },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toEqual([{ type: "text", text: "call-1:hi" }]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toBe("call-1");
    expect(execute.mock.calls[0]?.[2]).toBe(signal);
    expect(execute.mock.calls[0]?.[4]).toBe(ctx);
  });

  it("缺省生成 toolCallId", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    const execute = vi.fn(async (toolCallId: string) => ({
      content: [{ type: "text" as const, text: toolCallId }],
      details: {},
    }));
    bus.register(echoTool(execute));

    const first = await bus.executeTool("echo", { text: "a" }, { ctx });
    const second = await bus.executeTool("echo", { text: "b" }, { ctx });

    expect(execute.mock.calls[0]?.[0]).toMatch(/^tool-bus-\d+$/);
    expect(execute.mock.calls[0]?.[0]).not.toBe(execute.mock.calls[1]?.[0]);
    expect(first.content).not.toEqual(second.content);
  });

  it("参数不合法时返回错误结果且不执行工具", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    const execute = vi.fn(noopExecute);
    bus.register(echoTool(execute));

    const result = await bus.executeTool("echo", {}, { ctx });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Invalid arguments for tool "echo"');
    expect(execute).not.toHaveBeenCalled();
  });

  it("解析前用 schema 的 default 补齐缺省参数", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    const execute = vi.fn(async (_id: string, params: Record<string, unknown>) => ({
      content: [{ type: "text" as const, text: JSON.stringify(params) }],
      details: {},
    }));
    bus.register({
      name: "echo",
      label: "Echo",
      description: "echo text back",
      parameters: Type.Object({
        text: Type.String(),
        loud: Type.Optional(Type.Boolean({ default: true })),
      }),
      execute,
    });

    await bus.executeTool("echo", { text: "hi" }, { ctx });
    await bus.executeCodemodeTool("echo", { text: "hi" }, { ctx });

    expect(execute.mock.calls[0]?.[1]).toEqual({ text: "hi", loud: true });
    expect(execute.mock.calls[1]?.[1]).toEqual({ text: "hi", loud: true });
  });

  it("工具抛错时返回错误结果", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    bus.register(
      echoTool(async () => {
        throw new Error("boom");
      }),
    );

    const result = await bus.executeTool("echo", { text: "hi" }, { ctx });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("boom");
  });

  it("未知工具名返回错误结果", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);

    const result = await bus.executeTool("nope", {}, { ctx });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("not available");
  });

  it("执行前调用 prepareArguments", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    const execute = vi.fn(async (_id: string, params: { text: string }) => ({
      content: [{ type: "text" as const, text: params.text }],
      details: {},
    }));
    bus.register({
      ...echoTool(execute),
      prepareArguments: (args) => ({ text: String((args as { value: number }).value) }),
    });

    const result = await bus.executeTool("echo", { value: 7 }, { ctx });

    expect(result.isError).toBe(false);
    expect(result.content).toEqual([{ type: "text", text: "7" }]);
  });

  it("executeCodemodeTool 返回脚本工具的结构化结果", async () => {
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi);
    bus.registerCodemodeOnly(codemodeEcho());

    const result = await bus.executeCodemodeTool("echo", { text: "hi" }, { ctx });

    expect(result).toEqual({ ok: true, value: { text: "hi" } });
    expect(registered.has("echo")).toBe(false);
  });

  it("executeCodemodeTool 把参数校验失败与工具抛错归一成结构化失败", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    bus.registerCodemodeOnly(codemodeEcho());

    const invalid = await bus.executeCodemodeTool("echo", {}, { ctx });
    expect(invalid).toEqual({
      ok: false,
      error: expect.stringContaining('Invalid arguments for tool "echo"'),
    });

    const throwing = createToolBus(pi);
    throwing.registerCodemodeOnly(
      codemodeEcho(async () => {
        throw new Error("boom");
      }),
    );
    expect(await throwing.executeCodemodeTool("echo", { text: "hi" }, { ctx })).toEqual({
      ok: false,
      error: 'Tool "echo" failed: boom',
    });
  });

  it("executeCodemodeTool 原样返回脚本工具的结构化失败", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    bus.registerCodemodeOnly(codemodeEcho(async () => ({ ok: false, error: "not found" })));

    expect(await bus.executeCodemodeTool("echo", { text: "hi" }, { ctx })).toEqual({
      ok: false,
      error: "not found",
    });
  });

  it("executeTool 拒绝脚本工具，指向 executeCodemodeTool", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    bus.registerCodemodeOnly(codemodeEcho());

    const result = await bus.executeTool("echo", { text: "hi" }, { ctx });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("executeCodemodeTool");
  });

  it("executeTool 执行配置路径的 codemode-only 普通工具", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi, { isCodemodeOnly: (name) => name === "echo" });
    bus.register(structuredEcho());

    const result = await bus.executeTool("echo", { text: "hi" }, { ctx });

    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe("hi");
    expect(result.structuredResult).toEqual({ ok: true, value: { text: "hi" } });
  });

  it("executeTool 保留工具返回的错误标记", async () => {
    const { pi } = createFakePi();
    const bus = createToolBus(pi);
    bus.register(
      echoTool(async () => ({
        content: [{ type: "text", text: "failed" }],
        details: {},
        isError: true,
      })),
    );

    const result = await bus.executeTool("echo", { text: "hi" }, { ctx });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("failed");
  });

  it("executeCodemodeTool 也能执行配置路径的 codemode-only 普通工具", async () => {
    const { pi, registered } = createFakePi();
    const bus = createToolBus(pi, { isCodemodeOnly: (name) => name === "echo" });
    bus.register(structuredEcho());

    expect(await bus.executeCodemodeTool("echo", { text: "hi" }, { ctx })).toEqual({
      ok: true,
      value: { text: "hi" },
    });
    expect(registered.has("echo")).toBe(true);
    expect(hiddenOf(registered.get("echo"))).toEqual(["echo"]);
  });
});
