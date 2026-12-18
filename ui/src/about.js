// About term.hut — a modal, the way every desktop app does it (it was a toast,
// which read as a notification rather than an answer, and was gone before the
// version could be copied). The command palette opens it; the macOS app menu
// keeps the native About panel.
//
// Version from the webview's own API in the app, from the backend
// (`app_version`) in a served page. Copy Version is there because the reason
// people open About is usually to paste the version into a bug report.
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";
import { invoke } from "./tauri.js";
import { copyText } from "./clipboard.js";
import { settings } from "./settings.js";
import { appIconArt, appIconShown } from "./appIcons.js";

const REPO = "https://github.com/HutsonLabs/term.hut";
const GOGH = "https://github.com/Gogh-Co/Gogh";
const VIBE_NOTCH = "https://github.com/farouqaldori/vibe-notch";

let close = null; // non-null exactly while the dialog is up

async function version() {
  try {
    return (await window.__TAURI__?.app?.getVersion?.()) ?? (await invoke("app_version"));
  } catch {
    return null;
  }
}

export async function openAbout() {
  if (close) return;
  const overlay = div("modal-overlay");
  const panel = div("modal about-modal");
  panel.tabIndex = -1;

  const icon = el("img", "about-icon");
  // The app's icon as you chose it (Settings › Appearance › App icon), Midnight by default.
  icon.src = appIconArt(appIconShown(settings().appIcon ?? ""));
  icon.alt = "";
  const ver = el("div", "about-version", "Version …");
  const link = el("a", "about-link", "github.com/HutsonLabs/term.hut");
  link.href = REPO;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  // The terminal themes are Gogh's (MIT; ui/themes/LICENSE), and say so.
  const gogh = el("a", "about-link", "Gogh");
  gogh.href = GOGH;
  gogh.target = "_blank";
  gogh.rel = "noopener noreferrer";
  const credit = el("p", "about-legal about-credit");
  credit.append("Terminal themes from ", gogh, " · MIT");
  // The notch (notch.rs, notch.html) is Vibe Notch's idea (Apache-2.0).
  const vibe = el("a", "about-link", "Vibe Notch");
  vibe.href = VIBE_NOTCH;
  vibe.target = "_blank";
  vibe.rel = "noopener noreferrer";
  const notchCredit = el("p", "about-legal about-credit");
  notchCredit.append("The notch is inspired by ", vibe, " by Farouq Aldori · Apache-2.0");
  panel.append(
    icon,
    el("h2", "about-name", "term.hut"),
    ver,
    el("p", "about-blurb", "A terminal, editor and agent workspace for local and remote projects."),
    link,
    el("p", "about-legal", "© HutsonLabs · PolyForm Noncommercial 1.0.0"),
    credit,
    notchCredit,
  );

  let v = null;
  const copyBtn = mkBtn("Copy Version", "modal-btn", async () => {
    if (!v) return;
    await copyText(`term.hut ${v}`);
    copyBtn.textContent = "Copied";
  });
  copyBtn.disabled = true;
  const ok = mkBtn("OK", "modal-btn primary", () => close());
  const actions = div("modal-actions");
  actions.append(copyBtn);
  // Updates only exist for the app; a served page is updated with its host.
  if (window.__TAURI__) actions.append(mkBtn("Check for Updates…", "modal-btn", () => invoke("update_check")));
  actions.append(ok);
  panel.appendChild(actions);
  overlay.appendChild(panel);

  const onKey = (e) => {
    if (e.key !== "Escape" && e.key !== "Enter") return;
    // Enter on a focused button is that button's; elsewhere it means OK.
    if (e.key === "Enter" && document.activeElement?.tagName === "BUTTON" && document.activeElement !== ok) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  let release = null;
  close = () => {
    document.removeEventListener("keydown", onKey, true);
    release?.();
    overlay.remove();
    close = null;
  };
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
  release = asDialog(overlay, panel, { label: "About term.hut" });
  ok.focus();

  v = await version();
  ver.textContent = v ? `Version ${v}` : "Version unknown";
  copyBtn.disabled = !v;
}
