import type { Ctx } from "../context.js";
import type { MediaType } from "../clients/seerr.js";
import { MEDIA_STATUS_NAME, isOwnedOrRequested, resultTitle } from "../clients/seerr.js";
import { buildTasteProfile, generateRecommendations, newReleases } from "../recommend/engine.js";
import type { EngineDeps, ScoredCandidate } from "../recommend/engine.js";
import type { Recommendation, RecStatus } from "../recommend/store.js";
import { recId } from "../recommend/store.js";
import { ADDS_MEDIA, LOCAL_WRITE, READ_ONLY, ToolDef, clampInt, jsonText, stringArg, textError } from "../util.js";

function engineDeps(ctx: Ctx): EngineDeps | string {
  if (!ctx.plex) return "Plex is not configured (PLEX_URL, PLEX_TOKEN); recommendations are built from Plex watch history.";
  if (!ctx.seerr) return "Seerr is not configured (SEERR_URL, SEERR_API_KEY); recommendations come from Seerr.";
  return { plex: ctx.plex, seerr: ctx.seerr, radarr: ctx.radarr, sonarr: ctx.sonarr };
}

function mediaTypesArg(value: unknown): MediaType[] {
  return value === "movie" ? ["movie"] : value === "tv" ? ["tv"] : ["movie", "tv"];
}

function toRecommendation(c: ScoredCandidate): Recommendation {
  return { id: recId(c.mediaType, c.tmdbId), ...c, status: "pending", createdAt: new Date().toISOString() };
}

function present(r: Recommendation) {
  return {
    id: r.id, type: r.mediaType, title: r.title, year: r.year ?? null, releaseDate: r.releaseDate ?? null,
    genres: r.genres, rating: r.rating ?? null, why: r.reasons, overview: r.overview, status: r.status,
    ...(r.rejectReason ? { rejectReason: r.rejectReason } : {}),
  };
}

/** Generate recommendations and add the new ones to the pending queue. Shared by the tool and the weekly timer. */
export async function runRecommendations(ctx: Ctx, opts: { mediaTypes: MediaType[]; perType: number }) {
  const deps = engineDeps(ctx);
  if (typeof deps === "string") throw new Error(deps);
  const existing = ctx.store.load();
  const { picks } = await generateRecommendations(deps, {
    mediaTypes: opts.mediaTypes,
    perType: opts.perType,
    exclude: new Set(existing.map((r) => r.id)),
    rejected: existing.filter((r) => r.status === "rejected"),
  });
  const added = picks.map(toRecommendation);
  ctx.store.update((items) => { items.push(...added); });
  return { added, pendingTotal: existing.filter((r) => r.status === "pending").length + added.length };
}

export function recommendTools(ctx: Ctx): ToolDef[] {
  if (!ctx.plex || !ctx.seerr) return [];
  const seerr = ctx.seerr;
  return [
    {
      tool: {
        name: "taste_profile",
        description: "What the Plex watch history says you like: most-played shows (with how many times through), most-played movies, genre affinity, and the languages your library is in. This is what recommendations are based on.",
        inputSchema: { type: "object", properties: { limit: { type: "number", description: "Entries per list (default 15)" } } },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const deps = engineDeps(ctx) as EngineDeps;
        const limit = clampInt(args.limit, 15, 1, 100);
        const p = await buildTasteProfile(deps, ctx.store.load().filter((r) => r.status === "rejected"));
        return jsonText({
          topShows: p.shows.slice(0, limit).map((s) => ({ title: s.title, episodePlays: s.plays, timesThrough: s.passes, episodesSeen: `${Math.round((s.completion ?? 0) * 100)}%`, lastWatched: s.lastViewed ?? null })),
          topMovies: p.movies.slice(0, limit).map((m) => ({ title: m.title, plays: m.plays, lastWatched: m.lastViewed ?? null })),
          moviesInLibraryNeverPlayed: p.libraryMovies.length,
          genres: p.genres.slice(0, limit),
          libraryLanguages: p.languages,
          note: "Plays come from Plex only. Movies watched outside Plex are not counted.",
        });
      },
    },
    {
      tool: {
        name: "recommend_generate",
        description: "Find new movies and shows to suggest, based on Plex watch history, and add them to the pending queue for approval. Never suggests anything already in Plex, Radarr, Sonarr or Seerr, or anything suggested before.",
        inputSchema: {
          type: "object",
          properties: {
            mediaType: { type: "string", enum: ["movie", "tv", "both"], description: "Default both" },
            count: { type: "number", description: "How many per type (default 5, max 20)" },
          },
        },
        annotations: LOCAL_WRITE,
      },
      async handler(args) {
        const result = await runRecommendations(ctx, { mediaTypes: mediaTypesArg(args.mediaType), perType: clampInt(args.count, 5, 1, 20) });
        return jsonText({
          added: result.added.length,
          pendingTotal: result.pendingTotal,
          recommendations: result.added.map(present),
          next: "Approve with recommend_approve (requests it in Seerr and starts the download) or reject with recommend_reject.",
        });
      },
    },
    {
      tool: {
        name: "recommend_list",
        description: "Show the recommendation queue: pending ones waiting for a decision, or past approvals and rejections.",
        inputSchema: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["pending", "approved", "rejected", "all"], description: "Default pending" },
            limit: { type: "number", description: "Default 50" },
          },
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const status = (stringArg(args, "status") ?? "pending") as RecStatus | "all";
        const items = ctx.store.load().filter((r) => status === "all" || r.status === status);
        const sorted = status === "pending" ? items.sort((a, b) => b.score - a.score) : items.sort((a, b) => (b.decidedAt ?? b.createdAt).localeCompare(a.decidedAt ?? a.createdAt));
        return jsonText({ count: items.length, items: sorted.slice(0, clampInt(args.limit, 50, 1, 500)).map(present) });
      },
    },
    {
      tool: {
        name: "recommend_approve",
        description: "Approve pending recommendations by id (like m12345 or t6789). Each is requested in Seerr, which sends it to Radarr or Sonarr and starts the download.",
        inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, description: "Recommendation ids" } }, required: ["ids"] },
        annotations: ADDS_MEDIA,
      },
      async handler(args) {
        const ids = args.ids as string[];
        if (!ids.length) return textError("ids must not be empty");
        const results: unknown[] = [];
        for (const id of ids) {
          const rec = ctx.store.load().find((r) => r.id === id);
          if (!rec) { results.push({ id, ok: false, error: "no recommendation with this id" }); continue; }
          if (rec.status !== "pending") { results.push({ id, title: rec.title, ok: false, error: `already ${rec.status}` }); continue; }
          try {
            const details = await seerr.details(rec.mediaType, rec.tmdbId);
            let requestId: number | undefined;
            let note: string;
            if (isOwnedOrRequested(details)) {
              note = `already ${MEDIA_STATUS_NAME[details.mediaInfo!.status]} in Seerr, nothing new requested`;
            } else {
              const created = await seerr.createRequest({ mediaType: rec.mediaType, mediaId: rec.tmdbId, ...(rec.mediaType === "tv" ? { seasons: "all" as const } : {}) });
              requestId = created.id;
              note = "requested in Seerr and sent for download";
            }
            ctx.store.update((items) => {
              const r = items.find((x) => x.id === id)!;
              r.status = "approved";
              r.decidedAt = new Date().toISOString();
              r.seerrRequestId = requestId;
            });
            results.push({ id, title: resultTitle(details), ok: true, result: note, seerrRequestId: requestId ?? null });
          } catch (error) {
            results.push({ id, title: rec.title, ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        }
        return jsonText({ results, next: "Use media_track to follow a title through download and into Plex." });
      },
    },
    {
      tool: {
        name: "recommend_reject",
        description: "Reject pending recommendations by id. They are never suggested again, and their genres count slightly against future picks.",
        inputSchema: {
          type: "object",
          properties: {
            ids: { type: "array", items: { type: "string" }, description: "Recommendation ids" },
            reason: { type: "string", description: "Optional note, kept with the rejection" },
          },
          required: ["ids"],
        },
        annotations: LOCAL_WRITE,
      },
      async handler(args) {
        const ids = new Set(args.ids as string[]);
        const reason = stringArg(args, "reason");
        const changed = ctx.store.update((items) => {
          const hit: string[] = [];
          for (const r of items) {
            if (ids.has(r.id) && r.status === "pending") {
              r.status = "rejected";
              r.decidedAt = new Date().toISOString();
              if (reason) r.rejectReason = reason;
              hit.push(`${r.id} ${r.title}`);
            }
          }
          return hit;
        });
        const missed = [...ids].filter((id) => !changed.some((c) => c.startsWith(`${id} `)));
        return jsonText({ rejected: changed, ...(missed.length ? { notPending: missed } : {}) });
      },
    },
    {
      tool: {
        name: "recommend_new_releases",
        description: "Movies or shows released recently or coming soon that you don't have, ranked by how well they fit your Plex watch history. Does not add anything to the queue unless save is true.",
        inputSchema: {
          type: "object",
          properties: {
            mediaType: { type: "string", enum: ["movie", "tv"], description: "Default movie" },
            pastDays: { type: "number", description: "Released within this many days (default 60)" },
            futureDays: { type: "number", description: "Or releasing within this many days (default 90)" },
            count: { type: "number", description: "Default 15, max 40" },
            save: { type: "boolean", description: "Add the results to the pending queue (default false)" },
          },
        },
        annotations: LOCAL_WRITE,
      },
      async handler(args) {
        const deps = engineDeps(ctx) as EngineDeps;
        const mediaType: MediaType = args.mediaType === "tv" ? "tv" : "movie";
        const existing = ctx.store.load();
        const picks = await newReleases(deps, {
          mediaType,
          pastDays: clampInt(args.pastDays, 60, 0, 730),
          futureDays: clampInt(args.futureDays, 90, 0, 730),
          count: clampInt(args.count, 15, 1, 40),
          exclude: new Set(existing.filter((r) => r.status !== "pending").map((r) => r.id)),
        });
        let saved = 0;
        if (args.save === true) {
          const known = new Set(existing.map((r) => r.id));
          const fresh = picks.filter((p) => !known.has(recId(p.mediaType, p.tmdbId))).map(toRecommendation);
          ctx.store.update((items) => { items.push(...fresh); });
          saved = fresh.length;
        }
        return jsonText({
          count: picks.length,
          ...(args.save === true ? { savedToQueue: saved } : {}),
          releases: picks.map((p) => ({ id: recId(p.mediaType, p.tmdbId), title: p.title, releaseDate: p.releaseDate ?? null, genres: p.genres, rating: p.rating ?? null, why: p.reasons, overview: p.overview })),
        });
      },
    },
  ];
}
