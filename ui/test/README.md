JS tests for ui/src (no npm install needed — bun only).
Run from the repo root: `bun test ui/test` (exits nonzero on failure).

Browser suites live in ui/e2e (Playwright against a fake backend, no daemon).
They need `bun install` once in ui/e2e and a Chromium in Playwright's cache;
without either they skip. Run them with `bun test e2e` from ui/.
