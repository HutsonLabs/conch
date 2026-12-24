#!/bin/bash
# repo-standard: adopt scaffolds a working, gated repo and never overwrites.
set -uo pipefail
RS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/bin/repo-standard"
T=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$T"' EXIT
export HOME="$T/home"; mkdir -p "$HOME"
git config --global user.name test; git config --global user.email test@example.com
git config --global init.defaultBranch main

# The scaffolded hooks run these two: `bun run --cwd ui SCRIPT` (its scripts are `true`) and shellcheck. Where one
# isn't installed (the Linux CI images) a stand-in does.
mkdir -p "$T/bin" && export PATH="$T/bin:$PATH"
for tool in bun shellcheck; do
  command -v "$tool" >/dev/null || { printf '#!/bin/sh\nexit 0\n' >"$T/bin/$tool" && chmod +x "$T/bin/$tool"; }
done

fails=0
check() { if eval "$2"; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); fi; }

cd "$T" && git init -q repo && cd repo || exit 1
mkdir ui && echo '{"scripts":{"typecheck":"true","test":"true"}}' >ui/package.json && touch ui/bun.lock
printf '#!/bin/sh\necho hi\n' >run.sh && echo "# mine" >AGENTS.md
git add -A && git commit -qm init

"$RS" adopt . >/dev/null
check "adopt: check.sh created"             '[ -x scripts/check.sh ]'
check "adopt: bun steps detected"           'grep -q "bun run --cwd ui typecheck" scripts/check.sh'
check "adopt: shellcheck step"              'grep -q shellcheck scripts/check.sh'
check "adopt: existing AGENTS.md kept"      '[ "$(cat AGENTS.md)" = "# mine" ]'
check "adopt: hooksPath relative"           '[ "$(git config core.hooksPath)" = .githooks ]'
check "adopt: gitignore has .worktrees/"    'grep -qx ".worktrees/" .gitignore'
check "adopt: Spaces CI by default"         '[ -f .workflows/check.yml ] && [ ! -e .github/workflows/check.yml ] && [ ! -e .github/dependabot.yml ]'
check "adopt: Spaces CI is run-only"        '! grep -E "uses:" .workflows/check.yml | grep -v actions/checkout | grep -q .'
check "adopt: Spaces CI installs bun deps"  'grep -q "bun install --frozen-lockfile" .workflows/check.yml && grep -q "runs-on: macos" .workflows/check.yml'
"$RS" adopt . --forge github --only ci,dependabot >/dev/null
check "adopt --forge github: dependabot"    'grep -q "ecosystem: bun" .github/dependabot.yml && grep -q github-actions .github/dependabot.yml'
check "adopt --forge github: setup-bun"     'grep -q setup-bun .github/workflows/check.yml'
command -v actionlint >/dev/null && check "adopt: CI passes actionlint" 'actionlint .github/workflows/check.yml .workflows/check.yml'

echo "custom" >.editorconfig
"$RS" adopt . >/dev/null
check "adopt: second run is a no-op"        '[ "$(cat .editorconfig)" = custom ] && [ "$(grep -c "standard (devkit)" .gitignore)" = 1 ]'

git add -A
check "gate: clean commit passes hooks"     'git commit -qm "adopt standard" >/dev/null 2>&1'
echo "Generated with Claude Code" >notes.txt && git add notes.txt  # gate:allow-mention
check "gate: tool footer in file blocked"   '! git commit -qm notes >/dev/null 2>&1'
git rm -q --cached notes.txt && rm notes.txt
check "gate: trailer stripped from message" 'git commit -q --allow-empty -m "real change

Co-Authored-By: Claude <noreply@anthropic.com>" >/dev/null 2>&1 && ! git log -1 --format=%B | grep -qi co-authored'  # gate:allow-mention
check "adopt: .devkit.toml runs check.sh on main"  'grep -q "run = \"scripts/check.sh\"" .devkit.toml'
check "check.sh: passes" 'env -u CI scripts/check.sh >/dev/null 2>&1'
check "adopt: scripts/gate executable"     '[ -x scripts/gate ] && grep -q "^LANGS = \[.js., .shell.\]" scripts/gate'
check "gate: --help works"                  'scripts/gate --help >/dev/null'
check "gate: writes .gate.json with verdict" 'env -u CI scripts/gate --affected --json >/dev/null 2>&1; python3 -c "import json,sys; d=json.load(open(\".gate.json\")); sys.exit(0 if isinstance(d[\"ok\"], bool) and all(set(s) == {\"name\",\"ok\",\"seconds\",\"first_error\"} for s in d[\"steps\"]) else 1)"'
check "gate: output ignored"                'git check-ignore -q .gate.json && git check-ignore -q .gate/x'
check "audit: gate Y, run-index - for own AGENTS.md" '"$RS" audit . | awk "NR==1{for(i=1;i<=NF;i++)c[\$i]=i} NR==2{print \$c[\"gate\"], \$c[\"run-index\"]}" | grep -qx "Y -"'
cp "$(dirname "$RS")/../standard/templates/AGENTS.md" AGENTS.md
check "audit: markers only is ~"            '"$RS" audit . | awk "NR==1{for(i=1;i<=NF;i++)c[\$i]=i} NR==2{print \$c[\"run-index\"]}" | grep -qx "~"'
printf '\n[[check]]\nname = "commands"\ninputs = ["commands.toml"]\nrun = "scripts/gen-commands --check AGENTS.md"\n' >>.devkit.toml
check "audit: a [[check]] keeps it fresh: Y" '"$RS" audit . | awk "NR==1{for(i=1;i<=NF;i++)c[\$i]=i} NR==2{print \$c[\"run-index\"]}" | grep -qx Y'
git checkout -q -- AGENTS.md .devkit.toml
check "audit: repo reports hooks Y"         '"$RS" audit . | awk "NR==2{print \$5}" | grep -qx Y'

echo
[ "$fails" = 0 ] && echo "all tests passed" || { echo "$fails test(s) failed"; exit 1; }
