import type { Ctx } from "../context.js";
import type { MediaType } from "../clients/seerr.js";
import { MEDIA_STATUS_NAME, REQUEST_STATUS_NAME, resultTitle, resultYear } from "../clients/seerr.js";
import { READ_ONLY, ToolDef, jsonText, stringArg, textError } from "../util.js";
import { summarizeQueueItem } from "./arr.js";
import { describePlexItem, findInPlex } from "./plex.js";

async function check(name: string, configured: boolean, fn: () => Promise<string>) {
  if (!configured) return [name, { configured: false }] as const;
  try {
    return [name, { configured: true, connected: true, version: await fn() }] as const;
  } catch (error) {
    return [name, { configured: true, connected: false, error: error instanceof Error ? error.message : String(error) }] as const;
  }
}

export function statusTools(ctx: Ctx): ToolDef[] {
  return [
    {
      tool: {
        name: "media_status",
        description: "Which services (Radarr, Sonarr, SABnzbd, Plex, Seerr) are configured and reachable, with versions.",
        inputSchema: { type: "object", properties: {} },
        annotations: READ_ONLY,
      },
      async handler() {
        const results = await Promise.all([
          check("radarr", Boolean(ctx.radarr), async () => (await ctx.radarr!.getStatus()).version),
          check("sonarr", Boolean(ctx.sonarr), async () => (await ctx.sonarr!.getStatus()).version),
          check("sabnzbd", Boolean(ctx.sabnzbd), () => ctx.sabnzbd!.getVersion()),
          check("plex", Boolean(ctx.plex), async () => (await ctx.plex!.getIdentity()).version),
          check("seerr", Boolean(ctx.seerr), async () => (await ctx.seerr!.getStatus()).version),
        ]);
        return jsonText({ ...Object.fromEntries(results), readOnly: ctx.config.readOnly });
      },
    },
    {
      tool: {
        name: "media_track",
        description: "Follow one movie or show through the whole pipeline: Seerr request, Radarr/Sonarr, SABnzbd download progress, and whether Plex has it and it is playable. Gives a one-line stage and the next step.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Title to look up (used when no tmdbId)" },
            tmdbId: { type: "integer", description: "TMDB id (exact)" },
            mediaType: { type: "string", enum: ["movie", "tv"], description: "Needed with tmdbId" },
          },
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        let tmdbId = args.tmdbId as number | undefined;
        let mediaType = args.mediaType as MediaType | undefined;
        let title = stringArg(args, "title");
        if (tmdbId === undefined || !mediaType) {
          if (!title) return textError("Give a title, or tmdbId with mediaType");
          if (!ctx.seerr) return textError("Looking up by title needs Seerr; pass tmdbId and mediaType instead");
          const hit = (await ctx.seerr.search(title)).results.find((r) => (r.mediaType === "movie" || r.mediaType === "tv") && (!mediaType || r.mediaType === mediaType));
          if (!hit) return textError(`Nothing found for "${title}"`);
          tmdbId = hit.id;
          mediaType = hit.mediaType as MediaType;
          title = `${resultTitle(hit)}${resultYear(hit) ? ` (${resultYear(hit)})` : ""}`;
        }

        const report: Record<string, unknown> = { tmdbId, mediaType };
        let stage = "Not requested";
        let next = "Request it with seerr_request.";

        let seerrStatus: number | undefined;
        if (ctx.seerr) {
          const d = await ctx.seerr.details(mediaType, tmdbId);
          title = title ?? resultTitle(d);
          seerrStatus = d.mediaInfo?.status;
          const requests = d.mediaInfo?.requests ?? [];
          report.seerr = {
            status: MEDIA_STATUS_NAME[seerrStatus ?? 1],
            requests: requests.map((q) => ({ requestId: q.id, status: REQUEST_STATUS_NAME[q.status], createdAt: q.createdAt })),
          };
          if (requests.some((q) => q.status === 1)) { stage = "Requested, waiting for approval in Seerr"; next = "Approve it with seerr_approve_request."; }
        }
        report.title = title;

        let downloadIds: string[] = [];
        let onDisk = false;
        let inArr = false;
        if (mediaType === "movie" && ctx.radarr) {
          const movie = (await ctx.radarr.getMovies()).find((m) => m.tmdbId === tmdbId);
          if (movie) {
            inArr = true;
            onDisk = movie.hasFile;
            const queue = (await ctx.radarr.getAllQueue()).filter((q) => q.movieId === movie.id);
            downloadIds = queue.map((q) => q.downloadId).filter(Boolean);
            report.radarr = { id: movie.id, monitored: movie.monitored, hasFile: movie.hasFile, releasedYet: movie.isAvailable, queue: queue.map(summarizeQueueItem) };
            if (!movie.hasFile && !queue.length) {
              stage = movie.isAvailable ? "In Radarr, no release grabbed yet" : "In Radarr, waiting for it to be released";
              next = movie.isAvailable ? "Start a search with radarr_search_movie." : "Nothing to do until it releases.";
            }
          } else {
            report.radarr = { inRadarr: false };
          }
        }
        if (mediaType === "tv" && ctx.sonarr) {
          const series = (await ctx.sonarr.getSeries()).find((s) => s.tmdbId === tmdbId);
          if (series) {
            inArr = true;
            onDisk = (series.statistics?.episodeFileCount ?? 0) > 0;
            const queue = (await ctx.sonarr.getAllQueue()).filter((q) => q.seriesId === series.id);
            downloadIds = queue.map((q) => q.downloadId).filter(Boolean);
            report.sonarr = {
              id: series.id, monitored: series.monitored,
              episodesOnDisk: `${series.statistics?.episodeFileCount ?? 0}/${series.statistics?.episodeCount ?? 0} aired`,
              queue: queue.map(summarizeQueueItem),
            };
            if (!onDisk && !queue.length) { stage = "In Sonarr, no episodes grabbed yet"; next = "Start a search with sonarr_search_missing."; }
          } else {
            report.sonarr = { inSonarr: false };
          }
        }

        if (downloadIds.length) {
          stage = "Downloading";
          next = "Check again later, or watch sab_get_queue.";
          if (ctx.sabnzbd) {
            const ids = new Set(downloadIds.map((d) => d.toLowerCase()));
            const slots = (await ctx.sabnzbd.getQueue(0, 100)).slots.filter((s) => ids.has(s.nzo_id.toLowerCase()));
            report.sabnzbd = slots.map((s) => ({ name: s.filename, status: s.status, progress: `${s.percentage}%`, timeLeft: s.timeleft }));
            if (slots.length) stage = `Downloading in SABnzbd: ${slots.map((s) => `${s.percentage}%, ${s.timeleft} left`).join("; ")}`;
          }
        }

        if (ctx.plex) {
          const matches = await findInPlex(ctx.plex, { mediaType, tmdbId });
          report.plex = { inPlex: matches.length > 0, matches: matches.map(describePlexItem) };
          const playable = matches.some((m) => describePlexItem(m).playable);
          if (playable) { stage = "In Plex and playable"; next = "Nothing to do."; }
          else if (onDisk) { stage = "Downloaded, but Plex has not picked it up yet"; next = "Run plex_scan_library, then check again."; }
        } else if (onDisk) {
          stage = "Downloaded";
          next = "Plex is not configured here, so it cannot be confirmed in Plex.";
        }

        if (!inArr && seerrStatus === 3 && !downloadIds.length && stage === "Not requested") {
          stage = "Approved in Seerr, being sent to Radarr/Sonarr";
          next = "Check again in a minute.";
        }

        return jsonText({ stage, next, ...report });
      },
    },
  ];
}
