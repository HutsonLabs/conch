// The "/" popup's wiring pieces (#63, mockup 03-skills.html), split out of
// claude.js so bun can pin them — claude.js touches the live DOM at import
// time and cannot be loaded in a test (same split chatRefs.js makes for
// chatLinks.js). claude.js stays the orchestrator: it owns the popup element,
// the item list, and the composer keydown, and delegates to these four:
//
//   srcBadge     — the provenance badge span for a popup row
//   slashFooter  — the hint footer, rendered from typeahead.SLASH_FOOTER
//   popKeyAction — keydown → action while the popup is open (the mockup's
//                  ↹-complete-vs-↵-run distinction lives here, pinned)
//   openSkillDoc — ⌘↵'s resolve-and-open sequence, deps injected
import { div, el } from "./dom.js";
import { skillDocTarget, SLASH_FOOTER } from "./typeahead.js";

/// The source badge for a popup row — `<span class="src-tag src-<src>">` per
/// the mockup — or null when provenance is unknown (builtins, @-file rows).
export function srcBadge(src) {
  if (!src) return null;
  return el("span", `src-tag src-${src}`, src);
}

/// The popup's hint footer, rendered verbatim from the data model
/// (typeahead.SLASH_FOOTER): key hints on the left, the provenance note
/// right-aligned (the .qf-note margin rule in index.html).
export function slashFooter(footer = SLASH_FOOTER) {
  const foot = div("qopen-foot");
  for (const [key, hint] of footer.hints) {
    const s = el("span", "qf-hint");
    s.appendChild(el("b", null, key));
    s.appendChild(document.createTextNode(` ${hint}`));
    foot.appendChild(s);
  }
  foot.appendChild(el("span", "qf-note", footer.note));
  return foot;
}

/// What a composer keydown means while the popup is open. Pure, so the
/// mockup's contract — ↹ completes the token WITHOUT running, ↵ runs, ⌘↵
/// opens SKILL.md, esc dismisses — is pinned by a test instead of living
/// implicit in claude.js's handler. Returns one of "next" | "prev" |
/// "dismiss" | "complete" | "open-doc" | "run", or null for keys the popup
/// does not own (they fall through to the composer).
export function popKeyAction(e) {
  if (e.key === "ArrowDown") return "next";
  if (e.key === "ArrowUp") return "prev";
  if (e.key === "Escape") return "dismiss";
  if (e.key === "Tab") return "complete";
  if (e.key === "Enter") return e.metaKey || e.ctrlKey ? "open-doc" : "run";
  return null;
}

/// ⌘↵: resolve the selected command's SKILL.md (typeahead.skillDocTarget) and
/// open the first static candidate that exists. A plugin target has no static
/// path, so fall back to its {search} — but fs_search matches file *names*
/// only (subseq_score over entry.file_name, main.rs), so the target's
/// path-shaped query ("<name>/SKILL.md") is sent as its basename and the
/// path filter applied here, over the root-relative hits.
/// Deps injected so the sequence is testable without a backend:
///   exists(path) → bool ; open(path) ; search({root, query}) → [relPaths]
/// Returns the absolute path it opened, or null (no target / nothing found —
/// a no-op, per the acceptance note).
export async function openSkillDoc(item, { cwd, home, exists, open, search } = {}) {
  const target = skillDocTarget(item ?? {}, { cwd, home });
  if (!target) return null;
  for (const p of target.candidates) {
    if (await exists(p)) {
      await open(p);
      return p;
    }
  }
  if (target.search) {
    const q = target.search.query;
    const base = q.slice(q.lastIndexOf("/") + 1);
    const hits = (await search({ root: target.search.root, query: base })) ?? [];
    const hit = hits.find((h) => h === q || h.endsWith(`/${q}`));
    if (hit) {
      const abs = `${target.search.root}/${hit}`;
      await open(abs);
      return abs;
    }
  }
  return null;
}
