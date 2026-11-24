import type { MeetingInsights } from "../../shared/analysis";
import { speakerLabeler, transcriptLine, type MeetingTranscript, type SpeechTurn } from "../../shared/transcription";

/** What the notes still have to take in: only speech that was not evaluated yet. */
export interface PendingSpeech {
  /** The new finished speech, in order. */
  transcript: string;
  /** Context only: evaluated speech just before it, and the unfinished utterance. */
  before: string;
  live: string;
  /** What `transcript` covers. Marked as evaluated once the notes took it in. */
  units: string[];
  /** Spoken characters in `transcript`, without the line labels. */
  chars: number;
}

/** Live ids read source:connection:turn:firstWord. */
const LIVE_ID = /^(mic|system):(\d+):\d+:/;
/** One provider turn stays one unit, even when a later speaker revision splits
 * or relabels it. Any other id is its own unit. */
const unit = (turn: SpeechTurn) => (LIVE_ID.test(turn.id) ? turn.id.replace(/:[^:]*$/, "") : turn.id);
const tail = (text: string, limit: number) =>
  text.length <= limit ? text : text.slice(-limit).replace(/^[^\n]*\n/, "");

export function pendingSpeech(speech: MeetingTranscript, done: ReadonlySet<string>): PendingSpeech {
  const label = speakerLabeler(speech);
  const lines = (turns: SpeechTurn[]) => turns.map((turn) => transcriptLine(turn, label)).join("\n");
  const turns = [...speech.turns].sort((a, b) => a.startMs - b.startMs);
  // What a dropped connection left unfinished can no longer change: it counts
  // as said once a newer connection of the same source exists.
  const newest = new Map<string, number>();
  for (const turn of turns) {
    const live = LIVE_ID.exec(turn.id);
    if (live) newest.set(live[1], Math.max(newest.get(live[1]) ?? -1, Number(live[2])));
  }
  const finished = (turn: SpeechTurn) => {
    if (turn.final) return true;
    const live = LIVE_ID.exec(turn.id);
    return !!live && Number(live[2]) < newest.get(live[1])!;
  };
  const fresh = turns.filter((turn) => finished(turn) && !done.has(unit(turn)));
  // Context reaches to the end of the new part: an interjection that was taken
  // in earlier may be the answer to what a long turn around it asks.
  const until = fresh.reduce((end, turn) => Math.max(end, turn.endMs), -Infinity);
  return {
    transcript: lines(fresh),
    before: tail(lines(turns.filter((turn) => finished(turn) && done.has(unit(turn)) && turn.startMs < until)), 1200),
    live: tail(lines(turns.filter((turn) => !finished(turn))), 600),
    units: [...new Set(fresh.map(unit))],
    chars: fresh.reduce((sum, turn) => sum + turn.text.trim().length, 0),
  };
}

export interface InsightInput {
  transcript: string;
  before: string;
  live: string;
  /** The notes so far. Absent when the whole recent text is evaluated afresh. */
  state?: MeetingInsights;
}

/** The screen that shows a meeting's notes right now. */
interface Screen {
  received: (notes: MeetingInsights) => void;
  thinking: (busy: boolean) => void;
  failed: () => void;
}
interface Session {
  notes: MeetingInsights;
  done: Set<string>;
  /** Transcripts without turns cannot be told apart; this is the last text evaluated. */
  plain: string;
  busy: boolean;
  lastAt: number;
  failures: number;
  screen?: Screen;
}
const blank = (): MeetingInsights => ({ prompts: [], questions: [], actions: [], decisions: [], terms: [] });
// The notes belong to the meeting, not to the screen: leaving the recording
// view and coming back must neither lose them nor pay for the same speech
// again, so pace, back-off and the request in flight live here as well.
let kept: { key: string; session: Session } | undefined;
function sessionFor(key: string): Session {
  if (kept?.key !== key)
    kept = { key, session: { notes: blank(), done: new Set(), plain: "", busy: false, lastAt: -Infinity, failures: 0 } };
  return kept.session;
}
/** The notes of a meeting as last updated; empty for a meeting not seen yet. */
export const insightNotesFor = (key: string): MeetingInsights => sessionFor(key).notes;

/** Own one in-flight request per meeting, independent of renders. */
export function startInsightRefresh({ key, read, request, received, thinking, failed }: {
  key: string;
  read: () => { speech?: MeetingTranscript; transcript: string };
  request: (input: InsightInput) => Promise<MeetingInsights>;
  received: (notes: MeetingInsights) => void;
  thinking: (busy: boolean) => void;
  failed: () => void;
}) {
  const session = sessionFor(key);
  const screen: Screen = { received, thinking, failed };
  let active = true;
  // The outcome of a request goes to the screen that is open when it arrives,
  // which need not be the one that asked: the view may have been left and
  // opened again while the request was on its way.
  session.screen = screen;
  if (session.busy) thinking(true);
  // The first retry keeps the normal pace; a service that keeps refusing (quota,
  // outage) is then asked ever less often, at most every ten minutes.
  const wait = () => Math.min(600000, 45000 * 2 ** Math.max(0, session.failures - 1));
  const tick = async () => {
    if (!active || session.busy || Date.now() - session.lastAt < wait()) return;
    const { speech, transcript } = read();
    const plain = transcript.trim();
    const pending = speech ? pendingSpeech(speech, session.done) : undefined;
    // A few words ("Ja.", "Okay, gut.") are not worth a request on their own.
    if (pending ? pending.chars < 24 : plain.length < 80 || plain === session.plain) return;
    session.busy = true;
    session.lastAt = Date.now();
    thinking(true);
    try {
      const notes = await request(pending
        ? { transcript: pending.transcript, before: pending.before, live: pending.live, state: session.notes }
        : { transcript: plain, before: "", live: "" });
      session.failures = 0;
      // Kept even when no screen is open: the answer is paid for.
      session.notes = notes;
      for (const id of pending?.units || []) session.done.add(id);
      if (!pending) session.plain = plain;
      session.screen?.received(notes);
    } catch {
      session.failures++;
      session.screen?.failed();
    } finally {
      session.busy = false;
      session.screen?.thinking(false);
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), 5000);
  return () => {
    active = false;
    clearInterval(timer);
    if (session.screen === screen) session.screen = undefined;
  };
}
