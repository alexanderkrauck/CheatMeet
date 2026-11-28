import express from "express";
import multer from "multer";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  GoogleGenAI,
  ThinkingLevel,
  type File as GeminiFile,
  type Part,
} from "@google/genai";
import { createRemoteJWKSet, jwtVerify } from "jose";
import firebaseConfig from "../firebase-applet-config.json";
import { generateMetered, type GeminiUsageContext } from "./geminiUsage";
import { getUsageRecorder, usageOwnerLabel } from "./usage";
import type { UsageOperation, UsageRecorder } from "../shared/usage";
import { MAX_CONSENT_TURNS } from "../shared/analysis";
import {
  CONSENT_ORDER,
  consentFacts,
  consentPartsSchema,
  consentSentences,
  validateConsentParts,
  type ConsentInput,
} from "../shared/consent";
import {
  MAX_ASK_CHARS,
  MAX_ASSIST_CONTEXT_CHARS,
  MAX_FILE_BYTES,
  MAX_QUESTION_CHARS,
  MAX_SEGMENT_BYTES,
  MAX_TRANSCRIPT_CONTEXT_CHARS,
  applyInsightUpdate,
  askSchema,
  insightNotes,
  insightUpdateSchema,
  isAudioMimeType,
  reportSchema,
  validateAnalysis,
  validateAskAnswer,
  validateAskTurns,
  validateInsightUpdate,
  validateInsights,
  validateMeetingContext,
  type AskTurn,
  type MeetingContext,
  type MeetingInsights,
} from "../shared/analysis";

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** How the speaker labels of a live transcript read, and which voice the notes are for. */
function speakerGuide(meeting: MeetingContext): string {
  const me = meeting.me;
  const lines = "Jede Zeile hat die Form [Zeit] (Quelle · Sprecher) Text.";
  const remote = "Beiträge mit „Systemaudio“ stammen von den anderen Teilnehmenden des Online-Meetings.";
  if (!me)
    return meeting.mic === "device"
      ? `${lines} Beiträge mit „Mikrofon“ kommen vom Gerät der aufnehmenden Person: in der Regel sie selbst, möglicherweise auch weitere Personen im selben Raum. ${remote}`
      : `${lines} Welche Stimme der aufnehmenden Person gehört, steht nicht fest. Ordne ihr einen Beitrag nur zu, wenn es aus dem Gespräch eindeutig hervorgeht.`;
  if (meeting.mic === "self")
    return `${lines} ${me} nimmt auf und spricht über das Mikrofon; die eigenen Beiträge stehen im Transkript unter „${me}“.`;
  if (meeting.mic === "device")
    return `${lines} ${me} nimmt auf. Beiträge mit „Mikrofon“ kommen vom Gerät von ${me}: in der Regel ${me} selbst, möglicherweise auch weitere Personen im selben Raum. ${remote}`;
  return `${lines} ${me} nimmt auf, aber welche Stimme ${me} ist, steht nicht fest. Ordne ${me} einen Beitrag nur zu, wenn der Sprecher so heißt, so angesprochen wird oder es aus dem Gespräch eindeutig hervorgeht.`;
}

/** The notes are updated from the newly said part only; the model returns changes. */
function insightsPrompt(input: {
  transcript: string;
  before: string;
  live: string;
  state: MeetingInsights;
  meeting: MeetingContext;
}): string {
  const me = input.meeting.me || "die aufnehmende Person";
  return `Du führst während eines laufenden Meetings den Merkzettel für ${me}. Du bekommst den bisherigen Merkzettel und den neuen Gesprächsabschnitt und gibst nur zurück, was sich dadurch ändert.

Wer spricht: ${speakerGuide(input.meeting)}${input.meeting.title ? `\nMeeting: „${input.meeting.title}“` : ""}

Gib zurück:
- questions (Kennung F): neue Fragen oder Bitten, die an ${me} gerichtet wurden und im neuen Abschnitt noch nicht beantwortet sind.
- actions (Kennung Z): neue Zusagen und Aufgaben, die ${me} selbst übernommen hat. Aufgaben anderer gehören nicht dazu.
- decisions (Kennung E): neue Entscheidungen und feste Vereinbarungen der Runde.
- prompts (Kennung V): höchstens zwei Punkte, die ${me} jetzt ansprechen oder nachfragen sollte: ein Widerspruch, eine ungeklärte Zuständigkeit, ein fehlender Termin. Nur wenn es wirklich hilft.
- terms: Fachbegriffe und Abkürzungen aus dem neuen Abschnitt mit einer knappen Erklärung, so wie sie im Gespräch gemeint sind. Kannst du einen internen Begriff nicht sicher erklären, lass ihn weg.
- resolved: die Kennungen (zum Beispiel "F2" oder "V1") der Merkzettel-Punkte, die der neue Abschnitt erledigt: Frage beantwortet, Vorschlag angesprochen, Zusage erfüllt oder zurückgenommen, Entscheidung ersetzt.

Regeln:
- Wiederhole nichts, was schon auf dem Merkzettel steht, und erfinde nichts.
- Lieber kein Punkt als ein belangloser: Begrüßung, Smalltalk und Technikprobleme gehören nicht auf den Merkzettel. Leere Listen sind der Normalfall.
- Jeder Punkt ist ein kurzer, für sich verständlicher Satz: Namen statt „er“ oder „sie“, und der Termin, wenn einer genannt wurde.
- Schreibe in der Sprache, in der im Meeting gesprochen wird.

Merkzettel bisher:
${insightNotes(input.state, me) || "(noch leer)"}
${input.before ? `\nSchon ausgewertet (nur zum Verständnis, die Zeiten zeigen die Reihenfolge):\n"""\n${input.before}\n"""\n` : ""}
Neuer Abschnitt:
"""
${input.transcript}
"""${input.live ? `\n\nWird gerade gesagt (noch unvollständig, nur zum Verständnis):\n"""\n${input.live}\n"""` : ""}`;
}

/** The question box answers anything; it only must not invent what was said. */
function askPrompt(input: {
  question: string;
  transcript: string;
  state: MeetingInsights;
  thread: AskTurn[];
  meeting: MeetingContext;
}): string {
  const me = input.meeting.me || "die aufnehmende Person";
  const notes = insightNotes(input.state, me, true);
  return `Du unterstützt ${me} in einem laufenden Meeting. Beantworte die Frage direkt und knapp, ohne Einleitung, in der Sprache der Frage.

- Geht es um das Meeting, antworte aus dem Merkzettel und dem Gesprächsausschnitt. Du siehst höchstens die letzten Minuten des Gesprächs, nicht unbedingt alles. Steht die Antwort dort nicht, sag das in einem Satz und rate nicht, was gesagt wurde. Nenne die Kennungen des Merkzettels (wie F1 oder Z2) nicht in der Antwort.
- Alles andere beantwortest du aus deinem Wissen: einen Begriff erklären, eine Tatsache, eine Rechnung, eine Übersetzung, einen Formulierungs- oder Antwortvorschlag, eine Einschätzung. Das Meeting ist dabei der Zusammenhang.
- "basis" sagt, woher die Antwort stammt: "meeting" aus dem Meeting, "general" aus deinem Wissen, "both" aus beidem.

Wer spricht: ${speakerGuide(input.meeting)}${input.meeting.title ? `\nMeeting: „${input.meeting.title}“` : ""}
${notes ? `\nMerkzettel:\n${notes}\n` : ""}
Gesprächsausschnitt (letzte Minuten):
"""
${input.transcript || "(Es wurde noch nichts gesagt.)"}
"""
${input.thread.length ? `\nBisheriger Chat:\n${input.thread.map((turn) => `Frage: ${turn.question}\nAntwort: ${turn.answer}`).join("\n")}\n` : ""}
Frage: ${input.question}`;
}

const keys = createRemoteJWKSet(
  new URL(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
  ),
);
export async function verifyFirebaseToken(token: string): Promise<string> {
  const projectId = process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId;
  const { payload } = await jwtVerify(token, keys, {
    algorithms: ["RS256"],
    audience: projectId,
    issuer: `https://securetoken.google.com/${projectId}`,
  });
  if (
    !payload.sub ||
    payload.sub.length > 128 ||
    typeof payload.auth_time !== "number" ||
    payload.auth_time > Date.now() / 1000
  )
    throw new Error("Invalid Firebase identity");
  return payload.sub;
}

type Client = Pick<GoogleGenAI, "files" | "models">;
type Options = {
  verifyToken?: (token: string) => Promise<string>;
  createClient?: () => Client;
  sleep?: (ms: number) => Promise<void>;
  maxFileBytes?: number;
  maxSegmentBytes?: number;
  processingAttempts?: number;
  retryAttempts?: number;
  uploadRoot?: string;
  timeoutMs?: number;
  usage?: UsageRecorder;
  usageContext?: GeminiUsageContext;
};

const recorderFor = (options: Options) => options.usage ??
  (process.env.NODE_ENV === "test" ? undefined : getUsageRecorder());
function usageContext(req: express.Request, owner: string, operation: UsageOperation, features?: string[]): GeminiUsageContext {
  const meetingId = req.get("X-CheatMeet-Meeting-ID");
  return {
    owner,
    ownerLabel: usageOwnerLabel(req, owner),
    operation,
    ...(meetingId && /^[a-zA-Z0-9_-]{1,100}$/.test(meetingId) ? { meetingId } : {}),
    storage: req.get("X-CheatMeet-Storage") === "microsoft" ? "microsoft" : "google",
    ...(features ? { features } : {}),
  };
}

class RequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const DEFAULT_MODEL = "gemini-3.7-flash";
const analysisModel = () => process.env.GEMINI_MODEL || DEFAULT_MODEL;
// Follows GEMINI_MODEL unless a separate model is configured for the segment
// path, which runs twice per 60s segment.
const fastModel = () =>
  process.env.GEMINI_FAST_MODEL || process.env.GEMINI_MODEL || DEFAULT_MODEL;

const continuationSchema = {
  type: "object",
  required: ["continuation"],
  properties: { continuation: { type: "string" } },
};

function analysisInstruction(preferences: string) {
  let instruction = "Du erstellst professionelle Meeting-Zusammenfassungen. Extrahiere einen passenden Titel, ein ausführliches Transkript (falls nicht bereits vorhanden), eine umfassende Zusammenfassung, konkrete Aufgaben (todos) und die wichtigsten Erkenntnisse (takeaways). Gib bei jeder Aufgabe die verantwortliche Person (owner) an, wenn sie im Meeting genannt wurde — benutze dafür den Sprechernamen aus dem Transkript — und ein Fälligkeitsdatum (due) im Format YYYY-MM-DD, wenn eines genannt wurde. Erfinde weder Personen noch Termine: lass die Felder weg, wenn sie nicht im Gespräch vorkommen.";
  if (preferences) instruction += `\nBeachte diese Nutzer-Präferenzen für die Zusammenfassung: ${preferences}`;
  return instruction;
}

/** Same text-only analysis owner as the HTTP route. Worker retries happen in durable tasks,
 * not three 180s provider calls in one Cloud Run request. */
export async function analyzeTranscript(transcription: string, preferences = "", options: Options = {}) {
  if (!transcription.trim()) throw new RequestError(400, "Für diese Zusammenfassung fehlt das Transkript. Öffne das Meeting und prüfe, ob ein Transkript gespeichert ist.");
  if (!options.createClient && !process.env.GEMINI_API_KEY)
    throw new RequestError(503, "Der KI-Dienst ist auf diesem Server nicht eingerichtet. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.");
  // attempts: 1 also keeps usage accounting exact: one metered call is one HTTP exchange (geminiUsage.ts).
  const client = options.createClient ? options.createClient() : new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY!, httpOptions: { timeout: options.timeoutMs ?? 120_000, retryOptions: { attempts: 1 } },
  });
  const attempts = options.retryAttempts ?? 1;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await generateMetered(client, {
        model: analysisModel(), contents: [{ role: "user", parts: [{ text: transcription }] }],
        config: {
          httpOptions: { timeout: options.timeoutMs ?? 120_000 },
          systemInstruction: analysisInstruction(preferences) + "\nGib das Transkript nicht zurück. Es ist bereits vollständig gespeichert. Erzeuge ausschließlich Titel, Zusammenfassung, Aufgaben und Erkenntnisse.",
          responseMimeType: "application/json",
          responseJsonSchema: { ...reportSchema, properties: Object.fromEntries(Object.entries(reportSchema.properties).filter(([key]) => key !== "transcription")), additionalProperties: false },
        },
      }, options.usageContext || { owner: "", operation: "summary" }, recorderFor(options));
      try { return { ...validateAnalysis(JSON.parse(response.text || "")), transcription }; }
      catch { throw new RequestError(502, "Der KI-Dienst hat keinen vollständigen Bericht geliefert. Bitte später erneut versuchen. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung."); }
    } catch (error) {
      if (error instanceof RequestError || attempt >= attempts || ![408,429,500,502,503,504].includes((error as {status?:number}).status || 0)) throw error;
      await (options.sleep || ((ms:number)=>new Promise<void>(r=>setTimeout(r,ms))))(Math.min(8000,400*2**attempt));
    }
  }
}

export function createAnalysisRouter(options: Options = {}) {
  const router = express.Router();
  const verifyToken = options.verifyToken || verifyFirebaseToken;
  const sleep =
    options.sleep ||
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxSegmentBytes = options.maxSegmentBytes ?? MAX_SEGMENT_BYTES;
  // One expensive analysis per user at a time; segment transcription is already
  // serialized by the recording client and must not be blocked by it.
  const analysing = new Set<string>();
  // One consent draft per user at a time: it is a button, not a stream.
  const drafting = new Set<string>();

  const getAi = (): Client => {
    if (!options.createClient && !process.env.GEMINI_API_KEY)
      throw new RequestError(
        503,
        "Der KI-Dienst ist auf diesem Server nicht eingerichtet. Das kannst du nicht selbst beheben. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung.",
      );
    return options.createClient
      ? options.createClient()
      : new GoogleGenAI({
          apiKey: process.env.GEMINI_API_KEY!,
          // attempts: 1 also keeps usage accounting exact, see geminiUsage.ts.
          httpOptions: { timeout: 180_000, retryOptions: { attempts: 1 } },
        });
  };

  async function authenticate(req: express.Request): Promise<string> {
    const match = /^Bearer (\S+)$/i.exec(req.headers.authorization || "");
    if (!match) throw new RequestError(401, "Bitte erneut anmelden.");
    try {
      return await verifyToken(match[1]);
    } catch {
      throw new RequestError(401, "Bitte erneut anmelden.");
    }
  }

  const receive = (limit: number) => {
    const middleware = multer({
      dest: options.uploadRoot || tmpdir(),
      limits: { fileSize: limit },
    }).single("audio");
    return (req: express.Request, res: express.Response) =>
      new Promise<void>((resolve, reject) =>
        middleware(req, res, (error) => {
          if (!error) return resolve();
          reject(
            (error as { code?: string }).code === "LIMIT_FILE_SIZE"
              ? new RequestError(413, "Die Audiodatei ist für diese Verarbeitung zu groß. Wähle eine kleinere Audiodatei.")
              : new RequestError(
                  400,
                  "CheatMeet konnte die gesendete Audiodatei nicht lesen. Wähle die Datei erneut aus und versuche es noch einmal.",
                ),
          );
        }),
      );
  };

  /**
   * Hands a local audio file to Gemini and waits until it is usable. The remote
   * handle is reported as soon as it exists so that a file which never becomes
   * active is still deleted rather than left behind on the provider.
   */
  async function uploadMedia(
    ai: Client,
    file: Express.Multer.File,
    track: (remote: GeminiFile) => void,
  ): Promise<GeminiFile> {
    let remote = await ai.files.upload({
      file: file.path,
      config: { mimeType: file.mimetype },
    });
    track(remote);
    for (
      let attempt = 0;
      remote.state === "PROCESSING" &&
      attempt < (options.processingAttempts ?? 60);
      attempt++
    ) {
      await sleep(1000);
      remote = await ai.files.get({ name: remote.name });
      track(remote);
    }
    if (remote.state !== "ACTIVE" || !remote.uri)
      throw new RequestError(
        502,
        "Der KI-Dienst konnte die Audiodatei nicht verarbeiten. Prüfe, ob sich die Datei abspielen lässt, und versuche es erneut.",
      );
    return remote;
  }

  function requireAudio(
    file: Express.Multer.File | undefined,
  ): Express.Multer.File {
    if (!file || !file.size)
      throw new RequestError(400, "Für die Transkription fehlt eine Audioaufnahme.");
    if (!isAudioMimeType(file.mimetype))
      throw new RequestError(415, "Dieses Audioformat wird nicht unterstützt. Wähle eine Audiodatei in einem anderen Format.");
    return file;
  }

  // Provider overload and rate limiting are routine on shared quota. Losing a
  // segment to one costs ~50s of speech, so transient failures are retried.
  const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
  async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
    const attempts = options.retryAttempts ?? 3;
    for (let attempt = 1; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (attempt >= attempts || !RETRYABLE.has(status ?? 0)) throw error;
        await sleep(Math.min(8000, 400 * 2 ** attempt));
      }
    }
  }

  /** Text-only assistant calls share auth, retry and context trimming. */
  async function assist<T>(
    req: express.Request,
    read: (body: Record<string, unknown>, transcript: string) => { prompt: string; schema?: object },
    parse: (text: string) => T,
    needsTranscript = true,
  ): Promise<T> {
    const owner = await authenticate(req);
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const transcript = textOf(body.transcript).trim().slice(-MAX_ASSIST_CONTEXT_CHARS);
    if (needsTranscript && !transcript)
      throw new RequestError(400, "Es liegt noch kein Transkript vor. Warte, bis die ersten gesprochenen Beiträge im Transkript erscheinen.");
    const { prompt, schema } = read(body, transcript);
    const client = getAi();
    const response = await withRetry(() =>
      generateMetered(client, {
        model: fastModel(),
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          ...(schema
            ? {
                responseMimeType: "application/json",
                responseJsonSchema: schema,
              }
            : {}),
        },
      }, usageContext(req, owner, req.path === "/ask" ? "ask" : "insights"), recorderFor(options)),
    );
    return parse(response.text || "");
  }

  /**
   * Rephrases the consent notice for the situation the user describes.
   *
   * The model may only reword: the facts come from the caller's own meeting
   * configuration, every element it omits falls back to the deterministic
   * German sentence, and the client assembles the final text itself. So the
   * worst a bad response can do is sound flat — it cannot drop the retention
   * period, the processors or the recipients out of the notice.
   */
  router.post("/consent-notice", express.json({ limit: "64kb" }), async (req, res) => {
    try {
      const owner = await authenticate(req);
      const body = req.body as { facts?: ConsentInput; instructions?: unknown };
      if (!body.facts || typeof body.facts !== "object")
        throw new RequestError(400, "CheatMeet fehlen Angaben für den Einwilligungshinweis. Die Standardfassung bleibt unverändert.");
      // Normalised server-side: consentFacts is total and applies every cap,
      // so the prompt's size is a function of the templates rather than of
      // whatever the request body happened to contain.
      const facts = consentFacts(body.facts);
      if (drafting.has(owner))
        throw new RequestError(429, "Der Einwilligungshinweis wird gerade umformuliert. Bitte warte auf das Ergebnis.");
      const instructions = (Array.isArray(body.instructions) ? body.instructions : [])
        .map((line: unknown) => String(line || "").trim())
        .filter(Boolean)
        .slice(-MAX_CONSENT_TURNS)
        .map((line: string) => line.slice(0, MAX_QUESTION_CHARS));
      const sentences = consentSentences(facts);
      const reference = CONSENT_ORDER.filter((key) => sentences[key])
        .map((key) => `${key}: ${sentences[key]}`)
        .join("\n");
      const prompt = `Du formulierst den Hinweis, mit dem eine Person die Zustimmung zur Aufzeichnung eines Gesprächs einholt.

Nicht verhandelbar:
- Du darfst ausschließlich umformulieren. Jede Angabe aus dem Referenztext bleibt erhalten: Zweck, welche Tonquellen aufgenommen werden, welche Dienste verarbeiten, wo gespeichert wird, wie lange aufbewahrt wird und wer die Zusammenfassung bekommt.
- Erfinde nichts dazu und lasse nichts weg. Keine Verharmlosung wie „nur ein kleines Tool“, keine Zusage, die im Referenztext nicht steht.
- Schreibe warm, kurz und gesprochen, so dass die Gegenseite gern zustimmt. Nenne den Nutzen für die andere Person.
- Sprache: ${facts.language === "en" ? "Englisch" : "Deutsch"}. Anrede: ${facts.address === "sie" ? "Sie" : "du"}.
- „opening“ ist ein kurzer, freundlicher Einstieg und darf leer bleiben. „ask“ endet mit einer Frage.

Beispiel für den Ton (nicht den Inhalt übernehmen):
{"opening":"Kurz vorab, bevor wir starten:","purpose":"Ich lass das Gespräch mitschreiben, dann kann ich dir zuhören statt zu tippen – und du bekommst die Zusammenfassung danach von mir."}

Referenztext (verbindliche Angaben):
"""
${reference}
"""
${instructions.length ? `\nSituation, die die aufnehmende Person beschreibt:\n"""\n${instructions.join("\n")}\n"""\n` : ""}
Gib ein JSON-Objekt mit den Feldern ${CONSENT_ORDER.join(", ")} zurück.`;

      drafting.add(owner);
      // The client gives up after 30s while the provider call may run far
      // longer; without this the retry the UI invites is refused as busy.
      req.on("close", () => drafting.delete(owner));
      try {
        const client = getAi();
        const response = await withRetry(() =>
          generateMetered(client, {
            model: fastModel(),
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: "application/json",
              responseJsonSchema: consentPartsSchema,
            },
          }, usageContext(req, owner, "consent"), recorderFor(options)),
        );
        let parsed: unknown = {};
        try {
          parsed = JSON.parse(response.text || "{}");
        } catch {
          parsed = {};
        }
        const parts = validateConsentParts(parsed);
        if (!Object.keys(parts).length)
          throw new RequestError(
            502,
            "Die neue Fassung enthält nicht alle nötigen Angaben. Du kannst den Standardtext weiter verwenden.",
          );
        // Phrasing only: the caller assembles, because the facts on screen
        // can have changed since the request was sent.
        res.json({ parts });
      } finally {
        drafting.delete(owner);
      }
    } catch (error) {
      fail(res, error, "Consent notice error");
    }
  });

  // The question box of a running meeting. It answers anything: meeting
  // questions from the notes and the recent part of the transcript (never the
  // whole meeting, so it cannot stall on a long one), everything else from
  // general knowledge, and it says which of the two an answer is.
  router.post("/ask", express.json({ limit: "1mb" }), async (req, res) => {
    try {
      const answer = await assist(
        req,
        (body, transcript) => {
          const question = textOf(body.question).trim().slice(0, MAX_ASK_CHARS);
          if (!question) throw new RequestError(400, "Bitte eine Frage eingeben.");
          return {
            prompt: askPrompt({
              question,
              transcript,
              state: validateInsights(body.state),
              thread: validateAskTurns(body.thread),
              meeting: validateMeetingContext(body.meeting),
            }),
            schema: askSchema,
          };
        },
        (text) => {
          try {
            const parsed: unknown = JSON.parse(text);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return validateAskAnswer(parsed);
            // A bare value ("42", "ja") is the answer itself.
            return { answer: typeof parsed === "string" ? parsed.trim() : parsed === null ? "" : text.trim() };
          } catch {
            // Plain text is still an answer; it just carries no basis.
            return { answer: text.trim() };
          }
        },
        false,
      );
      res.json(answer);
    } catch (error) {
      fail(res, error, "Ask error");
    }
  });

  // The running notes of a meeting: what was asked of the user, what they
  // agreed to, what was decided, and which jargon went past them. A request
  // carries the notes so far and only the newly said part; the model returns
  // changes and the merged notes go back, so nothing is regenerated and an
  // older client that sends just a transcript still gets complete notes.
  router.post("/insights", express.json({ limit: "1mb" }), async (req, res) => {
    try {
      let state = validateInsights({});
      const update = await assist(
        req,
        (body, transcript) => {
          state = validateInsights(body.state);
          return {
            prompt: insightsPrompt({
              transcript,
              before: textOf(body.before).trim().slice(-1500),
              live: textOf(body.live).trim().slice(-800),
              state,
              meeting: validateMeetingContext(body.meeting),
            }),
            schema: insightUpdateSchema,
          };
        },
        (text) => {
          try {
            return validateInsightUpdate(JSON.parse(text));
          } catch {
            // An answer that cannot be read counts as "nothing new": that part
            // of the talk is skipped rather than asked again, so a text the
            // model cannot answer never stalls the notes or is paid for twice.
            return validateInsightUpdate({});
          }
        },
      );
      res.json(applyInsightUpdate(state, update));
    } catch (error) {
      fail(res, error, "Insights error");
    }
  });

  function fail(res: express.Response, error: unknown, context: string) {
    const providerStatus = (error as { status?: number })?.status;
    // A 402 concerns CheatMeet's prepaid credit, not the person asking.
    if (
      !(error instanceof RequestError) &&
      (RETRYABLE.has(providerStatus ?? 0) || providerStatus === 402)
    ) {
      console.error(`${context}: provider unavailable (${providerStatus})`);
      res.status(503).json({
        error: providerStatus === 402
          ? "Das Guthaben von CheatMeet beim KI-Dienst ist aufgebraucht. Bitte schick dem Betreiber von CheatMeet einen Screenshot dieser Meldung."
          : providerStatus === 429
            ? "Der KI-Dienst begrenzt gerade Anfragen. Bitte später erneut versuchen."
            : "Der KI-Dienst ist gerade nicht verfügbar. Bitte später erneut versuchen.",
      });
      return;
    }
    if (!(error instanceof RequestError)) console.error(`${context}:`, error);
    res.status(error instanceof RequestError ? error.status : 500).json({
      error:
        error instanceof RequestError
          ? error.message
          : "CheatMeet konnte diese KI-Anfrage nicht abschließen. Bitte später erneut versuchen. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.",
    });
  }

  // Each segment overlaps the previous one, so the model is asked to return only
  // the part that is genuinely new. Returning a continuation instead of a rewritten
  // full transcript keeps this call's cost flat as the meeting grows.
  router.post("/transcribe-segment", async (req, res) => {
    let ai: Client | undefined;
    let remote: GeminiFile | undefined;
    let filePath: string | undefined;
    try {
      const owner = await authenticate(req);
      await receive(maxSegmentBytes)(req, res);
      // Record the temporary path before validating, so a rejected upload is
      // still removed from disk.
      if (req.file) filePath = req.file.path;
      const file = requireAudio(req.file);
      const previous = String(req.body.previousTranscript || "").slice(
        -MAX_TRANSCRIPT_CONTEXT_CHARS,
      );

      ai = getAi();
      remote = await uploadMedia(ai, file, (f) => (remote = f));
      const client = ai;
      const raw = (
        await withRetry(() =>
          generateMetered(client, {
            model: fastModel(),
            contents: [
              {
                role: "user",
                parts: [
                  {
                    fileData: {
                      fileUri: remote.uri!,
                      mimeType: remote.mimeType || file.mimetype,
                    },
                  },
                  {
                    text: "Transkribiere diese Audioaufnahme wortgetreu. Gib ausschließlich das Transkript aus, ohne Einleitung, Zeitstempel oder Erklärungen. Enthält die Aufnahme keine verständliche Sprache (Stille, Rauschen), gib nichts zurück.",
                  },
                ],
              },
            ],
            // Gemini 3 ignores temperature and warns that lowering it can make
            // the model loop -- a visible failure when transcribing. Depth is
            // controlled with thinkingLevel instead, kept low for verbatim work.
            config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
          }, usageContext(req, owner, "legacy-transcribe", ["audio-input"]), recorderFor(options)),
        )
      ).text?.trim();

      if (!raw) {
        res.json({ text: "" });
        return;
      }
      if (!previous) {
        res.json({ text: raw });
        return;
      }

      const glued = await withRetry(() =>
        generateMetered(client, {
          model: fastModel(),
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Bisheriges Transkript (Ende):\n"""\n${previous}\n"""\n\nNeues Transkript des nächsten Abschnitts, dessen Anfang sich mit dem Ende des bisherigen Transkripts überschneidet:\n"""\n${raw}\n"""\n\nGib ausschließlich den Teil des neuen Abschnitts zurück, der noch nicht im bisherigen Transkript enthalten ist. Entferne die Überschneidung vollständig, korrigiere offensichtliche Transkriptionsfehler und ändere sonst nichts am Wortlaut. Wenn der Abschnitt nichts Neues enthält, gib einen leeren Text zurück.`,
                },
              ],
            },
          ],
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: "application/json",
            responseJsonSchema: continuationSchema,
          },
        }, usageContext(req, owner, "legacy-stitch"), recorderFor(options)),
      );

      let continuation: string;
      try {
        const parsed = JSON.parse(glued.text || "");
        if (typeof parsed?.continuation !== "string") throw new Error("shape");
        continuation = parsed.continuation;
      } catch {
        // Losing the overlap is recoverable for the reader; losing speech is not.
        console.error("Segment glue returned unusable output:", glued.text);
        continuation = raw;
      }
      // Logged so a looping model can be told apart from genuine repetition
      // when a transcript comes back with a repeated passage.
      if (continuation.length > raw.length)
        console.warn(
          `Segment continuation longer than its source (${raw.length} -> ${continuation.length})`,
        );
      res.json({ text: continuation.trim() });
    } catch (error) {
      fail(res, error, "Transcribe segment error");
    } finally {
      if (remote?.name && ai)
        await ai.files.delete({ name: remote.name }).catch(() => {});
      if (filePath) await rm(filePath, { force: true }).catch(() => {});
    }
  });

  // The report is normally built from the transcript the recording already
  // assembled. Audio is only uploaded when there is no transcript at all,
  // which is the case for an imported file.
  router.post("/analyze", async (req, res) => {
    let uid: string | undefined;
    let acquired = false;
    let ai: Client | undefined;
    let remote: GeminiFile | undefined;
    let filePath: string | undefined;
    try {
      uid = await authenticate(req);
      await receive(maxFileBytes)(req, res);
      if (req.file) filePath = req.file.path;

      // Only the request that actually took the slot may release it.
      if (analysing.has(uid))
        throw new RequestError(
          429,
          "Es läuft bereits eine Analyse. Bitte kurz warten.",
        );
      analysing.add(uid);
      acquired = true;

      const transcription = String(req.body.transcription || "").trim();
      const preferences = String(req.body.preferences || "").trim();
      if (!transcription && !req.file)
        throw new RequestError(
          400,
          "Weder Audio noch Transkription vorhanden.",
        );

      if (transcription) {
        const result = await analyzeTranscript(transcription, preferences, { ...options, usageContext: usageContext(req, uid, "summary"), retryAttempts: options.retryAttempts ?? 3 });
        res.json(result);
        return;
      }
      const systemInstruction = analysisInstruction(preferences);

      const parts: Part[] = [];
      if (transcription) parts.push({ text: transcription });
      if (!transcription) {
        const file = requireAudio(req.file);
        ai = getAi();
        remote = await uploadMedia(ai, file, (f) => (remote = f));
        parts.push({
          fileData: {
            fileUri: remote.uri!,
            mimeType: remote.mimeType || file.mimetype,
          },
        });
        parts.push({
          text: "Analysiere dieses Meeting-Audio. Erstelle ein detailliertes Transkript und extrahiere die wichtigsten Informationen wie oben beschrieben.",
        });
      }

      if (!ai) ai = getAi();
      const client = ai;
      const response = await withRetry(() =>
        generateMetered(client, {
          model: analysisModel(),
          contents: [{ role: "user", parts }],
          config: {
            systemInstruction,
            // Summarising is the one reasoning-heavy call; leave thinking depth
            // at the model's default.
            responseMimeType: "application/json",
            responseJsonSchema: reportSchema,
          },
        }, usageContext(req, uid, "summary", ["audio-input"]), recorderFor(options)),
      );

      let result;
      try {
        result = validateAnalysis(JSON.parse(response.text || ""));
      } catch {
        console.error("Analysis validation failed:", response.text);
        throw new RequestError(
          502,
          "Der KI-Dienst hat keinen vollständigen Bericht geliefert. Bitte später erneut versuchen. Bleibt das Problem bestehen, schick bitte dem Betreiber von CheatMeet einen Screenshot dieser Meldung.",
        );
      }
      // A transcript supplied by the recording is authoritative over any
      // shortened version the summarising model may echo back.
      res.json(transcription ? { ...result, transcription } : result);
    } catch (error) {
      fail(res, error, "Analyze error");
    } finally {
      if (uid && acquired) analysing.delete(uid);
      if (remote?.name && ai)
        await ai.files.delete({ name: remote.name }).catch(() => {});
      if (filePath) await rm(filePath, { force: true }).catch(() => {});
    }
  });

  return router;
}
