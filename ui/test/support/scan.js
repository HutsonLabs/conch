// Source scanning for the removal suites (noPeer.test.js,
// noFleetNotify.test.js): a feature that was taken out stays out only if the
// code that named it is gone, and "gone" has to mean the code, not the
// comments that explain why something else exists.
//
// `split` reads a module into two views at the same offsets — the code with
// every comment blanked, and the comments with everything else blanked — and
// `words` splits identifiers and string literals into lowercase words
// (`addPeerFolder` → add, peer, folder; `"peer://anchors"` → peer, anchors),
// so a scan can match a word only where it is code. Not a test file: bun only
// runs *.test.js, and this is imported by them.
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

export const SRC = join(import.meta.dir, "../../src");
export const UI = join(import.meta.dir, "../..");
export const REPO = join(import.meta.dir, "../../..");

/// `ident` split into lowercase words: at non-alphanumerics and CamelCase
/// humps.
export function words(ident) {
  return ident
    .split(/[^A-Za-z0-9]+/)
    .flatMap((part) => part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/// `src` split in two at the same offsets: `code`, with every comment
/// blanked, and `comments`, with everything but the comments blanked
/// (newlines kept in both, so line numbers hold). Strings, template literals
/// and regex literals are code; a `/` starts a regex where an expression may
/// start, the usual heuristic.
export function split(src) {
  let out = "";
  let notes = "";
  let i = 0;
  let prev = ""; // the last significant character of code
  const blank = (s) => s.replace(/[^\n]/g, " ");
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    if (two === "//") {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      out += blank(src.slice(i, stop));
      notes += src.slice(i, stop);
      i = stop;
    } else if (two === "/*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += blank(src.slice(i, stop));
      notes += src.slice(i, stop);
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      notes += blank(src.slice(i, j + 1));
      i = j + 1;
      prev = c;
    } else if (c === "/" && regexMayStart(prev, out)) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") j += 2;
        else if (src[j] === "[") (inClass = true), j++;
        else if (src[j] === "]") (inClass = false), j++;
        else if (src[j] === "/" && !inClass) break;
        else j++;
      }
      out += src.slice(i, j + 1);
      notes += blank(src.slice(i, j + 1));
      i = j + 1;
      prev = "/";
    } else {
      out += c;
      notes += blank(c);
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  return { code: out, comments: notes };
}

export const stripComments = (src) => split(src).code;

/// Whether a `/` after `prev` (the last code character) and `out` (the code
/// so far) starts a regex literal rather than dividing.
const regexMayStart = (prev, out) =>
  prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /\b(return|typeof|case)$/.test(out.trimEnd());

/// Every module in ui/src (recursively), as { file, code, comments }, `file`
/// relative to ui/src.
export function modules() {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) out.push({ file: p.slice(SRC.length + 1), ...split(readFileSync(p, "utf8")) });
    }
  };
  walk(SRC);
  return out;
}

/// One module of ui/src by name, split.
export const module = (name) => ({ file: name, ...split(readFileSync(join(SRC, name), "utf8")) });

/// Every word-bearing token in `code`, with its line number.
export function tokens(code) {
  const out = [];
  code.split("\n").forEach((line, n) => {
    for (const tok of line.match(/[A-Za-z0-9_$]+/g) ?? []) out.push({ line: n + 1, tok });
  });
  return out;
}

/// Every module specifier `code` imports, statically or dynamically.
export function imports(code) {
  return [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'`]([^"'`]+)["'`]/g)].map((m) => m[1]);
}
