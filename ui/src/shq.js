// The one shell-quoting rule for command lines the app prints and then runs
// (the new-agent dialog's `conch agent run …`, a Claude branch's `cd … &&
// claude --resume …`). Its own module so the pure ones can share it without
// newAgent.js's DOM and Tauri graph.

/// Shell-quote one token for the printed line, prettily: bare when it needs
/// nothing, double quotes with `\`-escapes for `$ ` " \` when it does (the
/// mockup's `--label "seed audit"`), and a `~/` prefix left outside the quotes
/// so the shell still expands it (`~/"my dir"` is valid sh).
export function shq(tok) {
  const s = String(tok);
  if (s !== "" && /^[A-Za-z0-9@%_+=:,.\/~-]+$/.test(s)) return s;
  const dq = (t) => '"' + t.replace(/[$`"\\]/g, (c) => "\\" + c) + '"';
  if (s.startsWith("~/")) return "~/" + dq(s.slice(2));
  return dq(s);
}
