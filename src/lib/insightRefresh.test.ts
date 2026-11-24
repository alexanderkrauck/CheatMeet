import { afterEach, expect, it, vi } from "vitest";
import type { MeetingInsights } from "../../shared/analysis";
import type { MeetingTranscript, SpeechTurn } from "../../shared/transcription";
import { insightNotesFor, pendingSpeech, startInsightRefresh, type InsightInput } from "./insightRefresh";

afterEach(() => vi.useRealTimers());

type Request = (input: InsightInput) => Promise<MeetingInsights>;
const notes = (over: Partial<MeetingInsights> = {}): MeetingInsights =>
  ({ prompts: [], questions: [], actions: [], decisions: [], terms: [], ...over });
/** A live turn as the recorder produces it: source:session:turn:firstWord. */
const turn = (n: number, text: string, final = true, word = 0): SpeechTurn =>
  ({ id: `mic:0:${n}:${word}`, startMs: n * 10_000 + word, endMs: n * 10_000 + word + 4_000, speaker: "mic:A", text, final });
const speechOf = (turns: SpeechTurn[]): MeetingTranscript =>
  ({ provider: "assemblyai", phase: "live", languages: ["de"], turns, speakerNames: { "mic:A": "Alex" } });
const asked = "Kannst du die Kostenschätzung bis Freitag schicken?";
const start = (key: string, read: () => { speech?: MeetingTranscript; transcript: string }, request: Request) => {
  const received = vi.fn(), failed = vi.fn(), thinking = vi.fn();
  return { received, failed, thinking, stop: startInsightRefresh({ key, read, request, received, thinking, failed }) };
};

it("sends only what the notes have not taken in yet, with the notes and what came before", async () => {
  vi.useFakeTimers();
  let speech = speechOf([turn(1, asked), turn(2, "Ja, das mache ich."), turn(3, "Und dann noch", false)]);
  const first = notes({ questions: ["Kostenschätzung bis Freitag schicken?"] });
  const request = vi.fn<Request>().mockResolvedValueOnce(first).mockResolvedValue(notes());
  const h = start("new-only", () => ({ speech, transcript: "" }), request);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(1);
  const opening = request.mock.calls[0][0];
  expect(opening.transcript).toContain(`(Mikrofon · Alex) ${asked}`);
  expect(opening.transcript).not.toContain("Und dann noch");
  expect(opening.live).toContain("Und dann noch");
  expect(opening).toMatchObject({ before: "", state: notes() });
  expect(h.received).toHaveBeenCalledWith(first);
  expect(h.thinking).toHaveBeenLastCalledWith(false);

  speech = speechOf([turn(1, asked), turn(2, "Ja, das mache ich."), turn(3, "Und dann noch die Termine."), turn(4, "Die Migration startet im Januar.")]);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(request).toHaveBeenCalledTimes(2);
  const next = request.mock.calls[1][0];
  expect(next.transcript).toContain("Die Migration startet im Januar.");
  expect(next.transcript).toContain("Und dann noch die Termine.");
  expect(next.transcript).not.toContain("Kostenschätzung");
  expect(next.before).toContain("Ja, das mache ich.");
  expect(next.live).toBe("");
  expect(next.state).toEqual(first);
  h.stop();
});

it("does not send evaluated speech again when a speaker revision splits it, nor a few stray words", async () => {
  vi.useFakeTimers();
  let speech = speechOf([turn(1, asked)]);
  const request = vi.fn<Request>(async () => notes());
  const h = start("revision", () => ({ speech, transcript: "" }), request);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(1);
  // The same provider turn, regrouped under two speakers, plus "Ja." on its own.
  speech = speechOf([turn(1, "Kannst du die Kostenschätzung"), { ...turn(1, "bis Freitag schicken?", true, 2_000), speaker: "mic:B" }, turn(2, "Ja.")]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(request).toHaveBeenCalledTimes(1);
  h.stop();
});

it("keeps refused speech pending and slows down while requests keep failing", async () => {
  vi.useFakeTimers();
  let speech = speechOf([turn(1, asked)]);
  const request = vi.fn<Request>().mockRejectedValue(new Error());
  const h = start("failing", () => ({ speech, transcript: "" }), request);
  await vi.advanceTimersByTimeAsync(600_000);
  // 0 s, 45 s, 135 s and 315 s, instead of every 45 s (14 requests).
  expect(request).toHaveBeenCalledTimes(4);
  expect(h.failed).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1_300_000);
  // Then 675 s, 1275 s and 1875 s: never rarer than every ten minutes.
  expect(request).toHaveBeenCalledTimes(7);
  speech = speechOf([turn(1, asked), turn(2, "Ja, das mache ich bis Freitag.")]);
  request.mockResolvedValue(notes({ actions: ["Alex schickt die Kostenschätzung bis Freitag."] }));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(8);
  // Nothing was lost while the service refused: both turns go out together.
  expect(request.mock.calls[7][0].transcript).toContain(asked);
  expect(request.mock.calls[7][0].transcript).toContain("Ja, das mache ich bis Freitag.");
  // A success restores the normal pace.
  speech = speechOf([...speech.turns, turn(3, "Dann sind wir für heute durch.")]);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(request).toHaveBeenCalledTimes(9);
  h.stop();
});

it("keeps the notes of a meeting when the screen is left, without a second request for the same speech", async () => {
  vi.useFakeTimers();
  const speech = speechOf([turn(1, asked)]);
  let resolve!: (value: MeetingInsights) => void;
  const request = vi.fn<Request>(() => new Promise<MeetingInsights>(r => { resolve = r; }));
  const first = start("leaving", () => ({ speech, transcript: "" }), request);
  first.stop();
  const second = start("leaving", () => ({ speech, transcript: "" }), request);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(1);
  const answer = notes({ questions: ["Kostenschätzung bis Freitag schicken?"] });
  resolve(answer);
  await vi.advanceTimersByTimeAsync(60_000);
  // The paid answer reaches the screen that is open now, not the one that is gone.
  expect(first.received).not.toHaveBeenCalled();
  expect(second.received).toHaveBeenCalledWith(answer);
  // That screen showed the request on its way and now shows it finished.
  expect(second.thinking.mock.calls).toEqual([[true], [false]]);
  expect(insightNotesFor("leaving")).toEqual(answer);
  expect(request).toHaveBeenCalledTimes(1);
  second.stop();
  expect(insightNotesFor("another meeting")).toEqual(notes());
});

it("keeps an answer that arrives while no screen is open", async () => {
  vi.useFakeTimers();
  const speech = speechOf([turn(1, asked)]);
  let resolve!: (value: MeetingInsights) => void;
  const request = vi.fn<Request>(() => new Promise<MeetingInsights>(r => { resolve = r; }));
  const gone = start("closed", () => ({ speech, transcript: "" }), request);
  await vi.advanceTimersByTimeAsync(0);
  gone.stop();
  const answer = notes({ decisions: ["Start im Januar"] });
  resolve(answer);
  await vi.advanceTimersByTimeAsync(0);
  expect(gone.received).not.toHaveBeenCalled();
  expect(insightNotesFor("closed")).toEqual(answer);
  // Coming back shows it at once and pays for nothing that was already evaluated.
  const back = start("closed", () => ({ speech, transcript: "" }), request);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(request).toHaveBeenCalledTimes(1);
  back.stop();
});

it("counts what a dropped connection left unfinished as said, and gives the context inside a long turn", () => {
  // Connection mic:0 dropped in mid-sentence; mic:2 replaced it and is speaking.
  const speech = speechOf([
    turn(1, asked),
    turn(3, "Und der Rollout beginnt dann am", false),
    { ...turn(4, "Entschuldigung, die Verbindung war kurz weg."), id: "mic:2:0:0" },
    { ...turn(5, "Also noch einmal", false), id: "mic:2:1:0" },
  ]);
  const pending = pendingSpeech(speech, new Set(["mic:0:1"]));
  expect(pending.units).toEqual(["mic:0:3", "mic:2:0"]);
  expect(pending.transcript).toContain("Und der Rollout beginnt dann am");
  expect(pending.live).toContain("Also noch einmal");
  expect(pending.live).not.toContain("Rollout");
  // An interjection that was taken in earlier lies inside a long turn that only now ended.
  const long = { ...turn(1, "Kannst du bis Freitag liefern, oder brauchst du länger dafür?"), endMs: 40_000 };
  const interjection = { ...turn(2, "Freitag schaffe ich."), id: "system:1:0:0", speaker: "system:1:A" };
  const inside = pendingSpeech(speechOf([long, interjection]), new Set(["system:1:0"]));
  expect(inside.transcript).toContain("Kannst du bis Freitag liefern");
  expect(inside.transcript).not.toContain("Freitag schaffe ich.");
  expect(inside.before).toContain("Freitag schaffe ich.");
  // Connections are numbered across both sources: a newer system connection
  // says nothing about what the microphone is still saying.
  const both = pendingSpeech(
    speechOf([turn(1, "Ich wollte noch sagen, dass", false), { ...turn(2, "Ja, verstanden, danke dir."), id: "system:1:0:0", speaker: "system:1:A" }]),
    new Set(),
  );
  expect(both.live).toContain("Ich wollte noch sagen");
  expect(both.units).toEqual(["system:1:0"]);
  // Ids that are not live ids are their own unit.
  const batch = (n: number) => ({ ...turn(n, `Satz Nummer ${n} aus einem fertigen Transkript.`), id: `batch:${n}` });
  expect(pendingSpeech(speechOf([batch(1), batch(2)]), new Set(["batch:1"])).units).toEqual(["batch:2"]);
});

it("evaluates a transcript without turns afresh, and only when it changed", async () => {
  vi.useFakeTimers();
  let transcript = "Die Frage zum Budget ist noch offen. ".repeat(4);
  const request = vi.fn<Request>(async () => notes({ questions: ["Budget?"] }));
  const h = start("plain", () => ({ transcript }), request);
  await vi.advanceTimersByTimeAsync(100_000);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toEqual({ transcript: transcript.trim(), before: "", live: "" });
  transcript += "Neue Worte.";
  await vi.advanceTimersByTimeAsync(5_000);
  expect(request).toHaveBeenCalledTimes(2);
  h.stop();
});
