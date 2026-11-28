import { microsoftHome, type MicrosoftHome } from "../../shared/storage";
import { asTodos } from "../../shared/analysis";
import { validateConsentRecord } from "../../shared/consent";
import type { ReportData } from "../types";
import { transcriptRevisionOf } from "./reportProjection";

export const ARCHIVE_VERSION = 1;

/** The folder a meeting lives in. Named once, used by every writer and reader. */
export const reportFolderName = (report: ReportData) =>
  `Meeting ${report.date.slice(0, 10)} – ${report.id}`;

/**
 * The contract for `bericht_daten.json` — the boundary between the app's own
 * report shape and the files a person, another device or an AI agent reads out
 * of Drive.
 *
 * The envelope is flat and additive: today's top-level key names are kept, so a
 * client older than this change reads a v1 file exactly as it read a v0 one.
 * Nesting the identity fields would be worse than useless — an old client would
 * "successfully" restore a report with an empty summary and transcript and then
 * overwrite a newer local copy.
 */

/** App internals that mean nothing outside this device's session. */
const INTERNAL = [
  "status",
  "error",
  "captureState",
  "calendarError",
  "transcriptChars",
  "participants",
  "speakerReviewPending",
  "transcriptStale",
  // Self-referential: both are re-derived from where the file was found.
  "driveFolderId",
  "driveReportId",
] as const;

export function toArchive(
  report: ReportData,
  generatedAt: string,
): Record<string, unknown> {
  if (report.transcriptStale) throw new Error("Das lokale Transkript ist nicht aktuell. Bitte zuerst aus dem Archiv laden.");
  const out: Record<string, unknown> = { ...report };
  const revision = transcriptRevisionOf(report);
  if (revision) out.transcriptRevision = revision;
  for (const key of INTERNAL) delete out[key];
  if (report.home) {
    out.home = microsoftHome(report.home);
    for (const key of ["rawAudioUrl","driveFolderId","driveReportId","driveMarkdownId","driveTranscriptId","driveConsentId","driveSyncedAt"]) delete out[key];
  }
  out.archive = {
    version: report.home ? 2 : ARCHIVE_VERSION,
    generator: "cheatmeet",
    generatedAt,
  };
  return out;
}

const CALENDAR_FIELDS = [
  "calendarEventId",
  "calendarId",
  "calendarLink",
  "calendarSyncedAt",
  "calendarConnectionId",
] as const;

const STATUSES = ["pending", "analyzing", "completed", "error"] as const;

const text = (value: unknown) =>
  typeof value === "string" ? value : undefined;

/**
 * Reads one archived meeting back.
 *
 * Only the fields a report view actually renders throw; everything else is
 * dropped, so one corrupt field never makes a meeting unrestorable. Unknown
 * keys are discarded by constructing the result explicitly rather than
 * spreading — an externally editable file must not be able to inject fields
 * into the local store and from there into the cloud.
 */
export function fromArchive(
  value: unknown,
  ids: { driveFolderId: string; driveReportId: string } | { home: MicrosoftHome },
): ReportData {
  const raw = value as Record<string, unknown> & { archive?: unknown };
  if (!raw || typeof raw !== "object") throw new Error("CheatMeet konnte die Berichtsdatei im Archiv nicht lesen. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung. (Technisches Detail: Berichtsdatei nicht lesbar)");
  const envelope = raw.archive as { version?: unknown } | undefined;
  if (
    envelope &&
    typeof envelope === "object" &&
    typeof envelope.version === "number" &&
    envelope.version > ("home" in ids ? 2 : ARCHIVE_VERSION)
  )
    // Must not say "abgelaufen": the restore treats that word as a dead Drive
    // connection and would abort the whole scan instead of skipping one file.
    throw new Error(
      "Dieser Bericht stammt aus einer neueren Version von CheatMeet. Bitte die App aktualisieren.",
    );

  if (
    typeof raw.id !== "string" ||
    typeof raw.title !== "string" ||
    typeof raw.date !== "string" ||
    !Number.isFinite(Date.parse(raw.date))
  )
    throw new Error("CheatMeet konnte die Berichtsdatei im Archiv nicht lesen. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung. (Technisches Detail: Berichtsdatei nicht lesbar)");
  if (raw.home && !("home" in ids)) throw new Error("Zum Öffnen dieses Berichts muss sein OneDrive-Ordner ausgewählt sein. Wähle den Ordner, in dem das Meeting gespeichert wurde.");
  // Validate what report views render before admitting external JSON.
  if (
    raw.takeaways !== undefined &&
    (!Array.isArray(raw.takeaways) ||
      !raw.takeaways.every((item: unknown) => typeof item === "string"))
  )
    throw new Error("Die Berichtsdatei im Archiv enthält unvollständige oder ungültige Angaben. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");
  if (raw.todos !== undefined && !Array.isArray(raw.todos))
    throw new Error("Die Berichtsdatei im Archiv enthält unvollständige oder ungültige Angaben. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");
  if (raw.rawAudioUrl !== undefined && typeof raw.rawAudioUrl !== "string")
    throw new Error("CheatMeet konnte die Originalaufnahme anhand der Berichtsdatei nicht zuordnen. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");

  const summary = typeof raw.summary === "string" ? raw.summary : "";
  const updatedAt =
    typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))
      ? raw.updatedAt
      : undefined;
  // A v1 file carries no status — it is an app internal. Derive it from what
  // the meeting actually produced rather than marking every restore pending.
  const status = STATUSES.includes(raw.status as (typeof STATUSES)[number])
    ? (raw.status as ReportData["status"])
    : summary.trim()
      ? "completed"
      : "pending";

  let consent: ReportData["consent"];
  try {
    if (raw.consent !== undefined)
      consent = validateConsentRecord(raw.consent);
  } catch {
    // An unreadable consent record is not evidence, so it is not kept — but it
    // must not cost the user the meeting.
    consent = undefined;
  }

  // speakerNamesOf and speakerLabel index into these on every list render, so
  // one malformed turn in one file would break the whole meeting list.
  const rawSpeech = raw.speech as ReportData["speech"];
  const speech =
    rawSpeech &&
    typeof rawSpeech === "object" &&
    Array.isArray(rawSpeech.turns) &&
    rawSpeech.turns.every(
      (turn) =>
        turn &&
        typeof turn === "object" &&
        typeof turn.speaker === "string" &&
        typeof turn.text === "string" &&
        Number.isFinite(turn.startMs) &&
        Number.isFinite(turn.endMs),
    )
      ? { ...rawSpeech, speakerNames: rawSpeech.speakerNames || {} }
      : undefined;
  const calendar: Record<string, string> = {};
  for (const field of CALENDAR_FIELDS) {
    const value = text(raw[field]);
    if (value !== undefined) calendar[field] = value;
  }

  const home = "home" in ids ? microsoftHome(ids.home) : undefined;
  const storedHome = raw.home ? microsoftHome(raw.home) : undefined;
  if (home && storedHome && (["driveId", "rootId", "folderId", "reportId"] as const).some(k => storedHome[k] && home[k] && storedHome[k] !== home[k])) {
    throw new Error("Die gespeicherten Dateien passen nicht zum ausgewählten Dateiarchiv. Öffne den Bericht über die Übersicht oder den ursprünglichen Ordner im Dateiarchiv.");
  }
  const legacy = !home;
  const report: ReportData = {
    id: raw.id,
    date: raw.date,
    title: raw.title,
    summary,
    transcription:
      typeof raw.transcription === "string" ? raw.transcription : "",
    todos: asTodos(raw.todos),
    takeaways: (raw.takeaways as string[]) || [],
    status,
    ...("home" in ids ? { home: { ...((raw.home && typeof raw.home === "object") ? microsoftHome(raw.home) : ids.home), provider:"microsoft", connectionId:ids.home.connectionId,driveId:ids.home.driveId,rootId:ids.home.rootId,rootName:ids.home.rootName,folderId:ids.home.folderId,reportId:ids.home.reportId,...(ids.home.webUrl?{webUrl:ids.home.webUrl}:{}) } } : {driveFolderId:ids.driveFolderId,driveReportId:ids.driveReportId}),
    ...(raw.calendarProvider === "microsoft" || raw.calendarProvider === "google" ? {calendarProvider:raw.calendarProvider} : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(typeof raw.summaryNeedsRefresh === "boolean" ? { summaryNeedsRefresh: raw.summaryNeedsRefresh } : {}),
    ...(text(raw.projectName) ? { projectName: text(raw.projectName) } : {}),
    ...(text(raw.suggestedTitle)
      ? { suggestedTitle: text(raw.suggestedTitle) }
      : {}),
    ...(speech ? { speech } : {}),
    ...(typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
      ? { durationMs: raw.durationMs }
      : {}),
    ...(raw.transcriptionOrigin === "live" || raw.transcriptionOrigin === "import"
      ? { transcriptionOrigin: raw.transcriptionOrigin }
      : {}),
    ...(Array.isArray(raw.captureSources)
      ? {
          captureSources: raw.captureSources.filter(
            (s: unknown) => s === "mic" || s === "system",
          ) as ("mic" | "system")[],
        }
      : {}),
    ...(raw.singleSpeakerSources && typeof raw.singleSpeakerSources === "object"
      ? {
          singleSpeakerSources: raw.singleSpeakerSources as ReportData["singleSpeakerSources"],
        }
      : {}),
    ...(legacy && text(raw.rawAudioUrl) ? { rawAudioUrl: text(raw.rawAudioUrl) } : {}),
    ...(legacy && text(raw.driveMarkdownId)
      ? { driveMarkdownId: text(raw.driveMarkdownId) }
      : {}),
    ...(legacy && text(raw.driveTranscriptId)
      ? { driveTranscriptId: text(raw.driveTranscriptId) }
      : {}),
    ...(legacy && text(raw.driveConsentId)
      ? { driveConsentId: text(raw.driveConsentId) }
      : {}),
    ...(legacy && text(raw.driveSyncedAt) ? { driveSyncedAt: text(raw.driveSyncedAt) } : {}),
    ...(consent ? { consent } : {}),
    ...(text(raw.audioDeletedAt)
      ? { audioDeletedAt: text(raw.audioDeletedAt) }
      : {}),
    ...(typeof raw.audioDeleteAttempts === "number" &&
    Number.isFinite(raw.audioDeleteAttempts)
      ? { audioDeleteAttempts: raw.audioDeleteAttempts }
      : {}),
    ...(text(raw.audioDeleteError)
      ? { audioDeleteError: text(raw.audioDeleteError) }
      : {}),
    ...calendar,
  };
  // Derive rather than trust a hand-edited marker; legacy v0/v2 content gains
  // the same identity as a current full report without rewriting any archive.
  const revision = transcriptRevisionOf(report);
  if (revision) report.transcriptRevision = revision;
  return report;
}
