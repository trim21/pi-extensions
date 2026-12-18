# Proposal

## Why

沙箱内命令与宿主共享 uid，且能看到宿主整棵根（`--ro-bind / /`）和宿主 `/tmp`（默认 writablePath），因此能直接 `connect()` 到宿主进程暴露的文件系统 unix socket（screen、tmux、paseo 等）。其中 screen/tmux 这类 daemon 可以直接替客户端 spawn 沙箱外进程，等于不经过审批的全权限逃逸；靠 `denyPaths` 逐个隐藏 socket 目录只能打地鼠。需要一个可选的、无需 root 的 syscall 层拦截来关掉这条 IPC 通道。

## What Changes

- 新增顶层配置项 `denyUnixSockets`（boolean，默认 `false`），全局、项目和子代理固定沙箱配置均可用。
- 开启时通过 `bwrap --seccomp` 加载经典 BPF 过滤器，不需要 root：
  - 拒绝 `socket(AF_UNIX)`（同时覆盖 pathname 与 abstract unix socket），放行 AF_INET / AF_INET6 与 `socketpair`，因此与 block / limited / allow-all 三种网络模式及四种 fs 模式正交。
  - 同时拒绝 `io_uring_setup`，堵住 `IORING_OP_SOCKET` 绕过 syscall 过滤器的路径。
  - 过滤器自带架构门禁：只允许原生 x86_64 / aarch64，其它架构（32 位 compat）与 x86_64 的 x32 syscall 一律拒绝；在不支持的架构上开启该配置时直接报错（fail closed）。
  - 沿用旧版生成管线：`bin/gen_seccomp.py` 用 libseccomp 生成静态 `src/bwrap/seccomp-<arch>.bpf`（pixi 环境 + 按架构的 CI 自动更新），运行时按宿主架构加载并通过 fd 传给 bwrap；预览命令行的 `--seccomp` 参数与实际执行一致。
- 默认关闭，因为沙箱内所有自建 unix socket 的工具/测试都会失败；按项目或全局配置显式开启。

## Capabilities

### New Capabilities

### Modified Capabilities

- `bwrap`: 新增可选的 `denyUnixSockets` seccomp 过滤要求，覆盖配置语义、被拒绝/允许的 syscall 范围、架构门禁与失败语义、以及预览与执行一致性。

## Impact

- 代码：`src/bwrap/core.ts`（配置 schema、合并与 `ResolvedBwrap`）、`src/bwrap/seccomp.ts`（加载预生成 BPF）、`src/bwrap/exec.ts`（bwrap argv 与 seccomp fd 传递）、`bin/gen_seccomp.py` + `pixi.toml`/`pixi.lock` + `src/bwrap/seccomp-*.bpf` + CI workflow（重建生成管线）、`README.md` / `AGENTS.md` 配置与工具说明。
- 测试：`test/` 下新增/更新配置、argv 与真实 bwrap 集成测试。
- 无新增依赖、不需要 root；不影响默认关闭时的现有行为。
