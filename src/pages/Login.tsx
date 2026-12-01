import { useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  ArrowRight,
  Check,
  Mic,
  BrainCircuit,
  FileText,
  Loader2,
} from "lucide-react";
import { signInGoogle, errorMessage } from "../lib/session";
import { signInMicrosoft } from "../lib/microsoftIdentity";
import { Brand, Notice } from "../components/UI";
import { desktopBridge, desktopDownloadRelease } from "../lib/desktop";
import { restoreDesktopSession } from "../lib/desktopSession";
export default function Login({ notice = "" }: { notice?: string }) {
  const [loading, setLoading] = useState(false);
  const [waitingForBrowser, setWaitingForBrowser] = useState(false);
  const [error, setError] = useState("");
  const desktop = desktopBridge();
  const { key: locationKey } = useLocation();
  const pendingDesktopLogin = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (!desktop?.signIn) return;
    const cancel = () => {
      const active = pendingDesktopLogin.current;
      if (!active) return;
      pendingDesktopLogin.current = null;
      active.abort();
      setWaitingForBrowser(false);
      setLoading(false);
    };
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    navigation?.addEventListener("navigate", cancel);
    window.addEventListener("pagehide", cancel);
    return () => {
      navigation?.removeEventListener("navigate", cancel);
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, [desktop, locationKey]);
  async function login(microsoft = false) {
    if (pendingDesktopLogin.current) return;
    const attempt = desktop?.signIn ? new AbortController() : null;
    pendingDesktopLogin.current = attempt;
    setLoading(true);
    setError("");
    try {
      if (attempt && desktop?.signIn) {
        setWaitingForBrowser(true);
        const { session, error } = await desktop.signIn();
        attempt.signal.throwIfAborted();
        setWaitingForBrowser(false);
        if (!session) throw Error(error || "Die Desktop-Anmeldung konnte nicht abgeschlossen werden.");
        await restoreDesktopSession(session, attempt.signal);
      } else if (microsoft) await signInMicrosoft();
      else await signInGoogle();
    } catch (e) {
      if (!attempt || pendingDesktopLogin.current === attempt) setError(errorMessage(e));
    } finally {
      if (!attempt || pendingDesktopLogin.current === attempt) {
        pendingDesktopLogin.current = null;
        setWaitingForBrowser(false);
        setLoading(false);
      }
    }
  }
  return (
    <div className="login-page">
      <div className="login-story">
        <Brand />
        <div className="story-content">
          <span className="eyebrow">EFFIZIENTE MEETINGS. WENIGER NOTIZEN.</span>
          <h1>
            Gespräche erfassen.
            <br />
            Alles im <em>Fokus.</em>
          </h1>
          <p>
            Lass die KI mitschreiben. Zeichne deine Meetings auf und erhalte
            strukturierte Zusammenfassungen und Aufgaben.
          </p>
          <div className="story-flow">
            <span>
              <Mic /> Aufzeichnen
            </span>
            <i />
            <span>
              <BrainCircuit /> Transkribieren
            </span>
            <i />
            <span>
              <FileText /> Zusammenfassen
            </span>
          </div>
        </div>
        <span className="story-foot">
          VOM ERSTEN WORT BIS ZUM FERTIGEN PROTOKOLL.
        </span>
      </div>
      <div className="login-form">
        <div className="login-card">
          <span className="eyebrow">DEIN ARBEITSBEREICH</span>
          <h2>
            Gut dokumentiert.
            <br />
            Einfach weiterarbeiten.
          </h2>
          <p className="muted">
            {desktop?.signIn
              ? "Verbinde deinen bestehenden CheatMeet-Arbeitsbereich einmalig im Browser. Danach kannst du direkt in der App aufnehmen."
              : "Melde dich mit Google oder Microsoft an. Den Speicherort und die Kalenderfreigabe wählst du danach separat in der Einrichtung."}
          </p>
          <button
            className="btn btn-primary login-button"
            onClick={() => void login()}
            disabled={loading}
          >
            {loading ? (
              <Loader2 className="spin" />
            ) : (
              <span aria-hidden="true">{desktop?.signIn ? "↗" : "G"}</span>
            )}
            {desktop?.signIn ? waitingForBrowser ? "Bestätige im Browser …" : "Im Browser anmelden" : "Mit Google anmelden"}
            <ArrowRight size={18} />
          </button>
          {desktop?.signIn ? waitingForBrowser && (
            <button type="button" className="btn" onClick={() => void desktop.cancelSignIn?.().catch(() => {})}>Abbrechen</button>
          ) : (
            <button className="btn btn-primary login-button" disabled={loading} onClick={() => void login(true)}>
              {loading ? <Loader2 className="spin" /> : <span aria-hidden="true">M</span>}
              Mit Microsoft anmelden
              <ArrowRight size={18} />
            </button>
          )}
          {(error || notice) && <Notice>{error || notice}</Notice>}
          <div className="login-benefits">
            <p>
              <Check /> Audio und Transkripte an einem Ort
            </p>
            <p>
              <Check /> KI-Berichte zum Prüfen und Bearbeiten
            </p>
            <p>
              <Check /> Speicherort in Google Drive oder OneDrive wählen
            </p>
          </div>
          <p className="small muted">
            Aufnahmen erst nach Zustimmung aller Beteiligten starten. AssemblyAI
            erstellt das Transkript; Google Gemini analysiert den Text.
            KI-Ergebnisse bitte vor der Weitergabe prüfen.
          </p>
          {!desktop && desktopDownloadRelease() && (
            <Link to="/download" className="btn">Desktop-App für Mac und Windows</Link>
          )}
        </div>
        <span className="login-bottom">Für effiziente Teams gemacht.</span>
      </div>
    </div>
  );
}
