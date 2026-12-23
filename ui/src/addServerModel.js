// The iPhone's Add server sheet, pure (design/iphone/add-server.html A–D;
// ui/test/addServerModel.test.js): what the form's Connect and its errors
// say, the four folded stages and "Step x of 4", the changed-host-key screen
// and Ready. mobileServerSheet.js draws these; the probe loop itself is
// hostForm.js's and the stages are connectStages.js's (foldStages).
import { parseForm } from "./hostForm.js";
import { foldStages, foldStep } from "./connectStages.js";
import { tildePath } from "./servers.js";

const FIELDS = ["host", "user", "port"];

/// The form, read: `{ conn, canConnect, errors }`. `errors` maps a field to
/// what's wrong with it, in words, for the fields worth naming: one with
/// something typed in it, one the person has left (`touched`), or all of
/// them (`showAll`, a Connect that went through anyway). An empty host isn't
/// named until then; Connect is simply off. "Password, once" needs the
/// password (`password`) before Connect turns on.
export function formView(form, { touched = [], showAll = false, password = "" } = {}) {
  const { conn, errors: all } = parseForm(form);
  const seen = new Set(touched);
  const errors = {};
  for (const k of FIELDS) {
    if (!all[k]) continue;
    if (showAll || seen.has(k) || String(form?.[k] ?? "").trim()) errors[k] = all[k];
  }
  const canConnect = !!conn && (form?.auth !== "password" || !!password);
  return { conn, canConnect, errors };
}

/// The name a server goes by when none was typed: its host's first label
/// ("box.tail9c2.ts.net" → "box"), an IP address whole.
export function defaultName(host) {
  let h = String(host ?? "").trim().replace(/^ssh:\/\//i, "");
  h = h.slice(h.lastIndexOf("@") + 1).replace(/:\d+$/, "");
  if (!h) return "";
  if (/^[\d.]+$/.test(h) || h.includes(":")) return h;
  return h.split(".")[0];
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/// The small type under each stage, while it waits.
const WAITING = {
  ssh: "Sign in and check the host key",
  install: "Put conch-server on the server",
  start: "Start it and shake hands",
  projects: "Folders with a repo in them",
};

const GLYPH = { done: "done", active: "working", pending: "pending", failed: "error" };

/// The connecting card (B) for stageRows' `rows`: `{ title, step, sub,
/// stages: [{ id, label, state, glyph, detail }] }`. Always four stages
/// (foldStages, `then: "projects"`); only the first names SSH. `finished`:
/// the projects have been looked for (`found` of them). `first`: a server
/// being added (the sub line says how long a first time takes).
export function stageView(rows, { name = "", device = "this iPhone", finished = false, found = 0, first = true, method = "key" } = {}) {
  const folds = foldStages(rows, { then: "projects", finished });
  const step = foldStep(folds);
  const stages = folds.map((f) => {
    let detail = null;
    if (f.state === "active" && f.detail) detail = cap(f.detail);
    else if (f.state === "pending" || f.state === "active") detail = WAITING[f.id] ?? null;
    else if (f.state === "done" && f.id === "ssh") detail = method === "tailnet" ? "Signed in over Tailscale" : `Signed in with ${device}'s key`;
    else if (f.state === "done" && f.id === "projects") detail = `${found} found`;
    return { id: f.id, label: f.label, state: f.state, glyph: GLYPH[f.state] ?? "pending", detail };
  });
  const sub = `Step ${step.step} of ${step.of}` + (first ? " · the first time takes about 20 seconds" : "");
  return { title: `Setting up ${name}`, step, sub, stages };
}

/// What to run on the server itself to read its host key's fingerprint.
export const HOST_KEY_COMMAND = "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub";

/// The changed host key (C): one cause, why it matters, both fingerprints
/// (the known one only when the probe reports it), how to check, one fix.
export function hostKeyView(probe, { name = "" } = {}) {
  const d = probe?.diagnosis ?? {};
  const who = name || defaultName(probe?.hostname ?? "") || "the server";
  const prints = [];
  if (d.known) prints.push({ label: "Known key", print: d.known, was: true });
  prints.push({ label: "Now offering", print: d.fingerprint ?? "", was: false });
  return {
    title: `${who}'s host key has changed`,
    stopped: "Stopped before signing in",
    why:
      "That happens when a server is rebuilt or reinstalled. It's also exactly what an intercepted " +
      "connection looks like, so Conch won't connect until you've checked.",
    prints,
    check: `Check it on ${who} itself (at its screen, not remotely):`,
    command: HOST_KEY_COMMAND,
    fix: { id: "forgetHostKey", label: "Remove the old key…", danger: true },
    alt: "Not now",
  };
}

/// Ready (D): `{ title, text, found, open }`. `ms` from Connect to ready;
/// `installed`: conch-server was put on the server just now.
export function readyView({ name = "", device = "this iPhone", ms = 0, installed = false, projects = 0, method = "key" } = {}) {
  const s = Math.max(1, Math.round(ms / 1000));
  const how = method === "tailnet" ? "over Tailscale" : `with ${device}'s key`;
  const text = installed
    ? `Set up ${how} in ${s} s. Next time it takes under a second.`
    : `Connected ${how} in ${s} s.`;
  const found = projects > 0 ? `Found ${projects} project${projects === 1 ? "" : "s"}` : "No projects found yet";
  return { title: `${name} is ready`, text, found, open: `Open ${name}` };
}

/// The projects to list on Ready: the ones already open there first, then
/// the repositories found, each once: `[{ name, path, shown, branch }]`.
export function projectRows({ home = null, open = [], repos = [] } = {}) {
  const branch = new Map(repos.map((r) => [r.path, r.branch ?? null]));
  const out = [];
  const seen = new Set();
  for (const p of [...open.map((a) => a.path), ...repos.map((r) => r.path)]) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push({ name: p.replace(/\/+$/, "").split("/").pop() || p, path: p, shown: tildePath(p, home), branch: branch.get(p) ?? null });
  }
  return out;
}
