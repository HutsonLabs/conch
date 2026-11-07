import { test, expect } from "bun:test";
import { webglTerminals } from "../src/termRenderer.js";

test("WebGL off in Linux's webview, on elsewhere", () => {
  expect(webglTerminals("Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15")).toBe(false);
  expect(webglTerminals("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe(true);
  expect(webglTerminals("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15")).toBe(true);
  expect(webglTerminals("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36")).toBe(true);
});
