import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { GoogleAuthProvider, OAuthProvider, reauthenticateWithPopup } from "firebase/auth";
import { Brand, Notice } from "../components/UI";
import { desktopApprovalRequest, desktopBridge } from "../lib/desktop";
import { auth } from "../lib/firebase";

const failed = "Die Desktop-Anmeldung wurde nicht bestätigt. Starte sie in CheatMeet erneut.";
const providers = { "google.com": "Google", "microsoft.com": "Microsoft" } as const;

async function sealSession(key: string, attempt: string, refreshToken: string) {
  const encoded = new TextEncoder();
  const bytes = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
  const envelopeKey = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoded.encode(attempt) }, envelopeKey, encoded.encode(refreshToken)));
  return btoa(String.fromCharCode(...iv, ...sealed)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Only an explicit approval in the external browser may connect the installed app. */
export default function DesktopApprovalPage({ signedIn }: { signedIn: boolean }) {
  const { search, hash } = useLocation();
  const request = window.top === window.self && !desktopBridge() ? desktopApprovalRequest(search, hash) : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function approve(providerId: keyof typeof providers) {
    const user = auth.currentUser;
    if (!request || !user || busy) return;
    setBusy(true);
    setError("");
    try {
      const provider = providerId === "google.com" ? new GoogleAuthProvider() : new OAuthProvider(providerId);
      provider.setCustomParameters({ prompt: "select_account", nonce: request.attempt });
      const verified = await reauthenticateWithPopup(user, provider);
      const credential = providerId === "google.com" ? GoogleAuthProvider.credentialFromResult(verified) : OAuthProvider.credentialFromResult(verified);
      const providerToken = credential?.idToken;
      const token = await verified.user.getIdToken();
      if (auth.currentUser !== user || verified.user.uid !== user.uid || !verified.user.refreshToken || !providerToken) throw Error(failed);
      const sealed = await sealSession(request.key, request.attempt, verified.user.refreshToken);
      if (auth.currentUser !== user) throw Error(failed);
      const response = await fetch("/api/desktop/approve", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ attempt: request.attempt, sealed, providerToken }),
      });
      if (response.status === 503) throw Error("Die Desktop-Anmeldung ist gerade nicht verfügbar. Bitte versuche es später erneut.");
      const { code } = await response.json();
      if (!response.ok || auth.currentUser !== user || typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code))
        throw Error(failed);
      window.location.replace(`${request.callback}&code=${encodeURIComponent(code)}`);
    } catch (cause) {
      setError(cause instanceof Error && cause.message.startsWith("Die Desktop-Anmeldung") ? cause.message : failed);
      setBusy(false);
    }
  }

  const user = signedIn ? auth.currentUser : null;
  const linked = (Object.keys(providers) as (keyof typeof providers)[])
    .filter(id => user?.providerData.some(provider => provider.providerId === id));
  return <div className="login-page connect-page"><div className="login-form"><div className="login-card">
    <Brand />
    <h1>CheatMeet Desktop verbinden</h1>
    {request && user ? <>
      <p>Du verwendest <strong>{user.email || user.displayName || "dein angemeldetes CheatMeet-Konto"}</strong>.</p>
      <p className="muted">Bestätige die Verbindung mit demselben Konto bei Google oder Microsoft. Tu das nur, wenn du die Anmeldung gerade in der installierten CheatMeet-App gestartet hast.</p>
      {!linked.length && <Notice>Dieses Konto hat keine verknüpfte Google- oder Microsoft-Anmeldung.</Notice>}
      <div className="actions">
        {linked.map(id => <button key={id} type="button" className="btn btn-primary" disabled={busy} onClick={() => void approve(id)}>{busy ? "Wird bestätigt …" : `Mit ${providers[id]} bestätigen`}</button>)}
        <button type="button" className="btn" disabled={busy} onClick={() => window.location.replace(`${request.callback}&cancel=1`)}>Abbrechen</button>
      </div>
    </> : request ? <>
      <Notice>Melde dich zuerst mit deinem bestehenden Konto in CheatMeet an. Kehre dann zur installierten App zurück und starte die Anmeldung neu.</Notice>
      <Link className="btn" to="/">CheatMeet im Browser öffnen</Link>
    </> : <><Notice>Starte die Anmeldung zuerst in der installierten CheatMeet-App.</Notice><Link className="btn" to="/">Zurück zu CheatMeet</Link></>}
    {error && <Notice>{error}</Notice>}
  </div></div></div>;
}
