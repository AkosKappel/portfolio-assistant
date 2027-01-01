import type { ChatMessage } from "./chat";

/**
 * The browser keeps the conversation and sends it back with every question, so a visitor could
 * write fake earlier answers to steer the model into false claims about Ákos. Each answer is
 * therefore signed together with its question when it is sent, and only answers with a valid
 * signature, below that question, reach the model.
 *
 * The signature follows the answer text after this separator. Models never send it: it is
 * removed from their text before it reaches the browser.
 */
export const SIGNATURE_SEPARATOR = "\u001e";

/**
 * A job description is too long to send back, so the browser replaces it with this line in later
 * questions. Must match `trimHistory` in the portfolio's `src/lib/assistant.ts`.
 */
export const JOB_DESCRIPTION_LINE = "(I pasted a job description to compare with his portfolio.)";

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

/** What is signed. JSON keeps the border between the two texts unambiguous. */
const signedText = (question: string, answer: string) =>
  encoder.encode(JSON.stringify([question, answer]));

export async function signAnswer(
  question: string,
  answer: string,
  secret: string,
): Promise<string> {
  const key = await importKey(secret);
  return toBase64Url(
    await crypto.subtle.sign("HMAC", key, signedText(question, withoutFollowUps(answer))),
  );
}

/**
 * Passes the answer text through, removing any separator a model might send, and appends the
 * separator and the signature once the answer is complete. A stream that breaks gets none.
 */
export function signStream(question: string, secret: string): TransformStream<string, string> {
  let answer = "";
  return new TransformStream({
    transform(chunk, controller) {
      const text = chunk.replaceAll(SIGNATURE_SEPARATOR, "");
      answer += text;
      if (text) controller.enqueue(text);
    },
    async flush(controller) {
      controller.enqueue(`${SIGNATURE_SEPARATOR}${await signAnswer(question, answer, secret)}`);
    },
  });
}

/** A message as the browser sends it: answers carry the signature they were sent with. */
export type SignedMessage = ChatMessage & { signature?: string };

/**
 * Keeps the visitor's messages and only the answers this Worker gave to them. An answer without a
 * valid signature is dropped rather than rejected, so chats saved before signing still work.
 */
export async function keepSignedAnswers(
  messages: SignedMessage[],
  secret: string,
): Promise<ChatMessage[]> {
  const key = await importKey(secret);
  const kept: ChatMessage[] = [];
  let question = "";
  for (const { role, content, signature } of messages) {
    if (role === "assistant") {
      const bytes = signature ? fromBase64Url(signature) : undefined;
      if (!bytes) continue;
      if (!(await crypto.subtle.verify("HMAC", key, bytes, signedText(question, content))))
        continue;
    } else {
      question = content;
    }
    kept.push({ role, content });
  }
  return kept;
}
