import { Download } from "lucide-react";
import { Link } from "react-router-dom";
import { Brand, Notice } from "../components/UI";
import { desktopDownloadRelease } from "../lib/desktop";

type Props = { release?: ReturnType<typeof desktopDownloadRelease> };

export default function DesktopDownloadPage({ release = desktopDownloadRelease() }: Props) {
  return (
    <main className="page desktop-download-page">
      <div className="settings-stack">
        <Brand />
        <header>
          <h1>CheatMeet für Mac und Windows</h1>
          {release && <p className="muted">Version {release.version}</p>}
        </header>
        {release ? (
          <>
            {release.preview && <Notice kind="info">
              Entwicklervorschau. Der Windows-Installer ist nicht signiert. Die Mac-App ist signiert, aber nicht von Apple notarisiert. Je nach Geräteeinstellungen kann die Installation eine Warnung anzeigen oder blockiert werden.
            </Notice>}
            <div className="connection-provider-grid">
              <section className="panel" aria-labelledby="download-mac">
                <h2 id="download-mac">macOS</h2>
                <p className="muted">Apple Silicon · macOS 14.2 oder neuer</p>
                <a href={release.mac} className="btn btn-primary">
                  <Download size={16} aria-hidden="true" /> Für macOS herunterladen
                </a>
              </section>
              <section className="panel" aria-labelledby="download-windows">
                <h2 id="download-windows">Windows</h2>
                <p className="muted">Windows 11 · x64</p>
                <a href={release.windows} className="btn btn-primary">
                  <Download size={16} aria-hidden="true" /> Für Windows herunterladen
                </a>
              </section>
            </div>
            <p className="muted">
              Melde dich nach der Installation einmalig mit deinem bestehenden CheatMeet-Konto an.
              Sobald die Audioberechtigungen erteilt sind, startest du die Transkription in CheatMeet
              ohne Bildschirmauswahl. Wenn eine Einwilligung nötig ist, wartet CheatMeet auf deine Bestätigung.
            </p>
          </>
        ) : (
          <Notice kind="info">Die Desktop-App ist noch nicht zum Download verfügbar.</Notice>
        )}
        <div><Link to="/" className="btn">Im Browser verwenden</Link></div>
      </div>
    </main>
  );
}
