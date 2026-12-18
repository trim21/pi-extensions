# Design

## Context

见 `proposal.md` 的 Why。当前 bwrap 执行层（`src/bwrap/exec.ts`）把 `buildBwrapArgs` 的结果直接作为参数传给 `spawn`，`stdio` 固定为 `["ignore", "pipe", "pipe"]`；预览（`--print-args`）与执行共用 `buildBwrapInvocation` / `invocationArgv`。配置在 `core.ts` 用 TypeBox schema + `Value.Parse` 解析，经 `deepMerge` 合并默认值后得到 `ResolvedBwrap`。历史上有过一套 seccomp cBPF（2026-07 `27998b7`，已由 `dbc61eb` 移除），它用 `libseccomp` + `pixi` + 静态 `.bpf` 文件无条件拦全部 `socket` 且只在断网模式挂载；本设计复用这条 libseccomp + pixi 生成管线与静态 `.bpf` 产物，但把规则改为精确拦截。

## Goals / Non-Goals

**Goals:**

- 以 `denyUnixSockets` 配置项按需开启 AF_UNIX socket 创建拦截，覆盖 pathname 与 abstract 两类 socket，与 fs / network 模式解耦。
- 在 rootless 环境下工作：只用经典 seccomp BPF 与 `bwrap --seccomp`，沿用旧版 `libseccomp` + `pixi` 开发期生成管线与静态 `.bpf` 文件，不引入运行时依赖或宿主特权组件。
- 保持预览与执行 argv 一致，`network: "limited"` 的 `nsenter` 前缀路径同样生效。

**Non-Goals:**

- 不拦截非 AF_UNIX 的宿主 IPC 渠道（可写文件、allow-all 网络下的宿主 TCP 服务等）。
- 不尝试按 socket 路径放行（cBPF 读不到 `sockaddr_un` 内容）。
- 不把该过滤器设为默认开启，也不替代 mount namespace / `denyPaths` 隔离。
- 不支持 x86_64 / aarch64 以外的宿主架构。

## Decisions

### 拦截点选 `socket(AF_UNIX)` 而不是 `connect`

`connect()` 的 `sockaddr` 在用户内存里，seccomp cBPF 只能看寄存器，无法按地址族或路径过滤；`socket(domain, type, protocol)` 的 `domain` 是 `args[0]`，BPF 可直接读并只拒绝 `AF_UNIX(1)`。沙箱进程启动时没有继承任何 unix socket fd（stdio 是 pipe，bwrap 加载过滤器后才 exec），因此禁止创建 AF_UNIX socket 就足以阻止连向宿主 daemon。`socketpair(AF_UNIX)` 只产生进程内互连的一对 socket，不构成外部通道，放行以兼容进程内 IPC；AF_INET / AF_INET6 放行，网络控制仍由 network 轴负责。

### 同时拒绝 `io_uring_setup`

`io_uring` 的 `IORING_OP_SOCKET`（5.19+）不经过 `socket` syscall 就能创建 socket，会绕过上述过滤器。只拒绝 `io_uring_setup` 即可（没有 ring fd 时 `io_uring_enter` / `io_uring_register` 无从执行）。实测 Node.js 26 / libuv 1.52 在 `io_uring_setup` 返回 EPERM 或 EACCES 时都会降级回 epoll + 线程池，异步 fs 正常；Docker 默认 seccomp 当前也不放行 io_uring，Node 在容器内正常工作与此一致。旧提交 `b524b5e` 记录的回归不再复现，仍以集成测试固定该兼容性。

### 过滤器返回 EPERM，架构门禁由 libseccomp 生成

`socket(AF_UNIX)` 与 `io_uring_setup` 规则使用 `SECCOMP_RET_ERRNO | EPERM`，与 Docker / systemd 默认 seccomp 一致。libseccomp 为每个目标架构生成的过滤器自动包含架构门禁：首条比较 `seccomp_data.arch` 与目标架构（x86_64 为 `AUDIT_ARCH_X86_64`、aarch64 为 `AUDIT_ARCH_AARCH64`），不匹配时返回 `SECCOMP_RET_KILL`（BPF 返回 0）；x86_64 上额外检查 `nr >= 0x40000000` 并拒绝 x32 syscall（`SECCOMP_RET_KILL`），避免换 syscall 表绕过。syscall 号由 libseccomp 按架构解析（`socket` x86_64 41 / aarch64 198，`io_uring_setup` 两架构均 425）。宿主架构不在 x64 / arm64 时，运行时加载过滤器立即抛错（fail closed），不静默跳过。

### 沿用旧版 libseccomp + pixi 生成静态 `.bpf`

恢复 `dbc61eb` 之前的生成管线并调整规则：

- `bin/gen_seccomp.py` 用 python `seccomp`（libseccomp 2.6）构建 `SyscallFilter(ALLOW)`，添加两条规则：`ERRNO(EPERM)` 匹配 `socket` + `Arg(0, EQ, AF_UNIX)`，以及 `ERRNO(EPERM)` 匹配 `io_uring_setup`，最后 `export_bpf_mem()` 输出字节。脚本支持 `--arch x86_64|aarch64`：非本机架构时先 `remove_arch(NATIVE)` 再 `add_arch(target)`，让 x86_64 上也能生成 aarch64 的 `.bpf`；缺省按宿主架构，兼容按架构运行的 CI。
- 恢复 `pixi.toml` / `pixi.lock`（conda-forge `python` + `seccomp 2.6.1`）、`.gitattributes`（把 `.bpf` 标为 binary）与 `.github/workflows/gen-seccomp.yml`（x86_64 / aarch64 runner 各自运行 `pixi run gen` 并自动提 PR）。`pixi run gen` 生成 `src/bwrap/seccomp-<arch>.bpf`。
- 运行时 `src/bwrap/seccomp.ts` 只做映射与加载：`process.arch` 的 `x64` → `seccomp-x86_64.bpf`、`arm64` → `seccomp-aarch64.bpf`，用 `node:fs/promises` 读取字节；不支持架构抛错。运行时无 Python / libseccomp 依赖。
- 备选方案（TS 运行时手工拼经典 BPF）已放弃：仍要自己维护架构门禁与 syscall 号，而仓库既有 libseccomp 生成管线已验证能正确处理架构与 x32 门禁，且用户要求沿用旧办法生成。

### 接线到 bwrap 执行层

- `ResolvedBwrap` 增加 `denyUnixSockets: boolean`；默认 `false`。`denyUnixSockets: true` 时 `buildBwrapArgs` 追加 `--seccomp 3`；`buildBwrapInvocation` 同时按宿主架构加载过滤器字节放入 `BwrapInvocation` 的一个可选字段（`await loadDenyUnixSocketFilter`，不支持的架构在此抛错）。预览使用同一个 `invocationArgv`，因此预览会显示出 `--seccomp 3`，无需知道字节内容。
- `execInvocation` 在有过滤器时：把字节写入一个 0600 的临时文件、以只读方式打开拿到 fd、unlink 临时文件，把该 fd 作为子进程 `stdio[3]`（`--seccomp 3` 指向它）；`spawn` 返回后关闭父进程的 fd，子进程拿到的 dup fd 不受影响。`nsenter -U -n ... -- bwrap` 前缀路径下 fd 3 默认会被 `nsenter` 继承并在 exec bwrap 后保留，用 `limited` 模式的集成测试锁定这一行为。
- 本地执行路径（`createLocalBashOperations`）与两个轴都为 `allow-all` 的情况不经过 bwrap，不加载过滤器。
- 配置：`bwrapConfigSchema` 顶层增加 `denyUnixSockets: Type.Boolean()`，`bwrapConfigFileSchema` 中为 `Type.Optional(...)`；`DEFAULT_CONFIG` 设为 `false`；`deepMerge` 与 `resolveBwrap` 按项目覆盖全局传递。子代理固定沙箱走 `completeBwrapConfig` 自动继承该字段。

## Risks / Trade-offs

- [开启后沙箱内依赖 unix socket 的工具/测试失败] → 默认 `false`，按项目显式开启；在 README 和配置说明中写清适用场景。
- [拒绝 `io_uring_setup` 影响硬依赖 io_uring 的非 Node 程序] → 与 Docker 默认 seccomp 取舍一致；Node / libuv 已实测降级正常，并补充集成回归。
- [非原生架构进程被全部 EPERM 拒绝] → 仅在用户显式开启该配置时发生，属于 fail-closed 设计；错误信息需可定位。
- [临时文件 fd 在 `nsenter` 或 spawn 失败时泄漏 / 提前关闭] → 用 `try/finally` 管理 FileHandle 与临时文件，spawn 返回后立即关闭父进程 fd；`limited` 模式集成测试验证 fd 传递。
- [修改生成器后忘记重新生成两个架构的 `.bpf`，或静态产物与脚本漂移] → CI workflow 按架构重新生成并提 PR；单元测试用小型 BPF 解释器分别读取两个 `.bpf` 覆盖 x86_64/aarch64、x32、非原生架构、AF_UNIX/AF_INET/socketpair、io_uring_setup 的判定表。

## Migration Plan

无迁移：默认值与行为不变。开启方式为在 `~/.pi/agent/sandbox.json` 或项目 `.pi/sandbox.json` 设 `"denyUnixSockets": true`（子代理可在固定沙箱声明）。回滚只需改回 `false`。不支持架构上的失败是显式配置错误，不会影响未开启的会话。
