/**
 * TRaSH Guides tools: look up recommended Radarr/Sonarr settings and compare
 * them with yours. Nothing here changes any setting.
 *
 * Adapted from mcp-arr (https://github.com/aplaceforallmystuff/mcp-arr, MIT,
 * Copyright (c) 2025-2026 Jim Christian), src/index.ts at commit 00900a1:
 * the trash_* tool definitions and handlers.
 */

import type { Ctx } from "../context.js";
import type { ArrClient } from "../clients/arr.js";
import { trashClient, type TrashService } from "../clients/trash.js";
import { READ_ONLY, ToolDef, jsonText, textError } from "../util.js";

const serviceProp = { service: { type: "string", enum: ["radarr", "sonarr"], description: "radarr (movies) or sonarr (TV)" } };
const mediaServerProp = { mediaServer: { type: "string", enum: ["plex", "emby", "jellyfin", "standard"], description: "Default plex" } };

const SERVER_KEYS: Record<string, { folder: string; file: string }> = {
  plex: { folder: "plex-imdb", file: "plex-imdb" },
  emby: { folder: "emby-imdb", file: "emby-imdb" },
  jellyfin: { folder: "jellyfin-imdb", file: "jellyfin-imdb" },
  standard: { folder: "default", file: "standard" },
};

export function trashTools(ctx: Ctx): ToolDef[] {
  const clientFor = (service: TrashService): ArrClient | undefined => (service === "radarr" ? ctx.radarr : ctx.sonarr);
  return [
    {
      tool: {
        name: "trash_list_profiles",
        description: "TRaSH Guides' recommended quality profiles for Radarr or Sonarr (1080p, 4K, Remux and so on).",
        inputSchema: { type: "object", properties: serviceProp, required: ["service"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const service = args.service as TrashService;
        const profiles = await trashClient.listProfiles(service);
        return jsonText({
          service, count: profiles.length,
          profiles: profiles.map((p) => ({ name: p.name, description: p.description?.replace(/<br>/g, " ") || "No description" })),
          next: "trash_get_profile shows one in full; trash_compare_profile compares it with yours.",
        });
      },
    },
    {
      tool: {
        name: "trash_get_profile",
        description: "One TRaSH Guides quality profile in full: qualities, cutoff and custom formats.",
        inputSchema: { type: "object", properties: { ...serviceProp, profile: { type: "string", description: "Profile file name from trash_list_profiles" } }, required: ["service", "profile"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const service = args.service as TrashService;
        const p = await trashClient.getProfile(service, String(args.profile));
        if (!p) return textError(`TRaSH profile "${args.profile}" not found for ${service}. Use trash_list_profiles.`);
        return jsonText({
          name: p.name, description: p.trash_description?.replace(/<br>/g, "\n"), upgradeAllowed: p.upgradeAllowed, cutoff: p.cutoff,
          minFormatScore: p.minFormatScore, cutoffFormatScore: p.cutoffFormatScore, language: p.language,
          qualities: p.items.map((i) => ({ name: i.name, allowed: i.allowed, items: i.items })),
          customFormats: Object.entries(p.formatItems || {}).map(([name, trashId]) => ({ name, trash_id: trashId })),
        });
      },
    },
    {
      tool: {
        name: "trash_list_custom_formats",
        description: "TRaSH Guides custom formats (rules that score releases up or down), optionally by category.",
        inputSchema: {
          type: "object",
          properties: { ...serviceProp, category: { type: "string", enum: ["hdr", "audio", "resolution", "source", "streaming", "anime", "unwanted", "release", "language"] } },
          required: ["service"],
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const formats = await trashClient.listCustomFormats(args.service as TrashService, args.category as string | undefined);
        return jsonText({
          service: args.service, category: args.category ?? "all", count: formats.length,
          formats: formats.slice(0, 50),
          ...(formats.length > 50 ? { note: `Showing 50 of ${formats.length}; filter by category to narrow.` } : {}),
        });
      },
    },
    {
      tool: {
        name: "trash_get_quality_sizes",
        description: "TRaSH Guides' recommended minimum, preferred and maximum file size for each quality.",
        inputSchema: { type: "object", properties: { ...serviceProp, type: { type: "string", description: "movie, series or anime" } }, required: ["service"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const sizes = await trashClient.getQualitySizes(args.service as TrashService, args.type as string | undefined);
        return jsonText(sizes.map((s) => ({
          type: s.type,
          qualities: s.qualities.map((q) => ({
            quality: q.quality, min: `${q.min} MB/min`,
            preferred: q.preferred === 1999 ? "unlimited" : `${q.preferred} MB/min`,
            max: q.max === 2000 ? "unlimited" : `${q.max} MB/min`,
          })),
        })));
      },
    },
    {
      tool: {
        name: "trash_get_naming",
        description: "TRaSH Guides' recommended file and folder naming for your media server.",
        inputSchema: { type: "object", properties: { ...serviceProp, ...mediaServerProp }, required: ["service"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const service = args.service as TrashService;
        const mediaServer = (args.mediaServer as string | undefined) ?? "plex";
        const naming = await trashClient.getNaming(service);
        if (!naming) return textError(`Could not fetch TRaSH naming for ${service}`);
        const keys = SERVER_KEYS[mediaServer] ?? SERVER_KEYS.standard;
        return jsonText({
          service, mediaServer,
          recommended: {
            folder: naming.folder[keys.folder] || naming.folder.default,
            file: naming.file[keys.file] || naming.file.standard,
            ...(naming.season ? { season: naming.season[keys.folder] || naming.season.default } : {}),
            ...(naming.series ? { series: naming.series[keys.folder] || naming.series.default } : {}),
          },
          allFolderOptions: Object.keys(naming.folder),
          allFileOptions: Object.keys(naming.file),
        });
      },
    },
    {
      tool: {
        name: "trash_compare_profile",
        description: "Compare one of your quality profiles with a TRaSH Guides profile: qualities and custom formats you're missing or have extra. Changes nothing.",
        inputSchema: {
          type: "object",
          properties: {
            ...serviceProp,
            profileId: { type: "integer", description: "Your profile id (from *_get_quality_profiles)" },
            trashProfile: { type: "string", description: "TRaSH profile file name (from trash_list_profiles)" },
          },
          required: ["service", "profileId", "trashProfile"],
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const service = args.service as TrashService;
        const client = clientFor(service);
        if (!client) return textError(`${service} is not configured`);
        const [mine, trash] = await Promise.all([client.getQualityProfiles(), trashClient.getProfile(service, String(args.trashProfile))]);
        const profile = mine.find((p) => p.id === args.profileId);
        if (!profile) return textError(`No profile with id ${args.profileId}. Yours: ${mine.map((p) => `${p.id} ${p.name}`).join(", ")}`);
        if (!trash) return textError(`TRaSH profile "${args.trashProfile}" not found. Use trash_list_profiles.`);

        const myQualities = new Set(profile.items.filter((i) => i.allowed).map((i) => i.quality?.name || i.name).filter((n): n is string => Boolean(n)));
        const trashQualities = new Set(trash.items.filter((i) => i.allowed).map((i) => i.name));
        const myFormats = new Set((profile.formatItems ?? []).filter((f) => f.score !== 0).map((f) => f.name));
        const trashFormats = new Set(Object.keys(trash.formatItems || {}));
        const diff = (a: Set<string>, b: Set<string>) => ({
          matching: [...a].filter((x) => b.has(x)),
          missingFromYours: [...b].filter((x) => !a.has(x)),
          extraInYours: [...a].filter((x) => !b.has(x)),
        });
        const qualities = diff(myQualities, trashQualities);
        const formats = diff(myFormats, trashFormats);
        return jsonText({
          yourProfile: { id: profile.id, name: profile.name, upgradeAllowed: profile.upgradeAllowed, cutoff: profile.cutoff },
          trashProfile: { name: trash.name, upgradeAllowed: trash.upgradeAllowed, cutoff: trash.cutoff },
          qualities,
          customFormats: formats,
          suggestions: [
            ...(qualities.missingFromYours.length ? [`Enable qualities: ${qualities.missingFromYours.join(", ")}`] : []),
            ...(formats.missingFromYours.length ? [`Add custom formats: ${formats.missingFromYours.slice(0, 5).join(", ")}${formats.missingFromYours.length > 5 ? ` and ${formats.missingFromYours.length - 5} more` : ""}`] : []),
            ...(profile.upgradeAllowed !== trash.upgradeAllowed ? [`Set upgradeAllowed to ${trash.upgradeAllowed}`] : []),
          ],
        });
      },
    },
    {
      tool: {
        name: "trash_compare_naming",
        description: "Compare your Radarr or Sonarr naming with TRaSH Guides' recommendation for your media server. Changes nothing.",
        inputSchema: { type: "object", properties: { ...serviceProp, ...mediaServerProp }, required: ["service"] },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const service = args.service as TrashService;
        const client = clientFor(service);
        if (!client) return textError(`${service} is not configured`);
        const mediaServer = (args.mediaServer as string | undefined) ?? "plex";
        const [mine, trash] = await Promise.all([client.getNamingConfig(), trashClient.getNaming(service)]);
        if (!trash) return textError(`Could not fetch TRaSH naming for ${service}`);
        const keys = SERVER_KEYS[mediaServer] ?? SERVER_KEYS.standard;
        const recommendedFolder = trash.folder[keys.folder] || trash.folder.default;
        const recommendedFile = trash.file[keys.file] || trash.file.standard;
        // mcp-arr read movie fields first for both services; use the right fields per service.
        const yourFolder = service === "radarr" ? mine.movieFolderFormat : mine.seriesFolderFormat;
        const yourFile = service === "radarr" ? mine.standardMovieFormat : mine.standardEpisodeFormat;
        return jsonText({
          mediaServer,
          yours: { folder: yourFolder, file: yourFile },
          trashRecommended: { folder: recommendedFolder, file: recommendedFile },
          folderMatches: yourFolder === recommendedFolder,
          fileMatches: yourFile === recommendedFile,
          suggestions: [
            ...(yourFolder !== recommendedFolder ? [`Folder format: ${recommendedFolder}`] : []),
            ...(yourFile !== recommendedFile ? [`File format: ${recommendedFile}`] : []),
          ],
        });
      },
    },
  ];
}
