import { expect, it } from "vitest";
import { desktopApprovalRequest, desktopDownloadRelease } from "./desktop";

it.each(["01.2.3", "1.02.3", "1.2.03"])("keeps both downloads off for a zero-padded version (%s)", version => {
  expect(desktopDownloadRelease(version)).toBeNull();
});

it("uses a canonical stable release version unchanged", () => {
  expect(desktopDownloadRelease("0.10.0")?.version).toBe("0.10.0");
});

const state = "s".repeat(43);
const attempt = "a".repeat(43);
const fragment = `#key=${"a".repeat(43)}`;
it("builds a callback only for the requesting loopback port", () => {
  const approval = desktopApprovalRequest(`?port=52123&state=${state}&attempt=${attempt}`, fragment);
  expect(approval?.attempt).toBe(attempt);
  expect(approval?.key).toBe("a".repeat(43));
  expect(approval?.callback).toBe(`http://127.0.0.1:52123/desktop-auth?state=${state}`);
});
it.each(["80", "65536", "-52123", "52123&port=52124", "52123&returnTo=https://other.invalid"])("rejects unexpected callback parameters (%s)", port => {
  expect(desktopApprovalRequest(`?port=${port}&state=${state}&attempt=${attempt}`, fragment)).toBeNull();
});
it("does not approve when the session encryption key is missing", () => {
  expect(desktopApprovalRequest(`?port=52123&state=${state}&attempt=${attempt}`, "")).toBeNull();
});
