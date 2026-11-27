/**
 * Cloudflare Access verification for HTTP mode.
 *
 * When the server is published through Cloudflare Access, every request that
 * Access lets through carries a signed JWT in the Cf-Access-Jwt-Assertion
 * header. Checking it here means a request that reached the server some other
 * way (a misconfigured tunnel, a LAN port) is refused, as Cloudflare's docs
 * require for MCP servers behind Access.
 *
 * https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
 */

import { createPublicKey, createVerify, type JsonWebKey, type KeyObject } from "node:crypto";

export interface AccessConfig {
  /** Team domain, e.g. "myteam.cloudflareaccess.com", or a full https:// URL. */
  teamDomain: string;
  /** The Access application's Application Audience (AUD) tag. */
  audience: string;
}

export class AccessError extends Error {}

function b64urlJson(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

export class AccessVerifier {
  private readonly issuer: string;
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;

  constructor(private readonly config: AccessConfig, private readonly now: () => number = Date.now) {
    const domain = config.teamDomain.replace(/\/+$/, "");
    this.issuer = /^https?:\/\//.test(domain) ? domain : `https://${domain}`;
  }

  private async loadKeys(force: boolean): Promise<void> {
    // Refetch at most once a minute, or hourly when nothing is missing.
    const age = this.now() - this.fetchedAt;
    if (!force && age < 3_600_000 && this.keys.size) return;
    if (force && age < 60_000) return;
    const response = await fetch(`${this.issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new AccessError(`Could not fetch Cloudflare Access keys: ${response.status}`);
    const body = (await response.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
    const keys = new Map<string, KeyObject>();
    for (const jwk of body.keys ?? []) {
      if (jwk.kid) keys.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
    }
    this.keys = keys;
    this.fetchedAt = this.now();
  }

  /** Returns the verified claims, or throws AccessError. */
  async verify(token: string | undefined): Promise<Record<string, unknown>> {
    if (!token) throw new AccessError("Missing Cloudflare Access token");
    const parts = token.split(".");
    if (parts.length !== 3) throw new AccessError("Malformed Cloudflare Access token");
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      header = b64urlJson(parts[0]);
      claims = b64urlJson(parts[1]);
    } catch {
      throw new AccessError("Malformed Cloudflare Access token");
    }
    if (header.alg !== "RS256") throw new AccessError("Unexpected token algorithm");

    const kid = String(header.kid ?? "");
    await this.loadKeys(false);
    if (!this.keys.has(kid)) await this.loadKeys(true);
    const key = this.keys.get(kid);
    if (!key) throw new AccessError("Token signed with an unknown key");

    const valid = createVerify("RSA-SHA256").update(`${parts[0]}.${parts[1]}`).verify(key, Buffer.from(parts[2], "base64url"));
    if (!valid) throw new AccessError("Invalid token signature");

    const nowSec = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== "number" || claims.exp < nowSec - 60) throw new AccessError("Token expired");
    if (typeof claims.nbf === "number" && claims.nbf > nowSec + 60) throw new AccessError("Token not yet valid");
    if (claims.iss !== this.issuer) throw new AccessError("Token from a different Cloudflare Access team");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.config.audience)) throw new AccessError("Token is for a different Access application");
    return claims;
  }
}
