import {
  microsoftApi,
  microsoftRequest,
  microsoftOwner,
  microsoftRetryAfter,
} from "./microsoft";
import type { MicrosoftHome } from "../../shared/storage";
import type { ReportData } from "../types";
const archiveConflict = () => new Error(
  "Die OneDrive-Dateiversion ist neu oder unbekannt. Bitte zuerst aus OneDrive wiederherstellen und die Änderungen prüfen; die vorhandene Datei wurde nicht überschrieben.",
);

/** The cache is shared across tabs; the save must retain its own baseline. */
export async function readOneDriveArchiveRevision(report: Pick<ReportData, "id" | "home"> & { archiveBaseSyncedAt?: string }): Promise<string> {
  const { check } = microsoftOwner();
  const home = report.home;
  const baseline = report.archiveBaseSyncedAt || home?.syncedAt;
  if (!home?.reportId || !baseline) throw archiveConflict();
  const etag = await assertOneDriveRevision(home, home.reportId);
  check();
  const blob = await downloadOneDrive(home, home.reportId, etag);
  check();
  const raw = JSON.parse(await blob.text());
  check();
  if (raw.id !== report.id || raw.home?.syncedAt !== baseline ||
      ["driveId", "rootId", "folderId", "reportId"].some(k => raw.home?.[k] && raw.home[k] !== home[k as keyof MicrosoftHome]))
    throw archiveConflict();
  return etag;
}
export interface OneDriveItem {
  id: string;
  name?: string;
  size?: number;
  eTag?: string;
  webUrl?: string;
  folder?: object;
  parentReference?: { driveId: string; id?: string };
}
const enc = encodeURIComponent;
const revisionKey = (home: MicrosoftHome, id: string) =>
  `cheatmeet:microsoft-revision:${microsoftOwner().owner}:${home.connectionId}:${home.driveId}:${id}`;
function knownRevision(home: MicrosoftHome, id: string) {
  try {
    return localStorage.getItem(revisionKey(home, id));
  } catch {
    return null;
  }
}
function rememberRevision(home: MicrosoftHome, item: OneDriveItem) {
  if (item.eTag)
    try {
      localStorage.setItem(revisionKey(home, item.id), item.eTag);
    } catch {
      /* no persistent cache; conditional writes still require explicit restoration */
    }
}
export const itemPath = (home: Pick<MicrosoftHome, "driveId">, id: string) =>
  `/drives/${enc(home.driveId)}/items/${enc(id)}`;
async function json<T>(
  path: string,
  init: RequestInit,
  connectionId: string,
): Promise<T> {
  const { check } = microsoftOwner();
  const r = await microsoftRequest(path, init, connectionId);
  check();
  const data = await r.json();
  check();
  return data as T;
}
export async function oneDriveRoot(
  connectionId: string,
): Promise<OneDriveItem> {
  return json("/me/drive/root", {}, connectionId);
}
export async function listOneDriveFolders(
  connectionId: string,
  driveId?: string,
  parentId?: string,
): Promise<OneDriveItem[]> {
  const { check } = microsoftOwner();
  let path =
    driveId && parentId
      ? `${itemPath({ driveId }, parentId)}/children?$select=id,name,folder,parentReference,webUrl`
      : "/me/drive/root/children?$select=id,name,folder,parentReference,webUrl";
  const out: OneDriveItem[] = [];
  while (path) {
    const page = await json<{
      value: OneDriveItem[];
      "@odata.nextLink"?: string;
    }>(path, {}, connectionId);
    check();
    out.push(...page.value.filter((v) => v.folder));
    path = page["@odata.nextLink"] || "";
  }
  return out;
}
export async function getOneDriveItem(home: MicrosoftHome, id: string) {
  return json<OneDriveItem>(itemPath(home, id), {}, home.connectionId);
}
export async function createOneDriveFolder(
  home: MicrosoftHome,
  name: string,
): Promise<OneDriveItem> {
  const { check } = microsoftOwner();
  const existing = (await listOneDriveItems(home, home.rootId)).find(
    (item) => item.name === name,
  );
  check();
  if (existing) {
    if (!existing.folder)
      throw Error(
        "Im gewählten OneDrive-Speicherort gibt es bereits eine Datei mit dem Namen des benötigten Meeting-Ordners. Prüfe die Datei, bevor du es erneut versuchst.",
      );
    return existing;
  }
  return json(
    `${itemPath(home, home.rootId)}/children`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        folder: {},
        "@microsoft.graph.conflictBehavior": "fail",
      }),
    },
    home.connectionId,
  );
}
export async function listOneDriveItems(home: MicrosoftHome, parentId: string) {
  const out: OneDriveItem[] = [];
  let path = `${itemPath(home, parentId)}/children`;
  while (path) {
    const page = await json<{
      value: OneDriveItem[];
      "@odata.nextLink"?: string;
    }>(path, {}, home.connectionId);
    out.push(...page.value);
    path = page["@odata.nextLink"] || "";
  }
  return out;
}
export async function downloadOneDrive(
  home: MicrosoftHome,
  id: string,
  expectedEtag?: string,
): Promise<Blob> {
  // Graph /content redirects to a preauthenticated URL. Resolve it from metadata,
  // then fetch without a Graph bearer. Never persist that capability.
  const { check } = microsoftOwner();
  const item = await json<
    OneDriveItem & { "@microsoft.graph.downloadUrl"?: string }
  >(itemPath(home, id), {}, home.connectionId);
  check();
  if (expectedEtag && item.eTag !== expectedEtag) throw archiveConflict();
  const url = item["@microsoft.graph.downloadUrl"];
  if (!url || new URL(url).protocol !== "https:")
    throw new Error("CheatMeet hat keinen sicheren Link zum Laden der Datei aus OneDrive erhalten. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");
  const response = await fetch(url, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(120_000),
  });
  check();
  if (!response.ok)
    throw new Error(`CheatMeet konnte die Datei aus OneDrive nicht laden. Bitte erneut versuchen. (Technisches Detail: Status ${response.status})`);
  const blob = await response.blob();
  check();
  rememberRevision(home, item);
  return blob;
}
export async function trashOneDrive(home: MicrosoftHome, id: string) {
  await microsoftRequest(
    itemPath(home, id),
    { method: "DELETE" },
    home.connectionId,
  );
}
const FRAGMENT = 10 * 320 * 1024;
export async function uploadOneDrive(
  home: MicrosoftHome,
  blob: Blob,
  name: string,
  options: {
    reportId?: string;
    handle?: string;
    itemId?: string;
    etag?: string;
    checkpoint?: (handle: string) => Promise<void>;
  } = {},
): Promise<OneDriveItem> {
  const { check } = microsoftOwner();
  if (!home.folderId) throw new Error("CheatMeet kann den OneDrive-Ordner dieses Meetings nicht zuordnen. Öffne das Meeting erneut und prüfe den Speicherort.");
  let handle = options.handle;
  if (handle) {
    try {
      const completed = await microsoftApi<OneDriveItem>("uploads/complete", {
        handle,
      });
      check();
      if (!completed.id || completed.size !== blob.size)
        throw Error("OneDrive hat nicht bestätigt, dass die ganze Datei gespeichert wurde. Bitte versuche erneut zu speichern.");
      rememberRevision(home, completed);
      return completed;
    } catch (error) {
      check();
      if (![404, 409, 410].includes((error as { status?: number }).status || 0))
        throw error;
    }
  }
  if (!handle) {
    const created = await microsoftApi<{ handle: string }>("uploads", {
      connectionId: home.connectionId,
      driveId: home.driveId,
      parentId: home.folderId,
      name,
      size: blob.size,
      ...(options.reportId ? { reportId: options.reportId } : {}),
      ...(options.itemId ? { itemId: options.itemId, etag: options.etag } : {}),
    });
    check();
    handle = created.handle;
    if (!handle) throw new Error("CheatMeet konnte das Übertragen der Datei an OneDrive nicht beginnen. Bitte versuche erneut zu speichern.");
    await options.checkpoint?.(handle);
    check();
  }
  const session = await microsoftApi<{
    uploadUrl: string;
    nextExpectedRanges: string[];
    expirationDateTime: string;
  }>("uploads/session", { handle });
  check();
  if (
    !Number.isFinite(Date.parse(session.expirationDateTime)) ||
    Date.parse(session.expirationDateTime) <= Date.now()
  )
    throw Object.assign(
      new Error(
        "Die Zeit zum Übertragen der Datei an OneDrive ist abgelaufen. Bitte starte das Speichern erneut.",
      ),
      { status: 410 },
    );
  if (new URL(session.uploadUrl).protocol !== "https:")
    throw new Error("CheatMeet kann die Datei nicht über einen sicheren OneDrive-Link speichern. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");
  let offset =
    Array.isArray(session.nextExpectedRanges) &&
    session.nextExpectedRanges.length === 0
      ? blob.size
      : Number(session.nextExpectedRanges?.[0]?.split("-")[0] || 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > blob.size)
    throw new Error("CheatMeet konnte nicht prüfen, welcher Teil der Datei in OneDrive angekommen ist. Bitte versuche erneut zu speichern.");
  while (offset < blob.size) {
    check();
    const end = Math.min(offset + FRAGMENT, blob.size);
    const response = await fetch(session.uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Range": `bytes ${offset}-${end - 1}/${blob.size}`,
        "Content-Type": "application/octet-stream",
      },
      body: blob.slice(offset, end),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    });
    check();
    if (!response.ok)
      throw Object.assign(
        new Error(
          `OneDrive hat das Speichern der Datei nicht bestätigt. Bitte versuche erneut zu speichern. (Technisches Detail: Status ${response.status})`,
        ),
        {
          status: response.status,
          retryAfterMs: microsoftRetryAfter(response),
        },
      );
    if (response.status === 200 || response.status === 201) {
      offset = blob.size;
      break;
    }
    const data = await response.json();
    check();
    // deferCommit update sessions accept all bytes before the owner-authenticated
    // complete endpoint performs the conditional commit. This is NOT durability.
    if (
      response.status === 202 &&
      end === blob.size &&
      Array.isArray(data.nextExpectedRanges) &&
      data.nextExpectedRanges.length === 0
    ) {
      offset = blob.size;
      break;
    }
    const next = Number(data.nextExpectedRanges?.[0]?.split("-")[0]);
    if (!Number.isSafeInteger(next) || next <= offset || next > blob.size)
      throw new Error(
        "OneDrive hat nicht gemeldet, welcher Teil der Datei angekommen ist. Bitte versuche erneut zu speichern.",
      );
    offset = next;
  }
  const item = await microsoftApi<OneDriveItem>("uploads/complete", { handle });
  check();
  if (!item.id || item.size !== blob.size)
    throw new Error("OneDrive hat nicht bestätigt, dass die ganze Datei gespeichert wurde. Bitte versuche erneut zu speichern.");
  rememberRevision(home, item);
  return item;
}
export async function writeOneDriveText(
  home: MicrosoftHome,
  name: string,
  text: string,
  itemId?: string,
  expectedEtag?: string,
) {
  const { check } = microsoftOwner();
  let etag: string | undefined;
  if (!itemId) {
    if (!home.folderId) throw Error("CheatMeet kann den OneDrive-Ordner dieses Meetings nicht zuordnen. Öffne das Meeting erneut und prüfe den Speicherort.");
    const existing = (await listOneDriveItems(home, home.folderId)).find(
      (item) => item.name === name,
    );
    check();
    if (existing) {
      const blob = await downloadOneDrive(home, existing.id);
      check();
      const stored = await blob.text();
      check();
      if (stored === text) return existing;
      throw Error(
        "Eine gleichnamige OneDrive-Datei enthält andere Daten. Bitte das Meeting zuerst wiederherstellen; es wurde nichts überschrieben.",
      );
    }
  }
  if (itemId) {
    etag = await assertOneDriveRevision(
      home,
      itemId,
      name === "bericht_daten.json",
      expectedEtag,
    );
    check();
    // Small archive text uses Graph's native atomic update on both account types.
    // Deferred sourceUrl commits are not supported by Business OneDrive.
    const size=new Blob([text]).size;
    if(size>250*1024*1024)throw Error('Die Textdatei ist zu groß, um sie in OneDrive sicher zu ersetzen. Die vorhandene Datei wurde nicht überschrieben. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
    const item=await json<OneDriveItem>(`${itemPath(home,itemId)}/content`,{
      method:'PUT',headers:{'Content-Type':name.endsWith('.json')?'application/json':'text/markdown;charset=utf-8','If-Match':etag},body:text,
    },home.connectionId).catch(error => {
      check();
      if ([409, 412].includes((error as { status?: number }).status || 0)) throw archiveConflict();
      throw error;
    });
    check();
    if(item.id!==itemId||item.size!==size||!item.eTag)throw Error('OneDrive hat nicht bestätigt, dass die neue Fassung der Datei gespeichert wurde. Prüfe die Datei, bevor du erneut speicherst.');
    rememberRevision(home,item);
    return item;
  }
  return uploadOneDrive(
    home,
    new Blob([text], {
      type: name.endsWith(".json")
        ? "application/json"
        : "text/markdown;charset=utf-8",
    }),
    name,
    { itemId, etag },
  );
}
export async function assertOneDriveRevision(
  home: MicrosoftHome,
  itemId: string,
  required = true,
  expectedEtag?: string,
) {
  const { check } = microsoftOwner();
  const expected = expectedEtag ?? knownRevision(home, itemId);
  const etag = (await getOneDriveItem(home, itemId)).eTag;
  check();
  if (!etag || (expected && expected !== etag) || (required && !expected))
    throw new Error(
      "Die OneDrive-Dateiversion ist neu oder unbekannt. Bitte zuerst aus OneDrive wiederherstellen; die vorhandene Datei wurde nicht überschrieben.",
    );
  return etag;
}
