import assert from "node:assert/strict";
import { test } from "node:test";
import { generateRecommendations, normalizeGenres, selectVaried } from "../dist/recommend/engine.js";
import { parseEnvFile, loadConfig } from "../dist/config.js";

const recent = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

function fakeDeps() {
  const plex = {
    async getSections() {
      return [{ key: "1", type: "movie", title: "Movies" }, { key: "2", type: "show", title: "TV" }];
    },
    async getAll(key) {
      if (key === "1") return [{ title: "Owned Movie", type: "movie", viewCount: 3, Guid: [{ id: "tmdb://500" }], Genre: [{ tag: "Comedy" }] }];
      return [
        { title: "Big Show", type: "show", viewCount: 900, leafCount: 100, viewedLeafCount: 100, Guid: [{ id: "tmdb://1" }], Genre: [{ tag: "Comedy" }] },
        { title: "Small Show", type: "show", viewCount: 40, leafCount: 40, viewedLeafCount: 40, Guid: [{ id: "tmdb://2" }], Genre: [{ tag: "Crime" }] },
      ];
    },
  };
  const tv = (id, extra = {}) => ({ id, name: `Show ${id}`, mediaType: "tv", genreIds: [35], voteAverage: 7.5, voteCount: 100, originalLanguage: "en", firstAirDate: "2010-01-01", ...extra });
  const recs = {
    1: [tv(10), tv(11), tv(12), tv(13), tv(14, { mediaInfo: { status: 5 } }), tv(15, { originalLanguage: "ko" })],
    2: [tv(20, { genreIds: [80] }), tv(21, { firstAirDate: recent })],
  };
  const seerr = {
    async genres(type) { return type === "tv" ? [{ id: 35, name: "Comedy" }, { id: 80, name: "Crime" }] : [{ id: 35, name: "Comedy" }]; },
    async recommendations(type, id) { return { results: type === "tv" ? recs[id] ?? [] : [] }; },
    async discover() { return { results: [] }; },
  };
  const sonarr = { async getSeries() { return [{ tmdbId: 13, originalLanguage: { name: "English" } }]; } };
  const radarr = { async getMovies() { return [{ tmdbId: 500, originalLanguage: { name: "English" } }]; } };
  return { plex, seerr, sonarr, radarr };
}

test("owned, requested, queued and other-language titles are never recommended", async () => {
  const { picks } = await generateRecommendations(fakeDeps(), { mediaTypes: ["tv"], perType: 10, exclude: new Set(["t12"]) });
  const ids = picks.map((p) => p.tmdbId);
  assert.ok(!ids.includes(13), "in Sonarr");
  assert.ok(!ids.includes(14), "available in Seerr");
  assert.ok(!ids.includes(12), "already in the queue");
  assert.ok(!ids.includes(1) && !ids.includes(2), "the seeds themselves are owned");
  // Korean title is scored down hard because the library is all English, so it ranks last.
  assert.equal(picks.at(-1).tmdbId, 15);
});

test("one heavily watched show does not supply every pick, and new titles get reserved slots", async () => {
  const { picks } = await generateRecommendations(fakeDeps(), { mediaTypes: ["tv"], perType: 4, exclude: new Set() });
  const fromBig = picks.filter((p) => p.primarySeed === "Big Show").length;
  assert.ok(fromBig <= 2, `Big Show drove ${fromBig} of 4 picks`);
  assert.ok(picks.some((p) => p.tmdbId === 21), "the recent title is included");
  assert.match(picks.find((p) => p.tmdbId === 10)?.reasons[0] ?? "", /^You played 900 episodes of Big Show \(about 9 times through\)/);
});

test("selectVaried fills the batch even when the seed cap is too tight", () => {
  const c = (n, seed, isNew = false) => ({ tmdbId: n, score: 100 - n, primarySeed: seed, isNew });
  const picked = selectVaried([c(1, "A"), c(2, "A"), c(3, "A"), c(4, "A", true)], 4, 0.5);
  assert.equal(picked.length, 4);
  assert.ok(picked.some((p) => p.tmdbId === 4));
});

test("TMDB and Plex genre names normalize to the same form", () => {
  assert.deepEqual(normalizeGenres("Sci-Fi & Fantasy"), ["science fiction", "fantasy"]);
  assert.deepEqual(normalizeGenres("Sci-Fi"), ["science fiction"]);
  assert.deepEqual(normalizeGenres("Action & Adventure"), ["action", "adventure"]);
});

test("env file values load, and the process environment wins even when empty", () => {
  assert.deepEqual(parseEnvFile("# c\nA=1\nB = \"two\"\n\nbad line\n"), { A: "1", B: "two" });
  const config = loadConfig({ MEDIA_MCP_ENV_FILE: "/nonexistent", RADARR_URL: "http://r:7878/", RADARR_API_KEY: "k", SONARR_URL: "", SONARR_API_KEY: "k" });
  assert.equal(config.radarr.url, "http://r:7878");
  assert.equal(config.sonarr, undefined);
  assert.throws(() => loadConfig({ MEDIA_MCP_ENV_FILE: "/nonexistent", RADARR_URL: "localhost:7878", RADARR_API_KEY: "k" }), /full http/);
});
