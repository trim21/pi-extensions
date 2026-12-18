/**
 * 沙箱执行层（src/bwrap/sandbox.ts）测试：
 * - loadSandboxConfig：单文件配置、fs/network 覆盖、"." 归一化、缺失文件报错
 * - previewSandboxCommand：打印的 argv/环境 与实际执行语义一致（bind、--unshare-net、nsenter 包裹）
 * - runInSandbox / runSandboxCommand：本地（不经沙箱）与真实 bwrap 两条执行路径
 *
 * 真实 bwrap 用例需要可用的 unprivileged user namespace：先用一次最小 bwrap 探测，
 * 探测不通过则整组跳过（macOS、无 bubblewrap 或受限 CI 环境不应报假失败）。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, vi } from "vitest";

import { type BwrapConfigFile, findBwrap } from "../src/bwrap/core.js";
import { type BwrapInvocation, invocationArgv } from "../src/bwrap/exec.js";
import {
  HOLDER_PID_PLACEHOLDER,
  loadSandboxConfig,
  previewSandboxCommand,
  runInSandbox,
  runSandboxCommand,
} from "../src/bwrap/sandbox.js";
import { it, type TempDirs } from "./temp-dirs.js";

function workspace(tempDirs: TempDirs): string {
  return tempDirs.createSync("bwrap-sandbox-");
}

/** 写一份配置文件并返回路径（字段缺省由 core 的默认值补齐）。 */
function config(directory: string, overrides: BwrapConfigFile): string {
  const path = join(directory, "sandbox.json");
  writeFileSync(path, `${JSON.stringify(overrides, null, 2)}\n`);
  return path;
}

function bwrapUsable(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  let binary: string;
  try {
    binary = findBwrap();
  } catch {
    return false;
  }
  const probe = spawnSync(
    binary,
    [
      "--ro-bind",
      "/",
      "/",
      "--unshare-user",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--",
      "/bin/true",
    ],
    { timeout: 20000 },
  );
  return probe.status === 0;
}

const sandbox = bwrapUsable();

describe("loadSandboxConfig", () => {
  it("只读显式配置文件，并把 '.' 归一化成绝对工作区", ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const file = config(directory, {
      fs: {
        mode: "workspace-write",
        writablePaths: [".", "/tmp"],
        denyPaths: ["/etc/shadow"],
      },
    });

    const strategy = loadSandboxConfig({ workspace: directory, configPath: file });

    expect(strategy.fs).toBe("workspace-write");
    expect(strategy.bwrapEnabled).toBe(true);
    expect(strategy.network).toBe("block");
    expect(strategy.writablePaths).toEqual([directory, "/tmp"]);
    expect(strategy.denyPaths).toEqual(["/etc/shadow"]);
  });

  it("fsMode / networkMode 参数覆盖配置文件", ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const file = config(directory, { fs: { mode: "readonly" } });

    expect(loadSandboxConfig({ workspace: directory, configPath: file }).fs).toBe("readonly");
    expect(
      loadSandboxConfig({ workspace: directory, configPath: file, fsMode: "allow-all" }).fs,
    ).toBe("allow-all");
    expect(
      loadSandboxConfig({ workspace: directory, configPath: file, networkMode: "limited" }).network,
    ).toBe("limited");
  });

  it("显式配置文件不存在时直接报错，不静默回落到默认值", ({ tempDirs }) => {
    const directory = workspace(tempDirs);

    expect(() =>
      loadSandboxConfig({ workspace: directory, configPath: join(directory, "missing.json") }),
    ).toThrow(/configuration file not found/);
  });
});

describe("previewSandboxCommand", () => {
  it("workspace-write：绑定工作区、禁网、命令落在 shell -lc 尾部", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, { fs: { mode: "workspace-write" } }),
    });

    const preview = await previewSandboxCommand(strategy, {
      workspace: directory,
      command: "echo 1",
    });

    expect(preview.needsNetworkStack).toBe(false);
    expect(preview.argv.slice(0, 3)).toEqual([expect.any(String), "--ro-bind", "/"]);
    expect(preview.argv).toEqual(
      expect.arrayContaining(["--bind-try", directory, directory, "--unshare-net"]),
    );
    expect(preview.argv.slice(-4)).toEqual([
      "--",
      expect.stringMatching(/bash$/u),
      "-lc",
      "echo 1",
    ]);
  });

  it("干净环境只带 5 个变量，不继承父进程 PATH", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, { fs: { mode: "workspace-write" } }),
    });

    const preview = await previewSandboxCommand(strategy, {
      workspace: directory,
      command: "true",
    });

    expect(Object.keys(preview.env).toSorted()).toEqual(["HOME", "LANG", "PATH", "SHELL", "TERM"]);
    expect(preview.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
  });

  it("shell.env 合并进预览环境，同名变量以配置为准", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, { fs: { mode: "workspace-write" } }),
    });

    const preview = await previewSandboxCommand(strategy, {
      workspace: directory,
      command: "true",
      env: { GIT_EDITOR: "true", LANG: "C" },
    });

    expect(preview.env.GIT_EDITOR).toBe("true");
    expect(preview.env.LANG).toBe("C");
    expect(preview.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
  });

  it("network limited：命令包在 nsenter 之内", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, {
        network: { mode: "limited", allowlist: ["pypi.org"] },
      }),
    });

    const withoutHolder = await previewSandboxCommand(strategy, {
      workspace: directory,
      command: "curl -sS https://pypi.org/simple/",
    });
    const withHolder = await previewSandboxCommand(strategy, {
      workspace: directory,
      command: "curl -sS https://pypi.org/simple/",
      holderPid: 4242,
    });

    expect(withoutHolder.needsNetworkStack).toBe(true);
    expect(withoutHolder.argv.slice(0, 6)).toEqual([
      "nsenter",
      "-U",
      "-n",
      "--preserve-credentials",
      "-t",
      "<HOLDER_PID>",
    ]);
    expect(withHolder.argv[5]).toBe("4242");
    expect(withHolder.argv).not.toContain("--unshare-net");
  });
});

describe("runInSandbox（不经 bwrap）", () => {
  it("unsandboxed 走本地执行：流式输出与退出码", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, { fs: { mode: "readonly" } }),
    });
    let output = "";

    const result = await runInSandbox(strategy, {
      workspace: directory,
      command: "printf local-path; exit 7",
      unsandboxed: true,
      onData: (data) => {
        output += data.toString();
      },
    });

    expect(output).toContain("local-path");
    expect(result.exitCode).toBe(7);
  });

  it("unsandboxed 走登录 shell：profile 导出的变量对命令可见", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const home = workspace(tempDirs);
    writeFileSync(join(home, ".bash_profile"), "export LOGIN_MARKER=from-profile\n");
    const originalHome = process.env.HOME;
    process.env.HOME = home;
    let output = "";

    try {
      const result = await runInSandbox(
        loadSandboxConfig({ workspace: directory, configPath: config(directory, {}) }),
        {
          workspace: directory,
          command: 'printf %s "$LOGIN_MARKER"',
          unsandboxed: true,
          onData: (data) => {
            output += data.toString();
          },
        },
      );

      expect(result.exitCode).toBe(0);
      expect(output).toBe("from-profile");
    } finally {
      process.env.HOME = originalHome;
    }
  });

  it("unsandboxed 不继承父进程环境与 PATH", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const fakeBin = workspace(tempDirs);
    const originalPath = process.env.PATH;
    const originalSecret = process.env.PI_TEST_SECRET;
    process.env.PI_TEST_SECRET = "leak";
    process.env.PATH = `${fakeBin}:${originalPath ?? ""}`;
    let output = "";

    try {
      const result = await runInSandbox(
        loadSandboxConfig({ workspace: directory, configPath: config(directory, {}) }),
        {
          workspace: directory,
          command: 'printf "%s\\n%s" "${PI_TEST_SECRET-unset}" "$PATH"',
          unsandboxed: true,
          onData: (data) => {
            output += data.toString();
          },
        },
      );

      expect(result.exitCode).toBe(0);
      const [secret, path] = output.split("\n", 2);
      expect(secret).toBe("unset");
      expect(path).not.toContain(fakeBin);
    } finally {
      process.env.PATH = originalPath;
      if (originalSecret === undefined) {
        delete process.env.PI_TEST_SECRET;
      } else {
        process.env.PI_TEST_SECRET = originalSecret;
      }
    }
  });

  it("unsandboxed 路径同样注入额外环境变量", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, { fs: { mode: "readonly" } }),
    });
    let output = "";

    const result = await runInSandbox(strategy, {
      workspace: directory,
      command: 'printf %s "$GIT_EDITOR"',
      unsandboxed: true,
      env: { GIT_EDITOR: "true" },
      onData: (data) => {
        output += data.toString();
      },
    });

    expect(result.exitCode).toBe(0);
    expect(output).toBe("true");
  });

  it("fs 与 network 均 allow-all 时无需显式 unsandboxed 即可执行", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    let output = "";

    const result = await runSandboxCommand({
      workspace: directory,
      command: "printf allow-all",
      configPath: config(directory, { fs: { mode: "allow-all" }, network: { mode: "allow-all" } }),
      onData: (data) => {
        output += data.toString();
      },
    });

    expect(result.exitCode).toBe(0);
    expect(output).toContain("allow-all");
  });

  it("超时抛出 TimeoutError", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);

    await expect(
      runInSandbox(
        loadSandboxConfig({
          workspace: directory,
          configPath: config(directory, {
            fs: { mode: "allow-all" },
            network: { mode: "allow-all" },
          }),
        }),
        {
          workspace: directory,
          command: "sleep 5",
          timeout: 1,
          unsandboxed: true,
          onData: () => {},
        },
      ),
    ).rejects.toThrow(/timeout:1/u);
  });
});

describe.skipIf(!sandbox)("runInSandbox（真实 bwrap）", () => {
  it("workspace-write：工作区可写，输出与退出码回传", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    let output = "";

    const result = await runSandboxCommand({
      workspace: directory,
      command: "printf written > note.txt && cat note.txt",
      configPath: config(directory, { fs: { mode: "workspace-write", writablePaths: ["."] } }),
      onData: (data) => {
        output += data.toString();
      },
    });

    expect(result.exitCode).toBe(0);
    expect(output).toContain("written");
    expect(readFileSync(join(directory, "note.txt"), "utf8")).toBe("written");
  }, 60000);

  it("沙箱内命令拿到注入的环境变量", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    let output = "";

    const result = await runInSandbox(
      loadSandboxConfig({
        workspace: directory,
        configPath: config(directory, { fs: { mode: "workspace-write", writablePaths: ["."] } }),
      }),
      {
        workspace: directory,
        command: 'printf %s "$GIT_EDITOR"',
        env: { GIT_EDITOR: "true" },
        onData: (data) => {
          output += data.toString();
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(output).toBe("true");
  }, 60000);

  it("两条路径的探针环境逐项相同", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, { fs: { mode: "workspace-write", writablePaths: ["."] } }),
    });
    // 临时 HOME 隔离机器自己的 profile：两条路径读到的 profile 相同，剩下的差异只能来自
    // 执行层。机器 profile 里按「能否写盘 / 能否联网」分支的 hook 会在沙箱里走另一条路，
    // 那不是执行层行为。
    const home = workspace(tempDirs);
    writeFileSync(join(home, ".bash_profile"), "export LOGIN_MARKER=1\n");
    const originalHome = process.env.HOME;
    const originalParentOnly = process.env.PI_TEST_PARENT_ONLY;
    process.env.HOME = home;
    process.env.PI_TEST_PARENT_ONLY = "leak";

    // 只比执行层负责的变量：PATH 交给 shell 后会被 profile 按宿主环境重建（CI 上 profile
    // 会把 pixi 的 env bin 拼进去），不属于执行层保证的范围；它交给 shell 时的取值由
    // preview.env 的用例覆盖。
    const probeKeys = [
      "HOME",
      "SHELL",
      "TERM",
      "LANG",
      "GIT_EDITOR",
      "PI_TEST_INJECTED",
      "LOGIN_MARKER",
      "PI_TEST_PARENT_ONLY",
    ];

    const probeEnv = async (unsandboxed: boolean): Promise<string[]> => {
      let output = "";
      const result = await runInSandbox(strategy, {
        workspace: directory,
        command: "env",
        unsandboxed,
        env: { GIT_EDITOR: "true", PI_TEST_INJECTED: "injected" },
        onData: (data) => {
          output += data.toString();
        },
      });
      expect(result.exitCode).toBe(0);
      const seen = new Map(
        output
          .trim()
          .split("\n")
          .map((line) => {
            const separator = line.indexOf("=");
            return [line.slice(0, separator), line.slice(separator + 1)];
          }),
      );
      return probeKeys.map((key) => `${key}=${seen.get(key) ?? "<absent>"}`);
    };

    try {
      const sandboxEnv = await probeEnv(true);
      expect(sandboxEnv).toEqual(await probeEnv(false));
      expect(sandboxEnv).toEqual([
        `HOME=${home}`,
        "SHELL=/bin/bash",
        "TERM=dumb",
        "LANG=C.UTF-8",
        "GIT_EDITOR=true",
        "PI_TEST_INJECTED=injected",
        "LOGIN_MARKER=1",
        "PI_TEST_PARENT_ONLY=<absent>",
      ]);
    } finally {
      process.env.HOME = originalHome;
      if (originalParentOnly === undefined) {
        delete process.env.PI_TEST_PARENT_ONLY;
      } else {
        process.env.PI_TEST_PARENT_ONLY = originalParentOnly;
      }
    }
  }, 60000);

  it("readonly：读得到宿主文件，写不进去", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const readable = join(directory, "exists.txt");
    writeFileSync(readable, "host-content");
    const configPath = config(directory, {
      fs: { mode: "readonly", extraWritablePaths: [directory] },
    });

    const read = await runSandboxCommand({
      workspace: directory,
      command: `cat ${readable}`,
      configPath,
      onData: () => {},
    });
    expect(read.exitCode).toBe(0);

    let output = "";
    const write = await runInSandbox(loadSandboxConfig({ workspace: directory, configPath }), {
      workspace: directory,
      command: `printf nope > ${join(directory, "nope.txt")}`,
      onData: (data) => {
        output += data.toString();
      },
    });
    expect(write.exitCode).not.toBe(0);
    expect(output).toMatch(/Read-only file system|Operation not permitted/u);
    expect(() => readFileSync(join(directory, "nope.txt"), "utf8")).toThrow();
  }, 60000);

  it("denyUnixSockets：拒绝 AF_UNIX 与 io_uring，AF_INET/socketpair/Node async fs 正常，默认关闭时不拦", async ({
    tempDirs,
  }) => {
    const directory = workspace(tempDirs);
    const configPath = config(directory, {
      fs: { mode: "workspace-write", writablePaths: ["."] },
      denyUnixSockets: true,
    });
    const defaultConfigPath = join(directory, "default-sandbox.json");
    writeFileSync(
      defaultConfigPath,
      JSON.stringify({
        fs: { mode: "workspace-write", writablePaths: ["."] },
        denyUnixSockets: false,
      }),
    );
    let defaultOutput = "";
    const defaultResult = await runSandboxCommand({
      workspace: directory,
      command: `python3 -c 'import socket; socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); print("unix-ok")'`,
      configPath: defaultConfigPath,
      onData: (data) => {
        defaultOutput += data.toString();
      },
    });
    expect(defaultResult.exitCode).toBe(0);
    expect(defaultOutput).toContain("unix-ok");

    const probe = join(directory, "probe.py");
    writeFileSync(
      probe,
      [
        "import ctypes, socket",
        "try:",
        "    socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
        "except OSError as e:",
        '    print("unix", e.errno)',
        "else:",
        '    print("unix ok")',
        "socket.socket(socket.AF_INET, socket.SOCK_STREAM).close()",
        'print("inet ok")',
        "a, b = socket.socketpair()",
        "a.close(); b.close()",
        'print("socketpair ok")',
        "libc = ctypes.CDLL(None, use_errno=True)",
        "libc.syscall.restype = ctypes.c_long",
        "buf = ctypes.create_string_buffer(120)",
        'print("uring", libc.syscall(425, 8, buf), ctypes.get_errno())',
      ].join("\n"),
    );
    let output = "";
    const result = await runSandboxCommand({
      workspace: directory,
      command: "python3 probe.py",
      configPath,
      onData: (data) => {
        output += data.toString();
      },
    });
    expect(result.exitCode).toBe(0);
    expect(output).toContain("unix 1");
    expect(output).toContain("inet ok");
    expect(output).toContain("socketpair ok");
    expect(output).toContain("uring -1 1");

    const nodeProbe = join(directory, "node-probe.cjs");
    writeFileSync(
      nodeProbe,
      `const fs = require("node:fs");\nfs.promises.readFile(${JSON.stringify(probe)}, "utf8").then(() => console.log("node-ok"));\n`,
    );
    let nodeOutput = "";
    const nodeResult = await runSandboxCommand({
      workspace: directory,
      command: `'${process.execPath}' node-probe.cjs`,
      configPath,
      onData: (data) => {
        nodeOutput += data.toString();
      },
    });
    expect(nodeResult.exitCode).toBe(0);
    expect(nodeOutput).toContain("node-ok");
  }, 60000);

  it("workspace-write 下宿主工作区之外的路径仍然只读", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const outside = workspace(tempDirs);

    const result = await runSandboxCommand({
      workspace: directory,
      command: `printf nope > ${join(outside, "nope.txt")}`,
      configPath: config(directory, { fs: { mode: "workspace-write", writablePaths: ["."] } }),
      onData: () => {},
    });

    expect(result.exitCode).not.toBe(0);
    expect(() => readFileSync(join(outside, "nope.txt"), "utf8")).toThrow();
  }, 60000);

  it("含绝对 symlink 组件的可写路径仍能挂载并写入（bwrap 不跟随挂载点路径里的 symlink）", async ({
    tempDirs,
  }) => {
    const directory = workspace(tempDirs);
    const target = join(directory, "real-target", "data");
    mkdirSync(target, { recursive: true });
    symlinkSync(join(directory, "real-target"), join(directory, "link"));

    const result = await runSandboxCommand({
      workspace: directory,
      command: `printf ok > ${join(directory, "link", "data", "note.txt")}`,
      configPath: config(directory, {
        fs: {
          mode: "workspace-write",
          writablePaths: ["."],
          extraWritablePaths: [`${join(directory, "link", "data")}/`],
        },
      }),
      onData: () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("ok");
  }, 60000);
});

describe("invocationArgv", () => {
  const invocation: BwrapInvocation = {
    file: "/usr/bin/bwrap",
    args: ["--ro-bind", "/", "/", "--unshare-net"],
    shell: "/bin/bash",
    command: "echo 1",
    env: {},
    needsNetworkStack: false,
  };
  const bwrapArgvOnly = [
    "/usr/bin/bwrap",
    "--ro-bind",
    "/",
    "/",
    "--unshare-net",
    "--",
    "/bin/bash",
    "-lc",
    "echo 1",
  ];

  it("不传 holder pid：纯 bwrap 命令行", () => {
    expect(invocationArgv(invocation)).toEqual(bwrapArgvOnly);
  });

  it("传 holder pid：前置 nsenter 前缀", () => {
    expect(invocationArgv(invocation, 4242)).toEqual([
      "nsenter",
      "-U",
      "-n",
      "--preserve-credentials",
      "-t",
      "4242",
      "--",
      ...bwrapArgvOnly,
    ]);
  });

  it("传占位符字符串：原样嵌入（预览 holder 未启动时用）", () => {
    expect(invocationArgv(invocation, HOLDER_PID_PLACEHOLDER)[5]).toBe("<HOLDER_PID>");
  });
});

/** 假 bwrap：只回显收到的 argv（$0 与全部参数），因此「真正跑的那条命令行」可见。 */
function fakeBwrap(directory: string): string {
  const path = join(directory, "fake-bwrap");
  writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n', { mode: 0o755 });
  return path;
}

describe("命令行预览与实际执行一致", () => {
  it("直接执行路径：spawn 的 argv 与预览逐项相同", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, {
        fs: { mode: "workspace-write", writablePaths: ["."] },
        bwrapPath: fakeBwrap(directory),
      }),
    });

    const preview = await previewSandboxCommand(strategy, {
      workspace: directory,
      command: "echo 1",
    });
    let output = "";
    const result = await runInSandbox(strategy, {
      workspace: directory,
      command: "echo 1",
      onData: (data) => {
        output += data.toString();
      },
    });

    expect(preview.needsNetworkStack).toBe(false);
    expect(preview.argv).not.toContain("--seccomp");
    expect(result.exitCode).toBe(0);
    expect(output.trim().split("\n")).toEqual(preview.argv);
  }, 30000);

  it("denyUnixSockets：预览和实际 argv 都包含 --seccomp 3", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, {
        fs: { mode: "workspace-write", writablePaths: ["."] },
        bwrapPath: fakeBwrap(directory),
        denyUnixSockets: true,
      }),
    });

    const preview = await previewSandboxCommand(strategy, {
      workspace: directory,
      command: "echo 1",
    });
    expect(preview.argv).toContain("--seccomp");
    expect(preview.argv[preview.argv.indexOf("--seccomp") + 1]).toBe("3");

    let output = "";
    const result = await runInSandbox(strategy, {
      workspace: directory,
      command: "echo 1",
      onData: (data) => {
        output += data.toString();
      },
    });
    expect(result.exitCode).toBe(0);
    expect(output.trim().split("\n")).toEqual(preview.argv);
  }, 30000);

  it("启动失败立即结束，不残留超时定时器", async ({ tempDirs }) => {
    const directory = workspace(tempDirs);
    const notExecutable = join(directory, "not-executable");
    writeFileSync(notExecutable, "not a program");
    const strategy = loadSandboxConfig({
      workspace: directory,
      configPath: config(directory, {
        fs: { mode: "workspace-write", writablePaths: ["."] },
        bwrapPath: notExecutable,
      }),
    });

    // 只统计被测代码自己排的定时器：进程级 getActiveResourcesInfo 会把 vitest 上报结果的
    // 节流定时器（ref 的 100ms）一并算进来，前后两次采样跨过它到期就会假失败。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await expect(
        runInSandbox(strategy, {
          workspace: directory,
          command: "echo 1",
          timeout: 60,
          onData: () => {},
        }),
      ).rejects.toThrow(/EACCES|permission denied/u);
      // 已排定的超时定时器必须在结束路径上清掉：挂着的会白占事件循环到超时那一刻
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }, 30000);
});
