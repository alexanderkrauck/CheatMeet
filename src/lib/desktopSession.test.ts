import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { restoreDesktopSession } from "./desktopSession";

const sdk = vi.hoisted(() => ({
  user: { uid: "fixture-workspace", toJSON: () => ({ uid: "fixture-workspace" }) },
  auth: { currentUser: null, app: { name: "[DEFAULT]", options: { apiKey: "demo-key" } }, emulatorConfig: null },
  initializeApp: vi.fn((options: unknown, name: string) => ({ options, name })),
  reload: vi.fn(),
  update: vi.fn(),
  deleteApp: vi.fn(),
  beforeChange: vi.fn(() => () => {}),
  persist: vi.fn(),
  reloadPage: vi.fn(),
}));
vi.mock("firebase/app", () => ({
  initializeApp: sdk.initializeApp, deleteApp: sdk.deleteApp,
}));
vi.mock("firebase/auth", () => ({
  connectAuthEmulator: vi.fn(),
  initializeAuth: () => ({ currentUser: sdk.user, authStateReady: async () => {} }),
  reload: sdk.reload, updateCurrentUser: sdk.update, beforeAuthStateChanged: sdk.beforeChange,
}));
vi.mock("./firebase", () => ({ auth: sdk.auth }));

const session = () => ({ uid: sdk.user.uid, idToken: "fixture-id", refreshToken: "fixture-refresh", expiresAt: Date.now() + 60_000 });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("window", {
    localStorage: { getItem: () => null, setItem: sdk.persist },
    location: { href: "https://fixture.example/", reload: sdk.reloadPage },
  });
});
afterEach(() => vi.unstubAllGlobals());

it("does not set Firebase state if the initiating login goes away during account verification", async () => {
  const attempt = new AbortController();
  sdk.reload.mockImplementationOnce(async () => { attempt.abort(); });
  await expect(restoreDesktopSession(session(), attempt.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(sdk.update).not.toHaveBeenCalled();
  expect(sdk.persist).not.toHaveBeenCalled();
  expect(sdk.deleteApp).toHaveBeenCalledOnce();
});

it("finishes async SDK work before committing and reloading the signed-in document", async () => {
  await restoreDesktopSession(session(), new AbortController().signal);
  expect(sdk.update).not.toHaveBeenCalled();
  expect(sdk.persist).toHaveBeenCalledExactlyOnceWith("firebase:authUser:demo-key:[DEFAULT]", JSON.stringify(sdk.user.toJSON()));
  expect(sdk.deleteApp).toHaveBeenCalledBefore(sdk.persist);
  expect(sdk.persist).toHaveBeenCalledBefore(sdk.reloadPage);
  expect(sdk.deleteApp).toHaveBeenCalledOnce();
});

it("does not commit a session when the initiating login is cancelled during final SDK teardown", async () => {
  const attempt = new AbortController();
  sdk.deleteApp.mockImplementationOnce(async () => { attempt.abort(); });
  await expect(restoreDesktopSession(session(), attempt.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(sdk.update).not.toHaveBeenCalled();
  expect(sdk.persist).not.toHaveBeenCalled();
  expect(sdk.reloadPage).not.toHaveBeenCalled();
});

it("gives each attempt its own temporary Firebase app, even if a cancelled one is still finishing", async () => {
  const old = new AbortController();
  let finish!: () => void;
  sdk.reload.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const previous = restoreDesktopSession(session(), old.signal);
  const previousRejected = expect(previous).rejects.toMatchObject({ name: "AbortError" });
  await Promise.resolve();
  expect(finish).toBeTypeOf("function");
  old.abort();
  try {
    await restoreDesktopSession(session(), new AbortController().signal);
    expect(new Set(sdk.initializeApp.mock.calls.map(([, name]) => name)).size).toBe(2);
    expect(sdk.persist).toHaveBeenCalledOnce();
  } finally {
    finish();
    await previousRejected;
  }
  expect(sdk.persist).toHaveBeenCalledOnce();
  expect(sdk.deleteApp).toHaveBeenCalledTimes(2);
});
