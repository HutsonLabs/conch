// Curated snippets per language (pure data; no DOM, no CodeMirror).
//
// Templates use CodeMirror's snippet syntax: `${1:name}` is a field with
// placeholder text (Tab moves through them in number order, same-numbered
// fields edit together), `${}` is the final stop the caret lands on. A leading
// tab on a template line is the editor's indent unit, not a literal tab —
// CM rewrites it against the line the snippet lands on.
//
// What is *not* here, on purpose: the constructs @codemirror/lang-javascript,
// lang-python and lang-go already contribute (JS: function/for/do/while/
// try/if/class/import/const/var; Python: def/for/while/if/try/class/import/
// from; Go: func/for/if/switch/select/type/import/var/const; TS adds
// interface/type/enum). Those sources are live in the editor, and CM's
// completion list keys duplicates on `apply` identity, so a second `for`
// from here would show up as two identical rows. These sets complement the
// packs; Rust, shell, markdown and Dockerfile get full sets because their
// grammars ship none. completion.js turns each row into a snippetCompletion.
import { fenceKey } from "./fenceLang.js";

const s = (label, detail, template) => Object.freeze({ label, detail, template });

/// Offered in every file, whatever the language.
export const GENERIC = Object.freeze([
  s("todo", "todo marker", "TODO: ${}"),
  s("fixme", "fixme marker", "FIXME: ${}"),
]);

const JS = [
  s("fn", "function", "function ${1:name}(${2:params}) {\n\t${}\n}"),
  s("afn", "async function", "async function ${1:name}(${2:params}) {\n\t${}\n}"),
  s("arrow", "arrow function", "const ${1:name} = (${2:params}) => {\n\t${}\n};"),
  s("log", "console.log", "console.log(${});"),
  s("error", "console.error", "console.error(${});"),
  s("test", "test block", 'test("${1:describes it}", () => {\n\t${}\n});'),
  s("describe", "describe block", 'describe("${1:unit}", () => {\n\t${}\n});'),
  s("timeout", "setTimeout", "setTimeout(() => {\n\t${}\n}, ${1:ms});"),
  s("promise", "new Promise", "new Promise((resolve, reject) => {\n\t${}\n})"),
  s("export", "export const", "export const ${1:name} = ${};"),
];

const TS = [
  s("importtype", "import type", 'import type { ${1:Name} } from "${2:module}";${}'),
  s("tfn", "function with return type", "function ${1:name}(${2:params}): ${3:void} {\n\t${}\n}"),
  s("record", "Record<K, V>", "Record<${1:string}, ${2:unknown}>${}"),
];

const PY = [
  s("main", "entry point guard", 'if __name__ == "__main__":\n\t${1:main()}${}'),
  s("with", "with block", "with ${1:open(path)} as ${2:f}:\n\t${}"),
  s("adef", "async function", "async def ${1:name}(${2}):\n\t${}"),
  s("init", "constructor", "def __init__(self${1:, args}):\n\t${}"),
  s("prop", "property", "@property\ndef ${1:name}(self):\n\treturn ${}"),
  s("dataclass", "dataclass", "@dataclass\nclass ${1:Name}:\n\t${2:field}: ${3:type}${}"),
  s("lambda", "lambda", "lambda ${1:x}: ${}"),
  s("comp", "list comprehension", "[${1:x} for ${1:x} in ${2:items}]${}"),
  s("print", "print", "print(${})"),
  s("test", "test function", "def test_${1:name}():\n\t${}"),
];

const RS = [
  s("fn", "function", "fn ${1:name}(${2}) {\n\t${}\n}"),
  s("pfn", "public function", "pub fn ${1:name}(${2}) {\n\t${}\n}"),
  s("main", "fn main", "fn main() {\n\t${}\n}"),
  s("impl", "impl block", "impl ${1:Type} {\n\t${}\n}"),
  s("implt", "trait impl", "impl ${1:Trait} for ${2:Type} {\n\t${}\n}"),
  s("match", "match", "match ${1:value} {\n\t${2:pattern} => ${},\n}"),
  s("struct", "struct", "struct ${1:Name} {\n\t${}\n}"),
  s("enum", "enum", "enum ${1:Name} {\n\t${2:Variant},${}\n}"),
  s("if", "if block", "if ${1:cond} {\n\t${}\n}"),
  s("iflet", "if let", "if let ${1:Some(x)} = ${2:value} {\n\t${}\n}"),
  s("for", "for loop", "for ${1:item} in ${2:iter} {\n\t${}\n}"),
  s("while", "while loop", "while ${1:cond} {\n\t${}\n}"),
  s("loop", "loop", "loop {\n\t${}\n}"),
  s("test", "test function", "#[test]\nfn ${1:name}() {\n\t${}\n}"),
  s("tests", "test module", "#[cfg(test)]\nmod tests {\n\tuse super::*;\n\n\t${}\n}"),
  s("println", "println!", 'println!("${1}");${}'),
  s("derive", "derive attribute", "#[derive(${1:Debug, Clone})]${}"),
];

const GO = [
  s("iferr", "if err != nil", "if err != nil {\n\treturn ${1:err}\n}${}"),
  s("struct", "struct type", "type ${1:Name} struct {\n\t${}\n}"),
  s("iface", "interface type", "type ${1:Name} interface {\n\t${}\n}"),
  s("main", "func main", "func main() {\n\t${}\n}"),
  s("test", "test function", "func Test${1:Name}(t *testing.T) {\n\t${}\n}"),
  s("println", "fmt.Println", "fmt.Println(${})"),
  s("printf", "fmt.Printf", 'fmt.Printf("${1:%v}\\n", ${2})${}'),
  s("errorf", "wrap an error", 'fmt.Errorf("${1:context}: %w", err)${}'),
  s("go", "goroutine", "go func() {\n\t${}\n}()"),
  s("defer", "defer", "defer ${1:fn}()${}"),
];

const SH = [
  s("shebang", "bash header", "#!/usr/bin/env bash\nset -euo pipefail\n${}"),
  s("if", "if block", "if ${1:[ condition ]}; then\n\t${}\nfi"),
  s("ifelse", "if / else block", "if ${1:[ condition ]}; then\n\t${2}\nelse\n\t${}\nfi"),
  s("for", "for loop", "for ${1:item} in ${2:list}; do\n\t${}\ndone"),
  s("while", "while loop", "while ${1:[ condition ]}; do\n\t${}\ndone"),
  s("case", "case statement", "case ${1:word} in\n\t${2:pattern})\n\t\t${}\n\t\t;;\nesac"),
  s("func", "function", "${1:name}() {\n\t${}\n}"),
  s("heredoc", "heredoc", "cat <<'EOF'\n${}\nEOF"),
];

const MD = [
  s("link", "link", "[${1:text}](${2:url})${}"),
  s("image", "image", "![${1:alt}](${2:src})${}"),
  s("code", "code fence", "```${1:lang}\n${}\n```"),
  s("table", "table", "| ${1:Column} | ${2:Column} |\n| --- | --- |\n| ${} |  |"),
  s("task", "task item", "- [ ] ${}"),
  s("details", "collapsible section", "<details>\n<summary>${1:Summary}</summary>\n\n${}\n\n</details>"),
];

const DOCKERFILE = [
  s("from", "FROM", "FROM ${1:image}:${2:tag}${}"),
  s("run", "RUN", "RUN ${}"),
  s("copy", "COPY", "COPY ${1:src} ${2:dest}${}"),
  s("workdir", "WORKDIR", "WORKDIR ${}"),
  s("env", "ENV", "ENV ${1:KEY}=${2:value}${}"),
  s("cmd", "CMD", 'CMD ["${1:executable}"]${}'),
];

/// Snippet set key → rows. Keys are the extension keys the editor's language
/// table uses (fenceLang.js normalizes spelled-out names onto them).
export const SNIPPETS = Object.freeze({
  js: Object.freeze(JS),
  ts: Object.freeze(TS),
  py: Object.freeze(PY),
  rs: Object.freeze(RS),
  go: Object.freeze(GO),
  sh: Object.freeze(SH),
  md: Object.freeze(MD),
  dockerfile: Object.freeze(DOCKERFILE),
});

// A set that is another set plus its own rows.
const EXTENDS = { ts: "js" };

// Extension keys that share a set. Anything already a SNIPPETS key maps to
// itself; the rest of the language table's aliases (jsx → js, tsx → ts, …)
// land here.
const SET_ALIAS = {
  mjs: "js", cjs: "js", jsx: "js",
  tsx: "ts", mts: "ts", cts: "ts",
  pyw: "py", pyi: "py",
  zsh: "sh", fish: "sh",
  mdx: "md",
};

// Basenames with no extension that still have a set.
const BY_NAME = {
  dockerfile: "dockerfile",
  ".bashrc": "sh", ".zshrc": "sh", ".bash_profile": "sh", ".zprofile": "sh", ".profile": "sh",
};

/// Normalize any spelling ("Python", "tsx", "bash") onto a SNIPPETS key, or
/// null when no set exists for it.
export function snippetKey(key) {
  const k = fenceKey(key);
  if (!k) return null;
  const resolved = SET_ALIAS[k] ?? k;
  return Object.prototype.hasOwnProperty.call(SNIPPETS, resolved) ? resolved : null;
}

/// Which set a file gets, from its name alone — the same basename-then-
/// extension order the editor's languageForFilename uses. Null for plain text
/// and anything without a set.
export function snippetKeyForPath(path) {
  if (!path) return null;
  const base = String(path).split(/[\\/]/).pop().toLowerCase();
  if (BY_NAME[base]) return BY_NAME[base];
  const dot = base.lastIndexOf(".");
  if (dot < 0) return null;
  return snippetKey(base.slice(dot + 1));
}

/// The rows for a language key: its own set, then the set it extends, then
/// the generic ones. Always a fresh array; the rows themselves are frozen.
export function snippetsFor(key) {
  const out = [];
  for (let k = snippetKey(key); k; k = EXTENDS[k]) out.push(...SNIPPETS[k]);
  out.push(...GENERIC);
  return out;
}
