import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWebServer } from "../dist/web/server.js";
import { RecommendationStore } from "../dist/recommend/store.js";

async function start() {
  const store = new RecommendationStore(mkdtempSync(join(tmpdir(), "media-mcp-web-")));
  const base = { mediaType: "movie", overview: "<img src=x onerror=alert(1)>", genres: [], score: 1, reasons: [], status: "pending", details: { cast: [], directors: [], streaming: [], fetchedAt: "x" } };
  store.save([
    { ...base, id: "m1", tmdbId: 1, title: "Older", createdAt: "2026-01-01" },
    { ...base, id: "m2", tmdbId: 2, title: "Newer", createdAt: "2026-02-01" },
  ]);
  const ctx = { store, config: { readOnly: false, passCooldownDays: 28, region: "US" } };
  const server = createWebServer(ctx, (t) => t);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + server.address().port;
  return { store, url, close: () => new Promise((r) => server.close(r)) };
}

test("the feed lists newest first and the page is served with a restrictive CSP", async () => {
  const w = await start();
  try {
    const feed = await (await fetch(w.url + "/api/feed")).json();
    assert.deepEqual(feed.items.map((i) => i.id), ["m2", "m1"]);
    const page = await fetch(w.url + "/");
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
    assert.match(await page.text(), /textContent/);
  } finally {
    await w.close();
  }
});

test("actions only work from the page itself", async () => {
  const w = await start();
  try {
    const noHeader = await fetch(w.url + "/api/items/m1/pass", { method: "POST" });
    assert.equal(noHeader.status, 403);
    const otherSite = await fetch(w.url + "/api/items/m1/pass", { method: "POST", headers: { "X-Media-MCP": "1", Origin: "https://evil.example" } });
    assert.equal(otherSite.status, 403);
    assert.equal(w.store.load().find((r) => r.id === "m1").status, "pending");

    const ok = await fetch(w.url + "/api/items/m1/pass", { method: "POST", headers: { "X-Media-MCP": "1", Origin: w.url } });
    assert.equal(ok.status, 200);
    assert.equal(w.store.load().find((r) => r.id === "m1").status, "passed");

    const passed = await (await fetch(w.url + "/api/feed?view=passed")).json();
    assert.deepEqual(passed.items.map((i) => i.id), ["m1"]);
    const bogus = await fetch(w.url + "/api/items/m1/delete", { method: "POST", headers: { "X-Media-MCP": "1" } });
    assert.equal(bogus.status, 400);
  } finally {
    await w.close();
  }
});
