#!/usr/bin/env bash
# kit's CLI suite (kit/tests, Python's unittest: Python only runs the tests) against the kit binary
# (src-tauri/crates/hut-kit): builds it, then runs every test module with KIT_BIN=<binary>, which
# KitCase.kit() execs. Prints one line per test module, then the failures.
#
#   scripts/kit-parity.sh                  # every module, 4 at a time
#   scripts/kit-parity.sh -j 1 test_merge  # some modules, one at a time
#   scripts/kit-parity.sh --release        # a release build
#   scripts/kit-parity.sh --profile kit    # the size-tuned build install.sh installs
#
# PYTHON picks the interpreter (default /opt/homebrew/bin/python3, else python3 on PATH).
set -euo pipefail
cd "$(dirname "$0")/.."

profile=debug jobs=4 modules=()
while (($#)); do
  case "$1" in
    --release) profile=release ;;
    --profile) profile=$2; shift ;;
    -j) jobs=$2; shift ;;
    -j*) jobs=${1#-j} ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    -*) echo "kit-parity: unknown option $1" >&2; exit 2 ;;
    *) modules+=("${1%.py}") ;;
  esac
  shift
done

py=${PYTHON:-}
[[ -n $py ]] || { [[ -x /opt/homebrew/bin/python3 ]] && py=/opt/homebrew/bin/python3; } || py=$(command -v python3)

flags=(); [[ $profile == debug ]] || flags=(--profile "$profile")
cargo build --manifest-path src-tauri/Cargo.toml -p hut-kit --bin kit ${flags[@]+"${flags[@]}"} >&2
target=${CARGO_TARGET_DIR:-src-tauri/target}
[[ $target == /* ]] || target=$PWD/$target
export KIT_BIN=$target/$profile/kit
echo "KIT_BIN=$KIT_BIN ($("$KIT_BIN" --version)), $("$py" --version)" >&2

exec "$py" - "$jobs" ${modules[@]+"${modules[@]}"} <<'EOF'
import concurrent.futures, os, re, subprocess, sys, time
from pathlib import Path

tests = Path("kit/tests").resolve()
jobs, wanted = int(sys.argv[1]), sys.argv[2:]
modules = wanted or sorted(p.stem for p in tests.glob("test_*.py"))

def run(mod):
    t = time.monotonic()
    r = subprocess.run([sys.executable, "-m", "unittest", "-v", mod], cwd=tests, stdin=subprocess.DEVNULL,
                       capture_output=True, text=True)
    out = r.stderr + r.stdout
    ran = re.search(r"^Ran (\d+) tests?", out, re.M)
    bad = re.findall(r"^(?:FAIL|ERROR): (\S+)", out, re.M)
    return mod, r.returncode, int(ran.group(1)) if ran else 0, bad, out, time.monotonic() - t

failed, total = [], 0
with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, jobs)) as pool:
    for mod, code, n, bad, out, secs in pool.map(run, modules):
        total += n
        if code == 0:
            print(f"ok   {mod} ({n} tests, {secs:.0f}s)", flush=True)
        else:
            print(f"FAIL {mod} ({n} tests, {len(bad)} failed: {', '.join(bad) or 'see log'}; {secs:.0f}s)", flush=True)
            failed.append((mod, out))
for mod, out in failed:
    print(f"\n===== {mod} =====\n{out.rstrip()}")
print(f"\n{total} tests in {len(modules)} modules: {'all passed' if not failed else f'{len(failed)} module(s) failed'}"
      f" (KIT_BIN={os.environ['KIT_BIN']})")
sys.exit(1 if failed else 0)
EOF
