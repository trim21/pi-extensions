import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect } from "vitest";

import { completeBwrapConfig, loadBwrapConfig } from "../src/bwrap/core.js";
import { it, type TempDirs } from "./temp-dirs.js";

async function configPaths(tempDirs: TempDirs) {
  const directory = await tempDirs.create("bwrap-config-");
  const global = join(directory, "global.json");
  const project = join(directory, "project.json");
  return { directory, global, project };
}

describe("loadBwrapConfig", () => {
  it("validates file overrides before merging defaults", async ({ tempDirs }) => {
    const { directory, global, project } = await configPaths(tempDirs);
    await writeFile(
      global,
      JSON.stringify({
        network: { mode: "allow-all" },
        fs: { extraWritablePaths: ["/cache"] },
      }),
    );
    await writeFile(project, JSON.stringify({ fs: { writablePaths: ["."] } }));

    expect(loadBwrapConfig(directory, { global, project })).toEqual({
      fs: {
        mode: "workspace-write",
        writablePaths: ["."],
        extraWritablePaths: ["/cache"],
        denyPaths: [],
      },
      network: { mode: "allow-all", allowlist: [] },
      extraArgs: [],
      approvalRules: [],
      denyUnixSockets: false,
    });
  });

  it("merges denyUnixSockets with project precedence", async ({ tempDirs }) => {
    const { directory, global, project } = await configPaths(tempDirs);
    await writeFile(global, JSON.stringify({ denyUnixSockets: true }));
    expect(loadBwrapConfig(directory, { global, project }).denyUnixSockets).toBe(true);

    await writeFile(project, JSON.stringify({ denyUnixSockets: false }));
    expect(loadBwrapConfig(directory, { global, project }).denyUnixSockets).toBe(false);
  });

  it("fills denyUnixSockets from non-file config sources", () => {
    expect(completeBwrapConfig({}).denyUnixSockets).toBe(false);
    expect(completeBwrapConfig({ denyUnixSockets: true }).denyUnixSockets).toBe(true);
  });

  it("raises for malformed JSON", async ({ tempDirs }) => {
    const { directory, global, project } = await configPaths(tempDirs);
    await writeFile(global, "{");

    expect(() => loadBwrapConfig(directory, { global, project })).toThrow(
      `Invalid bwrap configuration at ${global}`,
    );
  });

  it("raises for an invalid mode with the field path", async ({ tempDirs }) => {
    const { directory, global, project } = await configPaths(tempDirs);
    await writeFile(global, JSON.stringify({ fs: { mode: "unsafe" } }));

    const load = () => loadBwrapConfig(directory, { global, project });
    expect(load).toThrow(`Invalid bwrap configuration at ${global}`);
    expect(load).toThrow(/\/fs\/mode: /);
  });

  it("raises for an invalid array member with the field path", async ({ tempDirs }) => {
    const { directory, global, project } = await configPaths(tempDirs);
    await writeFile(project, JSON.stringify({ extraArgs: ["--bind", 42] }));

    const load = () => loadBwrapConfig(directory, { global, project });
    expect(load).toThrow(`Invalid bwrap configuration at ${project}`);
    expect(load).toThrow(/\/extraArgs\/1: /);
  });

  it("raises for an invalid allowlist entry with the file path", async ({ tempDirs }) => {
    const { directory, global, project } = await configPaths(tempDirs);
    await writeFile(
      project,
      JSON.stringify({ network: { mode: "limited", allowlist: ["fe80::abc"] } }),
    );

    const load = () => loadBwrapConfig(directory, { global, project });
    expect(load).toThrow(`Invalid bwrap configuration at ${project}`);
    expect(load).toThrow(/\[fe80::abc\]:443/);
  });

  it("validates allowlist entries from non-file config sources", () => {
    expect(() =>
      completeBwrapConfig({ network: { mode: "limited", allowlist: ["2001:db8::1"] } }),
    ).toThrow(/\[2001:db8::1\]:443/);
  });

  it("ignores unknown configuration properties", async ({ tempDirs }) => {
    const { directory, global, project } = await configPaths(tempDirs);
    await writeFile(
      project,
      JSON.stringify({
        network: { mode: "limited", unknowable: { future: 1 } },
        unknowable: { future: 1 },
      }),
    );

    expect(loadBwrapConfig(directory, { global, project })).toEqual({
      fs: {
        mode: "workspace-write",
        writablePaths: [".", "/tmp"],
        extraWritablePaths: [],
        denyPaths: [],
      },
      network: { mode: "limited", allowlist: [] },
      extraArgs: [],
      approvalRules: [],
      denyUnixSockets: false,
    });
  });

  it("tolerates unknown fields inside approval rules", async ({ tempDirs }) => {
    const { directory, global, project } = await configPaths(tempDirs);
    await writeFile(
      project,
      JSON.stringify({
        approvalRules: [{ action: "allow", pattern: "git *", description: "git" }],
      }),
    );

    expect(loadBwrapConfig(directory, { global, project })).toMatchObject({
      approvalRules: [{ action: "allow", pattern: "git *" }],
    });
  });
});
