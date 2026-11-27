import type { Ctx } from "../context.js";
import type { DiscoverCategory, MediaType, SeerrRequest, SeerrResult } from "../clients/seerr.js";
import { MEDIA_STATUS_NAME, REQUEST_STATUS_NAME, isOwnedOrRequested, resultDate, resultTitle } from "../clients/seerr.js";
import { ADDS_MEDIA, DELETES, READ_ONLY, ToolDef, TRIGGERS_ACTION, clampInt, jsonText, textError, truncate } from "../util.js";

export function summarizeResult(r: SeerrResult) {
  return {
    tmdbId: r.id,
    mediaType: r.mediaType,
    title: resultTitle(r),
    date: resultDate(r) ?? null,
    rating: r.voteCount ? r.voteAverage : null,
    status: MEDIA_STATUS_NAME[r.mediaInfo?.status ?? 1],
    overview: truncate(r.overview, 200),
  };
}

export function summarizeRequest(q: SeerrRequest) {
  return {
    requestId: q.id,
    status: REQUEST_STATUS_NAME[q.status] ?? String(q.status),
    mediaType: q.type ?? q.media?.mediaType,
    tmdbId: q.media?.tmdbId,
    mediaStatus: MEDIA_STATUS_NAME[q.media?.status ?? 1],
    requestedBy: q.requestedBy?.displayName ?? q.requestedBy?.plexUsername ?? q.requestedBy?.email ?? null,
    createdAt: q.createdAt,
    seasons: q.seasons?.map((s) => s.seasonNumber),
  };
}

const DISCOVER: Record<string, { category: DiscoverCategory; mediaType?: MediaType }> = {
  trending: { category: "trending" },
  popular_movies: { category: "movies", mediaType: "movie" },
  upcoming_movies: { category: "movies/upcoming", mediaType: "movie" },
  popular_tv: { category: "tv", mediaType: "tv" },
  upcoming_tv: { category: "tv/upcoming", mediaType: "tv" },
};

export function seerrTools(ctx: Ctx): ToolDef[] {
  const seerr = ctx.seerr;
  if (!seerr) return [];
  return [
    {
      tool: {
        name: "seerr_search",
        description: "Search movies and TV by title through Seerr. Each result shows whether it is already available, requested, or not requested.",
        inputSchema: { type: "object", properties: { query: { type: "string", description: "Title to search for" } }, required: ["query"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const page = await seerr.search(String(args.query));
        const results = page.results.filter((r) => r.mediaType === "movie" || r.mediaType === "tv").slice(0, 15).map(summarizeResult);
        return jsonText({ count: results.length, results });
      },
    },
    {
      tool: {
        name: "seerr_discover",
        description: "Browse Seerr's discovery lists (trending, popular, upcoming). Titles already available or requested are left out unless includeOwned is true. For taste-ranked picks use recommend_new_releases instead.",
        inputSchema: {
          type: "object",
          properties: {
            list: { type: "string", enum: Object.keys(DISCOVER), description: "Which list" },
            page: { type: "number", description: "Page (default 1)" },
            includeOwned: { type: "boolean", description: "Include titles already available or requested (default false)" },
          },
          required: ["list"],
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const choice = DISCOVER[String(args.list)];
        const page = await seerr.discover(choice.category, { page: clampInt(args.page, 1, 1, 50) });
        const results = page.results
          .filter((r) => r.mediaType === "movie" || r.mediaType === "tv" || choice.mediaType)
          .map((r) => ({ ...r, mediaType: r.mediaType ?? choice.mediaType! }))
          .filter((r) => args.includeOwned === true || !isOwnedOrRequested(r))
          .map(summarizeResult);
        return jsonText({ page: page.page, totalPages: page.totalPages, count: results.length, results });
      },
    },
    {
      tool: {
        name: "seerr_get_requests",
        description: "List requests in Seerr, such as ones from Plex users waiting for your approval.",
        inputSchema: {
          type: "object",
          properties: {
            filter: { type: "string", enum: ["all", "pending", "approved", "processing", "available", "unavailable", "failed", "completed"], description: "Default pending" },
            limit: { type: "number", description: "Default 20, max 100" },
          },
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const filter = typeof args.filter === "string" ? args.filter : "pending";
        const result = await seerr.listRequests({ filter, take: clampInt(args.limit, 20, 1, 100), sort: "added" });
        const titles = await Promise.all(result.results.map(async (q) => {
          const type = q.type ?? q.media?.mediaType;
          if (!type || !q.media?.tmdbId) return null;
          try { return resultTitle(await seerr.details(type, q.media.tmdbId)); } catch { return null; }
        }));
        return jsonText({
          total: result.pageInfo.results,
          requests: result.results.map((q, i) => ({ title: titles[i], ...summarizeRequest(q) })),
        });
      },
    },
    {
      tool: {
        name: "seerr_request",
        description: "Request a movie or series in Seerr. Made with the admin API key, it is approved immediately and sent to Radarr or Sonarr, which starts the download.",
        inputSchema: {
          type: "object",
          properties: {
            mediaType: { type: "string", enum: ["movie", "tv"] },
            tmdbId: { type: "integer", description: "TMDB id from seerr_search" },
            seasons: { type: "array", items: { type: "integer" }, description: "TV only: season numbers. Default is every season." },
          },
          required: ["mediaType", "tmdbId"],
        },
        annotations: ADDS_MEDIA,
      },
      async handler(args) {
        const mediaType = args.mediaType as MediaType;
        const details = await seerr.details(mediaType, args.tmdbId as number);
        if (isOwnedOrRequested(details)) {
          return textError(`"${resultTitle(details)}" is already ${MEDIA_STATUS_NAME[details.mediaInfo!.status]}`);
        }
        const seasons = mediaType === "tv" ? ((args.seasons as number[] | undefined)?.length ? (args.seasons as number[]) : "all") : undefined;
        const created = await seerr.createRequest({ mediaType, mediaId: args.tmdbId as number, ...(seasons ? { seasons } : {}) });
        return jsonText({ success: true, title: resultTitle(details), ...summarizeRequest(created) });
      },
    },
    {
      tool: {
        name: "seerr_approve_request",
        description: "Approve a pending Seerr request, which sends it to Radarr or Sonarr.",
        inputSchema: { type: "object", properties: { requestId: { type: "integer" } }, required: ["requestId"] },
        annotations: TRIGGERS_ACTION,
      },
      async handler(args) {
        return jsonText({ success: true, ...summarizeRequest(await seerr.setRequestStatus(args.requestId as number, "approve")) });
      },
    },
    {
      tool: {
        name: "seerr_decline_request",
        description: "Decline a pending Seerr request.",
        inputSchema: { type: "object", properties: { requestId: { type: "integer" } }, required: ["requestId"] },
        annotations: DELETES,
      },
      async handler(args) {
        return jsonText({ success: true, ...summarizeRequest(await seerr.setRequestStatus(args.requestId as number, "decline")) });
      },
    },
  ];
}
