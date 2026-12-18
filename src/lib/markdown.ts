/**
 * Markdown rendering helpers shared across extensions.
 */

/**
 * True when the session runs under Paseo, whose UI renders dialog titles as
 * Markdown. `---` directly under a line becomes a setext heading there, so
 * Paseo prompts separate sections with blank lines instead.
 */
export function isPaseoUi(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PASEO_AGENT_ID);
}

/** Lines separating sections of a select dialog title. */
export function uiSectionSeparator(env: NodeJS.ProcessEnv = process.env): string[] {
  return isPaseoUi(env) ? [""] : ["---", ""];
}

/**
 * Wrap text in a fenced markdown code block.
 *
 * The fence uses one more backtick than the longest backtick run inside the
 * content (min 3), so content containing markdown code fences (```) cannot
 * close the block early and break rendering.
 */
export function fenceCodeBlock(code: string, lang = ""): string {
  const longestRun = Math.max(...(code.match(/`+/g)?.map((match) => match.length) ?? [0]));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
}
