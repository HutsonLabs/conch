// Which shots shots.js takes. Each job boots its own page.
import { join } from "node:path";
import { bootDesktop, dressDesktop, shotDesktop, applyTheme, openAppearance, sleep, addRoutes, bootPhone, phoneInsets, OUT, E, OSC } from "./shots.js";
import { playwright } from "../../../../ui/e2e/harness.js";
import { STUDIO, BOX } from "../../../../ui/e2e/mobileFixture.js";

const pw = await playwright();

async function showPicker(page, opts) {
  await page.addStyleTag({ url: "/proto/picker.css" });
  await page.evaluate(async (o) => (await import("/proto/picker.js")).mountPicker(o), opts);
  await sleep(500);
}

const desktop = (platform, theme, name, after) => ({
  name,
  async run() {
    const ui = await bootDesktop(platform);
    try {
      await applyTheme(ui.page, theme);
      await dressDesktop(ui);
      await applyTheme(ui.page, theme);
      await sleep(400);
      await after?.(ui);
      await shotDesktop(ui, name);
      if (ui.errors.length) console.warn(name, ui.errors.slice(0, 3));
    } finally { await ui.close(); }
  },
});
const settings = (platform, name, opts) => desktop(platform, opts.chosen, name, async (ui) => {
  await openAppearance(ui.page);
  await showPicker(ui.page, opts);
  if (opts.hover) {
    await ui.page.hover(`.settings-theme[data-theme="${opts.hover}"]`);
    await sleep(400);
  }
});

const pp = () => `${OSC("A")}${E(34, "~/c/term.hut")} ${E(35, "main")} ❯ ${OSC("B")}`;
const PHONE_SESSION =
  `${pp()}git status -s\r\n${OSC("C")} ${E(32, "M")} ui/src/themes.js\r\n${E(31, "??")} ui/themes/gogh.json\r\n${OSC("D;0")}` +
  `${pp()}ls\r\n${OSC("C")}${E("1;94", "docs")}  ${E("1;94", "ui")}  ${E("1;92", "release.sh")}  ${E(93, "README.md")}\r\n${OSC("D;0")}` +
  `${pp()}bun test themes\r\n${OSC("C")}${E("30;42", " PASS ")} themes.test.js\r\n${E("30;41", " FAIL ")} gogh.test.js\r\n  ${E(91, "✕ 62 of 1,250 below 4.5:1")}\r\n${OSC("D;1")}${pp()}`;
const phone = (theme, name, what) => ({
  name,
  async run() {
    const ui = await bootPhone(pw, { scale: 2 });
    const p = ui.page;
    try {
      await addRoutes(p);
      await p.reload();
      await p.waitForSelector(".m-app");
      await phoneInsets(p);
      await applyTheme(p, theme);
      ui.connect(STUDIO); ui.connect(BOX);
      await sleep(900);
      if (what === "terminal") {
        await p.click('.m-srvh[data-server="hutson@studio:0"]');
        await sleep(600);
        await p.click('.m-cell[data-project="p1"]');
        await sleep(1500);
        ui.out(ui.ids()[0], PHONE_SESSION);
        await sleep(700);
      } else if (what === "settings") {
        await p.click('.m-cell:has-text("Settings")');
        await sleep(500);
        await p.click('.settings-tab:has-text("Appearance")');
        await sleep(400);
        await showPicker(p, { chosen: theme, transparency: 0 });
      }
      await applyTheme(p, theme);
      await sleep(300);
      await p.screenshot({ path: join(OUT, `${name}.png`) });
      if (ui.errors.length) console.warn(name, ui.errors.slice(0, 3));
    } finally { await ui.close(); }
  },
});

export default [
  // macOS: the window is transparent over the desktop's vibrancy (simulated
  // in index.html under the PNG's alpha).
  desktop("mac", "Default", "mac-default"),
  desktop("mac", "TokyoNight", "mac-tokyo-night"),
  desktop("mac", "Catppuccin Mocha", "mac-catppuccin-mocha"),
  desktop("mac", "Rose Pine Dawn", "mac-rose-pine-dawn"),
  settings("mac", "mac-settings", { chosen: "Default", transparency: 100 }),
  settings("mac", "mac-settings-hover", { chosen: "Default", transparency: 100, scrollTo: "Gruvbox Dark", hover: "Gruvbox Dark" }),
  // Linux: client-side decorations, solid (System is solid off the Mac).
  desktop("linux", "Default", "linux-default"),
  desktop("linux", "Gruvbox Dark", "linux-gruvbox-dark"),
  desktop("linux", "Adwaita Dark", "linux-adwaita-dark"),
  desktop("linux", "Solarized Light", "linux-solarized-light"),
  settings("linux", "linux-settings", { chosen: "Adwaita Dark", transparency: 0, scrollTo: "Adwaita Dark" }),
  // th web in a browser.
  desktop("web", "Default", "web-default"),
  desktop("web", "Nord", "web-nord"),
  desktop("web", "GitHub Light Default", "web-github-light"),
  settings("web", "web-settings-light", { chosen: "Default", transparency: 0, scrollTo: "Catppuccin Latte", hover: "Catppuccin Latte" }),
  // iPhone.
  phone("Default", "ios-default", "terminal"),
  phone("TokyoNight", "ios-tokyo-night", "terminal"),
  phone("Everforest Light Medium", "ios-everforest-light", "terminal"),
  phone("Default", "ios-settings", "settings"),
];

