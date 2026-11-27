/** Plex Media Server client (local server API, JSON responses). */

import { fetchJson } from "../util.js";
import type { ServiceCreds } from "../config.js";

export interface PlexSection {
  key: string;
  title: string;
  type: "movie" | "show" | "artist" | "photo";
  refreshing?: boolean;
  scannedAt?: number;
  Location?: Array<{ path: string }>;
}

export interface PlexItem {
  ratingKey: string;
  key: string;
  type: "movie" | "show" | "season" | "episode";
  title: string;
  year?: number;
  addedAt?: number;
  lastViewedAt?: number;
  viewCount?: number;
  leafCount?: number;
  viewedLeafCount?: number;
  childCount?: number;
  librarySectionID?: number;
  grandparentTitle?: string;
  parentTitle?: string;
  index?: number;
  parentIndex?: number;
  Guid?: Array<{ id: string }>;
  Genre?: Array<{ tag: string }>;
  Media?: Array<{ Part?: Array<{ file?: string; size?: number }> }>;
}

export interface PlexHistoryEntry {
  historyKey: string;
  title: string;
  type: string;
  grandparentTitle?: string;
  viewedAt: number;
  accountID: number;
  ratingKey?: string;
  /** Episodes: "/library/metadata/<show ratingKey>". */
  grandparentKey?: string;
}

type Container<T> = { MediaContainer: T };

export class PlexClient {
  constructor(private readonly creds: ServiceCreds) {}

  private get<T>(path: string): Promise<T> {
    return fetchJson<Container<T>>("plex", `${this.creds.url}${path}`, {
      headers: { Accept: "application/json", "X-Plex-Token": this.creds.key },
    }).then((r) => r?.MediaContainer as T);
  }

  async getIdentity(): Promise<{ version: string; machineIdentifier: string }> {
    return this.get("/identity");
  }

  async getSections(): Promise<PlexSection[]> {
    return (await this.get<{ Directory?: PlexSection[] }>("/library/sections")).Directory ?? [];
  }

  /** All items of one type in a section, with external ids (tmdb://, tvdb://, imdb://). */
  async getAll(sectionKey: string, type: 1 | 2 | 4): Promise<PlexItem[]> {
    const path = `/library/sections/${encodeURIComponent(sectionKey)}/all?type=${type}&includeGuids=1`;
    return (await this.get<{ Metadata?: PlexItem[] }>(path)).Metadata ?? [];
  }

  async getHistory(size = 50, accountId?: number): Promise<PlexHistoryEntry[]> {
    const qs = new URLSearchParams({ sort: "viewedAt:desc", "X-Plex-Container-Start": "0", "X-Plex-Container-Size": String(size) });
    if (accountId !== undefined) qs.set("accountID", String(accountId));
    return (await this.get<{ Metadata?: PlexHistoryEntry[] }>(`/status/sessions/history/all?${qs}`)).Metadata ?? [];
  }

  async getRecentlyAdded(sectionKey: string, size = 20): Promise<PlexItem[]> {
    const qs = new URLSearchParams({ "X-Plex-Container-Start": "0", "X-Plex-Container-Size": String(size) });
    return (await this.get<{ Metadata?: PlexItem[] }>(`/library/sections/${encodeURIComponent(sectionKey)}/recentlyAdded?${qs}`)).Metadata ?? [];
  }

  /** Start a scan of a section. Plex returns immediately and scans in the background. */
  async refreshSection(sectionKey: string): Promise<void> {
    await fetchJson<void>("plex", `${this.creds.url}/library/sections/${encodeURIComponent(sectionKey)}/refresh`, {
      headers: { Accept: "application/json", "X-Plex-Token": this.creds.key },
    });
  }
}

/** The numeric id for a scheme ("tmdb", "tvdb", "imdb") from an item's Guid list. */
export function externalId(item: PlexItem, scheme: "tmdb" | "tvdb" | "imdb"): string | undefined {
  const prefix = `${scheme}://`;
  return item.Guid?.find((g) => g.id.startsWith(prefix))?.id.slice(prefix.length);
}

/** A movie is playable when Plex has at least one media file for it; a show when it has episodes. */
export function isPlayable(item: PlexItem): boolean {
  if (item.type === "show") return (item.leafCount ?? 0) > 0;
  return (item.Media ?? []).some((m) => (m.Part ?? []).some((p) => Boolean(p.file)));
}

export function plexDate(epochSeconds?: number): string | undefined {
  return epochSeconds ? new Date(epochSeconds * 1000).toISOString().slice(0, 10) : undefined;
}
