import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { excludedIds, RecommendationStore } from "../dist/recommend/store.js";
import { refreshAdded } from "../dist/recommend/queue.js";

const DAY = 86_400_000;

test("passed titles are excluded until the cooldown ends; everything else stays excluded", () => {
  const now = Date.parse("2026-06-01");
  const at = (days) => new Date(now - days * DAY).toISOString();
  const items = [
    { id: "m1", status: "passed", decidedAt: at(5) },
    { id: "m2", status: "passed", decidedAt: at(40) },
    { id: "m3", status: "rejected", decidedAt: at(400) },
    { id: "m4", status: "pending", createdAt: at(1) },
    { id: "m5", status: "watched", createdAt: at(900) },
  ];
  assert.deepEqual([...excludedIds(items, 28, now)].sort(), ["m1", "m3", "m4", "m5"]);
});

function ctxWith({ plexMovies = [], plexShows = [], radarrMovies = [], radarrQueue = [], items }) {
  const store = new RecommendationStore(mkdtempSync(join(tmpdir(), "media-mcp-q-")));
  store.save(items);
  return {
    store,
    queueFor: (accountId) => ({ accountId, store }),
    config: { region: "US", passCooldownDays: 28 },
    radarr: { getMovies: async () => radarrMovies, getAllQueue: async () => radarrQueue },
    sonarr: { getSeries: async () => [], getAllQueue: async () => [] },
    plex: {
      getSections: async () => [{ key: "1", type: "movie" }, { key: "2", type: "show" }],
      getAll: async (key) => (key === "1" ? plexMovies : plexShows),
    },
  };
}

const added = (id, mediaType, tmdbId) => ({ id, mediaType, tmdbId, title: id, overview: "", genres: [], score: 1, reasons: [], status: "added", createdAt: "2026-01-01" });

test("added titles report their stage, and Plex's watched status moves them off the feed", async () => {
  const ctx = ctxWith({
    items: [added("m1", "movie", 1), added("m2", "movie", 2), added("m3", "movie", 3), added("m4", "movie", 4), added("t5", "tv", 5), added("t6", "tv", 6)],
    radarrMovies: [{ id: 11, tmdbId: 2, hasFile: false, isAvailable: true }, { id: 12, tmdbId: 3, hasFile: true, isAvailable: true }],
    radarrQueue: [{ movieId: 11, size: 100, sizeleft: 25 }],
    plexMovies: [
      { type: "movie", Guid: [{ id: "tmdb://4" }], viewCount: 1, Media: [{ Part: [{ file: "/m/4.mkv" }] }] },
    ],
    plexShows: [
      { type: "show", Guid: [{ id: "tmdb://5" }], leafCount: 10, viewedLeafCount: 3 },
      { type: "show", Guid: [{ id: "tmdb://6" }], leafCount: 10, viewedLeafCount: 10 },
    ],
  });
  const s = await refreshAdded(ctx);
  assert.equal(s.get("m1").stage, "requested");
  assert.deepEqual([s.get("m2").stage, s.get("m2").progress], ["downloading", 75]);
  assert.equal(s.get("m3").stage, "downloaded");
  assert.equal(s.get("m4").stage, "watched", "a movie played once is watched");
  assert.equal(s.get("t5").stage, "ready", "a show part-way through stays added");
  assert.match(s.get("t5").label, /3 of 10 episodes/);
  assert.equal(s.get("t6").stage, "watched", "a show is watched once every episode is");

  const byId = Object.fromEntries(ctx.store.load().map((r) => [r.id, r]));
  assert.equal(byId.m4.status, "watched");
  assert.equal(byId.m4.watchedBy, "plex");
  assert.equal(byId.t5.status, "added");
});

test("streaming services are listed once each", async () => {
  const { dedupeProviders } = await import("../dist/recommend/details.js");
  assert.deepEqual(dedupeProviders(["fuboTV", "MGM+ Amazon Channel", "Philo", "MGM Plus Roku Premium Channel", "MGM Plus"]), ["fuboTV", "MGM Plus", "Philo"]);
  assert.deepEqual(dedupeProviders(["Netflix", "Netflix Standard with Ads"]), ["Netflix"]);
  assert.deepEqual(dedupeProviders(["HBO Max Amazon Channel", "HBO Max"]), ["HBO Max"]);
});

test("older reason wording is rewritten when the queue loads", async () => {
  const { modernizeReason } = await import("../dist/recommend/store.js");
  assert.equal(
    modernizeReason("Recommended because you've played 1656 episodes of It's Always Sunny in Philadelphia, about 9 times through and you've played 494 episodes of The League, about 6 times through"),
    "You played 1,656 episodes of It's Always Sunny in Philadelphia (about 9 times through) and played 494 episodes of The League (about 6 times through)",
  );
  assert.equal(
    modernizeReason("Recommended because you watched Criminal (2016) 2 times and you watched 57 Seconds (2023)"),
    "You watched Criminal (2016) 2 times and watched 57 Seconds (2023)",
  );
  assert.equal(modernizeReason("Fits genres you watch most: comedy"), "Fits genres you watch most: comedy");
});
