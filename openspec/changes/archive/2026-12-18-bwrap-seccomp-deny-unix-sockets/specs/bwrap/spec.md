## ADDED Requirements

### Requirement: 可选的 unix socket syscall 拦截配置

配置 MUST 新增顶层布尔项 `denyUnixSockets`，默认 `false`，全局配置文件、项目配置文件与固定沙箱配置均支持；项目配置覆盖全局配置。只有设为 `true` 且命令实际经 bwrap 执行时才启用过滤器；默认关闭时行为与现状完全一致。

#### Scenario: 默认关闭

- **WHEN** 配置中没有 `denyUnixSockets`
- **THEN** 解析结果为 `false`，bwrap 命令行不出现 seccomp 参数，沙箱行为与未引入该配置时相同

#### Scenario: 项目配置覆盖全局

- **WHEN** 全局配置 `denyUnixSockets: true`、项目配置 `denyUnixSockets: false`
- **THEN** 解析结果为 `false`；反向配置时结果为 `true`

#### Scenario: 固定沙箱配置生效

- **WHEN** 子代理固定沙箱声明 `denyUnixSockets: true`
- **THEN** 该子代理的命令经 bwrap 执行时启用过滤器，且不可在会话内关闭

#### Scenario: 不经过 bwrap 时不启用

- **WHEN** `denyUnixSockets: true` 且 fs 与 network 都为 `allow-all`（或因审批以全权限本地执行）
- **THEN** 命令不经过 bwrap，也不加载该 seccomp 过滤器

### Requirement: 开启后拒绝 AF_UNIX socket 创建

`denyUnixSockets: true` 时，沙箱内经 bwrap 执行的进程尝试创建 AF_UNIX socket（包括 pathname 与 abstract 两类）MUST 失败并返回 EPERM，从而不能连接宿主进程的文件系统 unix socket（如 screen / tmux / 其它同 uid daemon）。AF_INET、AF_INET6 socket 与进程内 `socketpair` MUST 保持可用；该过滤器与 fs / network 模式正交，block、limited、allow-all 下都生效。

#### Scenario: 不能创建 pathname 或 abstract unix socket

- **WHEN** 开启后沙箱内命令创建 AF_UNIX socket（无论绑定文件路径还是 abstract 名称）
- **THEN** 创建失败并返回 EPERM，无法连接宿主 /tmp、/run 或其它可见路径上的 daemon socket

#### Scenario: 网络 socket 与 socketpair 不受影响

- **WHEN** 开启后沙箱内命令创建 AF_INET / AF_INET6 socket 或调用 `socketpair(AF_UNIX)`
- **THEN** 创建成功，`socketpair` 可正常用于进程内 IPC，网络可达性仍由 network 模式决定

#### Scenario: 三个网络模式都生效

- **WHEN** 开启后分别在 network 为 `block`、`limited`、`allow-all` 时执行命令
- **THEN** 三条经 bwrap 的执行路径都拒绝 AF_UNIX socket

#### Scenario: io_uring 不能绕过

- **WHEN** 开启后沙箱内命令调用 `io_uring_setup`
- **THEN** 调用失败并返回 EPERM，不能借 `IORING_OP_SOCKET` 等操作绕过 AF_UNIX 拦截；不依赖 io_uring 的工具（含 Node.js 异步文件操作）正常回退并继续工作

### Requirement: 架构门禁与不支持架构的处理

过滤器 MUST 校验 syscall 的来源架构：仅允许原生 x86_64 或 aarch64；32 位 compat 架构与 x86_64 的 x32 syscall MUST 被拒绝，避免换 syscall 表绕过 AF_UNIX 拦截。在无法生成过滤器的宿主架构上启用该配置时 MUST 在执行前以明确错误失败，不能静默放行。

#### Scenario: 非原生架构或被 x32 绕过

- **WHEN** 开启后沙箱内尝试以 32 位兼容或 x32 syscall 创建 AF_UNIX socket
- **THEN** syscall 被拒绝，不能绕过过滤器

#### Scenario: 不支持的宿主架构 fail closed

- **WHEN** 在不支持生成过滤器的架构上以 `denyUnixSockets: true` 构建沙箱调用
- **THEN** 直接抛出说明该架构不支持的错误，命令不执行

### Requirement: 预览与实际执行一致

开启过滤器时，预览命令行的 bwrap 参数 MUST 与实际执行逐项一致（包含 seccomp 参数及其 fd 编号）；实际执行时过滤器内容经该 fd 传入 bwrap。`network: "limited"` 经 `nsenter` 前缀执行的路径 MUST 同样能正确把过滤器 fd 交给 bwrap。

#### Scenario: 预览包含 seccomp 参数

- **WHEN** `denyUnixSockets: true` 下执行 `--print-args` 预览
- **THEN** 输出的 argv 包含 `--seccomp` 与其 fd 编号，与实际 spawn 的 argv 一致

#### Scenario: 经网络栈执行同样生效

- **WHEN** `denyUnixSockets: true` 且 network 为 `limited` 的命令实际执行
- **THEN** bwrap 仍收到过滤器 fd 并拒绝 AF_UNIX socket，不因前置 `nsenter` 丢失该 fd
