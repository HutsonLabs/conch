// The update pill's failure toast (ui/src/update.js): a failed download,
// signature check or install says which version and why, instead of the pill
// silently going back to "X available".
import { test, expect } from "bun:test";
import { installDelegatingTauri } from "./support/tauriShim.js";

installDelegatingTauri();
const { updateFailedText } = await import("../src/update.js");

test("names the version and the reason", () => {
  expect(updateFailedText("26.12.15", "signature verification failed")).toBe(
    "Couldn't install term.hut 26.12.15: signature verification failed"
  );
  expect(updateFailedText("26.12.15", new Error("disk full"))).toBe("Couldn't install term.hut 26.12.15: disk full");
  expect(updateFailedText("26.12.15", "")).toBe("Couldn't install term.hut 26.12.15: unknown error");
});
