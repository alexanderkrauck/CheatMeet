import { auth } from "./firebase";
import { usageHeaders, type MeetingUsageContext } from "./usageContext";
import {
  MAX_ASK_CHARS,
  MAX_ASSIST_CONTEXT_CHARS,
  validateAskAnswer,
  validateInsights,
  type AskAnswer,
  type AskTurn,
  type MeetingContext,
  type MeetingInsights,
} from "../../shared/analysis";
import { turnSource, type MeetingTranscript } from "../../shared/transcription";

/** Who the assistant works for, read off the live transcript's own labels.
 * `sources` is what the recorder captures; system audio counts from the start,
 * not only once a remote voice was transcribed. */
export function meetingContext(
  speech: MeetingTranscript | undefined,
  title: string | undefined,
  ownName: string,
  sources?: readonly ("mic" | "system")[],
): MeetingContext {
  // A confirmed single person on the microphone carries the user's own name.
  const single = !!speech?.turns.some((turn) => turn.speaker === "mic:single");
  const system = !!sources?.includes("system") || !!speech?.turns.some((turn) => turnSource(turn) === "system");
  // "Ich" is only the placeholder of an account without a name.
  const me = single ? speech?.speakerNames["mic:single"] || ownName : ownName === "Ich" ? "" : ownName;
  return {
    ...(title?.trim() ? { title: title.trim() } : {}),
    ...(me ? { me } : {}),
    mic: single ? "self" : system ? "device" : "room",
  };
}
/** Both sources can contain meeting participants. Never infer background noise
 * from the capture device or drop remote participants' questions. */
export function speechOnly(transcript: string): string {
  return transcript;
}

export const hasInsights = (insights: MeetingInsights) =>
  (insights.prompts?.length || 0) > 0 ||
  insights.questions.length > 0 ||
  insights.actions.length > 0 ||
  insights.decisions.length > 0 ||
  insights.terms.length > 0;
/** The one line shown above the panes and in the recording bar. Notes are kept
 * oldest first, so the newest suggestion (else the newest question) is last. */
export const headline = (insights: MeetingInsights) =>
  insights.prompts?.at(-1) || insights.questions.at(-1) || "";

async function post(route: string, body: unknown, timeoutMs: number, usage?: MeetingUsageContext) {
  const user = auth.currentUser;
  if (!user) throw new Error("Bitte erneut anmelden.");
  const owner = user.uid;
  const check = () => {
    if (auth.currentUser?.uid !== owner) throw new Error("Das angemeldete Konto hat sich geändert.");
  };
  const token = await user.getIdToken();
  check();
  if (!token) throw new Error("Bitte erneut anmelden.");
  const response = await fetch(`/api/${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...usageHeaders(usage),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  check();
  const data = await response.json().catch(() => ({}));
  check();
  if (!response.ok)
    throw new Error(data.error || `CheatMeet konnte die Anfrage an den Assistenten nicht abschließen. Bitte versuche es später erneut. (Technisches Detail: Status ${response.status})`);
  return data;
}

/** The server reads only the recent part; a long meeting is not uploaded whole for it. */
const recent = (transcript: string) => speechOnly(transcript).slice(-MAX_ASSIST_CONTEXT_CHARS);

/** Answers anything; a meeting question from the notes and the recent part of the transcript. */
export async function askMeeting(
  input: {
    question: string;
    transcript: string;
    state?: MeetingInsights;
    thread?: AskTurn[];
    meeting?: MeetingContext;
  },
  usage?: MeetingUsageContext,
): Promise<AskAnswer> {
  return validateAskAnswer(
    await post(
      "ask",
      {
        ...input,
        question: input.question.slice(0, MAX_ASK_CHARS),
        transcript: recent(input.transcript),
      },
      60_000,
      usage,
    ),
  );
}

/** What newly said speech changes on the running notes of a meeting. */
export interface InsightRequest {
  /** Only what was said since the notes were last updated. */
  transcript: string;
  /** Already evaluated speech just before it, for context. */
  before?: string;
  /** The unfinished utterance, for context. */
  live?: string;
  state?: MeetingInsights;
  meeting?: MeetingContext;
}

/** The notes after the server merged the changes: open questions, commitments, decisions, jargon. */
export async function meetingInsights(
  input: InsightRequest,
  usage?: MeetingUsageContext,
): Promise<MeetingInsights> {
  return validateInsights(
    await post("insights", { ...input, transcript: recent(input.transcript) }, 60_000, usage),
  );
}
