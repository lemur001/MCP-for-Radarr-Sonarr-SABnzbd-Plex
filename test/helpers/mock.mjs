// Starts fake Radarr/Sonarr/SABnzbd/Plex/Seerr servers and the MCP server
// pointed at them. Each service gets a route function: (call) => response body.
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVICES = {
  radarr: ["RADARR_URL", "RADARR_API_KEY"],
  sonarr: ["SONARR_URL", "SONARR_API_KEY"],
  sabnzbd: ["SABNZBD_URL", "SABNZBD_API_KEY"],
  plex: ["PLEX_URL", "PLEX_TOKEN"],
  seerr: ["SEERR_URL", "SEERR_API_KEY"],
};

export async function startStack(routes, extraEnv = {}) {
  const calls = [];
  const servers = [];
  const env = {
    PATH: process.env.PATH,
    MCP_TRANSPORT: "stdio",
    MEDIA_MCP_ENV_FILE: "/nonexistent/media-mcp.env",
    MEDIA_MCP_DATA_DIR: mkdtempSync(join(tmpdir(), "media-mcp-test-")),
    ...extraEnv,
  };
  for (const [service, [urlVar, keyVar]] of Object.entries(SERVICES)) {
    env[urlVar] = "";
    env[keyVar] = "";
    const route = routes[service];
    if (!route) continue;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const url = new URL(req.url, "http://x");
      const call = { service, method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body: body ? JSON.parse(body) : undefined };
      calls.push(call);
      try {
        const out = await route(call);
        if (out === undefined) { res.statusCode = 404; res.end(JSON.stringify({ message: "not found" })); return; }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(out));
      } catch (error) {
        res.statusCode = 500;
        res.end(JSON.stringify({ message: String(error) }));
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    env[urlVar] = `http://127.0.0.1:${server.address().port}`;
    env[keyVar] = `secret-${service}-key`;
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env, stderr: "ignore" });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    calls,
    dataDir: env.MEDIA_MCP_DATA_DIR,
    async call(name, args = {}) {
      return client.callTool({ name, arguments: args });
    },
    async close() {
      await client.close();
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    },
  };
}

export function data(result) {
  return JSON.parse(result.content[0].text);
}

/** Plex route for a small library. */
export function plexRoutes({ movies = [], shows = [] } = {}) {
  return (call) => {
    if (call.path === "/identity") return { MediaContainer: { version: "1.0", machineIdentifier: "x" } };
    if (call.path === "/library/sections") {
      return { MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie" }, { key: "2", title: "TV Shows", type: "show" }] } };
    }
    if (call.path === "/library/sections/1/all") return { MediaContainer: { Metadata: movies } };
    if (call.path === "/library/sections/2/all") return { MediaContainer: { Metadata: shows } };
    if (call.path.endsWith("/refresh")) return {};
    return undefined;
  };
}
