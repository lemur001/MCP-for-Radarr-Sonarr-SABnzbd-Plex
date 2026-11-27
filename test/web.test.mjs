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
  const ctx = { store, queueFor: (accountId) => ({ accountId, store }), config: { readOnly: false, passCooldownDays: 28, region: "US" } };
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

test("the server API needs the key and keeps each user's queue separate", async () => {
  const { createApiServer } = await import("../dist/web/api.js");
  const dir = mkdtempSync(join(tmpdir(), "media-mcp-api-"));
  const stores = new Map();
  const queueFor = (accountId) => {
    if (!stores.has(accountId)) stores.set(accountId, new RecommendationStore(join(dir, String(accountId))));
    return { accountId, store: stores.get(accountId) };
  };
  const base = { mediaType: "movie", overview: "", genres: [], score: 1, reasons: ["because"], status: "pending", createdAt: "2026-01-01", details: { cast: [], directors: [], streaming: [], fetchedAt: "x" } };
  queueFor(1).store.save([{ ...base, id: "m1", tmdbId: 1, title: "Owner pick" }]);
  queueFor(555).store.save([{ ...base, id: "m2", tmdbId: 2, title: "Friend pick" }]);
  // No Plex configured, so no plex.tv lookup: every plexId is used as-is.
  const ctx = { queueFor, store: queueFor(1).store, config: { readOnly: false, passCooldownDays: 28, region: "US" } };
  const key = "k".repeat(32);
  const server = createApiServer(ctx, key, (t) => t);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + server.address().port;
  const auth = { Authorization: "Bearer " + key };
  try {
    assert.equal((await fetch(url + "/v1/health")).status, 401);
    assert.equal((await fetch(url + "/v1/health", { headers: { Authorization: "Bearer wrong" } })).status, 401);
    const friend = await (await fetch(url + "/v1/users/555/feed", { headers: auth })).json();
    assert.deepEqual(friend.items.map((i) => i.title), ["Friend pick"]);
    const titles = await (await fetch(url + "/v1/users/555/titles?ids=m1,m2,bogus", { headers: auth })).json();
    assert.deepEqual(titles.items.map((i) => i.id), ["m2"]);
    const pass = await fetch(url + "/v1/users/555/items/m2/pass", { method: "POST", headers: auth });
    assert.equal(pass.status, 200);
    assert.equal(queueFor(555).store.load()[0].status, "passed");
    assert.equal(queueFor(1).store.load()[0].status, "pending", "the owner's queue is untouched");
    const requested = await fetch(url + "/v1/users/1/items/m1/requested", { method: "POST", headers: auth });
    assert.equal(requested.status, 200);
    assert.equal(queueFor(1).store.load()[0].status, "added");
  } finally {
    await new Promise((r) => server.close(r));
  }
});
