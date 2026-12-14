import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { loadAftConfig, loadAftCredentials } from "../src/aft/config.js";

describe("loadAftConfig", () => {
  const dir = mkdtempSync(join(tmpdir(), "aft-config-test-"));
  const written = (name: string, content: string) => {
    const file = join(dir, name);
    writeFileSync(file, content);
    return file;
  };

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("defaults when file is missing", () => {
    expect(loadAftConfig(join(dir, "missing.jsonc"))).toEqual({
      enabled: true,
      semanticIndex: true,
      semanticIndexExplicit: false,
      semanticApiKeyLegacy: false,
      semanticRemote: undefined,
    });
  });

  it("reads enabled and indexes.semantic", () => {
    const file = written("ok.jsonc", '{ "enabled": false, "indexes": { "semantic": false } }');
    expect(loadAftConfig(file)).toEqual({
      enabled: false,
      semanticIndex: false,
      semanticIndexExplicit: true,
      semanticApiKeyLegacy: false,
      semanticRemote: undefined,
    });
  });

  it("still reads the retired semantic_search key", () => {
    const file = written("legacy.jsonc", '{ "semantic_search": false }');
    expect(loadAftConfig(file)).toEqual({
      enabled: true,
      semanticIndex: false,
      semanticIndexExplicit: true,
      semanticApiKeyLegacy: false,
      semanticRemote: undefined,
    });
  });

  it("prefers indexes.semantic over the retired key", () => {
    const file = written(
      "both.jsonc",
      '{ "semantic_search": false, "indexes": { "semantic": true } }',
    );
    expect(loadAftConfig(file)).toMatchObject({
      semanticIndex: true,
      semanticIndexExplicit: true,
    });
  });

  it("accepts an openai-compatible backend with base_url", () => {
    const file = written(
      "openai.jsonc",
      '{ "indexes": { "semantic": true }, "semantic": { "backend": "openai_compatible", "base_url": "https://gateway.internal/v1/" } }',
    );
    expect(loadAftConfig(file).semanticRemote).toEqual({
      backend: "openai_compatible",
      baseUrl: "https://gateway.internal/v1",
    });
  });

  it("accepts ollama as an external backend", () => {
    const file = written(
      "ollama.jsonc",
      '{ "semantic": { "backend": "ollama", "base_url": "http://127.0.0.1:11434" } }',
    );
    expect(loadAftConfig(file).semanticRemote).toEqual({
      backend: "ollama",
      baseUrl: "http://127.0.0.1:11434",
    });
  });

  it("does not read an inline api key and flags it as legacy", () => {
    const file = written(
      "api-key.jsonc",
      '{ "semantic": { "backend": "openai_compatible", "base_url": "https://gw.internal/v1", "api_key": "  sk-test  " } }',
    );
    expect(loadAftConfig(file).semanticRemote).toEqual({
      backend: "openai_compatible",
      baseUrl: "https://gw.internal/v1",
      apiKeyEnv: undefined,
      apiKey: undefined,
    });
    expect(loadAftConfig(file).semanticApiKeyLegacy).toBe(true);
  });

  it("does not flag a blank api_key as legacy", () => {
    const file = written(
      "blank-api-key.jsonc",
      '{ "semantic": { "backend": "openai_compatible", "base_url": "https://gw.internal/v1", "api_key": "  " } }',
    );
    expect(loadAftConfig(file).semanticApiKeyLegacy).toBe(false);
  });

  it("keeps a user-specified key variable name", () => {
    const file = written(
      "api-key-env.jsonc",
      '{ "semantic": { "backend": "ollama", "base_url": "http://127.0.0.1:11434", "api_key_env": "MY_EMBED_KEY" } }',
    );
    expect(loadAftConfig(file).semanticRemote).toMatchObject({
      apiKeyEnv: "MY_EMBED_KEY",
      apiKey: undefined,
    });
  });

  it("rejects the local onnx fastembed backend", () => {
    const file = written(
      "fastembed.jsonc",
      '{ "indexes": { "semantic": true }, "semantic": { "backend": "fastembed" } }',
    );
    expect(loadAftConfig(file).semanticRemote).toBeUndefined();
  });

  it("requires base_url before treating a backend as ready", () => {
    const file = written(
      "no-url.jsonc",
      '{ "indexes": { "semantic": true }, "semantic": { "backend": "openai_compatible" } }',
    );
    expect(loadAftConfig(file).semanticRemote).toBeUndefined();
  });

  it("rejects an unknown backend name", () => {
    const file = written(
      "unknown.jsonc",
      '{ "semantic": { "backend": "milvus", "base_url": "https://x.internal/v1" } }',
    );
    expect(loadAftConfig(file).semanticRemote).toBeUndefined();
  });

  it("parses JSONC comments and trailing commas", () => {
    const file = written(
      "comments.jsonc",
      `{
        // line comment
        "enabled": false, /* block comment */
        "indexes": { "semantic": false },
      }`,
    );
    expect(loadAftConfig(file)).toEqual({
      enabled: false,
      semanticIndex: false,
      semanticIndexExplicit: true,
      semanticApiKeyLegacy: false,
      semanticRemote: undefined,
    });
  });

  it("does not misparse // inside string values (URLs)", () => {
    const file = written(
      "url.jsonc",
      '{ "semantic": { "base_url": "https://example.com/api" }, "indexes": { "semantic": true } }',
    );
    expect(loadAftConfig(file)).toEqual({
      enabled: true,
      semanticIndex: true,
      semanticIndexExplicit: true,
      semanticApiKeyLegacy: false,
      semanticRemote: undefined,
    });
  });

  it("fills defaults for missing fields", () => {
    const file = written("missing-fields.jsonc", '{ "indexes": { "semantic": true } }');
    expect(loadAftConfig(file)).toEqual({
      enabled: true,
      semanticIndex: true,
      semanticIndexExplicit: true,
      semanticApiKeyLegacy: false,
      semanticRemote: undefined,
    });
  });

  it("falls back to defaults when a scalar has the wrong type", () => {
    const file = written(
      "partial.jsonc",
      '{ "enabled": "yes", "indexes": { "semantic": "true" } }',
    );
    expect(loadAftConfig(file)).toEqual({
      enabled: true,
      semanticIndex: true,
      semanticIndexExplicit: false,
      semanticApiKeyLegacy: false,
      semanticRemote: undefined,
    });
  });

  it("falls back to defaults on invalid content", () => {
    const file = written("broken.jsonc", "{ not json");
    expect(loadAftConfig(file).enabled).toBe(true);
    expect(loadAftConfig(file).semanticIndex).toBe(true);
  });

  it("falls back to defaults when content is not an object", () => {
    const file = written("array.jsonc", "[1, 2, 3]");
    expect(loadAftConfig(file)).toEqual({
      enabled: true,
      semanticIndex: true,
      semanticIndexExplicit: false,
      semanticApiKeyLegacy: false,
      semanticRemote: undefined,
    });
  });

  it("falls back to defaults when semantic is not an object", () => {
    const file = written("semantic-string.jsonc", '{ "semantic": "openai_compatible" }');
    expect(loadAftConfig(file).semanticRemote).toBeUndefined();
  });
});

describe("loadAftCredentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "aft-credentials-test-"));
  const written = (name: string, content: string) => {
    const file = join(dir, name);
    writeFileSync(file, content);
    return file;
  };

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads and trims the api key", async () => {
    const file = written("ok.json", '{ "semantic": { "api_key": "  sk-test  " } }');
    await expect(loadAftCredentials(file)).resolves.toEqual({ apiKey: "sk-test" });
  });

  it("returns no key when the file is missing", async () => {
    await expect(loadAftCredentials(join(dir, "missing.json"))).resolves.toEqual({
      apiKey: undefined,
    });
  });

  it("returns no key on invalid JSON", async () => {
    const file = written("broken.json", "{ not json");
    await expect(loadAftCredentials(file)).resolves.toEqual({ apiKey: undefined });
  });

  it("returns no key when the shape does not match", async () => {
    const file = written("bad-shape.json", '{ "semantic": { "api_key": 123 } }');
    await expect(loadAftCredentials(file)).resolves.toEqual({ apiKey: undefined });
  });

  it("returns no key when semantic is not an object", async () => {
    const file = written("semantic-string.json", '{ "semantic": "sk-test" }');
    await expect(loadAftCredentials(file)).resolves.toEqual({ apiKey: undefined });
  });

  it("returns no key when semantic is absent", async () => {
    const file = written("empty.json", "{}");
    await expect(loadAftCredentials(file)).resolves.toEqual({ apiKey: undefined });
  });
});
