/**
 * 工具总线：本仓库全部工具的唯一注册通道，也让同入口的模块可以直接调用别的工具
 * （按名执行，不必绕回模型）。
 *
 * - `register`：定义常驻总线并交给 `pi.registerTool`；当前模型下被禁用、命中
 *   codemode-only（且声明了 `structuredSchema`）或自定义可用性为 false 的工具，
 *   通过 `prepareLoadout` 的 `hiddenDeclarations` 从模型请求中隐藏，模型切换后
 *   可重新恢复。命中 codemode-only 但没有 schema 的工具照常直接可见，并在
 *   `diagnostics` 里留一条说明。
 * - `executeTool`：先用工具自身的参数 schema 校验参数，再调用定义的 `execute`；
 *   参数校验失败与工具抛出的异常都归一化成错误结果返回，不向调用方抛异常。
 *
 * 结构化结果：工具可以在定义上声明 `structuredSchema`（TypeBox 或 Zod），并在结果里带
 * `structuredResult: StructuredResult<…>`。成功支的载荷类型由 schema 在编译期约束，执行时
 * 再由总线复核；`ok: false` 让工具不必抛异常也能结构化地报告失败（它不改变结果的 `isError`）。
 *
 * 这两个名字是本仓库自己的约定，刻意不占用宿主字段：pi-agent-core >= 0.99 自带
 * `outputSchema` / `structuredContent`，语义是「裸载荷 + 用 `isError` 表失败」，与本仓库的
 * Result 信封不同，将来接宿主原生管线时需要显式换算。
 *
 * 状态由闭包持有（工厂 + 闭包），不使用模块级可变状态。
 */

import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
  ToolLoadout,
  ToolLoadoutChanges,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { z } from "zod";

import { compileSchemaParser } from "./parse-with-schema.js";
import type { StaticDefaulted } from "./schema-defaults.js";
import { toOutputJsonSchema, toParametersJsonSchema, type ZodToolSchema } from "./zod-tool.js";

/**
 * 结构化结果：成功带 `value`，失败带可直接展示的错误说明。它只嵌在工具结果的
 * `structuredResult` 一个属性里，结果对象本身保持单一类型（两个互斥字段会让整个
 * 结果类型分配成对象联合）。
 */
export type StructuredResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * 声明了输出结构的工具定义：`structuredResult` 成功支的载荷类型由 `structuredSchema` 在编译
 * 期绑定，因此工具无法返回与声明不符的结果。
 */
export interface StructuredToolDefinition<
  TParams extends ToolSchema = ToolSchema,
  TOutput extends ToolSchema = ToolSchema,
  TDetails = unknown,
> extends Omit<ToolDefinition<PiParams<TParams>, TDetails, unknown>, "parameters" | "execute"> {
  parameters: TParams;
  structuredSchema: TOutput;
  execute(
    toolCallId: string,
    params: ParamsValue<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: ExtensionContext,
    callOptions?: ToolCallOptions,
  ): Promise<
    AgentToolResult<TDetails> & { structuredResult: StructuredResult<StructuredValue<TOutput>> }
  >;
}

/**
 * 结构化工具必须经它定义：`structuredSchema` 与 `execute` 返回类型之间的绑定只有在
 * generic 函数的参数位置才建立得起来（与 pi 的 `defineTool` 同理）。
 */
export function defineStructuredTool<
  TParams extends ToolSchema,
  TOutput extends ToolSchema,
  TDetails = unknown,
>(
  definition: StructuredToolDefinition<TParams, TOutput, TDetails>,
): StructuredToolDefinition<TParams, TOutput, TDetails> {
  return definition;
}

/** 一次工具执行的结果：`isError` 标出失败（工具不存在、参数不合法、工具抛错）。 */
export type ToolExecutionResult = AgentToolResult<unknown> & {
  isError: boolean;
  /** 工具声明的结构化结果，原样交给 codemode 脚本。 */
  structuredResult?: StructuredResult<unknown>;
};

export interface ExecuteToolOptions {
  /** 工具 `execute` 需要的宿主上下文：调用方把自己拿到的那个 ctx 传进来。 */
  ctx: ExtensionToolContext;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback<unknown>;
  /** 日志与临时文件命名用的调用 id；缺省由总线生成。 */
  toolCallId?: string;
}

/**
 * 工具参数与结构化输出可以用 TypeBox（本身就是 JSON Schema + 类型标记）或 Zod 声明。Zod 的
 * schema 在注册时派生成 JSON Schema 交给 pi 与 codemode 声明，运行期仍由 Zod 解析——因此
 * `.default()` 是普通的解析语义，不需要仓库再补一套默认值机制。
 */
export type ToolSchema = TSchema | ZodToolSchema;

/** 参数解析后的类型：Zod 用 `z.output`（带默认值的字段必有值），TypeBox 用 `StaticDefaulted`。 */
export type ParamsValue<T extends ToolSchema> = T extends z.ZodType
  ? z.output<T>
  : StaticDefaulted<T>;

/** 结构化输出的类型：Zod 用 `z.output`，TypeBox 用 `Static`。 */
export type StructuredValue<T extends ToolSchema> = T extends z.ZodType ? z.output<T> : Static<T>;

function isZodSchema(schema: ToolSchema): schema is ZodToolSchema {
  return schema instanceof z.ZodType;
}

/**
 * codemode-only 工具的定义：`execute` 直接返回结构化结果，没有 pi 的 `AgentToolResult`
 * （`content` / `details`）——这条路径上不存在「模型读到的文本」这个位置，唯一的消费者
 * 是 codemode 脚本。
 */
export interface CodemodeToolDefinition<
  TParams extends ToolSchema = ToolSchema,
  TOutput extends ToolSchema = ToolSchema,
> {
  name: string;
  label: string;
  description: string;
  parameters: TParams;
  structuredSchema: TOutput;
  prepareArguments?: (args: unknown) => unknown;
  execute(
    toolCallId: string,
    params: ParamsValue<TParams>,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ): Promise<StructuredResult<StructuredValue<TOutput>>>;
}

/**
 * 工具 `execute` 的额外调用选项：只有本仓库自己的调用路径会传（目前是 codemode 的嵌套
 * 调用），pi 直接调用工具时它永远是 `undefined`。因此在 pi 的 `ToolDefinition` 之外，
 * 总线单独把 `execute` 的签名放宽一个可选参数。
 */
export interface ToolCallOptions {
  /** 本次调用不可请求用户审批：需要授权的操作直接失败，不弹审批框。 */
  unapprovable?: boolean;
}

/**
 * 注册后的定义：`codemodeOnly` 标出永不交给 pi 的代码层脚本工具（配置命中的
 * codemode-only 由 `bus.isCodemodeOnly()` 按当前模型动态判定）。`structuredSchema`
 * 供 codemode 渲染脚本侧返回类型；`scripted` 区分「`execute` 直接返回结构化结果」的
 * 脚本工具与仍返回 `AgentToolResult` 的普通工具（后者结构化结果在 `structuredResult` 里）。
 */
export type RegisteredToolDefinition = Omit<
  ToolDefinition<TSchema, unknown, unknown>,
  "execute"
> & {
  structuredSchema?: TSchema;
  codemodeOnly?: boolean;
  scripted?: true;
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    ctx: ExtensionContext,
    callOptions?: ToolCallOptions,
  ): Promise<AgentToolResult<unknown>>;
};

/**
 * 交给 pi 的工具定义：与 pi 的 `ToolDefinition` 同形，只把 `execute` 的参数换成补过默认值的
 * 类型。`StaticDefaulted<TParams>` 是 `Static<TParams>` 的子类型，因此仍按 pi 的形状注册。
 */
/**
 * 交给 pi 的参数 schema：TypeBox 原样保留（`renderCall` / `renderResult` 等泛型字段仍拿到
 * 具体形状），Zod 没有对应的 TypeBox 类型，退化成 `TSchema`（渲染器参数变成 `unknown`）。
 */
type PiParams<T extends ToolSchema> = T extends TSchema ? T : TSchema;

export interface ToolDefinitionWithDefaults<
  TParams extends ToolSchema = ToolSchema,
  TDetails = unknown,
> extends Omit<ToolDefinition<PiParams<TParams>, TDetails, unknown>, "parameters" | "execute"> {
  parameters: TParams;
  execute(
    toolCallId: string,
    params: ParamsValue<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: ExtensionToolContext,
    callOptions?: ToolCallOptions,
  ): Promise<AgentToolResult<TDetails>>;
}

export interface ToolBusModel {
  id: string;
  provider?: string;
  input?: readonly string[];
}

export interface ToolRegisterOptions {
  /** 额外可用性判定：当前模型下返回 false 时工具仍保留定义，但不向模型曝光。 */
  isAvailable?: (model: ToolBusModel | undefined) => boolean;
}

export interface ToolBus {
  /**
   * 登记一个工具定义。定义会一直保留在总线里，模型切换后可以重新变为可用；
   * `isDisabled` / `isCodemodeOnly` / 自定义 `isAvailable` 在每次求值时按当前模型计算。
   * `execute` 的参数是 `StaticDefaulted<TParams>`：总线在调用前已经用 `Value.Default`
   * 补过默认值。
   */
  register<TParams extends ToolSchema, TDetails>(
    definition: ToolDefinitionWithDefaults<TParams, TDetails>,
    options?: ToolRegisterOptions,
  ): boolean;
  /**
   * 登记一个只进 codemode 的脚本工具：曝光方式由模块自己决定、不问配置，MUST NOT 交给 pi。
   * 参数类型要求 `structuredSchema` 与「`execute` 直接返回结构化结果」，因此没有「没有
   * 结构化输出就退回普通注册」的分支；被配置禁用时不在当前可用集合里。
   */
  registerCodemodeOnly<TParams extends TSchema, TOutput extends TSchema>(
    definition: CodemodeToolDefinition<TParams, TOutput>,
    options?: ToolRegisterOptions,
  ): boolean;
  /** 返回一个视图：经该视图登记的工具额外受给定模型条件约束（多个条件取交集）。 */
  withAvailability(isAvailable: (model: ToolBusModel | undefined) => boolean): ToolBus;
  /** 当前模型下可用的工具定义（不含被禁用或自定义不可用的工具）。 */
  list(): readonly RegisteredToolDefinition[];
  /** 所有尝试注册过的工具名（含被禁用的），用于校验配置里的模式是否有效。 */
  declaredNames(): readonly string[];
  /** 注册期发现的可诊断问题（去重），由调用方在能提示用户时上报。 */
  diagnostics(): readonly string[];
  /** 当前模型下该工具是否按 codemode-only 语义处理。 */
  isCodemodeOnly(name: string): boolean;
  get(name: string): RegisteredToolDefinition | undefined;
  /** 按名执行一个已注册工具；任何失败都以 `isError` 结果返回，不抛异常。 */
  executeTool(
    name: string,
    args: unknown,
    options: ExecuteToolOptions,
  ): Promise<ToolExecutionResult>;
  /**
   * 按名执行一个 codemode 可调用的工具，直接返回结构化结果：脚本定义（`execute` 直接返回
   * 结果）原样复核后返回，普通定义取其 `structuredResult`。参数校验失败与工具抛出的异常都
   * 归一成 `{ ok: false, error }`。
   */
  executeCodemodeTool(
    name: string,
    args: unknown,
    options: ExecuteToolOptions,
  ): Promise<StructuredResult<unknown>>;
}

export interface ToolBusOptions {
  /** 返回 true 表示该工具在当前模型下被禁用。 */
  isDisabled?: (name: string) => boolean;
  /** 返回 true 表示该工具应只进 codemode（是否真的如此还要看它有没有声明 `structuredSchema`）。 */
  isCodemodeOnly?: (name: string) => boolean;
  /** 当前会话模型，供 `isAvailable` 谓词使用。 */
  currentModel?: () => ToolBusModel | undefined;
}

function errorResult(text: string): ToolExecutionResult {
  return { content: [{ type: "text", text }], details: { error: text }, isError: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 校验工具参数：先按 TypeBox 的转换规则 coerce（与 pi 校验模型参数时的 coercion 一致：
 * `"3"` → 3、单值包成数组），再用 schema 的 `default` 补齐缺省字段，最后解析。默认值必须
 * 在 Parse 之前补——否则补进去的值不过校验（`default` 写错类型不会被发现）。结构化结果
 * 的复核不走这里——输出不该被静默转换或补值。
 */
interface CompiledParsers {
  parseArgs: (value: unknown) => unknown;
  parseStructured?: (value: unknown) => unknown;
}

function parseToolArguments(
  schema: TSchema,
  parseArgs: (value: unknown) => unknown,
  value: unknown,
): Static<TSchema> {
  // Default 原地修改传入的对象：pi 路径传的是它自己 clone 过的参数，codemode 路径是
  // JSON 解析出的新对象，改它们都不会影响调用方。
  return parseArgs(Value.Default(schema, Value.Convert(schema, value)));
}

type StructuredCheck =
  { ok: true; result?: StructuredResult<unknown> } | { ok: false; error: string };

/**
 * 复核工具返回的 `structuredResult`：声明了 `structuredSchema` 的工具必须返回它，成功支的
 * 载荷必须过 schema（外部数据用 typebox 校验是本仓库约定），失败支的错误必须是字符串。
 */
function checkStructuredResult(
  name: string,
  parseStructured: ((value: unknown) => unknown) | undefined,
  result: AgentToolResult<unknown>,
): StructuredCheck {
  const structured = (result as { structuredResult?: unknown }).structuredResult;
  if (structured === undefined) {
    return parseStructured === undefined
      ? { ok: true }
      : {
          ok: false,
          error: `Tool "${name}" declared a structuredSchema but returned no structuredResult.`,
        };
  }
  if (parseStructured === undefined) {
    return {
      ok: false,
      error: `Tool "${name}" returned a structuredResult without declaring a structuredSchema.`,
    };
  }
  if (typeof structured !== "object" || structured === null) {
    return { ok: false, error: `Tool "${name}" returned a malformed structuredResult.` };
  }
  const candidate = structured as { ok?: unknown; value?: unknown; error?: unknown };
  if (candidate.ok === false) {
    if (typeof candidate.error !== "string") {
      return {
        ok: false,
        error: `Tool "${name}" returned a structuredResult whose error is not a string.`,
      };
    }
    return { ok: true, result: { ok: false, error: candidate.error } };
  }
  if (candidate.ok !== true) {
    return { ok: false, error: `Tool "${name}" returned a malformed structuredResult.` };
  }
  try {
    return {
      ok: true,
      result: { ok: true, value: parseStructured(candidate.value) },
    };
  } catch (error) {
    return {
      ok: false,
      error: `Tool "${name}" returned a structuredResult value that does not match its structuredSchema: ${errorMessage(error)}`,
    };
  }
}

/**
 * 复核脚本工具的返回值：成功支的载荷必须过 `structuredSchema`（外部数据用 typebox
 * 校验是本仓库约定），失败支的错误必须是字符串。
 */
function checkScriptedResult(
  name: string,
  parseStructured: ((value: unknown) => unknown) | undefined,
  result: unknown,
): StructuredResult<unknown> {
  if (typeof result !== "object" || result === null) {
    return { ok: false, error: `Tool "${name}" returned a malformed structured result.` };
  }
  const candidate = result as { ok?: unknown; value?: unknown; error?: unknown };
  if (candidate.ok === false) {
    return {
      ok: false,
      error:
        typeof candidate.error === "string"
          ? candidate.error
          : `Tool "${name}" returned a structured failure without an error message.`,
    };
  }
  if (parseStructured === undefined || candidate.ok !== true) {
    return { ok: false, error: `Tool "${name}" returned a malformed structured result.` };
  }
  try {
    return { ok: true, value: parseStructured(candidate.value) };
  } catch (error) {
    return {
      ok: false,
      error: `Tool "${name}" returned a value that does not match its structuredSchema: ${errorMessage(error)}`,
    };
  }
}

function compileToolParsers(definition: RegisteredToolDefinition): CompiledParsers {
  return {
    parseArgs: compileSchemaParser(definition.parameters),
    ...(definition.structuredSchema !== undefined && {
      parseStructured: compileSchemaParser(definition.structuredSchema),
    }),
  };
}

export function createToolBus(pi: ExtensionAPI, options: ToolBusOptions = {}): ToolBus {
  const registered = new Map<string, RegisteredToolDefinition>();
  const compiledParsers = new Map<string, CompiledParsers>();
  const declared = new Set<string>();
  const diagnostics = new Set<string>();
  let callCounter = 0;

  /**
   * 把定义换成总线内部形状。Zod 声明的 schema 派生成 JSON Schema（pi 与 codemode 声明读的是
   * 它），解析交给宿主提供的 `prepareArguments`：它在 pi 的 schema 校验之前运行，Zod 在这里
   * 补默认值、做校验，随后总线的 `Value.Convert → Value.Default → Parse` 对派生 schema 只剩
   * 结构校验（`Convert` / `Default` 对普通 JSON Schema 是空操作）。
   *
   * 「模型把 `"42"` 写成字符串」这类容错落在参数 schema 自己身上（`z.coerce.number()`、
   * `booleanParam()`），派生出的 JSON Schema 因此仍是 `type: "integer"` / `"boolean"`。
   */
  function normalize(definition: {
    name: string;
    parameters: ToolSchema;
    structuredSchema?: ToolSchema;
    prepareArguments?: (args: unknown) => unknown;
  }): RegisteredToolDefinition {
    const { parameters, structuredSchema, prepareArguments } = definition;
    const zodParameters = isZodSchema(parameters) ? parameters : undefined;
    const zodStructured =
      structuredSchema !== undefined && isZodSchema(structuredSchema)
        ? structuredSchema
        : undefined;
    if (zodParameters === undefined && zodStructured === undefined) {
      // 纯 TypeBox 定义原样保存：`get()` 拿到的就是注册时那个对象
      return definition as unknown as RegisteredToolDefinition;
    }
    return {
      ...definition,
      parameters: zodParameters === undefined ? parameters : toParametersJsonSchema(zodParameters),
      ...(zodParameters !== undefined && {
        prepareArguments: (args: unknown) =>
          zodParameters.parse(prepareArguments === undefined ? args : prepareArguments(args)),
      }),
      ...(zodStructured !== undefined && {
        structuredSchema: toOutputJsonSchema(zodStructured),
      }),
    } as unknown as RegisteredToolDefinition;
  }

  const availability = new Map<string, (model: ToolBusModel | undefined) => boolean>();
  const piRegistered = new Set<string>();

  type AvailabilityPredicate = (model: ToolBusModel | undefined) => boolean;

  function combineAvailability(
    outer: AvailabilityPredicate | undefined,
    inner: AvailabilityPredicate | undefined,
  ): AvailabilityPredicate | undefined {
    if (outer === undefined) {
      return inner;
    }
    if (inner === undefined) {
      return outer;
    }
    return (model) => outer(model) && inner(model);
  }

  function isDisabled(definition: RegisteredToolDefinition): boolean {
    return options.isDisabled?.(definition.name) === true;
  }

  function isCustomAvailable(definition: RegisteredToolDefinition): boolean {
    const predicate = availability.get(definition.name);
    return predicate === undefined || predicate(options.currentModel?.());
  }

  function isAvailableNow(definition: RegisteredToolDefinition): boolean {
    return !isDisabled(definition) && isCustomAvailable(definition);
  }

  function isConfigCodemodeOnly(definition: RegisteredToolDefinition): boolean {
    return (
      definition.scripted !== true &&
      definition.structuredSchema !== undefined &&
      options.isCodemodeOnly?.(definition.name) === true
    );
  }

  function isCodemodeOnlyNow(definition: RegisteredToolDefinition): boolean {
    return (
      definition.scripted === true ||
      definition.codemodeOnly === true ||
      isConfigCodemodeOnly(definition)
    );
  }

  let lastHiddenComputation: { loadout: ToolLoadout; hidden: readonly string[] } | undefined;

  // pi 同一轮 _applyToolLoadout 把同一个 loadout 传给所有 hook、下一轮换新对象，
  // 引用相等就复用上一轮计算结果，跨轮自然重算，只保留最新一次引用。
  function hiddenDeclarations(loadout: ToolLoadout): readonly string[] {
    if (lastHiddenComputation === undefined || lastHiddenComputation.loadout !== loadout) {
      const hidden = [...piRegistered].filter((name) => {
        const definition = registered.get(name);
        return (
          definition !== undefined &&
          (!isAvailableNow(definition) || isConfigCodemodeOnly(definition))
        );
      });
      lastHiddenComputation = { loadout, hidden };
    }
    return lastHiddenComputation.hidden;
  }

  function prepareLoadoutFor(
    stored: RegisteredToolDefinition,
  ): NonNullable<ToolDefinition["prepareLoadout"]> {
    const existing = stored.prepareLoadout;
    return (loadout: ToolLoadout): ToolLoadoutChanges | undefined => {
      const changes = existing?.(loadout) ?? {};
      const hidden = new Set([
        ...(changes.hiddenDeclarations ?? []),
        ...hiddenDeclarations(loadout),
      ]);
      if (hidden.size === 0) {
        return changes;
      }
      return { ...changes, hiddenDeclarations: [...hidden] };
    };
  }

  function withPrepareLoadout(stored: RegisteredToolDefinition): RegisteredToolDefinition {
    return {
      ...stored,
      prepareLoadout: prepareLoadoutFor(stored),
    };
  }

  function diagnoseCodemodeOnly(definition: RegisteredToolDefinition): void {
    if (
      definition.scripted !== true &&
      definition.structuredSchema === undefined &&
      !isDisabled(definition) &&
      options.isCodemodeOnly?.(definition.name) === true
    ) {
      diagnostics.add(
        `personalExtensions.codemodeOnlyTools: tool "${definition.name}" declares no structuredSchema; it stays directly available.`,
      );
    }
  }

  function setAvailability(name: string, predicate: AvailabilityPredicate | undefined): void {
    if (predicate === undefined) {
      availability.delete(name);
    } else {
      availability.set(name, predicate);
    }
  }

  function registerInternal<TParams extends ToolSchema, TDetails>(
    definition: ToolDefinitionWithDefaults<TParams, TDetails>,
    registerOptions: ToolRegisterOptions | undefined,
    outerAvailability: AvailabilityPredicate | undefined,
  ): boolean {
    declared.add(definition.name);
    const stored = normalize(definition);
    setAvailability(
      stored.name,
      combineAvailability(outerAvailability, registerOptions?.isAvailable),
    );
    registered.set(stored.name, stored);
    compiledParsers.set(stored.name, compileToolParsers(stored));
    if (!piRegistered.has(stored.name)) {
      // 先登记进集合：registerTool 会同步触发 pi 的 loadout 重建，prepareLoadout
      // 需要把刚注册的工具也纳入隐藏判定。
      piRegistered.add(stored.name);
      pi.registerTool(withPrepareLoadout(stored));
    }
    diagnoseCodemodeOnly(stored);
    return true;
  }

  function registerCodemodeOnlyInternal<TParams extends TSchema, TOutput extends TSchema>(
    definition: CodemodeToolDefinition<TParams, TOutput>,
    registerOptions: ToolRegisterOptions | undefined,
    outerAvailability: AvailabilityPredicate | undefined,
  ): boolean {
    declared.add(definition.name);
    // 总线内部统一按 pi 的调用约定（第 4 个参数是 onUpdate）；脚本定义没有 onUpdate，
    // 因此在这里把它的 ctx 摆到第 5 位。
    const stored = {
      ...normalize(definition),
      codemodeOnly: true,
      scripted: true,
      execute: (
        toolCallId: string,
        params: unknown,
        signal: AbortSignal | undefined,
        _onUpdate: unknown,
        ctx: ExtensionContext,
      ) =>
        definition.execute(
          toolCallId,
          params as ParamsValue<typeof definition.parameters>,
          signal,
          ctx,
        ),
    } as unknown as RegisteredToolDefinition;
    setAvailability(
      stored.name,
      combineAvailability(outerAvailability, registerOptions?.isAvailable),
    );
    registered.set(stored.name, stored);
    compiledParsers.set(stored.name, compileToolParsers(stored));
    return true;
  }

  function list(): readonly RegisteredToolDefinition[] {
    return [...registered.values()].filter((definition) => isAvailableNow(definition));
  }

  function get(name: string): RegisteredToolDefinition | undefined {
    const definition = registered.get(name);
    return definition !== undefined && isAvailableNow(definition) ? definition : undefined;
  }

  function isCodemodeOnly(name: string): boolean {
    const definition = registered.get(name);
    return definition !== undefined && isCodemodeOnlyNow(definition);
  }

  async function executeTool(
    name: string,
    args: unknown,
    executeOptions: ExecuteToolOptions,
  ): Promise<ToolExecutionResult> {
    const definition = registered.get(name);
    const parsers = compiledParsers.get(name);
    if (!definition || !parsers || !isAvailableNow(definition)) {
      return errorResult(`Tool "${name}" is not available.`);
    }
    if (definition.scripted === true) {
      return errorResult(
        `Tool "${name}" is a codemode-only script tool: it has no model-facing result, run it with executeCodemodeTool.`,
      );
    }

    const toolCallId = executeOptions.toolCallId ?? `tool-bus-${++callCounter}`;
    let params: Static<TSchema>;
    try {
      const prepared = definition.prepareArguments ? definition.prepareArguments(args) : args;
      params = parseToolArguments(definition.parameters, parsers.parseArgs, prepared);
    } catch (error) {
      return errorResult(`Invalid arguments for tool "${name}": ${errorMessage(error)}`);
    }

    try {
      const result = await definition.execute(
        toolCallId,
        params,
        executeOptions.signal,
        executeOptions.onUpdate,
        executeOptions.ctx,
      );
      const checked = checkStructuredResult(name, parsers.parseStructured, result);
      if (!checked.ok) {
        return errorResult(checked.error);
      }
      return {
        ...result,
        isError: result.isError === true,
        ...(checked.result !== undefined && { structuredResult: checked.result }),
      };
    } catch (error) {
      return errorResult(`Tool "${name}" failed: ${errorMessage(error)}`);
    }
  }

  async function executeCodemodeTool(
    name: string,
    args: unknown,
    executeOptions: ExecuteToolOptions,
  ): Promise<StructuredResult<unknown>> {
    const definition = registered.get(name);
    const parsers = compiledParsers.get(name);
    if (!definition || !parsers || !isAvailableNow(definition)) {
      return { ok: false, error: `Tool "${name}" is not available.` };
    }

    const toolCallId = executeOptions.toolCallId ?? `tool-bus-${++callCounter}`;
    let params: Static<TSchema>;
    try {
      const prepared = definition.prepareArguments ? definition.prepareArguments(args) : args;
      params = parseToolArguments(definition.parameters, parsers.parseArgs, prepared);
    } catch (error) {
      return { ok: false, error: `Invalid arguments for tool "${name}": ${errorMessage(error)}` };
    }

    try {
      const result = await definition.execute(
        toolCallId,
        params,
        executeOptions.signal,
        executeOptions.onUpdate,
        executeOptions.ctx,
        // codemode 的嵌套调用弹不了审批框：需要授权的操作直接失败
        { unapprovable: true },
      );
      if (definition.scripted === true) {
        return checkScriptedResult(name, parsers.parseStructured, result);
      }
      // 仍是 pi 工具的普通定义：结构化结果在 `structuredResult` 里。
      const checked = checkStructuredResult(name, parsers.parseStructured, result);
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
      return (
        checked.result ?? { ok: false, error: `Tool "${name}" returned no structured result.` }
      );
    } catch (error) {
      return { ok: false, error: `Tool "${name}" failed: ${errorMessage(error)}` };
    }
  }

  function createBus(outerAvailability: AvailabilityPredicate | undefined): ToolBus {
    return {
      register(definition, registerOptions) {
        return registerInternal(definition, registerOptions, outerAvailability);
      },
      registerCodemodeOnly(definition, registerOptions) {
        return registerCodemodeOnlyInternal(definition, registerOptions, outerAvailability);
      },
      withAvailability(predicate) {
        return createBus(combineAvailability(outerAvailability, predicate));
      },
      list,
      declaredNames() {
        return [...declared];
      },
      diagnostics() {
        return [...diagnostics];
      },
      isCodemodeOnly,
      get,
      executeTool,
      executeCodemodeTool,
    };
  }

  return createBus(undefined);
}
