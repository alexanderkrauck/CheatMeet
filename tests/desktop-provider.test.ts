import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, expect, it } from "vitest";
import { desktopProviderVerifier } from "../server/desktopProvider";

const googleIssuer = "https://accounts.google.com";
const msIssuer = "https://login.microsoftonline.com/{tenantid}/v2.0";
const tenant = "8eaef023-2b34-4da1-9baa-8bc8c9d6a490";
const personal = "9188040d-6c67-4c5b-b112-36a304b66dad";
const nonce = "fixture-approved-attempt";
const subject = "fixture-google-subject";
const audiences = { "google.com": "fixture-google-client", "microsoft.com": "fixture-ms-client" };
let privateKey: CryptoKey;
let publicJwk: Awaited<ReturnType<typeof exportJWK>>;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  publicJwk = { ...await exportJWK(pair.publicKey), kid: "fixture-provider-key", alg: "RS256", use: "sig" };
});

const token = (issuer: string, audience: string, claims: Record<string, string> = {}) =>
  new SignJWT({ nonce, ...claims }).setProtectedHeader({ alg: "RS256", kid: publicJwk.kid })
    .setIssuer(issuer).setAudience(audience).setSubject(subject).setIssuedAt().setExpirationTime("5m").sign(privateKey);
const verifier = (keyIssuer = msIssuer) => desktopProviderVerifier(audiences, async input => {
  expect(String(input)).toMatch(/^https:\/\/(www\.googleapis\.com|login\.microsoftonline\.com)\//);
  return Response.json({ keys: [{ ...publicJwk, issuer: keyIssuer }] });
});

it("matches verified Google audience, linked subject and attempt", async () => {
  const verify = verifier();
  const proof = await token(googleIssuer, audiences["google.com"]);
  expect(await verify("google.com", subject, proof, nonce)).toBe(true);
  expect(await verify("google.com", subject, proof, "other-fixture-attempt")).toBe(false);
  expect(await verify("google.com", "other-fixture-subject", proof, nonce)).toBe(false);
  expect(await verify("google.com", subject, await token(googleIssuer, "other-client"), nonce)).toBe(false);
});

it("matches Microsoft object IDs within the signing key's issuer", async () => {
  const oid = "5144ee0a-f059-4a2d-b37c-183251c8aba4";
  const issuer = msIssuer.replace("{tenantid}", tenant);
  const proof = await token(issuer, audiences["microsoft.com"], { tid: tenant, oid });
  expect(await verifier()("microsoft.com", oid, proof, nonce)).toBe(true);
  expect(await verifier()("microsoft.com", subject, proof, nonce)).toBe(false);
  expect(await verifier(msIssuer.replace("{tenantid}", personal))("microsoft.com", oid, proof, nonce)).toBe(false);
});

it("uses Firebase's documented unpadded subject for personal Microsoft accounts", async () => {
  const federated = "4b2ea1b2c3d4e5f6";
  const issuer = msIssuer.replace("{tenantid}", personal);
  const proof = await token(issuer, audiences["microsoft.com"], { tid: personal, oid: "00000000-0000-0000-4b2e-a1b2c3d4e5f6" });
  expect(await verifier(issuer)("microsoft.com", federated, proof, nonce)).toBe(true);
});
