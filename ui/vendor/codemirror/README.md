# Vendored CodeMirror 6

`codemirror.js` is a single pre-built ESM bundle of CodeMirror 6 used by the
Editor view (`ui/src/editor.js`). It is vendored — like `ui/vendor/xterm` — so
the frontend needs no build step or `node_modules` at runtime.

**It must stay a single file.** CodeMirror 6 requires exactly one instance of
`@codemirror/state` across the whole graph; splitting it into multiple bundles
(or loading lang packages separately) breaks the editor at runtime.

## What's inside

- Core: `@codemirror/{state,view,commands,language,search,autocomplete}` + `@lezer/highlight`.
- First-party language grammars: rust, javascript/typescript/jsx, python, cpp,
  java, php, html, css, json, sql, markdown, xml, yaml, go.
- The `@codemirror/legacy-modes` long tail (c, c#, kotlin, scala, ruby, swift,
  shell, lua, perl, haskell, toml, dockerfile, and ~120 more).
- `languageForFilename(name)` — resolves a filename/extension to a language
  Extension (or `null` for plain text).
- Markdown is configured with GFM (`base: markdownLanguage` — tables,
  strikethrough, task lists) and `codeLanguages` wired to the same language
  table, so ```lang fences highlight with the real grammar for that language.

## Rebuilding

Requires `bun` (or swap in esbuild). The build entry lives outside the repo;
recreate it from the export/import list at the top of `codemirror.js`, or from
git history of this change. Then:

```sh
bun add @codemirror/state @codemirror/view @codemirror/commands \
        @codemirror/language @codemirror/search @codemirror/autocomplete \
        @lezer/highlight @codemirror/lang-{rust,javascript,python,cpp,java,php,html,css,json,sql,markdown,xml,yaml,go} \
        @codemirror/legacy-modes
bun build ./entry.js --format=esm --minify --outfile=codemirror.js
```

To add a language, import its pack/mode in `entry.js`, map its extension(s) in
`BY_EXT`, and rebuild.
