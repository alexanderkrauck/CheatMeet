/** Audio container types both the import picker and the upload endpoints accept. */
export const AUDIO_MIME_TYPES = [
  "audio/webm",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/aac",
  "audio/flac",
  "audio/x-flac",
] as const;

/** Gemini's Files API accepts up to 2 GB. Recording is not cut short below that. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;

/** One transcription segment is bounded by wall-clock length, not by meeting length. */
export const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;

/** The glue step only ever needs the tail of the running transcript. */
export const MAX_TRANSCRIPT_CONTEXT_CHARS = 4000;

export function isAudioMimeType(mime: string): boolean {
  return (AUDIO_MIME_TYPES as readonly string[]).includes(
    mime.split(";")[0].trim().toLowerCase(),
  );
}

/**
 * An extracted task. A bare sentence in a list is something you read once and
 * lose; who owes it and by when is what makes it actionable — and both are
 * usually said out loud in the meeting.
 */
export interface Todo {
  text: string;
  /** A speaker name from this meeting, only when it was actually stated. */
  owner?: string;
  /** ISO calendar day (YYYY-MM-DD), only when a date was actually stated. */
  due?: string;
  /** Ticked by the user afterwards; never written by the model. */
  done?: boolean;
}

const ISO_DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * Reports written before to-dos had structure hold plain strings, and nothing
 * migrates stored documents, so every read normalises instead.
 */
export function asTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item): Todo | null => {
      if (typeof item === "string")
        return item.trim() ? { text: item.trim() } : null;
      if (!item || typeof item !== "object") return null;
      const t = item as Record<string, unknown>;
      const text = String(t.text ?? "").trim();
      if (!text) return null;
      const owner = String(t.owner ?? "").trim();
      const due = String(t.due ?? "").trim();
      return {
        text,
        ...(owner ? { owner: owner.slice(0, 80) } : {}),
        ...(ISO_DAY.test(due) ? { due } : {}),
        ...(t.done === true ? { done: true } : {}),
      };
    })
    .filter((t): t is Todo => t !== null);
}

export const reportSchema = {
  type: "object",
  required: ["title", "summary", "todos", "takeaways"],
  properties: {
    title: { type: "string" },
    transcription: {
      type: "string",
      description:
        "Das vollständige, detaillierte Transkript des Meetings (jedes gesprochene Wort)",
    },
    summary: { type: "string" },
    todos: {
      type: "array",
      items: {
        type: "object",
        required: ["text"],
        properties: {
          text: { type: "string", description: "Die Aufgabe in einem Satz" },
          owner: {
            type: "string",
            description:
              "Name der verantwortlichen Person, nur wenn im Meeting genannt. Sonst weglassen.",
          },
          due: {
            type: "string",
            description:
              "Fälligkeitsdatum als YYYY-MM-DD, nur wenn im Meeting genannt. Sonst weglassen.",
          },
        },
      },
    },
    takeaways: { type: "array", items: { type: "string" } },
  },
};

export interface AnalysisResult {
  title: string;
  summary: string;
  transcription: string;
  todos: Todo[];
  takeaways: string[];
}

export function validateAnalysis(value: unknown): AnalysisResult {
  const v = value as Record<string, unknown> | null;
  if (
    !v ||
    typeof v.title !== "string" ||
    !v.title.trim() ||
    typeof v.summary !== "string" ||
    !Array.isArray(v.todos) ||
    !Array.isArray(v.takeaways)
  )
    throw new Error(
      "Die KI hat keinen vollständigen Bericht geliefert. Bitte erneut versuchen.",
    );
  return {
    title: v.title,
    summary: v.summary,
    transcription: typeof v.transcription === "string" ? v.transcription : "",
    todos: asTodos(v.todos),
    takeaways: v.takeaways.map(String),
  };
}

export function audioExtension(mime: string) {
  return mime.includes("flac")
    ? "flac"
    : mime.includes("aac")
      ? "aac"
      : mime.includes("mp4")
        ? "m4a"
        : mime.includes("ogg")
          ? "ogg"
          : mime.includes("wav")
            ? "wav"
            : mime.includes("mpeg")
              ? "mp3"
              : "webm";
}

/** The assistant only ever reasons over the recent part of a long meeting. */
export const MAX_ASSIST_CONTEXT_CHARS = 12000;
/** How many lines of the consent mini-chat travel with a draft request. */
export const MAX_CONSENT_TURNS = 6;
export const MAX_QUESTION_CHARS = 500;
/** A question to the live assistant; it may quote a paragraph to rephrase. */
export const MAX_ASK_CHARS = 2000;
/** Earlier exchanges that travel with a follow-up question. */
export const MAX_ASK_TURNS = 4;

export interface MeetingInsights {
  /** Things worth raising next, offered without being asked. */
  prompts?: string[];
  /** Questions that were put to the user and are still unanswered. */
  questions: string[];
  /** Things the user appears to have committed to. */
  actions: string[];
  decisions: string[];
  /** Jargon or acronyms used in the meeting, with a short gloss. */
  terms: { term: string; explanation: string }[];
}

/**
 * The notes are kept for the whole meeting and updated, never regenerated: the
 * model sees them together with the newly said part and returns only changes.
 */
export const INSIGHT_LIMITS = { prompts: 3, questions: 8, actions: 20, decisions: 20, terms: 20 } as const;
/** How the model refers to a noted item, e.g. "F2": Frage, Zusage, Entscheidung, Vorschlag. */
export const INSIGHT_LABELS = { questions: "F", actions: "Z", decisions: "E", prompts: "V" } as const;
type InsightList = keyof typeof INSIGHT_LABELS;

/** What one newly said part of a meeting changes on the notes. */
export interface InsightUpdate extends MeetingInsights {
  prompts: string[];
  /** Labels of noted items the new part settles: answered, raised, done or replaced. */
  resolved: string[];
}

const strings = { type: "array", items: { type: "string" } };
export const insightUpdateSchema = {
  type: "object",
  required: ["questions", "actions", "decisions", "prompts", "terms", "resolved"],
  properties: {
    questions: strings,
    actions: strings,
    decisions: strings,
    prompts: strings,
    terms: {
      type: "array",
      items: {
        type: "object",
        required: ["term", "explanation"],
        properties: {
          term: { type: "string" },
          explanation: { type: "string" },
        },
      },
    },
    resolved: strings,
  },
};

const stringList = (value: unknown, limit: number, keep: "first" | "last" = "first"): string[] => {
  const items = Array.isArray(value)
    ? value.map((item) => String(item ?? "").replace(/\s+/g, " ").trim().slice(0, 300)).filter(Boolean)
    : [];
  return keep === "last" ? items.slice(-limit) : items.slice(0, limit);
};
const termList = (value: unknown, limit: number, keep: "first" | "last" = "first") => {
  const items = Array.isArray(value)
    ? value
        .map((item) => {
          const t = (item ?? {}) as Record<string, unknown>;
          return {
            term: String(t.term ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
            explanation: String(t.explanation ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
          };
        })
        .filter((t) => t.term && t.explanation)
    : [];
  return keep === "last" ? items.slice(-limit) : items.slice(0, limit);
};

/** The notes of a meeting; the newest entries win when a list is over its limit. */
export function validateInsights(value: unknown): MeetingInsights {
  const v = (value ?? {}) as Record<string, unknown>;
  return {
    prompts: stringList(v.prompts, INSIGHT_LIMITS.prompts, "last"),
    questions: stringList(v.questions, INSIGHT_LIMITS.questions, "last"),
    actions: stringList(v.actions, INSIGHT_LIMITS.actions, "last"),
    decisions: stringList(v.decisions, INSIGHT_LIMITS.decisions, "last"),
    terms: termList(v.terms, INSIGHT_LIMITS.terms, "last"),
  };
}

/** One model answer. A single stretch of talk never justifies a long list. */
export function validateInsightUpdate(value: unknown): InsightUpdate {
  const v = (value ?? {}) as Record<string, unknown>;
  return {
    prompts: stringList(v.prompts, 2),
    questions: stringList(v.questions, 6),
    actions: stringList(v.actions, 6),
    decisions: stringList(v.decisions, 6),
    terms: termList(v.terms, 6),
    // "F2", "f 2" or "F2: Kostenschätzung" all name the second noted question.
    // Bounded like the additions: one stretch of talk never clears the notes.
    resolved: stringList(v.resolved, 12).flatMap((label) => {
      const named = /^\W*([FZEV])\s*0*(\d{1,2})(?!\d)/i.exec(label);
      return named ? [`${named[1].toUpperCase()}${named[2]}`] : [];
    }),
  };
}

const sameText = (a: string, b: string) => {
  const key = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return key(a) === key(b);
};

/** The notes after one update: settled items leave, new ones are appended once. */
export function applyInsightUpdate(state: MeetingInsights, update: InsightUpdate): MeetingInsights {
  const settled = new Set(update.resolved);
  const merge = (name: InsightList) => {
    const kept = (state[name] || []).filter((_, index) => !settled.has(`${INSIGHT_LABELS[name]}${index + 1}`));
    for (const item of update[name] || [])
      if (!kept.some((old) => sameText(old, item))) kept.push(item);
    return kept.slice(-INSIGHT_LIMITS[name]);
  };
  const terms = [...state.terms];
  for (const term of update.terms)
    if (!terms.some((old) => sameText(old.term, term.term))) terms.push(term);
  return {
    prompts: merge("prompts"),
    questions: merge("questions"),
    actions: merge("actions"),
    decisions: merge("decisions"),
    terms: terms.slice(-INSIGHT_LIMITS.terms),
  };
}

/** The notes as the model reads them; these labels are what `resolved` names.
 * The question box also gets the explanations, the update only the term names. */
export function insightNotes(state: MeetingInsights, me = "die aufnehmende Person", explained = false): string {
  const block = (title: string, name: InsightList) => {
    const items = state[name] || [];
    return items.length
      ? `${title}:\n${items.map((item, index) => `${INSIGHT_LABELS[name]}${index + 1}: ${item}`).join("\n")}`
      : "";
  };
  return [
    block(`Offene Fragen an ${me}`, "questions"),
    block(`Zusagen, die ${me} gemacht hat`, "actions"),
    block("Entscheidungen", "decisions"),
    block("Vorschläge", "prompts"),
    !state.terms.length ? ""
      : explained ? `Erklärte Begriffe:\n${state.terms.map((t) => `${t.term}: ${t.explanation}`).join("\n")}`
      : `Bereits erklärte Begriffe: ${state.terms.map((t) => t.term).join(", ")}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Who the notes are for and how the speaker labels of a live transcript read. */
export interface MeetingContext {
  title?: string;
  /** The recording person's name as the transcript shows it. */
  me?: string;
  /** self: one person on the microphone, named `me`. device: microphone next
   * to shared system audio. room: every voice arrives on the one microphone. */
  mic?: "self" | "device" | "room";
}
export function validateMeetingContext(value: unknown): MeetingContext {
  const v = (value ?? {}) as Record<string, unknown>;
  const clean = (text: unknown, limit: number) =>
    typeof text === "string" ? text.replace(/[\s"„“”«»]+/g, " ").trim().slice(0, limit) : "";
  const title = clean(v.title, 160), me = clean(v.me, 80);
  return {
    ...(title ? { title } : {}),
    ...(me ? { me } : {}),
    ...(v.mic === "self" || v.mic === "device" || v.mic === "room" ? { mic: v.mic } : {}),
  };
}

/** An answer of the question box, and whether it comes out of the meeting. */
export interface AskAnswer {
  answer: string;
  basis?: "meeting" | "general" | "both";
}
export const askSchema = {
  type: "object",
  required: ["answer", "basis"],
  properties: {
    answer: { type: "string" },
    basis: { type: "string", enum: ["meeting", "general", "both"] },
  },
};
export function validateAskAnswer(value: unknown): AskAnswer {
  const v = (value ?? {}) as Record<string, unknown>;
  return {
    answer: typeof v.answer === "string" ? v.answer.trim() : "",
    ...(v.basis === "meeting" || v.basis === "general" || v.basis === "both" ? { basis: v.basis } : {}),
  };
}
export interface AskTurn { question: string; answer: string }
export function validateAskTurns(value: unknown): AskTurn[] {
  return (Array.isArray(value) ? value : [])
    .map((item) => {
      const t = (item ?? {}) as Record<string, unknown>;
      return {
        question: typeof t.question === "string" ? t.question.trim().slice(0, 600) : "",
        answer: typeof t.answer === "string" ? t.answer.trim().slice(0, 1200) : "",
      };
    })
    .filter((t) => t.question && t.answer)
    .slice(-MAX_ASK_TURNS);
}

/**
 * A to-do as one line of text: what is owed, by whom, by when. Used by the
 * Markdown export and by the plain-text edit field, so both round-trip
 * through `parseTodoLine` without losing structure.
 */
export function formatTodoLine(todo: Todo): string {
  return [
    todo.text,
    todo.owner ? `@${todo.owner}` : "",
    todo.due ? `bis ${todo.due}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The checkbox form: the same line plus its completion state. Used by the
 * Markdown export and by the edit field, because a round trip through text
 * that cannot carry `done` silently unticks everything the user ticked.
 */
export const formatTodoEditLine = (todo: Todo) =>
  `- [${todo.done ? "x" : " "}] ${formatTodoLine(todo)}`;

/** Reads the completion state back out of a checkbox line. */
export const todoLineDone = (line: string) => /^\s*[-*]\s*\[[xX]\]/.test(line);

/** The inverse of `formatTodoLine`, so editing as text does not flatten a to-do. */
export function parseTodoLine(line: string, done = false): Todo | null {
  let rest = line.trim().replace(/^[-*]\s*(\[[ xX]\]\s*)?/, "");
  if (!rest) return null;
  // Only strip a trailing date once it is known to be a real day, or
  // "bis 2026-99-01" would vanish from the task it belongs to.
  let due: string | undefined;
  const dated = /\s\bbis\s+(\d{4}-\d{2}-\d{2})$/i.exec(rest);
  if (dated && ISO_DAY.test(dated[1])) {
    due = dated[1];
    rest = rest.slice(0, dated.index);
  }
  // The marker must open a word, so an address like anna@example.com stays
  // part of the sentence.
  let owner: string | undefined;
  const owned = /(?:^|\s)@([^@]{1,80})$/.exec(rest);
  if (owned) {
    owner = owned[1].trim();
    rest = rest.slice(0, owned.index);
  }
  const text = rest.trim();
  if (!text) return null;
  return {
    text,
    ...(owner ? { owner } : {}),
    ...(due ? { due } : {}),
    ...(done ? { done: true } : {}),
  };
}
