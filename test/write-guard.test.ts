/**
 * Tests for the embedded workspace write guard (lib/write-guard.ts).
 *
 * - renderMutationPreview: the diff shown in the approval dialog, rendered from
 *   the content the caller is about to write. Asserted with inline snapshots so
 *   the exact rendered diff is visible in this file for review.
 * - guardWriteAccess: path gating (workspace /tmp auto-allow, approval dialog,
 *   headless rejection) and the post-approval staleness check.
 *
 * Paths are fixed (not mkdtemp) so the `--- a/...` patch headers stay stable
 * across runs and the snapshots remain reproducible.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createRequestPolicy, type RequestPolicy } from "../src/lib/request-policy.js";
import {
  type FileMutation,
  guardWriteAccess,
  renderMutationPreview,
} from "../src/lib/write-guard.js";

const SNAPSHOT_DIR = join(tmpdir(), "write-guard-inline-snapshot");
const TARGET = join(SNAPSHOT_DIR, "target.txt");
const MISSING = join(SNAPSHOT_DIR, "missing.txt");

/** Workspace used by the guard tests (separate from SNAPSHOT_DIR). */
let WS_DIR: string;
let INSIDE: string;
let OUTSIDE: string;
let TMP_FILE: string;
/** 每个用例一份策略实例（策略由调用方持有，不再是模块级单例）。 */
let policy: RequestPolicy;

beforeEach(async () => {
  policy = createRequestPolicy();
  await rm(SNAPSHOT_DIR, { recursive: true, force: true });
  await mkdir(SNAPSHOT_DIR, { recursive: true });

  WS_DIR = await mkdtemp(join(tmpdir(), "write-guard-ws-"));
  INSIDE = join(WS_DIR, "inside.txt");
  OUTSIDE = "/etc/write-guard-outside.txt";
  TMP_FILE = join(tmpdir(), "write-guard-tmp-file.txt");
  await writeFile(INSIDE, "in\n", "utf8");
});

afterAll(async () => {
  await rm(SNAPSHOT_DIR, { recursive: true, force: true });
  await rm(WS_DIR, { recursive: true, force: true });
  await rm(OUTSIDE, { force: true });
  await rm(TMP_FILE, { force: true });
});

/** 待审批的写入：读写盘与匹配都由调用方完成，写保护只拿这两份内容。 */
function mutation(contentOld: string, contentNew: string): FileMutation {
  return { contentOld, contentNew };
}

describe("renderMutationPreview", () => {
  it("write to a new file shows a full-addition patch", () => {
    const preview = renderMutationPreview(TARGET, mutation("", "one\ntwo\n"));

    expect(preview).toMatchInlineSnapshot(`
      "\`\`\`diff
      --- target.txt
      +++ target.txt
      @@ -0,0 +1,2 @@
      +one
      +two

      \`\`\`"
    `);
  });

  it("write over an existing file shows a replacement patch", () => {
    const preview = renderMutationPreview(TARGET, mutation("old\n", "new\n"));

    expect(preview).toMatchInlineSnapshot(`
      "\`\`\`diff
      --- target.txt
      +++ target.txt
      @@ -1,1 +1,1 @@
      -old
      +new

      \`\`\`"
    `);
  });

  it("matched edit produces a line-numbered patch", () => {
    const preview = renderMutationPreview(
      TARGET,
      mutation("one\ntwo\nthree\n", "one\nTWO\nthree\n"),
    );

    expect(preview).toMatchInlineSnapshot(`
      "\`\`\`diff
      --- target.txt
      +++ target.txt
      @@ -1,3 +1,3 @@
       one
      -two
      +TWO
       three

      \`\`\`"
    `);
  });

  it("replaceAll shows every occurrence changed", () => {
    const preview = renderMutationPreview(
      TARGET,
      mutation("alpha\nbeta\nalpha\n", "gamma\nbeta\ngamma\n"),
    );

    expect(preview).toMatchInlineSnapshot(`
      "\`\`\`diff
      --- target.txt
      +++ target.txt
      @@ -1,3 +1,3 @@
      -alpha
      +gamma
       beta
      -alpha
      +gamma

      \`\`\`"
    `);
  });

  // 渲染只看调用方给的这两份内容：磁盘上有什么、工具参数叫什么，都与预览无关。
  it("renders the patch from the given content, not from the disk", async () => {
    await writeFile(TARGET, "on disk\n", "utf8");

    const preview = renderMutationPreview(TARGET, mutation("before\n", "after\n"));

    expect(preview).toMatchInlineSnapshot(`
      "\`\`\`diff
      --- target.txt
      +++ target.txt
      @@ -1,1 +1,1 @@
      -before
      +after

      \`\`\`"
    `);
  });

  it("renders a full-addition patch when the old content is empty", () => {
    const preview = renderMutationPreview(MISSING, mutation("", "a\nb\n"));

    expect(preview).toMatchInlineSnapshot(`
      "\`\`\`diff
      --- missing.txt
      +++ missing.txt
      @@ -0,0 +1,2 @@
      +a
      +b

      \`\`\`"
    `);
  });

  it("multiline content becomes a multiline diff", () => {
    const preview = renderMutationPreview(TARGET, mutation("one\ntwo\n", "1\n2\n3\n"));

    expect(preview).toMatchInlineSnapshot(`
      "\`\`\`diff
      --- target.txt
      +++ target.txt
      @@ -1,2 +1,3 @@
      -one
      -two
      +1
      +2
      +3

      \`\`\`"
    `);
  });

  it("truncates very large diffs", () => {
    const content = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n") + "\n";

    const preview = renderMutationPreview(TARGET, mutation("", content));

    expect(preview).toContain("preview truncated to 100 lines");
    const lines = preview.split("\n");
    expect(lines.length).toBe(103); // 100 diff lines + truncation note + ``` fences
  });

  // 内容含 ``` 时三反引号围栏会被提前闭合，渲染错乱（上下文行前只有
  // 一个空格缩进，仍在 CommonMark 闭合围栏允许的缩进范围内）。
  it("uses a longer fence when the patch contains ``` lines", () => {
    const preview = renderMutationPreview(
      TARGET,
      mutation("```js\nold\n```\n", "```js\nnew\n```\n"),
    );

    expect(preview).toMatchInlineSnapshot(`
      "\`\`\`\`diff
      --- target.txt
      +++ target.txt
      @@ -1,3 +1,3 @@
       \`\`\`js
      -old
      +new
       \`\`\`

      \`\`\`\`"
    `);
  });
});

// ── guardWriteAccess ─────────────────────────────────────────────────────────

interface GuardCtx {
  cwd: string;
  hasUI: boolean;
  ui?: {
    select: (
      title: string,
      options: string[],
      opts?: { signal?: AbortSignal },
    ) => Promise<string | undefined>;
    input: (
      title: string,
      placeholder?: string,
      opts?: { signal?: AbortSignal },
    ) => Promise<string | undefined>;
  };
  abort?: () => void;
}

function ctxWith(over: Partial<GuardCtx>): GuardCtx {
  return { cwd: WS_DIR, hasUI: true, ...over };
}

function writeOptions(absolutePath: string) {
  return {
    toolName: "write",
    absolutePath,
    mutation: { contentOld: "", contentNew: "x" } satisfies FileMutation,
    policy,
  };
}

describe("guardWriteAccess", () => {
  it("auto-allows writes inside the workspace", async () => {
    await expect(guardWriteAccess(ctxWith({}), writeOptions(INSIDE))).resolves.toBeUndefined();
  });

  it("auto-allows writes to the workspace directory itself", async () => {
    await expect(guardWriteAccess(ctxWith({}), writeOptions(WS_DIR))).resolves.toBeUndefined();
  });

  // Windows 无 /tmp 白名单：临时目录也属于工作区外，见下方 Windows describe。
  it.skipIf(process.platform === "win32")("auto-allows writes under /tmp", async () => {
    await expect(guardWriteAccess(ctxWith({}), writeOptions(TMP_FILE))).resolves.toBeUndefined();
  });

  it("rejects outside writes without UI", async () => {
    await expect(
      guardWriteAccess(ctxWith({ hasUI: false }), writeOptions(OUTSIDE)),
    ).rejects.toThrow(/outside workspace/);
  });

  // 审批对话框语义只在非 Windows 平台存在：Windows 上工作区外一律拒绝，
  // 无审批路径（见下方 Windows describe），这些用例在 Windows CI 上跳过。
  it.skipIf(process.platform === "win32")(
    "approves outside writes when the user picks Approve once",
    async () => {
      const select = vi.fn(async () => "Approve once");
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), writeOptions(OUTSIDE)),
      ).resolves.toBeUndefined();
      expect(select).toHaveBeenCalledWith(
        expect.stringContaining("Model requests write access outside workspace"),
        expect.arrayContaining(["Approve once", "Block", "Block with reason"]),
        { signal: undefined },
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "blocks outside writes when the user picks Block",
    async () => {
      const select = vi.fn(async () => "Block");
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), writeOptions(OUTSIDE)),
      ).rejects.toThrow("user deny write: blocked");
    },
  );

  it.skipIf(process.platform === "win32")("blocks with a user-supplied reason", async () => {
    const select = vi.fn(async () => "Block with reason");
    const input = vi.fn(async () => "not allowed");
    await expect(
      guardWriteAccess(ctxWith({ ui: { select, input } }), writeOptions(OUTSIDE)),
    ).rejects.toThrow("user deny write: not allowed");
  });

  it.skipIf(process.platform === "win32")(
    "把调用方的中止信号透传给审批对话框（选择框与理由输入框）",
    async () => {
      const controller = new AbortController();
      const select = vi.fn(async () => "Block with reason");
      const input = vi.fn(async () => "not allowed");
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input } }), {
          ...writeOptions(OUTSIDE),
          signal: controller.signal,
        }),
      ).rejects.toThrow("user deny write: not allowed");
      type SelectCall = [string, string[], { signal?: AbortSignal }?];
      type InputCall = [string, string | undefined, { signal?: AbortSignal }?];
      const selectOptions = (select.mock.calls[0] as unknown as SelectCall)[2];
      const inputOptions = (input.mock.calls[0] as unknown as InputCall)[2];
      expect(selectOptions).toEqual({ signal: controller.signal });
      expect(inputOptions).toEqual({ signal: controller.signal });
    },
  );

  it.skipIf(process.platform === "win32")(
    "retries the dialog when the reason input is cancelled",
    async () => {
      const select = vi
        .fn(async () => "Block with reason")
        .mockResolvedValueOnce("Block with reason")
        .mockResolvedValueOnce("Block");
      const input = vi.fn(async () => undefined as string | undefined);
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input } }), writeOptions(OUTSIDE)),
      ).rejects.toThrow("user deny write: blocked");
      expect(select).toHaveBeenCalledTimes(2);
    },
  );

  it.skipIf(process.platform === "win32")(
    "aborts and blocks when the user cancels the dialog",
    async () => {
      const abort = vi.fn();
      const select = vi.fn(async () => undefined as string | undefined);
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() }, abort }), writeOptions(OUTSIDE)),
      ).rejects.toThrow("user deny write: cancelled");
      expect(abort).toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")(
    "confirm 模式第一层只给两选项，批准后不追问理由",
    async () => {
      const select = vi.fn(async () => "Approve once");
      const input = vi.fn();
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input } }), {
          ...writeOptions(OUTSIDE),
          approvalUi: "confirm",
        }),
      ).resolves.toBeUndefined();
      expect(select).toHaveBeenCalledWith(
        expect.stringContaining("Model requests write access outside workspace"),
        ["Approve once", "Block"],
        { signal: undefined },
      );
      expect(input).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")(
    "confirm 模式拒绝后才追问理由，并把理由带回模型",
    async () => {
      const select = vi.fn(async () => "Block");
      const input = vi.fn(async () => "not allowed");
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input } }), {
          ...writeOptions(OUTSIDE),
          approvalUi: "confirm",
        }),
      ).rejects.toThrow("user deny write: not allowed");
      expect(input).toHaveBeenCalledWith("Why was this write denied?", undefined, {
        signal: undefined,
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "confirm 模式拒绝后空提交或取消输入框按无理由拒绝处理",
    async () => {
      for (const feedback of ["", undefined]) {
        const select = vi.fn(async () => "Block");
        const input = vi.fn(async () => feedback);
        const abort = vi.fn();
        await expect(
          guardWriteAccess(ctxWith({ ui: { select, input }, abort }), {
            ...writeOptions(OUTSIDE),
            approvalUi: "confirm",
          }),
        ).rejects.toThrow("user deny write: blocked");
        expect(abort).not.toHaveBeenCalled();
      }
    },
  );

  it.skipIf(process.platform === "win32")("confirm 模式第一层取消仍是 cancelled", async () => {
    const abort = vi.fn();
    const select = vi.fn(async () => undefined as string | undefined);
    const input = vi.fn();
    await expect(
      guardWriteAccess(ctxWith({ ui: { select, input }, abort }), {
        ...writeOptions(OUTSIDE),
        approvalUi: "confirm",
      }),
    ).rejects.toThrow("user deny write: cancelled");
    expect(abort).toHaveBeenCalled();
    expect(input).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("uses the calling tool's name in the error", async () => {
    const select = vi.fn(async () => "Block");
    await expect(
      guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), {
        toolName: "test-tool",
        absolutePath: OUTSIDE,
        policy,
      }),
    ).rejects.toThrow("user deny test-tool: blocked");
  });

  it("refuses outside writes without a dialog while non-sandbox requests are denied", async () => {
    policy.setDenyRequests(true);
    const select = vi.fn();
    await expect(
      guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), writeOptions(OUTSIDE)),
    ).rejects.toThrow("user deny write: blocked");
    expect(select).not.toHaveBeenCalled();
  });

  it("still auto-allows workspace writes while non-sandbox requests are denied", async () => {
    policy.setDenyRequests(true);
    await expect(guardWriteAccess(ctxWith({}), writeOptions(INSIDE))).resolves.toBeUndefined();
  });

  it("refuses outside writes from a codemode call without a dialog", async () => {
    const select = vi.fn();

    await expect(
      guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), {
        ...writeOptions(OUTSIDE),
        unapprovable: true,
      }),
    ).rejects.toThrow(/codemode cannot ask for/);
    expect(select).not.toHaveBeenCalled();
  });

  it("still auto-allows workspace writes from a codemode call", async () => {
    await expect(
      guardWriteAccess(ctxWith({}), { ...writeOptions(INSIDE), unapprovable: true }),
    ).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "asks for approval again once the policy is off",
    async () => {
      policy.setDenyRequests(true);
      policy.setDenyRequests(false);
      const select = vi.fn(async () => "Approve once");
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), writeOptions(OUTSIDE)),
      ).resolves.toBeUndefined();
      expect(select).toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")("shows a diff preview for an outside edit", async () => {
    const select = vi.fn(async (title: string) => {
      expect(title).toContain("```diff");
      return "Approve once";
    });
    await expect(
      guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), {
        toolName: "edit",
        absolutePath: OUTSIDE,
        mutation: mutation("", "TWO\n"),
        policy,
      }),
    ).resolves.toBeUndefined();
  });

  // 用户在对话框上停留期间文件被外部改动：批准的那份内容已经不是磁盘上的内容，
  // 再按它算出的结果写下去就是覆盖别人的改动。OUTSIDE 不存在等价于空内容，因此
  // 用一份非空 contentOld 就能构造出这个场景。
  it.skipIf(process.platform === "win32")(
    "refuses the write when the approved content is no longer on disk",
    async () => {
      const select = vi.fn(async () => "Approve once");
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), {
          toolName: "edit",
          absolutePath: OUTSIDE,
          mutation: mutation("what the user saw\n", "changed\n"),
          policy,
        }),
      ).rejects.toThrow(/modified since read/);
    },
  );

  // 反向保证：新建文件（批准时与批准后都不存在）不该被这次校验误杀。
  it.skipIf(process.platform === "win32")(
    "allows a new file that still does not exist",
    async () => {
      const select = vi.fn(async () => "Approve once");
      await expect(
        guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), {
          toolName: "edit",
          absolutePath: OUTSIDE,
          mutation: mutation("", "created\n"),
          policy,
        }),
      ).resolves.toBeUndefined();
    },
  );
});

describe("Windows: writes are restricted to the workspace", () => {
  // Windows 上写保护退化为「只能写工作区」：工作区外（含临时目录）一律
  // 拒绝，无审批路径。无论测试跑在哪个平台都模拟 win32，保证两个 CI 上
  // 验证同一套行为。
  beforeEach(() => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  });

  it("auto-allows writes inside the workspace", async () => {
    await expect(guardWriteAccess(ctxWith({}), writeOptions(INSIDE))).resolves.toBeUndefined();
  });

  it("auto-allows writes to the workspace directory itself", async () => {
    await expect(guardWriteAccess(ctxWith({}), writeOptions(WS_DIR))).resolves.toBeUndefined();
  });

  it("rejects outside writes outright, with no approval dialog", async () => {
    const select = vi.fn();
    await expect(
      guardWriteAccess(ctxWith({ ui: { select, input: vi.fn() } }), writeOptions(OUTSIDE)),
    ).rejects.toThrow(/outside workspace/);
    expect(select).not.toHaveBeenCalled();
  });

  // /tmp 白名单只在 POSIX 路径语义下存在：Linux 上模拟 win32 时 node:path
  // 仍是 posix 版，/tmp 下的 TMP_FILE 会命中白名单，无法验证 Windows 行为；
  // 此用例只在真实 Windows 上跑。
  it.skipIf(process.platform !== "win32")(
    "rejects writes to the temp dir (no /tmp whitelist on Windows)",
    async () => {
      await expect(
        guardWriteAccess(
          ctxWith({ ui: { select: vi.fn(), input: vi.fn() } }),
          writeOptions(TMP_FILE),
        ),
      ).rejects.toThrow(/outside workspace/);
    },
  );

  it("rejects outside writes with a Windows-specific message", async () => {
    await expect(
      guardWriteAccess(ctxWith({ ui: { select: vi.fn(), input: vi.fn() } }), writeOptions(OUTSIDE)),
    ).rejects.toThrow(/not allowed on Windows/);
  });
});
