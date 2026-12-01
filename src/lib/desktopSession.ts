import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, initializeAuth, reload } from "firebase/auth";
import type { DesktopSession } from "../../shared/desktopSession";
import { auth } from "./firebase";

const userStorageKey = (app: FirebaseApp) => `firebase:authUser:${app.options.apiKey}:${app.name}`;

/** Load the existing session with the SDK's normal persistent-user parser, not another sign-in. */
export async function restoreDesktopSession(session: DesktopSession, signal: AbortSignal) {
  signal.throwIfAborted();
  if (auth.currentUser || session.expiresAt <= Date.now()) throw Error("Starte die Desktop-Anmeldung erneut.");
  const location = window.location.href;
  const app = initializeApp(auth.app.options, `cheatmeet-desktop-session-${crypto.randomUUID()}`);
  // Each attempt verifies the SDK's serialized user in its own in-memory app.
  const userKey = userStorageKey(app);
  let serialized: string;
  let value: unknown = {
    uid: session.uid, emailVerified: false, isAnonymous: false,
    stsTokenManager: { accessToken: session.idToken, refreshToken: session.refreshToken, expirationTime: session.expiresAt },
  };
  class HandoffPersistence {
    static readonly type = "NONE" as const;
    readonly type = "NONE" as const;
    async _isAvailable() { return true; }
    async _get(key: string) { return key === userKey ? value : null; }
    async _set(key: string, next: unknown) { if (key === userKey) value = next; }
    async _remove(key: string) { if (key === userKey) value = null; }
    _addListener() {}
    _removeListener() {}
  }
  try {
    const incoming = initializeAuth(app, { persistence: HandoffPersistence });
    const emulator = auth.emulatorConfig;
    if (emulator) connectAuthEmulator(incoming, `${emulator.protocol}://${emulator.host}${emulator.port ? `:${emulator.port}` : ""}`, { disableWarnings: true });
    await incoming.authStateReady();
    signal.throwIfAborted();
    const user = incoming.currentUser;
    if (user?.uid !== session.uid) throw Error("Der bestehende CheatMeet-Arbeitsbereich wurde nicht gefunden.");
    // The SDK can retain a cached user through a network error on initialization.
    // Until the adopted account has been confirmed, fail closed instead.
    await reload(user);
    if (incoming.currentUser !== user) throw Error("Das Konto hat sich während der Anmeldung geändert.");
    serialized = JSON.stringify(user.toJSON());
  } finally {
    value = null;
    await deleteApp(app);
  }

  // Nothing after the final check can yield before the durable commit. The
  // current document stays signed out; Firebase on reload adopts the verified
  // browser-local record through its normal persistence initialization.
  signal.throwIfAborted();
  if (window.location.href !== location) throw new DOMException("Anmeldung abgebrochen.", "AbortError");
  const key = userStorageKey(auth.app);
  if (auth.currentUser || window.localStorage.getItem(key) !== null || session.expiresAt <= Date.now())
    throw Error("Starte die Desktop-Anmeldung erneut.");
  try { window.localStorage.setItem(key, serialized); }
  catch { throw Error("CheatMeet konnte die Anmeldung nicht auf diesem Gerät speichern."); }
  window.location.reload();
}
