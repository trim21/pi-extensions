## LSP Find Definition

Find where a code symbol is defined via LSP — read-only lookup, modifies nothing. Returns every definition site as `path:line:col` (1-based) with a source line snippet. Unlike text search, the language server resolves imports, re-exports, aliases and overloads to the actual declaration.

Use it when:

- You see a usage or import and need the declaring file, including definitions in dependency sources outside the workspace (e.g. `node_modules`, Cargo registry, Go module cache).
- You need to confirm which declaration an import or re-export resolves to before reading or editing it.
- `lsp-inspect` hover is truncated (`...`) or shows only a summary: get the definition location here, then Read that file for the full body.

Arguments:

- Locate the symbol with `file_path` + `line` (1-based) + `symbol` (the symbol's name exactly as it appears on that line). Any occurrence works — it does not have to be the definition.
- The tool computes the column itself; do not pass `character` unless asked to disambiguate.
- When several distinct symbols share the same name on that line, the tool refuses to guess: it reports an ambiguity error listing the candidate columns. Re-run with `character` (1-based) to pick one.
