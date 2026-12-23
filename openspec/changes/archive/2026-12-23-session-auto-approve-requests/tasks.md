# Tasks

## 1. Request policy 三态

- [x] 1.1 将 `src/lib/request-policy.ts` 改为 `ask | deny | yolo` 三态（`mode()` / `deniesRequests()` / `yoloRequests()` / `setMode()`），事件负载改为 `{ requestPolicy }`；更新 `test/request-policy.test.ts` 验证三态切换、跨入口广播与非法负载忽略
- [x] 1.2 更新所有 `setDenyRequests` / `deniesRequests` 调用点（runtime、write-guard、codemode、测试）适配新接口，验证 `pnpm check` 通过

## 2. bwrap YOLO 模式与持久化

- [x] 2.1 在 `src/bwrap/runtime.ts` 注册 `/bwrap-yolo`，`/bwrap-allow-request` 设为 `ask`、`/bwrap-deny-request` 设为 `deny`，统一持久化 `requestPolicy` 并兼容读取旧 `denyRequests` 记录；验证 `test/bwrap-runtime.test.ts` 中命令、持久化与 resume 恢复用例
- [x] 2.2 在 `BwrapRuntime.execute` 的审批分支加入 YOLO：规则 `deny` 仍拒绝、固定沙箱仍拒绝，未命中规则时跳过弹框直接全权限执行（含 headless/codemode）；验证 `test/bwrap-runtime.test.ts` 新增用例
- [x] 2.3 更新 `statusLabel` 与 `sandboxNoticeLines` 标注 YOLO；验证相关状态栏/system prompt 断言测试

## 3. write-guard YOLO 放行

- [x] 3.1 在 `guardWriteAccess` 加入 YOLO 分支：`deniesRequests` 之后、`unapprovable`/Windows/无 UI 之前直接放行，仍执行 `requireApprovedContentStillCurrent` 指纹复查；验证 `test/write-guard.test.ts` 与 codemode 相关测试用例

## 4. 集成验证

- [x] 4.1 运行 `pnpm test`、`pnpm check`、`pnpm lint`，全部通过
