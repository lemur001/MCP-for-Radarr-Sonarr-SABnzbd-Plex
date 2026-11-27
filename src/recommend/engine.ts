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
import type { Rating, Recommendation, RatedPerson } from "./store.js";
import { FeatureCache, inverseFrequency, isQuotableKeyword, sharedFeatures, similarity, tasteVector, type Seed, type TitleFeatures } from "./features.js";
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
  /** Set when the entry comes from your own rating rather than Plex plays. */
  rating?: Rating;
  ratingKey?: string;
}

export interface TasteProfile {
  /** What you've been watching lately (last 30 days), weighted by recent plays. */
  recent: TasteEntry[];
  /** Titles you rated "didn't like"; what TMDB links to them is scored down. */
  disliked: TasteEntry[];
  shows: TasteEntry[];
  movies: TasteEntry[];
  libraryMovies: TasteEntry[];
  genres: Array<{ name: string; affinity: number }>;
  languages: string[];
  owned: { movie: Set<number>; tv: Set<number> };
}

export interface EngineDeps {
  /** Disk cache of keywords and people per title (optional; without it, matching falls back to genres). */
  features?: FeatureCache;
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

export async function buildTasteProfile(deps: EngineDeps, rejected: Recommendation[] = [], accountId: number = OWNER_ACCOUNT, rated: Recommendation[] = []): Promise<TasteProfile> {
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
        ratingKey: s.ratingKey,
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
      ratingKey: m.ratingKey,
      genres: genresOf(m),
    };
    (plays > 0 ? movies : libraryMovies).push(entry);
  }
  movies.sort((a, b) => b.weight - a.weight || (b.lastViewed ?? "").localeCompare(a.lastViewed ?? ""));
  libraryMovies.sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0));

  // Your ratings. Loved and liked titles join your favorites, weighted against
  // your heaviest Plex favorite of the same type; ratings beat play counts.
  const RATING_FACTOR: Partial<Record<Rating, number>> = { loved: 0.8, liked: 0.5 };
  const asEntry = (r: Recommendation, weight: number): TasteEntry => ({
    title: r.title, mediaType: r.mediaType, tmdbId: r.tmdbId, plays: 0, weight, year: r.year,
    genres: r.genres.flatMap(normalizeGenres), rating: r.myRating,
  });
  const disliked: TasteEntry[] = [];
  for (const r of rated) {
    if (!r.myRating) continue;
    if (r.myRating === "disliked") { disliked.push(asEntry(r, 0)); continue; }
    const factor = RATING_FACTOR[r.myRating];
    if (!factor) continue;
    const list = r.mediaType === "tv" ? shows : movies;
    const top = Math.max(...list.map((e) => e.weight), r.mediaType === "tv" ? 10 : 7);
    const entry = asEntry(r, factor * top);
    const existing = list.find((e) => e.tmdbId === r.tmdbId);
    if (existing) Object.assign(existing, { weight: Math.max(existing.weight, entry.weight), rating: r.myRating });
    else list.push(entry);
  }
  shows.sort((a, b) => b.weight - a.weight);
  movies.sort((a, b) => b.weight - a.weight);

  // Genre affinity: play-weighted, library movies count a little, rejections subtract.
  const genreWeight = new Map<string, number>();
  const bump = (genres: string[], w: number) => {
    for (const g of genres) genreWeight.set(g, (genreWeight.get(g) ?? 0) + w);
  };
  for (const e of [...shows, ...movies]) bump(e.genres, e.weight);
  for (const e of libraryMovies) bump(e.genres, 0.25);
  const max = Math.max(...genreWeight.values(), 1);
  for (const r of rejected) bump(r.genres.flatMap(normalizeGenres), -0.05 * max);
  for (const d of disliked) bump(d.genres, -0.15 * max);
  const genres = [...genreWeight.entries()]
    .map(([name, w]) => ({ name, affinity: Math.max(0, Math.round((w / max) * 100) / 100) }))
    .filter((g) => g.affinity > 0)
    .sort((a, b) => b.affinity - a.affinity);

  // Everything already owned, by TMDB id, from every source that knows.
  const owned = { movie: new Set<number>(), tv: new Set<number>() };
  for (const m of movieItems) { const id = tmdbOf(m); if (id) owned.movie.add(id); }
  for (const s of showItems) { const id = tmdbOf(s); if (id) owned.tv.add(id); }

  // Current binge: plays in the last 30 days. With nothing that recent, the
  // three most recently watched titles stand in.
  const since = Date.now() / 1000 - 30 * 86_400;
  const recentPlays = new Map<string, number>();
  for (const h of await deps.plex.getHistory(3000, accountId).catch(() => [])) {
    if (h.viewedAt < since) continue;
    const key = h.type === "episode" ? h.grandparentKey?.split("/").pop() : h.type === "movie" ? h.ratingKey : undefined;
    if (key) recentPlays.set(key, (recentPlays.get(key) ?? 0) + 1);
  }
  let recent: TasteEntry[] = [...shows, ...movies]
    .filter((e) => e.ratingKey && recentPlays.has(e.ratingKey))
    .map((e) => ({ ...e, weight: Math.log2(1 + recentPlays.get(e.ratingKey!)!) }))
    .sort((a, b) => b.weight - a.weight);
  if (!recent.length) {
    recent = [...shows, ...movies]
      .filter((e) => e.lastViewed)
      .sort((a, b) => b.lastViewed!.localeCompare(a.lastViewed!))
      .slice(0, 3)
      .map((e) => ({ ...e, weight: 1 }));
  }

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

  return { recent, disliked, shows, movies, libraryMovies, genres, languages, owned };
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
  /** "like" = more like what you're watching; "different" = wider taste. */
  row?: "like" | "different";
}

interface ScoreContext {
  /** How many titles you didn't like point to each candidate ("m123" / "t456"). */
  penalties?: Map<string, number>;
  profile: TasteProfile;
  /** Heaviest seed weight per type, so one huge show cannot swamp everything. */
  maxSeedWeight: Record<MediaType, number>;
  genreNames: Record<MediaType, Map<number, string>>;
  exclude: Set<string>;
}

/** One seed as a verb phrase: "played 494 episodes of X (about 6 times through)". */
function describeSeed(e: TasteEntry): string {
  if (e.mediaType === "tv" && !e.rating) {
    const passes = e.passes && e.passes >= 1.5 ? ` (about ${Math.round(e.passes)} times through)` : "";
    return `played ${e.plays.toLocaleString("en-US")} episode${e.plays === 1 ? "" : "s"} of ${e.title}${passes}`;
  }
  const name = e.year ? `${e.title} (${e.year})` : e.title;
  if (e.rating === "loved" || e.rating === "liked") return `${e.rating} ${name}`;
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

  const dislikePenalty = 3 * (ctx.penalties?.get(recId(c.mediaType, r.id)) ?? 0);
  const total = recSignal + 4 * genreScore + quality + recency - languagePenalty - dislikePenalty;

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
  /** People you marked as favorites or "not for me". */
  people?: RatedPerson[];
  /** How many top candidates per type get the detailed keyword/people match (default 160). */
  poolSize?: number;
  /** Titles you rated; they shape the profile and are never suggested. */
  rated?: Recommendation[];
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
  const profile = await buildTasteProfile(deps, opts.rejected, opts.accountId, opts.rated);
  const genreNames = await genreNameMaps(deps.seerr);
  const seedsPerType = opts.seedsPerType ?? 12;
  const candidates = new Map<string, Candidate>();
  const people = opts.people ?? [];
  const favorites = new Map(people.filter((p) => p.rating === "favorite").map((p) => [p.id, p]));
  const avoided = new Set(people.filter((p) => p.rating === "avoid").map((p) => p.id));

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

  const seedsByType: Record<MediaType, TasteEntry[]> = { movie: [], tv: [] };
  for (const mediaType of opts.mediaTypes) {
    let seeds: TasteEntry[];
    if (mediaType === "tv") {
      seeds = profile.shows.slice(0, seedsPerType);
    } else {
      seeds = profile.movies.slice(0, seedsPerType);
      // Few movies are played in Plex, so recently added library movies fill the gap.
      if (seeds.length < seedsPerType) seeds = seeds.concat(profile.libraryMovies.slice(0, seedsPerType - seeds.length));
    }
    // The current binge always seeds, even when it isn't an all-time favorite.
    for (const r of profile.recent.filter((e) => e.mediaType === mediaType)) {
      if (!seeds.some((s) => s.tmdbId === r.tmdbId)) seeds.push(profile[mediaType === "tv" ? "shows" : "movies"].find((e) => e.tmdbId === r.tmdbId) ?? r);
    }
    seedsByType[mediaType] = seeds;
    await mapLimit(seeds.filter((s) => s.tmdbId), 4, async (seed) => {
      const page = await safe(deps.seerr.recommendations(mediaType, seed.tmdbId!), undefined);
      for (const r of page?.results ?? []) add({ ...r, mediaType }, mediaType, seed);
    });

    // Discovery pools catch new titles no seed points at.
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

  // Favorite people: their other work is a candidate pool of its own.
  await mapLimit([...favorites.keys()].slice(0, 15), 4, async (id) => {
    const credits = await safe(deps.seerr.personCredits(id), undefined);
    const works = [...(credits?.cast ?? []), ...(credits?.crew ?? [])]
      .filter((w) => (w.mediaType === "movie" || w.mediaType === "tv") && opts.mediaTypes.includes(w.mediaType))
      .sort((a, b) => ((b as { popularity?: number }).popularity ?? 0) - ((a as { popularity?: number }).popularity ?? 0))
      .slice(0, 20);
    for (const w of works) add(w, w.mediaType as MediaType);
  });

  const maxSeedWeight = {
    movie: Math.max(...profile.movies.map((m) => m.weight), ...profile.libraryMovies.slice(0, 1).map((m) => m.weight), 1),
    tv: Math.max(...profile.shows.map((s) => s.weight), 1),
  };
  // What TMDB recommends from titles you didn't like is scored down.
  const penalties = new Map<string, number>();
  await mapLimit(profile.disliked.filter((d) => d.tmdbId).slice(0, 10), 4, async (d) => {
    const page = await safe(deps.seerr.recommendations(d.mediaType, d.tmdbId!), undefined);
    for (const r of page?.results ?? []) {
      const key = recId(d.mediaType, r.id);
      penalties.set(key, (penalties.get(key) ?? 0) + 1);
    }
  });
  const ctx: ScoreContext = { profile, genreNames, exclude: opts.exclude, maxSeedWeight, penalties };
  const base = [...candidates.values()]
    .map((c) => ({ c, s: score(c, ctx) }))
    .filter((x): x is { c: Candidate; s: ScoredCandidate } => Boolean(x.s));

  const picks: ScoredCandidate[] = [];
  for (const mediaType of opts.mediaTypes) {
    const pool = base.filter((x) => x.s.mediaType === mediaType).sort((a, b) => b.s.score - a.s.score).slice(0, opts.poolSize ?? 160);
    if (!deps.features) {
      picks.push(...selectVaried(pool.map((x) => x.s), opts.perType, opts.newShare ?? 0.5));
      continue;
    }
    picks.push(...(await rankWithFeatures(deps, deps.features, mediaType, pool, seedsByType[mediaType], profile, favorites, avoided, opts)));
  }
  return { profile, picks };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function listPhrase(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Plain-language reason from the features a candidate shares with a taste vector. */
function featureReasons(shared: ReturnType<typeof sharedFeatures>, self: string): string[] {
  const reasons: string[] = [];
  const person = shared.find((f) => f.kind !== "keyword" && f.seed && f.seed !== self);
  if (person) {
    const verb = { creator: "Created by", director: "Directed by", writer: "Written by", lead: "Stars", cast: "Features" }[person.kind as Exclude<typeof person.kind, "keyword">];
    reasons.push(`${verb} ${person.label}, ${person.kind === "lead" || person.kind === "cast" ? "from" : "like"} ${person.seed}`);
  }
  const keywords = shared.filter((f) => f.kind === "keyword" && f.seed && f.seed !== self && isQuotableKeyword(f.label)).slice(0, 3);
  if (keywords.length) reasons.push(`${cap(listPhrase(keywords.map((k) => k.label)))}, like ${keywords[0].seed}`);
  return reasons;
}

/**
 * Score a candidate pool by the keywords and people it shares with your
 * long-term favorites and with what you're watching now, and split the picks
 * into two rows: more like your current binge, and something different that
 * still fits your wider taste.
 */
async function rankWithFeatures(
  deps: EngineDeps,
  cache: FeatureCache,
  mediaType: MediaType,
  pool: Array<{ c: Candidate; s: ScoredCandidate }>,
  seeds: TasteEntry[],
  profile: TasteProfile,
  favorites: Map<number, RatedPerson>,
  avoided: Set<number>,
  opts: GenerateOptions,
): Promise<ScoredCandidate[]> {
  const featuresOf = new Map<string, TitleFeatures>();
  const fetch = async (type: MediaType, id: number) => {
    const key = recId(type, id);
    if (!featuresOf.has(key)) {
      const f = await cache.get(deps.seerr, type, id);
      if (f) featuresOf.set(key, f);
    }
    return featuresOf.get(key);
  };
  const recentSeeds = profile.recent.filter((e) => e.mediaType === mediaType && e.tmdbId);
  await mapLimit([...seeds, ...recentSeeds].filter((s) => s.tmdbId), 6, async (s) => { await fetch(mediaType, s.tmdbId!); });
  await mapLimit(pool, 6, async (x) => { await fetch(mediaType, x.s.tmdbId); });

  const seedOf = (entries: TasteEntry[]): Seed[] => entries
    .filter((e) => e.tmdbId && featuresOf.has(recId(mediaType, e.tmdbId)))
    .map((e) => ({ title: e.title, weight: e.weight, features: featuresOf.get(recId(mediaType, e.tmdbId!))! }));
  const idf = inverseFrequency([...featuresOf.values()]);
  const longVec = tasteVector(seedOf(seeds), idf);
  const recentVec = tasteVector(seedOf(recentSeeds), idf);
  const recentTitles = new Set(recentSeeds.map((e) => e.title));

  const rows = pool.map(({ c, s }) => {
    const f = featuresOf.get(recId(mediaType, s.tmdbId));
    const simLong = f ? similarity(longVec, f, idf) : 0;
    const simRecent = f && recentSeeds.length ? similarity(recentVec, f, idf) : 0;
    const peopleIn = f ? [...new Map(f.people.map((p) => [p.id, p])).values()] : [];
    const fav = peopleIn.filter((p) => favorites.has(p.id));
    const avoid = peopleIn.some((p) => avoided.has(p.id));
    const fromRecent = [...c.because.keys()].some((t) => recentTitles.has(t));
    return { c, s, f, simLong, simRecent, fav, avoid, fromRecent };
  });
  const maxLong = Math.max(...rows.map((r) => r.simLong), 1e-9);
  const maxRecent = Math.max(...rows.map((r) => r.simRecent), 1e-9);

  const finish = (r: (typeof rows)[number], row: "like" | "different", total: number): ScoredCandidate => {
    const vec = row === "like" ? recentVec : longVec;
    const reasons: string[] = [];
    if (r.fav.length) reasons.push(`${r.fav.length > 1 ? "Stars" : r.fav[0].role === "lead" || r.fav[0].role === "cast" ? "Stars" : "From"} ${listPhrase(r.fav.slice(0, 2).map((p) => p.name))}, ${r.fav.length > 1 ? "favorites" : "a favorite"} of yours`);
    if (r.f) reasons.push(...featureReasons(sharedFeatures(vec, r.f, idf, 12), r.s.title));
    if (reasons.length < 2) {
      const seedLine = r.s.reasons.find((x) => x.startsWith("You "));
      if (seedLine) reasons.push(seedLine);
    }
    reasons.push(...r.s.reasons.filter((x) => x.startsWith("New:") || x.startsWith("Not out yet") || x.startsWith("Rated ")));
    if (reasons.length === 0) reasons.push(...r.s.reasons);
    return { ...r.s, score: Math.round(total * 100) / 100, reasons: [...new Set(reasons)].slice(0, 4), row };
  };

  const scoredRows = rows.filter((r) => !r.avoid).map((r) => {
    const people = Math.min(r.fav.length, 2) * 2.5;
    const nRecent = r.simRecent / maxRecent;
    const nLong = r.simLong / maxLong;
    const like = r.s.score * 0.6 + 6 * nRecent + (r.fromRecent ? 2 : 0) + people;
    const different = r.s.score * 0.6 + 6 * nLong - 5 * nRecent - (r.fromRecent ? 3 : 0) + people;
    return { r, like, different };
  });

  const likeCount = Math.ceil(opts.perType / 2);
  const likePicks = selectVaried(scoredRows.map((x) => finish(x.r, "like", x.like)), likeCount, opts.newShare ?? 0.5);
  const taken = new Set(likePicks.map((p) => p.tmdbId));
  const differentPicks = selectVaried(
    scoredRows.filter((x) => !taken.has(x.r.s.tmdbId)).map((x) => finish(x.r, "different", x.different)),
    opts.perType - likeCount,
    opts.newShare ?? 0.5,
  );
  return [...likePicks, ...differentPicks];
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

export interface TasteInsights {
  recent: Array<{ title: string; mediaType: MediaType; tmdbId?: number }>;
  favorites: Array<{ title: string; mediaType: MediaType; tmdbId?: number; why: string }>;
  people: Array<{ id: number; name: string; roles: string[]; from: string[] }>;
  keywords: Array<{ id: number; name: string; from: string[] }>;
  genres: Array<{ name: string; affinity: number }>;
  languages: string[];
}

/**
 * What the engine has learned about someone: the people and specific themes
 * their favorites share (things that recur across favorites outrank one-offs),
 * their current binge, and genre affinity.
 */
export async function tasteInsights(
  deps: EngineDeps,
  opts: { accountId?: number; rated?: Recommendation[]; rejected?: Recommendation[] },
): Promise<TasteInsights> {
  const profile = await buildTasteProfile(deps, opts.rejected ?? [], opts.accountId, opts.rated ?? []);
  const seeds = [...profile.shows.slice(0, 15), ...profile.movies.slice(0, 15)].filter((e) => e.tmdbId);
  const people = new Map<number, { id: number; name: string; roles: Set<string>; from: Map<string, number> }>();
  const keywords = new Map<number, { id: number; name: string; from: Map<string, number> }>();
  if (deps.features) {
    await mapLimit(seeds, 6, async (e) => {
      const f = await deps.features!.get(deps.seerr, e.mediaType, e.tmdbId!);
      if (!f) return;
      for (const p of f.people) {
        const entry = people.get(p.id) ?? { id: p.id, name: p.name, roles: new Set<string>(), from: new Map<string, number>() };
        entry.roles.add(p.role === "lead" || p.role === "cast" ? "actor" : p.role);
        entry.from.set(e.title, Math.max(entry.from.get(e.title) ?? 0, e.weight));
        people.set(p.id, entry);
      }
      for (const k of f.keywords) {
        const entry = keywords.get(k.id) ?? { id: k.id, name: k.name, from: new Map<string, number>() };
        entry.from.set(e.title, Math.max(entry.from.get(e.title) ?? 0, e.weight));
        keywords.set(k.id, entry);
      }
    });
  }
  // Rank by how much the favorites sharing it count (more favorites, heavier favorites,
  // and makers over cast), so a show's creator outranks a supporting actor.
  const ROLE_RANK: Record<string, number> = { creator: 2.5, director: 2, writer: 1.5, actor: 1 };
  const strength = (x: { from: Map<string, number>; roles?: Set<string> }) =>
    [...x.from.values()].reduce((s, w) => s + w, 0) * (1 + 0.5 * (x.from.size - 1)) *
    Math.max(...[...(x.roles ?? new Set(["actor"]))].map((r) => ROLE_RANK[r] ?? 1));
  const rank = <T extends { from: Map<string, number>; roles?: Set<string> }>(list: T[]) => list.sort((a, b) => strength(b) - strength(a));
  const titlesBy = (from: Map<string, number>) => [...from.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  return {
    recent: profile.recent.map((e) => ({ title: e.title, mediaType: e.mediaType, tmdbId: e.tmdbId })),
    favorites: seeds.slice(0, 20).sort((a, b) => b.weight - a.weight).map((e) => ({
      title: e.title, mediaType: e.mediaType, tmdbId: e.tmdbId,
      why: e.rating ? `You ${e.rating} it` : describeSeed(e).replace(/^\w/, (c) => c.toUpperCase()),
    })),
    people: rank([...people.values()]).filter((p) => p.from.size > 1 || p.roles.has("creator") || p.roles.has("director")).slice(0, 15)
      .map((p) => ({ id: p.id, name: p.name, roles: [...p.roles], from: titlesBy(p.from).slice(0, 4) })),
    keywords: rank([...keywords.values()]).filter((k) => k.from.size > 1 && isQuotableKeyword(k.name)).slice(0, 20)
      .map((k) => ({ id: k.id, name: k.name, from: titlesBy(k.from).slice(0, 4) })),
    genres: profile.genres.slice(0, 10),
    languages: profile.languages,
  };
}
