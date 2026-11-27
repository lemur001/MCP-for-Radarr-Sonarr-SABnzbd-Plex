/**
 * Radarr and Sonarr API client.
 *
 * Adapted from mcp-arr (https://github.com/aplaceforallmystuff/mcp-arr, MIT,
 * Copyright (c) 2025-2026 Jim Christian), src/arr-client.ts at commit 00900a1.
 * Trimmed to Radarr/Sonarr and the calls this server uses; requests go through
 * fetchJson so empty responses (DELETE) and timeouts are handled.
 */

import { pathId } from "../security.js";
import { fetchJson } from "../util.js";
import type { ServiceCreds } from "../config.js";

export interface SystemStatus {
  appName: string;
  version: string;
}

export interface QueueItem {
  id: number;
  movieId?: number;
  seriesId?: number;
  episodeId?: number;
  title: string;
  status: string;
  trackedDownloadStatus: string;
  trackedDownloadState: string;
  statusMessages: Array<{ title: string; messages: string[] }>;
  downloadId: string;
  protocol: string;
  downloadClient: string;
  outputPath: string;
  sizeleft: number;
  size: number;
  timeleft: string;
  estimatedCompletionTime: string;
}

export interface Series {
  id: number;
  title: string;
  status: string;
  overview: string;
  network: string;
  year: number;
  path: string;
  qualityProfileId: number;
  monitored: boolean;
  tvdbId: number;
  tmdbId?: number;
  imdbId: string;
  genres: string[];
  added: string;
  rootFolderPath?: string;
  statistics?: {
    seasonCount: number;
    episodeFileCount: number;
    episodeCount: number;
    totalEpisodeCount: number;
    sizeOnDisk: number;
    percentOfEpisodes: number;
  };
}

export interface Episode {
  id: number;
  seriesId: number;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string;
  hasFile: boolean;
  monitored: boolean;
}

export interface Movie {
  id: number;
  title: string;
  sizeOnDisk: number;
  status: string;
  overview: string;
  year: number;
  hasFile: boolean;
  studio: string;
  path: string;
  qualityProfileId: number;
  monitored: boolean;
  isAvailable: boolean;
  imdbId: string;
  tmdbId: number;
  genres: string[];
  added: string;
  rootFolderPath?: string;
  ratings: Record<string, { votes: number; value: number }>;
  movieFile?: { quality?: { quality?: { name: string } }; mediaInfo?: { resolution?: string } };
}

export interface SearchResult {
  title: string;
  year: number;
  overview: string;
  tvdbId?: number;
  tmdbId?: number;
  imdbId?: string;
  id?: number; // set when the title is already in the library
}

export interface QualityProfile {
  id: number;
  name: string;
  upgradeAllowed: boolean;
  cutoff: number;
  items: Array<{
    id?: number;
    name?: string;
    quality?: { id: number; name: string; source: string; resolution: number };
    items?: Array<{ quality: { id: number; name: string } }>;
    allowed: boolean;
  }>;
  minFormatScore: number;
  cutoffFormatScore: number;
  formatItems: Array<{ format: number; name: string; score: number }>;
}

export interface QualityDefinition {
  quality: { id: number; name: string };
  minSize: number;
  maxSize: number;
  preferredSize: number;
}

export interface DownloadClient {
  id: number;
  name: string;
  implementationName: string;
  enable: boolean;
  protocol: string;
  priority: number;
  removeCompletedDownloads: boolean;
  removeFailedDownloads: boolean;
  tags: number[];
}

export type NamingConfig = Record<string, unknown>;

export interface MediaManagementConfig {
  recycleBin: string;
  recycleBinCleanupDays: number;
  downloadPropersAndRepacks: string;
  deleteEmptyFolders: boolean;
  copyUsingHardlinks: boolean;
  importExtraFiles: boolean;
  extraFileExtensions: string;
}

export interface HealthCheck {
  source: string;
  type: string;
  message: string;
  wikiUrl: string;
}

export interface Indexer {
  name: string;
  protocol: string;
  enableRss: boolean;
  enableAutomaticSearch: boolean;
  enableInteractiveSearch: boolean;
  priority: number;
}

export interface MediaFile {
  id: number;
  movieId?: number;
  seriesId?: number;
  seasonNumber?: number;
  relativePath: string;
  size: number;
  sceneName?: string;
  releaseGroup?: string;
  quality?: { quality?: { name?: string; resolution?: number } };
  mediaInfo?: Record<string, unknown>;
}

export interface RootFolder {
  id: number;
  path: string;
  accessible: boolean;
  freeSpace: number;
  unmappedFolders?: Array<{ name: string; path: string }>;
}

export type ArrService = "radarr" | "sonarr";

export class ArrClient {
  constructor(protected readonly service: ArrService, private readonly creds: ServiceCreds) {}

  protected request<T>(endpoint: string, init: RequestInit = {}): Promise<T> {
    return fetchJson<T>(this.service, `${this.creds.url}/api/v3${endpoint}`, {
      ...init,
      headers: { "Content-Type": "application/json", "X-Api-Key": this.creds.key, ...(init.headers as Record<string, string> | undefined) },
    });
  }

  getStatus(): Promise<SystemStatus> {
    return this.request("/system/status");
  }

  getQueue(page = 1, pageSize = 100): Promise<{ records: QueueItem[]; totalRecords: number }> {
    const params = new URLSearchParams({
      includeUnknownSeriesItems: "true",
      includeUnknownMovieItems: "true",
      page: String(page),
      pageSize: String(pageSize),
    });
    return this.request(`/queue?${params}`);
  }

  /** Every queue record, following pagination. */
  async getAllQueue(): Promise<QueueItem[]> {
    const records: QueueItem[] = [];
    for (let page = 1; ; page++) {
      const result = await this.getQueue(page, 100);
      records.push(...result.records);
      if (records.length >= result.totalRecords || result.records.length === 0) return records;
    }
  }

  getCalendar(start: string, end: string): Promise<unknown[]> {
    return this.request(`/calendar?${new URLSearchParams({ start, end })}`);
  }

  getRootFolders(): Promise<RootFolder[]> {
    return this.request("/rootfolder");
  }

  getQualityProfiles(): Promise<QualityProfile[]> {
    return this.request("/qualityprofile");
  }

  getQualityDefinitions(): Promise<QualityDefinition[]> {
    return this.request("/qualitydefinition");
  }

  getDownloadClients(): Promise<DownloadClient[]> {
    return this.request("/downloadclient");
  }

  getNamingConfig(): Promise<NamingConfig> {
    return this.request("/config/naming");
  }

  getMediaManagement(): Promise<MediaManagementConfig> {
    return this.request("/config/mediamanagement");
  }

  getHealth(): Promise<HealthCheck[]> {
    return this.request("/health");
  }

  getTags(): Promise<Array<{ id: number; label: string }>> {
    return this.request("/tag");
  }

  getIndexers(): Promise<Indexer[]> {
    return this.request("/indexer");
  }

  protected command(body: Record<string, unknown>): Promise<{ id: number }> {
    return this.request("/command", { method: "POST", body: JSON.stringify(body) });
  }

  async deleteQueueItem(queueId: number, options: { removeFromClient?: boolean; blocklist?: boolean } = {}): Promise<void> {
    const params = new URLSearchParams();
    if (options.removeFromClient) params.append("removeFromClient", "true");
    if (options.blocklist) params.append("blocklist", "true");
    const query = params.toString() ? `?${params}` : "";
    await this.request<void>(`/queue/${pathId(queueId)}${query}`, { method: "DELETE" });
  }
}

export class SonarrClient extends ArrClient {
  constructor(creds: ServiceCreds) {
    super("sonarr", creds);
  }

  getSeries(): Promise<Series[]> {
    return this.request("/series");
  }

  getSeriesById(id: number): Promise<Series> {
    return this.request(`/series/${pathId(id)}`);
  }

  searchSeries(term: string): Promise<SearchResult[]> {
    return this.request(`/series/lookup?term=${encodeURIComponent(term)}`);
  }

  addSeries(series: { tvdbId: number; title: string; rootFolderPath: string; qualityProfileId: number; monitored?: boolean; seasonFolder?: boolean; tags?: number[] }): Promise<Series> {
    return this.request("/series", {
      method: "POST",
      body: JSON.stringify({
        ...series,
        monitored: series.monitored ?? true,
        seasonFolder: series.seasonFolder ?? true,
        addOptions: { searchForMissingEpisodes: true },
      }),
    });
  }

  getEpisodes(seriesId: number, seasonNumber?: number): Promise<Episode[]> {
    let url = `/episode?seriesId=${pathId(seriesId)}`;
    if (seasonNumber !== undefined) url += `&seasonNumber=${encodeURIComponent(seasonNumber)}`;
    return this.request(url);
  }

  getEpisodeFiles(seriesId: number): Promise<MediaFile[]> {
    return this.request(`/episodefile?seriesId=${pathId(seriesId)}`);
  }

  searchMissing(seriesId: number): Promise<{ id: number }> {
    return this.command({ name: "SeriesSearch", seriesId });
  }

  searchEpisode(episodeIds: number[]): Promise<{ id: number }> {
    return this.command({ name: "EpisodeSearch", episodeIds });
  }

  refreshSeries(seriesId: number): Promise<{ id: number }> {
    return this.command({ name: "RefreshSeries", seriesId });
  }
}

export class RadarrClient extends ArrClient {
  constructor(creds: ServiceCreds) {
    super("radarr", creds);
  }

  getMovies(): Promise<Movie[]> {
    return this.request("/movie");
  }

  getMovieById(id: number): Promise<Movie> {
    return this.request(`/movie/${pathId(id)}`);
  }

  searchMovies(term: string): Promise<SearchResult[]> {
    return this.request(`/movie/lookup?term=${encodeURIComponent(term)}`);
  }

  addMovie(movie: { tmdbId: number; title: string; rootFolderPath: string; qualityProfileId: number; monitored?: boolean; minimumAvailability?: string; tags?: number[] }): Promise<Movie> {
    return this.request("/movie", {
      method: "POST",
      body: JSON.stringify({
        ...movie,
        monitored: movie.monitored ?? true,
        addOptions: { searchForMovie: true },
      }),
    });
  }

  getMovieFiles(movieId: number): Promise<MediaFile[]> {
    return this.request(`/moviefile?movieId=${pathId(movieId)}`);
  }

  searchMovie(movieIds: number[]): Promise<{ id: number }> {
    return this.command({ name: "MoviesSearch", movieIds });
  }

  refreshMovie(movieId: number): Promise<{ id: number }> {
    return this.command({ name: "RefreshMovie", movieIds: [movieId] });
  }
}

/**
 * Defaults for adding media when the caller gives none: the only root folder
 * (or the one most of the library uses) and the most-used quality profile.
 */
export async function libraryDefaults(
  client: ArrClient,
  items: Array<{ qualityProfileId: number; rootFolderPath?: string; path?: string }>,
): Promise<{ qualityProfileId: number; rootFolderPath: string }> {
  const [profiles, roots] = await Promise.all([client.getQualityProfiles(), client.getRootFolders()]);
  if (roots.length === 0) throw new Error("No root folders are configured");
  if (profiles.length === 0) throw new Error("No quality profiles are configured");
  const mostCommon = <T>(values: T[]): T | undefined => {
    const counts = new Map<T, number>();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  const usedProfile = mostCommon(items.map((i) => i.qualityProfileId));
  const usedRoot = mostCommon(items.map((i) => i.rootFolderPath ?? roots.find((r) => i.path?.startsWith(r.path))?.path).filter(Boolean));
  return {
    qualityProfileId: profiles.some((p) => p.id === usedProfile) ? usedProfile! : profiles[0].id,
    rootFolderPath: roots.some((r) => r.path === usedRoot) ? usedRoot! : roots[0].path,
  };
}
