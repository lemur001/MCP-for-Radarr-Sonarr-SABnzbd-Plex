/**
 * The recommendation feed as a web page (media-mcp web).
 *
 * It has no login: it listens on 127.0.0.1 by default and is meant to be
 * reached through something that already controls who gets in, such as
 * `tailscale serve`. State-changing requests must come from the page itself
 * (custom header plus same-origin check), so another website open in your
 * browser cannot approve downloads.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Ctx } from "../context.js";
import { decide, fillDetails, refreshAdded, runRecommendations, type Decision } from "../recommend/queue.js";
import { REC_STATUSES, type RecStatus } from "../recommend/store.js";
import { PAGE } from "./page.js";

const DECISIONS: Decision[] = ["approve", "pass", "reject", "restore", "watched"];
const VIEWS = ["feed", "passed", "rejected", "watched"] as const;

function send(res: ServerResponse, status: number, body: unknown, type = "application/json") {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...(type.startsWith("text/html") ? { "Content-Security-Policy": "default-src 'self'; img-src https://image.tmdb.org data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'" } : {}),
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error("Request too large");
  }
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

/** Same-origin and custom-header checks for requests that change something. */
function fromOwnPage(req: IncomingMessage): boolean {
  if (req.headers["x-media-mcp"] !== "1") return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function createWebServer(ctx: Ctx, redact: (text: string) => string): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/") return send(res, 200, PAGE, "text/html; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { status: "ok" });

      if (req.method === "GET" && url.pathname === "/api/feed") {
        const view = (VIEWS as readonly string[]).includes(url.searchParams.get("view") ?? "") ? url.searchParams.get("view")! : "feed";
        const pipeline = view === "feed" ? await refreshAdded(ctx) : new Map();
        const wanted = (r: { status: RecStatus }) => (view === "feed" ? r.status === "pending" || r.status === "added" : r.status === view);
        const visible = ctx.store.load().filter(wanted).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200);
        await fillDetails(ctx, visible.filter((r) => !r.details).slice(0, 24).map((r) => r.id));
        const all = ctx.store.load();
        const counts = Object.fromEntries(REC_STATUSES.map((s) => [s, all.filter((r) => r.status === s).length]));
        const items = all.filter(wanted).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200)
          .map((r) => ({ ...r, pipeline: pipeline.get(r.id) ?? null }));
        return send(res, 200, { view, counts, readOnly: ctx.config.readOnly, passCooldownDays: ctx.config.passCooldownDays, items });
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        if (!fromOwnPage(req)) return send(res, 403, { error: "Requests must come from the feed page" });
        if (ctx.config.readOnly) return send(res, 403, { error: "Read-only mode is on (MEDIA_MCP_READ_ONLY)" });
        const body = await readJson(req);

        const m = url.pathname.match(/^\/api\/items\/([mt]\d{1,10})\/(\w+)$/);
        if (m) {
          const decision = m[2] as Decision;
          if (!DECISIONS.includes(decision)) return send(res, 400, { error: `Unknown action ${m[2]}` });
          const result = await decide(ctx, m[1], decision, typeof body.reason === "string" ? body.reason.slice(0, 300) : undefined);
          return send(res, result.ok ? 200 : 409, result);
        }
        if (url.pathname === "/api/generate") {
          const perType = Math.max(1, Math.min(20, Number(body.count) || 5));
          const result = await runRecommendations(ctx, { mediaTypes: ["movie", "tv"], perType });
          return send(res, 200, { new: result.added.length, back: result.returned.length, pending: result.pendingTotal });
        }
      }
      send(res, 404, { error: "Not found" });
    } catch (error) {
      send(res, 500, { error: redact(error instanceof Error ? error.message : String(error)) });
    }
  });
}
