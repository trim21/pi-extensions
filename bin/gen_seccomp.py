"""Generate seccomp BPF bytecode for the bwrap sandbox.

Usage:
    pixi run gen
    pixi run python bin/gen_seccomp.py --arch aarch64

Produces `src/bwrap/seccomp-<arch>.bpf`; without `--arch` uses the host
architecture.

The filter allows all syscalls except:
- `socket(AF_UNIX)`: blocks creating pathname/abstract unix sockets so
  sandboxed commands cannot connect to host daemon sockets (screen, tmux,
  docker, etc.). `socketpair(AF_UNIX)` stays allowed (process-local IPC),
  and AF_INET/AF_INET6 are unaffected.
- `io_uring_setup`: prevents creating a unix socket through
  `IORING_OP_SOCKET`, which bypasses the `socket` syscall filter.

libseccomp's generated filter checks `seccomp_data.arch` against the target
architecture and rejects other architectures and x86_64 x32 syscalls.
"""

import argparse
import errno
import platform
import socket
import sys
from pathlib import Path

import seccomp

OUT_DIR = Path(__file__).resolve().parent.parent / "src" / "bwrap"

TARGET_ARCHES = {
    "x86_64": seccomp.Arch.X86_64,
    "aarch64": seccomp.Arch.AARCH64,
}


def build_filter(arch: str) -> bytes:
    """Build a seccomp BPF filter for the given architecture."""
    f = seccomp.SyscallFilter(seccomp.ALLOW)
    target = TARGET_ARCHES[arch]
    if not f.exist_arch(target):
        f.remove_arch(seccomp.Arch.NATIVE)
        f.add_arch(target)

    f.add_rule(seccomp.ERRNO(errno.EPERM), "socket", seccomp.Arg(0, seccomp.EQ, socket.AF_UNIX))
    f.add_rule(seccomp.ERRNO(errno.EPERM), "io_uring_setup")
    return bytes(f.export_bpf_mem())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=sorted(TARGET_ARCHES))
    args = parser.parse_args()

    native_arch = {"x86_64": "x86_64", "aarch64": "aarch64", "arm64": "aarch64"}
    arch = args.arch or native_arch.get(platform.machine(), platform.machine())
    if arch not in TARGET_ARCHES:
        print(f"unsupported architecture: {arch}", file=sys.stderr)
        raise SystemExit(1)

    bytecode = build_filter(arch)
    out = OUT_DIR / f"seccomp-{arch}.bpf"
    out.write_bytes(bytecode)
    print(f"  {out.name:30s} {arch:8s} {len(bytecode):>4d} bytes")


if __name__ == "__main__":
    main()
