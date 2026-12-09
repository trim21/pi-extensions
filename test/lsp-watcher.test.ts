/**
 * 工作区文件监听器测试（watcher.ts）：
 * - created / changed / deleted 三类映射
 * - 新建子目录内文件可见、目录删除上报 isDirectory
 * - 目录创建后立即写入、整树移入后的嵌套变更不丢事件
 * - 去抖合并成单批、忽略规则、超限截断只提示一次
 * - stop() 后不再回调
 */
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type FileChange, type WatchOptions, watchWorkspace } from "../src/lib/lsp/watcher.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 轮询等待条件成立。parcel 的 inotify 后端分块投递、CI 负载下块间隔可达数百毫秒，
 * 固定 sleep 会让迟到的块落在 stop() 之后被丢掉（历史 flaky 来源）。
 * 超时抛错：静默返回会把「事件根本没到」伪装成下一条断言的值不符。
 */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(20);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

const itLinux = process.platform === "linux" ? it : it.skip;

/** 从 /proc/self/fdinfo 收集所有 inotify watch 的 inode（内核 fdinfo 以十六进制打印）。 */
async function inotifyWatchedInodes(): Promise<Set<number>> {
  const inodes = new Set<number>();
  let entries: string[];
  try {
    entries = await readdir("/proc/self/fdinfo");
  } catch {
    return inodes;
  }
  for (const entry of entries) {
    let content: string;
    try {
      content = await readFile(join("/proc/self/fdinfo", entry), "utf8");
    } catch {
      continue;
    }
    for (const match of content.matchAll(/ino:([0-9a-f]+)/g)) {
      inodes.add(Number.parseInt(match[1], 16));
    }
  }
  return inodes;
}

async function collect(dir: string, options?: WatchOptions) {
  const batches: FileChange[][] = [];
  const watcher = await watchWorkspace(
    dir,
    (batch) => {
      batches.push(batch);
    },
    options,
  );
  return { watcher, batches };
}

describe("workspace watcher", () => {
  it("映射 created / changed / deleted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const file = join(dir, "a.txt");
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    try {
      await writeFile(file, "x");
      await waitFor(() => batches.flat().some((c) => c.path === file && c.type === "created"));
      await writeFile(file, "y");
      await waitFor(() => batches.flat().some((c) => c.path === file && c.type === "changed"));
      await unlink(file);
      await waitFor(() => batches.flat().some((c) => c.path === file && c.type === "deleted"));
      await watcher.stop();
      const all = batches.flat();
      expect(all).toContainEqual({ path: file, type: "created", isDirectory: false });
      expect(all).toContainEqual({ path: file, type: "changed", isDirectory: false });
      expect(all).toContainEqual({ path: file, type: "deleted", isDirectory: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("新建子目录内的文件事件可见", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    try {
      const sub = join(dir, "sub");
      const file = join(sub, "b.txt");
      await mkdir(sub);
      // 不等待 watch 挂载：目录创建后的补扫负责补齐这段时间写入的文件
      await writeFile(file, "x");
      await waitFor(() => batches.flat().some((c) => c.path === file));
      await watcher.stop();
      expect(batches.flat()).toContainEqual({ path: file, type: "created", isDirectory: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("目录创建后立即写入的文件不会丢事件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    const names = Array.from({ length: 10 }, (_, i) => `fresh-${i}`);
    const files = names.map((name) => join(dir, name, "x.txt"));
    try {
      // 连写 10 组 mkdir + writeFile，放大 parcel 建立 watch 前进写入的窗口
      for (const name of names) {
        await mkdir(join(dir, name));
        await writeFile(join(dir, name, "x.txt"), "x");
      }
      await waitFor(() => files.every((file) => batches.flat().some((c) => c.path === file)));
      await watcher.stop();
      for (const file of files) {
        expect(batches.flat().some((c) => c.path === file)).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("整树移入后补投已有文件，且嵌套目录的后续变更可见", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const source = await mkdtemp(join(tmpdir(), "lsp-watcher-src-"));
    const tree = join(dir, "tree");
    const oldFile = join(tree, "nested", "old.txt");
    const newFile = join(tree, "nested", "new.txt");
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    try {
      await mkdir(join(source, "tree", "nested"), { recursive: true });
      await writeFile(join(source, "tree", "nested", "old.txt"), "x");
      await rename(join(source, "tree"), tree);
      await waitFor(() => batches.flat().some((c) => c.path === oldFile));
      expect(batches.flat().some((c) => c.path === oldFile)).toBe(true);

      // parcel 只给移入的顶层目录建 watch，嵌套目录靠补挂的子订阅
      await writeFile(newFile, "y");
      await waitFor(() => batches.flat().some((c) => c.path === newFile));
      expect(batches.flat().some((c) => c.path === newFile)).toBe(true);

      // 子订阅根被删除后父监听器仍然工作
      await rm(tree, { recursive: true });
      const afterDelete = join(dir, "after.txt");
      await writeFile(afterDelete, "z");
      await waitFor(() => batches.flat().some((c) => c.path === afterDelete));
      await watcher.stop();
      expect(batches.flat().some((c) => c.path === afterDelete)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  });

  it("整树移入时忽略目录中的文件不投递", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const source = await mkdtemp(join(tmpdir(), "lsp-watcher-src-"));
    const tree = join(dir, "tree");
    const keptFile = join(tree, "src", "a.ts");
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    try {
      await mkdir(join(source, "tree", "node_modules", "pkg"), { recursive: true });
      await mkdir(join(source, "tree", "src"), { recursive: true });
      await writeFile(join(source, "tree", "node_modules", "pkg", "a.js"), "x");
      await writeFile(join(source, "tree", "src", "a.ts"), "x");
      await rename(join(source, "tree"), tree);
      await waitFor(() => batches.flat().some((c) => c.path === keptFile));
      await watcher.stop();
      expect(batches.flat().some((c) => c.path === keptFile)).toBe(true);
      expect(batches.flat().filter((c) => c.path.includes("node_modules"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  });

  it("watcher 见过的目录被删除时上报 isDirectory: true", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    try {
      const sub = join(dir, "subdir");
      await mkdir(sub);
      // 目录创建事件先被 watcher 处理（记入 seenDirectories、挂上 watch），删除才会报 isDirectory
      await sleep(150);
      await rm(sub, { recursive: true });
      await waitFor(() => batches.flat().some((c) => c.path === sub && c.type === "deleted"));
      await watcher.stop();
      expect(batches.flat()).toContainEqual({ path: sub, type: "deleted", isDirectory: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("去抖合并成单批", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    // 窗口要盖住分块投递的块间隔（本地实测 ~5ms / ~55ms，CI 上更慢）；写入也要并发，
    // 否则串行 await 会把 5 次写入拖过窗口边界，同一批洪峰分裂成两批。
    const { watcher, batches } = await collect(dir, { debounceMs: 1_000, flushMs: 3_000 });
    try {
      await Promise.all(
        Array.from({ length: 5 }, (_, i) => writeFile(join(dir, `f${i}.txt`), "x")),
      );
      await waitFor(() => new Set(batches.flat().map((c) => c.path)).size === 5);
      await watcher.stop();
      // fs.watch 对一次写入可能产生重复事件，断言合并为单批且全部路径出现
      const paths = new Set(batches.flat().map((c) => c.path));
      expect(paths.size).toBe(5);
      expect(batches.length).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 10_000);

  it("node_modules / .git 被忽略", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    try {
      await mkdir(join(dir, "node_modules"), { recursive: true });
      await mkdir(join(dir, ".git"), { recursive: true });
      await writeFile(join(dir, "node_modules", "x.js"), "x");
      await writeFile(join(dir, ".git", "HEAD"), "ref");
      await writeFile(join(dir, "normal.txt"), "x");
      // 等非忽略路径的事件到齐，忽略目录的事件（若有）此时也已投递过
      await waitFor(() => batches.flat().some((c) => c.path === join(dir, "normal.txt")));
      await watcher.stop();
      const all = batches.flat();
      expect(all.filter((c) => c.path.includes("node_modules"))).toHaveLength(0);
      expect(all.filter((c) => c.path.includes(".git"))).toHaveLength(0);
      expect(all).toContainEqual({
        path: join(dir, "normal.txt"),
        type: "created",
        isDirectory: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("追加 ignore glob 生效", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, {
      debounceMs: 50,
      flushMs: 200,
      ignore: ["**/*.log"],
    });
    try {
      await writeFile(join(dir, "a.log"), "x");
      await writeFile(join(dir, "b.txt"), "x");
      await waitFor(() => batches.flat().some((c) => c.path === join(dir, "b.txt")));
      await watcher.stop();
      const all = batches.flat();
      expect(all.filter((c) => c.path.endsWith("a.log"))).toHaveLength(0);
      expect(all).toContainEqual({ path: join(dir, "b.txt"), type: "created", isDirectory: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("忽略目录在监听期间新建子树不产生事件，监听器保持运行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    try {
      // 模拟 git / venv 在监听期间写入忽略目录（含新建子目录与文件）
      await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
      await mkdir(join(dir, ".git"), { recursive: true });
      await sleep(150);
      await writeFile(join(dir, "node_modules", "pkg", "x.js"), "x");
      await writeFile(join(dir, ".git", "index.lock"), "x");
      await sleep(250);
      // 非 ignored 路径事件照常投递，证明监听器仍在工作
      await writeFile(join(dir, "normal.txt"), "x");
      await waitFor(() => batches.flat().some((c) => c.path === join(dir, "normal.txt")));
      await watcher.stop();
      const all = batches.flat();
      expect(all.filter((c) => c.path.includes("node_modules"))).toHaveLength(0);
      expect(all.filter((c) => c.path.includes(".git"))).toHaveLength(0);
      expect(all).toContainEqual({
        path: join(dir, "normal.txt"),
        type: "created",
        isDirectory: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("追加目录形态 ignore 在内核层生效（新建嵌套子树无事件）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, {
      debounceMs: 50,
      flushMs: 200,
      ignore: ["extra/**"],
    });
    try {
      await mkdir(join(dir, "extra", "inner"), { recursive: true });
      await sleep(150);
      await writeFile(join(dir, "extra", "inner", "f.txt"), "x");
      await writeFile(join(dir, "keep.txt"), "x");
      await waitFor(() => batches.flat().some((c) => c.path === join(dir, "keep.txt")));
      await watcher.stop();
      const all = batches.flat();
      expect(all.filter((c) => c.path.includes("extra"))).toHaveLength(0);
      expect(all).toContainEqual({
        path: join(dir, "keep.txt"),
        type: "created",
        isDirectory: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("ignoreDirs 绝对路径目录在内核层生效（新建嵌套子树无事件）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const ignored = join(dir, "gitignored");
    const { watcher, batches } = await collect(dir, {
      debounceMs: 50,
      flushMs: 200,
      ignoreDirs: [ignored],
    });
    try {
      await mkdir(join(ignored, "inner"), { recursive: true });
      await sleep(150);
      await writeFile(join(ignored, "inner", "f.txt"), "x");
      await writeFile(join(dir, "keep.txt"), "x");
      await waitFor(() => batches.flat().some((c) => c.path === join(dir, "keep.txt")));
      await watcher.stop();
      const all = batches.flat();
      expect(all.filter((c) => c.path.includes("gitignored"))).toHaveLength(0);
      expect(all).toContainEqual({
        path: join(dir, "keep.txt"),
        type: "created",
        isDirectory: false,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  itLinux(
    "忽略目录不创建内核 watch（inotify fdinfo inode 断言）",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
      const ignoredDir = join(dir, "node_modules");
      const ignoredFile = join(ignoredDir, "a.js");
      const keepDir = join(dir, "keep");
      const keepFile = join(keepDir, "a.txt");
      await mkdir(ignoredDir, { recursive: true });
      await mkdir(keepDir, { recursive: true });
      await writeFile(ignoredFile, "x");
      await writeFile(keepFile, "x");
      const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
      try {
        const inoOf = async (path: string) => (await lstat(path)).ino;
        const keepIno = await inoOf(keepDir);
        // 递归挂载 watch 是异步的：轮询等 keep 目录的 watch 就位（固定 sleep 在慢机器上不够）
        await waitFor(async () => (await inotifyWatchedInodes()).has(keepIno));
        const watched = await inotifyWatchedInodes();
        expect(watched.has(await inoOf(ignoredFile))).toBe(false);
        expect(watched.has(await inoOf(ignoredDir))).toBe(false);
        // sanity：非 ignored 子目录确有内核 watch，证明断言管道有效
        expect(watched.has(keepIno)).toBe(true);
        expect(batches.flat()).toHaveLength(0);
      } finally {
        await watcher.stop();
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000,
  );

  it("超限截断只提示一次", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    let truncated = 0;
    const { watcher, batches } = await collect(dir, {
      // 同「去抖合并成单批」：窗口要盖住分块投递的块间隔、写入并发、等待而非
      // 固定 sleep——否则同一批洪峰分裂成多个批次，截断次数也就不可预期。
      debounceMs: 1_000,
      flushMs: 3_000,
      maxBatch: 3,
      onTruncated: () => {
        truncated += 1;
      },
    });
    try {
      await Promise.all(
        Array.from({ length: 10 }, (_, i) => writeFile(join(dir, `f${i}.txt`), "x")),
      );
      await waitFor(() => truncated > 0, 8_000);
      await watcher.stop();
      expect(truncated).toBe(1);
      expect(batches.flat()).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("常见缓存 / 工具产物目录被忽略，out / bin / obj 不忽略", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, { debounceMs: 50, flushMs: 200 });
    // out / bin / obj 可能是源码或构建输入目录，默认不排除
    const ignored = [
      "__pycache__",
      ".mypy_cache",
      ".pytest_cache",
      ".ruff_cache",
      ".cache",
      ".next",
      ".turbo",
      ".gradle",
      ".tox",
      ".nox",
      ".idea",
    ];
    const kept = ["out", "bin", "obj"];
    try {
      for (const name of [...ignored, ...kept]) {
        await mkdir(join(dir, name), { recursive: true });
        await writeFile(join(dir, name, "x.txt"), "x");
      }
      // 等待非忽略目录的事件到齐，确保忽略目录的事件（若有）也已经投递过
      await waitFor(() =>
        kept.every((name) => batches.flat().some((c) => c.path === join(dir, name, "x.txt"))),
      );
      await watcher.stop();
      const all = batches.flat();
      for (const name of ignored) {
        expect(all.filter((c) => c.path.includes(join(dir, name)))).toHaveLength(0);
      }
      for (const name of kept) {
        // parcel 的 create 与首次写入可能合并成 update，只断言路径可见
        expect(all.some((c) => c.path === join(dir, name, "x.txt"))).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stop 后不再回调", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lsp-watcher-"));
    const { watcher, batches } = await collect(dir, { debounceMs: 30, flushMs: 100 });
    try {
      await writeFile(join(dir, "a.txt"), "x");
      await waitFor(() => batches.flat().length > 0);
      await watcher.stop();
      const count = batches.flat().length;
      await writeFile(join(dir, "b.txt"), "y");
      await sleep(150);
      expect(batches.flat().length).toBe(count);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
