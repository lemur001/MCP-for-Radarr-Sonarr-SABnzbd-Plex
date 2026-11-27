/** The recommendation queue, kept as a JSON file in the data directory. */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MediaType } from "../clients/seerr.js";

/**
 * pending  - in the feed, waiting for a decision
 * passed   - skipped for now; can be suggested again after the cooldown
 * rejected - never suggest again
 * added    - approved and requested; stays in the feed until watched
 * watched  - watched in Plex (or marked by hand); off the feed
 * seen     - you saw it (anywhere) and rated it; ratings shape future picks
 */
export type RecStatus = "pending" | "passed" | "rejected" | "added" | "watched" | "seen";
export const REC_STATUSES: RecStatus[] = ["pending", "passed", "rejected", "added", "watched", "seen"];

export type Rating = "loved" | "liked" | "ok" | "disliked";
export const RATINGS: Rating[] = ["loved", "liked", "ok", "disliked"];

/** What the feed shows about a title, fetched from Seerr (TMDB) when it is recommended. */
export interface RecDetails {
  posterPath?: string;
  backdropPath?: string;
  tagline?: string;
  runtimeMinutes?: number;
  seasons?: number;
  episodes?: number;
  releaseStatus?: string;
  network?: string;
  certification?: string;
  cast: string[];
  directors: string[];
  trailerYoutubeKey?: string;
  streaming: string[];
  imdbId?: string;
  fetchedAt: string;
}

export interface Recommendation {
  /** "m<tmdbId>" for movies, "t<tmdbId>" for TV. Stable, so a title has one record. */
  id: string;
  mediaType: MediaType;
  tmdbId: number;
  title: string;
  year?: number;
  releaseDate?: string;
  overview: string;
  genres: string[];
  rating?: number;
  score: number;
  reasons: string[];
  status: RecStatus;
  /** When it (re)entered the feed; the feed sorts on this, newest first. */
  createdAt: string;
  decidedAt?: string;
  rejectReason?: string;
  seerrRequestId?: number;
  passCount?: number;
  watchedAt?: string;
  watchedBy?: "plex" | "manual";
  /** Your own rating after "Seen it" (rating is TMDB's score). */
  myRating?: Rating;
  ratedAt?: string;
  /** Which For You row it belongs to. */
  row?: "like" | "different";
  /** The status it had before you rated it, restored if the rating is cleared. */
  statusBeforeSeen?: RecStatus;
  details?: RecDetails;
}

interface StoreFile {
  version: 2;
  items: Recommendation[];
}

export function recId(mediaType: MediaType, tmdbId: number): string {
  return `${mediaType === "movie" ? "m" : "t"}${tmdbId}`;
}

export class RecommendationStore {
  private readonly file: string;

  constructor(private readonly dir: string) {
    this.file = join(dir, "recommendations.json");
  }

  load(): Recommendation[] {
    if (!existsSync(this.file)) return [];
    const data = JSON.parse(readFileSync(this.file, "utf8")) as { items?: Array<Omit<Recommendation, "status"> & { status: string }> };
    const items = Array.isArray(data.items) ? data.items : [];
    // Version 1 called added items "approved".
    for (const item of items) if (item.status === "approved") item.status = "added";
    for (const item of items) item.reasons = (item.reasons ?? []).map(modernizeReason);
    return items as Recommendation[];
  }

  save(items: Recommendation[]): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 2, items } satisfies StoreFile, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Apply a change to the stored list and write it back. */
  update<T>(fn: (items: Recommendation[]) => T): T {
    const items = this.load();
    const result = fn(items);
    this.save(items);
    return result;
  }
}

/** Ids the engine must not suggest: everything except passed titles whose cooldown is over. */
export function excludedIds(items: Recommendation[], passCooldownDays: number, now = Date.now()): Set<string> {
  const cooldownMs = passCooldownDays * 86_400_000;
  return new Set(items
    .filter((r) => r.status !== "passed" || now - Date.parse(r.decidedAt ?? r.createdAt) < cooldownMs)
    .map((r) => r.id));
}

/**
 * Older reasons read "Recommended because you've played 494 episodes of X, about
 * 6 times through and you watched Y". Rewrite them in the current wording.
 */
export function modernizeReason(reason: string): string {
  if (!reason.startsWith("Recommended because ")) return reason;
  const body = reason
    .slice("Recommended because ".length)
    .replace(/, about (\d+) times through/g, " (about $1 times through)")
    .replace(/(\d{4,})/g, (n) => (/^(19|20)\d\d$/.test(n) ? n : Number(n).toLocaleString("en-US")))
    .replace(/(^| and )you've played /g, "$1played ")
    .replace(/(^| and )you watched /g, "$1watched ")
    .replace(/(^| and )(.+?) is in your library/g, "$1have $2 in your library");
  return `You ${body}`;
}

export type PersonRating = "favorite" | "avoid";

export interface RatedPerson {
  id: number;
  name: string;
  rating: PersonRating;
  profilePath?: string;
  knownFor?: string;
  ratedAt: string;
}

interface ProfileFile {
  version: 1;
  people: Record<string, RatedPerson>;
}

/** People a user marked as favorites or "not for me", kept next to their queue. */
export class ProfileStore {
  private readonly file: string;

  constructor(private readonly dir: string) {
    this.file = join(dir, "profile.json");
  }

  people(): RatedPerson[] {
    if (!existsSync(this.file)) return [];
    const data = JSON.parse(readFileSync(this.file, "utf8")) as ProfileFile;
    return Object.values(data.people ?? {});
  }

  setPerson(person: Omit<RatedPerson, "ratedAt">): RatedPerson;
  setPerson(person: { id: number; rating: null }): undefined;
  setPerson(person: Omit<RatedPerson, "ratedAt"> | { id: number; rating: null }): RatedPerson | undefined {
    const data: ProfileFile = existsSync(this.file)
      ? (JSON.parse(readFileSync(this.file, "utf8")) as ProfileFile)
      : { version: 1, people: {} };
    data.people ??= {};
    let saved: RatedPerson | undefined;
    if (person.rating === null) delete data.people[String(person.id)];
    else data.people[String(person.id)] = saved = { ...(person as Omit<RatedPerson, "ratedAt">), ratedAt: new Date().toISOString() };
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    return saved;
  }
}
