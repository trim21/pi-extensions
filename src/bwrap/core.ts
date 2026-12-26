import { type Dirent, existsSync, readFileSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import process from "node:process";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

import { compileSchemaParser } from "../lib/parse-with-schema.js";
import { expandHome } from "../lib/path.js";
import { stringEnum } from "../lib/string-enum.js";
import { type ApprovalRule } from "./approval-rules.js";
import { validateAllowlist } from "./mihomo-config.js";
import { type NetworkStack, resolveDnsServers, startNetworkStack } from "./network-stack.js";

const PROTECTED_DIRS = [".pi", ".agent"];

/** 文件系统策略：只读 / 工作区可写 / 完全放开。与网络策略正交，可任意组合。 */
export const FS_MODES = ["readonly", "workspace-write", "allow-all"] as const;

export type FsMode = (typeof FS_MODES)[number];

/** 网络策略：断网 / 仅白名单过滤 / 完全放开。与文件系统策略正交，可任意组合。 */
export const NETWORK_MODES = ["block", "limited", "allow-all"] as const;

export type NetworkMode = (typeof NETWORK_MODES)[number];

// 模式集合按 string 装：外部输入（CLI 参数）是 string，用它收窄成字面量联合。
const FS_MODE_SET: ReadonlySet<string> = new Set(FS_MODES);
const NETWORK_MODE_SET: ReadonlySet<string> = new Set(NETWORK_MODES);

export function isFsMode(value: unknown): value is FsMode {
  return typeof value === "string" && FS_MODE_SET.has(value);
}

export function isNetworkMode(value: unknown): value is NetworkMode {
  return typeof value === "string" && NETWORK_MODE_SET.has(value);
}

const fsConfigProperties = {
  mode: stringEnum(FS_MODES),
  writablePaths: Type.Array(Type.String()),
  extraWritablePaths: Type.Array(Type.String()),
  denyPaths: Type.Array(
    Type.String({
      description:
        "沙箱内隐藏的路径：以 / 结尾为目录（挂空 tmpfs），否则为文件（--ro-bind-try /dev/null）",
    }),
  ),
};

const networkConfigProperties = {
  mode: stringEnum(NETWORK_MODES),
  allowlist: Type.Array(
    Type.String({
      description:
        'limited 模式允许直连的域名 / IP / CIDR，可带 :port；域名默认精确匹配，加 "*." 前缀表示其全部子域名（任意深度，不含该域名本身），如 "*.example.com"',
    }),
  ),
  mihomoPath: Type.Optional(Type.String()),
  slirp4netnsPath: Type.Optional(Type.String()),
};

const approvalRuleSchema = Type.Object(
  {
    action: stringEnum(["allow", "deny"] as const),
    pattern: Type.String({ description: '命令模式，如 "git push *"、"npm install *"' }),
  },
  { additionalProperties: true },
);

const bwrapConfigProperties = {
  fs: Type.Object(fsConfigProperties, { additionalProperties: true }),
  network: Type.Object(networkConfigProperties, { additionalProperties: true }),
  bwrapPath: Type.Optional(Type.String()),
  extraArgs: Type.Array(Type.String()),
  approvalRules: Type.Optional(Type.Array(approvalRuleSchema)),
  denyUnixSockets: Type.Boolean(),
};

// 配置文件容忍未知字段：schema 之外的字段（如新版本扩展新增的配置）会被忽略，
// 避免整个 bwrap 配置因单个未知字段失效；已声明字段仍做类型/取值校验。
const bwrapConfigSchema = Type.Object(bwrapConfigProperties, {
  additionalProperties: true,
});

/** 配置文件形状：顶层与 fs / network 两级字段都可缺省，逐层回落默认值。 */
export const bwrapConfigFileSchema = Type.Object(
  {
    fs: Type.Optional(
      Type.Partial(Type.Object(fsConfigProperties, { additionalProperties: true })),
    ),
    network: Type.Optional(
      Type.Partial(Type.Object(networkConfigProperties, { additionalProperties: true })),
    ),
    bwrapPath: Type.Optional(Type.String()),
    extraArgs: Type.Optional(Type.Array(Type.String())),
    approvalRules: Type.Optional(Type.Array(approvalRuleSchema)),
    denyUnixSockets: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: true },
);

export type BwrapConfig = Static<typeof bwrapConfigSchema>;
export type BwrapConfigFile = Static<typeof bwrapConfigFileSchema>;

const parseBwrapConfig = compileSchemaParser(bwrapConfigSchema);
export const parseBwrapConfigFileValue = compileSchemaParser(bwrapConfigFileSchema);

export interface ResolvedBwrap {
  fs: FsMode;
  network: NetworkMode;
  /** 是否需要 bwrap 包裹：fs 或 network 任一需要沙箱强制；两者都 allow-all 时直接执行。 */
  bwrapEnabled: boolean;
  bwrapPath?: string;
  writablePaths: string[];
  extraWritablePaths: string[];
  /** 沙箱内隐藏的路径：以 / 结尾为目录（挂空 tmpfs），否则为文件（--ro-bind-try /dev/null）。 */
  denyPaths: string[];
  extraArgs: string[];
  /** network limited 模式允许直连的域名 / IP / IP:port 白名单（空 = 全部拒绝）。 */
  networkAllowlist: string[];
  mihomoPath?: string;
  slirp4netnsPath?: string;
  /** 全权限执行的自动审批规则（allow/deny 命令模式）。 */
  approvalRules: ApprovalRule[];
  /** 启用 seccomp 过滤器拒绝沙箱内创建 AF_UNIX socket 与 io_uring（默认 false）。 */
  denyUnixSockets: boolean;
}

const DEFAULT_CONFIG: BwrapConfig = {
  fs: {
    mode: "workspace-write",
    writablePaths: [".", "/tmp"],
    extraWritablePaths: [],
    denyPaths: [],
  },
  network: {
    mode: "block",
    allowlist: [],
  },
  extraArgs: [],
  denyUnixSockets: false,
};

export function resolveBwrap(config: BwrapConfig): ResolvedBwrap {
  return {
    fs: config.fs.mode,
    network: config.network.mode,
    bwrapEnabled: config.fs.mode !== "allow-all" || config.network.mode !== "allow-all",
    bwrapPath: config.bwrapPath,
    // readonly 无条件清空全部可写路径（含 extraWritablePaths）；
    // allow-all 在沙箱内把整棵根挂成可写，保护绑定（.pi/.agent/.git）随之取消。
    writablePaths:
      config.fs.mode === "readonly"
        ? []
        : config.fs.mode === "allow-all"
          ? ["/"]
          : config.fs.writablePaths,
    extraWritablePaths: config.fs.mode === "readonly" ? [] : config.fs.extraWritablePaths,
    denyPaths: config.fs.denyPaths,
    extraArgs: config.extraArgs,
    networkAllowlist: config.network.allowlist,
    mihomoPath: config.network.mihomoPath,
    slirp4netnsPath: config.network.slirp4netnsPath,
    approvalRules: config.approvalRules ?? [],
    denyUnixSockets: config.denyUnixSockets,
  };
}

/**
 * 把配置文件形状（可缺省、容忍未知字段）补全成完整 BwrapConfig：合并默认值后走
 * 同一套 schema 校验。与 loadBwrapConfig 的文件路径共用同一条补全语义，供
 * frontmatter 等非文件来源的配置使用（配置的加载/构造与沙箱创建解耦）。
 */
export function completeBwrapConfig(file: BwrapConfigFile): BwrapConfig {
  const config = parseBwrapConfig(deepMerge(DEFAULT_CONFIG, file));
  validateAllowlist(config.network.allowlist);
  return config;
}

function deepMerge(base: BwrapConfig, overrides: BwrapConfigFile): BwrapConfig {
  return {
    fs: {
      mode: overrides.fs?.mode ?? base.fs.mode,
      writablePaths: overrides.fs?.writablePaths ?? base.fs.writablePaths,
      extraWritablePaths: [
        ...base.fs.extraWritablePaths,
        ...(overrides.fs?.extraWritablePaths ?? []),
      ],
      denyPaths: overrides.fs?.denyPaths ?? base.fs.denyPaths,
    },
    network: {
      mode: overrides.network?.mode ?? base.network.mode,
      allowlist: overrides.network?.allowlist ?? base.network.allowlist,
      mihomoPath: overrides.network?.mihomoPath ?? base.network.mihomoPath,
      slirp4netnsPath: overrides.network?.slirp4netnsPath ?? base.network.slirp4netnsPath,
    },
    bwrapPath: overrides.bwrapPath ?? base.bwrapPath,
    extraArgs: overrides.extraArgs ?? base.extraArgs,
    approvalRules: [...(base.approvalRules ?? []), ...(overrides.approvalRules ?? [])],
    denyUnixSockets: overrides.denyUnixSockets ?? base.denyUnixSockets,
  };
}

function parseBwrapConfigFile(path: string): BwrapConfigFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Invalid bwrap configuration at ${path}: ${String(error)}`, { cause: error });
  }
  try {
    const parsed = parseBwrapConfigFileValue(raw);
    validateAllowlist(parsed.network?.allowlist ?? []);
    return parsed;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid bwrap configuration at ${path}: ${detail}`, { cause: error });
  }
}

export interface BwrapConfigPaths {
  global: string;
  project: string;
}

export function getBwrapConfigPaths(cwd: string): BwrapConfigPaths {
  return {
    global: join(getAgentDir(), "sandbox.json"),
    project: join(cwd, ".pi", "sandbox.json"),
  };
}

export function loadBwrapConfig(cwd: string, paths = getBwrapConfigPaths(cwd)): BwrapConfig {
  let config = DEFAULT_CONFIG;
  // 去重：调用方用同一路径表达「只读这一个文件」时不做二次合并
  // （否则 extraWritablePaths / approvalRules 会被重复拼接）
  for (const path of new Set([paths.global, paths.project])) {
    if (!existsSync(path)) {
      continue;
    }
    config = deepMerge(config, parseBwrapConfigFile(path));
  }
  return parseBwrapConfig(config);
}

export function resolveBwrapPath(path: string, cwd: string): string {
  const expanded = expandHome(path);
  return expanded === "." ? cwd : expanded;
}

function findDefaultBwrap(): string {
  const pathEnv = process.env.PATH ?? "";
  for (const directory of pathEnv.split(delimiter)) {
    const candidate = join(directory, "bwrap");
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  for (const candidate of [
    "/usr/bin/bwrap",
    "/usr/local/bin/bwrap",
    "/run/current-system/sw/bin/bwrap",
  ]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "bwrap (bubblewrap) not found in PATH. Install it:\n" +
      "  apt install bubblewrap (Debian/Ubuntu)\n" +
      "  pacman -S bubblewrap (Arch)\n" +
      "  dnf install bubblewrap (Fedora)",
  );
}

export function findBwrap(override?: string): string {
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`bwrap not found at configured path: ${override}`);
    }
    return override;
  }
  return findDefaultBwrap();
}

function findCommandInPath(name: string, hint: string): string {
  const pathEnv = process.env.PATH ?? "";
  for (const directory of pathEnv.split(delimiter)) {
    const candidate = join(directory, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(hint);
}

export function findMihomo(override?: string): string {
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`mihomo not found at configured path: ${override}`);
    }
    return override;
  }
  return findCommandInPath(
    "mihomo",
    "mihomo not found in PATH. Install it from https://github.com/MetaCubeX/mihomo",
  );
}

export function findSlirp4netns(override?: string): string {
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`slirp4netns not found at configured path: ${override}`);
    }
    return override;
  }
  return findCommandInPath(
    "slirp4netns",
    "slirp4netns not found in PATH. Install it from https://github.com/rootless-containers/slirp4netns",
  );
}

/** 扫描 .git 时跳过的目录：包/依赖/构建产物，嵌套 git 仓库几乎不会出现在这里。 */
const GIT_DIR_SCAN_SKIP = new Set([
  "node_modules",
  ".venv",
  "venv",
  ".venvs",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".next",
  ".cache",
  ".turbo",
  ".pytest_cache",
  ".mypy_cache",
  ".hg",
  ".svn",
]);

/** 最多收集的 .git 数量与扫描深度，防止异常大的工作区拖慢每条命令。 */
const MAX_GIT_DIRS = 64;
const MAX_GIT_SCAN_DEPTH = 24;

class ScanLimitError extends Error {}

/**
 * 递归扫描工作区，收集所有 `.git` 目录的绝对路径（monorepo / 嵌套仓库）。
 * 达到数量上限立即停止整棵遍历；跳过 symlink（防循环）与无法读取的目录。
 */
export async function findGitDirs(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_GIT_SCAN_DEPTH) {
      return;
    }
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_GIT_DIRS) {
        throw new ScanLimitError();
      }
      if (entry.name === ".git" && entry.isDirectory()) {
        found.push(join(dir, ".git"));
        continue;
      }
      if (!entry.isDirectory() || GIT_DIR_SCAN_SKIP.has(entry.name)) {
        continue;
      }
      await walk(join(dir, entry.name), depth + 1);
    }
  };
  try {
    await walk(root, 0);
  } catch (error) {
    if (!(error instanceof ScanLimitError)) {
      throw error;
    }
  }
  return found;
}

/**
 * bwrap 创建挂载点时不跟随目标路径中的 symlink 组件（防 symlink 逃逸），
 * 含绝对 symlink 的配置路径会以 "Can't mkdir parents ... No such file or directory" 失败。
 * 已存在的路径先解析成真实路径（沙箱内 ro-bind 的 / 下同样可见，symlink 语义不变）；
 * 不存在的路径保持原样，交给 --*-try 的跳过语义处理。
 */
async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

export async function buildBwrapArgs(resolved: ResolvedBwrap, cwd: string): Promise<string[]> {
  const args = ["--new-session", "--die-with-parent", "--unshare-user", "--unshare-pid"];
  // 沙箱进程以调用方（pi）的 uid/gid 运行，而不是 userns 里的 0。
  // network limited 模式下命令先经 nsenter 进入 holder 的 userns（unshare -r 把 pi 的 uid 映射成 0），
  // bwrap 默认继承该 uid 会让沙箱内 id/stat 自称 root、与宿主视角不一致；
  // 直接模式（无 holder）下这两个值本就等于 bwrap 的 real uid，等价于默认行为。
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid !== undefined && gid !== undefined) {
    args.push("--uid", String(uid), "--gid", String(gid));
  }
  // --*-bind-try：配置的路径不存在时忽略该项而不是让整条命令失败
  for (const path of resolved.writablePaths) {
    const absolutePath = await realpathOrSelf(resolveBwrapPath(path, cwd));
    args.push("--bind-try", absolutePath, absolutePath);
  }
  for (const path of resolved.extraWritablePaths) {
    const absolutePath = await realpathOrSelf(resolveBwrapPath(path, cwd));
    args.push("--bind-try", absolutePath, absolutePath);
  }
  // denyPaths：以 / 结尾的条目视为目录（挂空 tmpfs），否则视为文件（--ro-bind-try /dev/null 覆盖）
  for (const path of resolved.denyPaths) {
    const target = await realpathOrSelf(resolveBwrapPath(path, cwd));
    if (path.endsWith("/")) {
      args.push("--tmpfs", target);
    } else {
      args.push("--ro-bind-try", "/dev/null", target);
    }
  }
  if (resolved.network === "block") {
    args.push("--unshare-net");
  }
  // fs allow-all：整棵根可写，不做保护绑定（.pi/.agent/.git 的只读覆盖与「完整可写」矛盾）。
  if (resolved.fs !== "allow-all") {
    // --ro-bind-try：目录不存在（或已被删除）时自动忽略
    for (const name of PROTECTED_DIRS) {
      const absolutePath = await realpathOrSelf(join(cwd, name));
      args.push("--ro-bind-try", absolutePath, absolutePath);
    }
    // 工作区下所有 .git 一律只读：可写 bind 之上的覆盖绑定，防止命令篡改仓库元数据。
    // 根目录本身是 git 仓库时只保护根 .git（递归扫描有成本，绝大多数情况根即唯一仓库）；
    // 根不是 git 仓库时才递归扫描嵌套仓库（如 monorepo 子仓库）。
    const rootGit = await realpathOrSelf(join(cwd, ".git"));
    let gitDirs: string[];
    try {
      await stat(rootGit);
      gitDirs = [rootGit];
    } catch {
      gitDirs = await findGitDirs(cwd);
    }
    for (const gitDir of gitDirs) {
      const realGitDir = await realpathOrSelf(gitDir);
      args.push("--ro-bind-try", realGitDir, realGitDir);
    }
  }
  if (resolved.denyUnixSockets) {
    args.push("--seccomp", "3");
  }
  args.push(...resolved.extraArgs);
  return args;
}

/** 网络栈子进程输出转发通道，仅用于诊断（默认丢弃）。 */
export interface NetworkStackLog {
  holder?: (chunk: string) => void;
}

/** 为 network limited 模式创建网络栈；其余模式返回 undefined。每次命令现建现停。 */
export async function createNetworkStack(
  resolved: ResolvedBwrap,
  log?: NetworkStackLog,
): Promise<NetworkStack | undefined> {
  if (resolved.network !== "limited") {
    return undefined;
  }
  return startNetworkStack({
    allowlist: resolved.networkAllowlist,
    dnsServers: await resolveDnsServers(),
    mihomoPath: findMihomo(resolved.mihomoPath),
    slirp4netnsPath: findSlirp4netns(resolved.slirp4netnsPath),
    ...(log?.holder && { onHolderOutput: log.holder }),
  });
}
