/**
 * Tests for bwrap core helpers:
 * - buildBwrapArgs: writable "." resolves against the workspace argument, so
 *   a per-command workdir can never move the sandbox write boundary.
 */
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { describe, expect } from "vitest";

import {
  buildBwrapArgs,
  completeBwrapConfig,
  findBwrap,
  findGitDirs,
  findMihomo,
  resolveBwrap,
  type ResolvedBwrap,
} from "../src/bwrap/core.ts";
import { it } from "./temp-dirs.js";

/** 沙箱显式以调用进程的 uid/gid 运行（network limited 下避免在沙箱内自称 root）。 */
function identityArgs(): string[] {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid === undefined || gid === undefined ? [] : ["--uid", String(uid), "--gid", String(gid)];
}

describe("findBwrap", () => {
  it("throws when the configured bwrapPath does not exist", () => {
    expect(() => findBwrap("/nonexistent/bwrap")).toThrow(/not found at configured path/);
  });

  it("returns an existing configured path", () => {
    expect(findBwrap(process.execPath)).toBe(process.execPath);
  });
});

describe("findMihomo", () => {
  it("throws when the configured mihomoPath does not exist", () => {
    expect(() => findMihomo("/nonexistent/mihomo")).toThrow(/not found at configured path/);
  });

  it("returns mihomo found in PATH", ({ tempDirs }) => {
    const dir = tempDirs.createSync("bwrap-test-");
    symlinkSync(process.execPath, join(dir, "mihomo"));
    const originalPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      expect(findMihomo()).toBe(join(dir, "mihomo"));
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("throws when mihomo is not in PATH", () => {
    const originalPath = process.env.PATH;
    process.env.PATH = "";
    try {
      expect(() => findMihomo()).toThrow(/mihomo not found in PATH/);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe("resolveBwrap", () => {
  it("resolves fs workspace-write with network allow-all", () => {
    const resolved = resolveBwrap({
      fs: {
        mode: "workspace-write",
        writablePaths: [".", "/tmp"],
        extraWritablePaths: [],
        denyPaths: [],
      },
      network: { mode: "allow-all", allowlist: [] },
      extraArgs: [],
      denyUnixSockets: false,
    });

    expect(resolved.fs).toBe("workspace-write");
    expect(resolved.network).toBe("allow-all");
    expect(resolved.bwrapEnabled).toBe(true);
    expect(resolved.writablePaths).toEqual([".", "/tmp"]);
  });

  it("resolves fs workspace-write with network block", () => {
    const resolved = resolveBwrap({
      fs: {
        mode: "workspace-write",
        writablePaths: [".", "/tmp"],
        extraWritablePaths: [],
        denyPaths: [],
      },
      network: { mode: "block", allowlist: [] },
      extraArgs: [],
      denyUnixSockets: false,
    });

    expect(resolved.bwrapEnabled).toBe(true);
    expect(resolved.network).toBe("block");
  });

  it("resolves fs readonly with network allow-all（旧 mode 矩阵表达不出的组合）", () => {
    const resolved = resolveBwrap({
      fs: {
        mode: "readonly",
        writablePaths: [".", "/tmp"],
        extraWritablePaths: ["/data"],
        denyPaths: [],
      },
      network: { mode: "allow-all", allowlist: [] },
      extraArgs: [],
      denyUnixSockets: false,
    });

    expect(resolved.bwrapEnabled).toBe(true);
    expect(resolved.writablePaths).toEqual([]);
    expect(resolved.extraWritablePaths).toEqual([]);
  });

  it("resolves fs allow-all：沙箱内整根可写，但 network block 仍需包裹", () => {
    const resolved = resolveBwrap({
      fs: {
        mode: "allow-all",
        writablePaths: [".", "/tmp"],
        extraWritablePaths: [],
        denyPaths: [],
      },
      network: { mode: "block", allowlist: [] },
      extraArgs: [],
      denyUnixSockets: false,
    });

    expect(resolved.bwrapEnabled).toBe(true);
    expect(resolved.writablePaths).toEqual(["/"]);
  });

  it("resolves fs allow-all with network allow-all：完全不经沙箱", () => {
    const resolved = resolveBwrap({
      fs: {
        mode: "allow-all",
        writablePaths: [".", "/tmp"],
        extraWritablePaths: [],
        denyPaths: [],
      },
      network: { mode: "allow-all", allowlist: [] },
      extraArgs: [],
      denyUnixSockets: false,
    });

    expect(resolved.bwrapEnabled).toBe(false);
  });
});

describe("completeBwrapConfig", () => {
  it("fills the defaults so callers can pass a minimal config file shape", () => {
    const config = completeBwrapConfig({ fs: { mode: "readonly" } });
    expect(config).toMatchObject({
      fs: {
        mode: "readonly",
        writablePaths: [".", "/tmp"],
        extraWritablePaths: [],
        denyPaths: [],
      },
      network: { mode: "block", allowlist: [] },
      extraArgs: [],
      denyUnixSockets: false,
    });
    expect(config.denyUnixSockets).toBe(false);
  });

  it("keeps declared extraWritablePaths over the defaults", () => {
    const config = completeBwrapConfig({ fs: { mode: "readonly", extraWritablePaths: ["/tmp"] } });
    expect(config.fs.extraWritablePaths).toEqual(["/tmp"]);
  });
});

describe("buildBwrapArgs", () => {
  const base: ResolvedBwrap = {
    fs: "workspace-write",
    network: "block",
    bwrapEnabled: true,
    writablePaths: [".", "/tmp"],
    extraWritablePaths: [],
    denyPaths: [],
    extraArgs: [],
    networkAllowlist: [],
    approvalRules: [],
    denyUnixSockets: false,
  };

  it("binds writable '.' to the workspace argument, not the exec cwd", async () => {
    const args = await buildBwrapArgs(base, "/ws");

    // writablePaths 的 "." 解析为 workspace（/ws）；workspace 不存在时无 .git 等保护挂载。
    // --bind-try / --ro-bind-try：配置路径不存在时忽略，而不是让整条命令失败。
    expect(args).toEqual([
      "--new-session",
      "--die-with-parent",
      "--unshare-user",
      "--unshare-pid",
      ...identityArgs(),
      "--bind-try",
      "/ws",
      "/ws",
      "--bind-try",
      "/tmp",
      "/tmp",
      "--unshare-net",
      "--ro-bind-try",
      join("/ws", ".pi"),
      join("/ws", ".pi"),
      "--ro-bind-try",
      join("/ws", ".agent"),
      join("/ws", ".agent"),
    ]);
  });

  it("runs the sandbox as the invoking uid/gid instead of ns root", async () => {
    const args = await buildBwrapArgs(base, "/ws");
    const uid = process.getuid?.();
    const gid = process.getgid?.();

    // network limited 模式下 holder 的 userns 把 pi 的 uid 映射成 0，不显式指定时
    // 沙箱内 id/stat 会自称 root（落盘属主仍正确）；缺 uid/gid 的环境不应拼出半截参数。
    if (uid === undefined || gid === undefined) {
      expect(args).not.toContain("--uid");
      expect(args).not.toContain("--gid");
      return;
    }
    const index = args.indexOf("--uid");
    expect(index).toBeGreaterThan(-1);
    expect(args.slice(index, index + 4)).toEqual(["--uid", String(uid), "--gid", String(gid)]);
  });

  it("passes --seccomp 3 when denyUnixSockets is enabled", async () => {
    const args = await buildBwrapArgs({ ...base, denyUnixSockets: true }, "/ws");
    expect(args).toContain("--seccomp");
    expect(args.slice(-2)).toEqual(["--seccomp", "3"]);

    const disabled = await buildBwrapArgs(base, "/ws");
    expect(disabled).not.toContain("--seccomp");
  });

  it("keeps extra writable paths as-is", async () => {
    const args = await buildBwrapArgs({ ...base, extraWritablePaths: ["/data/x"] }, "/ws");

    // 顺序：writable binds → extra binds → unshare-net
    const bindsEnd = args.indexOf("--unshare-net");
    expect(args.slice(0, bindsEnd)).toEqual([
      "--new-session",
      "--die-with-parent",
      "--unshare-user",
      "--unshare-pid",
      ...identityArgs(),
      "--bind-try",
      "/ws",
      "/ws",
      "--bind-try",
      "/tmp",
      "/tmp",
      "--bind-try",
      "/data/x",
      "/data/x",
    ]);
  });

  it("readonly ignores extra writable paths end to end", async () => {
    const resolved = resolveBwrap({
      fs: {
        mode: "readonly",
        writablePaths: [".", "/tmp"],
        extraWritablePaths: ["/data/x"],
        denyPaths: [],
      },
      network: { mode: "block", allowlist: [] },
      extraArgs: [],
      denyUnixSockets: false,
    });
    const args = await buildBwrapArgs(resolved, "/ws");

    expect(args).not.toContain("/data/x");
  });

  it("deny paths: trailing slash means dir, otherwise file", async () => {
    const args = await buildBwrapArgs(
      { ...base, denyPaths: ["/etc/secret/", "/home/user/.git-credentials"] },
      "/ws",
    );

    // 目录条目 → --tmpfs 挂空；文件条目 → --ro-bind-try /dev/null 覆盖
    const tmpfsTargets = args
      .flatMap((value, index) => (value === "--tmpfs" ? args[index + 1] : []))
      .filter((path): path is string => path !== undefined);
    expect(tmpfsTargets).toEqual(["/etc/secret/"]);

    const devNullTargets = args
      .flatMap((value, index) =>
        value === "--ro-bind-try" && args[index + 1] === "/dev/null" ? args[index + 2] : [],
      )
      .filter((path): path is string => path !== undefined);
    expect(devNullTargets).toEqual(["/home/user/.git-credentials"]);
  });

  it("resolves symlink components in writable paths to their real path", async ({ tempDirs }) => {
    // bwrap 创建挂载点时不跟随 symlink：含 symlink 组件的路径必须先解析成真实路径
    const root = tempDirs.createSync("cc-bwrap-link-");
    mkdirSync(join(root, "real-target", "data"), { recursive: true });
    symlinkSync(join(root, "real-target"), join(root, "link"));

    const args = await buildBwrapArgs(
      { ...base, extraWritablePaths: [join(root, "link", "data/")] },
      "/ws",
    );

    const real = join(root, "real-target", "data");
    expect(args).toEqual(expect.arrayContaining(["--bind-try", real, real]));
    expect(args.filter((arg) => arg.includes("/link/"))).toEqual([]);
  });

  it("resolves symlink components in deny paths to their real path", async ({ tempDirs }) => {
    const root = tempDirs.createSync("cc-bwrap-deny-link-");
    mkdirSync(join(root, "real-target", "secret"), { recursive: true });
    symlinkSync(join(root, "real-target"), join(root, "link"));

    const args = await buildBwrapArgs(
      { ...base, denyPaths: [`${join(root, "link", "secret")}/`] },
      "/ws",
    );

    const tmpfsTargets = args
      .flatMap((value, index) => (value === "--tmpfs" ? args[index + 1] : []))
      .filter((path): path is string => path !== undefined);
    expect(tmpfsTargets).toEqual([join(root, "real-target", "secret")]);
  });

  it("protects workspace-internal dot dirs instead of the exec cwd's", async ({ tempDirs }) => {
    const workspace = tempDirs.createSync("cc-bwrap-args-");
    mkdirSync(join(workspace, ".git"));
    const args = await buildBwrapArgs(base, workspace);

    // 只保护 workspace 下的 dot dirs；exec cwd（/outside）不在保护列表
    const roBindTargets = args.flatMap((value, index) =>
      value === "--ro-bind-try" ? args[index + 1] : [],
    );
    expect(roBindTargets).toEqual([
      join(workspace, ".pi"),
      join(workspace, ".agent"),
      join(workspace, ".git"),
    ]);
  });

  it("fs allow-all：整根可写、不做保护绑定", async ({ tempDirs }) => {
    const workspace = tempDirs.createSync("cc-bwrap-allowall-");
    mkdirSync(join(workspace, ".git"));
    const args = await buildBwrapArgs(
      { ...base, fs: "allow-all", writablePaths: ["/"] },
      workspace,
    );

    expect(args).toEqual(expect.arrayContaining(["--bind-try", "/", "/"]));
    const roBindTargets = args.flatMap((value, index) =>
      value === "--ro-bind-try" ? args[index + 1] : [],
    );
    expect(roBindTargets).toEqual([]);
  });

  it("protects only the root .git when the workspace is a git repo", async ({ tempDirs }) => {
    const workspace = tempDirs.createSync("cc-bwrap-git-");
    mkdirSync(join(workspace, ".git"));
    mkdirSync(join(workspace, "sub", ".git"), { recursive: true });
    const args = await buildBwrapArgs(base, workspace);

    // 根 .git 存在：不递归扫描，嵌套仓库不在保护列表
    const gitTargets = args
      .flatMap((value, index) => (value === "--ro-bind-try" ? args[index + 1] : []))
      .filter((path) => path.endsWith(".git"));
    expect(gitTargets).toEqual([join(workspace, ".git")]);
  });

  it("scans for nested .git when the workspace root is not a git repo", async ({ tempDirs }) => {
    const workspace = tempDirs.createSync("cc-bwrap-nested-");
    mkdirSync(join(workspace, "sub", ".git"), { recursive: true });
    const args = await buildBwrapArgs(base, workspace);

    const gitTargets = args
      .flatMap((value, index) => (value === "--ro-bind-try" ? args[index + 1] : []))
      .filter((path) => path.endsWith(".git"));
    expect(gitTargets).toEqual([join(workspace, "sub", ".git")]);
  });
});

describe("findGitDirs", () => {
  it("collects nested .git directories", async ({ tempDirs }) => {
    const root = tempDirs.createSync("cc-gitdirs-");
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "packages", "a", ".git"), { recursive: true });
    mkdirSync(join(root, "packages", "b", ".git"), { recursive: true });

    const dirs = await findGitDirs(root);
    expect(dirs.toSorted()).toEqual(
      [
        join(root, ".git"),
        join(root, "packages", "a", ".git"),
        join(root, "packages", "b", ".git"),
      ].toSorted(),
    );
  });

  it("skips package directories", async ({ tempDirs }) => {
    const root = tempDirs.createSync("cc-gitdirs-skip-");
    mkdirSync(join(root, "node_modules", "pkg", ".git"), { recursive: true });
    mkdirSync(join(root, ".venv", "proj", ".git"), { recursive: true });
    mkdirSync(join(root, "real", ".git"), { recursive: true });

    expect(await findGitDirs(root)).toEqual([join(root, "real", ".git")]);
  });

  it("does not follow symlinked directories", async ({ tempDirs }) => {
    const root = tempDirs.createSync("cc-gitdirs-link-");
    mkdirSync(join(root, "real", ".git"), { recursive: true });
    symlinkSync(join(root, "real"), join(root, "loop"));

    expect(await findGitDirs(root)).toEqual([join(root, "real", ".git")]);
  });
});
