// Screenshots of the phone and iPad layouts, taken on mobileFixture.js's fake
// world in an iPhone-sized page (and an iPad-sized one) — to hold the built
// layouts up for review, screen by screen. (The iOS mockup they were once
// compared against was removed; it's in git history at 0237796a under design/ios.)
//
//   bun ui/e2e/mobileShots.js [outDir]
//
// Not a test: it asserts nothing (ui/e2e/mobile.test.js does). The status bar
// and home indicator insets a real iPhone reports are pretended, and the iOS
// keyboard — which iOS draws, not the page — is a labelled stand-in, so the
// key row can be seen where it docks. 1x: headless Chromium's WebGL draws no
// xterm text at 2x.
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, bootIpad, phoneInsets, STUDIO, BOX, OSC, claudeSession, gitSnapshot } from "./mobileFixture.js";

const OUT = process.argv[2] ?? join(tmpdir(), "term.hut-mobile-shots");
const pw = await playwright();
if (!pw || !browserPath()) {
  console.error("mobileShots: playwright-core or Chromium missing (bun install in ui/e2e)");
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (page, name) => page.screenshot({ path: join(OUT, `${name}.png`) });

async function fakeKeyboard(page, on) {
  await page.evaluate((on) => {
    document.getElementById("fake-kb")?.remove();
    document.documentElement.style.setProperty("--m-kb", on ? "332px" : "0px");
    document.body.toggleAttribute("data-mkb", on);
    if (!on) return;
    const kb = document.createElement("div");
    kb.id = "fake-kb";
    kb.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:332px;z-index:30;border-radius:34px 34px 50px 50px;" +
      "background:color-mix(in srgb,var(--ctp-surface0) 80%,transparent);display:grid;place-items:center;" +
      "color:var(--ctp-overlay1);font:15px -apple-system,sans-serif";
    kb.textContent = "iOS keyboard";
    document.body.appendChild(kb);
  }, on);
}

const prompt = `${OSC("A")}\x1b[35m~/c/term.hut\x1b[0m \x1b[34mmain\x1b[0m ❯ ${OSC("B")}`;
const SESSION =
  `${prompt}git status -s\r\n${OSC("C")}` +
  ` \x1b[33mM\x1b[0m ui/src/titlebar.js\r\n\x1b[32mA\x1b[0m  ui/mobile.css\r\n${OSC("D;0")}` +
  `${prompt}git log --oneline | grep `;

// 01 with no servers yet: the key leads.
{
  const ui = await bootPhone(pw, { doc: { anchors: [], servers: [] } });
  await phoneInsets(ui.page);
  await sleep(700);
  await shot(ui.page, "00-welcome");
  await ui.close();
}

const ui = await bootPhone(pw);
const p = ui.page;
await phoneInsets(p);
ui.connect(STUDIO);
ui.connect(BOX);
// A project to come back to, so the notification shows.
await p.click('.m-cell[data-project="p1"]');
await sleep(1200);
const [first] = ui.ids();
ui.out(first, claudeSession);
await p.click('[aria-label="New tab"]');
await p.click(".tree-menu button:text-is('New terminal')");
await sleep(900);
ui.out(ui.ids()[1], SESSION);
await sleep(500);
await p.click(".m-back");
await sleep(300);
await p.click(".m-back");
await sleep(600);
await shot(p, "01-servers");

await p.click(".m-sbtn");
await sleep(200);
await p.fill(".m-sinput", "term");
await sleep(700);
await shot(p, "02-search");
await p.click(".m-sx");
await sleep(300);

await p.click('.m-cell[data-server="hutson@studio:0"]');
await sleep(600);
await shot(p, "03-projects");

await p.click('.m-cell[data-project="p1"]');
await sleep(1200);
gitSnapshot(ui);
await p.click(".m-pt >> nth=0");
await sleep(700);
await shot(p, "04-panel-claude");

await p.click("#status-path");
await sleep(900);
await shot(p, "06-files");
await p.click("#tree-root :text('README.md')");
await sleep(1200);
await shot(p, "05-panel-file");

await p.click("#status-path");
await sleep(400);
await p.click("#git-toggle");
await sleep(800);
await shot(p, "07-changes");
await p.click(".m-dhead [aria-label=Close]");
await sleep(400);

// 08: typing in a terminal — one key row docked on the keyboard.
await p.click(".m-pt >> nth=1");
await sleep(500);
await p.click(".term-shell .xterm-screen >> visible=true");
await fakeKeyboard(p, true);
await sleep(600);
await p.click(".m-key[data-key=ctrl]");
await sleep(200);
await shot(p, "08-keyboard-terminal");
await p.evaluate(() => document.activeElement?.blur());
await fakeKeyboard(p, false);
await sleep(300);

// 09: typing in a file — the editor's row.
await p.click(".m-pt >> nth=2");
await sleep(600);
await p.click("#editor-host .cm-content");
await fakeKeyboard(p, true);
await sleep(600);
await p.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
await sleep(200);
await shot(p, "09-keyboard-editor");

// 10: customize the key rows.
await p.click(".m-key[data-key=customize]");
await sleep(600);
await fakeKeyboard(p, false);
await shot(p, "10-key-rows");
await p.click(".m-keyed [aria-label=Cancel]");
await sleep(300);

// 11: a new server.
await p.click(".m-back");
await sleep(300);
await p.click(".m-back");
await sleep(300);
await p.click('[aria-label="Add a server"]');
await sleep(400);
await p.fill(".m-drawer input[aria-label=Host]", "build-box.tail9c2.ts.net");
await p.fill(".m-drawer input[aria-label=User]", "hutson");
await p.fill(".m-drawer input[aria-label=Port]", "22");
await sleep(200);
await shot(p, "11-new-server");
await p.click(".m-drawer [aria-label=Cancel]");

if (ui.errors.length) console.error(ui.errors);
await ui.close();

// The iPad: the Mac's sidebar shell, one panel.
{
  const pad = await bootIpad(pw);
  pad.connect(STUDIO);
  await sleep(1500);
  await shot(pad.page, "12-ipad");
  await pad.page.click("#status-path");
  await sleep(300);
  await shot(pad.page, "13-ipad-projects");
  if (pad.errors.length) console.error(pad.errors);
  await pad.close();
}
console.log(`mobileShots: ${OUT}`);
