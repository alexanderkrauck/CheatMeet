import type { DesktopSession } from "../../shared/desktopSession";

// Set only after both exact assets are published and desktop sign-in works.
const publishedDesktopVersion = "0.1.0-preview.3";

export function desktopDownloadRelease(version = publishedDesktopVersion) {
  if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-preview\.[1-9]\d*)?$/.test(version)) return null;
  const assets = `https://github.com/alexanderkrauck/CheatMeet/releases/download/desktop-v${version}`;
  return {
    version,
    preview: version.includes("-preview."),
    mac: `${assets}/CheatMeet-${version}-arm64.dmg`,
    windows: `${assets}/CheatMeet-${version}-x64.exe`,
  };
}

/** Never expose device handles or Google/Microsoft credentials via the shell. */
interface DesktopBridge {
  readonly systemAudio: boolean;
  readonly platform: "darwin" | "win32";
  signIn?: () => Promise<{ session?: DesktopSession; error?: string }>;
  cancelSignIn?: () => Promise<void>;
  openSettings?: () => Promise<boolean>;
}

declare global {
  interface Window {
    readonly cheatmeetDesktop?: DesktopBridge;
  }
}

export function desktopSystemAudio(): boolean {
  return desktopBridge()?.systemAudio === true;
}

export function desktopBridge() {
  return typeof window === "undefined" ? undefined : window.cheatmeetDesktop;
}

/** No callback host or path comes from a browser parameter. */
export function desktopApprovalRequest(search: string, hash: string) {
  const params = new URLSearchParams(search);
  const fragment = new URLSearchParams(hash.slice(1));
  const port = params.get("port");
  const state = params.get("state");
  const attempt = params.get("attempt");
  const key = fragment.get("key");
  const opaque = /^[A-Za-z0-9_-]{43}$/;
  if (params.size !== 3 || !port || !/^[1-9]\d{3,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535 ||
      !state || !opaque.test(state) || !attempt || !opaque.test(attempt) ||
      fragment.size !== 1 || !key || !opaque.test(key)) return null;
  return { attempt, key, callback: `http://127.0.0.1:${port}/desktop-auth?state=${state}` };
}

export async function openDesktopSettings() {
  if (!await desktopBridge()?.openSettings?.())
    throw Error("Der Browser konnte nicht geöffnet werden. Öffne CheatMeet im Browser und wechsle zu den Einstellungen.");
}

/** The calling action must not continue as though the user already granted access. */
export async function continueConnectionInBrowser(): Promise<never> {
  await openDesktopSettings();
  throw Error("Schließe die Einrichtung im Browser mit demselben CheatMeet-Konto ab. Kehre dann zur App zurück und versuche es erneut.");
}
