import express, { type Request, type Response } from "express";
import { createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import firebaseConfig from "../firebase-applet-config.json";
import { desktopProviderVerifier, type DesktopProvider, type DesktopProviderVerifier } from "./desktopProvider";
import { firestoreDocStore, type DocStore } from "./mcp/docStore";
import { serviceAccountToken } from "./tokenStore";
import type { DesktopSession } from "../shared/desktopSession";

const ATTEMPT_MS = 240_000;
const APPROVAL_MS = 60_000;
const unavailable = "Die Desktop-Anmeldung ist gerade nicht verfügbar. Bitte versuche es später erneut.";
const invalid = "Die Anmeldung ist abgelaufen oder ungültig. Starte sie in der App erneut.";
const unauthenticated = "Melde dich zuerst mit deinem CheatMeet-Konto im Browser an.";
const authRejected = new Set([
  "auth/argument-error", "auth/invalid-id-token", "auth/id-token-expired", "auth/id-token-revoked",
  "auth/user-disabled", "auth/user-not-found",
]);

interface BrowserIdentity { uid: string; authTime: number; provider: DesktopProvider }
interface VerifiedBrowser extends BrowserIdentity { createdAt: number }
interface BrowserApproval extends BrowserIdentity {
  codeHash: string;
  sealed: string;
  usedBy?: string;
}
export interface DesktopApproval {
  challenge: string;
  startedAt: number;
  expiresAt: number;
  approval?: BrowserApproval;
}
interface DesktopAuthOptions {
  store: DocStore<DesktopApproval>;
  verifyBrowser: (token: string, providerToken: string, attempt: string) => Promise<VerifiedBrowser | null>;
  refresh: (proof: string, identity: BrowserIdentity, signal: AbortSignal) => Promise<DesktopSession | null>;
  now?: () => number;
}
const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const validSecret = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const validSealed = (value: unknown): value is string => typeof value === "string" &&
  value.length >= 39 && value.length <= 10_960 && /^[A-Za-z0-9_-]+$/.test(value);
const validToken = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 8192;
function response(res: Response, status: number, error: string) { res.status(status).json({ error }); }
function authCode(error: unknown) { return (error as { code?: string } | null)?.code || ""; }
function meta(approval: DesktopApproval) {
  return { ownerKey: approval.approval?.uid ?? "unapproved", expireAt: new Date(approval.expiresAt) };
}

function unsealRefresh(attempt: string, verifier: string, sealed: string) {
  try {
    const bytes = Buffer.from(sealed, "base64url");
    const key = createHash("sha256").update(`cheatmeet:desktop-session:v1:${verifier}`).digest();
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(attempt));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8");
  } catch { return null; }
}

export function desktopFirebaseIdentity(auth: Auth, tokenEndpoint: URL, verifyProvider: DesktopProviderVerifier, fetchImpl = fetch): Pick<DesktopAuthOptions, "verifyBrowser" | "refresh"> {
  async function verify(token: string) {
    try {
      const user = await auth.verifyIdToken(token, true);
      const provider = user.firebase.sign_in_provider;
      if (provider !== "google.com" && provider !== "microsoft.com") return null;
      if (!Number.isSafeInteger(user.auth_time)) return null;
      return { uid: user.uid, authTime: user.auth_time, provider, expiresAt: user.exp * 1000 } as const;
    } catch (error) {
      if (authRejected.has(authCode(error))) return null;
      throw error;
    }
  }
  return {
    async verifyBrowser(token, providerToken, attempt) {
      const claims = await verify(token);
      if (!claims) return null;
      try {
        const account = await auth.getUser(claims.uid);
        const createdAt = Date.parse(account.metadata.creationTime);
        if (account.disabled || !Number.isFinite(createdAt)) return null;
        const linked = account.providerData.find(identity => identity.providerId === claims.provider);
        if (!linked || !await verifyProvider(claims.provider, linked.uid, providerToken, attempt)) return null;
        return { uid: claims.uid, authTime: claims.authTime, provider: claims.provider, createdAt };
      } catch (error) {
        if (authRejected.has(authCode(error))) return null;
        throw error;
      }
    },
    async refresh(proof, identity, signal) {
      // A refresh request can only continue a session Firebase already issued.
      // In particular it cannot create/recreate a UID after account deletion.
      const refreshed = await fetchImpl(tokenEndpoint, {
        method: "POST", redirect: "error", signal,
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: proof }),
      });
      if (refreshed.status === 400 || refreshed.status === 401 || refreshed.status === 403) return null;
      if (!refreshed.ok) throw Error("Firebase session refresh unavailable");
      const { id_token: idToken, refresh_token: refreshToken, user_id: uid } = await refreshed.json();
      if (uid !== identity.uid || !validToken(idToken) || !validToken(refreshToken)) return null;
      const current = await verify(idToken);
      if (!current || current.uid !== identity.uid || current.authTime !== identity.authTime || current.provider !== identity.provider)
        return null;
      return { uid, idToken, refreshToken, expiresAt: current.expiresAt };
    },
  };
}

const providerAudiences = () => ({
  "google.com": firebaseConfig.oAuthClientId || "",
  "microsoft.com": process.env.MICROSOFT_CLIENT_ID?.trim() || "",
});
export function desktopAuthConfigured() {
  return process.env.DESKTOP_AUTH_ENABLED === "true" && !process.env.FIREBASE_AUTH_EMULATOR_HOST &&
    Object.values(providerAudiences()).every(Boolean);
}

function runtimeOptions(): DesktopAuthOptions | null {
  if (!desktopAuthConfigured()) return null;
  const projectId = process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId;
  const name = "cheatmeet-desktop-auth";
  const app = getApps().find(app => app.name === name)
    || initializeApp({ credential: applicationDefault(), projectId }, name);
  const tokenEndpoint = new URL("https://securetoken.googleapis.com/v1/token");
  tokenEndpoint.searchParams.set("key", firebaseConfig.apiKey);
  return {
    ...desktopFirebaseIdentity(getAuth(app), tokenEndpoint, desktopProviderVerifier(providerAudiences())),
    store: firestoreDocStore({
      projectId,
      databaseId: (firebaseConfig as typeof firebaseConfig & { firestoreDatabaseId?: string }).firestoreDatabaseId || "(default)",
      collection: "desktopApprovals",
      fetchImpl: fetch,
      token: () => serviceAccountToken(fetch),
    }),
  };
}

export function createDesktopAuthRouter(options: DesktopAuthOptions | null = runtimeOptions()) {
  const router = express.Router();
  router.use("/desktop", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  function post(path: string, handle: (options: DesktopAuthOptions, req: Request, res: Response) => Promise<void>) {
    router.post(`/desktop/${path}`, express.json({ limit: path === "approve" ? "24kb" : "2kb" }), (req, res) => {
      if (!options) return response(res, 503, unavailable);
      void handle(options, req, res).catch(() => response(res, 503, unavailable));
    });
  }
  post("start", async (options, req, res) => {
    const challenge = req.body?.challenge;
    if (!validSecret(challenge) || Object.keys(req.body).length !== 1) return response(res, 400, invalid);
    const attempt = secret();
    const startedAt = (options.now ?? Date.now)();
    const pending = { challenge, startedAt, expiresAt: startedAt + ATTEMPT_MS };
    const saved = await options.store.mutate(digest(attempt), before => before ? undefined : pending, meta);
    if (saved !== pending) return response(res, 503, unavailable);
    res.json({ attempt });
  });
  post("approve", async (options, req, res) => {
    const token = /^Bearer (\S+)$/.exec(req.header("Authorization") || "")?.[1];
    if (!validToken(token)) return response(res, 401, unauthenticated);
    const { attempt, sealed, providerToken } = req.body ?? {};
    if (!validSecret(attempt) || !validSealed(sealed) || !validToken(providerToken) || Object.keys(req.body).length !== 3)
      return response(res, 400, invalid);
    const identity = await options.verifyBrowser(token, providerToken, attempt);
    if (!identity) return response(res, 401, unauthenticated);
    const code = secret();
    const codeHash = digest(code);
    const now = options.now ?? Date.now;
    const saved = await options.store.mutate(digest(attempt), before => {
      const time = now();
      // Both Firebase timestamps have second resolution. Ties cannot establish order.
      if (!before || before.approval || before.expiresAt <= time || !Number.isFinite(identity.createdAt) ||
          Math.floor(identity.createdAt / 1000) >= Math.floor(before.startedAt / 1000) || !Number.isSafeInteger(identity.authTime) ||
          identity.authTime <= Math.floor(before.startedAt / 1000) || identity.authTime > Math.floor(time / 1000)) return undefined;
      const { uid, authTime, provider } = identity;
      return { ...before, expiresAt: Math.min(before.expiresAt, time + APPROVAL_MS), approval: { uid, authTime, provider, codeHash, sealed } };
    }, meta);
    if (saved?.approval?.codeHash !== codeHash || saved.expiresAt <= now()) return response(res, 401, invalid);
    res.json({ code });
  });
  post("exchange", async (options, req, res) => {
    const { attempt, code, verifier } = req.body ?? {};
    if (!validSecret(attempt) || !validSecret(code) || !validSecret(verifier) || Object.keys(req.body).length !== 3)
      return response(res, 400, invalid);
    const challenge = Buffer.from(digest(verifier));
    const codeHash = Buffer.from(digest(code));
    const usedBy = secret();
    const now = options.now ?? Date.now;
    const accepted = await options.store.mutate(digest(attempt), before => {
      if (!before?.approval || before.approval.usedBy || before.expiresAt <= now()) return undefined;
      if (!timingSafeEqual(Buffer.from(before.challenge), challenge) ||
          !timingSafeEqual(Buffer.from(before.approval.codeHash), codeHash)) return undefined;
      return { ...before, approval: { ...before.approval, usedBy } };
    }, meta);
    const approval = accepted?.approval;
    if (!accepted || approval?.usedBy !== usedBy || accepted.expiresAt <= now())
      return response(res, 401, invalid);
    const proof = unsealRefresh(attempt, verifier, approval.sealed);
    const remaining = accepted.expiresAt - now();
    if (!validToken(proof) || remaining <= 0) return response(res, 401, invalid);
    const session = await options.refresh(proof, { uid: approval.uid, authTime: approval.authTime, provider: approval.provider },
      AbortSignal.timeout(Math.min(remaining, 10_000)));
    if (!session || session.uid !== approval.uid || accepted.expiresAt <= now()) return response(res, 401, invalid);
    res.json({ session });
  });
  // Invalid request bodies can contain credentials. Never send parser details.
  router.use("/desktop", (_error: unknown, _req: Request, res: Response, _next: express.NextFunction) => response(res, 400, invalid));
  return router;
}
