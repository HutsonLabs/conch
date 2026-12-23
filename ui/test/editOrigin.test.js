// Pins editOrigin (ui/src/workspaceEdit.js): which machine a server-pushed
// `lsp://apply-edit` is applied on. A host's conch-server names the host it
// came from as `conn`, so an edit that arrives after the user switched
// workspaces still lands on the files it was computed against.
import { test, expect } from "bun:test";
import { editOrigin } from "../src/workspaceEdit.js";

const edit = { changes: { "file:///r/a.rs": [] } };

test("an edit that names its host is applied there, whatever is in front", () => {
  expect(editOrigin({ ...edit, conn: { host: "box" } }, { host: "active" })).toEqual({ edit, conn: { host: "box" } });
});

test("an edit naming conn null is this machine's", () => {
  expect(editOrigin({ ...edit, conn: null }, { host: "active" })).toEqual({ edit, conn: null });
});

test("an edit that names no conn is the active workspace's, as before", () => {
  expect(editOrigin(edit, { host: "active" })).toEqual({ edit, conn: { host: "active" } });
  expect(editOrigin(edit, null)).toEqual({ edit, conn: null });
});
