## LSP Inspect

Read a code symbol's hover information (type signature, struct/class fields, parameter list, documentation) via LSP without opening the file — read-only, modifies nothing. Hover content is passed through from the language server as-is.

Use it when:

- You need a function's signature and parameter/return types before writing a call, or a struct/class's field list and doc comment before constructing a value.
- You want to understand a type or API from another module or a dependency without reading the whole file.

Caveats:

- Hover is server-formatted and may collapse long definitions with `...` (for example Rust structs); when you need the full body or exact fields, call `lsp-find-definition` for the location and Read that file.
- Reports "No hover information" when the server has none at that position.

Arguments:

- Locate the symbol with `file_path` + `line` (1-based) + `symbol` (the symbol's name exactly as it appears on that line). Any occurrence works — it does not have to be the definition.
- The tool computes the column itself; do not pass `character` unless asked to disambiguate.
- When several distinct symbols share the same name on that line, the tool refuses to guess: it reports an ambiguity error listing the candidate columns. Re-run with `character` (1-based) to pick one.
