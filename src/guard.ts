// Checks a chat request has to pass before it may use the free model quotas.

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// Cloudflare's test secret accepts every token and reports a placeholder hostname.
const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";
const TURNSTILE_TIMEOUT_MS = 5000;
// A conversation within the message limits is far smaller; anything bigger is not from the chat.
export const MAX_BODY_BYTES = 32 * 1024;

/** The request's origin when it is on the allowlist; CORS headers are only sent for these. */
export function allowedOrigin(request: Request, env: Env): string | undefined {
  const origin = request.headers.get("origin");
  if (!origin) return undefined;
  return env.ALLOWED_ORIGINS.split(",").some((allowed) => allowed.trim() === origin)
    ? origin
    : undefined;
}

const allowedHosts = (env: Env) =>
  env.ALLOWED_ORIGINS.split(",").map((origin) => new URL(origin.trim()).hostname);

export function corsHeaders(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    "access-control-expose-headers": "x-assistant-model, x-assistant-sources",
    vary: "Origin",
  };
}

/** The visitor's IP, which Cloudflare sets on every request. */
export const clientIp = (request: Request) => request.headers.get("cf-connecting-ip") ?? "unknown";

/**
 * What the rate limits count: the address, or for IPv6 its /64 network, since a visitor usually
 * controls all of that.
 */
export function limitKey(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [start, end] = ip.split("::").map((part) => (part ? part.split(":") : []));
  if (!end) return start.slice(0, 4).join(":");
  const zeros = Array(8 - start.length - end.length).fill("0");
  return [...start, ...zeros, ...end].slice(0, 4).join(":");
}

export function bodyTooLarge(request: Request) {
  return Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES;
}

/**
 * The body as text, or undefined when it is larger than MAX_BODY_BYTES. `Content-Length` is only
 * a fast first check (bodyTooLarge): a chunked body has none, so the bytes are counted as they
 * arrive and reading stops at the limit.
 */
export async function readBody(request: Request): Promise<string | undefined> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

export class TurnstileUnavailable extends Error {}

/**
 * Asks Cloudflare whether the Turnstile token is valid. Tokens are single-use, so the chat UI
 * gets a fresh one for every message. Throws TurnstileUnavailable when Cloudflare cannot answer,
 * so the caller fails closed instead of letting the request through unchecked.
 */
export async function verifyTurnstile(token: string, ip: string, env: Env): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new TurnstileUnavailable(String(cause));
  }
  if (!response.ok) throw new TurnstileUnavailable(`siteverify responded with ${response.status}`);
  const result = (await response.json()) as { success?: boolean; hostname?: string };
  if (result.success !== true) return false;
  if (env.TURNSTILE_SECRET_KEY === TURNSTILE_TEST_SECRET) return true;
  // A token solved on another site that embeds the same widget key is not a visit to the chat.
  return allowedHosts(env).includes(result.hostname ?? "");
}
