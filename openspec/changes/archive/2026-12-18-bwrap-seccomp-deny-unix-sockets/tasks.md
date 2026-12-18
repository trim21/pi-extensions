# Tasks

## 1. seccomp BPF 生成模块

- [x] 1.1 恢复旧版生成管线（`bin/gen_seccomp.py`、`pixi.toml`/`pixi.lock`、`.gitattributes`、`.github/workflows/gen-seccomp.yml`），把规则改为 libseccomp 参数过滤 `socket(Arg(0, EQ, AF_UNIX))` + `io_uring_setup`（EPERM），支持 `--arch` 生成两个架构；运行 `pixi run gen` 与 `--arch aarch64` 产出 `src/bwrap/seccomp-{x86_64,aarch64}.bpf`
- [x] 1.2 新增 `src/bwrap/seccomp.ts` 按宿主架构加载静态 `.bpf`（不支持的架构抛错），并新增 `test/bwrap-seccomp.test.ts`：用小型 BPF 解释器读取两个 `.bpf` 断言判定表——x86_64/aarch64 的 AF_UNIX/io_uring EPERM、AF_INET/AF_INET6/`socketpair` 放行、非原生架构与 x32 被拒、不支持架构报错；运行 `pnpm test test/bwrap-seccomp.test.ts`

## 2. 配置接入

- [x] 2.1 在 `src/bwrap/core.ts` 增加顶层 `denyUnixSockets` 配置项（默认 `false`，项目覆盖全局，`ResolvedBwrap` 携带），子代理固定沙箱经 `completeBwrapConfig` 自动支持
- [x] 2.2 更新 `test/bwrap-config.test.ts`、`test/bwrap.test.ts`、`test/bwrap-runtime.test.ts` 等现有期望对象与配置合并/固定沙箱用例，覆盖显式开启与默认关闭；运行相关 bwrap 配置测试
- [x] 2.3 在根 `README.md` 沙箱配置说明中补充 `denyUnixSockets` 字段、默认值、适用场景与限制，并核对示例可读

## 3. bwrap 执行层接线

- [x] 3.1 `buildBwrapArgs` / `BwrapInvocation` 在 `denyUnixSockets: true` 时加入 `--seccomp 3` 并加载预生成的过滤器字节；`execInvocation` 把字节写入临时文件后以 fd 3 传给 spawn，spawn 后关闭父 fd 并清理临时文件
- [x] 3.2 更新 `test/bwrap-sandbox.test.ts` 等 argv/预览测试：开启时预览与实际 argv 都包含 `--seccomp 3`，关闭时不出现；补齐 fake-bwrap 路径下的执行断言
- [x] 3.3 增加真实 bwrap 集成测试（按现有 bwrap 集成测试的环境条件跳过）：开启后 AF_UNIX socket 创建 EPERM、AF_INET `socket()` 成功、`socketpair` 成功、`io_uring_setup` EPERM、Node 异步 fs 正常；并覆盖 `network: "limited"` 经 `nsenter` 前缀时 fd 3 仍能到达 bwrap

## 4. 整体验证

- [x] 4.1 运行 `pnpm test`、`pnpm check`、`pnpm lint` 全绿；检查最终 diff 无调试代码、无关格式化或临时文件

## Workflow follow-up

- Archive the change after implementation is reviewed and verified.
