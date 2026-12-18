#!/usr/bin/env bash
# The Rust dev-tool set every machine should have: the source of truth, so it can be reinstalled
# after ~/.cargo is lost. Idempotent: installs only what's missing.
#
#   rust-tools.sh                 install what's missing (needs rustup)
#   rust-tools.sh --with-rustup   same, installing rustup first if absent (--profile minimal)
#   rust-tools.sh --check         list what's missing; exit 1 if anything is (installs nothing)
#   rust-tools.sh --list          print the set
#   rust-tools.sh --cargo-config  only write cargo's [net] git-fetch-with-cli (kit install --profile ops runs this)
#
# Honours CARGO_HOME and RUSTUP_HOME. Works on the default toolchain (stable if none is set).
set -euo pipefail

COMPONENTS=(clippy rustfmt rust-src llvm-tools-preview)
TARGETS=(wasm32-unknown-unknown wasm32-wasip1)
# crate[@version] binary. cargo-binstall comes first: it installs the rest.
# wasm-bindgen-cli is pinned to ~/qaction-editor/Cargo.lock's wasm-bindgen: the CLI must equal the
# crate version, or wasm-bindgen refuses the .wasm. Bump both together.
TOOLS=(
  "cargo-binstall cargo-binstall"
  "cargo-nextest cargo-nextest"
  "cargo-deny cargo-deny"
  "cargo-hakari cargo-hakari"
  "cargo-llvm-cov cargo-llvm-cov"
  "wasm-bindgen-cli@0.2.129 wasm-bindgen"
)

mode=install with_rustup=0
for a in "$@"; do
  case $a in
    --check) mode=check ;;
    --list) mode=list ;;
    --cargo-config) mode=config ;;
    --with-rustup) with_rustup=1 ;;
    -h|--help) sed -n '2,11s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "rust-tools.sh: unknown argument $a (see --help)" >&2; exit 2 ;;
  esac
done

self=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
cargo_home=${CARGO_HOME:-$HOME/.cargo}
orig_path=$PATH
export PATH="$cargo_home/bin:$PATH"
export RUSTUP_AUTO_INSTALL=0  # a check must never download a toolchain
cd /                          # no rust-toolchain.toml in reach picks a different toolchain

if [ "$mode" = list ]; then
  echo "rustup components: ${COMPONENTS[*]}"
  echo "targets: ${TARGETS[*]}"
  echo "cargo tools:"
  for t in "${TOOLS[@]}"; do echo "  ${t% *}"; done
  echo "cargo config: [net] git-fetch-with-cli = true in $cargo_home/config.toml"
  exit 0
fi

# cargo uses the system git, so ~/.gitconfig url rewrites (Spaces, repos.hutson.cloud, over SSH) cover git
# dependencies too. Never edits an existing [net] table; says what to add instead.
cargo_config() {
  local cfg=$cargo_home/config.toml
  mkdir -p "$cargo_home"
  if grep -q '^git-fetch-with-cli' "$cfg" 2>/dev/null; then :
  elif grep -q '^\[net\]' "$cfg" 2>/dev/null; then echo "note: add git-fetch-with-cli = true under [net] in $cfg"
  else printf '\n[net]\n# Use the system git, so ~/.gitconfig url rewrites apply (repos.hutson.cloud over SSH).\ngit-fetch-with-cli = true\n' >>"$cfg"
  fi
}
if [ "$mode" = config ]; then cargo_config; exit 0; fi

if ! command -v rustup >/dev/null 2>&1; then
  if [ "$mode" = install ] && [ "$with_rustup" = 1 ]; then
    echo "installing rustup (minimal profile)"
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs |
      sh -s -- -y --profile minimal --no-modify-path
  else
    echo "rust-tools.sh: rustup not found. Install it from https://rustup.rs, or rerun with --with-rustup" >&2
    exit 1
  fi
fi

# The toolchain everything is checked against: the default one.
toolchain=$(rustup default 2>/dev/null | awk 'NR==1{print $1}') || toolchain=""
if [ -z "$toolchain" ] || [ "$toolchain" = "error:" ]; then toolchain=""; fi

have_component() {  # installed names carry the host triple and drop "-preview"
  local n=${1%-preview}
  grep -qE "^$n(-|$)" <<<"$installed_components"
}
have_target() { grep -qxF "$1" <<<"$installed_targets"; }
have_tool() {  # $1 crate[@version], $2 binary
  command -v "$2" >/dev/null 2>&1 || return 1
  case $1 in *@*) grep -qw "${1#*@}" <<<"$("$2" --version 2>/dev/null)" ;; esac
}

scan() {
  missing=()
  if [ -z "$toolchain" ]; then
    missing+=("toolchain: no default (rustup default stable)")
    installed_components="" installed_targets=""
  else
    installed_components=$(rustup component list --installed --toolchain "$toolchain" 2>/dev/null || true)
    installed_targets=$(rustup target list --installed --toolchain "$toolchain" 2>/dev/null || true)
  fi
  local c t
  for c in "${COMPONENTS[@]}"; do have_component "$c" || missing+=("component: $c"); done
  for t in "${TARGETS[@]}"; do have_target "$t" || missing+=("target: $t"); done
  for t in "${TOOLS[@]}"; do have_tool "${t% *}" "${t#* }" || missing+=("tool: ${t% *}"); done
  if ! grep -q '^git-fetch-with-cli' "$cargo_home/config.toml" 2>/dev/null; then
    missing+=("cargo config: [net] git-fetch-with-cli = true in $cargo_home/config.toml")
  fi
}

if [ "$mode" = check ]; then
  scan
  if [ ${#missing[@]} -eq 0 ]; then echo "rust tools: all present ($toolchain)"; exit 0; fi
  echo "rust tools missing (run $self to install):"
  printf '  %s\n' "${missing[@]}"
  exit 1
fi

# ---- install ----
cargo_config
if [ -z "$toolchain" ]; then
  echo "installing stable toolchain (minimal profile)"
  rustup toolchain install stable --profile minimal
  rustup default stable
  toolchain=$(rustup default | awk 'NR==1{print $1}')
fi
scan

for c in "${COMPONENTS[@]}"; do
  have_component "$c" || rustup component add --toolchain "$toolchain" "$c"
done
for t in "${TARGETS[@]}"; do
  have_target "$t" || rustup target add --toolchain "$toolchain" "$t"
done

install_tool() {  # $1 crate[@version]: binstall, else build from source
  local crate=${1%@*} ver="" force=()
  case $1 in *@*) ver=${1#*@} ;; esac
  # a pinned tool at the wrong version is replaced, not skipped
  command -v "$2" >/dev/null 2>&1 && force=(--force)
  if [ "$crate" = cargo-binstall ]; then
    curl -L --proto '=https' --tlsv1.2 -sSf \
      https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh | bash ||
      cargo install --locked cargo-binstall
    return
  fi
  cargo binstall -y --locked "${force[@]}" "$crate${ver:+@$ver}" ||
    cargo install --locked "${force[@]}" "$crate" ${ver:+--version "$ver"}
}
for t in "${TOOLS[@]}"; do
  have_tool "${t% *}" "${t#* }" && { echo "ok: ${t% *}"; continue; }
  echo "installing ${t% *}"
  install_tool "${t% *}" "${t#* }"
done

scan
if [ ${#missing[@]} -ne 0 ]; then
  echo "rust-tools.sh: still missing after install:" >&2
  printf '  %s\n' "${missing[@]}" >&2
  exit 1
fi
echo "rust tools: all present ($toolchain)"
case ":$orig_path:" in
  *":$cargo_home/bin:"*) ;;
  *) echo "note: add $cargo_home/bin to PATH" ;;
esac
