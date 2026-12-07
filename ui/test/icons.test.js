// Pins folder-name → icon choices in the tree (ui/src/icons.js), including
// the names we add on top of upstream catppuccin/vscode-icons.
import { test, expect, beforeAll } from "bun:test";
import { folderIcon, projectIcon, iconsReady } from "../src/icons.js";

const data = await Bun.file(new URL("../vendor/catppuccin-icons/icons.data.json", import.meta.url)).json();

beforeAll(() => iconsReady);

test("package, packaging and packages folders get catppuccin's folder-packages", () => {
  for (const name of ["package", "packaging", "packages", "Packaging"]) {
    expect(folderIcon(name, false)).toBe(data.iconSvgs.folder_packages);
    expect(folderIcon(name, true)).toBe(data.iconSvgs.folder_packages_open);
  }
});

test("flatpak, flatpack and flathub folders get catppuccin's folder-linux", () => {
  for (const name of ["flatpak", "flatpack", "flathub", "Flatpak"]) {
    expect(folderIcon(name, false)).toBe(data.iconSvgs.folder_linux);
    expect(folderIcon(name, true)).toBe(data.iconSvgs.folder_linux_open);
  }
});

test("ui and frontend folders get catppuccin's folder-themes, over upstream's frontend mapping", () => {
  for (const name of ["ui", "frontend", "UI", "Frontend"]) {
    expect(folderIcon(name, false)).toBe(data.iconSvgs.folder_themes);
    expect(folderIcon(name, true)).toBe(data.iconSvgs.folder_themes_open);
  }
});

test(".workflows folders get catppuccin's folder-admin", () => {
  for (const name of [".workflows", ".Workflows"]) {
    expect(folderIcon(name, false)).toBe(data.iconSvgs.folder_admin);
    expect(folderIcon(name, true)).toBe(data.iconSvgs.folder_admin_open);
  }
});

test("design folders get catppuccin's folder-styles", () => {
  for (const name of ["design", "design-system", "design system", "Design"]) {
    expect(folderIcon(name, false)).toBe(data.iconSvgs.folder_styles);
    expect(folderIcon(name, true)).toBe(data.iconSvgs.folder_styles_open);
  }
});

test("an unrelated folder keeps the default folder icon", () => {
  expect(folderIcon("zzz-unmapped", false)).toBe(data.iconSvgs[data.defaults.folder]);
  expect(folderIcon("zzz-unmapped", true)).toBe(data.iconSvgs[data.defaults.folderExpanded]);
});

test("the project breadcrumb shows catppuccin's folder-git for a git project, folder otherwise", () => {
  expect(data.iconSvgs.folder_git).toBeTruthy();
  expect(projectIcon(true)).toBe(data.iconSvgs.folder_git);
  expect(projectIcon(false)).toBe(data.iconSvgs[data.defaults.folder]);
});
