import { createRemoteJWKSet, customFetch, decodeJwt, errors, jwtVerify } from "jose";

export type DesktopProvider = "google.com" | "microsoft.com";
export type DesktopProviderVerifier = (provider: DesktopProvider, subject: string, token: string, attempt: string) => Promise<boolean>;

const microsoftOrigin = "https://login.microsoftonline.com";
const tenantIssuer = `${microsoftOrigin}/{tenantid}/v2.0`;
const personalTenant = "9188040d-6c67-4c5b-b112-36a304b66dad";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const microsoftSubject = (tenant: string, oid: string, linked: string) => oid === linked ||
  // Firebase strips the zero padding from personal Microsoft object IDs.
  (tenant === personalTenant && /^00000000-0000-0000-/.test(oid) && oid.slice(19).replace("-", "") === linked);

/** Check the provider's signed nonce and linked subject, not a browser assertion of recency. */
export function desktopProviderVerifier(audiences: Record<DesktopProvider, string>, fetchImpl = fetch): DesktopProviderVerifier {
  const jwks = { [customFetch]: fetchImpl };
  const google = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"), jwks);
  const microsoft = createRemoteJWKSet(new URL(`${microsoftOrigin}/common/discovery/v2.0/keys`), jwks);
  return async (provider, subject, token, attempt) => {
    const audience = audiences[provider];
    if (!audience || !subject) return false;
    const options = { audience, algorithms: ["RS256"], requiredClaims: ["exp", "iat", "sub", "nonce"], maxTokenAge: "5m", clockTolerance: 10 };
    try {
      if (provider === "google.com") {
        const { payload } = await jwtVerify(token, google, { ...options, issuer: ["https://accounts.google.com", "accounts.google.com"] });
        return payload.aud === audience && payload.nonce === attempt && payload.sub === subject;
      }
      // The unverified tenant only selects a fixed issuer string, never a URL to fetch.
      const { tid } = decodeJwt(token);
      if (typeof tid !== "string" || !uuid.test(tid)) return false;
      const issuer = tenantIssuer.replace("{tenantid}", tid);
      const { payload } = await jwtVerify(token, async (header, jws) => {
        const key = await microsoft(header, jws);
        const matches = microsoft.jwks()?.keys.filter(candidate => header.kid && candidate.kid === header.kid);
        const match = matches?.length === 1 ? matches[0] : null;
        const keyIssuer = match && "issuer" in match ? match.issuer : undefined;
        if (keyIssuer !== issuer && keyIssuer !== tenantIssuer) throw new errors.JWKSNoMatchingKey();
        return key;
      }, { ...options, issuer });
      return payload.aud === audience && payload.nonce === attempt && typeof payload.oid === "string" &&
        uuid.test(payload.oid) && microsoftSubject(tid, payload.oid, subject);
    } catch (error) {
      if (error instanceof errors.JWKSTimeout || !(error instanceof errors.JOSEError)) throw error;
      return false;
    }
  };
}
