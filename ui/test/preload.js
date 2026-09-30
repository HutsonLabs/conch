// See bunfig.toml: CodeMirror is loaded here, before any suite stubs
// `document`, so every suite gets the same module whatever the file order.
await import("../vendor/codemirror/codemirror.js");
