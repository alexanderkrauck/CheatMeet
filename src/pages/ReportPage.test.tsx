import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { ReportData } from "../types";

// Execute the real page callbacks with controlled hooks and owned local IO.
const h = vi.hoisted(() => ({
  slots: [] as any[],
  cursor: 0,
  effects: [] as (() => unknown)[],
  routeId: "fixture",
  routeSearch: "",
  processing: true,
  stored: undefined as undefined | { report: ReportData; dirty: boolean },
  sibling: undefined as undefined | { report: ReportData; dirty: boolean },
  read: vi.fn(),
  job: vi.fn(),
  listener: undefined as undefined | (() => void),
  save: vi.fn(),
  calendar: vi.fn(),
  calendarGrant: vi.fn(),
  sync: vi.fn(),
  handoff: vi.fn(),
  restore: vi.fn(),
  prepare: vi.fn(),
  analyze: vi.fn(),
  download: vi.fn(),
  navigate: vi.fn(),
  storage: new Map<string, string>(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: any) => {
    const i = h.cursor++;
    if (!(i in h.slots))
      h.slots[i] = typeof initial === "function" ? initial() : initial;
    return [
      h.slots[i],
      (next: any) => {
        h.slots[i] = typeof next === "function" ? next(h.slots[i]) : next;
      },
    ];
  },
  useRef: (initial: any) => {
    const i = h.cursor++;
    return (h.slots[i] ??= { current: initial });
  },
  useEffect: (effect: () => unknown, deps?: any[]) => {
    const i = h.cursor++;
    const old = h.slots[i];
    if (!old || !deps || deps.some((d, j) => d !== old[j])) {
      h.slots[i] = deps;
      h.effects.push(effect);
    }
  },
  useMemo: (fn: () => unknown) => fn(),
  useSyncExternalStore: (_: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock("react-router-dom", () => ({
  useParams: () => ({ id: h.routeId }),
  useSearchParams: () => [new URLSearchParams(h.routeSearch), vi.fn()],
  useNavigate: () => h.navigate,
  Link: "a",
}));
vi.mock("../lib/session", () => ({
  connectGoogle: async () => "token",
  ensureDriveToken: async () => "token",
  errorMessage: (e: Error) => e.message,
}));
vi.mock("../lib/reports", () => ({
  uid: () => "owner",
  saveReport: h.save,
  getReport: async () => h.stored,
}));
vi.mock("../lib/restoreTranscript", () => ({
  restoreReportTranscript: h.restore,
}));
vi.mock("../lib/local", () => ({
  ReportConflictError: class extends Error { constructor() { super("Revision conflict"); this.name = "ReportConflictError"; } },
  getLocal: h.read,
  getDraft: async () => undefined,
  putDraft: vi.fn(),
  deleteDraft: vi.fn(async () => {}),
  watchLocalReports: (_: string, cb: () => void) => {
    h.listener = cb;
    return () => {};
  },
}));
vi.mock("../lib/calendar", () => ({
  hasAnyCalendarGrant: h.calendarGrant,
  subscribeCalendar: () => () => {},
}));
vi.mock("../lib/calendarSync", () => ({ syncReportToCalendar: h.calendar }));
vi.mock("../lib/workflow", () => ({
  syncReport: h.sync,
  backupDraft: vi.fn(),
  analyzeDraft: h.analyze,
  restoreDraft: vi.fn(),
}));
vi.mock("../lib/pipeline", () => ({
  clearJob: vi.fn(),
  jobFor: h.job,
  subscribeJobs: () => () => {},
  handoffServerProcessing: h.handoff,
  startProcessing: vi.fn(),
}));
vi.mock("../lib/serverProcessing", () => ({
  processingAvailable: async () => h.processing,
}));
vi.mock("../lib/prepareTranscript", () => ({ prepareTranscript: h.prepare }));
vi.mock("../lib/microsoft", () => ({
  ensureMicrosoftToken: async () => ({ accessToken: "token" }),
}));
vi.mock("../lib/onedrive", () => ({ downloadOneDrive: h.download }));
vi.mock("../lib/microsoftWorkflow", () => ({
  restoreMicrosoftReport: vi.fn(),
}));
vi.mock("../lib/drive", () => ({ downloadDriveFile: h.download }));
vi.mock("../lib/share", () => ({ shareReport: vi.fn() }));
vi.mock("../lib/markdown", () => ({ reportToMarkdown: () => "markdown" }));
vi.mock("../components/DeleteMeeting", () => ({ default: () => null }));
vi.mock("../components/AssignEvent", () => ({ default: () => null }));
import ReportRoute, { ReportDetail as ReportPage } from "./ReportPage";
import SpeakerEditor from "../components/SpeakerEditor";
import TranscriptTimeline from "../components/TranscriptTimeline";
import DeleteMeeting from "../components/DeleteMeeting";
import { CalendarStatus } from "../components/UI";
import MeetingAudioPlayer from "../components/MeetingAudioPlayer";
import SummaryContent from "../components/SummaryContent";
import TranscriptChat from "../components/TranscriptChat";

type Element = React.ReactElement<any>;
function nodes(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!React.isValidElement(node)) return [];
  return [node, ...nodes((node as Element).props.children)];
}
function text(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (React.isValidElement(node) && node.type === SummaryContent)
    return text(SummaryContent((node as Element).props));
  return React.isValidElement(node)
    ? text((node as Element).props.children)
    : "";
}
const fixture = (): ReportData => ({
  id: "fixture",
  title: "Fixture",
  date: "2026-11-13T10:00:00Z",
  updatedAt: "2026-11-13T12:00:00Z",
  summary: "Saved summary",
  transcription: "Original text",
  todos: [{ text: "Task", owner: "Alex" }],
  takeaways: [],
  status: "completed",
  driveSyncedAt: "2026-11-13T12:00:00Z",
  driveReportId: "json",
  rawAudioUrl: "audio",
});
let initial: ReportData;
it("drops cached playback when the saved original-audio source changes without changing the route", async () => {
  view(); await flush();
  h.download.mockResolvedValue(new Blob(["old audio"], { type: "audio/wav" }));
  await nodes(view()).find(n => n.type === MeetingAudioPlayer)!.props.onRequestPlay(0);
  expect(nodes(view()).find(n => n.type === MeetingAudioPlayer)!.props.blob).toBeInstanceOf(Blob);
  h.stored!.report = { ...h.stored!.report, rawAudioUrl: "replacement-audio", updatedAt: "replacement" };
  h.listener?.(); await flush();
  view(); await flush();
  expect(nodes(view()).find(n => n.type === MeetingAudioPlayer)!.props.blob).toBeUndefined();
});
it.each([['metadata', 'AbortError'], ['timestamp', 'AbortError'], ['metadata', 'Error'], ['timestamp', 'Error']])("ignores stale %s playback rejection after source replacement (%s)", async (entry, name) => {
  view(); await flush();
  h.download.mockResolvedValue(new Blob(['old audio'], { type: 'audio/wav' }));
  await nodes(view()).find(n => n.type === MeetingAudioPlayer)!.props.onRequestPlay(0);
  let reject!: (error: Error) => void;
  const player = { currentTime: 0, play: vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; })) };
  const tree = view();
  nodes(tree).find(n => n.props.className === 'report-audio no-print')!.props.ref.current = { querySelector: () => player };
  const audioPlayer = nodes(tree).find(n => n.type === MeetingAudioPlayer)!;
  const pending = entry === 'metadata' ? audioPlayer.props.onReady(player) : audioPlayer.props.onRequestPlay(5500);
  expect(player.play).toHaveBeenCalledTimes(1);
  h.stored!.report = { ...h.stored!.report, rawAudioUrl: 'replacement-audio', updatedAt: 'replacement' };
  h.listener?.(); await flush(); view(); await flush();
  reject(Object.assign(new Error('The old source stopped playing'), { name }));
  await pending; await flush();
  expect(text(view())).not.toContain('Wiedergabe konnte nicht gestartet werden');
  if (entry === 'metadata') expect(pending).toBeInstanceOf(Promise);
});
it("renders summary headings and lists as readable text without accepting embedded HTML", () => {
  initial.summary = "## Entscheidung\n\n**Klarer Text**\n\n- Erster Punkt\n- Zweiter <img src=x>";
  const html = renderToStaticMarkup(view());
  expect(html).toContain("<h3>Entscheidung</h3>");
  expect(html).toContain("<strong>Klarer Text</strong>");
  expect(html).toContain("<li>Erster Punkt</li>");
  expect(html).toContain("&lt;img src=x&gt;");
  expect(html).not.toContain("<img src=x>");
});
it("does not replace a newer saved report that arrived while paid confirmation was open", async () => {
  initial.driveFolderId = "folder";
  h.stored = { report: structuredClone(initial), dirty: false };
  button("Gesamte Aufnahme neu transkribieren").props.onClick();
  await flush();
  h.stored.report = { ...h.stored.report, updatedAt: "newer-human-edit", summary: "Keep the new human summary" };
  h.listener?.();
  await flush();
  const confirmation = nodes(view()).find(n => typeof n.props.onConfirm === "function")!;
  await confirmation.props.onConfirm();
  expect(h.handoff).not.toHaveBeenCalled();
  expect(h.stored.report.summary).toBe("Keep the new human summary");
});
it("offers full-audio retranscription on a completed report and hands off explicit paid intent only after confirmation", async () => {
  initial.driveFolderId = "folder";
  h.stored = { report: structuredClone(initial), dirty: false };
  const before = structuredClone(h.stored);
  button("Gesamte Aufnahme neu transkribieren").props.onClick();
  expect(h.handoff).not.toHaveBeenCalled();
  const confirmation = nodes(view()).find(n => typeof n.props.onConfirm === "function");
  expect(confirmation, "explicit paid confirmation").toBeDefined();
  await confirmation!.props.onConfirm();
  expect(h.handoff).toHaveBeenCalledWith("owner", expect.objectContaining({ id: initial.id }), {
    analyze: true,
    retranscribe: true,
    regenerate: true,
  });
  expect(h.stored).toEqual(before);
});
function view() {
  h.cursor = 0;
  return ReportPage({ report: initial });
}
async function flush() {
  for (let i = 0; i < 4; i++) {
    const effects = h.effects.splice(0);
    for (const effect of effects) effect();
    await Promise.resolve();
  }
}
function button(label: string, tree = view()) {
  const node = nodes(tree).find(
    (n) => n.type === "button" && text(n.props.children).trim() === label,
  );
  expect(node, label).toBeDefined();
  return node!;
}
function field(name: string) {
  const node = nodes(view()).find(
    (n) => n.type === "textarea" && n.props["aria-label"] === name,
  );
  expect(node, name).toBeDefined();
  return node!;
}
beforeEach(() => {
  vi.clearAllMocks();
  h.slots = [];
  h.cursor = 0;
  h.effects = [];
  h.storage.clear();
  h.listener = undefined;
  h.routeId = "fixture";
  h.routeSearch = "";
  h.processing = true;
  initial = fixture();
  h.stored = { report: structuredClone(initial), dirty: false };
  h.sibling = undefined;
  h.job.mockReturnValue(undefined);
  h.read.mockImplementation(async (_owner: string, _id: string, options?: { index: "reports" | "meetings" }) => {
    if (!options && h.sibling) throw Error("Meeting-ID mehrdeutig");
    return structuredClone([h.stored, h.sibling].find(v => v && (!options || (v.report.home ? "meetings" : "reports") === options.index)));
  });
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    confirm: vi.fn(() => true),
  });
  vi.stubGlobal("document", { title: "Meeting-Bericht · CheatMeet", activeElement: { focus: vi.fn() } });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => h.storage.get(k) ?? null,
    setItem: (k: string, v: string) => h.storage.set(k, v),
    removeItem: (k: string) => h.storage.delete(k),
  });
  h.save.mockImplementation(
    async (
      report: ReportData,
      options?: { expectedUpdatedAt?: string | null },
    ) => {
      if (
        options &&
        options.expectedUpdatedAt !== (h.stored?.report.updatedAt ?? null)
      )
        throw Object.assign(new Error("Revision conflict"), {
          name: "ReportConflictError",
        });
      h.stored = {
        report: {
          ...structuredClone(report),
          updatedAt: "2026-11-14T00:00:00Z",
        },
        dirty: false,
      };
      return null;
    },
  );
  h.sync.mockImplementation(async (report: ReportData) => {
    if (report.updatedAt !== h.stored?.report.updatedAt) throw Error("Stale archive source");
    // The archive writer's final index save advances the local revision again.
    h.stored = {
      report: { ...report, updatedAt: `${report.updatedAt}:archive` },
      dirty: false,
    };
    return { report: h.stored.report, warning: null };
  });
  h.calendar.mockResolvedValue({ calendarSyncedAt: "now" });
  h.calendarGrant.mockReturnValue(true);
});

it("replaces the start notice with the waiting message and clears it when processing resumes", async () => {
  initial = { ...fixture(), status: "analyzing", summary: "" };
  h.stored = { report: initial, dirty: false };
  view(); await flush();
  await button("Bericht erstellen").props.onClick();
  expect(h.handoff).toHaveBeenCalledTimes(1);
  expect(text(view())).toContain("auch wenn du diesen Tab schließt");

  const waiting = "CheatMeet versucht es stündlich automatisch weiter. Du musst nichts tun.";
  h.job.mockReturnValue({ reportId: initial.id, stage: "error", error: waiting, serverOwned: true });
  view(); await flush();
  const shown = text(view());
  expect(shown).toContain(waiting);
  expect(shown).toContain("Bericht noch nicht fertig");
  expect(shown).not.toContain("auch wenn du diesen Tab schließt");
  expect(shown).not.toContain("Wähle „Bericht erstellen“");

  h.job.mockReturnValue({ reportId: initial.id, stage: "analyzing", message: "Bericht wird erstellt …", serverOwned: true });
  expect(text(view())).toContain("Bericht wird erstellt …");
  expect(text(view())).not.toContain(waiting);
  await flush();
  expect(text(view())).not.toContain(waiting);

  h.stored.report = { ...initial, status: "completed", summary: "Die Zusammenfassung ist fertig." };
  h.job.mockReturnValue({ reportId: initial.id, stage: "done", serverOwned: true });
  view(); await flush();
  expect(text(view())).toContain("In Google Drive gespeichert.");
  expect(text(view())).not.toContain(waiting);
});

it("keeps a separate calendar error when background processing finishes", async () => {
  view(); await flush();
  h.calendar.mockRejectedValueOnce(Error("Der Kalender ist gerade nicht erreichbar."));
  await button("Neuen Termin anlegen").props.onClick();
  expect(text(view())).toContain("Der Kalender ist gerade nicht erreichbar.");
  h.job.mockReturnValue({ reportId: initial.id, stage: "done", serverOwned: true });
  view(); await flush();
  expect(text(view())).toContain("In Google Drive gespeichert.");
  expect(text(view())).toContain("Der Kalender ist gerade nicht erreichbar.");
});

it.each(["before", "after"])("clears a lost handoff reply arriving %s confirmed completion", async (order) => {
  initial = { ...fixture(), status: "analyzing", summary: "" };
  h.stored = { report: initial, dirty: false };
  let loseReply!: (error: Error) => void;
  h.handoff.mockImplementationOnce(() => new Promise((_resolve, reject) => { loseReply = reject; }));
  view(); await flush();
  const request = button("Bericht erstellen").props.onClick();
  await flush();
  expect(h.handoff).toHaveBeenCalledOnce();
  async function loseResponse() {
    loseReply(new TypeError("Failed to fetch"));
    await request;
  }
  if (order === "before") await loseResponse();

  h.stored.report = { ...initial, status: "completed", summary: "Saved despite the lost reply." };
  h.job.mockReturnValue({ reportId: initial.id, stage: "done", serverOwned: true });
  view(); await flush();
  h.job.mockReturnValue(undefined); // The completed job was read and cleared.
  if (order === "after") await loseResponse();

  const shown = text(view());
  expect(shown).toContain("In Google Drive gespeichert.");
  expect(shown).not.toMatch(/Failed to fetch|keine Bestätigung/);
  expect(h.handoff).toHaveBeenCalledOnce();
  expect(h.analyze).not.toHaveBeenCalled();
});

it("explains an unconfirmed start without claiming the server did not accept it", async () => {
  initial = { ...fixture(), status: "error", summary: "" };
  h.stored = { report: initial, dirty: false };
  h.handoff.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  view(); await flush();
  await button("Bericht erstellen").props.onClick();
  const shown = text(view());
  expect(shown).toContain("CheatMeet hat keine Bestätigung für den Start erhalten.");
  expect(shown).not.toContain("Failed to fetch");
  expect(h.analyze).not.toHaveBeenCalled();
});

it("does not promise a local draft for an archived OneDrive report when background processing is unavailable", async () => {
  h.processing = false;
  initial = { ...fixture(), status: "error", summary: "", driveReportId: undefined, driveSyncedAt: undefined, rawAudioUrl: undefined,
    home: { provider: "microsoft", connectionId: "archive-account", driveId: "drive", rootId: "root", rootName: "Archiv", folderId: "folder", reportId: "json" } };
  h.stored = { report: initial, dirty: false };
  view(); await flush();
  await button("Bericht erstellen").props.onClick();
  const shown = text(view());
  expect(shown).toContain("Die Verarbeitung für OneDrive ist auf diesem Server nicht eingerichtet.");
  expect(shown).not.toContain("Dein Entwurf bleibt erhalten.");
  expect(h.handoff).not.toHaveBeenCalled();
});

it("cannot publish unsaved edits through the calendar action", async () => {
  button("Bearbeiten").props.onClick();
  const calendar = button("Neuen Termin anlegen");
  expect(calendar.props.disabled).toBe(true);
  await calendar.props.onClick();
  expect(h.calendar).not.toHaveBeenCalled();
  expect(h.save).not.toHaveBeenCalled();
});

it("distinguishes manual calendar success, app-index save and pending file archive for both homes", async () => {
  for (const microsoft of [false, true]) {
    for (const existing of [false, true]) {
      h.slots = []; h.effects = []; h.calendar.mockClear(); h.sync.mockClear();
      initial = { ...fixture(), calendarEventId: existing ? "existing-event" : undefined,
        ...(microsoft ? { driveReportId: undefined, driveSyncedAt: undefined,
          home: { provider: "microsoft" as const, connectionId: "archive-account", driveId: "drive", rootId: "root", rootName: "Archiv", reportId: "json", syncedAt: "2026-11-13T12:00:00Z" } } : {}) };
      h.stored = { report: initial, dirty: false };
      h.calendar.mockResolvedValueOnce({ calendarEventId: existing ? "existing-event" : "created-event", calendarId: "team", calendarProvider: microsoft ? "microsoft" : "google", calendarSyncedAt: "now" });
      view(); await flush();
      const save = h.save.getMockImplementation()!;
      if (existing) h.save.mockImplementationOnce(async (...args: any[]) => {
        await save(...args); h.stored!.dirty = true;
        return "Cloud-Index nicht erreichbar; lokal gespeichert.";
      });
      await button(existing ? "Kalender aktualisieren" : "Neuen Termin anlegen").props.onClick();
      const message = text(view());
      expect(message).toContain(existing ? "Kalendereintrag aktualisiert." : "Termin im Kalender angelegt.");
      expect(message).toContain("auf diesem Gerät gespeichert");
      expect(message).toContain(existing ? "Cloud-Index nicht erreichbar" : "im Cloud-Index gesichert");
      expect(message).toContain("Dateiarchiv noch nicht aktualisiert");
      expect(microsoft ? h.stored!.report.home?.syncedAt : h.stored!.report.driveSyncedAt).toBeFalsy();
      expect(h.stored!.report).toMatchObject({ archiveBaseSyncedAt: "2026-11-13T12:00:00Z" });
      expect(button(microsoft ? "In OneDrive speichern" : "In Drive speichern")).toBeDefined();
      expect(h.sync).not.toHaveBeenCalled();
    }
  }
});

it("checks the linked Outlook account independently from the current reassignment picker", async () => {
  initial = { ...fixture(), calendarEventId: "event", calendarId: "primary", calendarProvider: "microsoft", calendarConnectionId: "linked-account" };
  h.stored = { report: initial, dirty: false };
  h.calendarGrant.mockImplementation((provider, connection) => provider === "microsoft" && connection === "linked-account");
  view(); await flush();
  await button("Kalender aktualisieren").props.onClick();
  expect(h.calendar).toHaveBeenCalledWith(expect.objectContaining({ calendarConnectionId: "linked-account" }));
  expect(CalendarStatus({ report: initial })).not.toBeNull();
  expect(h.calendarGrant).toHaveBeenLastCalledWith("microsoft", "linked-account");
  h.calendarGrant.mockImplementation(provider => provider === undefined);
  expect(nodes(view()).find(n => n.type === "button" && text(n.props.children).trim() === "Kalender aktualisieren")).toBeUndefined();
  expect(button("Termin zuordnen")).toBeDefined();
  expect(CalendarStatus({ report: initial })).toBeNull();
});

it("keys report editor lifetime to the exact route so another report cannot inherit its draft", () => {
  const first = ReportRoute({});
  h.routeId = "other-meeting";
  const next = ReportRoute({});
  expect(first.key).toBe("fixture");
  expect(next.key).toBe("other-meeting");
});

it("remounts equal-ID provider routes instead of carrying the sibling editor", () => {
  h.routeSearch = "index=reports";
  const google = ReportRoute({});
  h.routeSearch = "index=meetings";
  expect(ReportRoute({}).key).not.toBe(google.key);
});

it("loads, subscribes and edits only the qualified Google route with an equal-ID Microsoft sibling", async () => {
  h.routeSearch = "index=reports";
  h.sibling = { report: { ...fixture(), title: "Microsoft sibling", summary: "Other provider notes", home: { provider: "microsoft", connectionId: "c", driveId: "d", rootId: "root", rootName: "Meetings" } }, dirty: false };
  const sibling = structuredClone(h.sibling);
  const page = () => { h.cursor = 0; return ReportPage({}); };
  page(); await flush(); page(); await flush();
  expect(text(page())).toContain("Saved summary");
  h.stored!.report = { ...h.stored!.report, title: "Google update", updatedAt: "new-revision" };
  h.listener!(); await flush();
  expect(text(page())).toContain("Google update");
  expect(text(page())).not.toContain("Microsoft sibling");
  expect(h.job).toHaveBeenLastCalledWith("fixture", expect.objectContaining({ title: "Google update" }));
  expect(h.job.mock.calls.at(-1)?.[1].home).toBeUndefined();
  const checkbox = nodes(page()).find(n => n.type === "input" && n.props.type === "checkbox")!;
  await checkbox.props.onChange({ target: { checked: true } });
  expect(h.stored!.report.todos[0].done).toBe(true);
  expect(h.sibling).toEqual(sibling);
  expect(h.read.mock.calls.every(c => c[2]?.index === "reports")).toBe(true);
});

it.each(["summary", "title", "task"])("invalidates only changed calendar notes on an ordinary %s save", async kind => {
  initial = { ...fixture(), calendarEventId: "linked", calendarSyncedAt: "previous-success" };
  h.stored = { report: initial, dirty: false };
  view(); await flush();
  button("Bearbeiten").props.onClick();
  if (kind === "summary") field("Zusammenfassung bearbeiten").props.onChange({ target: { value: "Corrected notes" } });
  else if (kind === "task") field("Aufgaben bearbeiten").props.onChange({ target: { value: "Changed task @Bea bis 2026-11-20" } });
  else nodes(view()).find(n => n.type === "input" && n.props["aria-label"] === "Titel des Meetings")!.props.onChange({ target: { value: "New title" } });
  await button("Speichern").props.onClick();
  expect(h.stored!.report.calendarEventId).toBe("linked");
  expect(h.stored!.report.calendarSyncedAt).toBe(kind === "title" ? "previous-success" : undefined);
  expect(h.calendar).not.toHaveBeenCalled();
  if (kind === "summary") {
    await button("Kalender aktualisieren").props.onClick();
    expect(h.stored!.report.calendarSyncedAt).toBe("now");
    expect(h.calendar).toHaveBeenCalledWith(expect.objectContaining({ summary: "Corrected notes" }));
  }
});

it("keeps the original archive baseline across edits whose archive uploads fail for either home", async () => {
  for (const microsoft of [false, true]) {
    h.slots = []; h.effects = []; h.save.mockClear(); h.sync.mockClear();
    h.sync.mockRejectedValue(new Error("Archive offline"));
    initial = { ...fixture(), ...(microsoft ? { driveReportId: undefined, driveSyncedAt: undefined,
      home: { provider: "microsoft" as const, connectionId: "archive-account", driveId: "drive", rootId: "root", rootName: "Archiv", reportId: "json", syncedAt: fixture().driveSyncedAt } } : {}) };
    h.stored = { report: initial, dirty: false };
    view(); await flush();
    for (const summary of ["First correction", "Second correction"]) {
      button("Bearbeiten").props.onClick();
      field("Zusammenfassung bearbeiten").props.onChange({ target: { value: summary } });
      await button("Speichern").props.onClick();
      expect(h.stored!.report).toMatchObject({ summary, archiveBaseSyncedAt: "2026-11-13T12:00:00Z" });
      expect(microsoft ? h.stored!.report.home?.syncedAt : h.stored!.report.driveSyncedAt).toBeFalsy();
    }
    expect(h.sync).toHaveBeenCalledTimes(2);
  }
});

it("sets the document title from the loaded saved report, never an unpublished editor title", async () => {
  const page = () => { h.cursor = 0; return ReportPage({}); };
  page(); await flush(); page(); await flush();
  expect(document.title).toBe("Fixture · CheatMeet");
  button("Bearbeiten", page()).props.onClick();
  const title = nodes(page()).find(n => n.type === "input" && n.props["aria-label"] === "Titel des Meetings")!;
  title.props.onChange({ target: { value: "Private unsaved title" } });
  page(); await flush();
  expect(document.title).toBe("Fixture · CheatMeet");
  expect(h.save).not.toHaveBeenCalled(); expect(h.calendar).not.toHaveBeenCalled();
  expect((document.activeElement as HTMLElement)?.focus).not.toHaveBeenCalled();
  h.stored!.report = { ...h.stored!.report, title: "New saved title", updatedAt: "new-revision" };
  h.listener!(); await flush(); page(); await flush();
  expect(document.title).toBe("New saved title · CheatMeet");
});

it("marks a task tick as pending archive work without losing its canonical baseline", async () => {
  view(); await flush();
  const checkbox = nodes(view()).find(n => n.type === "input" && n.props.type === "checkbox")!;
  await checkbox.props.onChange({ target: { checked: true } });
  expect(h.stored!.report).toMatchObject({ archiveBaseSyncedAt: "2026-11-13T12:00:00Z", driveSyncedAt: "", todos: [{ text: "Task", owner: "Alex", done: true }] });
  expect(button("In Drive speichern").props.disabled).toBeFalsy();
  expect(h.sync).not.toHaveBeenCalled();
});

it("recovers an unsaved report draft after unmount/reload without changing the saved report", async () => {
  view();
  await flush();
  button("Bearbeiten").props.onClick();
  field("Zusammenfassung bearbeiten").props.onChange({
    target: { value: "Private correction" },
  });
  view();
  await flush();
  expect(h.stored!.report.summary).toBe("Saved summary");
  expect(h.save).not.toHaveBeenCalled();
  h.slots = [];
  h.effects = [];
  view();
  await flush();
  expect(field("Zusammenfassung bearbeiten").props.value).toBe(
    "Private correction",
  );
  expect(text(view())).toContain("wiederhergestellt");
});

it("subscribes to exact local revisions, preserves a conflicted draft and patches tasks on the latest report", async () => {
  view();
  await flush();
  h.stored!.report = {
    ...h.stored!.report,
    title: "Other tab",
    updatedAt: "revision-b",
  };
  h.listener!();
  await flush();
  expect(text(view())).toContain("Other tab");
  button("Bearbeiten").props.onClick();
  field("Zusammenfassung bearbeiten").props.onChange({
    target: { value: "My draft" },
  });
  view();
  await flush();
  h.stored!.report = {
    ...h.stored!.report,
    title: "Newer title",
    updatedAt: "revision-c",
  };
  h.listener!();
  await flush();
  expect(field("Zusammenfassung bearbeiten").props.value).toBe("My draft");
  expect(text(view())).toContain("neuere gespeicherte Fassung");
  await button("Speichern").props.onClick();
  expect(h.stored!.report.title).toBe("Newer title");
  expect(h.sync).not.toHaveBeenCalled();
  button("Abbrechen").props.onClick();
  h.stored!.report = {
    ...h.stored!.report,
    title: "Latest before tick",
    updatedAt: "revision-d",
  };
  const checkbox = nodes(view()).find(
    (n) => n.type === "input" && n.props.type === "checkbox",
  )!;
  await checkbox.props.onChange({ target: { checked: true } });
  await flush();
  expect(h.stored!.report.title).toBe("Latest before tick");
  expect(h.stored!.report.todos[0].done).toBe(true);
  expect(h.save).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "Latest before tick" }),
    { expectedUpdatedAt: "revision-d" },
  );
});

it("persists text-only regeneration intent through save/reload and requests it only on explicit analysis", async () => {
  view();
  await flush();
  button("Bearbeiten").props.onClick();
  field("Transkript bearbeiten").props.onChange({
    target: { value: "Corrected text" },
  });
  await button("Speichern").props.onClick();
  expect(h.stored!.report.summaryNeedsRefresh).toBe(true);
  expect(h.handoff).not.toHaveBeenCalled();
  expect(h.sync.mock.calls[0][0].updatedAt).toBe("2026-11-14T00:00:00Z");
  initial = structuredClone(h.stored!.report);
  h.slots = [];
  h.effects = [];
  view();
  await flush();
  await button("Zusammenfassung aktualisieren").props.onClick();
  expect(h.handoff).toHaveBeenCalledWith(
    "owner",
    expect.objectContaining({ transcription: "Corrected text" }),
    expect.objectContaining({
      analyze: true,
      regenerate: true,
      retranscribe: false,
    }),
  );
  expect(h.prepare).not.toHaveBeenCalled();
  expect(h.download).not.toHaveBeenCalled();
  initial = {
    ...initial,
    speech: {
      provider: "assemblyai",
      phase: "final",
      languages: [],
      speakerNames: { a: "Corrected name" },
      speakerReview: "pending",
      turns: [
        {
          id: "review-turn",
          speaker: "a",
          text: "Corrected text",
          startMs: 0,
          endMs: 1000,
          final: true,
        },
      ],
    },
  };
  h.stored = { report: initial, dirty: false };
  h.slots = [];
  h.effects = [];
  h.handoff.mockClear();
  view();
  await flush();
  expect(text(view())).not.toContain("Nur offene Zuordnungen");
  expect(text(view())).not.toContain("Prüfung überspringen");
  expect(nodes(view()).find(n=>n.type===TranscriptTimeline)?.props.onRename).toBeTypeOf('function');
  await button("Zusammenfassung aktualisieren").props.onClick();
  expect(h.handoff).toHaveBeenCalledWith(
    "owner",
    expect.anything(),
    expect.objectContaining({ regenerate: true, retranscribe: false }),
  );
  expect(h.handoff.mock.calls[0][1].updatedAt).toBe(h.stored!.report.updatedAt);
});

it("does not replace a newer human report when browser analysis settles late", async () => {
  h.processing = false;
  initial = { ...fixture(), status: "error" };
  h.stored = { report: initial, dirty: false };
  let finish!: () => void;
  h.analyze.mockImplementationOnce((draft) => new Promise(resolve => {
    const result = { ...draft.report, summary: "Late AI result", status: "completed" };
    finish = () => resolve(result);
  }));
  view(); await flush();
  const pending = button("Bericht erstellen").props.onClick();
  await vi.waitFor(() => expect(h.analyze).toHaveBeenCalledOnce());
  const human = { report: { ...initial, title: "New human title", summary: "Keep my newer notes", updatedAt: "human-revision" }, dirty: true };
  h.stored = structuredClone(human);
  finish(); await pending;
  expect(h.stored).toEqual(human);
  expect(h.sync).not.toHaveBeenCalled();
  expect(text(view())).toContain("Revision conflict");
});

it.each([false,true])("threads successful preparation revisions through analysis without a speaker checkpoint (unresolved=%s)", async (unresolved) => {
  h.processing = false;
  initial = { ...fixture(), status: "error" };
  if(unresolved) initial.speech={provider:'assemblyai',phase:'final',languages:['de'],speakerReview:'pending',speakerNames:{},turns:[{id:'batch:0',speaker:'batch:A',text:'Unbenannter Beitrag',startMs:0,endMs:1000,final:true}]};
  h.stored = { report: initial, dirty: false };
  h.prepare.mockImplementationOnce(async (draft) => {
    draft.report = { ...draft.report, updatedAt: "prepared-revision" };
    h.stored = { report: structuredClone(draft.report), dirty: true };
  });
  h.analyze.mockImplementationOnce(async (draft) => {
    draft.report = { ...draft.report, updatedAt: "internal-preparation-revision" };
    h.stored = { report: structuredClone(draft.report), dirty: true };
    return { ...draft.report, summary: "New analysis", status: "completed" };
  });
  view(); await flush();
  await button("Bericht erstellen").props.onClick();
  expect(h.prepare.mock.calls[0][2]).toEqual({ expectedUpdatedAt: initial.updatedAt });
  expect(h.analyze.mock.calls[0][1]).toEqual({ expectedUpdatedAt: "prepared-revision" });
  expect(h.save.mock.calls[0][1]).toEqual({ expectedUpdatedAt: "internal-preparation-revision" });
  expect(h.sync.mock.calls[0][0].updatedAt).toBe("2026-11-14T00:00:00Z");
  expect(h.stored!.report.summary).toBe("New analysis");
  expect(text(view())).toContain("Analyse abgeschlossen.");
});

it("locks only mutable transcript controls while save is pending and keeps index warnings after archive success", async () => {
  view();
  await flush();
  button("Bearbeiten").props.onClick();
  let finish!: () => void;
  const baseSave = h.save.getMockImplementation()!;
  h.save.mockImplementationOnce(async (...args: any[]) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    await baseSave(...args);
    h.stored!.dirty = true;
    return "Cloud index unavailable; saved locally";
  });
  const saving = button("Speichern").props.onClick();
  expect(field("Transkript bearbeiten").props.disabled).toBe(true);
  finish();
  await saving;
  expect(text(view())).toContain("Cloud index unavailable; saved locally");
  initial = {
    ...h.stored!.report,
    speech: {
      provider: "assemblyai",
      phase: "final",
      languages: [],
      speakerNames: { a: "Alex" },
      turns: [
        {
          id: "turn-1",
          startMs: 1000,
          endMs: 3000,
          text: "Text",
          speaker: "a",
          final: true,
        },
      ],
    },
  };
  h.slots = [];
  h.effects = [];
  h.stored = { report: initial, dirty: false };
  view();
  await flush();
  button("Bearbeiten").props.onClick();
  h.save.mockImplementationOnce(() => new Promise(() => {}));
  void button("Speichern").props.onClick();
  const editor = nodes(view()).find((n) => n.type === SpeakerEditor)!;
  expect(editor.props.disabled).toBe(true);
  expect(nodes(view()).some((n) => n.type === TranscriptTimeline)).toBe(true);
});

it("restores inline without publishing, lazily offers original playback and hands deletion warnings to the dashboard", async () => {
  initial = {
    ...fixture(),
    transcription: "",
    transcriptChars: 100,
    driveFolderId: "folder",
  };
  h.stored = { report: initial, dirty: false };
  h.restore.mockImplementation(async (_: string, report: ReportData) => {
    const hydrated = { ...report, transcription: "Existing archived text" };
    h.stored = { report: hydrated, dirty: false };
    return hydrated;
  });
  view();
  await flush();
  expect(h.download).not.toHaveBeenCalled();
  await button("Transkript aus Archiv laden").props.onClick();
  expect(h.restore).toHaveBeenCalledWith("owner", initial);
  expect(h.save).not.toHaveBeenCalled();
  expect(h.handoff).not.toHaveBeenCalled();
  h.download.mockResolvedValue(new Blob(["audio"], { type: "audio/wav" }));
  const player = nodes(view()).find(n => n.type === MeetingAudioPlayer)!;
  expect(player).toBeDefined();
  await player.props.onRequestPlay(0);
  expect(h.download).toHaveBeenCalledOnce();
  expect(nodes(view()).find(n => n.type === MeetingAudioPlayer)!.props.blob).toBeInstanceOf(Blob);
  const deletion = nodes(view()).find((n) => n.type === DeleteMeeting)!;
  const outcome = { removed: true, warnings: ["Cloud index remains"] };
  deletion.props.onWarning("Cloud index remains");
  deletion.props.onDeleted(outcome);
  expect(h.navigate).toHaveBeenCalledWith("/dashboard", {
    replace: true,
    state: { deleteOutcome: outcome },
  });
});

it("declares full export scope independently of filters and offers timestamp playback and turn correction", () => {
  const speech: NonNullable<ReportData["speech"]> = {
    provider: "assemblyai",
    phase: "final",
    languages: [],
    speakerNames: { a: "Alex" },
    turns: [
      {
        id: "turn-1",
        startMs: 1000,
        endMs: 3000,
        text: "Visible",
        speaker: "a",
        final: true,
      },
      {
        id: "turn-2",
        startMs: 4000,
        endMs: 5000,
        text: "Hidden",
        speaker: "a",
        final: true,
      },
    ],
  };
  const listen = vi.fn(),
    edit = vi.fn();
  const timeline = () => {
    h.cursor = 0;
    return TranscriptTimeline({
      transcript: "Visible Hidden",
      speech,
      onListen: listen,
      onEditTurn: edit,
    });
  };
  const query = nodes(timeline()).find(
    (n) =>
      n.type === "input" && n.props["aria-label"] === "Im Transkript suchen",
  )!;
  query.props.onChange({ target: { value: "Visible" } });
  const tree = timeline();
  expect(text(tree)).toContain("Gesamtes Transkript kopieren");
  const chats = nodes(tree).filter((n) => n.type === TranscriptChat);
  expect(chats.find((n) => n.props.query === "Visible")).toBeDefined();
  expect(chats.find((n) => !n.props.query && !n.props.filter)).toBeDefined();
  const chat = TranscriptChat({
    transcript: "Visible Hidden",
    speech,
    query: "Visible",
    onListen: listen,
    onEditTurn: edit,
  });
  const seek = nodes(chat).find(
    (n) => n.type === "button" && n.props["aria-label"]?.includes("1 Sekunde"),
  );
  expect(seek).toBeDefined();
  seek!.props.onClick();
  expect(listen).toHaveBeenCalledWith(1000);
  button("Korrigieren", chat).props.onClick();
  expect(edit).toHaveBeenCalledWith("turn-1");
});
