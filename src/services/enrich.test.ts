import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryFn } from "../data/connections/anthropic.ts";
import type { Gateway, GroqChatFn } from "../data/connections/groq.ts";
import { Enricher, ModelsDownError, MS_PER_CHAR } from "./enrich.ts";

type Msg =
  | {
      type: "assistant";
      message: {
        content: Array<{ type: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
    }
  | {
      type: "result";
      result?: unknown;
      subtype?: string;
      structured_output?: unknown;
      is_error?: boolean;
    };

/** Fake SDK query: yields the given messages, and records the last call's prompt + options. */
function fakeQuery(msgs: Msg[]) {
  const calls: { prompt: unknown; options: any }[] = [];
  const fn: QueryFn = ((args: any) => {
    calls.push({ prompt: args.prompt, options: args.options });
    return (async function* () {
      for (const message of msgs) yield message as any;
    })();
  }) as any;
  return { fn, calls };
}

const assistantText = (
  text: string,
  usage?: { input_tokens?: number; output_tokens?: number },
): Msg => ({
  type: "assistant",
  message: { content: [{ type: "text", text }], usage },
});

test("enrich returns parsed text, ambiguous, and usage from clean JSON", async () => {
  const body = JSON.stringify({
    text: "Ran with [[John]] today",
    ambiguous: [{ surface: "no", note: "Norway" }],
  });
  const { fn } = fakeQuery([
    assistantText(body, { input_tokens: 10, output_tokens: 3 }),
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "Ran with John today",
    candidates: [{ surface: "John", note: "John" }],
  });
  assert.equal(out.text, "Ran with [[John]] today");
  assert.deepEqual(out.ambiguous, [{ surface: "no", note: "Norway" }]);
  assert.deepEqual(out.usage, { input: 10, output: 3 });
});

test("enrich defaults ambiguous to [] when the model omits it", async () => {
  const { fn } = fakeQuery([assistantText(JSON.stringify({ text: "hi" }))]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "hi",
    candidates: [],
  });
  assert.deepEqual(out.ambiguous, []);
});

test("enrich parses JSON wrapped in a ```json fence", async () => {
  const { fn } = fakeQuery([assistantText('```json\n{"text":"fenced"}\n```')]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "fenced");
});

test("enrich extracts JSON from surrounding prose via the outermost braces", async () => {
  const { fn } = fakeQuery([
    assistantText('Sure! Here it is: {"text":"embedded"} hope that helps'),
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "embedded");
});

test("enrich throws when the response has no usable JSON", async () => {
  const { fn } = fakeQuery([assistantText("totally not json")]);
  await assert.rejects(
    new Enricher({ query: fn }).enrich({ text: "x", candidates: [] }),
    /no usable JSON/,
  );
});

test("enrich lists candidates in the prompt, or '(none)' when empty", async () => {
  const withCands = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ query: withCands.fn }).enrich({
    text: "hey",
    candidates: [{ surface: "John", note: "John Doe" }],
  });
  assert.match(
    withCands.calls[0]!.prompt as string,
    /- "John" -> \[\[John Doe\]\]/,
  );

  const noCands = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ query: noCands.fn }).enrich({
    text: "hey",
    candidates: [],
  });
  assert.match(
    noCands.calls[0]!.prompt as string,
    /Candidate links:\n\(none\)/,
  );
});

test("enrich tells the model about a merged burst and about the split point only when they apply", async () => {
  const plain = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ query: plain.fn }).enrich({
    text: "short",
    candidates: [],
    splitAt: 280,
  });
  const promptOf = (calls: { prompt: unknown }[]) => calls[0]!.prompt as string;
  assert.doesNotMatch(promptOf(plain.calls), /several quick messages/);
  assert.doesNotMatch(promptOf(plain.calls), /will be split/);

  const both = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ query: both.fn }).enrich({
    text: "a long entry",
    candidates: [],
    merge: true,
    splitAt: 5,
  });
  assert.match(promptOf(both.calls), /several quick messages/);
  assert.match(promptOf(both.calls), /longer than 5 characters/);
});

test("enrich marks forced (registered) candidates in the prompt", async () => {
  const { fn, calls } = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ query: fn }).enrich({
    text: "hey",
    candidates: [
      { surface: "gym", note: "Fitness", forced: true },
      { surface: "John", note: "John Doe" },
    ],
  });
  assert.match(
    calls[0]!.prompt as string,
    /- "gym" -> \[\[Fitness\]\] \(REGISTERED\)/,
  );
  assert.match(calls[0]!.prompt as string, /- "John" -> \[\[John Doe\]\]\n/);
});

test("enrich strips the triple-quote fence from user text so it can't break out", async () => {
  const { fn, calls } = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ query: fn }).enrich({
    text: 'say """hi""" now',
    candidates: [],
  });
  const prompt = calls[0]!.prompt as string;
  // the injected fence chars are gone; the one wrapping the text remains balanced
  assert.equal(prompt.match(/"""/g)?.length, 2);
  assert.match(prompt, /say hi now/);
});

test("run aggregates usage across multiple assistant messages", async () => {
  const { fn } = fakeQuery([
    assistantText('{"text":', { input_tokens: 5, output_tokens: 1 }),
    assistantText('"joined"}', { input_tokens: 2, output_tokens: 4 }),
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "joined");
  assert.deepEqual(out.usage, { input: 7, output: 5 });
});

test("run falls back to the result string when no assistant text is emitted", async () => {
  const { fn } = fakeQuery([
    { type: "result", result: '{"text":"from-result"}' },
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "from-result");
});

test("run ignores the result string when assistant text was already collected", async () => {
  const { fn } = fakeQuery([
    assistantText('{"text":"from-assistant"}'),
    { type: "result", result: '{"text":"IGNORED"}' },
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "from-assistant");
});

test("run skips non-text content blocks", async () => {
  const { fn } = fakeQuery([
    {
      type: "assistant",
      message: {
        content: [
          { type: "thinking" },
          { type: "text", text: '{"text":"kept"}' },
        ],
      },
    },
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "kept");
});

test("run tolerates an assistant message with no content array", async () => {
  const { fn } = fakeQuery([
    { type: "assistant", message: {} } as any,
    assistantText('{"text":"recovered"}'),
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "recovered");
});

test("run tolerates an assistant message with no message payload at all", async () => {
  const { fn } = fakeQuery([
    { type: "assistant" } as any,
    assistantText('{"text":"still-ok"}'),
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "still-ok");
});

test("run treats missing token fields in a usage object as zero", async () => {
  const { fn } = fakeQuery([assistantText('{"text":"ok"}', {})]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.deepEqual(out.usage, { input: 0, output: 0 });
});

test("run ignores a result message whose result is not a string", async () => {
  const { fn } = fakeQuery([
    { type: "result", result: 123 } as any,
    assistantText('{"text":"text-wins"}'),
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "text-wins");
});

test("enrich throws when braces are present but the span is not valid JSON", async () => {
  const { fn } = fakeQuery([assistantText("here: {nope, not json} end")]);
  await assert.rejects(
    new Enricher({ query: fn }).enrich({ text: "x", candidates: [] }),
    /no usable JSON/,
  );
});

test("run passes the model to the SDK only when one is set", async () => {
  const withModel = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ model: "claude-x", query: withModel.fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(withModel.calls[0]!.options.model, "claude-x");
  // structured output: the tool call takes a turn, plus room for one re-ask
  assert.equal(withModel.calls[0]!.options.maxTurns, 3);

  const noModel = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ query: noModel.fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal("model" in noModel.calls[0]!.options, false);
});

test("the model is the caller's alone: AGENT_MODEL in the environment is never read here", async () => {
  const saved = process.env.AGENT_MODEL;
  process.env.AGENT_MODEL = "claude-from-env";
  try {
    const { fn, calls } = fakeQuery([assistantText('{"text":"ok"}')]);
    await new Enricher({ query: fn }).enrich({ text: "x", candidates: [] });
    assert.equal("model" in calls[0]!.options, false);
  } finally {
    delete process.env.AGENT_MODEL;
    if (saved !== undefined) process.env.AGENT_MODEL = saved;
  }
});

test("describeImage returns a trimmed caption", async () => {
  const { fn } = fakeQuery([assistantText("  a cat on a couch  ")]);
  const out = await new Enricher({ query: fn }).describeImage(
    new Uint8Array([1, 2]),
    "image/png",
  );
  assert.equal(out, "a cat on a couch");
});

test("editText returns the trimmed edit", async () => {
  const { fn } = fakeQuery([assistantText("  fixed line  ")]);
  const out = await new Enricher({ query: fn }).editText("old line", "fix it");
  assert.equal(out, "fixed line");
});

test("editText keeps the current text when the edit comes back empty", async () => {
  const { fn } = fakeQuery([assistantText("   ")]);
  const out = await new Enricher({ query: fn }).editText(
    "keep me",
    "do nothing",
  );
  assert.equal(out, "keep me");
});

/** A query fn that throws while streaming — simulates the subscription SDK out of usage. */
function failQuery(message = "usage limit reached"): QueryFn {
  return (() => {
    async function* gen() {
      if (message) throw new Error(message);
      yield undefined as never;
    }
    return gen();
  }) as unknown as QueryFn;
}

function fakeGroq(text: string) {
  const calls: { gateway: Gateway; model: string; messages: unknown[] }[] = [];
  const fn: GroqChatFn = async (gateway, model, messages) => {
    calls.push({ gateway, model, messages });
    return { text, usage: { input: 1, output: 2 } };
  };
  return { fn, calls };
}

test("enrich falls back to Groq when the subscription SDK is out of usage", async () => {
  const groq = fakeGroq('{"text":"linked via [[Foo]]","ambiguous":[]}');
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery(),
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "gsk_test" },
        model: "llama-3.3-70b-versatile",
      },
    ],
    groqChat: groq.fn,
  });
  const res = await enricher.enrich({ text: "hi Foo", candidates: [] });
  assert.equal(res.text, "linked via [[Foo]]");
  assert.equal(res.usage.output, 2);
  assert.equal(groq.calls.length, 1);
  assert.equal(groq.calls[0]!.model, "llama-3.3-70b-versatile");
  assert.equal(groq.calls[0]!.gateway.key, "gsk_test");
});

test("enrich rethrows when the SDK fails and no Groq fallback is configured", async () => {
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery("boom"),
  });
  await assert.rejects(
    () => enricher.enrich({ text: "hi", candidates: [] }),
    /boom/,
  );
});

test("editText falls back to Groq when the SDK is out of usage", async () => {
  const groq = fakeGroq("edited on the free model");
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery(),
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "gsk_test" },
        model: "openai/gpt-oss-120b",
      },
    ],
    groqChat: groq.fn,
  });
  const out = await enricher.editText("original", "make it better");
  assert.equal(out, "edited on the free model");
  assert.equal(groq.calls.length, 1);
});

/** A query fn that throws its first `failFirst` calls, then streams `text`. */
function flakyQuery(failFirst: number, text: string): QueryFn {
  let calls = 0;
  return (() => {
    const fail = calls < failFirst;
    calls++;
    async function* gen() {
      if (fail) throw new Error("usage out");
      yield {
        type: "assistant",
        message: { content: [{ type: "text", text }] },
      };
    }
    return gen();
  }) as unknown as QueryFn;
}

test("warns once when switching to the fallback and once when usage recovers", async () => {
  const groq = fakeGroq('{"text":"free","ambiguous":[]}');
  const switches: { to: string; model: string; err?: unknown }[] = [];
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: flakyQuery(2, '{"text":"ok","ambiguous":[]}'),
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "k" },
        model: "openai/gpt-oss-120b",
      },
    ],
    groqChat: groq.fn,
    notifySwitch: (to, model, err) => {
      switches.push({ to, model, err });
    },
  });
  await enricher.enrich({ text: "a", candidates: [] }); // fail → switch to fallback
  await enricher.enrich({ text: "b", candidates: [] }); // fail → already on fallback, no switch
  await enricher.enrich({ text: "c", candidates: [] }); // SDK ok → switch back to primary
  assert.deepEqual(
    switches.map((entry) => entry.to),
    ["fallback", "primary"],
  );
  assert.equal(switches[0]!.model, "openai/gpt-oss-120b");
  assert.equal(switches[1]!.model, "claude-haiku-4-5");
  assert.equal((switches[0]!.err as Error).message, "usage out"); // failure reason surfaced
  assert.equal(switches[1]!.err, undefined); // recovery carries no error
  assert.equal(groq.calls.length, 2); // fallback used for the two failing calls only
});

/** A query fn that fails for every model in `downModels` and answers `text` otherwise,
 *  recording which model each call asked for. */
function modelQuery(downModels: Set<string>, text: string) {
  const models: string[] = [];
  const fn = ((req: any) => {
    const model = req.options.model;
    models.push(model);
    async function* gen() {
      if (downModels.has(model)) throw new Error(`${model} down`);
      yield {
        type: "assistant",
        message: { content: [{ type: "text", text }] },
      };
    }
    return gen();
  }) as unknown as QueryFn;
  return { fn, models };
}

test("chain runs haiku → sonnet → groq, each only when the one before fails", async () => {
  const down = new Set(["claude-haiku-4-5"]);
  const fake = modelQuery(down, '{"text":"from claude","ambiguous":[]}');
  const groq = fakeGroq('{"text":"from groq","ambiguous":[]}');
  const switches: string[] = [];
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: fake.fn,
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "k" },
        model: "openai/gpt-oss-120b",
      },
    ],
    groqChat: groq.fn,
    backupModel: "claude-sonnet-5",
    notifySwitch: (to, model) => {
      switches.push(`${to}:${model}`);
    },
  });

  // haiku down → sonnet answers
  const first = await enricher.enrich({ text: "a", candidates: [] });
  assert.equal(first.text, "from claude");
  assert.deepEqual(fake.models, ["claude-haiku-4-5", "claude-sonnet-5"]);

  // both Claude models down → groq answers
  down.add("claude-sonnet-5");
  const second = await enricher.enrich({ text: "b", candidates: [] });
  assert.equal(second.text, "from groq");
  assert.equal(groq.calls.length, 1);

  // everything back → haiku answers, no backup call
  down.clear();
  fake.models.length = 0;
  await enricher.enrich({ text: "c", candidates: [] });
  assert.deepEqual(fake.models, ["claude-haiku-4-5"]);

  assert.deepEqual(switches, [
    "fallback:claude-sonnet-5",
    "fallback:openai/gpt-oss-120b",
    "primary:claude-haiku-4-5",
  ]);
});

test("backup model equal to the chosen one is not tried twice", async () => {
  const fake = modelQuery(new Set(["claude-sonnet-5"]), "x");
  const enricher = new Enricher({
    model: "claude-sonnet-5",
    query: fake.fn,
    backupModel: "claude-sonnet-5",
  });
  await assert.rejects(() => enricher.editText("old", "fix"), /sonnet-5 down/);
  assert.deepEqual(fake.models, ["claude-sonnet-5"]);
});

test("an unusable answer moves down the chain like a failed call", async () => {
  const models: string[] = [];
  const fn = ((req: any) => {
    const model = req.options.model;
    models.push(model);
    const text =
      model === "claude-haiku-4-5"
        ? "sorry, no JSON here"
        : '{"text":"from sonnet","ambiguous":[]}';
    async function* gen() {
      yield {
        type: "assistant",
        message: { content: [{ type: "text", text }] },
      };
    }
    return gen();
  }) as unknown as QueryFn;
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: fn,
    backupModel: "claude-sonnet-5",
  });
  const res = await enricher.enrich({ text: "a", candidates: [] });
  assert.equal(res.text, "from sonnet");
  assert.deepEqual(models, ["claude-haiku-4-5", "claude-sonnet-5"]);
});

test("enrich requests structured output and uses it directly, skipping text parsing", async () => {
  const { fn, calls } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      result: "ignored — structured_output wins",
      structured_output: {
        text: "Ran with [[John]] today",
        ambiguous: [{ surface: "no", note: "Norway" }],
      },
    },
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "Ran with John today",
    candidates: [{ surface: "John", note: "John" }],
  });
  assert.equal(out.text, "Ran with [[John]] today");
  assert.deepEqual(out.ambiguous, [{ surface: "no", note: "Norway" }]);
  assert.equal(calls[0]!.options.outputFormat.type, "json_schema");
  assert.deepEqual(calls[0]!.options.outputFormat.schema.required, [
    "text",
    "ambiguous",
    "tasks",
    "til",
  ]);
  // The schema asks for tasks every time, but a payload without them still parses — the
  // Groq fallback has no structured output to enforce the shape.
  assert.deepEqual(out.tasks, []);
});

test("enrich reports the tasks the entry says are still to do", async () => {
  const { fn } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      structured_output: {
        text: "Long day. I need to call the vet tomorrow.",
        ambiguous: [],
        tasks: [
          { description: "Call the vet", due: "tomorrow", type: "personal" },
          { description: "Answer the RFC", type: "work" },
        ],
      },
    },
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "Long day. I need to call the vet tomorrow.",
    candidates: [],
  });
  assert.deepEqual(out.tasks, [
    { description: "Call the vet", due: "tomorrow", type: "personal" },
    { description: "Answer the RFC", type: "work" },
  ]);
});

test("a response with no tasks field is a response with no tasks", async () => {
  const { fn } = fakeQuery([
    assistantText('{"text":"plain day","ambiguous":[]}'),
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "plain day",
    candidates: [],
  });
  assert.deepEqual(out.tasks, []);
  assert.equal(out.text, "plain day");
});

test("extractTask reads a line into a task, timing left as the author's words", async () => {
  const { fn, calls } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      structured_output: {
        description: "Answer Pavlo about the Hive review",
        due: "next friday",
        type: "work",
      },
    },
  ]);
  const out = await new Enricher({ query: fn }).extractTask(
    "gotta answer pavlo re hive by next friday",
  );
  assert.deepEqual(out, {
    description: "Answer Pavlo about the Hive review",
    due: "next friday",
    type: "work",
  });
  // The dates come back as phrases: chrono resolves them, so the model is never asked
  // what today is.
  assert.equal(calls[0]!.options.outputFormat.type, "json_schema");
  assert.match(calls[0]!.options.systemPrompt, /do NOT calculate anything/);
});

test("extractTask fails loudly when nothing usable comes back", async () => {
  const { fn } = fakeQuery([assistantText("sorry, I can't do that")]);
  await assert.rejects(
    () => new Enricher({ query: fn }).extractTask("buy milk"),
    /no usable JSON/,
  );
});

test("editText and describeImage don't request structured output", async () => {
  const { fn: editFn, calls: editCalls } = fakeQuery([assistantText("edited")]);
  await new Enricher({ query: editFn }).editText("old", "fix it");
  assert.equal("outputFormat" in editCalls[0]!.options, false);

  const { fn: visionFn, calls: visionCalls } = fakeQuery([
    assistantText("a cat"),
  ]);
  await new Enricher({ query: visionFn }).describeImage(
    new Uint8Array([1]),
    "image/png",
  );
  assert.equal("outputFormat" in visionCalls[0]!.options, false);
});

test("enrich falls back to text parsing when structured_output fails schema validation", async () => {
  const { fn } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      result: '{"text":"from-text-fallback","ambiguous":[]}',
      structured_output: { text: 42 }, // wrong type, and missing "ambiguous"
    },
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "from-text-fallback");
});

test("enrich throws when the SDK gives up on structured output (error subtype)", async () => {
  const { fn } = fakeQuery([
    { type: "result", subtype: "error_max_structured_output_retries" },
  ]);
  await assert.rejects(
    new Enricher({ query: fn }).enrich({ text: "x", candidates: [] }),
    /agent gave up producing a usable result/,
  );
});

test("enrich falls back to Groq text-parsing when structured output is exhausted", async () => {
  const groq = fakeGroq('{"text":"rescued by groq","ambiguous":[]}');
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: fakeQuery([
      { type: "result", subtype: "error_max_structured_output_retries" },
    ]).fn,
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "gsk_test" },
        model: "llama-3.3-70b-versatile",
      },
    ],
    groqChat: groq.fn,
  });
  const out = await enricher.enrich({ text: "x", candidates: [] });
  assert.equal(out.text, "rescued by groq");
  assert.equal(groq.calls.length, 1);
});

test("a fallback answer nested inside its own text field is unwrapped, not journaled as JSON", async () => {
  const inner = JSON.stringify({
    text: "I enrolled in an electronics course in Portuguese",
    ambiguous: [{ surface: "Portuguese", note: "Portugal" }],
    tasks: [{ description: "Do one class a day", type: "personal" }],
  });
  const groq = fakeGroq(
    JSON.stringify({ text: inner, ambiguous: [], tasks: [] }),
  );
  const res = await new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery(),
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: groq.fn,
  }).enrich({ text: "x", candidates: [] });
  assert.equal(res.text, "I enrolled in an electronics course in Portuguese");
  assert.deepEqual(res.ambiguous, [
    { surface: "Portuguese", note: "Portugal" },
  ]);
  assert.equal(res.tasks.length, 1);
});

const structuredTil = async (structured_output: object) => {
  const { fn, calls } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      result: "ignored, structured_output wins",
      structured_output,
    },
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  return { out, calls };
};

test("structured output carries til straight through and leaves the text alone", async () => {
  const { out } = await structuredTil({
    text: "TIL sqlite has WAL",
    ambiguous: [],
    tasks: [],
    til: true,
  });
  assert.equal(out.til, true);
  assert.equal(out.text, "TIL sqlite has WAL");
});

test("structured output without til, or with til false, is a valid answer that is not a TIL", async () => {
  for (const answer of [
    { text: "a", ambiguous: [] },
    { text: "a", ambiguous: [], til: false },
  ]) {
    const { out } = await structuredTil(answer);
    assert.equal(out.til, false);
    assert.equal(out.text, "a");
  }
});

test("a fenced fallback answer still yields til", async () => {
  const res = await new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery(),
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: fakeGroq(
      '```json\n{"text":"a","ambiguous":[],"tasks":[],"til":true}\n```',
    ).fn,
  }).enrich({ text: "x", candidates: [] });
  assert.equal(res.til, true);
});

test("only a literal true counts as til on the fallback path", async () => {
  for (const til of [null, 0, 1, "true", "TRUE", [], {}, "false", false]) {
    const res = await new Enricher({
      model: "claude-haiku-4-5",
      query: failQuery(),
      fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
      groqChat: fakeGroq(JSON.stringify({ text: "a", ambiguous: [], til })).fn,
    }).enrich({ text: "x", candidates: [] });
    assert.equal(res.til, false, JSON.stringify(til));
  }
});

test("the til field is read when it is true and defaults to false when absent or malformed", async () => {
  const ask = async (answer: object) =>
    (
      await new Enricher({
        model: "claude-haiku-4-5",
        query: failQuery(),
        fallbacks: [
          { gateway: { url: "http://bifrost", key: "k" }, model: "m" },
        ],
        groqChat: fakeGroq(JSON.stringify(answer)).fn,
      }).enrich({ text: "x", candidates: [] })
    ).til;
  assert.equal(await ask({ text: "a", ambiguous: [], til: true }), true);
  assert.equal(await ask({ text: "a", ambiguous: [] }), false);
  assert.equal(await ask({ text: "a", ambiguous: [], til: "yes" }), false);
});

test("a fallback answer with raw line breaks inside the text still parses", async () => {
  const groq = fakeGroq(
    '{"text": "I made a list.\n\nI still want to write again.", "ambiguous": [], "tasks": []}',
  );
  const res = await new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery(),
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: groq.fn,
  }).enrich({ text: "x", candidates: [] });
  assert.equal(res.text, "I made a list.\n\nI still want to write again.");
});

test("the prompt's triple-quote fence echoed around the text is stripped", async () => {
  const groq = fakeGroq(
    JSON.stringify({ text: '"""Like I have to go out,"""', ambiguous: [] }),
  );
  const res = await new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery(),
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: groq.fn,
  }).enrich({ text: "x", candidates: [] });
  assert.equal(res.text, "Like I have to go out,");
});

test("structured output whose text holds the whole JSON answer is unwrapped", async () => {
  const { fn } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      structured_output: {
        text: '{"text": "At least I finished my website", "ambiguous": [], "tasks": []}',
        ambiguous: [],
        tasks: [],
      },
    },
  ]);
  const out = await new Enricher({ query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.equal(out.text, "At least I finished my website");
});

/** A query whose stream never yields: a CLI subprocess that went quiet. */
const hangingQuery = (() =>
  (async function* () {
    await new Promise(() => {});
  })()) as unknown as QueryFn;

test("a Claude call that hangs times out and the chain moves on", async () => {
  const groq = fakeGroq('{"text":"rescued","ambiguous":[]}');
  const out = await new Enricher({
    model: "claude-haiku-4-5",
    query: hangingQuery,
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: groq.fn,
    timeoutMs: 20,
  }).enrich({ text: "x", candidates: [] });
  assert.equal(out.text, "rescued");
});

test("the SDK gets an abort controller and the chat fallbacks get the timeout", async () => {
  const { fn, calls } = fakeQuery([assistantText('{"text":"ok"}')]);
  await new Enricher({ model: "m", query: fn }).enrich({
    text: "x",
    candidates: [],
  });
  assert.ok(calls[0]!.options.abortController instanceof AbortController);
  // no extended thinking: it was most of haiku's time on every jot
  assert.deepEqual(calls[0]!.options.thinking, { type: "disabled" });
  // and low effort for the 5.5 models, which think regardless
  assert.equal(calls[0]!.options.effort, "low");

  const seen: (number | undefined)[] = [];
  const groqFn: GroqChatFn = async (_k, _m, _msgs, timeoutMs) => {
    seen.push(timeoutMs);
    return { text: '{"text":"ok"}', usage: { input: 0, output: 0 } };
  };
  await new Enricher({
    model: "m",
    query: failQuery(),
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "g" }],
    groqChat: groqFn,
    timeoutMs: 1234,
  }).enrich({ text: "x", candidates: [] });
  assert.deepEqual(seen, [1234 + MS_PER_CHAR]);
});

test("the cap grows with the text the answer writes back", async () => {
  const seen: (number | undefined)[] = [];
  const groqFn: GroqChatFn = async (_k, _m, _msgs, timeoutMs) => {
    seen.push(timeoutMs);
    return { text: '{"text":"ok"}', usage: { input: 0, output: 0 } };
  };
  const enricher = new Enricher({
    model: "m",
    query: failQuery(),
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "g" }],
    groqChat: groqFn,
    timeoutMs: 35_000,
  });
  const transcript = "y".repeat(3000);
  await enricher.fixTranscript(transcript, "sonnet");
  await enricher.enrich({ text: transcript, candidates: [] });
  await enricher.editText(transcript, "fix it");
  assert.deepEqual(seen, [44_000, 44_000, 44_000]);

  // a slow answer to a long transcript is waited for instead of timed out
  const slowQuery = (() =>
    (async function* () {
      await new Promise((resolve) => setTimeout(resolve, 50));
      yield assistantText("cleaned");
    })()) as unknown as QueryFn;
  const fixed = await new Enricher({
    query: slowQuery,
    timeoutMs: 20,
  }).fixTranscript("z".repeat(30), "sonnet");
  assert.equal(fixed, "cleaned");
});

test("the voice fix's own chain never sends an enrichment switch notice", async () => {
  const fake = modelQuery(new Set(["claude-sonnet-5"]), '{"text":"ok"}');
  const switches: string[] = [];
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: fake.fn,
    backupModel: "claude-sonnet-5",
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "k" },
        model: "g",
        name: "Groq",
      },
    ],
    groqChat: fakeGroq("cleaned by groq").fn,
    notifySwitch: (to, model) => {
      switches.push(`${to}:${model}`);
    },
  });
  // sonnet fails the voice fix and Groq answers at the chain's second step
  assert.equal(
    await enricher.fixTranscript("raw", "claude-sonnet-5"),
    "cleaned by groq",
  );
  // enrichment itself never left haiku
  await enricher.enrich({ text: "x", candidates: [] });
  assert.deepEqual(switches, []);
});

test("a step that keeps failing is skipped once its circuit opens", async () => {
  const claudeCalls: string[] = [];
  const query = ((args: any) => {
    claudeCalls.push(args.options.model);
    return failQuery("overloaded 529")(args);
  }) as unknown as QueryFn;
  const groq = fakeGroq('{"text":"ok","ambiguous":[]}');
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query,
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "k" },
        model: "g",
        name: "Groq",
      },
    ],
    groqChat: groq.fn,
  });
  for (let attempt = 0; attempt < 5; attempt++)
    await enricher.enrich({ text: "x", candidates: [] });
  // three failures open haiku's circuit; jots four and five go straight to Groq
  assert.equal(claudeCalls.length, 3);
  assert.equal(groq.calls.length, 5);
});

test("every step down: the chain throws ModelsDownError once and says so once", async () => {
  const clock = { now: 0 };
  const notices: string[] = [];
  const failGroq: GroqChatFn = async () => {
    throw new Error("Connection error.");
  };
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery("overloaded 529"),
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "k" },
        model: "g",
        name: "Groq",
      },
    ],
    groqChat: failGroq,
    timeoutMs: 35_000,
    now: () => clock.now,
    notifySwitch: (to) => {
      notices.push(to);
    },
  });
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(enricher.enrich({ text: "x", candidates: [] }));
  assert.equal(enricher.available(), true);
  await assert.rejects(
    enricher.enrich({ text: "x", candidates: [] }),
    ModelsDownError,
  );
  assert.equal(enricher.available(), false);
  // open circuits: nothing is called, and the down notice isn't repeated
  await assert.rejects(
    enricher.enrich({ text: "x", candidates: [] }),
    ModelsDownError,
  );
  assert.deepEqual(notices, ["down"]);
  // the cooldown runs out: a trial call goes through again
  clock.now = 120_000;
  assert.equal(enricher.available(), true);
});

test("the switch notice carries the error that moved it down the chain", async () => {
  const errs: unknown[] = [];
  const { fn } = fakeQuery([assistantText('{"text":"ok"}')]);
  const query = ((args: any) =>
    args.options.model === "claude-haiku-4-5"
      ? failQuery("usage limit reached")(args)
      : fn(args)) as unknown as QueryFn;
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query,
    fallbacks: [],
    backupModel: "claude-sonnet-5",
    notifySwitch: (_to, _model, err) => {
      errs.push(err);
    },
  });
  await enricher.enrich({ text: "x", candidates: [] });
  assert.equal((errs[0] as Error).message, "usage limit reached");
});

test("a failure no cooldown can fix never opens a circuit, so jots aren't held on it", async () => {
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery("invalid x-api-key (401)"),
  });
  for (let attempt = 0; attempt < 5; attempt++)
    await assert.rejects(enricher.enrich({ text: "x", candidates: [] }), {
      message: "invalid x-api-key (401)",
    });
  assert.equal(enricher.available(), true);
});

test("an unusable answer never trips the breaker, even when it reads like an outage", async () => {
  // the rejection quotes the answer, and "500" in it would match isRecoverable's 5xx
  const groq = fakeGroq("I walked 500 metres on a network of trails today");
  const enricher = new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery("invalid x-api-key (401)"),
    fallbacks: [
      {
        gateway: { url: "http://bifrost", key: "k" },
        model: "g",
        name: "Groq",
      },
    ],
    groqChat: groq.fn,
  });
  for (let attempt = 0; attempt < 4; attempt++)
    await assert.rejects(enricher.enrich({ text: "x", candidates: [] }));
  assert.equal(groq.calls.length, 4);
  assert.equal(enricher.available(), true);
});

test("a fallback's malformed lists are dropped instead of trusted", async () => {
  const groq = fakeGroq('{"text":"x","ambiguous":"none","tasks":{}}');
  const out = await new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery(),
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: groq.fn,
  }).enrich({ text: "x", candidates: [] });
  assert.equal(out.text, "x");
  assert.deepEqual(out.ambiguous, []);
  assert.deepEqual(out.tasks, []);
});

test("an API error reported as a success result moves down the chain", async () => {
  const { fn } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      result: "API Error: 529 overloaded",
    } as Msg,
  ]);
  const groq = fakeGroq('{"text":"rescued","ambiguous":[]}');
  const out = await new Enricher({
    model: "claude-haiku-4-5",
    query: fn,
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: groq.fn,
  }).enrich({ text: "x", candidates: [] });
  assert.equal(out.text, "rescued");
});

const taskProperties = {
  description: { type: "string" },
  start: { type: "string" },
  due: { type: "string" },
  type: { type: "string", enum: ["work", "personal"] },
};

test("the SDK receives these exact output schemas for enrichment and task extraction", async () => {
  const enrich = fakeQuery([
    {
      type: "result",
      subtype: "success",
      structured_output: { text: "a", ambiguous: [], tasks: [], til: false },
    },
  ]);
  await new Enricher({ query: enrich.fn }).enrich({
    text: "a",
    candidates: [],
  });
  assert.deepEqual(enrich.calls[0]!.options.outputFormat, {
    type: "json_schema",
    schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        ambiguous: {
          type: "array",
          items: {
            type: "object",
            properties: {
              surface: { type: "string" },
              note: { type: "string" },
            },
            required: ["surface", "note"],
            additionalProperties: false,
          },
        },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: taskProperties,
            required: ["description"],
            additionalProperties: false,
          },
        },
        til: { type: "boolean" },
        past: { type: "string" },
        tilText: { type: "string" },
        pastText: { type: "string" },
      },
      required: ["text", "ambiguous", "tasks", "til"],
      additionalProperties: false,
    },
  });

  const task = fakeQuery([
    {
      type: "result",
      subtype: "success",
      structured_output: { description: "d", type: "personal" },
    },
  ]);
  await new Enricher({ query: task.fn }).extractTask("d");
  assert.deepEqual(task.calls[0]!.options.outputFormat, {
    type: "json_schema",
    schema: {
      type: "object",
      properties: taskProperties,
      required: ["description", "type"],
      additionalProperties: false,
    },
  });
});

test("past carries the author's words through, trimmed, and is absent when blank or missing", async () => {
  const { out } = await structuredTil({
    text: "Fixed the bike",
    ambiguous: [],
    tasks: [],
    til: false,
    past: "  on tuesday ",
  });
  assert.equal(out.past, "on tuesday");
  for (const past of [undefined, "", "   "]) {
    const { out: blank } = await structuredTil({
      text: "a",
      ambiguous: [],
      past,
    });
    assert.equal(blank.past, undefined);
  }
});

test("the rewrites come through only beside the flag they belong to", async () => {
  const { out } = await structuredTil({
    text: "At least today I learned that balloons can fly",
    ambiguous: [],
    tasks: [],
    til: true,
    tilText: " Balloons can fly ",
    past: "last tuesday",
    pastText: "I went to the bar with [[Ada]]",
  });
  assert.equal(out.tilText, "Balloons can fly");
  assert.equal(out.pastText, "I went to the bar with [[Ada]]");
  const { out: stray } = await structuredTil({
    text: "a",
    ambiguous: [],
    tasks: [],
    til: false,
    tilText: "b",
    pastText: "c",
  });
  assert.equal(stray.tilText, undefined);
  assert.equal(stray.pastText, undefined);
});

test("a jot already filed as a TIL asks for the learning alone as the text", async () => {
  const { fn, calls } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      result: "",
      structured_output: { text: "Balloons can fly", ambiguous: [] },
    },
  ]);
  const enricher = new Enricher({ query: fn });
  await enricher.enrich({ text: "that balloons can fly", candidates: [] });
  await enricher.enrich({
    text: "that balloons can fly",
    candidates: [],
    til: true,
  });
  const prompts = calls.map((call) => JSON.stringify(call));
  assert.doesNotMatch(prompts[0]!, /already filed as a TIL/);
  assert.match(prompts[1]!, /already filed as a TIL/);
});

test("past nested inside a wrapped answer is still read on the fallback path", async () => {
  const res = await new Enricher({
    model: "claude-haiku-4-5",
    query: failQuery(),
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: fakeGroq(
      JSON.stringify({
        text: JSON.stringify({ text: "a", ambiguous: [], past: "yesterday" }),
      }),
    ).fn,
  }).enrich({ text: "x", candidates: [] });
  assert.equal(res.text, "a");
  assert.equal(res.past, "yesterday");
});

test("confirmPastDay is true only on a structured sameDay true, and false on any failure", async () => {
  const ask = async (structured_output: unknown) => {
    const { fn, calls } = fakeQuery([
      { type: "result", subtype: "success", result: "", structured_output },
    ]);
    const sameDay = await new Enricher({ query: fn }).confirmPastDay(
      "on tuesday I fixed the bike",
      "on tuesday",
    );
    return { sameDay, calls };
  };
  const yes = await ask({ sameDay: true });
  assert.equal(yes.sameDay, true);
  assert.match(String(yes.calls[0]!.prompt), /on tuesday I fixed the bike/);
  assert.equal(yes.calls[0]!.options.outputFormat.type, "json_schema");
  assert.equal((await ask({ sameDay: false })).sameDay, false);
  assert.equal((await ask({ nope: 1 })).sameDay, false);
  const down = await new Enricher({ query: failQuery() }).confirmPastDay(
    "x",
    "yesterday",
  );
  assert.equal(down, false);
});

test("confirmPastDay asks only the judge model: when it fails, no backup or Groq step can approve a move", async () => {
  const groq = fakeGroq('{"sameDay": true}');
  const models: string[] = [];
  const failing: QueryFn = ((args: any) => {
    models.push(args.options.model);
    return failQuery()(args);
  }) as any;
  const sameDay = await new Enricher({
    model: "claude-sonnet-5-5",
    backupModel: "claude-haiku-5-5",
    judgeModel: "claude-sonnet-5-5",
    query: failing,
    fallbacks: [{ gateway: { url: "http://bifrost", key: "k" }, model: "m" }],
    groqChat: groq.fn,
  }).confirmPastDay("x", "yesterday");
  assert.equal(sameDay, false);
  assert.deepEqual(models, ["claude-sonnet-5-5"]);
  assert.equal(groq.calls.length, 0);
});

test("confirmPastDay uses the judge model even when enrichment runs on another", async () => {
  const { fn, calls } = fakeQuery([
    {
      type: "result",
      subtype: "success",
      result: "",
      structured_output: { sameDay: true },
    },
  ]);
  const sameDay = await new Enricher({
    model: "claude-haiku-5-5",
    judgeModel: "claude-sonnet-5-5",
    query: fn,
  }).confirmPastDay("x", "yesterday");
  assert.equal(sameDay, true);
  assert.equal(calls[0]!.options.model, "claude-sonnet-5-5");
});
