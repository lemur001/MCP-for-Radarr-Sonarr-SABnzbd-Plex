import type { Ctx } from "../context.js";
import type { MediaType } from "../clients/seerr.js";
import { buildTasteProfile, newReleases } from "../recommend/engine.js";
import type { EngineDeps } from "../recommend/engine.js";
import { decide, engineDeps, ratePerson, rateTitle, refreshAdded, runRecommendations, tasteSummary, type Decision, type PipelineStatus } from "../recommend/queue.js";
import { RATINGS, REC_STATUSES, excludedIds, recId, type Rating, type Recommendation, type RecStatus } from "../recommend/store.js";
import { ADDS_MEDIA, LOCAL_WRITE, READ_ONLY, ToolDef, clampInt, jsonText, stringArg, textError } from "../util.js";

function mediaTypesArg(value: unknown): MediaType[] {
  return value === "movie" ? ["movie"] : value === "tv" ? ["tv"] : ["movie", "tv"];
}

export function present(r: Recommendation, pipeline?: PipelineStatus) {
  const d = r.details;
  return {
    id: r.id, type: r.mediaType, title: r.title, year: r.year ?? null, status: r.status,
    ...(pipeline ? { progress: pipeline.label + (pipeline.progress !== undefined ? ` (${pipeline.progress}%)` : "") } : {}),
    releaseDate: r.releaseDate ?? null, genres: r.genres, rating: r.rating ?? null,
    ...(d ? {
      length: r.mediaType === "movie" ? (d.runtimeMinutes ? `${d.runtimeMinutes} min` : null) : (d.seasons ? `${d.seasons} season${d.seasons > 1 ? "s" : ""}` : null),
      certification: d.certification ?? null,
      starring: d.cast.slice(0, 4),
      [r.mediaType === "movie" ? "director" : "createdBy"]: d.directors,
      streamingOn: d.streaming,
      trailer: d.trailerYoutubeKey ? `https://www.youtube.com/watch?v=${d.trailerYoutubeKey}` : null,
    } : {}),
    why: r.reasons, overview: r.overview,
    ...(r.passCount ? { timesPassed: r.passCount } : {}),
    ...(r.rejectReason ? { rejectReason: r.rejectReason } : {}),
  };
}

export function recommendTools(ctx: Ctx): ToolDef[] {
  if (!ctx.plex || !ctx.seerr) return [];
  const idsProp = { ids: { type: "array", items: { type: "string" }, description: "Recommendation ids, like m12345 or t6789" } };
  const decisionTool = (name: string, decision: Decision, description: string, annotations = LOCAL_WRITE, extra: Record<string, unknown> = {}): ToolDef => ({
    tool: { name, description, inputSchema: { type: "object", properties: { ...idsProp, ...extra }, required: ["ids"] }, annotations },
    async handler(args) {
      const ids = args.ids as string[];
      if (!ids.length) return textError("ids must not be empty");
      const results = [];
      for (const id of ids) {
        try {
          results.push(await decide(ctx, id, decision, stringArg(args, "reason")));
        } catch (error) {
          results.push({ id, ok: false, message: error instanceof Error ? error.message : String(error) });
        }
      }
      return jsonText({ results });
    },
  });

  return [
    {
      tool: {
        name: "taste_profile",
        description: "What the recommendations are based on: your favorites (from Plex plays and your own ratings), what you've been watching lately, the people and specific themes your favorites share, people you marked as favorites or not for me, and every title you rated.",
        inputSchema: { type: "object", properties: {} },
        annotations: READ_ONLY,
      },
      async handler() {
        const summary = await tasteSummary(ctx, ctx.queueFor(1));
        return jsonText({ ...summary, note: "Plays come from Plex; ratings and favorite people come from you. Plex history never counts against a title." });
      },
    },
    {
      tool: {
        name: "recommend_generate",
        description: "Find new movies and shows based on Plex watch history and add them to the top of the feed. Never suggests anything already in Plex, Radarr, Sonarr or Seerr, rejected, or already in the feed. Passed titles can return after the cooldown if they still fit.",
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
        const fresh = ctx.store.load().filter((r) => [...result.added, ...result.returned].some((x) => x.id === r.id));
        return jsonText({
          new: result.added.length,
          backAfterPassing: result.returned.length,
          pendingTotal: result.pendingTotal,
          recommendations: fresh.map((r) => present(r)),
          next: "recommend_approve requests a title and starts the download, recommend_pass skips it for now, recommend_reject removes it for good.",
        });
      },
    },
    {
      tool: {
        name: "recommend_list",
        description: "The recommendation feed, newest first. Default view is the feed: pending titles plus added ones (with download/Plex progress) until they are watched. Other views: passed, rejected, watched, all.",
        inputSchema: {
          type: "object",
          properties: {
            view: { type: "string", enum: ["feed", ...REC_STATUSES, "all"], description: "Default feed; seen = titles you rated" },
            limit: { type: "number", description: "Default 30" },
          },
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const view = stringArg(args, "view") ?? "feed";
        const pipeline = view === "feed" || view === "added" ? await refreshAdded(ctx) : new Map();
        const items = ctx.store.load()
          .filter((r) => view === "all" || (view === "feed" ? r.status === "pending" || r.status === "added" : r.status === (view as RecStatus)))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return jsonText({ view, count: items.length, items: items.slice(0, clampInt(args.limit, 30, 1, 500)).map((r) => present(r, pipeline.get(r.id))) });
      },
    },
    {
      tool: {
        name: "recommend_rate",
        description: "Rate a movie or show you've already seen (anywhere, not just in Plex): loved, liked, ok or disliked. Loved and liked titles shape recommendations like favorites; disliked ones push similar titles down. Rating null clears it. Find the TMDB id with seerr_search.",
        inputSchema: {
          type: "object",
          properties: {
            mediaType: { type: "string", enum: ["movie", "tv"] },
            tmdbId: { type: "integer" },
            rating: { type: ["string", "null"], enum: [...RATINGS, null] },
          },
          required: ["mediaType", "tmdbId", "rating"],
        },
        annotations: LOCAL_WRITE,
      },
      async handler(args) {
        return jsonText(await rateTitle(ctx, ctx.queueFor(1), args.mediaType as MediaType, args.tmdbId as number, (args.rating as Rating | null) ?? null));
      },
    },
    {
      tool: {
        name: "taste_rate_person",
        description: "Mark an actor, director or creator as a favorite (their work gets recommended and boosted) or not for me (titles with them are left out). Rating null clears it. Find the person's TMDB id from a title's cast or with seerr_search.",
        inputSchema: {
          type: "object",
          properties: {
            personId: { type: "integer", description: "TMDB person id" },
            rating: { type: ["string", "null"], enum: ["favorite", "avoid", null] },
          },
          required: ["personId", "rating"],
        },
        annotations: LOCAL_WRITE,
      },
      async handler(args) {
        return jsonText(await ratePerson(ctx, ctx.queueFor(1), args.personId as number, (args.rating as "favorite" | "avoid" | null) ?? null));
      },
    },
    decisionTool("recommend_approve", "approve", "Approve recommendations: each is requested in Seerr (which sends it to Radarr or Sonarr and starts the download) and stays in the feed as added until watched.", ADDS_MEDIA),
    decisionTool("recommend_pass", "pass", "Pass on recommendations for now. They leave the feed but can come back after the cooldown if they still fit your watch history."),
    decisionTool("recommend_reject", "reject", "Reject recommendations for good. They are never suggested again, and their genres count slightly against future picks.", LOCAL_WRITE, { reason: { type: "string", description: "Optional note kept with the rejection" } }),
    decisionTool("recommend_restore", "restore", "Put rejected or passed recommendations back at the top of the feed."),
    decisionTool("recommend_mark_watched", "watched", "Mark recommendations as watched (for titles watched outside Plex). They drop off the feed."),
    {
      tool: {
        name: "recommend_new_releases",
        description: "Movies or shows released recently or coming soon that you don't have, ranked by how well they fit your Plex watch history. Does not add anything to the feed unless save is true.",
        inputSchema: {
          type: "object",
          properties: {
            mediaType: { type: "string", enum: ["movie", "tv"], description: "Default movie" },
            pastDays: { type: "number", description: "Released within this many days (default 60)" },
            futureDays: { type: "number", description: "Or releasing within this many days (default 90)" },
            count: { type: "number", description: "Default 15, max 40" },
            save: { type: "boolean", description: "Add the results to the feed (default false)" },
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
          exclude: excludedIds(existing.filter((r) => r.status !== "pending"), ctx.config.passCooldownDays),
        });
        let saved = 0;
        if (args.save === true) {
          const known = new Set(existing.map((r) => r.id));
          const now = new Date().toISOString();
          const fresh: Recommendation[] = picks.filter((p) => !known.has(recId(p.mediaType, p.tmdbId))).map((p) => ({
            id: recId(p.mediaType, p.tmdbId), mediaType: p.mediaType, tmdbId: p.tmdbId, title: p.title, year: p.year,
            releaseDate: p.releaseDate, overview: p.overview, genres: p.genres, rating: p.rating, score: p.score,
            reasons: p.reasons, status: "pending", createdAt: now,
          }));
          ctx.store.update((items) => { items.push(...fresh); });
          saved = fresh.length;
        }
        return jsonText({
          count: picks.length,
          ...(args.save === true ? { savedToFeed: saved } : {}),
          releases: picks.map((p) => ({ id: recId(p.mediaType, p.tmdbId), title: p.title, releaseDate: p.releaseDate ?? null, genres: p.genres, rating: p.rating ?? null, why: p.reasons, overview: p.overview })),
        });
      },
    },
  ];
}
