/**
 * Paseo 写操作工具审批（独立扩展）。
 *
 * Paseo 把内置工具以原生工具注册进 Pi（由它生成的 paseo-integration.mjs 调用
 * pi.registerTool）。Pi 没有权限模式，这些工具默认直接执行；这里用 Pi 的
 * `tool_call` hook 在调用前拦下会修改 Paseo / workspace 状态的工具，交给用户
 * 审批，拒绝时返回 `{ block: true }`，工具不会被执行。
 *
 * 名单对齐 Paseo 的 `tool-metadata.ts`：permission 为 workspace.write /
 * workspace.manage / automation.manage 的工具，排除只读工具（list_* / inspect_* /
 * get_* / capture_* 等）、schedules 组里的只读工具（list_schedules /
 * inspect_schedule / schedule_logs）以及纯语音的 speak。Paseo 插件注入的工具
 * （group: plugin）名字不固定，不在此列。
 *
 * 无 UI（headless）时 fail closed，与 write-guard 一致；Paseo 下的对话框走
 * Pi 的 extension_ui_request，由 Paseo 转成 question 权限请求显示在 App 里。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const APPROVE_ONCE = "Approve once";
const BLOCK = "Block";
const BLOCK_WITH_REASON = "Block with reason";
const MAX_PREVIEW_CHARS = 4000;

/** Paseo 内置的写操作工具名。 */
export const PASEO_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  // orchestration: workspace.manage
  "create_workspace",
  "archive_workspace",
  "rename_workspace",
  "update_workspace",
  // orchestration: workspace.write
  "create_agent",
  "send_agent_prompt",
  "cancel_agent",
  "archive_agent",
  "kill_agent",
  "update_agent",
  "set_agent_mode",
  "respond_to_permission",
  "start_workspace_script",
  "stop_workspace_script",
  "create_terminal",
  "kill_terminal",
  "send_terminal_keys",
  // schedules: automation.manage（排除只读的 list_schedules / inspect_schedule / schedule_logs）
  "create_schedule",
  "create_heartbeat",
  "delete_heartbeat",
  "pause_schedule",
  "resume_schedule",
  "delete_schedule",
  "update_schedule",
  "run_schedule_once",
  // browser: workspace.write（排除 list / snapshot / wait / screenshot / logs 等只读工具）
  "browser_new_tab",
  "browser_click",
  "browser_fill",
  "browser_type",
  "browser_keypress",
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_upload",
  "browser_hover",
  "browser_select",
  "browser_drag",
  "browser_evaluate",
  "browser_scroll",
  "browser_resize",
  "browser_close_tab",
]);

function formatInputPreview(input: unknown): string {
  let rendered: string;
  try {
    rendered = JSON.stringify(input ?? {}, null, 2);
  } catch {
    rendered = String(input);
  }
  if (rendered.length > MAX_PREVIEW_CHARS) {
    return `${rendered.slice(0, MAX_PREVIEW_CHARS)}\n… (truncated)`;
  }
  return rendered;
}

function wrapCodeBlock(code: string): string {
  const longestRun = Math.max(...(code.match(/`+/g)?.map((run) => run.length) ?? [0]));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}json\n${code}\n${fence}`;
}

function buildApprovalTitle(toolName: string, input: unknown): string {
  return [
    "Model requests Paseo write tool",
    "",
    `Tool:  ${toolName}`,
    wrapCodeBlock(formatInputPreview(input)),
    "",
    "Allow?",
  ].join("\n");
}

interface ApprovalBlock {
  block: true;
  reason: string;
}

async function requestApproval(
  toolName: string,
  input: unknown,
  ctx: ExtensionContext,
): Promise<ApprovalBlock | undefined> {
  if (!ctx.hasUI) {
    return {
      block: true,
      reason: `Paseo tool ${toolName} requires user approval, but no UI is available.`,
    };
  }

  const title = buildApprovalTitle(toolName, input);
  for (;;) {
    const choice = await ctx.ui.select(title, [APPROVE_ONCE, BLOCK, BLOCK_WITH_REASON], {
      signal: ctx.signal,
    });
    if (choice === undefined) {
      return { block: true, reason: `user deny ${toolName}: cancelled` };
    }
    if (choice === APPROVE_ONCE) {
      return undefined;
    }
    if (choice !== BLOCK_WITH_REASON) {
      return { block: true, reason: `user deny ${toolName}: blocked` };
    }

    const feedback = await ctx.ui.input(title, "Why was this denied?", { signal: ctx.signal });
    if (feedback === undefined) {
      if (ctx.signal?.aborted) {
        return { block: true, reason: `user deny ${toolName}: cancelled` };
      }
      continue;
    }
    const reason = feedback.trim();
    return {
      block: true,
      reason: reason ? `user deny ${toolName}: ${reason}` : `user deny ${toolName}: blocked`,
    };
  }
}

export default function paseoApproval(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    if (!PASEO_WRITE_TOOL_NAMES.has(event.toolName)) {
      return;
    }
    return requestApproval(event.toolName, event.input, ctx);
  });
}
