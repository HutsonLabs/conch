#!/bin/sh
# Seed the fixture's git repo at $1 (run as `hut` by entrypoint.sh). POSIX sh
# only: it runs under busybox ash on Alpine and dash on Debian, and must
# produce byte-identical trees on both, because the conformance suite
# (src-tauri/tests/remote_conformance.rs) pins exact listings, contents,
# search hits and git status against it. Change a file here and those
# expectations change with it.
#
# What each entry is for:
#   .gitignore            ignores build/ and *.log (the `ignored` flag cases)
#   .hidden, .config/     hidden file and hidden directory
#   alpha.txt Beta.txt zeta.txt
#                         case-insensitive name ordering
#   notes with spaces.txt, café.txt
#                         names that need quoting / are not ASCII
#   utf8.txt              multibyte UTF-8 text
#   empty.txt             zero-byte file
#   data.bin              binary with NULs (read as bytes, skipped by search)
#   latin1.txt            valid text, invalid UTF-8
#   src/                  the search corpus, incl. a hit after an emoji
#                         (UTF-16 range offsets)
#   build/, debug.log     gitignored, each containing a search hit
#   node_modules/         excluded from listings by name
#   link-to-src, link-to-readme, broken-link
#                         directory, file, and dangling symlinks
#   git state             branch main; README.md modified, gone.txt deleted,
#                         staged.txt added to the index, new.txt untracked
set -eu

repo="${1:?usage: seed-repo.sh <dir>}"
rm -rf "$repo"
mkdir -p "$repo"
cd "$repo"

export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@hut.test
export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@hut.test
export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'

git init -q -b main .
git config core.autocrlf false

printf 'build/\n*.log\n' > .gitignore
printf 'hidden file\n' > .hidden
mkdir .config
printf '{}\n' > .config/settings.json
printf '# fixture repo\n' > README.md
printf 'alpha\n' > alpha.txt
printf 'beta\n' > Beta.txt
printf 'zeta\n' > zeta.txt
printf 'spaces\n' > 'notes with spaces.txt'
printf 'accent\n' > 'café.txt'
printf 'h\303\251llo w\303\266rld\n\346\227\245\346\234\254\350\252\236\n\360\237\216\211 party\n' > utf8.txt
: > empty.txt
printf '\000\001\002\377\376needle\000' > data.bin
printf 'caf\351\n' > latin1.txt

mkdir -p src/nested
cat > src/main.rs <<'RS'
fn main() {
    let needle = "Needle";
    // needles and NEEDLE
    println!("{}", needle);
}
// 🎉 needle after emoji
// needle1 needle22
RS
printf 'pub fn lib() {}\n' > src/lib.rs
printf 'needle deep\n' > src/nested/deep.txt

printf 'to be deleted\n' > gone.txt

git add -A
git commit -q -m 'fixture: initial'

# Ignored and excluded content is created after the commit so it is never
# tracked, whatever the ignore rules say.
mkdir -p build node_modules/pkg
printf 'needle in build\n' > build/out.txt
printf 'needle in log\n' > debug.log
printf 'needle in node_modules\n' > node_modules/pkg/index.js

ln -s src link-to-src
ln -s README.md link-to-readme
ln -s missing-target broken-link

# Working-tree changes for git status.
printf 'local edit\n' >> README.md
rm gone.txt
printf 'staged\n' > staged.txt
git add staged.txt
printf 'untracked\n' > new.txt
