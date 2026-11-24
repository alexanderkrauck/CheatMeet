import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import AssistantGuide, { AssistantGuideToggle, LIVE_PROMPTS, guideDismissed, rememberGuide } from "./AssistantGuide";

afterEach(() => vi.unstubAllGlobals());

const render = (status?: "waiting" | "listening" | "off") =>
  renderToStaticMarkup(
    <MemoryRouter>
      <AssistantGuide status={status} />
    </MemoryRouter>,
  );

it("explains how to connect the user's own assistant, with requests to copy", () => {
  const html = render("waiting");
  expect(html).toContain("Frag dein Meeting in Claude, ChatGPT oder Hermes");
  expect(html).toContain("/api/mcp");
  expect(html).toContain("Laufende Meetings mitlesen");
  // The first question only works once the recording feeds the assistant.
  expect(html).toContain("bis zu einer halben Minute");
  // Step 3 quotes the line as it reads once an assistant listens.
  expect(html).toContain("„Dein Assistent liest live mit“");
  expect(html).toContain("Google- oder Microsoft-Konto");
  expect(html).toContain('href="/settings#assistenten"');
  for (const prompt of LIVE_PROMPTS) expect(html).toContain(prompt);
});

it("drops the setup steps once an assistant reads along and keeps the requests", () => {
  const html = render("listening");
  expect(html).toContain("Dein Assistent liest live mit");
  expect(html).not.toContain("Adresse kopieren");
  expect(html).not.toContain("/api/mcp");
  for (const prompt of LIVE_PROMPTS) expect(html).toContain(prompt);
});

it("offers one line that shows or hides the guide and says whether an assistant reads along", () => {
  const line = (status: "waiting" | "listening", open: boolean) =>
    renderToStaticMarkup(<AssistantGuideToggle status={status} open={open} onToggle={() => {}} />);
  expect(line("waiting", false)).toContain('aria-expanded="false"');
  expect(line("waiting", false)).toContain('aria-controls="assistant-guide"');
  expect(line("waiting", true)).toContain('aria-expanded="true"');
  expect(line("waiting", false)).toContain("Frag Claude, ChatGPT oder Hermes");
  expect(line("listening", false)).toContain("Dein Assistent liest live mit");
  expect(render("waiting")).toContain('id="assistant-guide"');
});

it("remembers on the device that the guide was put away, and works without storage", () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  expect(guideDismissed()).toBe(false);
  rememberGuide(false);
  expect(guideDismissed()).toBe(true);
  rememberGuide(true);
  expect(guideDismissed()).toBe(false);
  vi.stubGlobal("localStorage", {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("blocked"); },
    removeItem: () => { throw new Error("blocked"); },
  });
  expect(guideDismissed()).toBe(false);
  expect(() => rememberGuide(false)).not.toThrow();
});
