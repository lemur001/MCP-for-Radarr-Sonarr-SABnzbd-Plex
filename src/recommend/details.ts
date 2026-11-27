/** Feed details for a title, from Seerr's TMDB proxy. */

import type { MediaType, SeerrClient } from "../clients/seerr.js";
import type { RecDetails } from "./store.js";

interface RawDetails {
  posterPath?: string;
  backdropPath?: string;
  tagline?: string;
  runtime?: number;
  episodeRunTime?: number[];
  numberOfSeasons?: number;
  numberOfEpisodes?: number;
  status?: string;
  networks?: Array<{ name: string }>;
  credits?: { cast?: Array<{ name: string }>; crew?: Array<{ name: string; job?: string }> };
  createdBy?: Array<{ name: string }>;
  relatedVideos?: Array<{ type?: string; site?: string; key?: string }>;
  watchProviders?: Array<{ iso_3166_1: string; flatrate?: Array<{ name: string }> }>;
  releases?: { results?: Array<{ iso_3166_1: string; release_dates?: Array<{ certification?: string }> }> };
  contentRatings?: { results?: Array<{ iso_3166_1: string; rating?: string }> };
  externalIds?: { imdbId?: string };
  imdbId?: string;
}

export async function fetchDetails(seerr: SeerrClient, mediaType: MediaType, tmdbId: number, region: string): Promise<RecDetails> {
  const d = (await seerr.details(mediaType, tmdbId)) as unknown as RawDetails;
  const videos = (d.relatedVideos ?? []).filter((v) => v.site === "YouTube" && v.key);
  const trailer = videos.find((v) => v.type === "Trailer") ?? videos.find((v) => v.type === "Teaser") ?? videos[0];
  const providers = (d.watchProviders ?? []).find((p) => p.iso_3166_1 === region);
  const certification = mediaType === "movie"
    ? d.releases?.results?.find((r) => r.iso_3166_1 === region)?.release_dates?.find((x) => x.certification)?.certification
    : d.contentRatings?.results?.find((r) => r.iso_3166_1 === region)?.rating;
  return {
    posterPath: d.posterPath,
    backdropPath: d.backdropPath,
    tagline: d.tagline || undefined,
    runtimeMinutes: d.runtime || d.episodeRunTime?.[0] || undefined,
    seasons: d.numberOfSeasons,
    episodes: d.numberOfEpisodes,
    releaseStatus: d.status,
    network: d.networks?.[0]?.name,
    certification: certification || undefined,
    cast: (d.credits?.cast ?? []).slice(0, 6).map((c) => c.name),
    directors: mediaType === "tv"
      ? (d.createdBy ?? []).map((c) => c.name)
      : (d.credits?.crew ?? []).filter((c) => c.job === "Director").map((c) => c.name),
    trailerYoutubeKey: trailer?.key,
    streaming: dedupeProviders((providers?.flatrate ?? []).map((p) => p.name)),
    imdbId: d.imdbId ?? d.externalIds?.imdbId,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * TMDB lists each way to subscribe separately ("Netflix", "Netflix Standard with
 * Ads", "MGM+ Amazon Channel", "MGM Plus Roku Premium Channel"). Keep one name per service.
 */
export function dedupeProviders(names: string[]): string[] {
  const base = (n: string) => n
    .replace(/\s+(Amazon|Apple TV|Roku Premium)\s+Channel$/i, "")
    .replace(/\s+(Standard|Basic|Premium)?\s*with Ads$/i, "")
    .replace(/\+$/, " Plus")
    .replace(/\s+/g, " ")
    .trim();
  const key = (n: string) => base(n).toLowerCase().replace(/[^a-z0-9]/g, "");
  const seen = new Map<string, string>();
  for (const name of names) {
    const k = key(name);
    if (!seen.has(k)) seen.set(k, base(name));
  }
  return [...seen.values()];
}
