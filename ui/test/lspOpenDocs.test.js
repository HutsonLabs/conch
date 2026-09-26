// Pins createOpenDocs (ui/src/lspStatus.js): which language servers the
// editor has opened each document on, so that closing its tab closes it
// there (lsp_close), and on no other host. The session that serves an SSH
// workspace gives a restarted daemon back only the documents still open, so
// a tab that closes without saying so is replayed for the life of the app.
import { test, expect } from "bun:test";
import { createOpenDocs } from "../src/lspStatus.js";

const box = { host: "box" };
const rs = { root: "/r", cmd: ["rust-analyzer"] };

test("a closed document names each server it was opened on, once", () => {
  const docs = createOpenDocs();
  docs.note("/r/a.rs", { ...rs, conn: box });
  docs.note("/r/a.rs", { ...rs, conn: box });
  docs.note("/r/a.rs", { root: "/r/sub", cmd: ["rust-analyzer"], conn: box });
  expect(docs.take("/r/a.rs", box)).toEqual([
    { ...rs, conn: box },
    { root: "/r/sub", cmd: ["rust-analyzer"], conn: box },
  ]);
  expect(docs.take("/r/a.rs", box)).toEqual([]);
});

test("the same path on another host, or on this machine, is another document", () => {
  const docs = createOpenDocs();
  docs.note("/r/a.rs", { ...rs, conn: box });
  docs.note("/r/a.rs", { ...rs, conn: null });
  expect(docs.take("/r/a.rs", { host: "other" })).toEqual([]);
  expect(docs.take("/r/a.rs", null)).toEqual([{ ...rs, conn: null }]);
  expect(docs.take("/r/a.rs", { host: "box" })).toEqual([{ ...rs, conn: box }]);
});

test("a document never opened closes nothing", () => {
  expect(createOpenDocs().take("/r/never.rs", null)).toEqual([]);
});
