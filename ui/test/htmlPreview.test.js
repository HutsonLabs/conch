// The pure half of the HTML preview (#4): giving a local page a base URL so
// its relative assets resolve, without touching the page's own markup.
//
// The *safety* half is deliberately not here, because it isn't ours: the
// iframe carries a `sandbox` attribute and the webview enforces it. Stripping
// <script> with a regex would be a worse guarantee wearing a better costume,
// so this module never tries — see renderHtml in preview.js.
import { test, expect } from "bun:test";
import { htmlSrcdoc, assetBase } from "../src/preview.js";

const BASE = "hutasset://localhost/site/";

test("a base href is injected at the top of an existing head", () => {
  const out = htmlSrcdoc('<html><head><title>x</title></head><body>hi</body></html>', BASE);
  expect(out).toContain(`<base href="${BASE}">`);
  // Before the title, so a relative <link> or <script src> below it resolves.
  expect(out.indexOf("<base")).toBeLessThan(out.indexOf("<title>"));
});

test("a page with no head still gets one", () => {
  const out = htmlSrcdoc("<body><img src='a.png'></body>", BASE);
  expect(out).toContain(`<base href="${BASE}">`);
  expect(out).toContain("<img src='a.png'>");
});

test("a bare fragment renders as a document", () => {
  const out = htmlSrcdoc("<p>just a paragraph</p>", BASE);
  expect(out).toContain(`<base href="${BASE}">`);
  expect(out).toContain("<p>just a paragraph</p>");
});

test("a page that sets its own base keeps it", () => {
  // The author said where their assets live; we are not better informed.
  const src = '<html><head><base href="https://example.com/"><title>x</title></head></html>';
  const out = htmlSrcdoc(src, BASE);
  expect(out).toContain('<base href="https://example.com/">');
  expect(out).not.toContain(BASE);
});

test("the base href is attribute-escaped", () => {
  // Paths carry quotes and spaces; a naive join would break out of the
  // attribute and rewrite the document.
  const out = htmlSrcdoc("<p>x</p>", 'hutasset://localhost/a "b"/');
  expect(out).toContain('href="hutasset://localhost/a &quot;b&quot;/"');
});

test("head detection is case- and attribute-insensitive", () => {
  const out = htmlSrcdoc('<HTML><HEAD lang="en"><title>x</title></HEAD></HTML>', BASE);
  expect(out).toContain(`<base href="${BASE}">`);
  expect(out.indexOf("<base")).toBeLessThan(out.indexOf("<title>"));
});

// --- Linux: backdrop-filter off ------------------------------------------------

const NO_BLUR = "backdrop-filter:none!important";

test("flatBackdrop switches the page's backdrop-filter off, beside the base", () => {
  const out = htmlSrcdoc('<html><head><style>.g{backdrop-filter:blur(20px)}</style></head><body></body></html>', BASE, { flatBackdrop: true });
  expect(out).toContain(NO_BLUR);
  // Before the page's own styles is fine: !important wins regardless.
  expect(out.indexOf("<base")).toBeLessThan(out.indexOf(NO_BLUR));
  expect(out.indexOf(NO_BLUR)).toBeLessThan(out.indexOf(".g{"));
});

test("flatBackdrop applies with no base, and beside a page's own base", () => {
  expect(htmlSrcdoc("<p>x</p>", null, { flatBackdrop: true })).toContain(NO_BLUR);
  const own = htmlSrcdoc('<head><base href="https://x/"></head><p>x</p>', BASE, { flatBackdrop: true });
  expect(own).toContain(NO_BLUR);
  expect(own.match(/<base/g).length).toBe(1);
});

test("nothing to inject leaves the page untouched", () => {
  expect(htmlSrcdoc("<p>x</p>", null)).toBe("<p>x</p>");
  expect(htmlSrcdoc("<p>x</p>", BASE)).not.toContain(NO_BLUR);
});

// --- The base URL itself ---------------------------------------------------

test("the asset base is the file's own directory, percent-encoded", () => {
  expect(assetBase("/Users/me/site/index.html")).toBe("hutasset://localhost/Users/me/site/");
  // Spaces and quotes survive as escapes rather than breaking the URL.
  expect(assetBase("/a b/c.html")).toBe("hutasset://localhost/a%20b/");
  expect(assetBase("/a#b/c.html")).toBe("hutasset://localhost/a%23b/");
});

test("a file at the root, or no file at all, still yields a usable base", () => {
  expect(assetBase("/index.html")).toBe("hutasset://localhost/");
  expect(assetBase("")).toBe(null);
  expect(assetBase(null)).toBe(null);
});

test("a page on a server is based under that server's host", () => {
  expect(assetBase("/srv/site/index.html", "r0")).toBe("hutasset://r0/srv/site/");
});

test("a relative path has no directory we can serve", () => {
  // Every path the editor opens is absolute; anything else is a bug upstream
  // and must not silently resolve against someone else's directory.
  expect(assetBase("index.html")).toBe(null);
});

test("in a browser the grant is a key on the web server, beside the page's /ws", () => {
  const at = (href) => new URL(href);
  expect(assetBase("/Users/me/site/index.html", "web:abc123", at("http://studio:6767/")))
    .toBe("http://studio:6767/hutasset/abc123/");
  // Under a base path, with or without its trailing slash, and past a query.
  expect(assetBase("/srv/x.html", "web:k", at("https://box.ts.net/hut/?tkn=1"))).toBe("https://box.ts.net/hut/hutasset/k/");
  expect(assetBase("/srv/x.html", "web:k", at("https://box.ts.net/hut"))).toBe("https://box.ts.net/hut/hutasset/k/");
  expect(assetBase("relative.html", "web:k", at("http://studio:6767/"))).toBe(null);
});
