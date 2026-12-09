import { mkdtempSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test as base } from "vitest";

export interface TempDirs {
  create(prefix: string): Promise<string>;
  createSync(prefix: string): string;
}

/** 测试用临时目录：fixture 在测试结束后统一删除，测试失败时同样执行。 */
export const it = base.extend<{ tempDirs: TempDirs }>({
  // Vitest fixture 的第一个参数必须是对象解构，这里不依赖其他 fixture。
  // eslint-disable-next-line no-empty-pattern
  async tempDirs({}, use) {
    const created: string[] = [];
    await use({
      async create(prefix) {
        const directory = await mkdtemp(join(tmpdir(), prefix));
        created.push(directory);
        return directory;
      },
      createSync(prefix) {
        const directory = mkdtempSync(join(tmpdir(), prefix));
        created.push(directory);
        return directory;
      },
    });
    await Promise.all(created.map((directory) => rm(directory, { recursive: true, force: true })));
  },
});
