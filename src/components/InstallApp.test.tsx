import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import * as desktop from "../lib/desktop";
const install = vi.hoisted(() => ({ update: null as { state: string } | null }));
vi.mock("../lib/install", () => ({
  installState: () => ({ prompt: {}, update: install.update, ios: false }),
  subscribeInstall: () => () => {},
  applyUpdate: vi.fn(),
  canApplyUpdate: () => true,
  runInstall: vi.fn(),
}));
vi.mock("../lib/capture", () => ({ captureSnapshot: () => null, subscribeCapture: () => () => {} }));
vi.mock("../lib/pipeline", () => ({ activeJobs: () => [], subscribeJobs: () => () => {} }));
import InstallApp from "./InstallApp";

const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
const renderBanner = (path = "/dashboard", signedIn = true) => renderToStaticMarkup(
  <MemoryRouter initialEntries={[path]}><InstallApp signedIn={signedIn} /></MemoryRouter>,
);

beforeEach(() => {
  const release = desktop.desktopDownloadRelease("1.2.3-preview.1");
  vi.spyOn(desktop, "desktopDownloadRelease").mockReturnValue(release);
});

afterEach(() => {
  install.update = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("never interrupts setup, recording or assistant consent after sign-in", () => {
  for (const path of ["/setup", "/record?new=1", "/connect?request=demo"]) {
    expect(renderToStaticMarkup(<MemoryRouter initialEntries={[path]}><InstallApp signedIn /></MemoryRouter>)).toBe("");
  }
});
it("keeps installation UI off signed-out login and assistant consent without hiding it after sign-in", () => {
  for (const path of ["/", "/connect?request=demo"]) {
    expect(
      renderToStaticMarkup(
        <MemoryRouter initialEntries={[path]}>
          <InstallApp signedIn={false} />
        </MemoryRouter>,
      ),
    ).toBe("");
  }
  expect(
    renderToStaticMarkup(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <InstallApp signedIn={true} />
      </MemoryRouter>,
    ),
  ).toContain("App installieren oder aktualisieren");
});

it.each([mac, windows])("recommends the published installers instead of installing the web app (%s)", (userAgent) => {
  vi.stubGlobal("navigator", { userAgent, maxTouchPoints: 0 });
  const html = renderBanner();
  expect(html).toContain('href="/download"');
  expect(html).toContain("Mikrofon und Systemton");
  expect(html).toContain("ohne Bildschirmauswahl");
  expect(html).toContain("Entwicklervorschau");
  expect(html).not.toContain("Für schnellen Zugriff und den Offline-Start installieren.");
});

it("keeps the desktop recommendation on the signed-in overview, not in other tasks", () => {
  vi.stubGlobal("navigator", { userAgent: mac, maxTouchPoints: 0 });
  expect(renderBanner("/dashboard", false)).toBe("");
  for (const path of ["/dashboard?q=planning", "/calendar", "/setup", "/record?new=1"]) {
    expect(renderBanner(path)).not.toContain('href="/download"');
  }
});

it.each([["Mozilla/5.0 (Linux; Android 15)", 5], [mac, 5], ["Mozilla/5.0 (X11; Linux x86_64)", 0]])(
  "keeps the web app option without recommending desktop installers on %s (%d touch points)",
  (userAgent, maxTouchPoints) => {
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
    const html = renderBanner();
    expect(html).not.toContain('href="/download"');
    expect(html).toContain("Für schnellen Zugriff und den Offline-Start installieren.");
  },
);

it("keeps the web app option when there is no published desktop release", () => {
  vi.stubGlobal("navigator", { userAgent: mac, maxTouchPoints: 0 });
  vi.mocked(desktop.desktopDownloadRelease).mockReturnValue(null);
  const html = renderBanner();
  expect(html).not.toContain('href="/download"');
  expect(html).toContain("Für schnellen Zugriff und den Offline-Start installieren.");
});

it("suppresses install promotions inside the native app but keeps update notices", () => {
  vi.stubGlobal("navigator", { userAgent: mac, maxTouchPoints: 0 });
  vi.stubGlobal("window", { cheatmeetDesktop: { platform: "darwin", systemAudio: true } });
  expect(renderBanner()).toBe("");
  install.update = { state: "installed" };
  expect(renderBanner()).toContain("Neue Version verfügbar.");
});

it("honors a previous dismissal without replacing it with a web install prompt or hiding updates", () => {
  vi.stubGlobal("navigator", { userAgent: mac, maxTouchPoints: 0 });
  vi.stubGlobal("window", { localStorage: { getItem: () => "1" } });
  expect(renderBanner()).toBe("");
  install.update = { state: "installed" };
  expect(renderBanner()).toContain("Neue Version verfügbar.");
});

it("prioritizes an update over the desktop recommendation", () => {
  vi.stubGlobal("navigator", { userAgent: mac, maxTouchPoints: 0 });
  install.update = { state: "installed" };
  const html = renderBanner();
  expect(html).toContain("Neue Version verfügbar.");
  expect(html).not.toContain('href="/download"');
});
