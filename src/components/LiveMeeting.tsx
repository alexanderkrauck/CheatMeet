import type { MeetingTranscript } from "../../shared/transcription";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  CornerDownLeft,
  HelpCircle,
  Lightbulb,
  ListChecks,
  Loader2,
  ScrollText,
  Sparkles,
  Gavel,
} from "lucide-react";
import { MAX_ASK_CHARS, MAX_ASK_TURNS, type AskAnswer, type MeetingInsights } from "../../shared/analysis";
import TranscriptChat from "./TranscriptChat";
import AssistantGuide, { AssistantGuideToggle, guideDismissed, rememberGuide } from "./AssistantGuide";
import { askMeeting, hasInsights, headline, meetingContext, meetingInsights } from "../lib/assist";
import { auth } from "../lib/firebase";
import { ownSpeakerName } from "../lib/meetingDefaults";
import { setCaptureHint, setCaptureSpeakerName } from "../lib/capture";
import LiveSpeakers, { type SpeakerFilter } from "./LiveSpeakers";
import { insightNotesFor, startInsightRefresh } from "../lib/insightRefresh";
import { renderTranscript } from "../../shared/transcription";
import type { MeetingUsageContext } from "../lib/usageContext";

interface Exchange {
  question: string;
  answer: string;
  failed?: boolean;
  basis?: AskAnswer["basis"];
}
/** Where the model says an answer comes from (its own statement, not a check),
 * shown so general knowledge is not taken for what was said. */
const BASIS: Record<NonNullable<AskAnswer["basis"]>, string> = {
  meeting: "Aus dem Meeting",
  general: "Allgemeines Wissen, nicht aus dem Meeting",
  both: "Meeting und allgemeines Wissen",
};

function InsightGroup({
  icon,
  title,
  items,
}: {
  icon: React.ReactNode;
  title: string;
  items: string[];
}) {
  if (!items.length) return null;
  return (
    <section className="insight-group">
      <h3>
        {icon}
        {title}
      </h3>
      <ul>
        {items.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The live meeting surface: the transcript is the main content, with running
 * notes of what is being asked of you, a box for quick questions, and the way
 * to the user's own assistant for everything that needs the whole meeting.
 */
export default function LiveMeeting({
  transcript,
  speech,
  pending,
  paused,
  timer,
  startedAt,
  usage,
  title,
  sources,
  liveShare,
}: {
  transcript: string;
  speech?: MeetingTranscript;
  pending: number;
  paused: boolean;
  timer: string;
  startedAt?: string;
  usage?: MeetingUsageContext;
  title?: string;
  /** What the recorder captures: with system audio the microphone is the user's own device. */
  sources?: readonly ("mic" | "system")[];
  liveShare?: "waiting" | "listening" | "off";
}) {
  // The notes belong to the meeting and the account, not to this screen.
  const notesKey = `${auth.currentUser?.uid || ""}:${usage?.meetingId || startedAt || ""}`;
  const [tab, setTab] = useState<"transcript" | "assist">("transcript");
  const [insights, setInsights] = useState<MeetingInsights>(() => insightNotesFor(notesKey));
  const [thinking, setThinking] = useState(false);
  const [thread, setThread] = useState<Exchange[]>([]);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  const [insightError, setInsightError] = useState(false);
  const [speakerFilter, setSpeakerFilter] = useState<SpeakerFilter>("all");

  const scroller = useRef<HTMLDivElement>(null);
  const notesScroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const editingName = useRef(false);
  const latest = useRef(transcript);
  // Rendering the whole transcript is the expensive part of a live event; do it once per change.
  const rendered = useMemo(() => (speech ? renderTranscript(speech) : transcript), [speech, transcript]);
  latest.current = rendered;
  const current = useRef({ speech, title, sources, insights });
  current.current = { speech, title, sources, insights };
  // Read when a request goes out, not on every live event.
  const context = () =>
    meetingContext(
      current.current.speech,
      current.current.title,
      ownSpeakerName(auth.currentUser?.displayName),
      current.current.sources,
    );

  // Follow the conversation, unless the user has scrolled back to re-read.
  useEffect(() => {
    const node = scroller.current;
    if (node && pinned.current && !editingName.current) node.scrollTop = node.scrollHeight;
  }, [transcript]);

  useEffect(() => {
    setInsights(insightNotesFor(notesKey));
    return startInsightRefresh({
      key: notesKey,
      read: () => ({ speech: current.current.speech, transcript: latest.current }),
      request: (input) => meetingInsights({ ...input, meeting: context() }, usage),
      thinking: setThinking,
      received: (next) => {
        setInsights(next);
        setInsightError(false);
        setCaptureHint(headline(next));
      },
      failed: () => setInsightError(true),
    });
  }, [notesKey, usage?.storage]);

  // A question and its answer appear below the notes: bring them into view.
  useEffect(() => {
    const node = notesScroller.current;
    if (node && thread.length) node.scrollTop = node.scrollHeight;
  }, [thread]);

  // The way to the user's own assistant sits among the notes until it is put
  // away; nobody has to set up what already reads along.
  const [guideOpen, setGuideOpen] = useState(() => liveShare !== "listening" && !guideDismissed());
  function toggleGuide() {
    const node = notesScroller.current;
    const card = node?.querySelector(".assistant-guide");
    if (guideOpen && node && card) {
      // Scrolled out of sight, the card is brought back rather than closed unseen.
      const box = card.getBoundingClientRect(), view = node.getBoundingClientRect();
      if (box.bottom <= view.top + 24 || box.top >= view.bottom - 24) {
        node.scrollTop += box.top - view.top - 12;
        return;
      }
    }
    const open = !guideOpen;
    setGuideOpen(open);
    rememberGuide(open);
    if (!open) return;
    requestAnimationFrame(() => {
      const notes = notesScroller.current;
      const opened = notes?.querySelector(".assistant-guide");
      if (notes && opened) notes.scrollTop += opened.getBoundingClientRect().top - notes.getBoundingClientRect().top - 12;
    });
  }

  async function ask(event: React.FormEvent) {
    event.preventDefault();
    const asked = question.trim();
    if (!asked || asking) return;
    // Earlier answers travel along, so "und was heißt das für uns?" works.
    const before = thread
      .filter((item) => item.answer && !item.failed)
      .slice(-MAX_ASK_TURNS)
      .map(({ question, answer }) => ({ question, answer }));
    setQuestion("");
    setError("");
    setAsking(true);
    setThread((previous) => [...previous, { question: asked, answer: "" }]);
    try {
      const { answer, basis } = await askMeeting(
        {
          question: asked,
          transcript: latest.current,
          state: current.current.insights,
          thread: before,
          meeting: context(),
        },
        usage,
      );
      // An empty answer is shown as what it is, without a source, and does not
      // travel along with the next question as if it had been one.
      setThread((previous) =>
        previous.map((item, index) =>
          index === previous.length - 1
            ? answer
              ? { ...item, answer, basis }
              : { ...item, answer: "Dazu kam keine Antwort. Bitte noch einmal fragen.", failed: true }
            : item,
        ),
      );
    } catch (e) {
      setThread((previous) =>
        previous.map((item, index) =>
          index === previous.length - 1
            ? {
                ...item,
                answer: (e as Error).message,
                failed: true,
              }
            : item,
        ),
      );
      setError((e as Error).message);
    } finally {
      setAsking(false);
    }
  }

  return (
    <div className="live">
      <div className="live-bar">
        <span className={`live-dot ${paused ? "is-paused" : ""}`} />
        <strong>{paused ? "Pausiert" : "Live"}</strong>
        <span className="live-time">{timer}</span>
        <span className="live-sync">
          {paused
            ? "Transkription pausiert"
            : pending > 0
              ? "Live-Verbindung wird aufgebaut …"
              : speech?.liveStartDelayed ? "Live-Start leicht verzögert" : "Live-Transkript"}
        </span>
      </div>

      <div className="live-tabs" role="group" aria-label="Meeting-Ansicht">
        <button
          type="button"
          aria-pressed={tab === "transcript"}
          className={tab === "transcript" ? "active" : ""}
          onClick={() => setTab("transcript")}
        >
          <ScrollText size={16} />
          Transkript
        </button>
        <button
          type="button"
          aria-pressed={tab === "assist"}
          className={tab === "assist" ? "active" : ""}
          onClick={() => setTab("assist")}
        >
          <Sparkles size={16} />
          Assistent
          {hasInsights(insights) && <i className="live-badge" />}
        </button>
      </div>

      {headline(insights) && (
        <button className="live-suggestion" onClick={() => setTab("assist")}>
          <Sparkles size={16} />
          <span><strong>Frage oder Hinweis zum Gespräch</strong>{headline(insights)}</span>
        </button>
      )}
      {insightError && <p className="live-error" role="status">Die Notizen konnten nicht aktualisiert werden. Der nächste Versuch folgt automatisch.</p>}

      <div className="live-panes" data-tab={tab}>
        <div className="live-pane live-transcript" role="region" aria-label="Live-Transkript">
          {speech && <LiveSpeakers speech={speech} filter={speakerFilter} onFilter={setSpeakerFilter} />}
          <div className="live-transcript-scroll" ref={scroller}
            onScroll={(e) => {
              const node = e.currentTarget;
              pinned.current =
                node.scrollHeight - node.scrollTop - node.clientHeight < 80;
            }}
          >
            <TranscriptChat
              transcript={transcript}
              speech={speech}
              filter={speakerFilter}
              onRename={setCaptureSpeakerName}
              onEditing={editing => { editingName.current = editing; }}
              startedAt={startedAt}
              empty="Sobald gesprochen wird, erscheint hier das laufende Transkript. Dieses Transkript bleibt nach dem Abschluss erhalten und ist die Grundlage für die Zusammenfassung."
            />
          </div>
        </div>

        <div className="live-pane live-assist" role="region" aria-label="Meeting-Assistent">
          <div className="live-insights" ref={notesScroller}>
            {thinking && (
              <span className="live-thinking">
                <Loader2 className="spin" size={13} /> Notizen werden ergänzt …
              </span>
            )}
            {hasInsights(insights) ? (
              <>
                <InsightGroup
                  icon={<Sparkles size={15} />}
                  title="Vorschläge"
                  items={insights.prompts || []}
                />
                <InsightGroup
                  icon={<HelpCircle size={15} />}
                  title="An dich gerichtet"
                  items={insights.questions}
                />
                <InsightGroup
                  icon={<ListChecks size={15} />}
                  title="Du hast zugesagt"
                  items={insights.actions}
                />
                <InsightGroup
                  icon={<Gavel size={15} />}
                  title="Entschieden"
                  items={insights.decisions}
                />
                {insights.terms.length > 0 && (
                  <section className="insight-group">
                    <h3>
                      <Lightbulb size={15} />
                      Begriffe
                    </h3>
                    <dl>
                      {insights.terms.map((term) => (
                        <div key={term.term}>
                          <dt>{term.term}</dt>
                          <dd>{term.explanation}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                )}
              </>
            ) : (
              !thinking && (
                <p className="live-empty">
                  Hier sammeln sich Fragen an dich, deine Zusagen,
                  Entscheidungen und Begriffe, sobald es welche gibt. Sie
                  bleiben stehen, bis sie erledigt sind.
                </p>
              )
            )}

            {guideOpen && <AssistantGuide status={liveShare} />}

            {thread.map((item, index) => (
              <section className="live-exchange" key={index}>
                <p className="live-question">{item.question}</p>
                {item.answer ? (
                  <>
                    <p className={item.failed ? "live-answer is-error" : "live-answer"}>
                      {item.answer}
                    </p>
                    {item.basis && !item.failed && (
                      <p className={`live-basis is-${item.basis}`}>{BASIS[item.basis]}</p>
                    )}
                  </>
                ) : (
                  <p className="live-answer">
                    <Loader2 className="spin" size={13} /> Einen Moment …
                  </p>
                )}
              </section>
            ))}
          </div>

          <AssistantGuideToggle status={liveShare} open={guideOpen} onToggle={toggleGuide} />
          <form className="live-ask" onSubmit={ask}>
            <input
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Kurz fragen …"
              aria-label="Frage an den Meeting-Assistenten"
              aria-describedby="live-ask-hint"
              maxLength={MAX_ASK_CHARS}
            />
            <button
              type="submit"
              aria-label={asking ? "Frage wird gestellt …" : "Frage stellen"}
              disabled={asking || !question.trim()}
            >
              {asking ? (
                <Loader2 className="spin" size={17} />
              ) : (
                <CornerDownLeft size={17} />
              )}
            </button>
          </form>
          <p className="live-ask-hint" id="live-ask-hint">
            Beantwortet jede kurze Frage, etwa „Was heißt EBITDA?“. Vom Meeting
            kennt dieses Feld nur die letzten Minuten und die Notizen.
          </p>
          {error && <p className="live-error">{error}</p>}
        </div>
      </div>
    </div>
  );
}
