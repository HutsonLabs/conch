// AskUserQuestion picker.
// One card, one tab per question; single-select uses radios and auto-advances,
// multi-select uses checkboxes. "Other" reveals a free-text field. Submitting
// answers the tool by allowing it with an `answers` map added to its input —
// `answers[questionText] = "Label1, Label2"`, with "Other" swapped for the
// typed text. Mirrors the CLI/VS Code contract.
import { div, mkBtn, CHECK_SVG } from "./dom.js";

/// Build the interactive question card and append it via `deps.append(el)`.
/// `deps.respond(updatedInput)` answers the underlying can_use_tool request
/// with an allow; `deps.permCards` is the conversation's request_id -> card map
/// (the card owns its resolved-state UI, so it removes itself before responding).
export function renderQuestionCard(requestId, req, deps) {
  const questions = req.input.questions;
  // Per-question selection state. Preserve any answers already on the input
  // (e.g. a re-render), splitting the stored "a, b" form back into a set.
  const selected = questions.map((q) => {
    const prior = req.input.answers?.[q.question];
    return new Set(prior ? prior.split(", ") : []);
  });
  const otherText = questions.map(() => "");
  let active = 0;

  const card = div("perm-card q-card");
  const nav = div("q-nav");
  const container = div("q-container");
  const footer = div("q-footer");
  const hint = div("q-hint", "↑↓ choose · ←→ questions · enter to pick");
  const submit = mkBtn("Submit", "q-submit", () => finish());
  footer.append(hint, submit);

  const answeredCount = () => selected.filter((s) => s.size > 0).length;
  const refreshSubmit = () => {
    submit.disabled = answeredCount() === 0;
    submit.textContent =
      answeredCount() >= questions.length ? "Submit" : `Submit (${answeredCount()}/${questions.length})`;
  };

  function renderNav() {
    nav.textContent = "";
    questions.forEach((q, i) => {
      const tab = mkBtn(q.header || `Q${i + 1}`, "q-tab", () => { active = i; render(); });
      tab.classList.toggle("active", i === active);
      tab.classList.toggle("answered", selected[i].size > 0);
      nav.appendChild(tab);
    });
  }

  // Toggle a label for the active question. Radios clear siblings and, when this
  // completes an unanswered question, auto-advance to the next one.
  function pick(optEl, label) {
    const q = questions[active];
    const set = selected[active];
    const wasEmpty = set.size === 0;
    if (q.multiSelect) {
      set.has(label) ? set.delete(label) : set.add(label);
    } else {
      set.clear();
      set.add(label);
    }
    renderNav();
    refreshSubmit();
    if (!q.multiSelect && wasEmpty && active < questions.length - 1 && label !== "Other") {
      optEl.classList.add("confirming");
      setTimeout(() => { active += 1; render(); }, 300);
    } else {
      // Revealing "Other" hands focus to its field instead of the option list.
      render(label === "Other" && set.has("Other") ? ".q-other-input" : null);
    }
  }

  function option(q, label, desc) {
    const isSel = selected[active].has(label);
    const opt = div("q-option" + (isSel ? " sel" : ""));
    opt.tabIndex = 0;
    opt.setAttribute("role", q.multiSelect ? "checkbox" : "radio");
    opt.setAttribute("aria-checked", String(isSel));
    const mark = div("q-mark " + (q.multiSelect ? "checkbox" : "radio"));
    if (isSel) mark.innerHTML = q.multiSelect ? CHECK_SVG : '<span class="dot"></span>';
    const body = div("q-body");
    body.appendChild(div("q-label", label));
    if (desc) body.appendChild(div("q-desc", desc));
    opt.append(mark, body);
    const act = () => pick(opt, label);
    opt.addEventListener("click", act);
    opt.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); act(); }
    });
    return opt;
  }

  function render(focusSel) {
    renderNav();
    container.textContent = "";
    const q = questions[active];
    container.appendChild(div("q-text", q.question));
    const opts = div("q-options");
    for (const o of q.options ?? []) opts.appendChild(option(q, o.label, o.description));
    // The always-available "Other" free-text choice.
    const otherOpt = option(q, "Other", "Provide a different answer");
    opts.appendChild(otherOpt);
    if (selected[active].has("Other")) {
      const field = document.createElement("input");
      field.className = "q-other-input";
      field.placeholder = "Type your answer…";
      field.value = otherText[active];
      field.addEventListener("input", () => { otherText[active] = field.value; });
      field.addEventListener("keydown", (ev) => ev.stopPropagation());
      // A sibling of the option, not a child: nested, every click on the field
      // would bubble to the option's handler and re-render the field away.
      opts.appendChild(field);
    }
    container.appendChild(opts);
    // Focus the requested target, else the first option so keyboard nav works
    // without a mouse hop.
    setTimeout(() => {
      const el = focusSel ? opts.querySelector(focusSel) : null;
      (el ?? opts.querySelector('[role="radio"],[role="checkbox"]'))?.focus();
    }, 0);
  }

  // Arrow keys move between options (up/down) and questions (left/right).
  card.addEventListener("keydown", (ev) => {
    if (card.classList.contains("resolved")) return;
    if (ev.key === "ArrowLeft" && active > 0) { active -= 1; render(); ev.stopPropagation(); }
    else if (ev.key === "ArrowRight" && active < questions.length - 1) { active += 1; render(); ev.stopPropagation(); }
    else if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
      const opts = [...card.querySelectorAll('.q-option')];
      if (!opts.length) return;
      const cur = opts.indexOf(document.activeElement);
      const next = ev.key === "ArrowUp"
        ? (cur <= 0 ? opts.length - 1 : cur - 1)
        : (cur >= opts.length - 1 ? 0 : cur + 1);
      opts[next]?.focus();
      ev.preventDefault();
      ev.stopPropagation();
    }
  });

  function answers() {
    const out = {};
    questions.forEach((q, i) => {
      if (!selected[i].size) return;
      const labels = [...selected[i]].map((l) =>
        l === "Other" ? (otherText[i].trim() || "Other") : l);
      out[q.question] = labels.join(", ");
    });
    return out;
  }

  async function finish() {
    const built = answers();
    // Own the resolved-state UI ourselves (summary line, not a bare "allowed"),
    // so drop the card from the map before responding to no-op its generic tail.
    deps.permCards.delete(requestId);
    await deps.respond({ ...req.input, answers: built });
    card.classList.add("resolved");
    const summary = questions
      .map((q) => built[q.question])
      .filter(Boolean)
      .join(" · ");
    card.appendChild(div("perm-verdict", summary ? `— ${summary}` : "— submitted"));
  }

  card.append(nav, container, footer);
  render();
  refreshSubmit();
  deps.permCards.set(requestId, card);
  deps.append(card);
}
