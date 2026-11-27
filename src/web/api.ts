/**
 * Server-to-server API for front ends such as a Seerr fork. Every request needs
 * `Authorization: Bearer <MEDIA_MCP_API_KEY>`. People are identified by their
 * plex.tv account id (Seerr's plexId); the server owner maps to Plex's local
 * account 1, everyone else's plex.tv id is also their local account id.
 *
 *   GET  /v1/health
 *   GET  /v1/users/:plexId/feed?view=feed|passed|rejected|watched
 *   GET  /v1/users/:plexId/titles?ids=m123,t456       queue state for specific titles
 *   POST /v1/users/:plexId/items/:id/:decision          approve|requested|pass|reject|restore|watched
 *   POST /v1/users/:plexId/generate                      { "count": 5 }
 *   POST /v1/users/:plexId/rate                          { "mediaType": "movie", "tmdbId": 1, "rating": "loved" | "liked" | "ok" | "disliked" | null }
 *   GET  /v1/users/:plexId/people/:personId              your rating of a person
 *   POST /v1/users/:plexId/people/:personId              { "rating": "favorite" | "avoid" | null }
 *   GET  /v1/users/:plexId/taste                         learned taste plus your ratings
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { Ctx, UserQueue } from "../context.js";
import { decide, fillDetails, ratePerson, rateTitle, reconcileRequested, refreshAdded, runRecommendations, tasteSummary, type Decision } from "../recommend/queue.js";
import { RATINGS, REC_STATUSES, type PersonRating, type Rating, type Recommendation } from "../recommend/store.js";
import { fetchJson } from "../util.js";

const DECISIONS: Decision[] = ["approve", "requested", "pass", "reject", "restore", "watched"];
const VIEWS = ["feed", "passed", "rejected", "watched", "rated"];

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error("Request too large");
  }
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function keyMatches(header: string | undefined, key: string): boolean {
  const given = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(key);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** Resolves plex.tv account ids to Plex server account ids. */
export class AccountResolver {
  private ownerPlexId?: number;

  constructor(private readonly ctx: Ctx) {}

  async accountFor(plexId: number): Promise<number> {
    if (this.ownerPlexId === undefined && this.ctx.config.plex) {
      const me = await fetchJson<{ id?: number }>("plex.tv", "https://plex.tv/api/v2/user", {
        headers: { Accept: "application/json", "X-Plex-Token": this.ctx.config.plex.key, "X-Plex-Client-Identifier": "media-mcp" },
      });
      this.ownerPlexId = me?.id ?? -1;
    }
    return plexId === this.ownerPlexId ? 1 : plexId;
  }
}

function sortNewest(items: Recommendation[]) {
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function createApiServer(ctx: Ctx, key: string, redact: (text: string) => string): Server {
  const resolver = new AccountResolver(ctx);
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!keyMatches(req.headers.authorization, key)) return send(res, 401, { error: "Missing or wrong API key" });
      if (req.method === "GET" && url.pathname === "/v1/health") return send(res, 200, { status: "ok", readOnly: ctx.config.readOnly });

      const m = url.pathname.match(/^\/v1\/users\/(\d{1,12})\/(.+)$/);
      if (!m) return send(res, 404, { error: "Not found" });
      const q: UserQueue = ctx.queueFor(await resolver.accountFor(Number(m[1])));
      const rest = m[2];

      if (req.method === "GET" && rest === "feed") {
        const view = VIEWS.includes(url.searchParams.get("view") ?? "") ? url.searchParams.get("view")! : "feed";
        await reconcileRequested(ctx, q);
        const pipeline = view === "feed" ? await refreshAdded(ctx, q) : new Map();
        const wanted = (r: Recommendation) =>
          view === "feed" ? r.status === "pending" || r.status === "added" : view === "rated" ? r.status === "seen" : r.status === view;
        await fillDetails(ctx, sortNewest(q.store.load().filter(wanted)).filter((r) => !r.details).slice(0, 24).map((r) => r.id), q);
        const all = q.store.load();
        return send(res, 200, {
          view,
          counts: Object.fromEntries(REC_STATUSES.map((s) => [s, all.filter((r) => r.status === s).length])),
          passCooldownDays: ctx.config.passCooldownDays,
          items: sortNewest(all.filter(wanted)).slice(0, 200).map((r) => ({ ...r, pipeline: pipeline.get(r.id) ?? null })),
        });
      }

      if (req.method === "GET" && rest === "titles") {
        const ids = new Set((url.searchParams.get("ids") ?? "").split(",").filter((id) => /^[mt]\d{1,10}$/.test(id)).slice(0, 100));
        const items = q.store.load().filter((r) => ids.has(r.id));
        return send(res, 200, { items: items.map((r) => ({ id: r.id, status: r.status, reasons: r.reasons, passCount: r.passCount ?? 0, myRating: r.myRating ?? null })) });
      }

      if (req.method === "GET" && rest === "taste") {
        return send(res, 200, await tasteSummary(ctx, q));
      }

      const person = rest.match(/^people\/(\d{1,10})$/);
      if (req.method === "GET" && person) {
        const found = q.profile.people().find((p) => p.id === Number(person[1]));
        return send(res, 200, { rating: found?.rating ?? null });
      }

      if (req.method === "POST") {
        if (ctx.config.readOnly) return send(res, 403, { error: "Read-only mode is on (MEDIA_MCP_READ_ONLY)" });
        const body = await readJson(req);
        const item = rest.match(/^items\/([mt]\d{1,10})\/(\w+)$/);
        if (item) {
          const decision = item[2] as Decision;
          if (!DECISIONS.includes(decision)) return send(res, 400, { error: `Unknown action ${item[2]}` });
          const result = await decide(ctx, item[1], decision, typeof body.reason === "string" ? body.reason.slice(0, 300) : undefined, q);
          return send(res, result.ok ? 200 : 409, result);
        }
        if (rest === "rate") {
          const mediaType = body.mediaType === "tv" ? "tv" : body.mediaType === "movie" ? "movie" : undefined;
          const tmdbId = Number(body.tmdbId);
          const rating = body.rating === null ? null : RATINGS.includes(body.rating as Rating) ? (body.rating as Rating) : undefined;
          if (!mediaType || !Number.isSafeInteger(tmdbId) || tmdbId <= 0 || rating === undefined) return send(res, 400, { error: "Need mediaType, tmdbId and rating" });
          return send(res, 200, await rateTitle(ctx, q, mediaType, tmdbId, rating));
        }
        if (person) {
          const rating = body.rating === null ? null : body.rating === "favorite" || body.rating === "avoid" ? (body.rating as PersonRating) : undefined;
          if (rating === undefined) return send(res, 400, { error: "rating must be favorite, avoid or null" });
          return send(res, 200, await ratePerson(ctx, q, Number(person[1]), rating));
        }
        if (rest === "generate") {
          const perType = Math.max(1, Math.min(20, Number(body.count) || 5));
          const result = await runRecommendations(ctx, { mediaTypes: ["movie", "tv"], perType }, q);
          return send(res, 200, { new: result.added.length, back: result.returned.length, pending: result.pendingTotal });
        }
      }
      send(res, 404, { error: "Not found" });
    } catch (error) {
      send(res, 500, { error: redact(error instanceof Error ? error.message : String(error)) });
    }
  });
}
