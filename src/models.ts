import type { ChatMessage } from "./chat";
import { sseToText, UnusableAnswer } from "./stream";

// Reasoning models spend part of this on hidden reasoning, so it is higher than the visible answer.
const MAX_OUTPUT_TOKENS = 1000;
// A model that has not produced any answer text by then is skipped.
const FIRST_TEXT_TIMEOUT_MS = 8000;
// An answer that stops for this long is given up, so the visitor can ask again.
const NEXT_TEXT_TIMEOUT_MS = 10_000;
// No new attempt starts after this, so a visitor never waits on every model timing out in turn.
const TOTAL_DEADLINE_MS = 20_000;
// English averages about four characters per token; the estimate only decides which models to skip.
const CHARS_PER_TOKEN = 4;

type Request = { system: string; messages: ChatMessage[]; signal: AbortSignal };

export type Model = {
  provider: string;
  model: string;
  /**
   * The largest prompt, in estimated tokens, the model's free tier accepts in one request. A
   * bigger prompt skips the model instead of spending a request on a certain rejection.
   */
  maxInputTokens?: number;
  /** Starts a streaming completion and returns the provider's SSE body. */
  open: (env: Env, request: Request) => Promise<ReadableStream<Uint8Array>>;
};

export class ProviderError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterSeconds?: number,
  ) {
    super(`Provider responded with ${status}`);
  }
}

/** An OpenAI-compatible chat completions API and the secret that unlocks it. */
type Provider = { provider: string; url: string; apiKey: (env: Env) => string };

const GROQ: Provider = {
  provider: "groq",
  url: "https://api.groq.com/openai/v1/chat/completions",
  apiKey: (env) => env.GROQ_API_KEY,
};
const GEMINI: Provider = {
  provider: "gemini",
  url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  apiKey: (env) => env.GEMINI_API_KEY,
};
const OPENROUTER: Provider = {
  provider: "openrouter",
  url: "https://openrouter.ai/api/v1/chat/completions",
  apiKey: (env) => env.OPENROUTER_API_KEY,
};

async function post(
  { url, apiKey }: Provider,
  env: Env,
  body: Record<string, unknown>,
  signal: AbortSignal,
) {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey(env)}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new ProviderError(response.status, retryAfter > 0 ? retryAfter : undefined);
  }
  return response;
}

function openAiCompatible(
  provider: Provider,
  model: string,
  extra: Record<string, unknown> = {},
  maxInputTokens?: number,
): Model {
  return {
    provider: provider.provider,
    model,
    maxInputTokens,
    async open(env, { system, messages, signal }) {
      const response = await post(
        provider,
        env,
        {
          model,
          messages: [{ role: "system", content: system }, ...messages],
          max_tokens: MAX_OUTPUT_TOKENS,
          stream: true,
          ...extra,
        },
        signal,
      );
      if (!response.body) throw new ProviderError(response.status);
      return response.body;
    },
  };
}

function workersAi(model: string, extra: Record<string, unknown> = {}): Model {
  return {
    provider: "workers-ai",
    model,
    // The binding takes no abort signal, so a request that timed out keeps running (and using
    // neurons) on Cloudflare until it finishes.
    async open(env, { system, messages }) {
      const stream = await env.AI.run(
        model as keyof AiModels,
        {
          messages: [{ role: "system", content: system }, ...messages],
          max_tokens: MAX_OUTPUT_TOKENS,
          stream: true,
          ...extra,
        } as never,
      );
      return stream as unknown as ReadableStream<Uint8Array>;
    },
  };
}

// How long a page picker may take before the next one is tried.
const PICK_TIMEOUT_MS = 6000;
// Most questions need one or two pages; more would bring back the cost of the whole file.
export const MAX_PAGES = 4;

/** A model that answers with a function call naming the pages a question needs. */
export type PagePicker = Pick<Model, "provider" | "model"> & {
  pick: (env: Env, request: Request & { paths: string[] }) => Promise<string[]>;
};

function openAiCompatiblePicker(
  provider: Provider,
  model: string,
  extra: Record<string, unknown> = {},
): PagePicker {
  return {
    provider: provider.provider,
    model,
    async pick(env, { system, messages, signal, paths }) {
      const response = await post(
        provider,
        env,
        {
          model,
          messages: [{ role: "system", content: system }, ...messages],
          tools: [
            {
              type: "function",
              function: {
                name: "get_pages",
                description: "Loads pages of Ákos Kappel's portfolio site.",
                parameters: {
                  type: "object",
                  properties: {
                    paths: {
                      type: "array",
                      items: { type: "string", enum: paths },
                      description: `1 to ${MAX_PAGES} page paths that contain what the answer needs`,
                    },
                  },
                  required: ["paths"],
                },
              },
            },
          ],
          tool_choice: "required",
          max_tokens: 500,
          ...extra,
        },
        signal,
      );
      const data = (await response.json()) as {
        choices?: { message?: { tool_calls?: { function?: { arguments?: string } }[] } }[];
      };
      const call = data.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments;
      if (!call) throw new UnusableAnswer("no get_pages call");
      const chosen = (JSON.parse(call) as { paths?: unknown }).paths;
      if (!Array.isArray(chosen)) throw new UnusableAnswer("get_pages call without paths");
      return chosen.filter((path): path is string => paths.includes(path)).slice(0, MAX_PAGES);
    },
  };
}

/**
 * Tried in this order, set on 2026-11-25 from the eval pass rates, speed and free quota (details
 * in docs/ARCHITECTURE.md). Only free tiers: no account has a payment method, and OpenRouter IDs
 * must end in `:free`.
 */
export const MODELS: Model[] = [
  // 97 % in the evals, fastest. Its free tier allows 8,000 tokens a minute, answer included.
  openAiCompatible(
    GROQ,
    "openai/gpt-oss-120b",
    { reasoning_effort: "low" },
    8000 - MAX_OUTPUT_TOKENS,
  ),
  // 100 %, about 230 questions a day. Gemma reasons by default, which took 14 s to first text.
  workersAi("@cf/google/gemma-4-26b-a4b-it", { chat_template_kwargs: { enable_thinking: false } }),
  // 93 %, but drops about one stream in five before the answer is complete.
  openAiCompatible(GEMINI, "gemini-3.5-flash-lite"),
  // Correct answers, but its free quota ran out after 15 questions.
  openAiCompatible(GROQ, "qwen/qwen3.8-27b"),
  // Only 50 free requests a day. With its default reasoning it streamed empty answers (25 of 34
  // on 2026-11-30): the reasoning used up the token limit before any answer text.
  openAiCompatible(OPENROUTER, "nvidia/nemotron-3.5-lightning:free", {
    reasoning: { enabled: false },
  }),
];

// Models that failed recently, by `provider/model`, with the time they may be tried again.
// Kept per Worker isolate, so it is best effort: another isolate may still try a model once.
export const cooldowns = new Map<string, number>();

export const key = (model: Pick<Model, "provider" | "model">) => `${model.provider}/${model.model}`;

/**
 * How long to skip a model after it failed. A rejected request (a 400 from a content filter, say)
 * or an unusable answer (no page chosen, broken JSON) says nothing about the model's health, and
 * cooling down on it would let a visitor switch models off with crafted messages, so only quota,
 * server, timeout and network failures count.
 */
function cooldownSeconds(cause: unknown) {
  if (cause instanceof UnusableAnswer || cause instanceof SyntaxError) return 0;
  if (!(cause instanceof ProviderError)) return 30;
  if (cause.status === 429) return Math.min(cause.retryAfterSeconds ?? 60, 600);
  return cause.status >= 500 ? 30 : 0;
}

function coolDown(model: Pick<Model, "provider" | "model">, cause: unknown) {
  const seconds = cooldownSeconds(cause);
  if (seconds > 0) cooldowns.set(key(model), Date.now() + seconds * 1000);
}

/** The result of `work`, or an error when it takes longer than `ms`. */
async function within<T>(ms: number, message: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Streams the answer text from the first model that starts answering. A model is skipped on any
 * error or when no text arrives in time; once text has reached the visitor there is no fallback.
 * Returns undefined when every model failed.
 */
export async function streamAnswer(
  models: Model[],
  env: Env,
  system: string,
  messages: ChatMessage[],
): Promise<{ body: ReadableStream<Uint8Array>; model: string } | undefined> {
  const started = Date.now();
  let attempts = 0;
  const tokens = estimateTokens(system, messages);

  for (const model of models) {
    if ((cooldowns.get(key(model)) ?? 0) > Date.now()) continue;
    if (model.maxInputTokens && tokens > model.maxInputTokens) {
      console.log({ event: "model_skipped", ...describe(model), reason: `${tokens} tokens` });
      continue;
    }
    if (Date.now() - started > TOTAL_DEADLINE_MS) break;
    attempts++;

    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const firstText = async () => {
      const body = await model.open(env, { system, messages, signal: controller.signal });
      reader = sseToText(body).getReader();
      return reader.read();
    };

    try {
      const first = await within(FIRST_TEXT_TIMEOUT_MS, "no answer text in time", firstText());
      if (first.done || !reader) throw new UnusableAnswer("empty answer");

      console.log({ event: "model_used", ...describe(model), attempts, ms: Date.now() - started });
      return { body: continueStream(first.value, reader, model), model: key(model) };
    } catch (cause) {
      controller.abort();
      reader?.cancel().catch(() => {});
      coolDown(model, cause);
      console.error({ event: "model_failed", ...describe(model), reason: reason(cause) });
    }
  }

  console.error({ event: "all_models_failed", attempts, ms: Date.now() - started });
  return undefined;
}

export const estimateTokens = (system: string, messages: ChatMessage[]) =>
  Math.ceil(
    (system.length + messages.reduce((total, m) => total + m.content.length, 0)) / CHARS_PER_TOKEN,
  );

function continueStream(
  first: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  model: Model,
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(first);
    },
    async pull(controller) {
      try {
        const { done, value } = await within(NEXT_TEXT_TIMEOUT_MS, "answer stalled", reader.read());
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (cause) {
        // Erroring the stream drops the connection, so the browser can tell the answer was cut off.
        console.error({ event: "stream_broken", ...describe(model), reason: reason(cause) });
        controller.error(cause);
        reader.cancel(cause).catch(() => {});
      }
    },
    cancel(cause) {
      return reader.cancel(cause);
    },
  });
}

const describe = (model: Pick<Model, "provider" | "model">) => ({
  provider: model.provider,
  model: model.model,
});

function reason(cause: unknown) {
  if (cause instanceof ProviderError) return `status ${cause.status}`;
  // The message of a JSON error quotes the text it could not parse, and answers are never logged.
  if (cause instanceof SyntaxError) return "invalid JSON";
  return String(cause).slice(0, 200);
}

/** The page pickers, tried in order. They share quotas and cooldowns with the answering models. */
export const PAGE_PICKERS: PagePicker[] = [
  openAiCompatiblePicker(GROQ, "openai/gpt-oss-120b", { reasoning_effort: "low" }),
  openAiCompatiblePicker(GEMINI, "gemini-3.5-flash-lite"),
];

/**
 * Asks the pickers in order which pages the conversation needs. Returns undefined when none
 * answers, and the caller then sends the whole knowledge file instead.
 */
export async function pickPages(
  pickers: PagePicker[],
  env: Env,
  system: string,
  messages: ChatMessage[],
  paths: string[],
): Promise<{ paths: string[]; picker: string } | undefined> {
  for (const picker of pickers) {
    if ((cooldowns.get(key(picker)) ?? 0) > Date.now()) continue;
    const started = Date.now();
    try {
      const chosen = await picker.pick(env, {
        system,
        messages,
        paths,
        signal: AbortSignal.timeout(PICK_TIMEOUT_MS),
      });
      if (chosen.length === 0) throw new UnusableAnswer("no known page chosen");
      console.log({
        event: "pages_picked",
        ...describe(picker),
        pages: chosen,
        ms: Date.now() - started,
      });
      return { paths: chosen, picker: key(picker) };
    } catch (cause) {
      coolDown(picker, cause);
      console.error({ event: "pick_failed", ...describe(picker), reason: reason(cause) });
    }
  }
  return undefined;
}
