## LSP Rename

Rename a code symbol (function, class, variable, ...) and update every reference across the workspace via LSP. Writes the affected files and returns per-file diffs plus LSP diagnostics for the renamed files.

Use it when:

- Renaming a symbol after confirming scope with `lsp-find-reference`; prefer this over manual grep/replace so imports, exports and aliases stay consistent.
- Renaming a type, function or variable used across multiple files.

Caveats:

- Only LSP text edits are applied; string literals, comments and dynamic references the language server cannot resolve are not renamed.
- Requires a configured `kind: "language"` LSP server; fails without modifying any file when the server cannot rename or the symbol is not renameable.
- If `lsp-find-reference` and the rename edit disagree (server index still loading), it refuses to write and asks for a retry.

Arguments:

- Locate the symbol with `file_path` + `line` (1-based) + `symbol` (the symbol's name exactly as it appears on that line). Any occurrence works — it does not have to be the definition.
- The tool computes the column itself; do not pass `character` unless asked to disambiguate.
- When several distinct symbols share the same name on that line, the tool refuses to guess: it reports an ambiguity error listing the candidate columns. Re-run with `character` (1-based) to pick one.
