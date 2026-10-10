// Screenshots of the phone layout for docs/mockups/mobile/shots/, taken on
// mobileFixture.js's fake world in an iPhone-sized page — to hold the built
// thing up against the mockups (docs/mockups/mobile/index.html).
//
//   bun ui/e2e/mobileShots.js [outDir]
//
// Not a test: it asserts nothing (ui/e2e/mobile.test.js does). The status bar
// and home indicator insets a real iPhone reports are pretended, and the iOS
// keyboard — which iOS draws, not the page — is a labelled stand-in, so the
// key strip can be seen where it docks. 1x: headless Chromium's WebGL draws
// no xterm text at 2x.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets, STUDIO, BOX, OSC } from "./mobileFixture.js";

const OUT = process.argv[2] ?? join(import.meta.dir, "../../docs/mockups/mobile/shots");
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
    document.documentElement.style.setProperty("--m-kb", on ? "291px" : "0px");
    document.body.toggleAttribute("data-mkb", on);
    if (!on) return;
    const kb = document.createElement("div");
    kb.id = "fake-kb";
    kb.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:291px;z-index:30;border-radius:28px 28px 0 0;" +
      "background:hsla(240,6%,20%,.96);display:grid;place-items:center;color:hsla(0,0%,100%,.35);font:15px -apple-system,sans-serif";
    kb.textContent = "iOS keyboard";
    document.body.appendChild(kb);
  }, on);
}

const prompt = `${OSC("A")}\x1b[35m~/c/term.hut\x1b[0m \x1b[34mmain\x1b[0m ❯ ${OSC("B")}`;
const SESSION =
  `${prompt}git log --oneline -3\r\n${OSC("C")}` +
  `\x1b[33mfff7b22\x1b[0m prune\r\n\x1b[33m145f6c4\x1b[0m terminal ⌘I: a failure's reason\r\n` +
  `\x1b[33maba842e\x1b[0m release 26.10.7\r\n${OSC("D;0")}` +
  `${prompt}bun test ui/test\r\n${OSC("C")} 1,606 pass · 0 fail\r\n${OSC("D;0")}${prompt}`;

// First run: no servers yet, so the key leads.
{
  const ui = await bootPhone(pw, { doc: { anchors: [], servers: [] } });
  await phoneInsets(ui.page);
  await sleep(700);
  await shot(ui.page, "welcome");
  await ui.close();
}

const ui = await bootPhone(pw);
const p = ui.page;
await phoneInsets(p);
ui.connect(STUDIO);
ui.connect(BOX);
await sleep(900);
await shot(p, "servers");

await p.click('.m-navbar-right [aria-label="Add server"]');
await sleep(400);
await p.fill(".m-sheet input[aria-label=Host]", "dev@build-box.tail9c2.ts.net");
await p.click(".m-radio-row:has-text('Password')");
await sleep(200);
await shot(p, "add-server");
await p.click(".m-sheet .m-btn.sm:not(.primary)");
await sleep(300);

await p.click(".m-cell:has-text(\"iPhone's key\")");
await sleep(600);
await shot(p, "device-key");
await p.click(".m-back");
await sleep(300);

await p.click('.m-srvh[data-server="hutson@studio:0"]');
await sleep(600);
await shot(p, "server");

await p.click('.m-cell[data-project="p1"]');
await sleep(1500);
ui.out(ui.ids()[0], SESSION);
await sleep(700);
await shot(p, "terminal");

await p.click(".m-ctx");
await fakeKeyboard(p, true);
await sleep(700);
await p.click(".m-key[data-key=ctrl]");
await p.fill(".m-compose-field", "cargo test --bin term-hut");
await sleep(300);
await shot(p, "keyboard");
await p.evaluate(() => document.activeElement?.blur());
await fakeKeyboard(p, false);
await sleep(300);

await p.click(".m-seg-item[data-pane=files]");
await sleep(800);
await shot(p, "files");
await p.click("#tree-root :text('README.md')");
await sleep(1200);
await shot(p, "editor");

await p.click(".m-back");
await sleep(300);
await p.click(".m-tab.prom");
await sleep(300);
await p.fill(".m-sinput", "term");
await sleep(700);
await shot(p, "search");
await p.click(".m-sclose");
await sleep(500);
await shot(p, "accessory");

if (ui.errors.length) console.error(ui.errors);
await ui.close();
console.log(`mobileShots: ${OUT}`);
