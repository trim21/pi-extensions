/**
 * 沙箱说明广播：bwrap 入口每轮把当前沙箱模式与审批状态发布到事件总线，
 * system-prompt 入口据此填充请求期的 `<environment>` 消息。
 *
 * 不写进 system prompt 是刻意的：模式和审批状态随时会变，放进 system prompt
 * 会让整段 prompt 随状态失效；`<environment>` 本来就是每请求重算的消息。
 */

import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

/** 沙箱说明频道；同进程内 system-prompt 入口订阅。 */
export const SANDBOX_NOTICE_CHANNEL = "bwrap:sandbox-notice";

/** 沙箱说明的会话记录类型：bwrap 写入，system-prompt 从当前分支读取。 */
export const SANDBOX_NOTICE_ENTRY = "bwrap:sandbox-notice";

const sandboxNoticeSchema = Type.Object({ lines: Type.Array(Type.String()) });

export type SandboxNotice = Static<typeof sandboxNoticeSchema>;

export function createSandboxNotice(lines: readonly string[]): SandboxNotice {
  return { lines: [...lines] };
}

export function parseSandboxNotice(data: unknown): SandboxNotice | undefined {
  return Value.Check(sandboxNoticeSchema, data) ? data : undefined;
}
