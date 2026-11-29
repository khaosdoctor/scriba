import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { GroqTranscriber, groqChat, groqModel } from "./groq.ts";

type Seen = { url: string; authorization: string; mcp: string; body: string };
const seen: Seen[] = [];
const answer: { type: string; body: string } = { type: "text/plain", body: "" };

// A loopback stand-in for Bifrost: records each request and answers with `answer`.
const server: Server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  seen.push({
    url: req.url ?? "",
    authorization: String(req.headers.authorization),
    mcp: String(req.headers["x-bf-mcp-include-clients"]),
    body: Buffer.concat(chunks).toString("utf8"),
  });
  res.writeHead(200, { "content-type": answer.type }).end(answer.body);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const gateway = {
  url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  key: "vk",
};
after(() => new Promise<void>((resolve) => void server.close(() => resolve())));

const messages = [
  { role: "system" as const, content: "be brief" },
  { role: "user" as const, content: "hi" },
];

test("a Telegram voice note goes to Bifrost's Groq Whisper as .ogg, transcribed and trimmed", async () => {
  answer.type = "text/plain";
  answer.body = "  hello world \n";
  const out = await new GroqTranscriber(gateway).transcribe(
    new Uint8Array([1, 2, 3]),
    "oga",
  );
  const request = seen.at(-1)!;
  assert.equal(out, "hello world");
  // /transcriptions, not /translations: Bifrost doesn't proxy translations, and the
  // enricher translates into English anyway.
  assert.ok(request.url.endsWith("/openai/v1/audio/transcriptions"));
  assert.equal(request.authorization, "Bearer vk");
  assert.equal(request.mcp, "none");
  assert.match(request.body, /filename="audio\.ogg"/);
  assert.match(request.body, /groq\/whisper-large-v3/);
});

test("an audio file keeps its own extension, and a JSON answer is read as well", async () => {
  answer.type = "application/json";
  answer.body = JSON.stringify({ text: " transcribed " });
  const out = await new GroqTranscriber(gateway).transcribe(
    new Uint8Array([1, 2, 3]),
    "mp3",
  );
  assert.equal(out, "transcribed");
  assert.match(seen.at(-1)!.body, /filename="audio\.mp3"/);
});

test("groqChat posts to Bifrost with the Groq prefix, no MCP tools, and reads the usage", async () => {
  answer.type = "application/json";
  answer.body = JSON.stringify({
    choices: [{ message: { content: "ok" } }],
    usage: { prompt_tokens: 3, completion_tokens: 5 },
  });
  const out = await groqChat(gateway, "openai/gpt-oss-120b", messages, 5000);
  const request = seen.at(-1)!;
  assert.deepEqual(out, { text: "ok", usage: { input: 3, output: 5 } });
  assert.ok(request.url.endsWith("/openai/v1/chat/completions"));
  assert.equal(request.authorization, "Bearer vk");
  assert.equal(request.mcp, "none");
  assert.deepEqual(JSON.parse(request.body), {
    model: "groq/openai/gpt-oss-120b",
    temperature: 0,
    messages,
  });
});

test("groqChat counts a reply with no choices and no usage as empty", async () => {
  answer.type = "application/json";
  answer.body = JSON.stringify({ choices: [] });
  const out = await groqChat(gateway, "model-x", messages, 5000);
  assert.deepEqual(out, { text: "", usage: { input: 0, output: 0 } });
});

test("groqModel adds the provider prefix once", () => {
  assert.equal(groqModel("openai/gpt-oss-120b"), "groq/openai/gpt-oss-120b");
  assert.equal(groqModel("groq/whisper-large-v3"), "groq/whisper-large-v3");
});
