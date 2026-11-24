import { useState } from "react";
import { Link } from "react-router-dom";
import { Bot, Check, ChevronUp, Copy } from "lucide-react";

/**
 * Requests an assistant can really serve with its tools: the live transcript,
 * past meetings with summary and to-dos, and search across all of them. Each
 * one stands on its own, because it is pasted into a chat that knows nothing.
 */
export const LIVE_PROMPTS = [
  "Lies bei meinem laufenden Meeting mit: Was habe ich in den letzten zehn Minuten verpasst?",
  "Welche Fragen an mich sind in meinem laufenden Meeting noch offen, und was antworte ich am besten?",
  "Was haben wir in früheren Meetings zum Thema meines laufenden Meetings vereinbart?",
] as const;
export const ARCHIVE_PROMPTS = [
  "Fasse mein letztes Meeting zusammen und liste meine Aufgaben auf.",
  "Such in meinen Meetings, was zu … entschieden wurde.",
  "Schreib eine Follow-up-Mail zu meinem heutigen Meeting.",
  "Lies bei meinem laufenden Meeting mit und sag mir, was ich übersehen habe.",
] as const;

type Status = "waiting" | "listening" | "off";
const REMEMBERED = "cheatmeet:assistant-guide";

/** Whether the user put the guide away on this device; it then stays one line. */
export function guideDismissed(): boolean {
  try {
    return localStorage.getItem(REMEMBERED) === "closed";
  } catch {
    return false;
  }
}
export function rememberGuide(open: boolean): void {
  try {
    if (open) localStorage.removeItem(REMEMBERED);
    else localStorage.setItem(REMEMBERED, "closed");
  } catch {
    // Without storage the choice simply lasts for this screen.
  }
}

/** What a tap on a copy control did: nothing yet, copied, or refused by the browser. */
type Copied = "" | "ok" | "refused";
const copiedLabel = (copied: Copied) => (copied === "ok" ? "Kopiert" : copied === "refused" ? "Nicht kopiert" : "");
async function copyText(text: string): Promise<Copied> {
  try {
    await navigator.clipboard.writeText(text);
    return "ok";
  } catch {
    return "refused"; // said on the control, so a refusal is not mistaken for a copy
  }
}

/** Example requests; a tap copies one for pasting into the assistant. */
export function AssistantPrompts({ prompts }: { prompts: readonly string[] }) {
  const [copied, setCopied] = useState<{ index: number; result: Copied }>({ index: -1, result: "" });
  return (
    <>
      <ul className="assistant-prompts">
        {prompts.map((prompt, index) => (
          <li key={prompt}>
            <button
              type="button"
              title="In die Zwischenablage kopieren"
              onClick={async () => {
                const result = await copyText(prompt);
                setCopied({ index, result });
                setTimeout(() => setCopied((current) => (current.index === index ? { index: -1, result: "" } : current)), 2000);
              }}
            >
              <span>{prompt}</span>
              {copied.index === index ? (
                <em aria-hidden="true" className={copied.result === "refused" ? "is-refused" : undefined}>
                  {copiedLabel(copied.result)}
                </em>
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
            </button>
          </li>
        ))}
      </ul>
      {/* Always present, so a screen reader announces the change of its text. */}
      <span className="sr-only" role="status">{copiedLabel(copied.result)}</span>
    </>
  );
}

/**
 * The line above the question box that shows or hides the guide. It is always
 * there, so the way to the user's own assistant is one tap from a recording.
 */
export function AssistantGuideToggle({
  status,
  open,
  onToggle,
}: {
  status?: Status;
  open: boolean;
  onToggle: () => void;
}) {
  const listening = status === "listening";
  return (
    <button
      type="button"
      className={`assistant-guide-toggle${listening ? " is-listening" : ""}`}
      aria-expanded={open}
      aria-controls="assistant-guide"
      onClick={onToggle}
    >
      <Bot size={17} aria-hidden="true" />
      <strong>{listening ? "Dein Assistent liest live mit" : "Frag Claude, ChatGPT oder Hermes"}</strong>
      <ChevronUp size={16} aria-hidden="true" className="assistant-guide-chevron" />
    </button>
  );
}

/**
 * Points from the recording to the user's own assistant. The question box
 * there only sees the last minutes; an assistant connected over MCP reads the
 * whole meeting live and the earlier ones, so that is the place to ask. It
 * sits among the notes and scrolls with them. Without a connected assistant it
 * explains the three steps; with one it only suggests what to ask.
 */
export default function AssistantGuide({ status }: { status?: Status }) {
  const [copied, setCopied] = useState<Copied>("");
  const listening = status === "listening";
  const address = `${globalThis.location?.origin ?? ""}/api/mcp`;
  return (
    <section id="assistant-guide" className={`assistant-guide${listening ? " is-listening" : ""}`}>
      <h3>
        <Bot size={17} aria-hidden="true" />
        {listening ? "Dein Assistent liest live mit" : "Frag dein Meeting in Claude, ChatGPT oder Hermes"}
      </h3>
      <div className="assistant-guide-body">
        <p>
          {listening
            ? "Frag ihn direkt in Claude, ChatGPT oder Hermes. Er kennt das ganze Gespräch und deine früheren Meetings."
            : "Verbinde deinen Assistenten einmal mit CheatMeet. Er liest dann live mit und kennt das ganze Gespräch und deine früheren Meetings."}
        </p>
        {!listening && (
          <ol>
            <li>
              Adresse kopieren: <code>{address}</code>{" "}
              <button
                type="button"
                className="btn"
                onClick={async () => {
                  setCopied(await copyText(address));
                  setTimeout(() => setCopied(""), 2000);
                }}
              >
                {copied === "ok" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                {copiedLabel(copied) || "Kopieren"}
              </button>
              <span className="sr-only" role="status">{copiedLabel(copied)}</span>
            </li>
            <li>
              Im Assistenten als Connector (MCP-Server) hinzufügen und mit deinem
              Google- oder Microsoft-Konto anmelden.
            </li>
            <li>
              „Laufende Meetings mitlesen“ erlauben. Sobald hier „Dein Assistent
              liest live mit“ steht (das dauert bis zu einer halben Minute),
              stellst du deine Fragen einfach dort.
            </li>
          </ol>
        )}
        <p className="assistant-guide-label">
          {listening ? "Frag ihn zum Beispiel:" : "Zum Beispiel so:"}
        </p>
        <AssistantPrompts prompts={LIVE_PROMPTS} />
        <Link to="/settings#assistenten">
          {listening ? "Verbundene Assistenten verwalten" : "Verbundene Assistenten in den Einstellungen"}
        </Link>
      </div>
    </section>
  );
}
