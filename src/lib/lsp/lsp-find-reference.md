## LSP Find Reference

Find every reference to a code symbol across the workspace via LSP — read-only lookup, modifies nothing. Results are grouped by file with 1-based `line:col` and source snippets; the declaration site is included. Text output is truncated per file and per total file count (the structured `locations` payload keeps all positions).

Use it when:

- Before changing a function signature, type or constant, or renaming behavior: enumerate all call sites and importers to judge the blast radius.
- Before `lsp-rename`, preview the affected files and verify the rename target.
- Looking for where a public API is used across the repo — semantic references, not text matches in comments or strings.

Arguments:

- Locate the symbol with `file_path` + `line` (1-based) + `symbol` (the symbol's name exactly as it appears on that line). Any occurrence works — it does not have to be the definition.
- The tool computes the column itself; do not pass `character` unless asked to disambiguate.
- When several distinct symbols share the same name on that line, the tool refuses to guess: it reports an ambiguity error listing the candidate columns. Re-run with `character` (1-based) to pick one.
