import type { Ctx } from "../context.js";
import type { PlexClient, PlexItem, PlexSection } from "../clients/plex.js";
import { externalId, isPlayable, plexDate } from "../clients/plex.js";
import { Args, READ_ONLY, ToolDef, TRIGGERS_ACTION, clampInt, jsonText, stringArg, textError } from "../util.js";

/** Find a title in Plex by TMDB id (exact) or by title (case-insensitive). */
export async function findInPlex(plex: PlexClient, query: { mediaType?: "movie" | "tv"; tmdbId?: number; title?: string }) {
  const sections = await plex.getSections();
  const wanted = sections.filter((s) =>
    (s.type === "movie" && query.mediaType !== "tv") || (s.type === "show" && query.mediaType !== "movie"));
  const matches: Array<{ section: PlexSection; item: PlexItem }> = [];
  const title = query.title?.toLowerCase();
  for (const section of wanted) {
    for (const item of await plex.getAll(section.key, section.type === "movie" ? 1 : 2)) {
      const byId = query.tmdbId !== undefined && externalId(item, "tmdb") === String(query.tmdbId);
      const byTitle = query.tmdbId === undefined && title !== undefined && item.title.toLowerCase().includes(title);
      if (byId || byTitle) matches.push({ section, item });
    }
  }
  return matches;
}

export function describePlexItem({ section, item }: { section: PlexSection; item: PlexItem }) {
  return {
    title: item.title,
    year: item.year,
    library: section.title,
    ratingKey: item.ratingKey,
    tmdbId: externalId(item, "tmdb") ? Number(externalId(item, "tmdb")) : null,
    playable: isPlayable(item),
    addedAt: plexDate(item.addedAt),
    ...(item.type === "show" ? { episodes: item.leafCount, episodesWatched: item.viewedLeafCount } : {}),
    plays: item.viewCount ?? 0,
    lastViewed: plexDate(item.lastViewedAt) ?? null,
  };
}

async function sectionsFor(plex: PlexClient, args: Args): Promise<PlexSection[] | string> {
  const sections = (await plex.getSections()).filter((s) => s.type === "movie" || s.type === "show");
  const which = stringArg(args, "library") ?? "all";
  if (which === "all") return sections;
  if (which === "movies") return sections.filter((s) => s.type === "movie");
  if (which === "tv") return sections.filter((s) => s.type === "show");
  const match = sections.filter((s) => s.key === which || s.title.toLowerCase() === which.toLowerCase());
  return match.length ? match : `No Plex library called "${which}". Libraries: ${sections.map((s) => s.title).join(", ")}`;
}

export function plexTools(ctx: Ctx): ToolDef[] {
  const plex = ctx.plex;
  if (!plex) return [];
  const libraryProp = { library: { type: "string", description: '"all" (default), "movies", "tv", or a library name' } };
  return [
    {
      tool: {
        name: "plex_get_libraries",
        description: "Plex libraries with their folders and whether a scan is running.",
        inputSchema: { type: "object", properties: {} },
        annotations: READ_ONLY,
      },
      async handler() {
        const sections = await plex.getSections();
        return jsonText(sections.map((s) => ({
          key: s.key, title: s.title, type: s.type, scanning: Boolean(s.refreshing),
          lastScanned: plexDate(s.scannedAt) ?? null, folders: (s.Location ?? []).map((l) => l.path),
        })));
      },
    },
    {
      tool: {
        name: "plex_scan_library",
        description: "Tell Plex to scan libraries for new files now, so finished downloads show up. Plex scans in the background; check with plex_check_title afterwards.",
        inputSchema: { type: "object", properties: libraryProp },
        annotations: TRIGGERS_ACTION,
      },
      async handler(args) {
        const sections = await sectionsFor(plex, args);
        if (typeof sections === "string") return textError(sections);
        for (const s of sections) await plex.refreshSection(s.key);
        return jsonText({ success: true, scanning: sections.map((s) => s.title) });
      },
    },
    {
      tool: {
        name: "plex_check_title",
        description: "Is a movie or show in Plex and playable? Match by TMDB id (exact) or title. Use after a download to confirm Plex picked it up.",
        inputSchema: {
          type: "object",
          properties: {
            tmdbId: { type: "integer", description: "TMDB id (preferred)" },
            title: { type: "string", description: "Title, if no TMDB id" },
            mediaType: { type: "string", enum: ["movie", "tv"] },
          },
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const tmdbId = args.tmdbId as number | undefined;
        const title = stringArg(args, "title");
        if (tmdbId === undefined && !title) return textError("Give tmdbId or title");
        const matches = await findInPlex(plex, { tmdbId, title, mediaType: args.mediaType as "movie" | "tv" | undefined });
        return jsonText({ inPlex: matches.length > 0, matches: matches.slice(0, 10).map(describePlexItem) });
      },
    },
    {
      tool: {
        name: "plex_recently_added",
        description: "What was added to Plex most recently.",
        inputSchema: { type: "object", properties: { ...libraryProp, limit: { type: "number", description: "Per library, default 15" } } },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const sections = await sectionsFor(plex, args);
        if (typeof sections === "string") return textError(sections);
        const limit = clampInt(args.limit, 15, 1, 50);
        const out: Record<string, unknown[]> = {};
        for (const s of sections) {
          out[s.title] = (await plex.getRecentlyAdded(s.key, limit)).map((i) => ({
            type: i.type,
            title: i.type === "season" ? `${i.parentTitle} - ${i.title}` : i.type === "episode" ? `${i.grandparentTitle} S${i.parentIndex}E${i.index} ${i.title}` : i.title,
            year: i.year,
            addedAt: plexDate(i.addedAt),
          }));
        }
        return jsonText(out);
      },
    },
    {
      tool: {
        name: "plex_watch_history",
        description: "Recent plays on your Plex server, newest first. Covers your account only unless allAccounts is true.",
        inputSchema: {
          type: "object",
          properties: {
            limit: { type: "number", description: "Default 30, max 200" },
            allAccounts: { type: "boolean", description: "Include other Plex users on your server (default false)" },
          },
        },
        annotations: READ_ONLY,
      },
      async handler(args) {
        const entries = await plex.getHistory(clampInt(args.limit, 30, 1, 200), args.allAccounts === true ? undefined : 1);
        return jsonText(entries.map((e) => ({
          title: e.grandparentTitle ? `${e.grandparentTitle}: ${e.title}` : e.title,
          type: e.type,
          watchedAt: new Date(e.viewedAt * 1000).toISOString(),
          ...(args.allAccounts === true ? { accountId: e.accountID } : {}),
        })));
      },
    },
  ];
}
