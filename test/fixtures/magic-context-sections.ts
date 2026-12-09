import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * 测试用扩展：按 magic-context 的方式往 system prompt 注入 section。
 * magic-context 在宿主有 sections API 时只写 `systemPromptOptions.sections`，
 * 不返回 `systemPrompt`（返回会整体替换 prompt 并让其它扩展的 section 失效）。
 */
export const MAGIC_CONTEXT_BLOCK =
  "<magic_context>\nUse ctx_search before reading files.\n</magic_context>";

export default function magicContextSectionsExtension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.magic_context = MAGIC_CONTEXT_BLOCK;
  });
}
