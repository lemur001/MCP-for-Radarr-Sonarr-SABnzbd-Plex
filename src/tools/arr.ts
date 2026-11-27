/**
 * Radarr and Sonarr tools.
 *
 * Tool definitions and handlers adapted from mcp-arr
 * (https://github.com/aplaceforallmystuff/mcp-arr, MIT, Copyright (c) 2025-2026
 * Jim Christian), src/index.ts at commit 00900a1. Changes: split out of the
 * single switch, add tools fall back to the library's own root folder and
 * quality profile, and the search tools mark titles already in the library.
 */

import type { Ctx } from "../context.js";
import type { ArrClient, QueueItem } from "../clients/arr.js";
import { libraryDefaults } from "../clients/arr.js";
import { ADDS_MEDIA, Args, DELETES, READ_ONLY, ToolDef, TRIGGERS_ACTION, clampInt, formatBytes, isoDate, jsonText, textError, truncate } from "../util.js";

type LibrarySort = { sortBy: "dateAdded" | "sizeOnDisk"; sortDir: "asc" | "desc" };

function parseLibrarySort(args: Args): LibrarySort | undefined | string {
  const { sortBy, sortDir } = args;
  if (sortBy === undefined) return sortDir === undefined ? undefined : "sortDir requires sortBy";
  if (sortBy !== "dateAdded" && sortBy !== "sizeOnDisk") return "sortBy must be dateAdded or sizeOnDisk";
  if (sortDir !== undefined && sortDir !== "asc" && sortDir !== "desc") return "sortDir must be asc or desc";
  return { sortBy, sortDir: (sortDir as "asc" | "desc" | undefined) ?? (sortBy === "dateAdded" ? "asc" : "desc") };
}

function sortLibrary<T>(items: T[], sort: LibrarySort, added: (i: T) => string | undefined, size: (i: T) => number | undefined): T[] {
  const sign = sort.sortDir === "asc" ? 1 : -1;
  return [...items].sort((a, b) => sign * (sort.sortBy === "dateAdded"
    ? (Date.parse(added(a) ?? "") || 0) - (Date.parse(added(b) ?? "") || 0)
    : (size(a) ?? 0) - (size(b) ?? 0)));
}

export function summarizeQueueItem(q: QueueItem) {
  return {
    id: q.id,
    title: q.title,
    status: q.status,
    progress: q.size > 0 ? ((1 - q.sizeleft / q.size) * 100).toFixed(1) + "%" : "unknown",
    timeLeft: q.timeleft,
    downloadClient: q.downloadClient,
    trackedDownloadStatus: q.trackedDownloadStatus,
    trackedDownloadState: q.trackedDownloadState,
    statusMessages: q.statusMessages ?? [],
    downloadId: q.downloadId,
    sizeBytes: q.size,
    sizeLeftBytes: q.sizeleft,
  };
}

async function paginatedQueue(client: ArrClient, args: Args) {
  const limit = clampInt(args.limit, 25, 1, 100);
  const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const records = await client.getAllQueue();
  const items = records.slice(offset, offset + limit).map(summarizeQueueItem);
  const more = offset + items.length < records.length;
  return { total: records.length, returned: items.length, offset, limit, hasMore: more, nextOffset: more ? offset + items.length : null, items };
}

const pageProps = {
  limit: { type: "number", description: "Maximum items to return (default 25, max 100)" },
  offset: { type: "number", description: "Items to skip, for paging (default 0)" },
};

const libraryProps = {
  ...pageProps,
  search: { type: "string", description: "Case-insensitive title filter" },
  sortBy: { type: "string", enum: ["dateAdded", "sizeOnDisk"], description: "Sort before paging" },
  sortDir: { type: "string", enum: ["asc", "desc"], description: "Sort direction (default asc for dateAdded, desc for sizeOnDisk)" },
};

export function radarrTools(ctx: Ctx): ToolDef[] {
  const radarr = ctx.radarr;
  if (!radarr) return [];
  return [
    {
      tool: {
        name: "radarr_get_movies",
        description: "List movies in Radarr with download status, size and quality. Paged; filter by title.",
        inputSchema: { type: "object", properties: libraryProps },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const sort = parseLibrarySort(args);
        if (typeof sort === "string") return textError(sort);
        const limit = clampInt(args.limit, 25, 1, 100);
        const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        const filter = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
        const all = await radarr.getMovies();
        const filtered = filter ? all.filter((m) => m.title.toLowerCase().includes(filter)) : all;
        const sorted = sort ? sortLibrary(filtered, sort, (m) => m.added, (m) => m.sizeOnDisk) : filtered;
        const page = sorted.slice(offset, offset + limit);
        const more = offset + limit < filtered.length;
        return jsonText({
          total: all.length, filteredCount: filtered.length, returned: page.length, offset, limit,
          hasMore: more, nextOffset: more ? offset + limit : null,
          movies: page.map((m) => ({
            id: m.id, tmdbId: m.tmdbId, title: m.title, year: m.year, status: m.status, hasFile: m.hasFile,
            sizeOnDisk: formatBytes(m.sizeOnDisk), monitored: m.monitored,
            quality: m.movieFile?.quality?.quality?.name ?? null, added: m.added,
          })),
        });
      },
    },
    {
      tool: {
        name: "radarr_search",
        description: "Look up movies by title on TMDB through Radarr. Returns tmdbId for radarr_add_movie, and inLibrary when Radarr already has it.",
        inputSchema: { type: "object", properties: { term: { type: "string", description: "Movie title" } }, required: ["term"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const results = await radarr.searchMovies(String(args.term));
        return jsonText({
          count: results.length,
          results: results.slice(0, 10).map((r) => ({
            title: r.title, year: r.year, tmdbId: r.tmdbId, imdbId: r.imdbId, inLibrary: Boolean(r.id), overview: truncate(r.overview, 200),
          })),
        });
      },
    },
    {
      tool: {
        name: "radarr_add_movie",
        description: "Add a movie to Radarr and start searching for it. Quality profile and root folder default to what the library already uses. Prefer seerr_request when Seerr is set up, so the request shows in Seerr.",
        inputSchema: {
          type: "object",
          properties: {
            tmdbId: { type: "integer", description: "TMDB id from radarr_search" },
            title: { type: "string", description: "Movie title" },
            qualityProfileId: { type: "integer", description: "Optional; defaults to the most-used profile" },
            rootFolderPath: { type: "string", description: "Optional; defaults to the library's root folder" },
            minimumAvailability: { type: "string", enum: ["announced", "inCinemas", "released"], description: "When to start grabbing (default released)" },
          },
          required: ["tmdbId", "title"],
        },
        annotations: ADDS_MEDIA,
      },
      async handler(args) {
        const movies = await radarr.getMovies();
        const tmdbId = args.tmdbId as number;
        const existing = movies.find((m) => m.tmdbId === tmdbId);
        if (existing) return textError(`"${existing.title}" (${existing.year}) is already in Radarr (id ${existing.id})`);
        const defaults = await libraryDefaults(radarr, movies);
        const added = await radarr.addMovie({
          tmdbId, title: String(args.title),
          qualityProfileId: (args.qualityProfileId as number | undefined) ?? defaults.qualityProfileId,
          rootFolderPath: (args.rootFolderPath as string | undefined) ?? defaults.rootFolderPath,
          minimumAvailability: (args.minimumAvailability as string | undefined) ?? "released",
        });
        return jsonText({ success: true, message: `Added "${added.title}" (${added.year}) to Radarr and started a search`, id: added.id, path: added.path });
      },
    },
    {
      tool: {
        name: "radarr_get_queue",
        description: "Radarr's download queue with progress and any import problems.",
        inputSchema: { type: "object", properties: pageProps },
        annotations: READ_ONLY,
      },
      async handler(args) {
        return jsonText(await paginatedQueue(radarr, args));
      },
    },
    {
      tool: {
        name: "radarr_get_calendar",
        description: "Movies in Radarr with cinema, digital or physical releases in the coming days.",
        inputSchema: { type: "object", properties: { days: { type: "number", description: "Days ahead (default 30)" } } },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const days = clampInt(args.days, 30, 1, 365);
        const items = (await radarr.getCalendar(isoDate(0), isoDate(days))) as Array<Record<string, unknown>>;
        return jsonText(items.map((m) => ({
          id: m.id, title: m.title, year: m.year, hasFile: m.hasFile,
          inCinemas: m.inCinemas, digitalRelease: m.digitalRelease, physicalRelease: m.physicalRelease,
        })));
      },
    },
    {
      tool: {
        name: "radarr_search_movie",
        description: "Tell Radarr to search indexers now for one or more movies already in Radarr.",
        inputSchema: { type: "object", properties: { movieIds: { type: "array", items: { type: "integer" }, description: "Radarr movie ids" } }, required: ["movieIds"] },
        annotations: TRIGGERS_ACTION,
      },
      async handler(args) {
        const ids = args.movieIds as number[];
        if (!ids.length) return textError("movieIds must not be empty");
        const result = await radarr.searchMovie(ids);
        return jsonText({ success: true, message: `Search started for ${ids.length} movie(s)`, commandId: result.id });
      },
    },
    {
      tool: {
        name: "radarr_refresh_movie",
        description: "Refresh a movie's metadata and rescan its folder in Radarr.",
        inputSchema: { type: "object", properties: { movieId: { type: "integer", description: "Radarr movie id" } }, required: ["movieId"] },
        annotations: TRIGGERS_ACTION,
      },
      async handler(args) {
        const movie = await radarr.getMovieById(args.movieId as number);
        const result = await radarr.refreshMovie(movie.id);
        return jsonText({ success: true, message: `Refresh started for "${movie.title}"`, commandId: result.id });
      },
    },
    {
      tool: {
        name: "radarr_delete_queue_item",
        description: "Remove a stuck or unwanted download from Radarr's queue, optionally blocklisting the release so it is not grabbed again.",
        inputSchema: {
          type: "object",
          properties: {
            queueId: { type: "integer", description: "Queue item id from radarr_get_queue" },
            removeFromClient: { type: "boolean", description: "Also remove it from SABnzbd (default true)" },
            blocklist: { type: "boolean", description: "Blocklist this release (default false)" },
          },
          required: ["queueId"],
        },
        annotations: DELETES,
      },
      async handler(args) {
        const removeFromClient = (args.removeFromClient as boolean | undefined) ?? true;
        const blocklist = (args.blocklist as boolean | undefined) ?? false;
        await radarr.deleteQueueItem(args.queueId as number, { removeFromClient, blocklist });
        return jsonText({ success: true, queueId: args.queueId, removedFromClient: removeFromClient, blocklisted: blocklist });
      },
    },
  ];
}

export function sonarrTools(ctx: Ctx): ToolDef[] {
  const sonarr = ctx.sonarr;
  if (!sonarr) return [];
  return [
    {
      tool: {
        name: "sonarr_get_series",
        description: "List TV series in Sonarr with episode counts and size. Paged; filter by title.",
        inputSchema: { type: "object", properties: libraryProps },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const sort = parseLibrarySort(args);
        if (typeof sort === "string") return textError(sort);
        const limit = clampInt(args.limit, 25, 1, 100);
        const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        const filter = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
        const all = await sonarr.getSeries();
        const filtered = filter ? all.filter((s) => s.title.toLowerCase().includes(filter)) : all;
        const sorted = sort ? sortLibrary(filtered, sort, (s) => s.added, (s) => s.statistics?.sizeOnDisk) : filtered;
        const page = sorted.slice(offset, offset + limit);
        const more = offset + limit < filtered.length;
        return jsonText({
          total: all.length, filteredCount: filtered.length, returned: page.length, offset, limit,
          hasMore: more, nextOffset: more ? offset + limit : null,
          series: page.map((s) => ({
            id: s.id, tvdbId: s.tvdbId, tmdbId: s.tmdbId, title: s.title, year: s.year, status: s.status, network: s.network,
            seasons: s.statistics?.seasonCount,
            episodes: `${s.statistics?.episodeFileCount ?? 0}/${s.statistics?.totalEpisodeCount ?? 0}`,
            sizeOnDisk: formatBytes(s.statistics?.sizeOnDisk ?? 0), monitored: s.monitored,
          })),
        });
      },
    },
    {
      tool: {
        name: "sonarr_search",
        description: "Look up TV series by title through Sonarr. Returns tvdbId for sonarr_add_series, and inLibrary when Sonarr already has it.",
        inputSchema: { type: "object", properties: { term: { type: "string", description: "Series title" } }, required: ["term"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const results = await sonarr.searchSeries(String(args.term));
        return jsonText({
          count: results.length,
          results: results.slice(0, 10).map((r) => ({
            title: r.title, year: r.year, tvdbId: r.tvdbId, inLibrary: Boolean(r.id), overview: truncate(r.overview, 200),
          })),
        });
      },
    },
    {
      tool: {
        name: "sonarr_add_series",
        description: "Add a series to Sonarr and search for its missing episodes. Quality profile and root folder default to what the library already uses. Prefer seerr_request when Seerr is set up.",
        inputSchema: {
          type: "object",
          properties: {
            tvdbId: { type: "integer", description: "TVDB id from sonarr_search" },
            title: { type: "string", description: "Series title" },
            qualityProfileId: { type: "integer", description: "Optional; defaults to the most-used profile" },
            rootFolderPath: { type: "string", description: "Optional; defaults to the library's root folder" },
          },
          required: ["tvdbId", "title"],
        },
        annotations: ADDS_MEDIA,
      },
      async handler(args) {
        const series = await sonarr.getSeries();
        const tvdbId = args.tvdbId as number;
        const existing = series.find((s) => s.tvdbId === tvdbId);
        if (existing) return textError(`"${existing.title}" is already in Sonarr (id ${existing.id})`);
        const defaults = await libraryDefaults(sonarr, series);
        const added = await sonarr.addSeries({
          tvdbId, title: String(args.title),
          qualityProfileId: (args.qualityProfileId as number | undefined) ?? defaults.qualityProfileId,
          rootFolderPath: (args.rootFolderPath as string | undefined) ?? defaults.rootFolderPath,
        });
        return jsonText({ success: true, message: `Added "${added.title}" (${added.year}) to Sonarr and started searching`, id: added.id, path: added.path });
      },
    },
    {
      tool: {
        name: "sonarr_get_queue",
        description: "Sonarr's download queue with progress and any import problems.",
        inputSchema: { type: "object", properties: pageProps },
        annotations: READ_ONLY,
      },
      async handler(args) {
        return jsonText(await paginatedQueue(sonarr, args));
      },
    },
    {
      tool: {
        name: "sonarr_get_calendar",
        description: "Episodes of shows in Sonarr airing in the coming days.",
        inputSchema: { type: "object", properties: { days: { type: "number", description: "Days ahead (default 7)" } } },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const days = clampInt(args.days, 7, 1, 90);
        const items = (await sonarr.getCalendar(isoDate(0), isoDate(days))) as Array<Record<string, unknown>>;
        return jsonText(items.map((e) => ({
          id: e.id, seriesId: e.seriesId, season: e.seasonNumber, episode: e.episodeNumber, title: e.title,
          airDateUtc: e.airDateUtc, hasFile: e.hasFile,
        })));
      },
    },
    {
      tool: {
        name: "sonarr_get_episodes",
        description: "Episodes of a series in Sonarr, optionally one season, with which ones are downloaded.",
        inputSchema: {
          type: "object",
          properties: {
            seriesId: { type: "integer", description: "Sonarr series id" },
            seasonNumber: { type: "integer", description: "Optional season" },
          },
          required: ["seriesId"],
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const episodes = await sonarr.getEpisodes(args.seriesId as number, args.seasonNumber as number | undefined);
        return jsonText({
          count: episodes.length,
          episodes: episodes.map((e) => ({ id: e.id, season: e.seasonNumber, episode: e.episodeNumber, title: e.title, airDate: e.airDate, hasFile: e.hasFile, monitored: e.monitored })),
        });
      },
    },
    {
      tool: {
        name: "sonarr_search_missing",
        description: "Tell Sonarr to search indexers now for every missing episode of a series.",
        inputSchema: { type: "object", properties: { seriesId: { type: "integer", description: "Sonarr series id" } }, required: ["seriesId"] },
        annotations: TRIGGERS_ACTION,
      },
      async handler(args) {
        const result = await sonarr.searchMissing(args.seriesId as number);
        return jsonText({ success: true, message: "Search started for missing episodes", commandId: result.id });
      },
    },
    {
      tool: {
        name: "sonarr_search_episode",
        description: "Tell Sonarr to search indexers now for specific episodes.",
        inputSchema: { type: "object", properties: { episodeIds: { type: "array", items: { type: "integer" }, description: "Sonarr episode ids" } }, required: ["episodeIds"] },
        annotations: TRIGGERS_ACTION,
      },
      async handler(args) {
        const ids = args.episodeIds as number[];
        if (!ids.length) return textError("episodeIds must not be empty");
        const result = await sonarr.searchEpisode(ids);
        return jsonText({ success: true, message: `Search started for ${ids.length} episode(s)`, commandId: result.id });
      },
    },
    {
      tool: {
        name: "sonarr_refresh_series",
        description: "Refresh a series' metadata and rescan its folder in Sonarr.",
        inputSchema: { type: "object", properties: { seriesId: { type: "integer", description: "Sonarr series id" } }, required: ["seriesId"] },
        annotations: TRIGGERS_ACTION,
      },
      async handler(args) {
        const series = await sonarr.getSeriesById(args.seriesId as number);
        const result = await sonarr.refreshSeries(series.id);
        return jsonText({ success: true, message: `Refresh started for "${series.title}"`, commandId: result.id });
      },
    },
  ];
}
