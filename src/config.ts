/**
 * Configuration. Values come from the process environment first, then from an
 * env file (default ~/.config/media-mcp/.env) so keys never need to live in the
 * MCP client config or the repo.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { validateServiceUrl } from "./security.js";

export interface ServiceCreds {
  url: string;
  key: string;
}

export interface Config {
  radarr?: ServiceCreds;
  sonarr?: ServiceCreds;
  sabnzbd?: ServiceCreds;
  plex?: ServiceCreds;
  seerr?: ServiceCreds;
  readOnly: boolean;
  dataDir: string;
  transport: string;
  http: { host: string; port: number; path: string };
  /** Cloudflare Access verification for HTTP mode; off unless both values are set. */
  access?: { teamDomain: string; audience: string };
  /** HTTP mode without Access verification on a non-loopback address must be allowed explicitly. */
  allowUnauthenticated: boolean;
  /** The web feed (media-mcp web). Loopback by default; reach it through tailscale serve or similar. */
  web: { host: string; port: number; allowRemote: boolean };
  /** Server-to-server API for front ends (a Seerr fork). Off unless a key is set. */
  api?: { host: string; port: number; key: string };
  /** Two-letter country code for streaming services and age ratings. */
  region: string;
  /** Days before a passed title may be suggested again. */
  passCooldownDays: number;
  secrets: string[];
}

export function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** Parse KEY=value lines. Blank lines and # comments are ignored; surrounding quotes are removed. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const envFile = expandHome(env.MEDIA_MCP_ENV_FILE ?? "~/.config/media-mcp/.env");
  const fileVars = existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf8")) : {};
  // A variable set in the process environment wins, even when it is empty, so a
  // client config can switch a service off without editing the env file.
  const get = (name: string): string => (env[name] !== undefined ? env[name]! : fileVars[name] ?? "").trim();

  const service = (prefix: string, keyName: string): ServiceCreds | undefined => {
    const url = get(`${prefix}_URL`);
    const key = get(keyName);
    if (!url || !key) return undefined;
    validateServiceUrl(`${prefix}_URL`, url);
    return { url: url.replace(/\/+$/, ""), key };
  };

  const config: Config = {
    radarr: service("RADARR", "RADARR_API_KEY"),
    sonarr: service("SONARR", "SONARR_API_KEY"),
    sabnzbd: service("SABNZBD", "SABNZBD_API_KEY"),
    plex: service("PLEX", "PLEX_TOKEN"),
    seerr: service("SEERR", "SEERR_API_KEY"),
    readOnly: /^(true|1)$/i.test(get("MEDIA_MCP_READ_ONLY") || get("ARR_READ_ONLY")),
    dataDir: expandHome(get("MEDIA_MCP_DATA_DIR") || "~/.local/share/media-mcp"),
    transport: (get("MCP_TRANSPORT") || "stdio").toLowerCase(),
    http: {
      host: get("MEDIA_MCP_HOST") || get("HOST") || "127.0.0.1",
      port: Number(get("MEDIA_MCP_PORT") || get("PORT") || "3000"),
      path: get("MEDIA_MCP_PATH") || get("MCP_PATH") || "/mcp",
    },
    access: get("CF_ACCESS_TEAM_DOMAIN") && get("CF_ACCESS_AUD")
      ? { teamDomain: get("CF_ACCESS_TEAM_DOMAIN"), audience: get("CF_ACCESS_AUD") }
      : undefined,
    allowUnauthenticated: /^(true|1)$/i.test(get("MEDIA_MCP_ALLOW_UNAUTHENTICATED")),
    web: {
      host: get("MEDIA_MCP_WEB_HOST") || "127.0.0.1",
      port: Number(get("MEDIA_MCP_WEB_PORT") || "3001"),
      allowRemote: /^(true|1)$/i.test(get("MEDIA_MCP_WEB_ALLOW_REMOTE")),
    },
    api: get("MEDIA_MCP_API_KEY")
      ? { host: get("MEDIA_MCP_API_HOST") || "127.0.0.1", port: Number(get("MEDIA_MCP_API_PORT") || "3002"), key: get("MEDIA_MCP_API_KEY") }
      : undefined,
    region: (get("MEDIA_MCP_REGION") || "US").toUpperCase(),
    passCooldownDays: Math.max(0, Number(get("MEDIA_MCP_PASS_COOLDOWN_DAYS") || "28")),
    secrets: [],
  };
  if (Boolean(get("CF_ACCESS_TEAM_DOMAIN")) !== Boolean(get("CF_ACCESS_AUD"))) {
    throw new Error("Set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or neither");
  }
  if (config.api && config.api.key.length < 24) throw new Error("MEDIA_MCP_API_KEY must be at least 24 characters");
  config.secrets = [config.radarr, config.sonarr, config.sabnzbd, config.plex, config.seerr]
    .filter((s): s is ServiceCreds => Boolean(s))
    .map((s) => s.key)
    .concat(config.api ? [config.api.key] : []);
  return config;
}
