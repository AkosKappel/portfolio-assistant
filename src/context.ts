import { buildRecruiterPrompt, buildSystemPrompt, type ChatRequest } from "./chat";
import { MAX_PAGES, type PagePicker, pickPages } from "./models";
import { introduction, type Page, pagesText, splitKnowledge, tableOfContents } from "./pages";

export type Source = Pick<Page, "path" | "title">;
export type Prepared = { system: string; sources: Source[] };
/** Loads the full Markdown version of a detailed page, e.g. `/projects/skysense`. */
export type PageLoader = (path: string) => Promise<string>;

// Keeps the picked pages small enough for the first model, Groq's gpt-oss-120b, so most answers
// come from the fastest model. Larger prompts (recruiter mode, no picker) skip it in streamAnswer.
const PAGES_BUDGET = 20_500;

/**
 * Loads the full version of the picked detailed pages, in the order of the knowledge file,
 * while the pages still fit the budget. A page that fails to load or does not fit keeps its
 * short version from the knowledge file.
 */
async function loadFullPages(picked: Page[], load: PageLoader) {
  const detailed = picked.filter((page) => page.detailed);
  const loaded = await Promise.all(
    detailed.map((page) =>
      load(page.path).catch((cause) => {
        console.error({ event: "page_failed", path: page.path, message: String(cause) });
        return undefined;
      }),
    ),
  );
  let size = picked.reduce((total, page) => total + page.text.length, 0);
  const full = new Map<string, string>();
  detailed.forEach((page, index) => {
    const text = loaded[index];
    if (!text || size - page.text.length + text.length > PAGES_BUDGET) return;
    size += text.length - page.text.length;
    full.set(page.path, text);
  });
  return full;
}

function pickerPrompt(toc: string, page?: string) {
  const where = page ? `\nThe visitor is reading the page ${page}.\n` : "";
  return `You choose which pages of Ákos Kappel's portfolio site an assistant needs to answer the visitor's last message, taking the conversation into account. Call get_pages with 1 to ${MAX_PAGES} paths.

Pages:
${toc}
${where}
For a question about one project or case study, choose its own page, even when the question names a technology: only that page has its decisions and details. For questions across projects (a technology, a kind of project), choose /projects, which lists every project with its stack, and /experience for his jobs. For greetings, thanks, off-topic or unclear messages, choose /about. For ways to reach him, spoken languages or availability, choose /contact.`;
}

/**
 * Builds the system prompt for one request. A chat question first goes to a page picker (a
 * function call), and the answer then sees only the picked pages and the page the visitor is
 * on, which costs a fraction of the whole file. The picked pages are the answer's sources.
 * Recruiter mode compares a job description with everything, so it skips the picker; so does
 * a question no picker could handle.
 */
export async function prepareAnswer(
  knowledge: string,
  chat: Pick<ChatRequest, "messages" | "locale" | "mode" | "page">,
  env: Env,
  pickers: PagePicker[],
  loadPage?: PageLoader,
): Promise<Prepared> {
  if (chat.mode === "recruiter") {
    return { system: buildRecruiterPrompt(knowledge, chat.locale), sources: [] };
  }

  const pages = splitKnowledge(knowledge);
  const current = pages.find((page) => page.path === chat.page);
  const page = chat.page ? { path: chat.page, title: current?.title } : undefined;
  const picked = pages.length
    ? await pickPages(
        pickers,
        env,
        pickerPrompt(tableOfContents(pages), chat.page),
        chat.messages,
        pages.map((p) => p.path),
      )
    : undefined;
  if (!picked) return { system: buildSystemPrompt(knowledge, chat.locale, { page }), sources: [] };

  // A technology question needs the jobs as well as the projects, but pickers often name only
  // /projects for it (the Elixir eval case, 2026-11-30), so the jobs come along every time.
  const chosen = picked.paths.includes("/projects")
    ? [...picked.paths, "/experience"]
    : picked.paths;
  const paths = new Set(current ? [current.path, ...chosen] : chosen);
  const full = loadPage
    ? await loadFullPages(
        pages.filter((p) => paths.has(p.path)),
        loadPage,
      )
    : undefined;
  const text = `${introduction(knowledge)}\n\n${pagesText(pages, paths, full)}`;
  return {
    system: buildSystemPrompt(text, chat.locale, { picked: true, page }),
    sources: pages
      .filter((p) => chosen.includes(p.path))
      .map(({ path, title }) => ({ path, title })),
  };
}

/** The sources as a header value: URL-encoded JSON, since titles can have non-ASCII letters. */
export const sourcesHeader = (sources: Source[]) => encodeURIComponent(JSON.stringify(sources));
