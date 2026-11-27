import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { AccessVerifier } from "../dist/access.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
let certs;
let issuer;

before(async () => {
  certs = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }] }));
  });
  await new Promise((r) => certs.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${certs.address().port}`;
});
after(() => certs.close());

function sign(claims, { key = privateKey, kid = "k1", alg = "RS256" } = {}) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = `${enc({ alg, kid, typ: "JWT" })}.${enc(claims)}`;
  return `${head}.${createSign("RSA-SHA256").update(head).sign(key).toString("base64url")}`;
}

const now = () => Math.floor(Date.now() / 1000);
const good = () => ({ iss: issuer, aud: ["app-aud"], exp: now() + 300, email: "someone@example.com" });

test("accepts a valid Access token", async () => {
  const v = new AccessVerifier({ teamDomain: issuer, audience: "app-aud" });
  const claims = await v.verify(sign(good()));
  assert.equal(claims.email, "someone@example.com");
});

test("rejects missing, forged, expired, wrong-audience and wrong-team tokens", async () => {
  const v = new AccessVerifier({ teamDomain: issuer, audience: "app-aud" });
  await assert.rejects(v.verify(undefined), /Missing/);
  await assert.rejects(v.verify("abc"), /Malformed/);
  await assert.rejects(v.verify(sign(good(), { key: other.privateKey })), /signature/);
  await assert.rejects(v.verify(sign({ ...good(), exp: now() - 600 })), /expired/);
  await assert.rejects(v.verify(sign({ ...good(), aud: ["other-app"] })), /different Access application/);
  await assert.rejects(v.verify(sign({ ...good(), iss: "https://evil.cloudflareaccess.com" })), /different Cloudflare Access team/);
  await assert.rejects(v.verify(sign(good(), { kid: "unknown" })), /unknown key/);
  await assert.rejects(v.verify(sign(good(), { alg: "none" })), /algorithm/);
});
