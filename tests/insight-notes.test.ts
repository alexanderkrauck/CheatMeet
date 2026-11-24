import { expect, it } from "vitest";
import {
  applyInsightUpdate,
  insightNotes,
  validateAskAnswer,
  validateAskTurns,
  validateInsightUpdate,
  validateInsights,
  validateMeetingContext,
  type MeetingInsights,
} from "../shared/analysis";

const notes: MeetingInsights = {
  prompts: ["Zuständigkeit für den Rollout klären"],
  questions: ["Wer übernimmt das Protokoll?", "Kostenschätzung bis Freitag?"],
  actions: ["Alex schickt die Folien"],
  decisions: ["Start im Januar"],
  terms: [{ term: "SLO", explanation: "Zielvorgabe für Verfügbarkeit." }],
};

it("keeps earlier notes, removes what the new part settled and adds new items once", () => {
  const next = applyInsightUpdate(notes, validateInsightUpdate({
    resolved: ["F1", "V1", "E1"],
    questions: ["Bis wann brauchst du die Zahlen?"],
    actions: ["alex schickt die folien."],
    decisions: ["Start im Februar"],
    prompts: ["Budgetfreigabe ansprechen"],
    terms: [{ term: "slo", explanation: "Noch einmal erklärt." }, { term: "EBITDA", explanation: "Ergebnis vor Zinsen, Steuern und Abschreibungen." }],
  }));
  expect(next).toEqual({
    prompts: ["Budgetfreigabe ansprechen"],
    questions: ["Kostenschätzung bis Freitag?", "Bis wann brauchst du die Zahlen?"],
    actions: ["Alex schickt die Folien"],
    decisions: ["Start im Februar"],
    terms: [notes.terms[0], { term: "EBITDA", explanation: "Ergebnis vor Zinsen, Steuern und Abschreibungen." }],
  });
  // Nothing new said: the notes stay exactly as they were.
  expect(applyInsightUpdate(notes, validateInsightUpdate({}))).toEqual(notes);
});

it("reads a label however the model writes it and ignores what it cannot place", () => {
  const update = validateInsightUpdate({ resolved: ["f 2", "F2: Kostenschätzung", " Z01 ", "X9", "F123", 7, "erledigt"] });
  expect(update.resolved).toEqual(["F2", "F2", "Z1"]);
  // A label beyond the list changes nothing.
  expect(applyInsightUpdate(notes, validateInsightUpdate({ resolved: ["E9"] })).decisions).toEqual(notes.decisions);
  // Two digits name the tenth and the twentieth item, not the first and the second.
  const many = validateInsights({
    decisions: Array.from({ length: 12 }, (_, index) => `Entscheidung ${index + 1}`),
    actions: Array.from({ length: 20 }, (_, index) => `Zusage ${index + 1}`),
  });
  const after = applyInsightUpdate(many, validateInsightUpdate({ resolved: ["E10", "Z20"] }));
  expect(after.decisions).toHaveLength(11);
  expect(after.decisions).not.toContain("Entscheidung 10");
  expect(after.decisions).toContain("Entscheidung 1");
  expect(after.actions).not.toContain("Zusage 20");
  expect(after.actions).toContain("Zusage 2");
  // One stretch of talk settles a few items, never the whole notes.
  expect(validateInsightUpdate({ resolved: Array.from({ length: 30 }, (_, index) => `Z${index + 1}`) }).resolved).toHaveLength(12);
});

it("lets the newest notes win at the limits and never takes a long list from one answer", () => {
  const many = Array.from({ length: 30 }, (_, index) => `Entscheidung ${index + 1}`);
  expect(validateInsights({ decisions: many }).decisions).toEqual(many.slice(-20));
  expect(validateInsightUpdate({ decisions: many, prompts: many }))
    .toMatchObject({ decisions: many.slice(0, 6), prompts: many.slice(0, 2) });
  const full = applyInsightUpdate(validateInsights({ decisions: many }), validateInsightUpdate({ decisions: ["Die neueste"] }));
  expect(full.decisions).toHaveLength(20);
  expect(full.decisions.at(-1)).toBe("Die neueste");
  expect(validateInsights({ questions: ["  viel   Leerraum \n hier  ", "x".repeat(900)] }).questions)
    .toEqual(["viel Leerraum hier", "x".repeat(300)]);
});

it("takes only well-formed context, earlier exchanges and answers from a request or a model", () => {
  // Who the user is: bounded, quotes and line breaks removed, unknown values dropped.
  expect(validateMeetingContext({ title: ' Budget\n"Q4" ', me: "x".repeat(200), mic: "phone", owner: "eve" }))
    .toEqual({ title: "Budget Q4", me: "x".repeat(80) });
  expect(validateMeetingContext({ mic: "device", me: 7 })).toEqual({ mic: "device" });
  expect(validateMeetingContext(null)).toEqual({});
  expect(validateMeetingContext("Budget")).toEqual({});
  // Earlier exchanges: complete pairs only, cut, the last four.
  const long = Array.from({ length: 5 }, (_, n) => ({ question: `q${n} ${"?".repeat(700)}`, answer: "!".repeat(1500) }));
  const turns = validateAskTurns([{ question: "a", answer: "b" }, null, "text", { question: 5, answer: "x" }, { question: "leer", answer: " " }, ...long]);
  expect(turns).toHaveLength(4);
  expect(turns[0].question.startsWith("q1 ")).toBe(true);
  expect(turns.every((turn) => turn.question.length === 600 && turn.answer.length === 1200)).toBe(true);
  expect(validateAskTurns({ question: "a", answer: "b" })).toEqual([]);
  // A model answer: text and one of the three sources, nothing else.
  expect(validateAskAnswer({ answer: " Ja. ", basis: "guess", extra: true })).toEqual({ answer: "Ja." });
  expect(validateAskAnswer({ answer: 42, basis: "both" })).toEqual({ answer: "", basis: "both" });
  expect(validateAskAnswer(null)).toEqual({ answer: "" });
});

it("shows the model the notes under the labels it answers with", () => {
  expect(insightNotes(notes, "Alex")).toBe([
    "Offene Fragen an Alex:\nF1: Wer übernimmt das Protokoll?\nF2: Kostenschätzung bis Freitag?",
    "Zusagen, die Alex gemacht hat:\nZ1: Alex schickt die Folien",
    "Entscheidungen:\nE1: Start im Januar",
    "Vorschläge:\nV1: Zuständigkeit für den Rollout klären",
    "Bereits erklärte Begriffe: SLO",
  ].join("\n\n"));
  expect(insightNotes(notes, "Alex", true)).toContain("Erklärte Begriffe:\nSLO: Zielvorgabe für Verfügbarkeit.");
  expect(insightNotes(validateInsights({}))).toBe("");
});
