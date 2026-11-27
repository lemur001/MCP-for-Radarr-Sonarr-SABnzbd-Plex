import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { data, plexRoutes, startStack } from "./helpers/mock.mjs";

const seerrStatus = (call) => (call.path === "/api/v1/status" ? { version: "3.5.2" } : undefined);

test("only configured services' tools are listed", async () => {
  const stack = await startStack({ seerr: seerrStatus });
  try {
    const names = (await stack.client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes("seerr_search"));
    assert.ok(names.includes("trash_list_profiles"));
    assert.ok(!names.some((n) => n.startsWith("radarr_") || n.startsWith("plex_") || n.startsWith("sab_")));
    // Recommendations need both Plex and Seerr.
    assert.ok(!names.includes("recommend_generate"));
  } finally {
    await stack.close();
  }
});

test("every tool declares readOnlyHint explicitly", async () => {
  const stack = await startStack({ radarr: () => ({}), sonarr: () => ({}), sabnzbd: () => ({}), plex: plexRoutes(), seerr: seerrStatus });
  try {
    const { tools } = await stack.client.listTools();
    assert.ok(tools.length > 50);
    for (const t of tools) assert.equal(typeof t.annotations?.readOnlyHint, "boolean", t.name);
  } finally {
    await stack.close();
  }
});

test("MEDIA_MCP_READ_ONLY hides and refuses every tool that changes something", async () => {
  const routes = { radarr: () => ({}), sonarr: () => ({}), sabnzbd: () => ({}), plex: plexRoutes(), seerr: seerrStatus };
  const stack = await startStack(routes, { MEDIA_MCP_READ_ONLY: "true" });
  try {
    const { tools } = await stack.client.listTools();
    assert.ok(tools.every((t) => t.annotations.readOnlyHint === true));
    for (const name of ["seerr_request", "radarr_add_movie", "plex_scan_library", "recommend_approve", "sab_pause"]) {
      assert.ok(!tools.some((t) => t.name === name), name);
    }
    const before = stack.calls.length;
    const result = await stack.call("sab_pause");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /MEDIA_MCP_READ_ONLY/);
    assert.equal(stack.calls.length, before, "no request reached SABnzbd");
  } finally {
    await stack.close();
  }
});

test("API keys are sent as headers and never echoed in errors", async () => {
  const stack = await startStack({
    radarr: () => { throw new Error("boom secret-radarr-key"); },
    sabnzbd: () => { throw new Error("boom secret-sabnzbd-key"); },
  });
  try {
    for (const name of ["radarr_get_movies", "sab_get_queue"]) {
      const result = await stack.call(name);
      assert.equal(result.isError, true);
      assert.doesNotMatch(result.content[0].text, /secret-\w+-key/, name);
    }
    const radarrCall = stack.calls.find((c) => c.service === "radarr");
    assert.equal(radarrCall.headers["x-api-key"], "secret-radarr-key");
    assert.equal(radarrCall.query.apikey, undefined);
  } finally {
    await stack.close();
  }
});

test("invalid arguments are rejected before any request", async () => {
  const stack = await startStack({ radarr: () => ({}) });
  try {
    await assert.rejects(stack.call("radarr_refresh_movie", { movieId: "seven" }), /movieId must be an integer/);
    await assert.rejects(stack.call("radarr_search", {}), /term is required/);
    assert.equal(stack.calls.length, 0);
  } finally {
    await stack.close();
  }
});

test("radarr_add_movie uses the library's own profile and root folder, and refuses duplicates", async () => {
  const movies = [
    { id: 1, tmdbId: 10, title: "A", qualityProfileId: 4, rootFolderPath: "/Movies" },
    { id: 2, tmdbId: 11, title: "B", qualityProfileId: 4, rootFolderPath: "/Movies" },
    { id: 3, tmdbId: 12, title: "C", qualityProfileId: 1, rootFolderPath: "/Movies" },
  ];
  const stack = await startStack({
    radarr: (call) => {
      if (call.path === "/api/v3/movie" && call.method === "GET") return movies;
      if (call.path === "/api/v3/qualityprofile") return [{ id: 1, name: "Any" }, { id: 4, name: "HD-1080p" }];
      if (call.path === "/api/v3/rootfolder") return [{ id: 1, path: "/Other" }, { id: 2, path: "/Movies" }];
      if (call.path === "/api/v3/movie" && call.method === "POST") return { id: 99, title: call.body.title, year: 2026, path: "/Movies/X" };
    },
  });
  try {
    const dup = await stack.call("radarr_add_movie", { tmdbId: 10, title: "A" });
    assert.equal(dup.isError, true);
    const ok = await stack.call("radarr_add_movie", { tmdbId: 50, title: "New" });
    assert.equal(ok.isError, undefined);
    const post = stack.calls.find((c) => c.method === "POST");
    assert.equal(post.body.qualityProfileId, 4);
    assert.equal(post.body.rootFolderPath, "/Movies");
    assert.equal(post.body.addOptions.searchForMovie, true);
  } finally {
    await stack.close();
  }
});

test("recommend_approve requests in Seerr once, marks titles added, and skips titles Seerr already has", async () => {
  const seerr = (call) => {
    if (call.path === "/api/v1/movie/100") return { id: 100, title: "Wanted" };
    if (call.path === "/api/v1/movie/200") return { id: 200, title: "Already Here", mediaInfo: { id: 1, tmdbId: 200, status: 5 } };
    if (call.path === "/api/v1/request" && call.method === "POST") return { id: 55, status: 2, createdAt: "now", media: { tmdbId: call.body.mediaId, status: 3 } };
    return seerrStatus(call);
  };
  const stack = await startStack({ seerr, plex: plexRoutes() });
  try {
    const file = join(stack.dataDir, "recommendations.json");
    const base = { overview: "", genres: [], score: 1, reasons: [], status: "pending", createdAt: "2026-01-01" };
    writeFileSync(file, JSON.stringify({ version: 2, items: [
      { ...base, id: "m100", mediaType: "movie", tmdbId: 100, title: "Wanted" },
      { ...base, id: "m200", mediaType: "movie", tmdbId: 200, title: "Already Here" },
    ] }));

    const { results } = data(await stack.call("recommend_approve", { ids: ["m100", "m200", "m999"] }));
    assert.equal(results[0].seerrRequestId, 55);
    assert.equal(results[1].seerrRequestId, null);
    assert.equal(results[2].ok, false);

    const posts = stack.calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body, { mediaType: "movie", mediaId: 100 });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).items.map((r) => r.status), ["added", "added"]);

    const again = data(await stack.call("recommend_approve", { ids: ["m100"] }));
    assert.equal(again.results[0].ok, false);
    assert.equal(stack.calls.filter((c) => c.method === "POST").length, 1, "no second request");
  } finally {
    await stack.close();
  }
});

test("pass, reject, restore and mark watched move titles between views", async () => {
  const stack = await startStack({ seerr: seerrStatus, plex: plexRoutes() });
  try {
    const file = join(stack.dataDir, "recommendations.json");
    const base = { mediaType: "tv", overview: "", genres: ["drama"], score: 1, reasons: [], status: "pending", createdAt: "2026-01-01" };
    writeFileSync(file, JSON.stringify({ version: 1, items: [
      { ...base, id: "t1", tmdbId: 1, title: "One" },
      { ...base, id: "t2", tmdbId: 2, title: "Two" },
      { ...base, id: "t3", tmdbId: 3, title: "Three", status: "approved" },
    ] }));
    const status = () => Object.fromEntries(JSON.parse(readFileSync(file, "utf8")).items.map((r) => [r.id, r.status]));

    await stack.call("recommend_pass", { ids: ["t1"] });
    assert.equal(status().t3, "added", "version 1 'approved' is saved back as added");
    await stack.call("recommend_reject", { ids: ["t2"], reason: "not my thing" });
    assert.deepEqual(status(), { t1: "passed", t2: "rejected", t3: "added" });

    const bad = data(await stack.call("recommend_pass", { ids: ["t2"] }));
    assert.equal(bad.results[0].ok, false, "a rejected title cannot be passed");

    await stack.call("recommend_restore", { ids: ["t2"] });
    await stack.call("recommend_mark_watched", { ids: ["t3"] });
    assert.deepEqual(status(), { t1: "passed", t2: "pending", t3: "watched" });

    const feed = data(await stack.call("recommend_list", {}));
    assert.deepEqual(feed.items.map((i) => i.id), ["t2"]);
    const passed = data(await stack.call("recommend_list", { view: "passed" }));
    assert.deepEqual(passed.items.map((i) => i.id), ["t1"]);
  } finally {
    await stack.close();
  }
});

test("HTTP mode refuses a non-loopback address without authentication", async () => {
  const { spawnSync } = await import("node:child_process");
  const run = spawnSync(process.execPath, ["dist/index.js"], {
    env: { PATH: process.env.PATH, MEDIA_MCP_ENV_FILE: "/nonexistent", MCP_TRANSPORT: "http", MEDIA_MCP_HOST: "0.0.0.0", MEDIA_MCP_PORT: "0" },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Refusing to serve HTTP on 0\.0\.0\.0 without authentication/);
});
