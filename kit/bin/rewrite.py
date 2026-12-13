"""Bash command rewrites for the PreToolUse guard (`kit hook guard`), imported by bin/hygiene.py.

Agents often open a command with a `cd` to the directory they are already in. Claude Code's worktree
isolation refuses a no-op `cd` it can't resolve from the text before git runs: `cd . && git log`,
`cd ~/code/r/.worktrees/x && git ...`, `cd "$PWD" && ...` all get "changes directory to a location
computed at runtime before running git" (a literal absolute `cd <cwd>; ...` already passes). PreToolUse
hooks run before that check (for a command both refuse, the agent sees the hook's deny), so this
drops the prefix and the command that reaches the check is the plain one it always meant.

A Bash call with run_in_background is wrapped as `kit run -- '<cmd>'` (bin/run.py), unless it is a
kit command already or starts a server: the background task then ends when the command exits,
goes quiet or hits its deadline, instead of when the last child holding its output exits.

The rewrite carries no permissionDecision: it changes the command, not who approves it, so the
user's allow/ask/deny rules apply to the rewritten command as they would to one typed that way.
"""
import os
import re
import shlex

# `cd TARGET` then `;`, `&&` or a newline. TARGET is $PWD, or one shell word: bare, '...' or "..." with
# no $, `, \\ or globs inside, so the word means the same to us as to the shell.
PWD_WORD = re.compile(r"""\A(\$PWD|\$\{PWD\}|"\$PWD"|"\$\{PWD\}")\Z""")
NOOP_CD = re.compile(r"""\A\s*cd\s+("?\$\{?PWD\}?"?|(?:'[^']*'|"[^"$`\\]*"|[^\s;&|<>()$`'"*?\[\\])+)\s*(?:;|&&|\n)\s*""")


def _same_dir(word, cwd):
    if "PWD" in word:
        return bool(PWD_WORD.match(word))
    try:
        (target,) = shlex.split(word)
    except ValueError:
        return False
    if not target or target == "-":
        return False
    path = os.path.join(cwd, os.path.expanduser(target))
    try:
        return os.path.samefile(path, cwd)
    except OSError:
        return False


def strip_noop_cd(cmd, cwd):
    """cmd without leading `cd <cwd>` prefixes (repeated ones too), or None when there is none to drop
    or nothing would be left."""
    if not cmd or not cwd or not os.path.isdir(cwd):
        return None
    rest, changed = cmd, False
    while True:
        m = NOOP_CD.match(rest)
        if not m or not _same_dir(m.group(1), cwd):
            break
        rest, changed = rest[m.end():], True
    if not changed or not rest.strip():
        return None
    return rest


def is_server(cmd, cwd):
    """True when cmd starts a dev or static server (hygiene.SITE): those are meant to keep running."""
    import hygiene
    return any(hygiene.SITE.match(" ".join(argv)) for _, argv in hygiene.commands(cmd, cwd or "/"))


def wrap_background(cmd, cwd):
    """`kit run -- 'cmd'` for a run_in_background command, or None (already kit, or a server)."""
    if not cmd.strip() or cmd.lstrip().startswith("kit ") or is_server(cmd, cwd):
        return None
    return f"kit run -- {shlex.quote(cmd)}"


def rewrite(data):
    """The hook output that rewrites a Bash command, or None: a no-op `cd` prefix is dropped, and a
    run_in_background command is wrapped in `kit run` (a deadline, and its process group stopped
    once it exits) so a leftover child can't keep the agent waiting after the work is done."""
    if data.get("tool_name", "Bash") != "Bash":
        return None
    tool_input = data.get("tool_input") or {}
    cwd = data.get("cwd") or ""
    cmd = tool_input.get("command") or ""
    notes = []
    rest = strip_noop_cd(cmd, cwd)
    if rest is not None:
        cmd = rest
        notes.append(f"kit guard dropped a leading `cd {cwd}`: Bash already runs there. Start "
                     f"commands without it; a compound command can be refused by worktree isolation.")
    if tool_input.get("run_in_background"):
        wrapped = wrap_background(cmd, cwd)
        if wrapped:
            cmd = wrapped
            notes.append("kit guard wrapped this background command in `kit run`: output goes to "
                         ".scratch/runs/<name>.log, the run ends when the command exits (leftover children "
                         "are stopped), after 5m without output, or after 20m, and prints the log's tail. "
                         "Pass `kit run --done RE` (stop once the work is done), `--fail RE`, `--ready RE` "
                         "(leave a server running once it's up) or `--timeout 1h --idle 0` yourself.")
    if not notes:
        return None
    return {"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "updatedInput": {**tool_input, "command": cmd},
        "additionalContext": " ".join(notes),
    }}
