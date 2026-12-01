import { useState, useSyncExternalStore } from "react";
import { Link, useLocation } from "react-router-dom";
import { Download, RefreshCw, X } from "lucide-react";
import { desktopBridge, desktopDownloadRelease } from "../lib/desktop";
import {
  applyUpdate,
  canApplyUpdate,
  installState,
  runInstall,
  subscribeInstall,
} from "../lib/install";
import { captureSnapshot, subscribeCapture } from "../lib/capture";
import { activeJobs, subscribeJobs } from "../lib/pipeline";

const DESKTOP_DISMISSED = "cheatmeet:desktop-recommendation-dismissed";

function desktopBrowser() {
  if (typeof navigator === "undefined") return false;
  const { userAgent, maxTouchPoints } = navigator;
  // iPad Safari can use a Mac user agent; exact OS and chip requirements are on /download.
  return /Windows NT/.test(userAgent) || (/Macintosh/.test(userAgent) && !(maxTouchPoints > 1));
}

/**
 * Mounted once after sign-in. On small login/consent screens a fixed nudge
 * covered the Microsoft choice; both actions remain available in settings.
 */
export default function InstallApp({
  signedIn = false,
}: { signedIn?: boolean } = {}) {
  const { prompt, update, ios } = useSyncExternalStore(
    subscribeInstall,
    installState,
    installState,
  );
  const [dismissed, setDismissed] = useState(false);
  const [desktopDismissed, setDesktopDismissed] = useState(() => {
    try { return window.localStorage.getItem(DESKTOP_DISMISSED) === "1"; }
    catch { return false; }
  });
  const location = useLocation();
  useSyncExternalStore(subscribeCapture, captureSnapshot, captureSnapshot);
  useSyncExternalStore(subscribeJobs, activeJobs, activeJobs);
  const updateBlocked = Boolean(update && !canApplyUpdate());

  // The capture screen owns its bottom edge, exactly as JobProgress respects.
  if (
    !signedIn ||
    location.pathname === "/setup" ||
    location.pathname === "/connect" ||
    location.pathname.startsWith("/record")
  )
    return null;

  const nativeApp = desktopBridge();
  // Prefer one install suggestion. Web-app installation stays in settings,
  // and a waiting web-app update still takes precedence over either install.
  const release = !update && !nativeApp && desktopBrowser() ? desktopDownloadRelease() : null;
  if (release) {
    if (desktopDismissed || location.pathname !== "/dashboard" || new URLSearchParams(location.search).get("q")?.trim())
      return null;
    return (
      <aside className="install-banner install-banner-desktop no-print" aria-label="Desktop-App empfohlen">
        <p>
          <strong>Für Aufnahmen empfehlen wir die Desktop-App.</strong>
          Nach der Einrichtung kannst du Mikrofon und Systemton ohne Bildschirmauswahl aufnehmen.
          {release.preview && <small className="muted">Entwicklervorschau für kompatible Macs und Windows-PCs</small>}
        </p>
        <div className="actions">
          <Link className="btn btn-primary" to="/download">
            <Download size={16} aria-hidden="true" /> Desktop-App herunterladen
          </Link>
          <button type="button" className="btn btn-ghost" aria-label="Desktop-Empfehlung ausblenden" onClick={() => {
            setDesktopDismissed(true);
            try { window.localStorage.setItem(DESKTOP_DISMISSED, "1"); }
            catch { /* Still hidden in this workspace if browser storage is blocked. */ }
          }}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </aside>
    );
  }

  if (dismissed || (!update && (nativeApp || (!prompt && !ios)))) return null;
  return (
    <aside
      className="install-banner no-print"
      aria-label="App installieren oder aktualisieren"
    >
      <p>
        {update ? (
          <>
            <strong>Neue Version verfügbar.</strong>{" "}
            {updateBlocked ? "Nach der laufenden Aufnahme oder dem Upload aktualisieren." : "Mit einem Neuladen bist du auf dem neuesten Stand."}
          </>
        ) : (
          <>
            <strong>CheatMeet als App.</strong>{" "}
            {ios
              ? "In Safari: Teilen → Zum Home-Bildschirm."
              : "Für schnellen Zugriff und den Offline-Start installieren."}
          </>
        )}
      </p>
      <div className="actions">
        {update ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={applyUpdate}
            disabled={updateBlocked}
          >
            <RefreshCw size={16} /> Aktualisieren
          </button>
        ) : prompt ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runInstall()}
          >
            <Download size={16} /> Installieren
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => setDismissed(true)}
          aria-label="Hinweis schließen"
        >
          <X size={18} />
        </button>
      </div>
    </aside>
  );
}
