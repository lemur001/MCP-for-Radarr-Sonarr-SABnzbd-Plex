/** The recommendation queue, kept as a JSON file in the data directory. */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MediaType } from "../clients/seerr.js";

export type RecStatus = "pending" | "approved" | "rejected";

export interface Recommendation {
  /** "m<tmdbId>" for movies, "t<tmdbId>" for TV. Stable, so a title is never suggested twice. */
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
  createdAt: string;
  decidedAt?: string;
  rejectReason?: string;
  seerrRequestId?: number;
}

interface StoreFile {
  version: 1;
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
    const data = JSON.parse(readFileSync(this.file, "utf8")) as StoreFile;
    return Array.isArray(data.items) ? data.items : [];
  }

  save(items: Recommendation[]): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, items } satisfies StoreFile, null, 2), { mode: 0o600 });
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
