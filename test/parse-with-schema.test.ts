import { Type } from "typebox";
import { ParseError, Value } from "typebox/value";
import { describe, expect, it } from "vitest";

import { compileSchemaParser } from "../src/lib/parse-with-schema.js";

const schema = Type.Object({
  mode: Type.Union([Type.Literal("allow-all"), Type.Literal("workspace-write")]),
  approvalRules: Type.Optional(
    Type.Array(
      Type.Object({
        action: Type.Union([Type.Literal("allow"), Type.Literal("deny")]),
        pattern: Type.String(),
      }),
    ),
  ),
});

const parseSchema = compileSchemaParser(schema);

function formatValueParseError(value: unknown): string {
  try {
    Value.Parse(schema, value);
  } catch (error) {
    if (error instanceof ParseError) {
      return error.cause.errors
        .map((e) => `${e.instancePath || "(root)"}: ${e.message}`)
        .join("; ");
    }
    throw error;
  }
  throw new Error("expected Value.Parse to fail");
}

describe("compileSchemaParser", () => {
  it("returns the parsed value for valid input", () => {
    const input = { mode: "allow-all" };
    expect(parseSchema(input)).toEqual(input);
  });

  it("tolerates unknown fields by default", () => {
    const input = { mode: "allow-all", futureField: 1 };
    expect(parseSchema(input)).toEqual(input);
  });

  it("throws with the field path on a type error", () => {
    expect(() => parseSchema({ mode: "unsafe" })).toThrow(/^\/mode: /);
  });

  it("throws with the nested field path on an array member error", () => {
    expect(() =>
      parseSchema({
        mode: "allow-all",
        approvalRules: [{ action: "allow", pattern: 42 }],
      }),
    ).toThrow(/^\/approvalRules\/0\/pattern: /);
  });

  it("rejects extra fields when additionalProperties is false", () => {
    const parseStrict = compileSchemaParser(
      Type.Object({ mode: Type.Literal("allow-all") }, { additionalProperties: false }),
    );
    expect(() => parseStrict({ mode: "allow-all", extra: 1 })).toThrow();
  });

  it("produces the same error message as Value.Parse on failure", () => {
    const invalid = {
      mode: "unsafe",
      approvalRules: [{ action: "allow", pattern: 42 }],
    };
    let compiledMessage = "";
    try {
      parseSchema(invalid);
    } catch (error) {
      compiledMessage = (error as Error).message;
    }
    expect(compiledMessage).toBe(formatValueParseError(invalid));
  });
});
