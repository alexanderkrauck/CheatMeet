import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it } from "vitest";
import { desktopDownloadRelease } from "../lib/desktop";
import DesktopDownloadPage from "./DesktopDownloadPage";

const renderPage = (version?: string) => renderToStaticMarkup(
  <MemoryRouter>
    <DesktopDownloadPage release={desktopDownloadRelease(version)} />
  </MemoryRouter>,
);

it("offers both installer files under the same versioned release", () => {
  const html = renderPage("1.2.3");
  const release = "https://github.com/alexanderkrauck/CheatMeet/releases/download/desktop-v1.2.3";
  expect(html).toContain(`href="${release}/CheatMeet-1.2.3-arm64.dmg"`);
  expect(html).toContain(`href="${release}/CheatMeet-1.2.3-x64.exe"`);
  expect(html).toContain("Apple Silicon");
  expect(html).toContain("Windows 11");
  expect(html).not.toContain("Entwicklervorschau");
});

it("links the exact preview installers and discloses both platform warnings", () => {
  const html = renderPage("0.1.0-preview.3");
  const release = "https://github.com/alexanderkrauck/CheatMeet/releases/download/desktop-v0.1.0-preview.3";
  expect(html).toContain(`href="${release}/CheatMeet-0.1.0-preview.3-arm64.dmg"`);
  expect(html).toContain(`href="${release}/CheatMeet-0.1.0-preview.3-x64.exe"`);
  expect(html).toContain("Entwicklervorschau");
  expect(html).toContain("Der Windows-Installer ist nicht signiert");
  expect(html).toContain("Die Mac-App ist signiert, aber nicht von Apple notarisiert");
});

it.each(["", "0.1.0-preview.03", "0.1.0-beta.3"])("keeps installer links off for release setting %j", (version) => {
  const html = renderPage(version);
  expect(html).not.toMatch(/href="[^"]+\.(dmg|exe)"/);
  expect(html).toContain("noch nicht zum Download verfügbar");
  expect(html).toContain("Im Browser verwenden");
});
