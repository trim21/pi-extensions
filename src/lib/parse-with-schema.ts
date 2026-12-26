import type { Static, TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { ParseError } from "typebox/value";

/**
 * 预编译 schema 并返回解析函数（Compile 的 JIT Check，避免 Value.Parse 的解释器遍历）。
 * 成功返回解析结果；失败抛带字段路径的 Error（ParseError 的默认 message 只有 "Parse"，
 * 字段详情在 cause.errors，这里拼成可读信息供调用方包装上下文如配置文件路径）。
 */
export function compileSchemaParser<T extends TSchema>(schema: T): (value: unknown) => Static<T> {
  const validator = Compile(schema);
  return function parse(value: unknown): Static<T> {
    try {
      return validator.Parse(value);
    } catch (error) {
      if (error instanceof ParseError) {
        const details = error.cause.errors
          .map((e) => `${e.instancePath || "(root)"}: ${e.message}`)
          .join("; ");
        throw new Error(details, { cause: error });
      }
      throw error;
    }
  };
}
