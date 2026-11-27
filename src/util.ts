import type { Tool, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

export type Args = Record<string, unknown>;

export interface ToolDef {
  tool: Tool;
  handler: (args: Args) => Promise<ToolResult>;
}

// Tool annotations, copied from mcp-arr. Every tool declares one so clients can
// tell lookups from tools that change state; MEDIA_MCP_READ_ONLY relies on them.
export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
export const TRIGGERS_ACTION: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
export const ADDS_MEDIA: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
export const DELETES: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
/** Changes only this server's own recommendation queue. */
export const LOCAL_WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function jsonText(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function textError(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

export function truncate(text: string | undefined, max = 240): string {
  if (!text) return "";
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

export function isoDate(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/** Clamp an optional integer argument into [min, max]. */
export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * fetch + JSON with a timeout. Errors name the service and status but never the
 * URL, because some services (SABnzbd) carry the key in the query string.
 */
export async function fetchJson<T>(service: string, url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${service} API error: ${response.status} ${response.statusText}${text ? ` - ${text.slice(0, 300)}` : ""}`);
  }
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${service} returned a non-JSON response`);
  }
}

export function stringArg(args: Args, name: string): string | undefined {
  const v = args[name];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}
