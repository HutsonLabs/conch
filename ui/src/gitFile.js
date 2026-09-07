// Per-file git calls the editor makes on the file's own host (#61). Thin
// invoke wrappers only — the parsing lives in gitGutter.js, so it stays
// testable without Tauri.
import { invoke } from "./tauri.js";

/// `git diff -U0` of one file against the index, run in `root` on `conn`'s
/// host (null = local). Untracked files diff to "" — the gutter shows nothing
/// for them, by design: an all-green column says nothing a reader doesn't
/// already know.
export const gitGutterDiff = ({ root, file, conn }) =>
  invoke("git_gutter_diff", { path: root, file, conn });
