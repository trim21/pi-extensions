/**
 * 配置驱动 LSP 服务器测试（server-config.ts）：
 * - serverConfigSchema 解析（含未知键透传，不因此拒绝整份配置）
 * - mergeServerRecords 覆盖 / 新增 / 保留
 * - serverRoot：root 计算（rootMarkers 向上定位 / workingDir 相对 cwd 解析 / 缺省即 cwd）
 * - matchesInclude：include glob（相对 root/cwd）、`!` 否定排除
 * - ConfigAdapter.spawn：bin 解析（绝对路径 / 项目工作区 / PATH）、
 *   initialization / settings / languageIds 分离
 * - 集成：配置 servers 启动 mock LSP server、include / workingDir 过滤、
 *   per-server 超时、settings 通过 didChangeConfiguration / workspace/configuration 传递
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";

import { serverRoot } from "../src/lib/lsp/adapter.js";
import { create } from "../src/lib/lsp/client.js";
import { createLspService } from "../src/lib/lsp/lsp.js";
import {
  ConfigAdapter,
  matchesInclude,
  mergeServerRecords,
  serverConfigSchema,
} from "../src/lib/lsp/server-config.js";

const fixture = fileURLToPath(new URL("fixtures/mock-lsp-server.mjs", import.meta.url));
const settingsFixture = fileURLToPath(
  new URL("fixtures/mock-lsp-server-settings.mjs", import.meta.url),
);

function parse(config: unknown) {
  return Value.Parse(serverConfigSchema, config);
}

async function waitForLog(logFile: string, needle: string): Promise<string> {
  const timeoutMs = 2_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const content = await readFile(logFile, "utf8").catch(() => "");
    if (content.includes(needle)) {
      return content;
    }
    if (Date.now() > deadline) {
      throw new Error(`log entry not found: ${needle}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("serverConfigSchema", () => {
  it("解析完整配置", () => {
    const config = parse({
      include: ["**/*.go"],
      workingDir: "sdk/go",
      bin: "gopls",
      args: [],
      env: { VIRTUAL_ENV: "/venv" },
      languageIdByExtension: { ".go": "go" },
      startupTimeoutMs: 45_000,
      diagnosticsWaitMs: 1500,
      initializationOptions: {},
      settings: {},
    });
    expect(config.include).toEqual(["**/*.go"]);
    expect(config.env).toEqual({ VIRTUAL_ENV: "/venv" });
    expect(config.initializationOptions).toEqual({});
  });

  it("历史配置残留的 per-server enabled 不影响解析（未知键透传）", () => {
    expect(() => parse({ enabled: false, bin: "x" })).not.toThrow();
  });

  it("非法字段（bin 为数字）被 typebox 拒绝", () => {
    expect(() => parse({ bin: 42 })).toThrow();
  });

  it("kind 接受 language / linter，缺省 undefined（由 ConfigAdapter 补 language）", () => {
    expect(parse({ bin: "x", kind: "language" }).kind).toBe("language");
    expect(parse({ bin: "x", kind: "linter" }).kind).toBe("linter");
    expect(parse({ bin: "x" }).kind).toBeUndefined();
  });

  it("kind 非法值被 typebox 拒绝", () => {
    expect(() => parse({ bin: "x", kind: "formatter" })).toThrow();
    expect(() => parse({ bin: "x", kind: 42 })).toThrow();
  });

  it("rootMarkers 解析为字符串数组，空串标记与非数组被拒绝", () => {
    expect(parse({ bin: "x", rootMarkers: ["pyproject.toml", "setup.py"] }).rootMarkers).toEqual([
      "pyproject.toml",
      "setup.py",
    ]);
    expect(() => parse({ bin: "x", rootMarkers: [""] })).toThrow();
    expect(() => parse({ bin: "x", rootMarkers: "pyproject.toml" })).toThrow();
  });

  it("initializationOptionsCommand 解析为字符串数组，非数组与空数组被拒绝", () => {
    expect(
      parse({ bin: "x", initializationOptionsCommand: ["node", "opts.mjs"] })
        .initializationOptionsCommand,
    ).toEqual(["node", "opts.mjs"]);
    expect(() => parse({ bin: "x", initializationOptionsCommand: "node" })).toThrow();
    expect(() => parse({ bin: "x", initializationOptionsCommand: [] })).toThrow();
  });

  it("setup 解析为字符串数组，非数组与空数组被拒绝", () => {
    expect(parse({ bin: "x", setup: ["rustup", "component", "add"] }).setup).toEqual([
      "rustup",
      "component",
      "add",
    ]);
    expect(() => parse({ bin: "x", setup: "rustup" })).toThrow();
    expect(() => parse({ bin: "x", setup: [] })).toThrow();
  });
});

describe("ConfigAdapter.kind", () => {
  it("缺省为 language，显式配置透传", () => {
    expect(new ConfigAdapter("a", parse({ bin: "x" })).kind).toBe("language");
    expect(new ConfigAdapter("b", parse({ bin: "x", kind: "linter" })).kind).toBe("linter");
  });
});

describe("ConfigAdapter.rootMarkers", () => {
  it("缺省为空数组，显式配置透传", () => {
    expect(new ConfigAdapter("a", parse({ bin: "x" })).rootMarkers).toEqual([]);
    expect(
      new ConfigAdapter("b", parse({ bin: "x", rootMarkers: ["go.mod"] })).rootMarkers,
    ).toEqual(["go.mod"]);
  });
});

describe("mergeServerRecords", () => {
  it("无任何 record 时返回 undefined", () => {
    expect(mergeServerRecords()).toBeUndefined();
    expect(mergeServerRecords(undefined, undefined)).toBeUndefined();
  });

  it("同 id 整体覆盖、新 id 追加、未提及的 id 保留", () => {
    const merged = mergeServerRecords(
      { a: parse({ bin: "/global/a", args: ["--x"] }), b: parse({ bin: "/global/b" }) },
      { a: parse({ bin: "/local/a" }), c: parse({ bin: "/local/c" }) },
    );
    expect(merged).toEqual({
      a: parse({ bin: "/local/a" }),
      b: parse({ bin: "/global/b" }),
      c: parse({ bin: "/local/c" }),
    });
  });
});

describe("serverRoot", () => {
  it("workingDir 未配置时 root 即调用 cwd", () => {
    expect(serverRoot({}, "/ws/x.py", "/ws")).toBe("/ws");
  });

  it("workingDir 相对路径按 cwd 解析，绝对路径原样", () => {
    expect(serverRoot({ workingDir: "sdk/python" }, "/ws/x.py", "/ws")).toBe(
      join("/ws", "sdk/python"),
    );
    expect(serverRoot({ workingDir: "/abs/root" }, "/ws/x.py", "/ws")).toBe("/abs/root");
  });

  it("rootMarkers：cwd 未命中时取路径上最外层（最靠近 cwd）的标记目录", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-root-"));
    try {
      await mkdir(join(dir, "packages", "a", "src"), { recursive: true });
      await writeFile(join(dir, "packages", "a", "pyproject.toml"), "");
      const file = join(dir, "packages", "a", "src", "x.py");
      expect(serverRoot({ rootMarkers: ["pyproject.toml"] }, file, dir)).toBe(
        join(dir, "packages", "a"),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rootMarkers：cwd 命中标记时 root 恒为 cwd（子目录标记不生效）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-root-"));
    try {
      await mkdir(join(dir, "packages", "a", "src"), { recursive: true });
      await writeFile(join(dir, "pyproject.toml"), "");
      await writeFile(join(dir, "packages", "a", "pyproject.toml"), "");
      const file = join(dir, "packages", "a", "src", "x.py");
      expect(serverRoot({ rootMarkers: ["pyproject.toml"] }, file, dir)).toBe(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rootMarkers：嵌套项目取最外层命中的标记目录", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-root-"));
    try {
      await mkdir(join(dir, "proj", "sub", "src"), { recursive: true });
      await writeFile(join(dir, "proj", "package.json"), "");
      await writeFile(join(dir, "proj", "sub", "package.json"), "");
      const file = join(dir, "proj", "sub", "src", "x.ts");
      expect(serverRoot({ rootMarkers: ["package.json"] }, file, dir)).toBe(join(dir, "proj"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rootMarkers：目录名标记（.git）同样命中", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-root-"));
    try {
      await mkdir(join(dir, "repo", ".git"), { recursive: true });
      const file = join(dir, "repo", "x.py");
      expect(serverRoot({ rootMarkers: [".git"] }, file, dir)).toBe(join(dir, "repo"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rootMarkers：全部未命中回退 cwd", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-root-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      const file = join(dir, "src", "x.py");
      expect(serverRoot({ rootMarkers: ["pyproject.toml"] }, file, dir)).toBe(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rootMarkers：cwd 之外的路径回退 cwd（搜索不越界）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-root-"));
    try {
      await writeFile(join(dir, "pyproject.toml"), "");
      expect(serverRoot({ rootMarkers: ["pyproject.toml"] }, join(dir, "x.py"), dir)).toBe(dir);
      expect(serverRoot({ rootMarkers: ["pyproject.toml"] }, "/elsewhere/x.py", dir)).toBe(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("matchesInclude", () => {
  it("相对 root 的 pattern，任一候选命中即可", () => {
    expect(matchesInclude(["**/*.go"], "/ws/src/main.go", "/ws", "/ws")).toBe(true);
    expect(matchesInclude(["**/*.go"], "/ws/x.py", "/ws", "/ws")).toBe(false);
  });

  it("支持相对项目根的子路径 pattern", () => {
    expect(matchesInclude(["src/**"], "/ws/src/main.go", "/ws", "/ws")).toBe(true);
    expect(matchesInclude(["src/**"], "/ws/other/main.go", "/ws", "/ws")).toBe(false);
  });

  it("缺省匹配所有文件", () => {
    expect(matchesInclude([], "/ws/a.txt", "/ws", "/ws")).toBe(true);
  });

  it("多 pattern 支持 `!` 否定排除", () => {
    const patterns = ["**/*.go", "!**/*_test.go"];
    expect(matchesInclude(patterns, "/ws/main.go", "/ws", "/ws")).toBe(true);
    expect(matchesInclude(patterns, "/ws/main_test.go", "/ws", "/ws")).toBe(false);
  });
});

describe("ConfigAdapter.spawn", () => {
  it("bin 绝对路径直接使用，settings/languageIds 传递", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const sub = join(dir, "nested");
    await mkdir(sub);

    const adapter = new ConfigAdapter(
      "mock",
      parse({
        bin: process.execPath,
        args: [fixture],
        languageIdByExtension: { ".py": "python" },
        initializationOptions: { pythonPath: "/venv/python" },
        settings: { python: { pythonPath: "/venv/python" } },
      }),
    );
    const handle = await adapter.spawn(sub, dir);
    expect(handle).toBeDefined();
    expect(handle?.process.spawnargs[0]).toBe(process.execPath);
    expect(handle?.initialization).toEqual({ pythonPath: "/venv/python" });
    expect(handle?.settings).toEqual({ python: { pythonPath: "/venv/python" } });
    expect(handle?.languageIds).toEqual({ ".py": "python" });
    handle?.process.kill();
    await new Promise((resolve) => handle!.process.once("exit", resolve));
    await rm(dir, { recursive: true, force: true });
  });

  it("bin 是名字时项目工作区优先，PATH 兜底", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const binDir = join(dir, "bin");
    await mkdir(binDir);
    if (process.platform === "win32") {
      // Windows 只能直接执行 .exe/.cmd/.bat；脚本挂起 60s 供 kill 断言
      await writeFile(join(binDir, "my-lsp.cmd"), "@echo off\r\nping -n 60 127.0.0.1 >nul\r\n");
    } else {
      const script = join(binDir, "my-lsp");
      await writeFile(script, "#!/bin/sh\n");
      await chmod(script, 0o755);
    }

    const adapter = new ConfigAdapter("x", parse({ bin: "my-lsp" }));
    vi.stubEnv("PATH", binDir);
    try {
      const handle = await adapter.spawn(dir, dir);
      expect(handle).toBeDefined();
      handle?.process.kill();
      await new Promise((resolve) => handle!.process.once("exit", resolve));
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bin 不存在或缺失时返回 undefined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const missing = new ConfigAdapter("x", parse({ bin: "definitely-not-a-real-lsp-bin" }));
    expect(await missing.spawn(dir, dir)).toBeUndefined();
    const noBin = new ConfigAdapter("y", parse({}));
    expect(await noBin.spawn(dir, dir)).toBeUndefined();
    await rm(dir, { recursive: true, force: true });
  });

  it("env 传给子进程，值支持 {root} / {cwd} 模板与环境变量引用", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const logFile = join(dir, "env.json");
    vi.stubEnv("PATH_SUFFIX", "/extra");
    try {
      const script = [
        `require("node:fs").writeFileSync(${JSON.stringify(logFile)}`,
        ` JSON.stringify({VIRTUAL_ENV: process.env.VIRTUAL_ENV`,
        ` PATH_APPEND: process.env.PATH_APPEND`,
        ` FROM_UNDEF: process.env.FROM_UNDEF}))`,
      ].join(",");
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", script],
          env: {
            VIRTUAL_ENV: "{root}/.venv",
            PATH_APPEND: "${PATH_SUFFIX}",
            FROM_UNDEF: "${MOCK_TEST_UNDEF_VAR:-fallback}",
          },
        }),
      );
      const handle = await adapter.spawn(dir, dir);
      await new Promise((resolve) => handle!.process.once("exit", resolve));
      const env = JSON.parse(await readFile(logFile, "utf8"));
      expect(env.VIRTUAL_ENV).toBe(join(dir, ".venv"));
      expect(env.PATH_APPEND).toBe("/extra");
      expect(env.FROM_UNDEF).toBe("fallback");
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializationOptions 字符串值做 ${VAR} / ${VAR:-default} 深插值", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    vi.stubEnv("MOCK_TEST_PY", "/stubbed/venv");
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          initializationOptions: {
            pythonPath: "${MOCK_TEST_PY}/bin/python",
            fallback: "${MOCK_TEST_UNDEF_VAR:-/default/venv}",
            unset: "${MOCK_TEST_UNDEF_VAR}",
            nested: { list: ["${MOCK_TEST_PY}"] },
            count: 42,
          },
        }),
      );
      const handle = await adapter.spawn(dir, dir);
      expect(handle?.initialization).toEqual({
        pythonPath: "/stubbed/venv/bin/python",
        fallback: "/default/venv",
        unset: "",
        nested: { list: ["/stubbed/venv"] },
        count: 42,
      });
      handle?.process.kill();
      await new Promise((resolve) => handle!.process.once("exit", resolve));
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializationOptions 插值可引用配置 env 里的变量", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const adapter = new ConfigAdapter(
      "mock",
      parse({
        bin: process.execPath,
        args: ["-e", "setTimeout(() => {}, 10000)"],
        env: { MOCK_TEST_CONFIG_ENV: "/config/venv" },
        initializationOptions: { pythonPath: "${MOCK_TEST_CONFIG_ENV}/bin/python" },
      }),
    );
    const handle = await adapter.spawn(dir, dir);
    expect(handle?.initialization).toEqual({ pythonPath: "/config/venv/bin/python" });
    handle?.process.kill();
    await new Promise((resolve) => handle!.process.once("exit", resolve));
    await rm(dir, { recursive: true, force: true });
  });

  it("env {sh} 执行命令取 stdout（trim），命令在 spawn cwd 下运行，可被 initializationOptions 引用", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const adapter = new ConfigAdapter(
      "mock",
      parse({
        bin: process.execPath,
        args: ["-e", "setTimeout(() => {}, 10000)"],
        env: {
          TOKEN: {
            sh: [
              process.execPath,
              "-e",
              String.raw`require("node:fs").writeFileSync("cwd.txt", process.cwd());console.log(" secret\n")`,
            ],
          },
        },
        initializationOptions: { token: "${TOKEN}" },
      }),
    );
    const handle = await adapter.spawn(dir, dir);
    expect(await readFile(join(dir, "cwd.txt"), "utf8")).toBe(dir);
    expect(handle?.initialization).toEqual({ token: "secret" });
    handle?.process.kill();
    await new Promise((resolve) => handle!.process.once("exit", resolve));
    await rm(dir, { recursive: true, force: true });
  });

  it("env {sh} 命令失败（非零退出 / 空输出）时 spawn 抛错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    try {
      const failed = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          env: { TOKEN: { sh: [process.execPath, "-e", "console.error('boom');process.exit(3)"] } },
        }),
      );
      await expect(failed.spawn(dir, dir)).rejects.toThrow(/exit code 3: boom/);

      const empty = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          env: { TOKEN: { sh: [process.execPath, "-e", "process.exit(0)"] } },
        }),
      );
      await expect(empty.spawn(dir, dir)).rejects.toThrow(/produced empty output/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializationOptionsCommand 的输出（JSON 对象）作为 initializationOptions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          initializationOptionsCommand: [
            process.execPath,
            "-e",
            'console.log(JSON.stringify({tsserver:{path:"/real/tsserver.js"},disableAutomaticTypingAcquisition:true}))',
          ],
        }),
      );
      const handle = await adapter.spawn(dir, dir);
      expect(handle?.initialization).toEqual({
        tsserver: { path: "/real/tsserver.js" },
        disableAutomaticTypingAcquisition: true,
      });
      handle?.process.kill();
      await new Promise((resolve) => handle!.process.once("exit", resolve));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializationOptionsCommand 输出与静态 initializationOptions 深合并，命令优先", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          initializationOptions: {
            tsserver: { logVerbosity: "verbose", path: "/static/tsserver.js" },
            nested: { keep: 1 },
            flat: "static",
          },
          initializationOptionsCommand: [
            process.execPath,
            "-e",
            'console.log(JSON.stringify({tsserver:{path:"/dynamic/tsserver.js"},nested:{added:2},flat:"dynamic",extra:true}))',
          ],
        }),
      );
      const handle = await adapter.spawn(dir, dir);
      expect(handle?.initialization).toEqual({
        tsserver: { logVerbosity: "verbose", path: "/dynamic/tsserver.js" },
        nested: { keep: 1, added: 2 },
        flat: "dynamic",
        extra: true,
      });
      handle?.process.kill();
      await new Promise((resolve) => handle!.process.once("exit", resolve));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializationOptionsCommand 在服务器 root 下运行，argv 支持 {root} / {cwd} 模板，环境含 env 解析结果", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const root = join(dir, "project");
    await mkdir(root);
    try {
      await writeFile(
        join(root, "opts.mjs"),
        "console.log(JSON.stringify({cwd: process.cwd(), argCwd: process.argv[2], root: process.env.MOCK_OPTIONS_ROOT, token: process.env.MOCK_OPTIONS_TOKEN}))",
      );
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          env: {
            MOCK_OPTIONS_ROOT: "{root}",
            MOCK_OPTIONS_TOKEN: { sh: [process.execPath, "-e", 'console.log("secret")'] },
          },
          initializationOptionsCommand: [process.execPath, "{root}/opts.mjs", "{cwd}"],
        }),
      );
      const handle = await adapter.spawn(root, dir);
      expect(handle?.initialization).toEqual({
        cwd: root,
        argCwd: dir,
        root,
        token: "secret",
      });
      handle?.process.kill();
      await new Promise((resolve) => handle!.process.once("exit", resolve));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializationOptionsCommand 读到 PI_SESSION_ID，setup / env.sh 与静态插值只按约定注入", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const logFile = join(dir, "setup.log");
    const append = String.raw`require("node:fs").appendFileSync(${JSON.stringify(logFile)}, String(process.env.PI_SESSION_ID) + "\n")`;
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          setup: [process.execPath, "-e", append],
          env: {
            MOCK_SESSION: {
              sh: [process.execPath, "-e", "console.log(String(process.env.PI_SESSION_ID))"],
            },
          },
          initializationOptions: { staticSession: "${PI_SESSION_ID}" },
          initializationOptionsCommand: [
            process.execPath,
            "-e",
            "console.log(JSON.stringify({commandSession: process.env.PI_SESSION_ID ?? null, envsh: process.env.MOCK_SESSION ?? null}))",
          ],
        }),
      );
      const handle = await adapter.spawn(dir, dir, "lsp-test-session-id");
      expect(handle?.initialization).toEqual({
        staticSession: "lsp-test-session-id",
        commandSession: "lsp-test-session-id",
        envsh: process.env.PI_SESSION_ID ?? "undefined",
      });
      // setup 只拿到 process env，没有系统注入的会话标识
      expect((await readFile(logFile, "utf8")).trim()).not.toBe("lsp-test-session-id");
      handle?.process.kill();
      await new Promise((resolve) => handle!.process.once("exit", resolve));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("未传 session id 时 initializationOptionsCommand 不覆盖已有环境", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          initializationOptionsCommand: [
            process.execPath,
            "-e",
            "console.log(JSON.stringify({session: process.env.PI_SESSION_ID ?? null}))",
          ],
        }),
      );
      const handle = await adapter.spawn(dir, dir);
      expect(handle?.initialization).toEqual({ session: process.env.PI_SESSION_ID ?? null });
      handle?.process.kill();
      await new Promise((resolve) => handle!.process.once("exit", resolve));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("setup 每次启动前无条件执行（binary 存在也执行），stdout 被忽略", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const logFile = join(dir, "setup.log");
    const append = `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, ${JSON.stringify(
      "ran\n",
    )})`;
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          setup: [process.execPath, "-e", append],
        }),
      );
      const first = await adapter.spawn(dir, dir);
      expect(first).toBeDefined();
      expect(await readFile(logFile, "utf8")).toBe("ran\n");
      first?.process.kill();
      await new Promise((resolve) => first!.process.once("exit", resolve));
      const second = await adapter.spawn(dir, dir);
      expect(second).toBeDefined();
      expect(await readFile(logFile, "utf8")).toBe("ran\nran\n");
      second?.process.kill();
      await new Promise((resolve) => second!.process.once("exit", resolve));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("只配置 setup 没有 bin 时仍执行 setup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const logFile = join(dir, "setup.log");
    const append = `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, ${JSON.stringify(
      "ran\n",
    )})`;
    try {
      const adapter = new ConfigAdapter("mock", parse({ setup: [process.execPath, "-e", append] }));
      const handle = await adapter.spawn(dir, dir);
      expect(handle).toBeUndefined();
      expect(await readFile(logFile, "utf8")).toBe("ran\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("setup argv 支持 {root} / {cwd} 模板与 ${VAR} 插值，cwd 为服务器 root，环境含 env 解析结果", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const root = join(dir, "project");
    await mkdir(root);
    const logFile = join(dir, "setup.json");
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          env: {
            MOCK_SETUP_ROOT: "{root}",
            MOCK_SETUP_TOKEN: { sh: [process.execPath, "-e", 'console.log("secret")'] },
          },
          setup: [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(logFile)}, JSON.stringify({cwd: process.cwd(), argCwd: process.argv[1], root: process.env.MOCK_SETUP_ROOT, token: process.env.MOCK_SETUP_TOKEN, interpolated: process.argv[2]}))`,
            "{cwd}",
            "${MOCK_SETUP_ROOT}/bin",
          ],
        }),
      );
      const handle = await adapter.spawn(root, dir);
      expect(handle).toBeDefined();
      expect(JSON.parse(await readFile(logFile, "utf8"))).toEqual({
        cwd: root,
        argCwd: dir,
        root,
        token: "secret",
        interpolated: `${root}/bin`,
      });
      handle?.process.kill();
      await new Promise((resolve) => handle!.process.once("exit", resolve));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("setup 安装的可执行文件可被解析并启动", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const binDir = join(dir, "bin");
    await mkdir(binDir);
    const target = join(binDir, process.platform === "win32" ? "my-lsp.cmd" : "my-lsp");
    const script =
      process.platform === "win32" ? "@echo off\r\nping -n 60 127.0.0.1 >nul\r\n" : "#!/bin/sh\n";
    const install =
      `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(target)}, ` +
      `${JSON.stringify(script)}); fs.chmodSync(${JSON.stringify(target)}, 0o755)`;
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: "my-lsp",
          setup: [process.execPath, "-e", install],
        }),
      );
      vi.stubEnv("PATH", binDir);
      try {
        const handle = await adapter.spawn(dir, dir);
        expect(handle).toBeDefined();
        handle?.process.kill();
        await new Promise((resolve) => handle!.process.once("exit", resolve));
      } finally {
        vi.unstubAllEnvs();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("setup 非零退出时启动失败，报错含命令、退出码与 stderr（binary 能解析到也不豁免）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          setup: [process.execPath, "-e", "console.error('boom');process.exit(3)"],
        }),
      );
      await expect(adapter.spawn(dir, dir)).rejects.toThrow(
        /setup command failed \(.*\): exit code 3: boom/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("setup spawn 失败时报错含命令", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          setup: ["definitely-not-a-real-setup-cmd"],
        }),
      );
      await expect(adapter.spawn(dir, dir)).rejects.toThrow(
        /setup command failed \(definitely-not-a-real-setup-cmd\)/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("setup 成功后 bin 仍解析不到时报错说明 setup 已执行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    try {
      const adapter = new ConfigAdapter(
        "mock",
        parse({
          bin: "definitely-not-a-real-lsp-bin",
          setup: [process.execPath, "-e", "process.exit(0)"],
        }),
      );
      await expect(adapter.spawn(dir, dir)).rejects.toThrow(
        /setup command \(.*\) succeeded but binary "definitely-not-a-real-lsp-bin" is still not found/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializationOptionsCommand 失败（非零退出 / 空输出 / 非 JSON / 非对象）时 spawn 抛错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const spawnWith = (script: string) =>
      new ConfigAdapter(
        "mock",
        parse({
          bin: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          initializationOptionsCommand: [process.execPath, "-e", script],
        }),
      ).spawn(dir, dir);
    try {
      await expect(spawnWith("console.error('boom');process.exit(3)")).rejects.toThrow(
        /initializationOptions command failed .*exit code 3: boom/,
      );
      await expect(spawnWith("process.exit(0)")).rejects.toThrow(
        /initializationOptions command .*produced empty output/,
      );
      await expect(spawnWith("console.log('not json')")).rejects.toThrow(
        /initializationOptions command .*produced invalid JSON/,
      );
      await expect(spawnWith("console.log('[1,2]')")).rejects.toThrow(
        /must print a JSON object, got array/,
      );
      await expect(spawnWith("console.log('null')")).rejects.toThrow(
        /must print a JSON object, got null/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// 没有内置默认服务器：只写入本次 mock servers，并用空的全局配置路径
// 隔离本机 ~/.pi/agent/lsp.json。
async function withConfig(
  dir: string,
  servers: Record<string, unknown>,
): Promise<ReturnType<typeof createLspService>> {
  await mkdir(join(dir, ".pi"), { recursive: true });
  await writeFile(
    join(dir, ".pi", "lsp.json"),
    JSON.stringify({
      version: 1,
      servers,
    }),
  );
  return createLspService(undefined, join(dir, "no-global.json"));
}

describe("config servers integration", () => {
  it("配置 servers 启动 mock LSP server 并产出诊断", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const service = await withConfig(dir, {
      mock: {
        include: ["**/*.py"],
        bin: process.execPath,
        args: [fixture],
        languageIdByExtension: { ".py": "python" },
      },
    });
    try {
      const report = await service.lspDiagnosticsForFile(file, dir);
      expect(report.text).toContain("mock error message");
      expect(report.errorCount).toBe(1);
      expect(report.warningCount).toBe(0);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("工作区外路径的诊断不外溢到该文件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "lsp-server-outside-"));
    const inside = join(dir, "x.py");
    const outside = join(outsideDir, "y.py");
    await writeFile(inside, "x = 1\n");
    await writeFile(outside, "y = 1\n");
    const service = await withConfig(dir, {
      mock: {
        include: ["**/*.py"],
        bin: process.execPath,
        args: [fixture],
        env: { MOCK_PUSH_EXTRA_URI: pathToFileURL(outside).href },
        languageIdByExtension: { ".py": "python" },
      },
    });
    try {
      const insideReport = await service.lspDiagnosticsForFile(inside, dir);
      expect(insideReport.text).toContain("mock error message");
      const outsideReport = await service.lspDiagnosticsForFile(outside, dir);
      expect(outsideReport.text).toBe("");
      expect(outsideReport.errorCount).toBe(0);
      expect(outsideReport.warningCount).toBe(0);
      expect(await service.diagnostics()).not.toHaveProperty(outside);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("workingDir 指向 cwd 上级：cwd 内文件正常报告，root 内但 cwd 外的文件不报告", async () => {
    const parent = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const dir = join(parent, "ws");
    await mkdir(dir, { recursive: true });
    const inside = join(dir, "a.py");
    const sibling = join(parent, "b.py");
    await writeFile(inside, "a = 1\n");
    await writeFile(sibling, "b = 1\n");
    const service = await withConfig(dir, {
      mock: {
        include: ["**/*.py"],
        workingDir: parent,
        bin: process.execPath,
        args: [fixture],
        env: { MOCK_PUSH_EXTRA_URI: pathToFileURL(sibling).href },
        languageIdByExtension: { ".py": "python" },
      },
    });
    try {
      const insideReport = await service.lspDiagnosticsForFile(inside, dir);
      expect(insideReport.text).toContain("mock error message");
      const siblingReport = await service.lspDiagnosticsForFile(sibling, dir);
      expect(siblingReport.text).toBe("");
      expect(siblingReport.errorCount).toBe(0);
    } finally {
      await service.shutdownAll();
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("include 不匹配的文件不启动服务器", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const go = join(dir, "y.go");
    await writeFile(go, "package y\n");
    const py = join(dir, "x.py");
    await writeFile(py, "x = 1\n");
    const service = await withConfig(dir, {
      mock: {
        include: ["**/*.go"],
        bin: process.execPath,
        args: [fixture],
        languageIdByExtension: { ".go": "go" },
      },
    });
    try {
      await service.touchFile(go, dir, "document");
      await service.touchFile(py, dir, "document");
      const all = await service.diagnostics();
      expect(all).toHaveProperty(go);
      expect(all).not.toHaveProperty(py);
      const report = await service.lspDiagnosticsForFile(py, dir);
      expect(report.text).toBe("");
      expect(report.errorCount).toBe(0);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("workingDir 限定 root：目录内文件启动服务器，目录外不处理", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const sub = join(dir, "sdk", "python");
    await mkdir(sub, { recursive: true });
    const inner = join(sub, "a.py");
    await writeFile(inner, "x = 1\n");
    const outer = join(dir, "b.py");
    await writeFile(outer, "x = 1\n");
    const service = await withConfig(dir, {
      mock: {
        include: ["**/*.py"],
        workingDir: "sdk/python",
        bin: process.execPath,
        args: [fixture],
        env: { MOCK_PUSH_EXTRA_URI: pathToFileURL(outer).href },
        languageIdByExtension: { ".py": "python" },
      },
    });
    try {
      await service.touchFile(inner, dir, "document");
      await service.touchFile(outer, dir, "document");
      const all = await service.diagnostics();
      expect(all).toHaveProperty(inner);
      expect(all).not.toHaveProperty(outer);
      const report = await service.lspDiagnosticsForFile(outer, dir);
      expect(report.text).toBe("");
      expect(report.errorCount).toBe(0);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rootMarkers：子项目各自定位 root，同一服务器产生多个实例", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const a = join(dir, "packages", "a");
    const b = join(dir, "packages", "b");
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    await writeFile(join(a, "pyproject.toml"), "");
    await writeFile(join(b, "pyproject.toml"), "");
    const fileA = join(a, "x.py");
    const fileB = join(b, "y.py");
    await writeFile(fileA, "x = 1\n");
    await writeFile(fileB, "y = 1\n");
    const adapter = new ConfigAdapter(
      "mock",
      parse({
        include: ["**/*.py"],
        rootMarkers: ["pyproject.toml"],
        bin: process.execPath,
        args: [fixture],
        languageIdByExtension: { ".py": "python" },
      }),
    );
    const spawn = vi.spyOn(adapter, "spawn");
    const service = createLspService([adapter], join(dir, "no-global.json"));
    try {
      const reportA = await service.lspDiagnosticsForFile(fileA, dir);
      const reportB = await service.lspDiagnosticsForFile(fileB, dir);
      expect(reportA.text).toContain("mock error message");
      expect(reportB.text).toContain("mock error message");
      expect(spawn.mock.calls.map(([root]) => root).toSorted()).toEqual([a, b].toSorted());
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("startupTimeoutMs 覆盖默认 initialize 超时（不应答时快速失败）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const file = join(dir, "x.py");
    await writeFile(file, "x = 1\n");
    const service = await withConfig(dir, {
      mock: {
        include: ["**/*.py"],
        bin: process.execPath,
        args: ["-e", "setTimeout(() => process.exit(0), 10000)"],
        languageIdByExtension: { ".py": "python" },
        startupTimeoutMs: 200,
      },
    });
    try {
      const start = Date.now();
      await service.touchFile(file, dir);
      expect(Date.now() - start).toBeLessThan(1_000);
    } finally {
      await service.shutdownAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("settings 与 initializationOptions 分离：didChangeConfiguration 与 configuration 请求走 settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-server-config-"));
    const logFile = join(dir, "log.jsonl");
    const proc = spawn(process.execPath, [settingsFixture, logFile]);
    const client = await create({
      serverID: "cfg",
      server: {
        process: proc,
        initialization: { pythonPath: "/init/python" },
        settings: { python: { pythonPath: "/venv/python" } },
      },
      root: dir,
      directory: dir,
    });
    try {
      const log = await waitForLog(logFile, "didChangeConfiguration");
      expect(log).toContain('"pythonPath":"/venv/python"');
      expect(log).not.toContain("/init/python");
      const configLog = await waitForLog(logFile, "config-response");
      expect(configLog).toContain('"pythonPath":"/venv/python"');
    } finally {
      await client.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
