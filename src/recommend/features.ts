/**
 * Content features: the specific things a title is made of (TMDB keywords and
 * the people who made and star in it), used to match candidates to taste more
 * precisely than genres can. Details are cached on disk, since titles rarely
 * change and the same favorites are looked up every run.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MediaType, SeerrClient } from "../clients/seerr.js";

export type PersonRole = "creator" | "director" | "writer" | "lead" | "cast";

export interface TitleFeatures {
  keywords: Array<{ id: number; name: string }>;
  people: Array<{ id: number; name: string; role: PersonRole }>;
  fetchedAt: string;
}

/** How much each kind of feature says about a title. Creators define a show more than its fifth-billed actor. */
const ROLE_WEIGHT: Record<PersonRole, number> = { creator: 2.5, director: 2, writer: 1.5, lead: 1.3, cast: 0.7 };
const KEYWORD_WEIGHT = 1;

/** TMDB tags that describe production or packaging, not what a title is like. Ignored entirely. */
const META_KEYWORDS = new Set([
  "based on novel or book", "based on comic", "based on manga", "based on true story", "based on a true story",
  "based on young adult novel", "based on video game", "based on play or musical", "based on short story",
  "based on tv series", "based on movie", "aftercreditsstinger", "duringcreditsstinger", "post-credits scene",
  "woman director", "sequel", "prequel", "remake", "reboot", "spin off", "spin-off", "miniseries", "anthology",
  "live action remake", "duringcredits stinger", "3d", "imax", "short film", "independent film", "black and white",
]);

/** TMDB mood tags ("reflective", "witty"): useful for matching, too vague to quote back. */
const MOOD_KEYWORDS = new Set([
  "reflective", "sharp", "witty", "hilarious", "suspenseful", "intense", "dramatic", "amused", "excited", "hopeful",
  "sincere", "playful", "cheerful", "comforting", "inspirational", "admiring", "awestruck", "bold", "callous",
  "cautionary", "celebratory", "clear", "compassionate", "complex", "defiant", "depressing", "dignified", "disheartening",
  "earnest", "enchant", "empathetic", "exuberant", "familiar", "frantic", "gentle", "harsh", "horrified", "joyful",
  "melancholy", "mean spirited", "mocking", "nostalgic", "ominous", "optimistic", "powerful", "provocative", "romantic",
  "sentimental", "serious", "somber", "sympathetic", "tense", "thoughtful", "tragic", "urgent", "whimsical", "wry",
  "absurd", "angry", "anxious", "appreciative", "audacious", "bewildered", "candid", "critical", "cynical", "farcical",
  "foreboding", "frightened", "grim", "ironic", "lighthearted", "mysterious", "sarcastic", "satirical", "vibrant",
  "dark", "thriller", "comedy", "drama", "action", "horror", "romance", "funny", "exciting", "emotional",
]);

const PLACE_WORDS = /(, [a-z ]+$|^(new york city|los angeles|london|paris|chicago|philadelphia|boston|new york|san francisco|las vegas|texas|california|florida|usa|england|1980s|1990s|1970s|2000s|1960s)$)/;

/** Whether a keyword is specific enough to quote in a reason ("dark comedy" yes, "reflective" or "chicago" no). */
export function isQuotableKeyword(name: string): boolean {
  const n = name.toLowerCase();
  return !META_KEYWORDS.has(n) && !MOOD_KEYWORDS.has(n) && !PLACE_WORDS.test(n);
}
const TTL_MS = 30 * 86_400_000;

interface RawDetails {
  keywords?: Array<{ id: number; name: string }>;
  createdBy?: Array<{ id: number; name: string }>;
  credits?: {
    cast?: Array<{ id: number; name: string }>;
    crew?: Array<{ id: number; name: string; job?: string }>;
  };
}

export class FeatureCache {
  private readonly memory = new Map<string, TitleFeatures>();

  constructor(private readonly dir: string) {}

  private file(key: string) {
    return join(this.dir, `${key}.json`);
  }

  async get(seerr: SeerrClient, mediaType: MediaType, tmdbId: number): Promise<TitleFeatures | undefined> {
    const key = `${mediaType === "movie" ? "m" : "t"}${tmdbId}`;
    const hit = this.memory.get(key);
    if (hit) return hit;
    const path = this.file(key);
    if (existsSync(path)) {
      try {
        const cached = JSON.parse(readFileSync(path, "utf8")) as TitleFeatures;
        if (Date.now() - Date.parse(cached.fetchedAt) < TTL_MS) {
          this.memory.set(key, cached);
          return cached;
        }
      } catch {
        // fall through and refetch
      }
    }
    let raw: RawDetails;
    try {
      raw = (await seerr.details(mediaType, tmdbId)) as unknown as RawDetails;
    } catch {
      return undefined;
    }
    const people: TitleFeatures["people"] = [];
    const seen = new Set<string>();
    const addPerson = (id: number, name: string, role: PersonRole) => {
      const k = `${id}:${role}`;
      if (seen.has(k)) return;
      seen.add(k);
      people.push({ id, name, role });
    };
    for (const c of raw.createdBy ?? []) addPerson(c.id, c.name, "creator");
    for (const c of raw.credits?.crew ?? []) {
      if (c.job === "Director") addPerson(c.id, c.name, "director");
      else if (c.job === "Writer" || c.job === "Screenplay") addPerson(c.id, c.name, "writer");
    }
    (raw.credits?.cast ?? []).slice(0, 8).forEach((c, i) => addPerson(c.id, c.name, i < 3 ? "lead" : "cast"));
    const features: TitleFeatures = {
      keywords: (raw.keywords ?? []).filter((k) => !META_KEYWORDS.has(k.name.toLowerCase())).slice(0, 40).map((k) => ({ id: k.id, name: k.name })),
      people: people.slice(0, 16),
      fetchedAt: new Date().toISOString(),
    };
    this.memory.set(key, features);
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(features));
      renameSync(tmp, path);
    } catch {
      // the cache is an optimisation; a write failure is not fatal
    }
    return features;
  }
}

/** Feature keys and their weight for one title: "k<keyword id>", "p<person id>". */
export function featureWeights(f: TitleFeatures): Map<string, number> {
  const out = new Map<string, number>();
  // Cached entries can predate the meta-keyword filter.
  for (const k of f.keywords) if (!META_KEYWORDS.has(k.name.toLowerCase())) out.set(`k${k.id}`, KEYWORD_WEIGHT);
  for (const p of f.people) out.set(`p${p.id}`, Math.max(out.get(`p${p.id}`) ?? 0, ROLE_WEIGHT[p.role]));
  return out;
}

/** Inverse document frequency over a pool of titles: rare shared features say more than common ones. */
export function inverseFrequency(pool: TitleFeatures[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const f of pool) for (const key of featureWeights(f).keys()) df.set(key, (df.get(key) ?? 0) + 1);
  const n = Math.max(pool.length, 1);
  const idf = new Map<string, number>();
  for (const [key, count] of df) idf.set(key, Math.log((n + 1) / (count + 0.5)));
  return idf;
}

export interface Seed {
  title: string;
  weight: number;
  features: TitleFeatures;
}

/**
 * A taste vector: each feature's weight summed over seeds (scaled by how much
 * the seed counts and how rare the feature is), plus which seed contributed it
 * most, for explanations.
 */
export interface TasteVector {
  weights: Map<string, number>;
  topSeed: Map<string, string>;
  norm: number;
}

export function tasteVector(seeds: Seed[], idf: Map<string, number>): TasteVector {
  const weights = new Map<string, number>();
  const best = new Map<string, { title: string; w: number }>();
  for (const s of seeds) {
    for (const [key, fw] of featureWeights(s.features)) {
      const w = s.weight * fw * (idf.get(key) ?? 1);
      weights.set(key, (weights.get(key) ?? 0) + w);
      if (!best.has(key) || best.get(key)!.w < w) best.set(key, { title: s.title, w });
    }
  }
  const norm = Math.sqrt([...weights.values()].reduce((sum, w) => sum + w * w, 0)) || 1;
  return { weights, topSeed: new Map([...best].map(([k, v]) => [k, v.title])), norm };
}

/** Cosine-style similarity between a taste vector and one title (0 when nothing is shared). */
export function similarity(vec: TasteVector, f: TitleFeatures, idf: Map<string, number>): number {
  let dot = 0;
  let selfSq = 0;
  for (const [key, fw] of featureWeights(f)) {
    const w = fw * (idf.get(key) ?? 1);
    selfSq += w * w;
    dot += (vec.weights.get(key) ?? 0) * w;
  }
  return selfSq ? dot / (vec.norm * Math.sqrt(selfSq)) : 0;
}

/** The shared features that contribute most, for a human explanation. */
export function sharedFeatures(vec: TasteVector, f: TitleFeatures, idf: Map<string, number>, limit = 4) {
  const shared: Array<{ key: string; label: string; kind: "keyword" | PersonRole; contribution: number; seed?: string }> = [];
  for (const k of f.keywords) {
    const key = `k${k.id}`;
    const v = vec.weights.get(key);
    if (v) shared.push({ key, label: k.name, kind: "keyword", contribution: v * (idf.get(key) ?? 1), seed: vec.topSeed.get(key) });
  }
  for (const p of f.people) {
    const key = `p${p.id}`;
    const v = vec.weights.get(key);
    if (v) shared.push({ key, label: p.name, kind: p.role, contribution: v * ROLE_WEIGHT[p.role] * (idf.get(key) ?? 1), seed: vec.topSeed.get(key) });
  }
  return shared.sort((a, b) => b.contribution - a.contribution).slice(0, limit);
}
