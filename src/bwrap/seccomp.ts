/**
 * 加载预生成的 seccomp BPF 过滤器（由 `bin/gen_seccomp.py` 经 libseccomp 生成）。
 *
 * 过滤器拒绝 `socket(AF_UNIX)` 与 `io_uring_setup`；不支持生成过滤器的架构
 * 直接报错，不静默跳过。
 */
import { readFile } from "node:fs/promises";

const FILTER_FILES: Partial<Record<string, string>> = {
  x64: "seccomp-x86_64.bpf",
  arm64: "seccomp-aarch64.bpf",
};

/** 为给定宿主架构加载过滤器字节；不支持的架构抛错。 */
export async function loadDenyUnixSocketFilter(arch: string = process.arch): Promise<Uint8Array> {
  const file = FILTER_FILES[arch];
  if (file === undefined) {
    throw new Error(`denyUnixSockets is not supported on architecture "${arch}"`);
  }
  return new Uint8Array(await readFile(new URL(file, import.meta.url)));
}
