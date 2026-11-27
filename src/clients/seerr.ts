/** Seerr API client (v1). Seerr proxies TMDB, so no TMDB key is needed. */

import { pathId } from "../security.js";
import { fetchJson } from "../util.js";
import type { ServiceCreds } from "../config.js";

/** Seerr MediaStatus (server/constants/media.ts). */
export const MediaStatus = {
  UNKNOWN: 1,
  PENDING: 2,
  PROCESSING: 3,
  PARTIALLY_AVAILABLE: 4,
  AVAILABLE: 5,
  BLOCKLISTED: 6,
  DELETED: 7,
} as const;

export const MEDIA_STATUS_NAME: Record<number, string> = {
  1: "not requested",
  2: "requested, waiting for approval",
  3: "requested, downloading or waiting for release",
  4: "partially available",
  5: "available",
  6: "blocklisted",
  7: "deleted",
};

/** Seerr MediaRequestStatus. */
export const REQUEST_STATUS_NAME: Record<number, string> = {
  1: "pending approval",
  2: "approved",
  3: "declined",
  4: "failed",
  5: "completed",
};

export type MediaType = "movie" | "tv";

export interface MediaInfo {
  id: number;
  tmdbId: number;
  tvdbId?: number;
  status: number;
  mediaType?: MediaType;
  requests?: SeerrRequest[];
}

export interface SeerrResult {
  id: number; // TMDB id
  mediaType: MediaType | "person" | "collection";
  title?: string;
  name?: string;
  releaseDate?: string;
  firstAirDate?: string;
  overview?: string;
  voteAverage?: number;
  voteCount?: number;
  popularity?: number;
  genreIds?: number[];
  originalLanguage?: string;
  adult?: boolean;
  mediaInfo?: MediaInfo;
}

export interface Page<T> {
  page: number;
  totalPages: number;
  totalResults: number;
  results: T[];
}

export interface SeerrRequest {
  id: number;
  status: number;
  createdAt: string;
  type?: MediaType;
  media: MediaInfo;
  requestedBy?: { id: number; displayName?: string; plexUsername?: string; email?: string };
  seasons?: Array<{ seasonNumber: number; status: number }>;
}

export type DiscoverCategory = "movies" | "movies/upcoming" | "tv" | "tv/upcoming" | "trending";

export class SeerrClient {
  constructor(private readonly creds: ServiceCreds) {}

  private request<T>(path: string, init: RequestInit = {}): Promise<T> {
    return fetchJson<T>("seerr", `${this.creds.url}/api/v1${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-Api-Key": this.creds.key },
    });
  }

  getStatus(): Promise<{ version: string }> {
    return this.request("/status");
  }

  discover(category: DiscoverCategory, params: Record<string, string | number> = {}): Promise<Page<SeerrResult>> {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)]));
    return this.request(`/discover/${category}${qs.toString() ? `?${qs}` : ""}`);
  }

  recommendations(mediaType: MediaType, tmdbId: number, page = 1): Promise<Page<SeerrResult>> {
    return this.request(`/${mediaType}/${pathId(tmdbId)}/recommendations?page=${page}`);
  }

  similar(mediaType: MediaType, tmdbId: number, page = 1): Promise<Page<SeerrResult>> {
    return this.request(`/${mediaType}/${pathId(tmdbId)}/similar?page=${page}`);
  }

  details(mediaType: MediaType, tmdbId: number): Promise<SeerrResult & { genres?: Array<{ id: number; name: string }> }> {
    return this.request(`/${mediaType}/${pathId(tmdbId)}`);
  }

  search(query: string, page = 1): Promise<Page<SeerrResult>> {
    return this.request(`/search?query=${encodeURIComponent(query)}&page=${page}`);
  }

  person(personId: number): Promise<{ id: number; name: string; profilePath?: string; knownForDepartment?: string }> {
    return this.request(`/person/${pathId(personId)}`);
  }

  personCredits(personId: number): Promise<{ cast: Array<SeerrResult & { popularity?: number }>; crew: Array<SeerrResult & { job?: string }> }> {
    return this.request(`/person/${pathId(personId)}/combined_credits`);
  }

  genres(mediaType: MediaType): Promise<Array<{ id: number; name: string }>> {
    return this.request(`/genres/${mediaType}`);
  }

  listRequests(params: { filter?: string; take?: number; skip?: number; mediaType?: string; sort?: string }): Promise<{
    pageInfo: { pages: number; pageSize: number; results: number; page: number };
    results: SeerrRequest[];
  }> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    return this.request(`/request?${qs}`);
  }

  /** Create a request. Made with the API key, it acts as the admin and is approved straight away. */
  createRequest(body: { mediaType: MediaType; mediaId: number; seasons?: number[] | "all" }): Promise<SeerrRequest> {
    return this.request("/request", { method: "POST", body: JSON.stringify(body) });
  }

  setRequestStatus(requestId: number, status: "approve" | "decline"): Promise<SeerrRequest> {
    return this.request(`/request/${pathId(requestId)}/${status}`, { method: "POST" });
  }
}

export function resultTitle(r: SeerrResult): string {
  return r.title ?? r.name ?? "(untitled)";
}

export function resultYear(r: SeerrResult): number | undefined {
  const d = r.releaseDate || r.firstAirDate;
  return d ? Number(d.slice(0, 4)) : undefined;
}

export function resultDate(r: SeerrResult): string | undefined {
  return r.releaseDate || r.firstAirDate || undefined;
}

/** True when Seerr says the title is in the library, requested, or deliberately removed. */
export function isOwnedOrRequested(r: SeerrResult): boolean {
  const s = r.mediaInfo?.status;
  return s !== undefined && s !== MediaStatus.UNKNOWN;
}
