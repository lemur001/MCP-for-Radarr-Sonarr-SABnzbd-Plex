/**
 * Recommendation queue operations, shared by the MCP tools and the web feed:
 * generating, deciding (approve, pass, reject, restore, watched), filling in
 * details, and tracking added titles until they are watched in Plex.
 */

import type { Ctx, UserQueue } from "../context.js";
import type { MediaType } from "../clients/seerr.js";
import { MEDIA_STATUS_NAME, isOwnedOrRequested, resultTitle } from "../clients/seerr.js";
import { externalId, type PlexItem } from "../clients/plex.js";
import type { QueueItem } from "../clients/arr.js";
import { generateRecommendations, tasteInsights, type EngineDeps, type ScoredCandidate } from "./engine.js";
import { fetchDetails } from "./details.js";
import { excludedIds, recId, type Rating, type Recommendation, type PersonRating, type RatedPerson } from "./store.js";
import { FeatureCache } from "./features.js";
import { join } from "node:path";

const featureCaches = new Map<string, FeatureCache>();
function featureCache(ctx: Ctx): FeatureCache {
  const dir = join(ctx.config.dataDir, "cache", "features");
  if (!featureCaches.has(dir)) featureCaches.set(dir, new FeatureCache(dir));
  return featureCaches.get(dir)!;
}

export function engineDeps(ctx: Ctx): EngineDeps | string {
  if (!ctx.plex) return "Plex is not configured (PLEX_URL, PLEX_TOKEN); recommendations are built from Plex watch history.";
  if (!ctx.seerr) return "Seerr is not configured (SEERR_URL, SEERR_API_KEY); recommendations come from Seerr.";
  return { plex: ctx.plex, seerr: ctx.seerr, radarr: ctx.radarr, sonarr: ctx.sonarr, features: featureCache(ctx) };
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

/** Fetch feed details for the given ids that don't have them yet, and save them. */
export async function fillDetails(ctx: Ctx, ids: string[], q: UserQueue = ctx.queueFor(1)): Promise<void> {
  if (!ctx.seerr || !ids.length) return;
  const seerr = ctx.seerr;
  const wanted = new Set(ids);
  const missing = q.store.load().filter((r) => wanted.has(r.id) && !r.details);
  const fetched = new Map<string, Recommendation["details"]>();
  await mapLimit(missing, 4, async (r) => {
    try {
      fetched.set(r.id, await fetchDetails(seerr, r.mediaType, r.tmdbId, ctx.config.region));
    } catch {
      // Leave it for the next attempt; the card still shows title, overview and reasons.
    }
  });
  if (fetched.size) q.store.update((items) => { for (const r of items) if (fetched.has(r.id)) r.details = fetched.get(r.id); });
}

/**
 * Generate recommendations and put the new ones at the top of the feed.
 * Titles passed long enough ago can come back; everything else in the queue is skipped.
 */
export async function runRecommendations(ctx: Ctx, opts: { mediaTypes: MediaType[]; perType: number }, q: UserQueue = ctx.queueFor(1)) {
  const deps = engineDeps(ctx);
  if (typeof deps === "string") throw new Error(deps);
  const existing = q.store.load();
  const { picks } = await generateRecommendations(deps, {
    mediaTypes: opts.mediaTypes,
    perType: opts.perType,
    accountId: q.accountId,
    rated: existing.filter((r) => r.status === "seen"),
    people: q.profile.people(),
    exclude: excludedIds(existing, ctx.config.passCooldownDays),
    rejected: existing.filter((r) => r.status === "rejected"),
  });
  const now = new Date().toISOString();
  const added: Recommendation[] = [];
  const returned: Recommendation[] = [];
  q.store.update((items) => {
    for (const pick of picks) {
      const id = recId(pick.mediaType, pick.tmdbId);
      const old = items.find((r) => r.id === id);
      if (old) {
        // A passed title that still fits: back to the top of the feed.
        Object.assign(old, fromCandidate(pick, now), { status: "pending", passCount: old.passCount, details: old.details, decidedAt: undefined });
        returned.push(old);
      } else {
        const rec = fromCandidate(pick, now);
        items.push(rec);
        added.push(rec);
      }
    }
  });
  await fillDetails(ctx, [...added, ...returned].map((r) => r.id), q);
  const pendingTotal = q.store.load().filter((r) => r.status === "pending").length;
  return { added, returned, pendingTotal };
}

function fromCandidate(c: ScoredCandidate, now: string): Recommendation {
  return {
    id: recId(c.mediaType, c.tmdbId), mediaType: c.mediaType, tmdbId: c.tmdbId, title: c.title, year: c.year,
    releaseDate: c.releaseDate, overview: c.overview, genres: c.genres, rating: c.rating, score: c.score,
    reasons: c.reasons, status: "pending", createdAt: now, ...(c.row ? { row: c.row } : {}),
  };
}

export type Decision = "approve" | "requested" | "pass" | "reject" | "restore" | "watched";

export interface DecisionResult {
  id: string;
  ok: boolean;
  title?: string;
  status?: string;
  message: string;
  seerrRequestId?: number | null;
}

/** Apply one decision to one queue item. */
export async function decide(ctx: Ctx, id: string, decision: Decision, reason?: string, q: UserQueue = ctx.queueFor(1)): Promise<DecisionResult> {
  const rec = q.store.load().find((r) => r.id === id);
  if (!rec) return { id, ok: false, message: "No recommendation with this id" };
  const now = new Date().toISOString();
  const set = (patch: Partial<Recommendation>) => q.store.update((items) => { Object.assign(items.find((r) => r.id === id)!, patch); });

  switch (decision) {
    case "approve": {
      if (rec.status !== "pending" && rec.status !== "passed") return { id, ok: false, title: rec.title, message: `Already ${rec.status}` };
      if (!ctx.seerr) return { id, ok: false, title: rec.title, message: "Seerr is not configured" };
      const details = await ctx.seerr.details(rec.mediaType, rec.tmdbId);
      let requestId: number | undefined;
      let message: string;
      if (isOwnedOrRequested(details)) {
        message = `Already ${MEDIA_STATUS_NAME[details.mediaInfo!.status]} in Seerr; nothing new requested`;
      } else {
        const created = await ctx.seerr.createRequest({ mediaType: rec.mediaType, mediaId: rec.tmdbId, ...(rec.mediaType === "tv" ? { seasons: "all" as const } : {}) });
        requestId = created.id;
        message = "Requested in Seerr and sent for download";
      }
      set({ status: "added", decidedAt: now, seerrRequestId: requestId });
      return { id, ok: true, title: resultTitle(details), status: "added", message, seerrRequestId: requestId ?? null };
    }
    case "requested":
      // Already requested somewhere else (for example Seerr's own Request button).
      if (rec.status === "added" || rec.status === "watched") return { id, ok: false, title: rec.title, message: `Already ${rec.status}` };
      set({ status: "added", decidedAt: now });
      return { id, ok: true, title: rec.title, status: "added", message: "Marked as added" };
    case "pass":
      if (rec.status !== "pending") return { id, ok: false, title: rec.title, message: `Only pending titles can be passed (this one is ${rec.status})` };
      set({ status: "passed", decidedAt: now, passCount: (rec.passCount ?? 0) + 1 });
      return { id, ok: true, title: rec.title, status: "passed", message: `Passed; it can come back after ${ctx.config.passCooldownDays} days if it still fits` };
    case "reject":
      if (rec.status !== "pending" && rec.status !== "passed") return { id, ok: false, title: rec.title, message: `Only pending or passed titles can be rejected (this one is ${rec.status})` };
      set({ status: "rejected", decidedAt: now, ...(reason ? { rejectReason: reason } : {}) });
      return { id, ok: true, title: rec.title, status: "rejected", message: "Rejected; it will not be suggested again" };
    case "restore":
      if (rec.status !== "rejected" && rec.status !== "passed") return { id, ok: false, title: rec.title, message: `Only rejected or passed titles can be restored (this one is ${rec.status})` };
      set({ status: "pending", decidedAt: undefined, rejectReason: undefined, createdAt: now });
      return { id, ok: true, title: rec.title, status: "pending", message: "Back in the feed" };
    case "watched":
      if (rec.status === "watched") return { id, ok: false, title: rec.title, message: "Already watched" };
      set({ status: "watched", watchedAt: now, watchedBy: "manual" });
      return { id, ok: true, title: rec.title, status: "watched", message: "Marked watched; it is off the feed" };
  }
}

export interface PipelineStatus {
  stage: "requested" | "waiting for release" | "searching" | "downloading" | "downloaded" | "ready" | "watched";
  label: string;
  progress?: number;
}

function progressOf(records: QueueItem[]): number | undefined {
  const size = records.reduce((s, q) => s + (q.size || 0), 0);
  if (!size) return undefined;
  const left = records.reduce((s, q) => s + (q.sizeleft || 0), 0);
  return Math.round((1 - left / size) * 100);
}

/**
 * Where each added title is: requested, downloading, waiting for Plex, ready, or watched.
 * Titles Plex reports as watched (a movie played, or every episode of a show played)
 * are moved to "watched" in the store.
 */
export async function refreshAdded(ctx: Ctx, q: UserQueue = ctx.queueFor(1)): Promise<Map<string, PipelineStatus>> {
  const added = q.store.load().filter((r) => r.status === "added");
  const out = new Map<string, PipelineStatus>();
  if (!added.length) return out;
  const wantMovies = added.some((r) => r.mediaType === "movie");
  const wantShows = added.some((r) => r.mediaType === "tv");
  const safe = <T>(p: Promise<T> | undefined, fallback: T) => (p ?? Promise.resolve(fallback)).catch(() => fallback);

  const [movies, movieQueue, series, seriesQueue, plexItems] = await Promise.all([
    wantMovies ? safe(ctx.radarr?.getMovies(), []) : [],
    wantMovies ? safe(ctx.radarr?.getAllQueue(), []) : [],
    wantShows ? safe(ctx.sonarr?.getSeries(), []) : [],
    wantShows ? safe(ctx.sonarr?.getAllQueue(), []) : [],
    (async () => {
      if (!ctx.plex) return [] as PlexItem[];
      const plex = ctx.plex;
      const sections = await safe(plex.getSections(), []);
      const lists = await Promise.all(sections
        .filter((s) => (s.type === "movie" && wantMovies) || (s.type === "show" && wantShows))
        .map((s) => safe(plex.getAll(s.key, s.type === "movie" ? 1 : 2), [])));
      return lists.flat();
    })(),
  ]);

  const plexByTmdb = new Map<string, PlexItem>();
  for (const item of plexItems) {
    const id = externalId(item, "tmdb");
    if (id) plexByTmdb.set(`${item.type === "movie" ? "m" : "t"}${id}`, item);
  }

  const nowWatched: string[] = [];
  for (const r of added) {
    const plex = plexByTmdb.get(r.id);
    if (plex) {
      const watched = r.mediaType === "movie"
        ? (plex.viewCount ?? 0) > 0
        : (plex.leafCount ?? 0) > 0 && (plex.viewedLeafCount ?? 0) >= (plex.leafCount ?? 0);
      if (watched) {
        nowWatched.push(r.id);
        out.set(r.id, { stage: "watched", label: "Watched" });
        continue;
      }
      const playable = r.mediaType === "movie" ? (plex.Media ?? []).some((m) => (m.Part ?? []).some((p) => p.file)) : (plex.leafCount ?? 0) > 0;
      if (playable) {
        const seen = plex.viewedLeafCount ?? 0;
        out.set(r.id, { stage: "ready", label: r.mediaType === "tv" && seen > 0 ? `In Plex, ${seen} of ${plex.leafCount} episodes watched` : "Ready to watch in Plex" });
        continue;
      }
    }
    if (r.mediaType === "movie") {
      const movie = movies.find((m) => m.tmdbId === r.tmdbId);
      const queued = movie ? movieQueue.filter((q) => q.movieId === movie.id) : [];
      if (!movie) out.set(r.id, { stage: "requested", label: "Requested" });
      else if (queued.length) out.set(r.id, { stage: "downloading", label: "Downloading", progress: progressOf(queued) });
      else if (movie.hasFile) out.set(r.id, { stage: "downloaded", label: "Downloaded, waiting for Plex" });
      else if (!movie.isAvailable) out.set(r.id, { stage: "waiting for release", label: "Waiting for release" });
      else out.set(r.id, { stage: "searching", label: "Searching for a release" });
    } else {
      const show = series.find((s) => s.tmdbId === r.tmdbId);
      const queued = show ? seriesQueue.filter((q) => q.seriesId === show.id) : [];
      const files = show?.statistics?.episodeFileCount ?? 0;
      if (!show) out.set(r.id, { stage: "requested", label: "Requested" });
      else if (queued.length) out.set(r.id, { stage: "downloading", label: `Downloading ${queued.length} episode${queued.length > 1 ? "s" : ""}`, progress: progressOf(queued) });
      else if (files > 0) out.set(r.id, { stage: "downloaded", label: "Downloaded, waiting for Plex" });
      else if ((show.statistics?.episodeCount ?? 0) === 0) out.set(r.id, { stage: "waiting for release", label: "Waiting for episodes to air" });
      else out.set(r.id, { stage: "searching", label: "Searching for episodes" });
    }
  }

  if (nowWatched.length) {
    const now = new Date().toISOString();
    q.store.update((items) => {
      for (const r of items) if (nowWatched.includes(r.id)) Object.assign(r, { status: "watched", watchedAt: now, watchedBy: "plex" });
    });
  }
  return out;
}

/**
 * Titles requested outside this tool (Seerr's Request button, another app)
 * move from pending or passed to added, so the feed stays accurate.
 */
export async function reconcileRequested(ctx: Ctx, q: UserQueue = ctx.queueFor(1)): Promise<string[]> {
  if (!ctx.seerr) return [];
  const open = q.store.load().filter((r) => r.status === "pending" || r.status === "passed");
  if (!open.length) return [];
  const result = await ctx.seerr.listRequests({ filter: "all", take: 200, sort: "added" }).catch(() => undefined);
  if (!result) return [];
  const requested = new Set(result.results.map((r) => `${(r.type ?? r.media?.mediaType) === "tv" ? "t" : "m"}${r.media?.tmdbId}`));
  const moved = open.filter((r) => requested.has(r.id)).map((r) => r.id);
  if (moved.length) {
    const now = new Date().toISOString();
    q.store.update((items) => { for (const r of items) if (moved.includes(r.id)) Object.assign(r, { status: "added", decidedAt: now }); });
  }
  return moved;
}

/**
 * Rate a title you've seen, from anywhere (it doesn't need to be a recommendation
 * or in your library). Loved and liked titles join your favorites; didn't-like
 * titles push similar ones down. A null rating clears it.
 */
export async function rateTitle(ctx: Ctx, q: UserQueue, mediaType: MediaType, tmdbId: number, rating: Rating | null) {
  const id = recId(mediaType, tmdbId);
  const now = new Date().toISOString();
  const existing = q.store.load().find((r) => r.id === id);
  if (rating === null) {
    if (!existing || existing.status !== "seen") return { id, ok: false, message: "Not rated" };
    q.store.update((items) => {
      const i = items.findIndex((r) => r.id === id);
      const r = items[i];
      if (r.statusBeforeSeen) Object.assign(r, { status: r.statusBeforeSeen, myRating: undefined, ratedAt: undefined, statusBeforeSeen: undefined });
      else items.splice(i, 1);
    });
    return { id, ok: true, message: "Rating cleared" };
  }
  if (existing) {
    q.store.update((items) => {
      const r = items.find((x) => x.id === id)!;
      if (r.status !== "seen") r.statusBeforeSeen = r.status;
      Object.assign(r, { status: "seen", myRating: rating, ratedAt: now });
    });
    return { id, ok: true, title: existing.title, rating, message: "Rated" };
  }
  if (!ctx.seerr) return { id, ok: false, message: "Seerr is not configured" };
  const d = await ctx.seerr.details(mediaType, tmdbId) as Awaited<ReturnType<NonNullable<Ctx["seerr"]>["details"]>> & { genres?: Array<{ name: string }> };
  const date = d.releaseDate || d.firstAirDate;
  const rec: Recommendation = {
    id, mediaType, tmdbId, title: resultTitle(d), year: date ? Number(date.slice(0, 4)) : undefined, releaseDate: date || undefined,
    overview: (d.overview ?? "").slice(0, 300), genres: (d.genres ?? []).map((g) => g.name.toLowerCase()),
    rating: d.voteCount && d.voteCount >= 20 ? d.voteAverage : undefined, score: 0, reasons: [],
    status: "seen", myRating: rating, ratedAt: now, createdAt: now,
  };
  q.store.update((items) => { items.push(rec); });
  await fillDetails(ctx, [id], q);
  return { id, ok: true, title: rec.title, rating, message: "Rated" };
}

/** Mark a person (actor, director, creator) as a favorite or "not for me"; null clears it. */
export async function ratePerson(ctx: Ctx, q: UserQueue, personId: number, rating: PersonRating | null): Promise<RatedPerson | { id: number; cleared: true }> {
  if (rating === null) {
    q.profile.setPerson({ id: personId, rating: null });
    return { id: personId, cleared: true };
  }
  if (!ctx.seerr) throw new Error("Seerr is not configured");
  const p = await ctx.seerr.person(personId);
  return q.profile.setPerson({ id: personId, name: p.name, rating, profilePath: p.profilePath, knownFor: p.knownForDepartment });
}

/** Everything the profile page shows: learned taste plus your own ratings. */
export async function tasteSummary(ctx: Ctx, q: UserQueue) {
  const deps = engineDeps(ctx);
  if (typeof deps === "string") throw new Error(deps);
  const items = q.store.load();
  const insights = await tasteInsights(deps, {
    accountId: q.accountId,
    rated: items.filter((r) => r.status === "seen"),
    rejected: items.filter((r) => r.status === "rejected"),
  });
  const rated = items.filter((r) => r.status === "seen").sort((a, b) => (b.ratedAt ?? "").localeCompare(a.ratedAt ?? ""));
  return {
    ...insights,
    ratedTitles: rated.map((r) => ({ id: r.id, mediaType: r.mediaType, tmdbId: r.tmdbId, title: r.title, year: r.year, rating: r.myRating, posterPath: r.details?.posterPath })),
    ratedPeople: q.profile.people().sort((a, b) => b.ratedAt.localeCompare(a.ratedAt)),
  };
}
