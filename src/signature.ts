import type { ChatMessage } from "./chat";

/**
 * The browser keeps the conversation and sends it back with every question, so a visitor could
 * write fake earlier answers to steer the model into false claims about Ákos. Each answer is
 * therefore signed when it is sent, and only answers with a valid signature reach the model.
 *
 * The signature follows the answer text after this separator. Models never send it: it is
 * removed from their text before it reaches the browser.
 */
export const SIGNATURE_SEPARATOR = "\u001e";

const encoder = new TextEncoder();

function importKey(secret: string) {
  // Fails closed: without the secret, every answer could be forged.
  if (!secret) throw new Error("ANSWER_SIGNING_KEY is not set");
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function toBase64Url(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array | undefined {
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/**
 * The answer as the browser sends it back: without the last line of follow-up questions, which
 * are shown as buttons. Must match `splitFollowUps` in the portfolio's `src/lib/assistant.ts`.
 */
export function withoutFollowUps(answer: string): string {
  const lines = answer.trimEnd().split("\n");
  if (!/^\s*>/.test(lines.at(-1) ?? "")) return answer;
  return lines.slice(0, -1).join("\n").trimEnd();
}

export async function signAnswer(answer: string, secret: string): Promise<string> {
  const key = await importKey(secret);
  return toBase64Url(
    await crypto.subtle.sign("HMAC", key, encoder.encode(withoutFollowUps(answer))),
  );
}

/**
 * Passes the answer text through, removing any separator a model might send, and appends the
 * separator and the signature once the answer is complete. A stream that breaks gets none.
 */
export function signStream(secret: string): TransformStream<string, string> {
  let answer = "";
  return new TransformStream({
    transform(chunk, controller) {
      const text = chunk.replaceAll(SIGNATURE_SEPARATOR, "");
      answer += text;
      if (text) controller.enqueue(text);
    },
    async flush(controller) {
      controller.enqueue(`${SIGNATURE_SEPARATOR}${await signAnswer(answer, secret)}`);
    },
  });
}

/** A message as the browser sends it: answers carry the signature they were sent with. */
export type SignedMessage = ChatMessage & { signature?: string };

/**
 * Keeps the visitor's messages and only the answers this Worker signed. An answer without a
 * valid signature is dropped rather than rejected, so chats saved before signing still work.
 */
export async function keepSignedAnswers(
  messages: SignedMessage[],
  secret: string,
): Promise<ChatMessage[]> {
  const key = await importKey(secret);
  const kept: ChatMessage[] = [];
  for (const { role, content, signature } of messages) {
    if (role === "assistant") {
      const bytes = signature ? fromBase64Url(signature) : undefined;
      if (!bytes) continue;
      if (!(await crypto.subtle.verify("HMAC", key, bytes, encoder.encode(content)))) continue;
    }
    kept.push({ role, content });
  }
  return kept;
}
