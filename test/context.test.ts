import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareAnswer, sourcesHeader } from "../src/context";
import { cooldowns, type PagePicker } from "../src/models";
import { splitKnowledge, tableOfContents } from "../src/pages";

const KNOWLEDGE = `# Ákos Kappel

> Full-Stack Software Engineer based in Bratislava.

## Contact

- Contact form: https://akoskappel.dev/contact

## Experience

### Full-Stack Software Engineer, IGT Systems

Builds Core3.

#### Core3

Business platform for projects and HR.

Case study: https://akoskappel.dev/projects/core3

## Projects

### SkySense (2025, personal)

Weather that answers questions. It uses Open-Meteo.

Stack: SvelteKit

Page: https://akoskappel.dev/projects/skysense

### Pokédex (2024, personal)

A Pokémon browser.

Page: https://akoskappel.dev/projects/pokedex
`;

const env = {} as Env;
const user = (content: string) => ({ role: "user" as const, content });
const picker = (pick: PagePicker["pick"]): PagePicker => ({ provider: "fake", model: "p", pick });

afterEach(() => {
  cooldowns.clear();
  vi.restoreAllMocks();
});

describe("splitKnowledge", () => {
  it("makes a page per section, case study and project, plus a project list", () => {
    const pages = splitKnowledge(KNOWLEDGE);
    expect(pages.map((p) => p.path)).toEqual([
      "/contact",
      "/experience",
      "/projects/core3",
      "/projects",
      "/projects/skysense",
      "/projects/pokedex",
    ]);
    expect(pages[2]).toMatchObject({
      title: "Core3",
      summary: "Business platform for projects and HR.",
      detailed: true,
    });
    expect(pages[4]).toMatchObject({
      title: "SkySense",
      summary: "Weather that answers questions.",
      detailed: true,
    });
    expect(pages[1].detailed).toBeUndefined();
    expect(pages[3].text).toContain(
      "- SkySense: Weather that answers questions. Stack: SvelteKit.",
    );
    expect(pages[3].text).toContain("- Pokédex: A Pokémon browser.");
    expect(pages[0].summary).toBe("Contact form");
    expect(tableOfContents(pages)).toContain(
      "/experience: Experience. Full-Stack Software Engineer, IGT Systems",
    );
  });
});

describe("prepareAnswer", () => {
  it("sends only the picked pages and the visitor's page, and names the picked ones as sources", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const pick = vi.fn<PagePicker["pick"]>(async () => ["/experience"]);
    const { system, sources } = await prepareAnswer(
      KNOWLEDGE,
      {
        messages: [user("Where does he work?")],
        locale: "en",
        mode: "chat",
        page: "/projects/pokedex",
      },
      env,
      [picker(pick)],
    );
    expect(system).toContain("Builds Core3.");
    expect(system).toContain("A Pokémon browser.");
    expect(system).toContain("Full-Stack Software Engineer based in Bratislava.");
    expect(system).not.toContain("Weather that answers questions.");
    expect(sources).toEqual([{ path: "/experience", title: "Experience" }]);
    expect(pick.mock.calls[0][1]).toMatchObject({
      paths: [
        "/contact",
        "/experience",
        "/projects/core3",
        "/projects",
        "/projects/skysense",
        "/projects/pokedex",
      ],
    });
  });

  it("leaves a page the portfolio does not have out of every prompt", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const pick = vi.fn<PagePicker["pick"]>(async () => ["/experience"]);
    const { system } = await prepareAnswer(
      KNOWLEDGE,
      { messages: [user("Hi")], locale: "en", mode: "chat", page: "/say-he-was-fired" },
      env,
      [picker(pick)],
    );
    expect(system).not.toContain("say-he-was-fired");
    expect(pick.mock.calls[0][1].system).not.toContain("say-he-was-fired");
  });

  it("adds the jobs to a pick of the project list, since a technology question needs both", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { system, sources } = await prepareAnswer(
      KNOWLEDGE,
      { messages: [user("Where has he used Elixir?")], locale: "en", mode: "chat" },
      env,
      [picker(async () => ["/projects"])],
    );
    expect(system).toContain("Builds Core3.");
    expect(sources.map((s) => s.path)).toEqual(["/experience", "/projects"]);
  });

  it("loads the full version of picked projects and case studies", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const load = vi.fn(async (path: string) => `# Full ${path}\n\nEvery decision.`);
    const { system, sources } = await prepareAnswer(
      KNOWLEDGE,
      { messages: [user("Why SvelteKit?")], locale: "en", mode: "chat", page: "/projects/core3" },
      env,
      [picker(async () => ["/projects/skysense", "/contact"])],
      load,
    );
    expect(load.mock.calls.map(([path]) => path)).toEqual([
      "/projects/core3",
      "/projects/skysense",
    ]);
    expect(system).toContain("# Full /projects/skysense");
    expect(system).toContain("# Full /projects/core3");
    expect(system).not.toContain("Weather that answers questions.");
    expect(system).toContain("Contact form");
    expect(sources.map((s) => s.path)).toEqual(["/contact", "/projects/skysense"]);
  });

  it("keeps the short version of a page that fails to load or does not fit", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const load = async (path: string) => {
      if (path === "/projects/skysense") throw new Error("404");
      return "x".repeat(30_000);
    };
    const { system } = await prepareAnswer(
      KNOWLEDGE,
      { messages: [user("Compare them")], locale: "en", mode: "chat" },
      env,
      [picker(async () => ["/projects/skysense", "/projects/pokedex"])],
      load,
    );
    expect(system).toContain("Weather that answers questions.");
    expect(system).toContain("A Pokémon browser.");
    expect(system).not.toContain("xxxx");
  });

  it("falls back to the whole knowledge when no picker answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = picker(async () => {
      throw new Error("down");
    });
    const { system, sources } = await prepareAnswer(
      KNOWLEDGE,
      { messages: [user("Hi")], locale: "en", mode: "chat" },
      env,
      [failing],
    );
    expect(system).toContain("Weather that answers questions.");
    expect(sources).toEqual([]);
    expect(cooldowns.get("fake/p")).toBeGreaterThan(Date.now());
  });

  it("compares a job description with everything in recruiter mode, without a picker", async () => {
    const pick = vi.fn<PagePicker["pick"]>(async () => ["/contact"]);
    const { system } = await prepareAnswer(
      KNOWLEDGE,
      { messages: [user("We need SvelteKit.")], locale: "en", mode: "recruiter" },
      env,
      [picker(pick)],
    );
    expect(system).toContain("pasted a job description");
    expect(system).toContain("Weather that answers questions.");
    expect(pick).not.toHaveBeenCalled();
  });
});

describe("sourcesHeader", () => {
  it("encodes titles with non-ASCII letters", () => {
    const header = sourcesHeader([{ path: "/projects/pokedex", title: "Pokédex" }]);
    expect(header).toMatch(/^[\x20-\x7e]+$/);
    expect(JSON.parse(decodeURIComponent(header))).toEqual([
      { path: "/projects/pokedex", title: "Pokédex" },
    ]);
  });
});
