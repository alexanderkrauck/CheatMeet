import {
  createStore,
  get,
  set,
  del,
  update,
  setMany,
  delMany,
  keys,
  getMany,
} from "idb-keyval";
import { asTodos } from "../../shared/analysis";
import { isRecoveredProcessingStub, mergeRemoteReport, transcriptRevisionOf } from "./reportProjection";
import type { Draft, ReportData } from "../types";
import {archiveAudioId,archiveReportId,archiveSyncedAt} from "../../shared/storage";
const store = createStore("cheatmeet", "workspace");
const key = (uid: string, id: string) => `${uid}:report:${id}`;
export interface LocalReport {
  report: ReportData;
  dirty: boolean;
}
const listeners = new Set<(uid: string) => void>();
const draftListeners = new Set<(uid: string) => void>();
const channel =
  typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("cheatmeet:local-reports")
    : null;
function emit(uid: string, broadcast = true, draftsChanged = false) {
  uid = uid.replace(/:microsoft$/, "");
  for (const listener of listeners) listener(uid);
  if (draftsChanged) for (const listener of draftListeners) listener(uid);
  if (broadcast) channel?.postMessage(draftsChanged ? { uid, draftsChanged: true } : uid);
}
if (channel)
  channel.onmessage = (event) => {
    if (typeof event.data === "string") emit(event.data, false);
    else if (typeof event.data?.uid === "string" && event.data.draftsChanged === true) emit(event.data.uid, false, true);
  };
export function watchLocalReports(uid: string, onChange: () => void) {
  const listener = (changedUser: string) => {
    if (uid === changedUser) onChange();
  };
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function watchDrafts(uid: string, onChange: () => void) {
  const listener = (owner: string) => { if (owner === uid) onChange(); };
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}
export class ReportConflictError extends Error {
  constructor() {
    super("Dieses Meeting wurde inzwischen geändert. Bitte die neuere Fassung laden; deine Änderungen wurden nicht überschrieben.");
    this.name = "ReportConflictError";
  }
}
function versioned(report: ReportData): ReportData {
  const revision = transcriptRevisionOf(report);
  return revision ? { ...report, transcriptRevision: revision } : report;
}
export async function putLocal(uid: string, report: ReportData, dirty = true, expectedUpdatedAt?: string | null) {
  const target = key(report.home ? `${uid}:microsoft` : uid, report.id);
  const next = { report: versioned(report), dirty };
  if (expectedUpdatedAt === undefined) await set(target, next, store);
  else await update<LocalReport>(target, existing => {
    if ((existing?.report.updatedAt ?? null) !== expectedUpdatedAt) throw new ReportConflictError();
    return next;
  }, store);
  emit(uid);
}
// Check and update in one IndexedDB transaction: an older cloud response must not
// replace an edit that was saved while the network request was in flight.
export async function acceptRemoteReport(uid: string, report: ReportData) {
  let changed = false;
  await update<LocalReport>(
    key(report.home ? `${uid}:microsoft` : uid, report.id),
    (existing) => {
      const sameRevision =
        !!report.updatedAt && report.updatedAt === existing?.report.updatedAt;
      if (existing?.dirty && !sameRevision && !isRecoveredProcessingStub(existing.report, report)) return existing;
      const remoteTime = Date.parse(report.updatedAt || report.date) || 0;
      const localTime = existing
        ? Date.parse(existing.report.updatedAt || existing.report.date) || 0
        : 0;
      if (existing && remoteTime < localTime) return existing;
      changed = true;
      // The cloud copy is an index: it carries no transcript, and at an equal
      // revision it would otherwise replace the full copy on the very device
      // that recorded it.
      return {
        report: versioned(mergeRemoteReport(existing?.report, report)),
        dirty: false,
      };
    },
    store,
  );
  if (changed) emit(uid, true, report.status === "completed");
}
/** Documents written before to-dos had structure still hold plain strings. */
const normalise = (value: LocalReport): LocalReport => ({
  ...value,
  report: { ...value.report, todos: asTodos(value.report.todos) },
});

/** Removes this device's copy. An authoritative index snapshot may only drop
 * the exact clean revision it observed, never an edit saved during its read. */
export async function dropLocal(uid: string, id: string, options?: { onlyIfClean?: boolean; index?: "reports" | "meetings"; expectedUpdatedAt?: string | null }) {
  if (!options?.index) {
    const selected = await getLocal(uid, id);
    if (!selected) return;
    options = {
      expectedUpdatedAt: selected.report.updatedAt ?? null,
      ...options,
      index: selected.report.home ? "meetings" : "reports",
    };
  }
  let changed = false;
  const namespaces = options.index === "reports" ? [uid] : options.index === "meetings" ? [`${uid}:microsoft`] : [uid, `${uid}:microsoft`];
  for (const namespace of namespaces) await update<LocalReport | undefined>(key(namespace, id), existing => {
    if (!existing || (options.onlyIfClean && existing.dirty) || (options.expectedUpdatedAt !== undefined && (existing.report.updatedAt ?? null) !== options.expectedUpdatedAt)) return existing;
    changed = true;
    // An empty slot removes all report content in the same IDB transaction.
    // A subsequent separate delete would race and could erase a newer edit.
    return undefined;
  }, store);
  if (changed) emit(uid);
}

/** A pinned index reads only that namespace; bare IDs must be unambiguous. */
export const getLocal = async (uid: string, id: string, options?: { index: "reports" | "meetings" }) => {
  const values = options
    ? [await get<LocalReport>(key(options.index === "meetings" ? `${uid}:microsoft` : uid, id), store)]
    : await getMany<LocalReport>([key(uid, id), key(`${uid}:microsoft`, id)], store);
  const matches = values.filter(Boolean);
  if (matches.length > 1) throw new Error("CheatMeet kann den Bericht nicht eindeutig zuordnen. Öffne das gewünschte Meeting direkt aus der Übersicht.");
  const found = matches[0];
  return found && normalise(found);
};
/**
 * Reports only. `entries()` would read the whole object store — every other
 * account's records and every audio blob held for an unfinished draft — and
 * deserialise them just to throw them away. This runs on every local write.
 */
export async function listLocal(uid: string) {
  const prefix = `${uid}:report:`;
  const selected = (await keys<string>(store)).filter((k) =>
    k.startsWith(prefix) || k.startsWith(`${uid}:microsoft:report:`),
  );
  const values = await getMany<LocalReport>(selected, store);
  return values.filter(Boolean).map(normalise);
}
const draftKey = (uid: string, id: string) => `${uid}:draft:${id}`;
const activeDraftKey = (uid: string) => `${uid}:active-draft`;

// Preserve the old single-slot draft before any new capture can replace it.
// The old key is removed only after its per-recording copy has committed.
async function migrateDraft(uid: string) {
  const legacy = await get<Draft>(`${uid}:draft`, store);
  if (!legacy) return;
  await update<Draft>(
    draftKey(uid, legacy.report.id),
    (existing) => existing ?? legacy,
    store,
  );
  await del(`${uid}:draft`, store);
}

export async function putDraft(uid: string, draft: Draft) {
  if (draft.report.home) uid = `${uid}:microsoft`;
  await migrateDraft(uid);
  // A recorded draft's audio already lives in the chunk journal and is rebuilt
  // by recoverAudio on every read, so storing the inline copy too doubled the
  // space for the recording. An import has no journal — there the inline blob
  // is the only copy and must be kept.
  const journaled = (await keys<string>(store)).some((key) =>
    key.startsWith(chunkPrefix(uid, draft.report.id)),
  );
  if (journaled && draft.audio) draft = { ...draft, audio: undefined };
  // IndexedDB commits both keys atomically. A quota failure leaves the previous
  // complete audio/photo snapshot intact and is surfaced to the recording UI.
  await setMany(
    [
      [draftKey(uid, draft.report.id), draft],
      [activeDraftKey(uid), draft.report.id],
    ],
    store,
  );
  emit(uid, true, true);
}

interface RecordingChunk {
  sequence: number;
  blob: Blob;
  durationMs: number;
}
const progressKey = (uid: string, id: string) =>
  `${uid}:capture-progress:${id}`;
const chunkPrefix = (uid: string, id: string) => `${uid}:audio-chunk:${id}:`;

// Each recorder event is committed independently; growing recordings never
// rewrite all previous audio on every autosave. Callers serialize chunk writes.
export async function appendRecordingChunk(
  uid: string,
  reportId: string,
  sequence: number,
  blob: Blob,
  durationMs: number,
  microsoft = false,
) {
  if (microsoft) uid = `${uid}:microsoft`;
  if (!blob.size) return;
  await setMany(
    [
      [
        `${chunkPrefix(uid, reportId)}${sequence}`,
        { sequence, blob, durationMs } satisfies RecordingChunk,
      ],
      [progressKey(uid, reportId), { durationMs }],
    ],
    store,
  );
}

function recoverAudio(
  uid: string,
  draft: Draft,
  records: [string, unknown][],
): Draft {
  const chunks = records
    .filter(([k]) => k.startsWith(chunkPrefix(uid, draft.report.id)))
    .map(([, value]) => value as RecordingChunk)
    .sort((a, b) => a.sequence - b.sequence);
  if (!chunks.length) return draft;
  const journalBytes = chunks.reduce((sum, chunk) => sum + chunk.blob.size, 0);
  return {
    ...draft,
    audio:
      draft.audio && draft.audio.size >= journalBytes
        ? draft.audio
        : new Blob(
            chunks.map((chunk) => chunk.blob),
            {
              type: chunks[0].blob.type || draft.audio?.type || "audio/webm",
            },
          ),
    report: {
      ...draft.report,
      durationMs: Math.max(
        draft.report.durationMs || 0,
        ...chunks.map((chunk) => chunk.durationMs),
      ),
    },
  };
}

async function readMatchingRecords(
  matches: (key: string) => boolean,
): Promise<[string, unknown][]> {
  const selected = (await keys<string>(store)).filter(matches);
  const values = await getMany<unknown>(selected, store);
  return selected.map((key, index) => [key, values[index]]);
}

export async function listDrafts(
  uid: string,
  options: { includeAudio?: boolean } = {},
  namespaceOnly = false,
): Promise<Draft[]> {
  if (!namespaceOnly) {
    const [google, microsoft] = await Promise.all([listDrafts(uid, options, true), listDrafts(`${uid}:microsoft`, options, true)]);
    return [...google, ...microsoft].sort((a,b)=>(b.report.updatedAt || b.report.date).localeCompare(a.report.updatedAt || a.report.date));
  }
  await migrateDraft(uid);
  const records = await readMatchingRecords(
    (key) =>
      key.startsWith(`${uid}:draft:`) ||
      key.startsWith(`${uid}:capture-progress:`) ||
      (options.includeAudio !== false && key.startsWith(`${uid}:audio-chunk:`)),
  );
  const draftRecords = records.filter(([k]) => k.startsWith(`${uid}:draft:`));
  const saved = await getMany<LocalReport>(draftRecords.map(([, value]) => key(uid, (value as Draft).report.id)), store);
  const completed = new Map(saved.filter(value => value && !value.dirty).map(value => [value.report.id, value.report]));
  return records
    .filter(([k]) => k.startsWith(`${uid}:draft:`))
    .filter(([, value]) => {
      const draft = value as Draft;
      return !!(draft.audio?.size || draft.report.captureState || draft.report.durationMs || draft.report.transcription?.trim() || draft.report.speech?.turns?.length || records.some(([key]) => key === progressKey(uid, draft.report.id)));
    })
    .map(([, value]) => {
      const draft = value as Draft;
      if (options.includeAudio !== false)
        return recoverAudio(uid, draft, records);
      const progress = records.find(
        ([key]) => key === progressKey(uid, draft.report.id),
      )?.[1] as { durationMs: number } | undefined;
      return {
        ...draft,
        audio: undefined,
        report: {
          ...draft.report,
          durationMs: Math.max(
            draft.report.durationMs || 0,
            progress?.durationMs || 0,
          ),
        },
      };
    })
    .filter((draft) => {
      const saved = completed.get(draft.report.id);
      // This is a retained backup, not a new recording. Keep its bytes; a
      // different audio id or any newer journal progress still needs recovery.
      return !(saved?.status === "completed" && saved.summary?.trim() && archiveSyncedAt(saved) && archiveReportId(saved) && archiveAudioId(saved) && archiveAudioId(saved) === archiveAudioId(draft.report) && saved.date === draft.report.date && (saved.durationMs || 0) >= (draft.report.durationMs || 0));
    })
    .sort((a, b) =>
      (b.report.updatedAt || b.report.date).localeCompare(
        a.report.updatedAt || a.report.date,
      ),
    );
}

export async function getDraft(
  uid: string,
  id?: string,
  namespaceOnly = false,
): Promise<Draft | undefined> {
  if (!namespaceOnly) {
    const drafts=await Promise.all([getDraft(`${uid}:microsoft`,id,true),getDraft(uid,id,true)]);
    const matches = drafts.filter((d): d is Draft => !!d);
    if (id && matches.length > 1) throw new Error("CheatMeet kann den Bericht nicht eindeutig zuordnen. Öffne das gewünschte Meeting direkt aus der Übersicht.");
    return matches.sort((a,b)=>(b.report.updatedAt || b.report.date).localeCompare(a.report.updatedAt || a.report.date))[0];
  }
  await migrateDraft(uid);
  const selected = id || (await get<string>(activeDraftKey(uid), store));
  if (selected) {
    const draft = await get<Draft>(draftKey(uid, selected), store);
    if (draft) {
      const chunks = await readMatchingRecords((key) =>
        key.startsWith(chunkPrefix(uid, selected)),
      );
      return recoverAudio(uid, draft, chunks);
    }
    if (id) return undefined;
  }
  return (await listDrafts(uid, {}, true))[0];
}

export async function deleteDraft(uid: string, id?: string, options?: { index: "reports" | "meetings" }) {
  if (options?.index === "meetings") uid = `${uid}:microsoft`;
  const draft = await getDraft(uid, id, !!options);
  if (!draft) return;
  if (!options && draft.report.home) uid = `${uid}:microsoft`;
  const storedKeys = await keys<string>(store);
  await delMany(
    [
      draftKey(uid, draft.report.id),
      progressKey(uid, draft.report.id),
      ...storedKeys.filter((k) =>
        k.startsWith(chunkPrefix(uid, draft.report.id)),
      ),
    ],
    store,
  );
  // Do not clear a newer capture's pointer if a different report finished saving.
  await update<string | undefined>(
    activeDraftKey(uid),
    (active) => (active === draft.report.id ? undefined : active),
    store,
  );
  emit(uid, true, true);
}

export interface StorageReport {
  /** What the browser says this origin holds; absent where unsupported. */
  usageBytes?: number;
  quotaBytes?: number;
  reports: number;
  /** Recordings still held here. Audio is what actually occupies the space. */
  drafts: number;
  /** Of those, the ones whose audio is already safe in Drive. */
  releasable: number;
}

/**
 * A recording whose audio reached Drive. `rawAudioUrl` holds the Drive file id
 * of the uploaded audio and `driveSyncedAt` marks the report as exported, so
 * the local blob is a duplicate rather than the only copy.
 */
const audioIsSafe = (report?: ReportData) =>
  report?.home ? !!report.home.syncedAt && !!report.home.audioId : !!report?.driveSyncedAt && !!report.rawAudioUrl;

/** Every key this account holds for one recording's audio. */
const audioKeys = (uid: string, all: string[], id: string) =>
  all.filter(
    (k) =>
      k === draftKey(uid, id) ||
      k === progressKey(uid, id) ||
      k.startsWith(chunkPrefix(uid, id)),
  );

export async function inspectStorage(uid: string): Promise<StorageReport> {
  const all = await keys<string>(store);
  const reports = await listLocal(uid);
  const byId = new Map(reports.map((v) => [v.report.id, v.report]));
  const draftIds = all
    .filter((k) => k.startsWith(`${uid}:draft:`) || k.startsWith(`${uid}:microsoft:draft:`))
    .map((k) => k.split(":draft:")[1]);
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  return {
    usageBytes: estimate?.usage,
    quotaBytes: estimate?.quota,
    reports: reports.length,
    drafts: draftIds.length,
    releasable: draftIds.filter((id) => audioIsSafe(byId.get(id))).length,
  };
}

/**
 * Frees the recordings whose audio is already in Drive.
 *
 * Deliberately NOT the report documents: Firestore's listener re-inserts those
 * the moment it next fires, so releasing them would free nothing and only look
 * like it had. The audio blobs are the bytes, and a blob whose file is in
 * Drive is a duplicate.
 */
export async function releaseSyncedAudio(uid: string): Promise<number> {
  const all = await keys<string>(store);
  const byId = new Map((await listLocal(uid)).map((v) => [v.report.id, v.report]));
  const ids = all
    .filter((k) => k.startsWith(`${uid}:draft:`) || k.startsWith(`${uid}:microsoft:draft:`))
    .map((k) => k.split(":draft:")[1])
    .filter((id) => audioIsSafe(byId.get(id)));
  if (!ids.length) return 0;
  await delMany(
    ids.flatMap((id) => audioKeys(byId.get(id)?.home ? `${uid}:microsoft` : uid, all, id)),
    store,
  );
  emit(uid);
  return ids.length;
}
