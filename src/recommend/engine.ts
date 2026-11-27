/**
 * Recommendations from Plex watch history.
 *
 * Taste comes only from the media stack: Plex play counts (strong signal) and
 * what is kept in the library (weak signal). Candidates come from Seerr, which
 * proxies TMDB recommendations and discovery lists and already knows what is in
 * Plex, Radarr and Sonarr. Anything owned, requested, or already in the queue is
 * dropped before scoring.
 */

import type { PlexClient, PlexItem } from "../clients/plex.js";
import { externalId, plexDate } from "../clients/plex.js";
import type { RadarrClient, SonarrClient } from "../clients/arr.js";
import type { MediaType, SeerrClient, SeerrResult } from "../clients/seerr.js";
import { isOwnedOrRequested, resultDate, resultTitle, resultYear } from "../clients/seerr.js";
import { isoDate, truncate } from "../util.js";
import type { Recommendation } from "./store.js";
import { recId } from "./store.js";

export interface TasteEntry {
  title: string;
  mediaType: MediaType;
  tmdbId?: number;
  plays: number;
  /** Shows: plays divided by episode count, roughly how many times through. */
  passes?: number;
  /** Shows: share of episodes watched at least once. */
  completion?: number;
  weight: number;
  lastViewed?: string;
  addedAt?: number;
  year?: number;
  genres: string[];
}

export interface TasteProfile {
  shows: TasteEntry[];
  movies: TasteEntry[];
  libraryMovies: TasteEntry[];
  genres: Array<{ name: string; affinity: number }>;
  languages: string[];
  owned: { movie: Set<number>; tv: Set<number> };
}

export interface EngineDeps {
  plex: PlexClient;
  seerr: SeerrClient;
  radarr?: RadarrClient;
  sonarr?: SonarrClient;
}

// TMDB TV genres combine two names ("Sci-Fi & Fantasy"); Plex uses single
// names, sometimes abbreviated. Everything is compared in this normal form.
const GENRE_ALIASES: Record<string, string> = {
  "sci-fi": "science fiction",
  "scifi": "science fiction",
  "suspense": "thriller",
  "sitcom": "comedy",
  "children": "family",
  "kids": "family",
  "musical": "music",
  "film-noir": "crime",
  "politics": "war",
};

export function normalizeGenres(name: string): string[] {
  return name
    .toLowerCase()
    .split(/\s*&\s*/)
    .map((g) => g.trim())
    .filter(Boolean)
    .map((g) => GENRE_ALIASES[g] ?? g);
}

const LANGUAGE_CODES: Record<string, string> = {
  english: "en", spanish: "es", french: "fr", german: "de", italian: "it", japanese: "ja",
  korean: "ko", chinese: "zh", mandarin: "zh", cantonese: "cn", hindi: "hi", portuguese: "pt",
  russian: "ru", swedish: "sv", norwegian: "no", danish: "da", dutch: "nl", polish: "pl",
  turkish: "tr", thai: "th", ukrainian: "uk", arabic: "ar", hebrew: "he", finnish: "fi",
  icelandic: "is", indonesian: "id", tagalog: "tl", czech: "cs", greek: "el", hungarian: "hu",
};

/** Run async work over items with a small concurrency limit. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

function genresOf(item: PlexItem): string[] {
  return [...new Set((item.Genre ?? []).flatMap((g) => normalizeGenres(g.tag)))];
}

function tmdbOf(item: PlexItem): number | undefined {
  const id = Number(externalId(item, "tmdb"));
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** The server owner's account id in Plex's local play history. */
export const OWNER_ACCOUNT = 1;

/**
 * Replace the token holder's watch counts with another account's, counted from
 * the server's play history. Plex only reports exact per-item counts for the
 * account whose token is used, so other users' taste comes from history.
 */
async function withAccountPlays(plex: EngineDeps["plex"], accountId: number, movies: PlexItem[], shows: PlexItem[]) {
  const history = await plex.getHistory(50_000, accountId);
  const moviePlays = new Map<string, number>();
  const showPlays = new Map<string, number>();
  const showEpisodes = new Map<string, Set<string>>();
  for (const h of history) {
    if (h.type === "movie" && h.ratingKey) moviePlays.set(h.ratingKey, (moviePlays.get(h.ratingKey) ?? 0) + 1);
    if (h.type === "episode" && h.grandparentKey) {
      const show = h.grandparentKey.split("/").pop()!;
      showPlays.set(show, (showPlays.get(show) ?? 0) + 1);
      if (h.ratingKey) {
        if (!showEpisodes.has(show)) showEpisodes.set(show, new Set());
        showEpisodes.get(show)!.add(h.ratingKey);
      }
    }
  }
  return {
    movies: movies.map((m) => ({ ...m, viewCount: moviePlays.get(m.ratingKey) ?? 0, lastViewedAt: undefined })),
    shows: shows.map((s) => ({ ...s, viewCount: showPlays.get(s.ratingKey) ?? 0, viewedLeafCount: showEpisodes.get(s.ratingKey)?.size ?? 0, lastViewedAt: undefined })),
  };
}

export async function buildTasteProfile(deps: EngineDeps, rejected: Recommendation[] = [], accountId: number = OWNER_ACCOUNT): Promise<TasteProfile> {
  const sections = await deps.plex.getSections();
  let movieItems: PlexItem[] = [];
  let showItems: PlexItem[] = [];
  for (const s of sections) {
    if (s.type === "movie") movieItems.push(...(await deps.plex.getAll(s.key, 1)));
    if (s.type === "show") showItems.push(...(await deps.plex.getAll(s.key, 2)));
  }
  if (accountId !== OWNER_ACCOUNT) ({ movies: movieItems, shows: showItems } = await withAccountPlays(deps.plex, accountId, movieItems, showItems));

  const shows: TasteEntry[] = showItems
    .filter((s) => (s.viewCount ?? 0) > 0)
    .map((s) => {
      const plays = s.viewCount ?? 0;
      const episodes = Math.max(s.leafCount ?? 1, 1);
      const completion = Math.min((s.viewedLeafCount ?? 0) / episodes, 1);
      return {
        title: s.title,
        mediaType: "tv" as const,
        tmdbId: tmdbOf(s),
        plays,
        passes: Math.round((plays / episodes) * 10) / 10,
        completion: Math.round(completion * 100) / 100,
        weight: Math.log2(1 + plays) * (0.5 + completion),
        lastViewed: plexDate(s.lastViewedAt),
        year: s.year,
        genres: genresOf(s),
      };
    })
    .sort((a, b) => b.weight - a.weight);

  const movies: TasteEntry[] = [];
  const libraryMovies: TasteEntry[] = [];
  for (const m of movieItems) {
    const plays = m.viewCount ?? 0;
    const entry: TasteEntry = {
      title: m.title,
      mediaType: "movie",
      tmdbId: tmdbOf(m),
      plays,
      weight: plays > 0 ? 3 + 2 * Math.log2(1 + plays) : 0.5,
      lastViewed: plexDate(m.lastViewedAt),
      addedAt: m.addedAt,
      year: m.year,
      genres: genresOf(m),
    };
    (plays > 0 ? movies : libraryMovies).push(entry);
  }
  movies.sort((a, b) => b.weight - a.weight || (b.lastViewed ?? "").localeCompare(a.lastViewed ?? ""));
  libraryMovies.sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0));

  // Genre affinity: play-weighted, library movies count a little, rejections subtract.
  const genreWeight = new Map<string, number>();
  const bump = (genres: string[], w: number) => {
    for (const g of genres) genreWeight.set(g, (genreWeight.get(g) ?? 0) + w);
  };
  for (const e of [...shows, ...movies]) bump(e.genres, e.weight);
  for (const e of libraryMovies) bump(e.genres, 0.25);
  const max = Math.max(...genreWeight.values(), 1);
  for (const r of rejected) bump(r.genres.flatMap(normalizeGenres), -0.05 * max);
  const genres = [...genreWeight.entries()]
    .map(([name, w]) => ({ name, affinity: Math.max(0, Math.round((w / max) * 100) / 100) }))
    .filter((g) => g.affinity > 0)
    .sort((a, b) => b.affinity - a.affinity);

  // Everything already owned, by TMDB id, from every source that knows.
  const owned = { movie: new Set<number>(), tv: new Set<number>() };
  for (const m of movieItems) { const id = tmdbOf(m); if (id) owned.movie.add(id); }
  for (const s of showItems) { const id = tmdbOf(s); if (id) owned.tv.add(id); }

  const languageCounts = new Map<string, number>();
  let languageTotal = 0;
  const countLanguage = (name?: string) => {
    const code = name ? LANGUAGE_CODES[name.toLowerCase()] : undefined;
    if (!code) return;
    languageCounts.set(code, (languageCounts.get(code) ?? 0) + 1);
    languageTotal++;
  };
  if (deps.radarr) {
    for (const m of await deps.radarr.getMovies()) {
      if (m.tmdbId) owned.movie.add(m.tmdbId);
      countLanguage((m as { originalLanguage?: { name?: string } }).originalLanguage?.name);
    }
  }
  if (deps.sonarr) {
    for (const s of await deps.sonarr.getSeries()) {
      if (s.tmdbId) owned.tv.add(s.tmdbId);
      countLanguage((s as { originalLanguage?: { name?: string } }).originalLanguage?.name);
    }
  }
  // Languages that make up at least 3% of the library. Empty means "no preference known".
  const languages = [...languageCounts.entries()]
    .filter(([, n]) => languageTotal > 0 && n / languageTotal >= 0.03)
    .map(([code]) => code);

  return { shows, movies, libraryMovies, genres, languages, owned };
}

interface Candidate {
  result: SeerrResult;
  mediaType: MediaType;
  because: Map<string, { entry: TasteEntry }>;
}

export interface ScoredCandidate {
  mediaType: MediaType;
  tmdbId: number;
  title: string;
  year?: number;
  releaseDate?: string;
  overview: string;
  genres: string[];
  rating?: number;
  score: number;
  reasons: string[];
  /** True for titles released in the last two years or not out yet. */
  isNew: boolean;
  /** The seed that contributed most, used to keep picks varied. */
  primarySeed?: string;
}

interface ScoreContext {
  profile: TasteProfile;
  /** Heaviest seed weight per type, so one huge show cannot swamp everything. */
  maxSeedWeight: Record<MediaType, number>;
  genreNames: Record<MediaType, Map<number, string>>;
  exclude: Set<string>;
}

/** One seed as a verb phrase: "played 494 episodes of X (about 6 times through)". */
function describeSeed(e: TasteEntry): string {
  if (e.mediaType === "tv") {
    const passes = e.passes && e.passes >= 1.5 ? ` (about ${Math.round(e.passes)} times through)` : "";
    return `played ${e.plays.toLocaleString("en-US")} episodes of ${e.title}${passes}`;
  }
  const name = e.year ? `${e.title} (${e.year})` : e.title;
  return e.plays > 0 ? `watched ${name}${e.plays > 1 ? ` ${e.plays} times` : ""}` : `have ${name} in your library`;
}

/** "You played … and watched …": the reason a title was picked, without preamble. */
export function seedReason(seeds: TasteEntry[]): string {
  return `You ${seeds.slice(0, 2).map(describeSeed).join(" and ")}`;
}

/** Score a candidate, or return undefined when it should be dropped. */
function score(c: Candidate, ctx: ScoreContext): ScoredCandidate | undefined {
  const r = c.result;
  if (r.adult || !r.id) return undefined;
  if (isOwnedOrRequested(r)) return undefined;
  if ((c.mediaType === "movie" ? ctx.profile.owned.movie : ctx.profile.owned.tv).has(r.id)) return undefined;
  if (ctx.exclude.has(recId(c.mediaType, r.id))) return undefined;

  const votes = r.voteCount ?? 0;
  const rating = r.voteAverage ?? 0;
  if (votes >= 50 && rating < 5.5) return undefined;

  const affinity = new Map(ctx.profile.genres.map((g) => [g.name, g.affinity]));
  const genreList = [...new Set((r.genreIds ?? []).flatMap((id) => normalizeGenres(ctx.genreNames[c.mediaType].get(id) ?? "")))];
  const genreScore = genreList.length ? genreList.reduce((sum, g) => sum + (affinity.get(g) ?? 0), 0) / genreList.length : 0;

  const seeds = [...c.because.values()].map((b) => b.entry).sort((a, b) => b.weight - a.weight);
  // Each seed contributes 0..1 relative to the heaviest seed; diminishing returns past three seeds.
  const relative = seeds.map((e) => e.weight / Math.max(ctx.maxSeedWeight[c.mediaType], 1e-9));
  const recSignal = relative.reduce((sum, w, i) => sum + w / (1 + i * 0.5), 0) * 4;
  const quality = votes >= 20 ? (rating - 6.5) * 0.8 : 0;

  const date = resultDate(r);
  const ageDays = date ? (Date.now() - Date.parse(date)) / 86_400_000 : Infinity;
  const recency = ageDays >= -180 && ageDays <= 365 ? 2.5 : ageDays <= 730 ? 1 : 0;

  const lang = r.originalLanguage;
  const languagePenalty = lang && ctx.profile.languages.length && !ctx.profile.languages.includes(lang) ? 6 : 0;

  const total = recSignal + 4 * genreScore + quality + recency - languagePenalty;

  const reasons: string[] = [];
  if (seeds.length) reasons.push(seedReason(seeds));
  const topGenres = genreList.filter((g) => (affinity.get(g) ?? 0) >= 0.3).sort((a, b) => (affinity.get(b) ?? 0) - (affinity.get(a) ?? 0));
  if (topGenres.length) reasons.push(`Fits genres you watch most: ${topGenres.slice(0, 3).join(", ")}`);
  if (recency && ageDays < 0) reasons.push(`Not out yet: releases ${date}`);
  else if (recency) reasons.push(`New: released ${date}`);
  if (votes >= 20) reasons.push(`Rated ${rating.toFixed(1)}/10 on TMDB (${votes} votes)`);

  return {
    mediaType: c.mediaType,
    tmdbId: r.id,
    title: resultTitle(r),
    year: resultYear(r),
    releaseDate: date,
    overview: truncate(r.overview, 300),
    genres: genreList,
    rating: votes >= 20 ? rating : undefined,
    score: Math.round(total * 100) / 100,
    reasons,
    isNew: ageDays <= 730,
    primarySeed: seeds[0]?.title,
  };
}

async function genreNameMaps(seerr: SeerrClient): Promise<Record<MediaType, Map<number, string>>> {
  const [movie, tv] = await Promise.all([seerr.genres("movie"), seerr.genres("tv")]);
  return { movie: new Map(movie.map((g) => [g.id, g.name])), tv: new Map(tv.map((g) => [g.id, g.name])) };
}

function safe<T>(p: Promise<T>, fallback: T): Promise<T> {
  return p.catch(() => fallback);
}

export interface GenerateOptions {
  /** Plex server account whose history to use (default: the server owner). */
  accountId?: number;
  mediaTypes: MediaType[];
  perType: number;
  /** Share of each batch reserved for titles from the last two years or upcoming (default 0.5). */
  newShare?: number;
  seedsPerType?: number;
  exclude: Set<string>;
  rejected?: Recommendation[];
}

/** Build fresh recommendations. Does not save them; the caller decides. */
export async function generateRecommendations(deps: EngineDeps, opts: GenerateOptions): Promise<{ profile: TasteProfile; picks: ScoredCandidate[] }> {
  const profile = await buildTasteProfile(deps, opts.rejected, opts.accountId);
  const genreNames = await genreNameMaps(deps.seerr);
  const seedsPerType = opts.seedsPerType ?? 12;
  const candidates = new Map<string, Candidate>();

  const add = (r: SeerrResult, mediaType: MediaType, seed?: TasteEntry) => {
    if (r.mediaType !== mediaType && r.mediaType !== undefined) return;
    const key = recId(mediaType, r.id);
    let c = candidates.get(key);
    if (!c) {
      c = { result: r, mediaType, because: new Map() };
      candidates.set(key, c);
    }
    if (seed) c.because.set(seed.title, { entry: seed });
  };

  for (const mediaType of opts.mediaTypes) {
    let seeds: TasteEntry[];
    if (mediaType === "tv") {
      seeds = profile.shows.slice(0, seedsPerType);
    } else {
      seeds = profile.movies.slice(0, seedsPerType);
      // Few movies are played in Plex, so recently added library movies fill the gap.
      if (seeds.length < seedsPerType) seeds = seeds.concat(profile.libraryMovies.slice(0, seedsPerType - seeds.length));
    }
    await mapLimit(seeds.filter((s) => s.tmdbId), 4, async (seed) => {
      const page = await safe(deps.seerr.recommendations(mediaType, seed.tmdbId!), undefined);
      for (const r of page?.results ?? []) add({ ...r, mediaType }, mediaType, seed);
    });

    // Discovery pools catch new titles no seed points at; genre fit scores them.
    const pools = mediaType === "movie"
      ? [deps.seerr.discover("movies", { page: 1 }), deps.seerr.discover("movies", { page: 2 }), deps.seerr.discover("movies/upcoming", { page: 1 })]
      : [deps.seerr.discover("tv", { page: 1 }), deps.seerr.discover("tv", { page: 2 }), deps.seerr.discover("tv/upcoming", { page: 1 })];
    pools.push(deps.seerr.discover("trending", { page: 1 }));
    for (const page of await Promise.all(pools.map((p) => safe(p, undefined)))) {
      for (const r of page?.results ?? []) {
        if (r.mediaType === undefined || r.mediaType === mediaType) add({ ...r, mediaType }, mediaType);
      }
    }
  }

  const maxSeedWeight = {
    movie: Math.max(...profile.movies.map((m) => m.weight), ...profile.libraryMovies.slice(0, 1).map((m) => m.weight), 1),
    tv: Math.max(...profile.shows.map((s) => s.weight), 1),
  };
  const ctx: ScoreContext = { profile, genreNames, exclude: opts.exclude, maxSeedWeight };
  const scored = [...candidates.values()].map((c) => score(c, ctx)).filter((s): s is ScoredCandidate => Boolean(s));
  const picks: ScoredCandidate[] = [];
  for (const mediaType of opts.mediaTypes) {
    picks.push(...selectVaried(scored.filter((s) => s.mediaType === mediaType), opts.perType, opts.newShare ?? 0.5));
  }
  return { profile, picks };
}

/**
 * Pick `count` by score, reserving a share for new titles and allowing at most
 * two picks driven by the same seed, so one show doesn't produce every pick.
 */
export function selectVaried(candidates: ScoredCandidate[], count: number, newShare: number): ScoredCandidate[] {
  const sorted = [...candidates].sort((a, b) => b.score - a.score);
  const perSeed = new Map<string, number>();
  const chosen: ScoredCandidate[] = [];
  const take = (pool: ScoredCandidate[], limit: number) => {
    for (const c of pool) {
      if (chosen.length >= limit) return;
      if (chosen.includes(c)) continue;
      const seed = c.primarySeed;
      if (seed && (perSeed.get(seed) ?? 0) >= 2) continue;
      chosen.push(c);
      if (seed) perSeed.set(seed, (perSeed.get(seed) ?? 0) + 1);
    }
  };
  take(sorted.filter((c) => c.isNew), Math.ceil(count * newShare));
  take(sorted, count);
  // If the seed cap left the batch short, fill from the best remaining.
  for (const c of sorted) if (chosen.length < count && !chosen.includes(c)) chosen.push(c);
  return chosen.sort((a, b) => b.score - a.score);
}

export interface NewReleaseOptions {
  accountId?: number;
  mediaType: MediaType;
  pastDays: number;
  futureDays: number;
  count: number;
  exclude: Set<string>;
}

/** Recent and upcoming releases you don't have, ranked by fit with your taste. */
export async function newReleases(deps: EngineDeps, opts: NewReleaseOptions): Promise<ScoredCandidate[]> {
  const profile = await buildTasteProfile(deps, [], opts.accountId);
  const genreNames = await genreNameMaps(deps.seerr);
  const from = isoDate(-opts.pastDays);
  const to = isoDate(opts.futureDays);
  const params: Record<string, string> = opts.mediaType === "movie"
    ? { primaryReleaseDateGte: from, primaryReleaseDateLte: to, sortBy: "popularity.desc" }
    : { firstAirDateGte: from, firstAirDateLte: to, sortBy: "popularity.desc" };
  const category = opts.mediaType === "movie" ? "movies" : "tv";
  const pages = await Promise.all([1, 2, 3, 4].map((page) => safe(deps.seerr.discover(category, { ...params, page }), undefined)));

  const ctx: ScoreContext = { profile, genreNames, exclude: opts.exclude, maxSeedWeight: { movie: 1, tv: 1 } };
  const seen = new Set<number>();
  const scored: ScoredCandidate[] = [];
  for (const page of pages) {
    for (const r of page?.results ?? []) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const s = score({ result: { ...r, mediaType: opts.mediaType }, mediaType: opts.mediaType, because: new Map() }, ctx);
      if (s) scored.push(s);
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, opts.count);
}
