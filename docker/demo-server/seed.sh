#!/bin/bash
# Seed the demo user's sample projects at $1 (run as `demo` on first start):
# something for the file tree, the editor, git changes and a terminal to show.
set -euo pipefail
root="${1:?usage: seed.sh <dir>}"
mkdir -p "$root/hello-hut/src"
cd "$root/hello-hut"

cat > README.md <<'MD'
# hello-hut

A small sample project on the term.hut demo server.

Open a terminal tab and try:

    python3 src/greet.py
    git log --oneline
    tmux -L hut ls
MD

cat > src/greet.py <<'PY'
"""Print a greeting for each name on the command line."""
import sys


def greet(name: str) -> str:
    return f"Hello, {name}! Welcome to term.hut."


if __name__ == "__main__":
    for name in sys.argv[1:] or ["reviewer"]:
        print(greet(name))
PY

cat > src/fib.py <<'PY'
def fib(n: int) -> list[int]:
    """The first n Fibonacci numbers."""
    out, a, b = [], 0, 1
    for _ in range(n):
        out.append(a)
        a, b = b, a + b
    return out


if __name__ == "__main__":
    print(fib(15))
PY

printf '__pycache__/\n*.log\n' > .gitignore

git init -q -b main
git -c user.name="term.hut demo" -c user.email="support@hutsonlabs.com" add -A
git -c user.name="term.hut demo" -c user.email="support@hutsonlabs.com" commit -q -m "hello-hut: a greeting and some Fibonacci numbers"
# A working-tree change, so the changes view has a diff to show.
printf '\n## Notes\n\nEdited on the demo server.\n' >> README.md
