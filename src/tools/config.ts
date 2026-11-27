/**
 * Read-only setup, health and file-detail tools for Radarr and Sonarr.
 *
 * Adapted from mcp-arr (https://github.com/aplaceforallmystuff/mcp-arr, MIT,
 * Copyright (c) 2025-2026 Jim Christian), src/index.ts at commit 00900a1:
 * addConfigTools(), the matching handlers, *_review_setup and the
 * *_get_movie_files / *_get_episode_files handlers.
 */

import type { Ctx } from "../context.js";
import type { ArrClient, MediaFile, QualityProfile } from "../clients/arr.js";
import { READ_ONLY, ToolDef, clampInt, formatBytes, jsonText } from "../util.js";

function allowedQualities(p: QualityProfile): string[] {
  return p.items
    .filter((i) => i.allowed)
    .map((i) => i.quality?.name || i.name || i.items?.map((q) => q.quality.name).join(", "))
    .filter((n): n is string => Boolean(n));
}

function configTools(service: "radarr" | "sonarr", display: string, client: ArrClient): ToolDef[] {
  const none = { type: "object", properties: {} } as const;
  return [
    {
      tool: { name: `${service}_get_quality_profiles`, description: `Quality profiles in ${display}: allowed qualities, upgrade cutoff and custom format scores.`, inputSchema: none, annotations: READ_ONLY },
      async handler() {
        const profiles = await client.getQualityProfiles();
        return jsonText({
          count: profiles.length,
          profiles: profiles.map((p) => ({
            id: p.id, name: p.name, upgradeAllowed: p.upgradeAllowed, cutoff: p.cutoff,
            allowedQualities: allowedQualities(p),
            customFormats: (p.formatItems ?? []).filter((f) => f.score !== 0).map((f) => ({ name: f.name, score: f.score })),
            minFormatScore: p.minFormatScore, cutoffFormatScore: p.cutoffFormatScore,
          })),
        });
      },
    },
    {
      tool: { name: `${service}_get_health`, description: `Warnings ${display} reports on its System > Status page.`, inputSchema: none, annotations: READ_ONLY },
      async handler() {
        const health = await client.getHealth();
        return jsonText({
          status: health.length === 0 ? "healthy" : "issues detected",
          issueCount: health.length,
          issues: health.map((h) => ({ source: h.source, type: h.type, message: h.message, wikiUrl: h.wikiUrl })),
        });
      },
    },
    {
      tool: { name: `${service}_get_root_folders`, description: `Root folders in ${display} with free space and unmapped folders.`, inputSchema: none, annotations: READ_ONLY },
      async handler() {
        const folders = await client.getRootFolders();
        return jsonText(folders.map((f) => ({ id: f.id, path: f.path, accessible: f.accessible, freeSpace: formatBytes(f.freeSpace), unmappedFolders: f.unmappedFolders?.length ?? 0 })));
      },
    },
    {
      tool: { name: `${service}_get_download_clients`, description: `Download clients configured in ${display}.`, inputSchema: none, annotations: READ_ONLY },
      async handler() {
        const clients = await client.getDownloadClients();
        return jsonText(clients.map((c) => ({
          id: c.id, name: c.name, implementation: c.implementationName, protocol: c.protocol, enabled: c.enable, priority: c.priority,
          removeCompletedDownloads: c.removeCompletedDownloads, removeFailedDownloads: c.removeFailedDownloads, tags: c.tags,
        })));
      },
    },
    {
      tool: { name: `${service}_get_naming`, description: `File and folder naming settings in ${display}.`, inputSchema: none, annotations: READ_ONLY },
      async handler() {
        return jsonText(await client.getNamingConfig());
      },
    },
    {
      tool: { name: `${service}_get_tags`, description: `Tags defined in ${display}.`, inputSchema: none, annotations: READ_ONLY },
      async handler() {
        return jsonText((await client.getTags()).map((t) => ({ id: t.id, label: t.label })));
      },
    },
    {
      tool: {
        name: `${service}_review_setup`,
        description: `Every ${display} setting in one call (quality profiles and sizes, download clients, indexers, naming, media management, storage, health) for auditing the setup. Pair with the trash_* tools to compare against TRaSH Guides.`,
        inputSchema: none,
        annotations: READ_ONLY,
      },
      async handler() {
        const [status, health, profiles, definitions, downloadClients, naming, media, roots, tags, indexers] = await Promise.all([
          client.getStatus(), client.getHealth(), client.getQualityProfiles(), client.getQualityDefinitions(), client.getDownloadClients(),
          client.getNamingConfig(), client.getMediaManagement(), client.getRootFolders(), client.getTags(), client.getIndexers(),
        ]);
        return jsonText({
          service, version: status.version,
          health: { issueCount: health.length, issues: health },
          storage: roots.map((f) => ({ path: f.path, accessible: f.accessible, freeSpace: formatBytes(f.freeSpace), unmappedFolders: f.unmappedFolders?.length ?? 0 })),
          qualityProfiles: profiles.map((p) => ({
            id: p.id, name: p.name, upgradeAllowed: p.upgradeAllowed, cutoff: p.cutoff, allowedQualities: allowedQualities(p),
            customFormatsWithScores: (p.formatItems ?? []).filter((f) => f.score !== 0).length, minFormatScore: p.minFormatScore,
          })),
          qualityDefinitions: definitions.map((d) => ({
            quality: d.quality.name, minSize: `${d.minSize} MB/min`, maxSize: d.maxSize ? `${d.maxSize} MB/min` : "unlimited", preferredSize: `${d.preferredSize} MB/min`,
          })),
          downloadClients: downloadClients.map((c) => ({ name: c.name, type: c.implementationName, protocol: c.protocol, enabled: c.enable, priority: c.priority })),
          indexers: indexers.map((i) => ({ name: i.name, protocol: i.protocol, rss: i.enableRss, automaticSearch: i.enableAutomaticSearch, interactiveSearch: i.enableInteractiveSearch, priority: i.priority })),
          naming,
          mediaManagement: {
            recycleBin: media.recycleBin || "not set", recycleBinCleanupDays: media.recycleBinCleanupDays,
            downloadPropersAndRepacks: media.downloadPropersAndRepacks, deleteEmptyFolders: media.deleteEmptyFolders,
            copyUsingHardlinks: media.copyUsingHardlinks, importExtraFiles: media.importExtraFiles, extraFileExtensions: media.extraFileExtensions,
          },
          tags: tags.map((t) => t.label),
        });
      },
    },
  ];
}

function fileSummary(f: MediaFile) {
  const mi = f.mediaInfo ?? {};
  return {
    id: f.id,
    ...(f.seasonNumber !== undefined ? { season: f.seasonNumber } : {}),
    size: formatBytes(f.size),
    quality: f.quality?.quality?.name ?? null,
    resolution: mi.resolution ?? null,
    videoCodec: mi.videoCodec ?? null,
    videoDynamicRange: mi.videoDynamicRange || null,
    audioCodec: mi.audioCodec ?? null,
    audioChannels: mi.audioChannels ?? null,
  };
}

function fileFull(f: MediaFile) {
  return { id: f.id, relativePath: f.relativePath, sizeBytes: f.size, sceneName: f.sceneName, releaseGroup: f.releaseGroup, quality: f.quality?.quality?.name, mediaInfo: f.mediaInfo ?? null };
}

function page(files: MediaFile[], args: Record<string, unknown>) {
  const limit = clampInt(args.limit, 25, 1, 100);
  const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const full = args.fields === "full";
  const slice = files.slice(offset, offset + limit);
  const more = offset + slice.length < files.length;
  return { total: files.length, returned: slice.length, offset, limit, hasMore: more, nextOffset: more ? offset + slice.length : null, files: slice.map((f) => (full ? fileFull(f) : fileSummary(f))) };
}

const fileProps = {
  limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 25" },
  offset: { type: "integer", minimum: 0, description: "Default 0" },
  fields: { type: "string", enum: ["summary", "full"], description: "summary (default) or full MediaInfo and scene names" },
};

export function setupTools(ctx: Ctx): ToolDef[] {
  const tools: ToolDef[] = [];
  if (ctx.radarr) {
    const radarr = ctx.radarr;
    tools.push(...configTools("radarr", "Radarr", radarr), {
      tool: {
        name: "radarr_get_movie_files",
        description: "File details for a movie Radarr has: size, quality, resolution, codecs, HDR and audio. Useful for spotting upgrade candidates.",
        inputSchema: { type: "object", properties: { movieId: { type: "integer", minimum: 1, description: "Radarr movie id" }, ...fileProps }, required: ["movieId"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        return jsonText({ movieId: args.movieId, ...page(await radarr.getMovieFiles(args.movieId as number), args) });
      },
    });
  }
  if (ctx.sonarr) {
    const sonarr = ctx.sonarr;
    tools.push(...configTools("sonarr", "Sonarr", sonarr), {
      tool: {
        name: "sonarr_get_episode_files",
        description: "File details for a series' episodes in Sonarr: size, quality, resolution, codecs, HDR and audio.",
        inputSchema: { type: "object", properties: { seriesId: { type: "integer", minimum: 1, description: "Sonarr series id" }, ...fileProps }, required: ["seriesId"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        return jsonText({ seriesId: args.seriesId, ...page(await sonarr.getEpisodeFiles(args.seriesId as number), args) });
      },
    });
  }
  return tools;
}
