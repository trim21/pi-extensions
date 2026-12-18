import { describe, expect, it } from "vitest";

import { loadDenyUnixSocketFilter } from "../src/bwrap/seccomp.js";

const AUDIT_ARCH_I386 = 0x40000003;
const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;
const AF_INET = 2;
const AF_INET6 = 10;
const AF_UNIX = 1;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_KILL = 0x00000000;
const SECCOMP_RET_EPERM = 0x00050001;

interface SeccompData {
  nr: number;
  arch: number;
  arg0: number;
}

/** 只解释 libseccomp 生成的经典 seccomp BPF 指令子集。 */
function evaluate(filter: Uint8Array, data: SeccompData): number {
  const view = new DataView(filter.buffer, filter.byteOffset, filter.byteLength);
  let pc = 0;
  let accumulator = 0;
  while (pc * 8 < filter.byteLength) {
    const offset = pc * 8;
    const code = view.getUint16(offset, true);
    const jt = view.getUint8(offset + 2);
    const jf = view.getUint8(offset + 3);
    const k = view.getUint32(offset + 4, true);
    switch (code) {
      case 0x20: {
        switch (k) {
          case 0: {
            accumulator = data.nr >>> 0;
            break;
          }
          case 4: {
            accumulator = data.arch >>> 0;
            break;
          }
          case 16: {
            accumulator = data.arg0 >>> 0;
            break;
          }
          case 20: {
            accumulator = 0;
            break;
          }
          default: {
            throw new Error(`unexpected seccomp_data offset ${k}`);
          }
        }
        pc += 1;
        break;
      }
      case 0x15: {
        pc += accumulator >>> 0 === k >>> 0 ? 1 + jt : 1 + jf;
        break;
      }
      case 0x35: {
        pc += accumulator >>> 0 >= k >>> 0 ? 1 + jt : 1 + jf;
        break;
      }
      case 0x06: {
        return k >>> 0;
      }
      default: {
        throw new Error(`unexpected BPF opcode 0x${code.toString(16)}`);
      }
    }
  }
  throw new Error("BPF program fell off the end");
}

describe("loadDenyUnixSocketFilter", () => {
  it("x86_64: 只拒绝 AF_UNIX socket 与 io_uring_setup", async () => {
    const filter = await loadDenyUnixSocketFilter("x64");
    const run = (nr: number, arg0: number): number =>
      evaluate(filter, { nr, arg0, arch: AUDIT_ARCH_X86_64 });

    expect(filter.byteLength % 8).toBe(0);
    expect(run(41, AF_UNIX)).toBe(SECCOMP_RET_EPERM);
    expect(run(41, AF_INET)).toBe(SECCOMP_RET_ALLOW);
    expect(run(41, AF_INET6)).toBe(SECCOMP_RET_ALLOW);
    expect(run(53, AF_UNIX)).toBe(SECCOMP_RET_ALLOW);
    expect(run(425, 0)).toBe(SECCOMP_RET_EPERM);
    expect(run(0, 0)).toBe(SECCOMP_RET_ALLOW);
  });

  it("x86_64: 拒绝 x32 syscall 与非原生架构", async () => {
    const filter = await loadDenyUnixSocketFilter("x64");
    const run = (nr: number, arg0: number, arch = AUDIT_ARCH_X86_64): number =>
      evaluate(filter, { nr, arch, arg0 });

    expect(run(0x40000000 | 41, AF_UNIX)).toBe(SECCOMP_RET_KILL);
    expect(run(0x40000000 | 41, AF_INET)).toBe(SECCOMP_RET_KILL);
    expect(run(41, AF_UNIX, AUDIT_ARCH_I386)).toBe(SECCOMP_RET_KILL);
    expect(run(0, 0, AUDIT_ARCH_I386)).toBe(SECCOMP_RET_KILL);
    expect(run(0, 0, AUDIT_ARCH_AARCH64)).toBe(SECCOMP_RET_KILL);
  });

  it("aarch64: 拒绝 AF_UNIX socket、io_uring_setup 与非原生架构", async () => {
    const filter = await loadDenyUnixSocketFilter("arm64");
    const run = (nr: number, arg0: number, arch = AUDIT_ARCH_AARCH64): number =>
      evaluate(filter, { nr, arch, arg0 });

    expect(run(198, AF_UNIX)).toBe(SECCOMP_RET_EPERM);
    expect(run(198, AF_INET)).toBe(SECCOMP_RET_ALLOW);
    expect(run(198, AF_INET6)).toBe(SECCOMP_RET_ALLOW);
    expect(run(199, AF_UNIX)).toBe(SECCOMP_RET_ALLOW);
    expect(run(425, 0)).toBe(SECCOMP_RET_EPERM);
    expect(run(0, 0)).toBe(SECCOMP_RET_ALLOW);
    expect(run(0, 0, AUDIT_ARCH_X86_64)).toBe(SECCOMP_RET_KILL);
    expect(run(198, AF_UNIX, AUDIT_ARCH_I386)).toBe(SECCOMP_RET_KILL);
  });

  it("不支持的架构直接报错", async () => {
    await expect(loadDenyUnixSocketFilter("ia32")).rejects.toThrow(
      'denyUnixSockets is not supported on architecture "ia32"',
    );
    await expect(loadDenyUnixSocketFilter("riscv64")).rejects.toThrow(
      'denyUnixSockets is not supported on architecture "riscv64"',
    );
  });
});
