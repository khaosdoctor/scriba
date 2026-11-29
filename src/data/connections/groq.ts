import Groq, { toFile } from "groq-sdk";
import { logger } from "../../libs/log.ts";

const log = logger("transcribe");

/** Bifrost, the homelab's model gateway: its base URL and scriba's virtual key. */
export interface Gateway {
  url: string;
  key: string;
}

/** Groq through Bifrost. The SDK's own `/openai/v1/...` paths are Bifrost's OpenAI
 *  routes, so only the base URL changes. Bifrost adds the key's MCP tools to every chat
 *  call unless told not to; they cost ~12k tokens and Groq's free tier refuses them. */
export function groqClient(gateway: Gateway, timeoutMs: number): Groq {
  return new Groq({
    apiKey: gateway.key,
    baseURL: gateway.url,
    defaultHeaders: { "x-bf-mcp-include-clients": "none" },
    timeout: timeoutMs,
    maxRetries: 0,
  });
}

/** Bifrost routes by provider prefix; a bare Groq model id gets it. */
export const groqModel = (model: string) =>
  model.startsWith("groq/") ? model : `groq/${model}`;

/** Remote: Groq Whisper via Bifrost. Bifrost only proxies /transcriptions, so a note
 *  comes back in the language it was spoken; the enricher translates it into English,
 *  as it does for Parakeet. */
export class GroqTranscriber {
  private groq: Groq;
  constructor(gateway: Gateway) {
    // Parakeet is the retry, so no SDK retries in front of it. The timeout covers the
    // upload plus Whisper on a long note, so it's the SDK's own 60s, said out loud.
    this.groq = groqClient(gateway, 60_000);
  }

  async transcribe(bytes: Uint8Array, ext: string): Promise<string> {
    // Groq validates by extension; Telegram voice is .oga, which isn't in its list.
    const groqExt = ext === "oga" ? "ogg" : ext;
    log.debug({ backend: "groq", ext, bytes: bytes.length }, "transcribing");
    const res = await this.groq.audio.transcriptions.create({
      file: await toFile(bytes, `audio.${groqExt}`),
      model: groqModel("whisper-large-v3"),
      response_format: "text",
    });
    const out = (
      typeof res === "string" ? res : (res as { text: string }).text
    ).trim();
    log.debug({ backend: "groq", chars: out.length }, "transcription complete");
    return out;
  }
}

/** OpenAI-shaped chat message (what the Groq SDK takes). Content is a string for
 *  text turns, or a content-part array for the vision (image) turn. */
export type GroqMessage = { role: "system" | "user"; content: unknown };

export type GroqChatFn = (
  gateway: Gateway,
  model: string,
  messages: GroqMessage[],
  timeoutMs: number,
) => Promise<{ text: string; usage: { input: number; output: number } }>;

export const groqChat: GroqChatFn = async (
  gateway,
  model,
  messages,
  timeoutMs,
) => {
  // No SDK retries: the next tier is the retry, and three timed-out attempts would hold
  // the jot three times as long before it got there.
  const res = await groqClient(gateway, timeoutMs).chat.completions.create({
    model: groqModel(model),
    temperature: 0,
    messages: messages as any,
  });
  return {
    text: res.choices[0]?.message?.content ?? "",
    usage: {
      input: res.usage?.prompt_tokens ?? 0,
      output: res.usage?.completion_tokens ?? 0,
    },
  };
};
