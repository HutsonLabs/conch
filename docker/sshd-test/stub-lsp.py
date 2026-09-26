#!/usr/bin/env python3
"""A tiny, deterministic language server for the remote conformance suite.

Installed in the sshd fixture images as `hut-stub-lsp`, and run from this
repo path by the local suites. The suite pins what the app's LSP client does
with a server's answers (framing, document sync, position handling, the
`lsp://diagnostics` event), so the answers must never depend on anything but
the document text. A real server (rust-analyzer, …) would make every case
depend on its version and its indexing time.

Behavior, over stdio with LSP's Content-Length framing:

    initialize            hover + full text sync, serverInfo hut-stub-lsp
    didOpen / didChange   publishDiagnostics for the document: one warning
                          per "TODO" in the text, ranged over the word, with
                          message "TODO at <line>:<character>"
    textDocument/hover    the identifier under the cursor, as markdown
                          "`<word>`" with its range, or null off a word.
                          Positions are UTF-16 code units, LSP's default.
    textDocument/definition
                          the first occurrence of the identifier under the
                          cursor in the same document, as one Location, or
                          null off a word
    shutdown / exit       the usual
    anything else         a request gets result null, a notification nothing

Every range is in UTF-16 units, so a case can put the cursor after an emoji
and check that the client counted the same way.

With HUT_STUB_LSP_LOG set, every message received is appended to that file
as one line, "<pid> <method>", so a suite can count handshakes (the
initialize-once rule) and see document sync and shutdown arrive.
"""

import json
import os
import re
import sys

WORD = re.compile(r"[A-Za-z0-9_]+")


def read_message(stream):
    """One framed message, or None at EOF."""
    length = None
    while True:
        line = stream.readline()
        if not line:
            return None
        line = line.strip()
        if not line:
            break
        name, _, value = line.decode("ascii").partition(":")
        if name.lower() == "content-length":
            length = int(value.strip())
    body = stream.read(length or 0)
    return json.loads(body)


def send(msg):
    body = json.dumps(msg, ensure_ascii=False).encode()
    sys.stdout.buffer.write(b"Content-Length: %d\r\n\r\n" % len(body) + body)
    sys.stdout.buffer.flush()


def utf16_len(s):
    return len(s.encode("utf-16-le")) // 2


def utf16_to_index(line, character):
    """The str index of UTF-16 offset `character` in `line`."""
    units = 0
    for i, ch in enumerate(line):
        if units >= character:
            return i
        units += utf16_len(ch)
    return len(line)


def diagnostics(text):
    out = []
    for n, line in enumerate(text.split("\n")):
        for m in re.finditer("TODO", line):
            start = utf16_len(line[: m.start()])
            out.append({
                "range": {
                    "start": {"line": n, "character": start},
                    "end": {"line": n, "character": start + 4},
                },
                "severity": 2,
                "source": "hut-stub-lsp",
                "message": f"TODO at {n}:{start}",
            })
    return out


def word_at(text, line_no, character):
    """(word, range) of the identifier at the position, or None."""
    lines = text.split("\n")
    if line_no >= len(lines):
        return None
    line = lines[line_no]
    at = utf16_to_index(line, character)
    for m in WORD.finditer(line):
        if m.start() <= at < m.end():
            start = utf16_len(line[: m.start()])
            return m.group(), {
                "start": {"line": line_no, "character": start},
                "end": {"line": line_no, "character": start + utf16_len(m.group())},
            }
    return None


def hover(text, line_no, character):
    found = word_at(text, line_no, character)
    if found is None:
        return None
    word, rng = found
    return {"contents": {"kind": "markdown", "value": f"`{word}`"}, "range": rng}


def definition(uri, text, line_no, character):
    found = word_at(text, line_no, character)
    if found is None:
        return None
    word = found[0]
    pattern = re.compile(r"(?<![A-Za-z0-9_])" + re.escape(word) + r"(?![A-Za-z0-9_])")
    for n, line in enumerate(text.split("\n")):
        m = pattern.search(line)
        if m:
            start = utf16_len(line[: m.start()])
            return {"uri": uri, "range": {
                "start": {"line": n, "character": start},
                "end": {"line": n, "character": start + utf16_len(word)},
            }}
    return None


def log(method):
    path = os.environ.get("HUT_STUB_LSP_LOG")
    if path:
        with open(path, "a") as f:
            f.write(f"{os.getpid()} {method}\n")


def main():
    docs = {}
    stdin = sys.stdin.buffer
    while True:
        msg = read_message(stdin)
        if msg is None:
            return
        method = msg.get("method")
        params = msg.get("params") or {}
        log(method if method is not None else "response")
        if method == "initialize":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {
                "capabilities": {"hoverProvider": True, "textDocumentSync": 1},
                "serverInfo": {"name": "hut-stub-lsp"},
            }})
        elif method in ("textDocument/didOpen", "textDocument/didChange"):
            uri = params["textDocument"]["uri"]
            if method == "textDocument/didOpen":
                docs[uri] = params["textDocument"]["text"]
            else:
                docs[uri] = params["contentChanges"][-1]["text"]
            send({"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics",
                  "params": {"uri": uri, "diagnostics": diagnostics(docs[uri])}})
        elif method == "textDocument/hover":
            text = docs.get(params["textDocument"]["uri"], "")
            pos = params["position"]
            send({"jsonrpc": "2.0", "id": msg["id"],
                  "result": hover(text, pos["line"], pos["character"])})
        elif method == "textDocument/definition":
            uri = params["textDocument"]["uri"]
            pos = params["position"]
            send({"jsonrpc": "2.0", "id": msg["id"],
                  "result": definition(uri, docs.get(uri, ""), pos["line"], pos["character"])})
        elif method == "exit":
            return
        elif "id" in msg and method is not None:
            send({"jsonrpc": "2.0", "id": msg["id"], "result": None})


if __name__ == "__main__":
    main()
