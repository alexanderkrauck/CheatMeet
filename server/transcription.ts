import express from "express";
import multer from "multer";
import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { verifyFirebaseToken } from "./analysis";
import { MAX_FILE_BYTES, isAudioMimeType } from "../shared/analysis";
import { batchTranscript, validLanguages } from "../shared/transcription";
import type { UsageFinish, UsageRecorder, UsageStart } from "../shared/usage";
import { getUsageRecorder, usageOwnerLabel } from "./usage";
import {
  fileSubmissionStore,
  firestoreSubmissionStore,
  submissionKey,
  type SubmissionStore,
  type Submission,
} from "./transcriptionStore";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
class ProviderError extends ApiError {
  constructor(public upstreamStatus: number) {
    super(502, `Der Transkriptionsdienst hat die Anfrage nicht bestätigt. Die Aufnahme wird dadurch nicht gelöscht. (Technisches Detail: Status ${upstreamStatus})`);
  }
}
// These responses explicitly reject a job; timeouts and 5xx remain uncertain.
const REJECTED = new Set([400, 401, 403, 404, 413, 415, 422, 429]);
type TranscriptionOptions = {
  verifyToken?: typeof verifyFirebaseToken; fetchImpl?: typeof fetch; store?: SubmissionStore;
  apiKey?: string; maxFileBytes?: number; uploadRoot?: string; timeoutMs?: number;
  usageRecorder?: UsageRecorder;
};

/** Accounting must not discard a successful result or cause a paid retry. */
async function settleUsage(recorder: UsageRecorder | undefined, owner: string, id: string | undefined, update: UsageFinish) {
  if (!recorder || !id) return;
  try { await recorder.finish(owner, id, update); }
  catch { console.error(JSON.stringify({ event: 'usage_settlement_failure', provider: 'assemblyai' })); }
}

/** The single final-pass reservation owner, shared by HTTP imports and durable workers. */
export function createBatchTranscriptionService(options: TranscriptionOptions = {}) {
  const store = options.store || (process.env.NODE_ENV === 'production' ? firestoreSubmissionStore() : fileSubmissionStore());
  const recorder = options.usageRecorder ?? (process.env.NODE_ENV === 'test' ? undefined : getUsageRecorder());
  const fetchImpl = options.fetchImpl || fetch;
  const api = async (path: string, init: RequestInit = {}) => {
    const key = options.apiKey ?? process.env.ASSEMBLYAI_API_KEY;
    if (!key) throw new ApiError(503, 'Der Transkriptionsdienst ist auf diesem Server nicht eingerichtet. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
    const response = await fetchImpl(`https://api.eu.assemblyai.com/v2${path}`, {
      ...init, headers: {...init.headers, authorization:key}, signal:AbortSignal.timeout(options.timeoutMs ?? 60000),
    });
    if (!response.ok) throw new ProviderError(response.status);
    return response.json();
  };
  return {
    async poll(owner:string,id:string) {
      const job = await store.get(submissionKey(owner,`${id}:final`));
      if (!job || job.state === 'retryable') return {state:'retryable' as const};
      if (!job.providerId) throw new ApiError(409,'Der Transkriptionsdienst hat die letzte Anfrage nicht bestätigt. CheatMeet sendet die Aufnahme nicht erneut, um eine doppelte Transkription zu vermeiden. Die Originalaufnahme bleibt erhalten.');
      let data;
      try { data = await api(`/transcript/${encodeURIComponent(job.providerId)}`); }
      catch (error) {
        await settleUsage(recorder, owner, job.usageId, {
          state: 'unknown', evidence: 'unknown', providerRequestId: job.providerId,
        });
        throw error;
      }
      if (data.status === 'error') {
        await settleUsage(recorder, owner, job.usageId, {
          state: 'failed', evidence: 'provider', providerRequestId: job.providerId,
        });
        throw new ApiError(422,'Der Dienst konnte aus der Aufnahme kein Transkript erstellen. Die Originalaufnahme bleibt erhalten. CheatMeet startet keine neue Transkription. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.');
      }
      if (data.status !== 'completed') return {state:'processing' as const};
      await settleUsage(recorder, owner, job.usageId, {
        state: 'completed', evidence: 'provider', providerRequestId: job.providerId,
        // Retain the actual model before business-path validation. Malformed
        // reported metadata is explicitly unconfirmed, never priced as Pro.
        ...(data.speech_model_used !== undefined ? { modelVersion:
          typeof data.speech_model_used === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(data.speech_model_used)
            ? data.speech_model_used : 'unconfirmed-provider-model' } : {}),
        ...(typeof data.audio_duration === 'number' && Number.isFinite(data.audio_duration) && data.audio_duration >= 0
          ? { audioSeconds: data.audio_duration } : {}),
      });
      if (data.speech_model_used && data.speech_model_used !== 'universal-3-5-pro') throw new ApiError(502,'CheatMeet kann das vom Transkriptionsdienst gelieferte Transkript nicht übernehmen. (Technisches Detail: Abweichendes Transkriptionsmodell)');
      return {state:'completed' as const,speech:batchTranscript(data,job.languages)};
    },
    async start(owner:string,id:string,languages:string[],input:Readable, context: Pick<UsageStart, 'storage' | 'ownerLabel'> = {}) {
      if (!validLanguages(languages)) throw new ApiError(400,'Bitte die erwarteten Sprachen auswählen.');
      const key=submissionKey(owner,`${id}:final`); const existing=await store.get(key);
      if (existing && existing.state !== 'retryable') return {state:'existing'};
      const job:Submission={state:'reserved',languages,createdAt:new Date().toISOString(),
        ...(recorder ? { usageId: randomUUID() } : {})};
      if (!(await (existing ? store.retry(key,job):store.reserve(key,job)))) return {state:'existing'};
      let stage:'upload'|'submit'|'checkpoint'='upload'; let stream:Readable|undefined;
      let providerId: string | undefined;
      try {
        const maxBytes=options.maxFileBytes ?? MAX_FILE_BYTES;
        stream=Readable.from((async function*(){let bytes=0;for await(const chunk of input){bytes+=chunk.length;if(bytes>maxBytes)throw new ApiError(413,'Die Audiodatei ist zu groß.');yield chunk;}if(!bytes)throw new ApiError(400,'Die Audiodatei ist leer.');})());
        const upload=await api('/upload',{method:'POST',headers:{'content-type':'application/octet-stream'},body:stream as any,duplex:'half'} as RequestInit);
        if(typeof upload.upload_url !== 'string')throw new ApiError(502,'Der Transkriptionsdienst hat nicht bestätigt, dass er die Audiodatei erhalten hat.');
        // Upload failures are not paid transcription attempts. The ledger row
        // starts only here, using the ID already held by the native reservation.
        if (recorder && job.usageId) await recorder.begin({
          owner, ...(context.ownerLabel ? { ownerLabel: context.ownerLabel } : {}),
          meetingId: id, storage: context.storage ?? 'google', operation: 'batch-transcription',
          provider: 'assemblyai', kind: 'batch', model: 'universal-3-5-pro', features: ['speaker-labels'],
        }, job.usageId);
        stage='submit';
        const submitted=await api('/transcript',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({audio_url:upload.upload_url,speech_models:['universal-3-5-pro'],...(languages.length===1?{language_code:languages[0]}:{language_detection:true}),speaker_labels:true,punctuate:true,format_text:true,remove_audio_tags:'all'})});
        if(typeof submitted.id !== 'string')throw new ApiError(502,'Der Dienst hat nicht bestätigt, ob er die Transkription begonnen hat. CheatMeet sendet die Aufnahme nicht erneut.');
        providerId = submitted.id;
        stage='checkpoint';await store.set(key,{...job,state:'submitted',providerId});
        await settleUsage(recorder, owner, job.usageId, {
          state: 'unknown', evidence: 'provider', providerRequestId: providerId,
        });
        return {state:'processing'};
      }catch(error){
        const rejected = stage === 'submit' && error instanceof ProviderError && REJECTED.has(error.upstreamStatus);
        if(stage==='upload'||stage==='submit'&&rejected)await store.set(key,{...job,state:'retryable',failureStage:stage,...(error instanceof ProviderError?{upstreamStatus:error.upstreamStatus}:{})}).catch(()=>{});
        if (stage !== 'upload') await settleUsage(recorder, owner, job.usageId, {
          state: rejected ? 'failed' : 'unknown', evidence: rejected || providerId ? 'provider' : 'unknown',
          ...(providerId ? { providerRequestId: providerId } : {}),
        });
        if (error && typeof error === 'object') Object.assign(error, { failureStage: stage });
        throw error;
      }finally{stream?.destroy();input.destroy();}
    },
  };
}

export function createTranscriptionRouter(options: TranscriptionOptions = {}) {
  const router = express.Router();
  const store =
    options.store ||
    (process.env.NODE_ENV === "production"
      ? firestoreSubmissionStore()
      : fileSubmissionStore());
  const recorder = options.usageRecorder ?? (process.env.NODE_ENV === 'test' ? undefined : getUsageRecorder());
  const batch = createBatchTranscriptionService({ ...options, store, usageRecorder: recorder });
  const providerFetch = options.fetchImpl || fetch;
  const verify = options.verifyToken || verifyFirebaseToken;
  const key = () => options.apiKey ?? process.env.ASSEMBLYAI_API_KEY;
  router.get("/transcription/config", (_req, res) =>
    res.json({ provider: "assemblyai", configured: Boolean(key()) }),
  );
  const api = async (url: string, init: RequestInit = {}) => {
    if (!key())
      throw new ApiError(
        503,
        "Der Transkriptionsdienst ist auf diesem Server nicht eingerichtet. Die Aufnahme bleibt erhalten. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.",
      );
    const response = await providerFetch(url, {
      ...init,
      headers: { ...init.headers, authorization: key()! },
      signal: AbortSignal.timeout(300000),
    });
    if (!response.ok) throw new ProviderError(response.status);
    return response.json();
  };
  const owner = async (req: express.Request) => {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization || "")?.[1];
    if (!token) throw new ApiError(401, "Bitte erneut anmelden.");
    try {
      return await verify(token);
    } catch {
      throw new ApiError(401, "Bitte erneut anmelden.");
    }
  };
  const reportId = (value: unknown) => {
    if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(value))
      throw new ApiError(400, "CheatMeet konnte die Transkription keinem Meeting zuordnen. Öffne das Meeting erneut aus der Übersicht.");
    return value;
  };
  const fail = (res: express.Response, error: unknown, stage = "request") => {
    // Do not expose upstream bodies, upload URLs or keys.
    console.error(JSON.stringify({ event: "transcription_failure", stage,
      status: error instanceof ApiError ? error.status : 503,
      ...(error instanceof ProviderError ? { upstreamStatus: error.upstreamStatus } : {}),
    }));
    res
      .status(error instanceof ApiError ? error.status : 503)
      .json({
        error:
          error instanceof ApiError
            ? error.message
            : "Die Transkription ist gerade nicht verfügbar. Die Aufnahme bleibt erhalten. Prüfe den Stand der Verarbeitung später erneut.",
      });
  };
  const bursts = new Map<string, { at: number; count: number }>();
  router.post(
    "/transcription/token",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      let uid: string | undefined, usageId: string | undefined;
      try {
        uid = await owner(req);
        if (!key())
          throw new ApiError(503, "Der Transkriptionsdienst ist auf diesem Server nicht eingerichtet. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");
        const id = reportId(req.body.reportId);
        const { source, session, languages, storage = 'google' } = req.body;
        if (
          !["mic", "system"].includes(source) ||
          !['google', 'microsoft'].includes(storage) ||
          !Number.isSafeInteger(session) ||
          session < 0 ||
          session > 10000 ||
          !validLanguages(languages)
        )
          throw new ApiError(400, "CheatMeet konnte das Live-Transkript mit den gewählten Audioquellen oder Sprachen nicht starten.");
        const recent = bursts.get(uid);
        if (recent && Date.now() - recent.at < 60000 && recent.count >= 12)
          throw new ApiError(
            429,
            "Zu viele Verbindungsversuche. Die Aufnahme läuft weiter; das Live-Transkript kann Lücken enthalten.",
          );
        if (!recent || Date.now() - recent.at >= 60000)
          bursts.set(uid, { at: Date.now(), count: 1 });
        else recent.count++;
        for (const [user, value] of bursts)
          if (Date.now() - value.at > 60000) bursts.delete(user);
        const value: Submission = {
          state: "reserved",
          languages,
          createdAt: new Date().toISOString(),
        };
        if (
          !(await store.reserve(
            submissionKey(uid, `${id}:live:${source}:${session}`),
            value,
          ))
        )
          throw new ApiError(
            409,
            "Diese Live-Verbindung wurde bereits angefordert und wird nicht wiederholt.",
          );
        const ownerLabel = usageOwnerLabel(req, uid);
        usageId = await recorder?.begin({
          owner: uid, ...(ownerLabel ? { ownerLabel } : {}), meetingId: id, storage, operation: 'live-transcription',
          provider: 'assemblyai', kind: 'streaming', model: 'universal-3-5-pro',
          source, session, features: ['speaker-labels'],
        });
        const data = await api(
          "https://streaming.eu.assemblyai.com/v3/token?expires_in_seconds=60&max_session_duration_seconds=10800",
        );
        if (typeof data.token !== "string")
          throw new ApiError(502, "Der Transkriptionsdienst hat die Verbindung für das Live-Transkript nicht freigegeben.");
        res.setHeader("Cache-Control", "no-store");
        res.json({ token: data.token, ...(usageId ? { usageId } : {}) });
      } catch (error) {
        if (uid && usageId) {
          const rejected = error instanceof ProviderError && REJECTED.has(error.upstreamStatus);
          await settleUsage(recorder, uid, usageId, {
            state: rejected ? 'failed' : 'unknown', evidence: rejected ? 'provider' : 'unknown',
          });
        }
        fail(res, error);
      }
    },
  );
  router.get(["/transcription/import/:id", "/transcription/final/:id"], async (req, res) => {
    try {
      const uid = await owner(req);
      const job = await store.get(submissionKey(uid, `${reportId(req.params.id)}:final`));
      if (!job) { res.status(404).json({ state: "missing" }); return; }
      res.setHeader("Cache-Control", "no-store");
      res.json(await batch.poll(uid, reportId(req.params.id)));
    } catch (error) {
      fail(res, error);
    }
  });
  const receive = multer({
    dest: options.uploadRoot || tmpdir(),
    limits: {
      fileSize: Math.min(
        options.maxFileBytes ?? MAX_FILE_BYTES,
        30 * 1024 * 1024,
      ),
      fields: 2,
      fieldSize: 4096,
      files: 1,
    },
  }).single("audio");
  // Old clients must not silently request a second transcription after rollout.
  router.post("/transcription/final/:id", (_req, res) => {
    res.status(410).json({ error: "Aufnahmen verwenden jetzt das Live-Transkript. Bitte die App neu laden; es wurde keine neue Transkription gestartet." });
  });
  router.post(
    "/transcription/import/:id",
    express.json({ limit: "8kb" }),
    async (req, res) => {
      let input: Readable | undefined;
      const stage = "request";
      try {
        const uid = await owner(req);
        if (!key())
          throw new ApiError(
            503,
            "Der Transkriptionsdienst ist auf diesem Server nicht eingerichtet. Die Aufnahme bleibt erhalten. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.",
          );
        const id = reportId(req.params.id);
        const storageKey = submissionKey(uid, `${id}:final`);
        const existing = await store.get(storageKey);
        if (existing && existing.state !== "retryable") {
          res.status(202).json({ state: "existing" });
          return;
        }
        const fromDrive = req.is("application/json");
        let languages: unknown;
        if (fromDrive) {
          const { driveFileId, driveAccessToken } = req.body;
          if (
            typeof driveFileId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,200}$/.test(driveFileId) ||
            typeof driveAccessToken !== "string" ||
            !driveAccessToken ||
            driveAccessToken.length > 4096
          )
            throw new ApiError(400, "CheatMeet kann die Originalaufnahme in Google Drive nicht öffnen. Prüfe, ob die Datei vorhanden und Google Drive verbunden ist.");
          languages = req.body.languages;
        } else {
          await new Promise<void>((resolve, reject) =>
            receive(req, res, (error) =>
              error
                ? reject(
                    new ApiError(
                      (error as any).code === "LIMIT_FILE_SIZE" ? 413 : 400,
                      "CheatMeet konnte die Audiodatei nicht empfangen. Sichere größere Aufnahmen zuerst in Google Drive und versuche es dann erneut.",
                    ),
                  )
                : resolve(),
            ),
          );
          if (!req.file?.size || !isAudioMimeType(req.file.mimetype))
            throw new ApiError(
              415,
              "Wähle eine Audiodatei, z. B. MP3, M4A oder WAV.",
            );
          try {
            languages = JSON.parse(req.body.languages || "null");
          } catch {
            /* validated below */
          }
        }
        if (!validLanguages(languages))
          throw new ApiError(400, "Bitte die erwarteten Sprachen auswählen.");
        if (fromDrive) {
          // The only credential sent to Google is the caller's short-lived Drive
          // grant. Neither that credential nor a private Drive URL reaches ASR.
          const media = await providerFetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(req.body.driveFileId)}?alt=media`,
            {
              headers: { Authorization: `Bearer ${req.body.driveAccessToken}` },
              signal: AbortSignal.timeout(300000),
            },
          );
          if (!media.ok || !media.body)
            throw new ApiError(
              502,
              "CheatMeet konnte die gespeicherte Aufnahme nicht aus Google Drive laden. Prüfe die Drive-Verbindung und ob die Datei noch im Meeting-Ordner liegt.",
            );
          input = Readable.fromWeb(media.body as any);
        } else input = createReadStream(req.file!.path);
        await batch.start(uid, id, languages, input, { storage: 'google', ownerLabel: usageOwnerLabel(req, uid) });
        res.status(202).json({ state: "processing" });
      } catch (error) {

        fail(res, error, (error as { failureStage?: string }).failureStage || stage);
      } finally {
        input?.destroy();
        if (req.file) await rm(req.file.path, { force: true }).catch(() => {});
      }
    },
  );
  return router;
}
