import express from "express";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { createDesktopAuthRouter, type DesktopApproval } from "../server/desktopAuth";
import { memoryDocStore } from "../server/mcp/docStore";

const secret = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
const refreshProof = "synthetic-refresh-session";
const providerProof = (attempt: string) => `fixture-provider-proof:${attempt}`;
function seal(attempt: string, verifier: string) {
  const iv = randomBytes(12);
  const key = createHash("sha256").update(`cheatmeet:desktop-session:v1:${verifier}`).digest();
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(attempt));
  return Buffer.concat([iv, cipher.update(refreshProof), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

async function fixture(run: (f: {
  post: (path: string, body: unknown, token?: string) => Promise<Response>;
  refresh: ReturnType<typeof vi.fn>;
  revoke: () => void;
  expire: () => void;
  newAccount: () => void;
}) => Promise<void>) {
  let active = true;
  let now = Date.now();
  let createdAt = now - 3_600_000;
  const refresh = vi.fn(async (proof: string, identity: { uid: string }) => active && proof === refreshProof
    ? { uid: identity.uid, idToken: "signed-session", refreshToken: "refreshed-session", expiresAt: now + 3_600_000 }
    : null);
  const app = express();
  app.use("/api", createDesktopAuthRouter({
    store: memoryDocStore<DesktopApproval>(),
    verifyBrowser: async (token, proof: string, attempt: string) => {
      if (!active || token !== "signed-browser-user" || proof !== providerProof(attempt)) return null;
      now += 1000;
      return { uid: "existing-workspace", authTime: Math.floor(now / 1000), provider: "google.com" as const, createdAt };
    },
    refresh,
    now: () => now,
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No test listener");
  const post = (path: string, body: unknown, token?: string) => fetch(`http://127.0.0.1:${address.port}/api/desktop/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  try { await run({ post, refresh, revoke: () => { active = false; }, expire: () => { now += 120_000; }, newAccount: () => { createdAt = now; } }); }
  finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

it("completes a bounded attempt by refreshing the approved existing Firebase session", async () => fixture(async ({ post, refresh }) => {
  const verifier = secret();
  const started = await post("start", { challenge: hash(verifier) });
  expect(started.status).toBe(200);
  expect(started.headers.get("cache-control")).toBe("no-store");
  const { attempt } = await started.json();
  expect(attempt).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const approval = await post("approve", { attempt, sealed: seal(attempt, verifier), providerToken: providerProof(attempt) }, "signed-browser-user");
  expect(approval.status).toBe(200);
  expect(approval.headers.get("cache-control")).toBe("no-store");
  const { code } = await approval.json();
  expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const exchanges = await Promise.all([post("exchange", { attempt, code, verifier }), post("exchange", { attempt, code, verifier })]);
  expect(exchanges.map(response => response.status).sort()).toEqual([200, 401]);
  const success = exchanges.find(response => response.ok)!;
  expect(success.headers.get("cache-control")).toBe("no-store");
  expect(await success.json()).toEqual({ session: {
    uid: "existing-workspace", idToken: "signed-session", refreshToken: "refreshed-session", expiresAt: expect.any(Number),
  } });
  expect(refresh).toHaveBeenCalledExactlyOnceWith(refreshProof, expect.objectContaining({ uid: "existing-workspace", provider: "google.com" }), expect.any(AbortSignal));
}));

it.each(["revoke", "expire"] as const)("does not deliver a session for an invalid approval (%s)", async invalidation => fixture(async f => {
  const verifier = secret();
  const { attempt } = await (await f.post("start", { challenge: hash(verifier) })).json();
  const { code } = await (await f.post("approve", { attempt, sealed: seal(attempt, verifier), providerToken: providerProof(attempt) }, "signed-browser-user")).json();
  f[invalidation]();
  expect((await f.post("exchange", { attempt, code, verifier })).status).toBe(401);
  if (invalidation === "expire") expect(f.refresh).not.toHaveBeenCalled();
}));

it("rejects missing browser identity and does not let a caller choose a workspace", async () => fixture(async ({ post, refresh }) => {
  const verifier = secret();
  const { attempt } = await (await post("start", { challenge: hash(verifier) })).json();
  expect((await post("approve", { attempt })).status).toBe(401);
  expect((await post("approve", { attempt, sealed: seal(attempt, verifier), providerToken: providerProof(attempt), uid: "another-workspace" }, "signed-browser-user")).status).toBe(400);
  expect(refresh).not.toHaveBeenCalled();
}));

it("only accepts an account that predates the desktop sign-in attempt", async () => fixture(async ({ post, newAccount }) => {
  const verifier = secret();
  const { attempt } = await (await post("start", { challenge: hash(verifier) })).json();
  newAccount();
  const approval = await post("approve", { attempt, sealed: seal(attempt, verifier), providerToken: providerProof(attempt) }, "signed-browser-user");
  expect(approval.status).toBe(401);
}));

it("requires provider confirmation for the active attempt", async () => fixture(async ({ post }) => {
  const verifier = secret();
  const { attempt } = await (await post("start", { challenge: hash(verifier) })).json();
  const { attempt: other } = await (await post("start", { challenge: hash(secret()) })).json();
  const sealed = seal(attempt, verifier);
  expect((await post("approve", { attempt, sealed }, "signed-browser-user")).status).toBe(400);
  expect((await post("approve", { attempt, sealed, providerToken: providerProof(other) }, "signed-browser-user")).status).toBe(401);
  expect((await post("approve", { attempt, sealed, providerToken: providerProof(attempt) }, "signed-browser-user")).status).toBe(200);
}));
