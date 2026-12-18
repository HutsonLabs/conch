#!/usr/bin/env python3
"""Create the Spaces issues for design/plans/conch-direct.html.

Get-or-create (kit spaces issue create is idempotent by title), so a rerun
prints the same numbers. Issues are created in landing order and each body's
"Depends on" names the real issue numbers.

    python3 -I scripts/conch-direct-issues.py            # create
    python3 -I scripts/conch-direct-issues.py --dry-run  # print bodies only
"""
import json
import subprocess
import sys

MILESTONE = "Direct · conch-server post-quantum link"
PLAN = "design/plans/conch-direct.html"
CARGO = "cargo test --manifest-path src-tauri/Cargo.toml"

# (plan id, phase, title, body, depends-on plan ids, acceptance [(text, command or None)])
ISSUES = [
    ("1", 0, "Spike: rustls PQ-only TLS with pinned keys on both ends",
     "Loopback client/server pair in hut-client tests using rustls 0.23 + aws-lc-rs with `kx_groups = [X25519MLKEM768]` and TLS 1.3 only. Pin Ed25519 keys both ways: try raw public keys (RFC 7250) first; if the API is too rough, use self-signed certs pinned by SPKI hash. Record the choice in the plan (D2). Test-only, no product code.",
     [], [("Handshake negotiates X25519MLKEM768", f"{CARGO} -p hut-client direct_spike"),
          ("Classical-only peer and unpinned key are both refused", None)]),
    ("2", 0, "Spike: one direct port serving several host accounts",
     "Decide how one listener port reaches each account's daemon: a small root-owned front (systemd socket / LaunchDaemon) that hands the authenticated connection to the account's daemon, versus a port per account. Prototype + a short design note appended to the plan (R4). Decides the shape of the sudo install step.",
     [], [("Design note added to the plan under R4", None)]),
    ("3", 0, "Rewrite tests/no_peer.rs for D1: device keys and discovery allowed, approvals/invites/peer RPC still forbidden",
     "Owner decision 2026-12-18 (plan D1) reverses part of 2026-09-26: device keys, discovery (mDNS, tailnet peers) and the TLS listener are allowed. Still forbidden: device-to-device approval, invites, pairing codes, peer RPC. Log D1–D10 in docs/plans/remote-server.md's coordinator log.",
     [], [("no_peer suite passes", f"{CARGO} --test no_peer")]),
    ("4", 1, "hut-proto: key and fingerprint types, `direct` cap, identity and admission messages",
     "Key and fingerprint types with an algorithm tag (so ML-DSA can replace Ed25519 later), the `direct` capability name, the `identity --json` schema, admission messages (account key challenge, account password), and the `authorized_devices` line format. Types + round-trip tests only.",
     ["1"], [("Round-trip tests pass", f"{CARGO} -p hut-proto")]),
    ("5", 1, "conch-server: identity key and `identity --json`",
     "Server identity key made on first run (0600, in the server data dir, kept across versions). `conch-server identity --json` prints public key, fingerprint, addresses, port and whether direct is on. Unused by the app yet.",
     ["4"], [("identity tests pass", f"{CARGO} -p hut-server identity")]),
    ("6", 1, "conch-server: `devices add|list|revoke`",
     "authorized_devices store: atomic writes, private-file check (same rule as remote.server_dir), label/enrolled-at/enrolled-via per line. Revoke closes that device's live connections once the listener exists.",
     ["4"], [("devices tests pass", f"{CARGO} -p hut-server devices")]),
    ("7", 1, "App: device key (Keychain on macOS/iOS, 0600 file on Linux)",
     "Ed25519 device key, created on first use. Shown in Settings ▸ Remote and in `conch remote doctor`.",
     ["4"], [("device key tests pass", f"{CARGO} -p term-hut device_key")]),
    ("8", 1, "conch-server: `service install|uninstall|status` that survives reboots",
     "Linux: systemd --user unit + `loginctl enable-linger`. macOS: LaunchDaemon with UserName set to the account (a LaunchAgent doesn't start after a reboot until login; plan R1). No idle exit in service mode. Verify on dev box and mini.",
     [], [("service tests pass", f"{CARGO} -p hut-server service"),
          ("Server is up after a reboot of dev box and mini with nobody logged in", None)]),
    ("9", 1, "App: sudo step in the install (admin password prompt; no sudo stops the install)",
     "Prompt for the admin password and run the service install with `sudo -S` over the install SSH channel; the password is never stored or logged. No sudo for the account → the install stops cleanly and leaves nothing on the host. Behind `remote.direct`.",
     ["2", "8"], [("install tests pass", f"{CARGO} -p term-hut remote::install")]),
    ("10", 2, "conch-server: post-quantum TLS listener on all interfaces",
     "Listener on all interfaces (port `direct.port`, default 7488), X25519MLKEM768 only, device-key check, then relay into the daemon exactly as the tailnet listener does. Advertises the `direct` cap. Nothing is served before admission.",
     ["2", "5", "6"], [("listener tests pass", f"{CARGO} -p hut-server direct"),
                       ("Classical-only client is refused", None)]),
    ("11", 2, "Admission by host-account key (authorized_keys, bound to the TLS session)",
     "A new device signs a challenge bound to the TLS session (exporter) with a key whose public half is in the account's ~/.ssh/authorized_keys. Honor `from=`/`restrict`; refuse `command=` keys. On success add the device key to authorized_devices.",
     ["10"], [("admission tests pass (wrong key, command= key, replay on another session)", f"{CARGO} -p hut-server admission_key")]),
    ("12", 2, "Admission by host-account password",
     "Password sent inside the PQ TLS link, checked by the host for that account (Linux: PAM via unix_chkpwd; macOS: OpenDirectory). Rate-limited and logged. The device shows the server fingerprint before sending a password to a first-seen server (plan R2).",
     ["10"], [("admission tests pass", f"{CARGO} -p hut-server admission_password")]),
    ("13", 2, "hut-client: DirectTransport",
     "Parallel dial of known addresses (3 s budget, last good first), PQ-only provider, pinned server key, same opener/resume as TailnetTransport. Errors in user words (\"host offered no post-quantum key exchange\", \"server key changed\").",
     ["1", "4"], [("transport tests pass (wrong key, classical peer, revoked device, resume after drop)", f"{CARGO} -p hut-client direct")]),
    ("14", 2, "App: install enrolls the device and verifies a direct route; ProxyJump/bastion hosts refused",
     "After SHA check and service install: devices add, identity, then dial direct. Refuse routes that need ProxyJump/ProxyCommand up front, and roll back the install if the direct dial fails (plan D7). Behind `remote.direct`.",
     ["9", "10", "13"], [("install tests pass", f"{CARGO} -p term-hut remote::install")]),
    ("15", 2, "App: transport order — direct only once a host is installed",
     "With a record: DirectTransport only. SSH only for the first install. Server menu badge \"Direct · post-quantum\". Replaces Preferred for flagged hosts.",
     ["13", "14"], [("session tests pass; transport spy sees no SSH with a record", f"{CARGO} -p term-hut remote::session")]),
    ("16", 2, "Discovery: mDNS `_conch._tcp`, tailnet peers, typed address",
     "Server announces host name, port and key fingerprint (never account names). App browses mDNS (incl. iOS local-network permission), probes this account's tailnet peers on the conch port, and accepts a typed address. \"Add server\" lists what it finds.",
     ["10"], [("discovery tests pass", f"{CARGO} -p hut-server discovery"),
              ("mDNS announcements contain no account names", None)]),
    ("17", 2, "Doctor: direct stages",
     "`conch remote doctor`: discover, dial, TLS, PQ group, server key, admission, Hello. Plus an informational SSH kex line during install (warn, not fail, when not PQ).",
     ["13"], [("doctor tests pass", f"{CARGO} -p term-hut remote::doctor")]),
    ("18", 3, "Holders and terminals over the session only on a direct link",
     "Holder ensure/list become API calls instead of `ssh exec`; on a direct link terminals use only the term cap, no per-pane SSH channel.",
     ["15"], [("holders/term tests pass", f"{CARGO} -p term-hut remote::term")]),
    ("19a", 3, "Restart server over the direct link",
     "A control request the service honors (the `--replace` equivalent). Restart button works without SSH.",
     ["8", "15"], [("restart tests pass", f"{CARGO} -p hut-server restart")]),
    ("19b", 3, "Upgrade over the direct link: download and verify",
     "The host downloads the release asset (or the app streams it) and checks it against the manifest SHA the app sends. Behind `remote.direct`.",
     ["15"], [("upgrade verify tests pass", f"{CARGO} -p hut-server upgrade")]),
    ("19c", 3, "Upgrade over the direct link: swap and restart",
     "Atomic binary swap, service restart; identity key and authorized_devices carry over; old version pruned.",
     ["19a", "19b"], [("upgrade swap tests pass", f"{CARGO} -p hut-server upgrade")]),
    ("20a", 3, "conch-server `doctor`",
     "Service status, last log lines, port bind and identity as JSON; fixes: start/restart the service, reinstall the same version.",
     ["8"], [("doctor subcommand tests pass", f"{CARGO} -p hut-server doctor")]),
    ("20b", 3, "Unreachable incident: Cancel / Edit connection / Retry, and Investigate over SSH only when the host answers",
     "Host-reachability probe: reachable if the conch port actively refuses (RST) or the SSH port accepts; a timeout everywhere is unreachable. Always offer Cancel, Edit connection, Retry. Offer Investigate over SSH only when reachable, approved fresh each time, never remembered; one SSH session runs `conch-server doctor`, offers its fixes, closes with the dialog, and never carries workspace traffic (plan D10).",
     ["15", "20a"], [("incident tests pass", "bun test ui/test/remoteIncident.test.js"),
                     ("Investigate is never offered on a timeout or without fresh approval", None)]),
    ("20", 3, "Turn on `remote.direct` by default, with install copy and docs",
     "Install-dialog notice (SSH used once; admin password needed; then direct, post-quantum, no SSH config). Failure states per plan §7. Docs: remote-server.md, mobile.md, remote-recovery.md. Existing hosts get one last SSH connect to install the service and enroll.",
     ["11", "12", "13", "14", "15", "16", "17", "18", "19a", "19b", "19c", "20b"],
     [("Full test suite passes", f"{CARGO}"), ("UI tests pass", "bun test")]),
    ("21", 4, "Devices screen with Revoke",
     "Server menu ▸ Devices: enrolled devices (label, how admitted, last seen) with Revoke.",
     ["6", "15"], [("UI tests pass", "bun test")]),
    ("22", 4, "Remove the plaintext tailnet listener, its toggle, and the Preferred transport",
     "Plan D9. One release after the default flips.",
     ["20"], [("no_peer and tailnet tests updated and passing", f"{CARGO} --test no_peer")]),
    ("23", 4, "Remove SSH session paths outside install",
     "SSH proxy transport, per-pane SSH terminals and the `direct`-less compatibility branch, except the install and the user-approved investigation (D10). One release after the default flips.",
     ["20"], [("Full test suite passes", f"{CARGO}")]),
]


def body(pid, phase, text, deps, accept, numbers):
    dep = ", ".join(f"#{numbers[d]}" if d in numbers else f"plan #{d}" for d in deps) or "none"
    lines = [
        f"Plan: `{PLAN}` §5, item {pid} (phase {phase}).",
        "",
        text,
        "",
        f"**Depends on:** {dep}",
        "",
        "Lands on `main` on its own; nothing user-visible until the `remote.direct` default flips (plan item 20).",
        "",
        "### Acceptance",
    ]
    for label, cmd in accept:
        lines.append(f"- [ ] {label}" + (f": `{cmd}`" if cmd else ""))
    return "\n".join(lines) + "\n"


def kit(*args, stdin=None):
    r = subprocess.run(["kit", "spaces", *args], input=stdin, text=True, capture_output=True)
    if r.returncode != 0:
        sys.exit(f"kit spaces {' '.join(args[:2])} failed:\n{r.stderr or r.stdout}")
    return r.stdout


def main():
    dry = "--dry-run" in sys.argv
    numbers = {}
    if not dry:
        kit("milestone", "create", MILESTONE)
    for pid, phase, title, text, deps, accept in ISSUES:
        b = body(pid, phase, text, deps, accept, numbers)
        if dry:
            print(f"=== [CD{pid}] {title}\n{b}")
            continue
        out = kit("issue", "create", f"[CD{pid}] {title}", "-", "--milestone", MILESTONE, "--json", stdin=b)
        try:
            numbers[pid] = json.loads(out)["number"]
        except (ValueError, KeyError):
            sys.exit(f"couldn't read the issue number for [{pid}] from: {out!r}")
        print(f"#{numbers[pid]:<5} [{pid}] {title}")
    if not dry:
        print(f"\n{len(numbers)} issues in milestone {MILESTONE!r}")


if __name__ == "__main__":
    main()
