import { auth } from "./firebase";
import { transcriptIsElsewhere } from "./reportProjection";
import { getLocal, putDraft, putLocal, ReportConflictError } from "./local";
import { audioExtension } from "../../shared/analysis";
import {
  renderTranscript,
  type MeetingTranscript,
} from "../../shared/transcription";
import { withWebmDuration } from "./webmDuration";
import type { Draft } from "../types";
import { ensureDriveToken } from "./session";
import { reconcileSpeakers } from "./speakerMatches";

const active = new Map<string, Promise<void>>();
/** Captured meetings keep their live text unless the user opts into batch ASR.
 * The ready transcript is checkpointed before summary generation. */
export function prepareTranscript(
  draft: Draft,
  driveToken?: string,
  /**
   * Whether the paid provider round-trip may run. The local branch below still
   * does — it is what finalises a live capture, and skipping it would throw
   * the live turns away with the draft.
   */
  { batch = true, expectedUpdatedAt }: { batch?: boolean; expectedUpdatedAt?: string | null } = {},
): Promise<void> {
  const retranscribe = batch && draft.retranscribe === true;
  if (
    !draft.report.speech &&
    // A projected report has all three markers but its transcript is simply
    // on another device: re-submitting would pay for the same audio twice and
    // burn one of the two transcriptions this meeting is allowed.
    !transcriptIsElsewhere(draft.report) &&
    (retranscribe || draft.report.transcriptionOrigin === "live" ||
      draft.report.captureState ||
      draft.report.captureSources?.length)
  ) {
    draft.report = {
      ...draft.report,
      speech: {
        provider: "assemblyai",
        phase: "pending",
        languages: [],
        turns: [],
        speakerNames: {},
      },
    };
  }
  if (!draft.report.speech || (draft.report.speech.phase === "final" && !retranscribe))
    return Promise.resolve();
  const owner = auth.currentUser?.uid;
  if (!owner) return Promise.reject(new Error("Bitte erneut anmelden."));
  const key = `${owner}:${draft.report.home ? "microsoft" : "google"}:${draft.report.id}`;
  const assertOwner = () => {
    if (auth.currentUser?.uid !== owner)
      throw new Error("Das angemeldete Konto hat sich geändert.");
  };
  const existing = active.get(key);
  if (existing)
    return existing.then(async () => {
      // Concurrent callers may hold different Draft objects. Re-read the result,
      // instead of letting one caller summarize its old provisional copy.
      const { getDraft } = await import("./local");
      const stored = await getDraft(draft.report.home ? `${owner}:microsoft` : owner, draft.report.id, true);
      assertOwner();
      if (stored?.report.speech?.phase !== "final")
        throw new Error("Für dieses Meeting ist kein Transkript verfügbar. Ohne Transkript kann CheatMeet keine Zusammenfassung erstellen.");
      const latest = await getLocal(owner, draft.report.id, { index: draft.report.home ? "meetings" : "reports" });
      assertOwner();
      if ((latest?.report.updatedAt ?? null) !== (stored.report.updatedAt ?? null)) throw new ReportConflictError();
      draft.retranscribe = stored.retranscribe;
      draft.report = {
        ...draft.report,
        updatedAt: stored.report.updatedAt,
        speech: stored.report.speech,
        transcriptionOrigin: stored.report.transcriptionOrigin,
        transcription: stored.report.transcription,
      };
    });
  const run = async () => {
    const report = draft.report;
    const stored = await getLocal(owner, report.id, { index: report.home ? "meetings" : "reports" });
    assertOwner();
    let expected = expectedUpdatedAt === undefined ? stored?.report.updatedAt ?? null : expectedUpdatedAt;
    if (stored && ((stored.report.updatedAt ?? null) !== expected || expected !== (report.updatedAt ?? null))) throw new ReportConflictError();
    const checkpoint = async (clearRetranscribe = false) => {
      assertOwner();
      const next = { ...draft.report, updatedAt: new Date(Math.max(Date.now(), (Date.parse(expected || "") || 0) + 1)).toISOString() };
      await putLocal(owner, next, true, expected);
      assertOwner();
      expected = next.updatedAt;
      draft.report = next;
      if (clearRetranscribe) draft.retranscribe = false;
      await putDraft(owner, draft);
      assertOwner();
    };
    const recorded =
      report.transcriptionOrigin === "live" ||
      (report.transcriptionOrigin !== "import" &&
        (!!report.captureState ||
          !!report.captureSources?.length ||
          !!draft.speakerReference ||
          report.speech?.turns.some(
            (t) =>
              /^(mic|system):/.test(t.speaker) || /^(mic|system):/.test(t.id),
          ) ||
          !!report.transcription.trim()));
    if (recorded && !retranscribe) {
      const speech = {
        ...(draft.speakerReference || report.speech!),
        phase: "final" as const,
        speakerReview: "skipped" as const,
      };
      draft.report = {
        ...report,
        transcriptionOrigin: "live",
        speech,
        transcription: speech.turns.length
          ? renderTranscript(speech)
          : report.transcription,
      };
      await checkpoint();
      return;
    }
    if (!batch)
      // The user chose "Nur in Drive sichern, ohne Analyse". Submitting a paid
      // transcription anyway also burns this report's single reservation.
      throw new Error(
        "Audio ist in Drive gesichert. Für das Transkript bitte „Sichern & Zusammenfassen“ verwenden.",
      );
    const url = `/api/transcription/import/${encodeURIComponent(draft.report.id)}`;
    const request = async (init: RequestInit = {}) => {
      assertOwner();
      const token = await auth.currentUser!.getIdToken();
      assertOwner();
      const response = await fetch(url, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(300000),
      });
      assertOwner();
      const data = await response.json();
      assertOwner();
      if (!response.ok && response.status !== 404)
        throw new Error(data.error || "CheatMeet konnte den Stand der Transkription nicht abrufen. Versuche später erneut, den Bericht zu erstellen. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");
      return { response, data };
    };
    let { response, data } = await request();
    if (response.status === 404 || data.state === "retryable") {
      if (draft.report.rawAudioUrl) {
        const access = driveToken || (await ensureDriveToken());
        assertOwner();
        if (!access) throw new Error("Bitte Google Drive erneut verbinden.");
        ({ data } = await request({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            driveFileId: draft.report.rawAudioUrl,
            driveAccessToken: access,
            languages: draft.report.speech!.languages,
          }),
        }));
      } else {
        if (!draft.audio)
          throw new Error(
            "CheatMeet kann die importierte Audiodatei nicht mehr finden. Wenn die Originaldatei noch vorhanden ist, kannst du sie erneut importieren.",
          );
        if (draft.audio.size > 30 * 1024 * 1024)
          throw new Error("Diese Aufnahme bitte zuerst in Drive sichern.");
        const audio = await withWebmDuration(
          draft.audio,
          draft.report.durationMs || 0,
        );
        assertOwner();
        const form = new FormData();
        form.append("audio", audio, `recording.${audioExtension(audio.type)}`);
        form.append(
          "languages",
          JSON.stringify(draft.report.speech!.languages),
        );
        ({ data } = await request({ method: "POST", body: form }));
      }
    }
    const deadline = Date.now() + 30 * 60 * 1000;
    while (data.state !== "completed") {
      if (Date.now() >= deadline)
        throw new Error(
          "Die Transkription dauert länger als erwartet. Versuche später erneut, den Bericht zu erstellen. CheatMeet prüft zuerst die bereits gestartete Transkription.",
        );
      await new Promise((resolve) => setTimeout(resolve, 3000));
      ({ data } = await request());
    }
    let speech = data.speech as MeetingTranscript;
    if (
      speech?.provider !== "assemblyai" ||
      speech.phase !== "final" ||
      !Array.isArray(speech.turns) ||
      speech.turns.some((t) => !t.final || typeof t.text !== "string")
    )
      throw new Error("Der Transkriptionsdienst hat kein vollständiges Transkript geliefert. Das Ergebnis wurde nicht übernommen. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");
    speech = recorded
      ? reconcileSpeakers(draft.speakerReference || report.speech!, speech)
      : { ...speech, speakerReview: "skipped" };
    draft.report = {
      ...draft.report,
      speech,
      transcriptionOrigin: recorded ? "live" : "import",
      transcription: renderTranscript(speech),
    };
    await checkpoint(true);
  };
  const result = run().finally(() => active.delete(key));
  active.set(key, result);
  return result;
}
