# Vendored CodeMirror 6

`codemirror.js` is a single pre-built ESM bundle of CodeMirror 6 used by the
Editor view (`ui/src/editor.js`). It is vendored — like `ui/vendor/xterm` — so
the frontend needs no build step or `node_modules` at runtime.

**It must stay a single file.** CodeMirror 6 requires exactly one instance of
`@codemirror/state` across the whole graph; splitting it into multiple bundles
(or loading lang packages separately) breaks the editor at runtime.

## What's inside

- Core: `@codemirror/{state,view,commands,language,search,autocomplete,lint}` + `@lezer/highlight`.
- Keymap presets: `@replit/codemirror-vim` (`vim`, `Vim`) and `@replit/codemirror-emacs` (`emacs`).
- First-party language grammars: rust, javascript/typescript/jsx, python, cpp,
  java, php, html, css, json, sql, markdown, xml, yaml, go.
- The `@codemirror/legacy-modes` long tail (c, c#, kotlin, scala, ruby, swift,
  shell, lua, perl, haskell, toml, dockerfile, and ~120 more).
- `languageForFilename(name)` — resolves a filename/extension to a language
  Extension (or `null` for plain text).
- `highlightTree` (from `@lezer/highlight`) — used by the chat panel
  (`ui/src/codeBlocks.js`) to highlight fenced code blocks without spinning up
  an editor view.
- Markdown is configured with GFM (`base: markdownLanguage` — tables,
  strikethrough, task lists) and `codeLanguages` wired to the same language
  table (fence aliases live in `ui/src/fenceLang.js`, shared with the chat
  renderer), so ```lang fences highlight with the real grammar.

## Rebuilding

Requires `bun` (or swap in esbuild). The build entry is `entry.build.js` in
this directory (it imports `ui/src/fenceLang.js` — build from here so the
relative path resolves). Then:

```sh
bun add @codemirror/state @codemirror/view @codemirror/commands \
        @codemirror/language @codemirror/search @codemirror/autocomplete \
        @codemirror/lint @replit/codemirror-vim @replit/codemirror-emacs \
        @lezer/highlight @codemirror/lang-{rust,javascript,python,cpp,java,php,html,css,json,sql,markdown,xml,yaml,go} \
        @codemirror/legacy-modes
bun build ./entry.build.js --format=esm --minify --outfile=codemirror.js
```

Afterwards remove the temporary `package.json`, `bun.lock`, and
`node_modules` — only `codemirror.js` and `entry.build.js` are vendored.

To add a language, import its pack/mode in `entry.build.js`, map its
extension(s) in `BY_EXT`, and rebuild.
