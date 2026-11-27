#!/usr/bin/env node
/**
 * MCP server for a home media stack: Radarr, Sonarr, SABnzbd, Plex and Seerr.
 *
 *   media-mcp                 run the MCP server (stdio, or HTTP with MCP_TRANSPORT=http)
 *   media-mcp recommend [n]   add n new recommendations per type to the feed and exit
 *   media-mcp web             serve the recommendation feed page (127.0.0.1:3001 by default)
 *
 * Server setup, argument checks, read-only mode and the HTTP transport are
 * adapted from mcp-arr (https://github.com/aplaceforallmystuff/mcp-arr, MIT,
 * Copyright (c) 2025-2026 Jim Christian), src/index.ts at commit 00900a1.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { loadConfig, type Config } from "./config.js";
import { AccessError, AccessVerifier } from "./access.js";
import { createContext } from "./context.js";
import { createRedactor, ToolArgumentError, validateToolArgs } from "./security.js";
import { radarrTools, sonarrTools } from "./tools/arr.js";
import { plexTools } from "./tools/plex.js";
import { recommendTools } from "./tools/recommend.js";
import { runRecommendations } from "./recommend/queue.js";
import { createWebServer } from "./web/server.js";
import { createApiServer } from "./web/api.js";
import { sabnzbdTools } from "./tools/sabnzbd.js";
import { seerrTools } from "./tools/seerr.js";
import { statusTools } from "./tools/status.js";
import { setupTools } from "./tools/config.js";
import { trashTools } from "./tools/trash.js";
import type { ToolDef } from "./util.js";
import { textError } from "./util.js";

function readServerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0-unknown";
  } catch {
    return "0.0.0-unknown";
  }
}

// Copied in mcp-arr from @modelcontextprotocol/sdk@1.32.2 (module-private there):
// bounds how many elements a tool call's arguments may contain.
function toolInputElementCount(value: unknown, max: number): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const child of node) {
        if (++count > max) return count;
        if (child !== null && typeof child === "object") stack.push(child);
      }
    } else {
      for (const key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        if (++count > max) return count;
        const child = (node as Record<string, unknown>)[key];
        if (child !== null && typeof child === "object") stack.push(child);
      }
    }
  }
  return count;
}
const MAX_TOOL_INPUT_ELEMENTS = 1008;

const SERVER_VERSION = readServerVersion();

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`[media-mcp] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const ctx = createContext(config);
const redact = createRedactor(config.secrets);
const errorText = (error: unknown) => redact(error instanceof Error ? error.message : String(error));

const TOOLS: ToolDef[] = [
  ...statusTools(ctx),
  ...recommendTools(ctx),
  ...seerrTools(ctx),
  ...radarrTools(ctx),
  ...sonarrTools(ctx),
  ...sabnzbdTools(ctx),
  ...plexTools(ctx),
  ...setupTools(ctx),
  ...trashTools(ctx),
];
const isReadOnlyTool = (t: ToolDef) => t.tool.annotations?.readOnlyHint === true;
const listed = config.readOnly ? TOOLS.filter(isReadOnlyTool) : TOOLS;

function buildServer(): Server {
  const server = new Server({ name: "media-mcp", version: SERVER_VERSION }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed.map((t) => t.tool) }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (toolInputElementCount(args, MAX_TOOL_INPUT_ELEMENTS) > MAX_TOOL_INPUT_ELEMENTS) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid arguments for tool ${name}: too many elements`);
    }
    const def = TOOLS.find((t) => t.tool.name === name);
    if (!def) throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    if (config.readOnly && !isReadOnlyTool(def)) {
      return textError(`${name} changes something and is disabled because MEDIA_MCP_READ_ONLY is set`);
    }
    try {
      const input = (args ?? {}) as Record<string, unknown>;
      validateToolArgs(def.tool, input);
      return await def.handler(input);
    } catch (error) {
      if (error instanceof ToolArgumentError) throw new McpError(ErrorCode.InvalidParams, error.message);
      return textError(`Error: ${errorText(error)}`);
    }
  });
  return server;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

async function startHttpServer() {
  const { host, port, path } = config.http;
  if (!config.access && !LOOPBACK.has(host) && !config.allowUnauthenticated) {
    throw new Error(
      `Refusing to serve HTTP on ${host} without authentication. Put it behind Cloudflare Access ` +
      `(CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD), bind to 127.0.0.1, or set MEDIA_MCP_ALLOW_UNAUTHENTICATED=true.`,
    );
  }
  const verifier = config.access ? new AccessVerifier(config.access) : undefined;
  if (!verifier) {
    console.error("[media-mcp] HTTP mode has no authentication. Do not expose this port to the internet.");
  }
  const httpServer = createServer(async (req, res) => {
    // One log line per request: status, who (from the Access token), and the MCP method or tool.
    let who = "-";
    let what = "";
    res.on("finish", () => console.error(`[media-mcp] ${req.method} ${req.url} ${res.statusCode} ${who}${what ? ` ${what}` : ""}`));
    const url = new URL(req.url ?? "/", `http://${req.headers.host || `${host}:${port}`}`);
    if (url.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: SERVER_VERSION, tools: listed.length }));
      return;
    }
    if (url.pathname !== path) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    if (verifier) {
      try {
        const header = req.headers["cf-access-jwt-assertion"];
        const claims = await verifier.verify(Array.isArray(header) ? header[0] : header);
        who = String(claims.email ?? claims.sub ?? "authenticated");
      } catch (error) {
        res.writeHead(error instanceof AccessError ? 403 : 503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : "Access check failed" }));
        return;
      }
    }
    // Read the body once so the log can name the MCP method; the transport takes it pre-parsed.
    let parsedBody: unknown;
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      try {
        parsedBody = raw ? JSON.parse(raw) : undefined;
      } catch {
        parsedBody = undefined;
      }
      const first = (Array.isArray(parsedBody) ? parsedBody[0] : parsedBody) as { method?: string; params?: { name?: string } } | undefined;
      if (first?.method) what = first.method === "tools/call" && first.params?.name ? `tools/call ${first.params.name}` : first.method;
    }
    // Stateless: a fresh server and transport per request (see mcp-arr for why).
    const requestServer = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void requestServer.close();
    });
    try {
      await requestServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(errorText(error));
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => resolve());
  });
  console.error(`[media-mcp] HTTP on http://${host}:${port}${path} (${listed.length} tools)${verifier ? ", Cloudflare Access required" : ""}`);
}

async function recommendCommand(argv: string[]) {
  const perType = Math.max(1, Math.min(20, Number(argv[0] ?? "5") || 5));
  const { added, returned, pendingTotal } = await runRecommendations(ctx, { mediaTypes: ["movie", "tv"], perType });
  console.log(`[media-mcp] ${new Date().toISOString()} ${added.length} new, ${returned.length} back after passing, ${pendingTotal} pending`);
  for (const r of [...added, ...returned]) console.log(`  ${r.id.padEnd(9)} ${r.mediaType === "movie" ? "Movie" : "TV   "}  ${r.title}${r.year ? ` (${r.year})` : ""}`);
}

async function webCommand() {
  const { host, port, allowRemote } = config.web;
  if (!LOOPBACK.has(host) && !allowRemote) {
    throw new Error(
      `The feed page has no login, so it only listens on 127.0.0.1 unless MEDIA_MCP_WEB_ALLOW_REMOTE=true. ` +
      `To reach it from your devices, use tailscale serve (see docs/feed.md).`,
    );
  }
  if (!ctx.plex || !ctx.seerr) console.error("[media-mcp] Plex and Seerr must be configured for recommendations; the feed will be empty.");
  const server = createWebServer(ctx, redact);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  console.error(`[media-mcp] feed on http://${host}:${port}/`);
  if (config.api) {
    const api = createApiServer(ctx, config.api.key, redact);
    await new Promise<void>((resolve, reject) => {
      api.once("error", reject);
      api.listen(config.api!.port, config.api!.host, () => resolve());
    });
    console.error(`[media-mcp] API on http://${config.api.host}:${config.api.port}/v1 (key required)`);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "recommend") {
    await recommendCommand(rest);
    return;
  }
  if (command === "web") {
    await webCommand();
    return;
  }
  if (config.transport === "http") {
    await startHttpServer();
    return;
  }
  await buildServer().connect(new StdioServerTransport());
  const services = ["radarr", "sonarr", "sabnzbd", "plex", "seerr"].filter((s) => (config as unknown as Record<string, unknown>)[s]);
  console.error(`[media-mcp] stdio, services: ${services.join(", ") || "none"}, ${listed.length} tools${config.readOnly ? " (read-only)" : ""}`);
}

main().catch((error) => {
  console.error(`[media-mcp] ${errorText(error)}`);
  process.exit(1);
});
