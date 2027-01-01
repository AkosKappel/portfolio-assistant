import history from "../evals/history.json";
import { InvalidRequest, loadKnowledge, loadPage, parseChatRequest } from "./chat";
import { prepareAnswer, sourcesHeader } from "./context";
import {
  allowedOrigin,
  bodyTooLarge,
  clientIp,
  corsHeaders,
  limitKey,
  readBody,
  TurnstileUnavailable,
  verifyTurnstile,
} from "./guard";
import { key, MODELS, PAGE_PICKERS, streamAnswer } from "./models";
import openapi from "./openapi.json";
import { JOB_DESCRIPTION_LINE, keepSignedAnswers, signStream } from "./signature";

const error = (message: string, status: number, headers: Record<string, string> = {}) =>
  Response.json({ error: message }, { status, headers });

// The checks run cheapest first, so a request that fails one never costs a Turnstile check or
// any model quota.
async function handleChat(request: Request, env: Env, cors: Record<string, string>) {
  const fail = (message: string, status: number, extra: Record<string, string> = {}) =>
    error(message, status, { ...cors, ...extra });

  if (bodyTooLarge(request)) return fail("Request is too large", 413);

  const ip = clientIp(request);
  const { success: withinLimit } = await env.CHAT_RATE_LIMITER.limit({ key: limitKey(ip) });
  if (!withinLimit) {
    return fail("Too many messages, please wait a minute", 429, { "retry-after": "60" });
  }

  let chat: ReturnType<typeof parseChatRequest>;
  try {
    const body = await readBody(request);
    if (body === undefined) return fail("Request is too large", 413);
    chat = parseChatRequest(JSON.parse(body));
  } catch (cause) {
    if (cause instanceof InvalidRequest) return fail(cause.message, 400);
    return fail("Body must be valid JSON", 400);
  }

  try {
    if (!(await verifyTurnstile(chat.turnstileToken, ip, env))) {
      return fail("The bot check failed, please reload the page", 403);
    }
  } catch (cause) {
    if (!(cause instanceof TurnstileUnavailable)) throw cause;
    console.error({ event: "turnstile_unavailable", message: cause.message });
    return fail("The assistant is unavailable right now", 503);
  }

  let knowledge: string;
  try {
    knowledge = await loadKnowledge(env.KNOWLEDGE_URL);
  } catch (cause) {
    console.error({ event: "knowledge_failed", message: String(cause) });
    return fail("The assistant is unavailable right now", 503);
  }

  const messages = await keepSignedAnswers(chat.messages, env.ANSWER_SIGNING_KEY);

  // Prompts and answers are never logged, only which model answered or failed and how.
  const { system, sources } = await prepareAnswer(
    knowledge,
    { ...chat, messages },
    env,
    PAGE_PICKERS,
    loadPage(env.KNOWLEDGE_URL),
  );
  const answer = await streamAnswer(MODELS, env, system, messages);
  if (!answer) return fail("The assistant is busy, please try again in a minute", 503);

  const question =
    chat.mode === "recruiter" ? JOB_DESCRIPTION_LINE : messages[messages.length - 1].content;

  // Compression would buffer the stream and deliver the whole answer at once, and
  // `no-transform` turns it off on Cloudflare's edge. `wrangler dev` compresses anyway.
  const body = answer.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(signStream(question, env.ANSWER_SIGNING_KEY))
    .pipeThrough(new TextEncoderStream());
  return new Response(body, {
    headers: {
      ...cors,
      // Lets the visitor rate the answer; the rating names the model, never the text.
      "x-assistant-model": answer.model,
      // The pages the answer was written from, shown as its sources.
      "x-assistant-sources": sourcesHeader(sources),
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store, no-transform",
    },
  });
}

const RATED_MODELS = new Set(MODELS.map(key));

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A thumbs up or down on one answer. Only the model and the rating are logged. */
async function handleFeedback(request: Request, env: Env, cors: Record<string, string>) {
  const fail = (message: string, status: number) => error(message, status, cors);
  if (bodyTooLarge(request)) return fail("Request is too large", 413);

  const { success: withinLimit } = await env.CHAT_RATE_LIMITER.limit({
    key: `feedback:${limitKey(clientIp(request))}`,
  });
  if (!withinLimit) return fail("Too many ratings, please wait a minute", 429);

  const body = await readBody(request);
  if (body === undefined) return fail("Request is too large", 413);
  const { model, rating } = (parseJson(body) ?? {}) as Record<string, unknown>;
  if (
    typeof model !== "string" ||
    !RATED_MODELS.has(model) ||
    (rating !== "up" && rating !== "down")
  ) {
    return fail("Send a known model and a rating of up or down", 400);
  }
  console.log({ event: "feedback", model, rating });
  return new Response(null, { status: 204, headers: cors });
}

// Swagger UI from a pinned CDN version, so the Worker bundle stays small. The integrity hashes
// belong to that version: change them together. The POST routes need the
// portfolio's origin and a Turnstile token, so only the GET routes can be tried from this page.
const DOCS_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Portfolio Assistant API</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css" integrity="sha384-wxLW6kwyHktdDGr6Pv1zgm/VGJh99lfUbzSn6HNHBENZlCN7W602k9VkGdxuFvPn" crossorigin="anonymous">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js" integrity="sha384-wmyclcVGX/WhUkdkATwhaK1X1JtiNrr2EoYJ+diV3vj4v6OC5yCeSu+yW13SYJep" crossorigin="anonymous"></script>
  <script>
    SwaggerUIBundle({ url: "/openapi.json", dom_id: "#swagger-ui", supportedSubmitMethods: ["get", "head"] });
  </script>
</body>
</html>`;

const cached = { "cache-control": "public, max-age=3600" };

// Read-only routes, answered for GET and HEAD (uptime monitors often send HEAD; the runtime
// leaves out the body for it).
const PUBLIC_PAGES = new Map<string, () => Response>([
  ["/health", () => Response.json({ status: "ok" })],
  // The weekly eval results, for the portfolio's /assistant page.
  [
    "/evals",
    () => Response.json(history, { headers: { ...cached, "access-control-allow-origin": "*" } }),
  ],
  ["/", () => new Response(null, { status: 302, headers: { location: "/docs" } })],
  [
    "/docs",
    () =>
      new Response(DOCS_PAGE, {
        headers: { ...cached, "content-type": "text/html; charset=utf-8" },
      }),
  ],
  [
    "/openapi.json",
    () => Response.json(openapi, { headers: { ...cached, "access-control-allow-origin": "*" } }),
  ],
]);

const ROUTES = new Map([
  ["/chat", handleChat],
  ["/feedback", handleFeedback],
]);

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    const page = PUBLIC_PAGES.get(pathname);
    if (page && (request.method === "GET" || request.method === "HEAD")) return page();

    const handle = ROUTES.get(pathname);
    if (handle && (request.method === "POST" || request.method === "OPTIONS")) {
      // Only the portfolio may use the chat. CORS alone does not stop scripts outside a browser,
      // which is what Turnstile and the rate limit are for.
      const origin = allowedOrigin(request, env);
      if (!origin) return error("Origin not allowed", 403);
      const cors = corsHeaders(origin);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      return handle(request, env, cors);
    }

    return error("Not found", 404);
  },
} satisfies ExportedHandler<Env>;
