# Portfolio Assistant

[![CI](https://github.com/AkosKappel/portfolio-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/AkosKappel/portfolio-assistant/actions/workflows/ci.yml)
[![Eval](https://github.com/AkosKappel/portfolio-assistant/actions/workflows/eval.yml/badge.svg)](https://github.com/AkosKappel/portfolio-assistant/actions/workflows/eval.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

The "Ask about me" chat on [akoskappel.dev](https://akoskappel.dev). Visitors and recruiters ask about my experience, skills and projects, and get a streamed answer in their language, written from the portfolio's own public content and linked to the pages it came from.

**Try it:** [akoskappel.dev](https://akoskappel.dev) (the chat button in the corner) · **How it works and the latest eval results:** [akoskappel.dev/assistant](https://akoskappel.dev/assistant) · **API docs:** [ai.akoskappel.dev/docs](https://ai.akoskappel.dev/docs)

## What it does

- **Answers from the site, not from memory.** The portfolio publishes `/llms-full.txt`, generated from the same content as its pages, so answers never drift from the site. When something is not there, it says so instead of guessing.
- **Picks its sources.** Before answering, a fast model chooses the 1 to 4 pages a question needs through function calling. The answer is written from those pages, in full for projects and work case studies (the portfolio serves each as Markdown), and names them as sources.
- **Stays up on free tiers.** Five free models from Groq, Workers AI, Google AI Studio and OpenRouter are tried in order. A model that is rate-limited, slow or breaks off mid-stream is skipped and cools down. No account has a payment method, so nothing can be billed.
- **Recruiter mode.** Paste a job description and it compares the posting with the whole portfolio: what matches, what is related, and what the portfolio does not show, each match linked to a job or project.
- **Five languages:** English, German, Slovak, Czech and Hungarian.
- **Checked every week.** An eval suite of 34 cases (facts, follow-ups, other languages, prompt injection, invented facts, off-topic requests) runs against every model each Sunday. The results are published at `GET /evals` and shown on the portfolio.

## How it works

```text
Browser (akoskappel.dev)                     Portfolio (Next.js on Vercel)
  │  POST /chat                                ▲  GET /llms-full.txt (cached 1 h)
  ▼                                            │
Cloudflare Worker  ai.akoskappel.dev ──────────┘
  1. Guard: origin allowlist, size limit, 5 requests a minute per IP, Turnstile
  2. Pick pages through function calling (falls back to the whole knowledge)
  3. Stream from the first model that answers:
     Groq · Workers AI · Google AI Studio · Groq · OpenRouter
```

- **A plain Worker, no framework.** Two routes and one small request shape do not need Hono, Zod or a database. The Worker is stateless: every request carries the conversation, and nothing is stored.
- **Cheapest check first.** A rejected request never costs a Turnstile check or model quota. Turnstile fails closed when Cloudflare cannot be reached.
- **Private by design.** Prompts and answers are never logged, and there is no AI Gateway in front of the providers, because its logs would keep them. Logs record only which model answered, how fast, and why others failed.
- **Deterministic evals.** Checks are regular expressions, not an LLM judge, so a result is the same on every run. The first model must pass 90 % or the run fails.

The details (fallback rules, page picking, the system prompt, every status code) are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The decisions behind the design are in [PLAN.md](PLAN.md).

## Tech

TypeScript, Cloudflare Workers (rate-limit binding, Workers AI), Turnstile, OpenAI-compatible streaming APIs, Vitest, Biome, GitHub Actions. The chat UI lives in the [portfolio repository](https://github.com/AkosKappel/portfolio) (`src/components/assistant/`).

## Development

Requires Node 24 and pnpm.

```bash
pnpm install
pnpm dev
```

| Command          | What it does                                                   |
| ---------------- | -------------------------------------------------------------- |
| `pnpm dev`       | `wrangler dev` on http://localhost:8787                        |
| `pnpm test`      | Unit tests (Vitest)                                            |
| `pnpm lint`      | Biome check                                                    |
| `pnpm typecheck` | TypeScript                                                     |
| `pnpm eval`      | Answer quality per model, against the real providers (slow)    |
| `pnpm types`     | Regenerate `worker-configuration.d.ts` after changing bindings |

Local secrets go in `.dev.vars` (ignored by git): copy `.dev.vars.example` and add keys for Groq, Google AI Studio and OpenRouter from accounts without a payment method. Workers AI needs `pnpm exec wrangler login`. Locally, Cloudflare's test Turnstile secret accepts any token:

```bash
curl -N localhost:8787/chat -H 'Origin: http://localhost:3000' \
  -d '{"turnstileToken":"test","messages":[{"role":"user","content":"What does he work on?"}]}'
```

The Worker deploys from CI on every push to `main`.

## API

| Route            | What it does                                                                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /chat`     | `{ messages, locale, turnstileToken, page?, mode? }`. Streams `text/plain`, with the model in `X-Assistant-Model` and the sources in `X-Assistant-Sources` |
| `POST /feedback` | `{ model, rating: "up" \| "down" }`, a thumbs up or down for an answer                                                                                     |
| `GET /evals`     | The weekly eval history                                                                                                                                    |

The full reference, with every field, limit and status code, is the OpenAPI spec at [`/openapi.json`](https://ai.akoskappel.dev/openapi.json), shown with Swagger UI at [`/docs`](https://ai.akoskappel.dev/docs).

Limits: up to 10 messages, 1,000 characters for each of the visitor's and 6,000 in total (one job description of up to 5,000 characters in recruiter mode). Errors are JSON `{ "error": "..." }`. Every status code is listed in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#api).

## License

[MIT](LICENSE)
