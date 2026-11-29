import { z } from "zod";
import {
  type OutputFormat,
  type QueryFn,
  userMessage,
} from "../data/connections/anthropic.ts";
import {
  type Gateway,
  type GroqChatFn,
  type GroqMessage,
  groqChat,
} from "../data/connections/groq.ts";
import type { Candidate } from "../domain/link-rule/entity.ts";
import { TASK_TYPES } from "../domain/task/entity.ts";
import {
  type DetectedTask,
  DetectedTaskSchema,
} from "../domain/task/structures.ts";
import { logger } from "../libs/log.ts";
import {
  CircuitBreaker,
  isRecoverable,
  parseModelJson,
  type SwitchTarget,
  stripWrappingQuotes,
  unwrapModelPayload,
} from "../libs/model.ts";
import { errorText } from "../libs/text.ts";
import {
  ENRICH_JSON_ONLY,
  type EnrichInput,
  enrichPrompt,
  fence,
  SAME_DAY_SYSTEM,
  SYSTEM,
  TASK_JSON_ONLY,
  TASK_SYSTEM,
  USE_OUTPUT_TOOL,
  VOICE_FIX_SYSTEM,
} from "./enrich-prompts.ts";

export interface EnrichFallback {
  gateway: Gateway;
  model: string;
  name?: string;
}

type SdkOut = {
  text: string;
  usage: { input: number; output: number };
  structuredOutput?: unknown;
};

const log = logger("enrich");

export class ModelsDownError extends Error {
  constructor(cause: unknown) {
    super(`every enrichment model is down (last error: ${errorText(cause)})`, {
      cause,
    });
    this.name = "ModelsDownError";
  }
}

const DOWN = -1;

export type SwitchNotifier = (
  to: SwitchTarget,
  model: string,
  err?: unknown,
) => void | Promise<void>;

interface EnrichResult {
  text: string; // journal text with confident links applied inline
  ambiguous: Candidate[]; // links to confirm via Telegram buttons
  tasks: DetectedTask[]; // things to do, proposed for confirmation as tasks
  til: boolean; // the entry reads like something the author learned
  past?: string; // the author's own words for the past day the whole entry happened on
  tilText?: string; // the learning alone, for a TIL move
  pastText?: string; // the entry without its words for when, for a past-day move
  usage: { input: number; output: number };
}

const TaskOutputStrict = z.strictObject({
  description: z.string(),
  start: z.string().optional(),
  due: z.string().optional(),
  type: z.enum(TASK_TYPES),
});

const ambiguousSchema = z.array(
  z.object({ surface: z.string(), note: z.string() }),
);
const tasksSchema = z.array(DetectedTaskSchema);
const enrichedPayloadSchema = z.object({
  text: z.string(),
  ambiguous: ambiguousSchema,
  // Optional: the Groq fallback has no structured output to enforce this, and an answer
  // without the field is a valid answer — it just means "no tasks in this one".
  tasks: tasksSchema.optional(),
  til: z.boolean().optional(),
  past: z.string().optional(),
  tilText: z.string().optional(),
  pastText: z.string().optional(),
});

const EnrichOutputStrict = z.strictObject({
  text: z.string(),
  ambiguous: z.array(z.strictObject({ surface: z.string(), note: z.string() })),
  tasks: z.array(TaskOutputStrict.partial({ type: true })),
  til: z.boolean(),
  past: z.string().optional(),
  tilText: z.string().optional(),
  pastText: z.string().optional(),
});

const trimmedText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const SameDayStrict = z.strictObject({ sameDay: z.boolean() });

/** The SDK takes raw JSON Schema without the `$schema` key zod adds. */
const outputFormat = (schema: z.ZodType): OutputFormat => {
  const { $schema, ...jsonSchema } = z.toJSONSchema(schema);
  return { type: "json_schema", schema: jsonSchema };
};

const TASK_OUTPUT_FORMAT = outputFormat(TaskOutputStrict);
const ENRICH_OUTPUT_FORMAT = outputFormat(EnrichOutputStrict);
const SAME_DAY_OUTPUT_FORMAT = outputFormat(SameDayStrict);

/** Added to the cap per character of text the answer writes back. Sonnet's voice fix
 *  took ~5s on 400 characters and up to 12.5s on 3,250, so a fixed cap fails every
 *  long voice note while short ones keep the plain ENRICH_TIMEOUT_MS. */
export const MS_PER_CHAR = 3;

export interface EnricherDeps {
  query: QueryFn;
  model?: string;
  fallbacks?: EnrichFallback[];
  groqChat?: GroqChatFn;
  backupModel?: string;
  /** The only model that may approve a past-day move; the enrichment model when unset. */
  judgeModel?: string;
  timeoutMs?: number;
  now?: () => number;
  notifySwitch?: SwitchNotifier;
}

export class Enricher {
  private tier = 0;
  private breakers = new Map<string, CircuitBreaker>();
  private model: string | undefined;

  constructor(private deps: EnricherDeps) {
    this.model = deps.model;
  }

  private get fallbacks(): EnrichFallback[] {
    return this.deps.fallbacks ?? [];
  }

  private get timeoutMs(): number {
    return this.deps.timeoutMs ?? 35_000;
  }

  private breaker(name: string): CircuitBreaker {
    const found = this.breakers.get(name);
    if (found) return found;
    const created = new CircuitBreaker(3, 120_000, this.deps.now ?? Date.now);
    this.breakers.set(name, created);
    return created;
  }

  private models(first = this.model): (string | undefined)[] {
    const { backupModel } = this.deps;
    if (backupModel && backupModel !== first) return [first, backupModel];
    return [first];
  }

  private chain(): string[] {
    return [
      ...this.models().map((model) => model ?? "default"),
      ...this.fallbacks.map((fallback) => fallback.name ?? fallback.model),
    ];
  }

  available(): boolean {
    return this.chain().some((name) => this.breaker(name).allows());
  }

  setModel(model: string): void {
    this.model = model;
  }

  private async announce(
    to: SwitchTarget,
    model: string,
    err?: unknown,
  ): Promise<void> {
    try {
      await this.deps.notifySwitch?.(to, model, err);
    } catch (notifyErr) {
      log.warn(
        { err: notifyErr, to },
        "enrich: switch notifier threw (ignored)",
      );
    }
  }

  async enrich(input: EnrichInput): Promise<EnrichResult> {
    const prompt = enrichPrompt(input);
    log.info(
      {
        candidates: input.candidates.length,
        chars: input.text.length,
        model: this.model ?? "default",
      },
      "enrich: calling agent",
    );
    return this.run({
      prompt,
      chars: input.text.length,
      system: SYSTEM,
      jsonTail: ENRICH_JSON_ONLY,
      outputFormat: ENRICH_OUTPUT_FORMAT,
      parse: ({ text, usage, structuredOutput }) =>
        this.parseEnriched(text, usage, structuredOutput),
    });
  }

  private parseEnriched(
    text: string,
    usage: { input: number; output: number },
    structuredOutput: unknown,
  ): EnrichResult {
    const structured =
      structuredOutput === undefined
        ? undefined
        : enrichedPayloadSchema.safeParse(structuredOutput);
    if (structured && !structured.success)
      log.warn(
        { err: structured.error, structuredOutput },
        "enrich: structured_output failed schema validation, falling back to text parsing",
      );
    const raw: Record<string, unknown> | null =
      structured?.data ?? parseModelJson(text);

    if (typeof raw?.text !== "string" || !raw.text.trim())
      throw new Error(
        `enrichment returned no usable JSON: ${text.slice(0, 200)}`,
      );
    // A model can nest the whole answer inside "text" or echo the prompt's """ fence
    // around it; left alone, that JSON lands in the journal verbatim.
    const unwrapped = unwrapModelPayload(raw as { text: string });
    if (unwrapped.text !== raw.text)
      log.warn(
        { before: raw.text.slice(0, 200) },
        "enrich: model wrapped its answer inside text — unwrapped",
      );
    if (!unwrapped.text.trim())
      throw new Error(
        `enrichment returned an empty text: ${text.slice(0, 200)}`,
      );
    const ambiguous = ambiguousSchema.safeParse(unwrapped.ambiguous).data ?? [];
    const tasks = tasksSchema.safeParse(unwrapped.tasks).data ?? [];
    const til = unwrapped.til === true;
    const past = trimmedText(unwrapped.past);
    const tilText = til ? trimmedText(unwrapped.tilText) : undefined;
    const pastText = past ? trimmedText(unwrapped.pastText) : undefined;
    log.info(
      {
        usage,
        ambiguous: ambiguous.length,
        tasks: tasks.length,
        til,
        past,
        structured: structuredOutput !== undefined,
      },
      "enrich: agent responded",
    );
    return {
      text: unwrapped.text,
      ambiguous,
      tasks,
      til,
      past,
      tilText,
      pastText,
      usage,
    };
  }

  /** A second read before an entry is moved to another day without asking: true only
   *  when the judge model answers that all of it happened on `phrase`'s day. It runs on
   *  that one model and never down the enrichment chain, so a weaker fallback can't
   *  approve a move: any failure is false, and the owner gets the card instead. */
  async confirmPastDay(text: string, phrase: string): Promise<boolean> {
    const prompt = `Journal entry:\n"""${fence(text)}"""\n\nThe author says it happened "${fence(phrase)}".`;
    const model = this.deps.judgeModel ?? this.model;
    log.info(
      { chars: text.length, phrase, model },
      "confirmPastDay: calling agent",
    );
    try {
      const { structuredOutput } = await this.runSdk(
        prompt,
        SAME_DAY_SYSTEM + USE_OUTPUT_TOOL,
        SAME_DAY_OUTPUT_FORMAT,
        model,
        this.timeoutMs,
      );
      const parsed = SameDayStrict.safeParse(structuredOutput).data;
      if (!parsed) throw new Error("no usable answer");
      log.info(
        { phrase, sameDay: parsed.sameDay },
        "confirmPastDay: agent responded",
      );
      return parsed.sameDay;
    } catch (err) {
      log.warn({ err, phrase }, "confirmPastDay failed — asking instead");
      return false;
    }
  }

  async extractTask(text: string): Promise<DetectedTask> {
    const prompt = `Line:\n"""${fence(text)}"""`;
    log.info({ chars: text.length }, "extractTask: calling agent");
    return this.run({
      prompt,
      system: TASK_SYSTEM,
      jsonTail: TASK_JSON_ONLY,
      outputFormat: TASK_OUTPUT_FORMAT,
      parse: ({ text, structuredOutput }) =>
        this.parseTask(text, structuredOutput),
    });
  }

  private parseTask(raw: string, structuredOutput: unknown): DetectedTask {
    const parsed =
      DetectedTaskSchema.safeParse(structuredOutput).data ??
      DetectedTaskSchema.safeParse(parseModelJson(raw)).data;
    if (!parsed?.description)
      throw new Error(
        `task extraction returned no usable JSON: ${raw.slice(0, 200)}`,
      );
    log.info(
      {
        due: parsed.due ?? null,
        start: parsed.start ?? null,
        type: parsed.type,
      },
      "extractTask: agent responded",
    );
    return parsed;
  }

  async describeImage(bytes: Uint8Array, mediaType: string): Promise<string> {
    const data = Buffer.from(bytes).toString("base64");
    const caption =
      "Write a short, factual caption (max 12 words) for this image, for a personal journal. Return only the caption.";
    const prompt = (async function* () {
      yield userMessage([
        {
          type: "image",
          source: { type: "base64", media_type: mediaType, data },
        },
        { type: "text", text: caption },
      ]);
    })();
    log.debug(
      { mediaType, bytes: bytes.length },
      "describeImage: calling vision",
    );
    // SDK-only (run skips the chat fallbacks for a non-text prompt): Groq has no
    // production vision model, so there's no free fallback for captioning. If the SDK is
    // out of usage, degrade to no caption. The image still saves and embeds, just
    // without an AI-written display line.
    try {
      const { text } = await this.run({ prompt });
      const caption = stripWrappingQuotes(text);
      log.debug({ caption }, "describeImage: got caption");
      return caption;
    } catch (err) {
      log.warn(
        { err },
        "describeImage: vision unavailable (usage out, no free vision fallback) — embedding uncaptioned",
      );
      return "";
    }
  }

  async fixTranscript(text: string, model: string): Promise<string> {
    const prompt = `Voice transcript to clean up:\n"""${fence(text)}"""\n\nReturn ONLY the cleaned text, nothing else.`;
    log.info({ chars: text.length, model }, "fixTranscript: calling agent");
    const { text: fixed } = await this.run({
      prompt,
      chars: text.length,
      system: VOICE_FIX_SYSTEM,
      model,
    });
    const result = stripWrappingQuotes(fixed) || text;
    log.info(
      { originalChars: text.length, fixedChars: result.length },
      "fixTranscript: done",
    );
    return result;
  }

  async editText(current: string, instruction: string): Promise<string> {
    const prompt = `Current journal text:\n"""${fence(current)}"""\n\nEdit instruction: ${fence(instruction)}\n\nReturn ONLY the edited text, nothing else. Preserve voice and any [[wikilinks]] unless the edit changes them.`;
    log.debug({ instruction }, "editText: calling agent");
    const { text } = await this.run({ prompt, chars: current.length });
    return stripWrappingQuotes(text) || current;
  }

  private async run<T = SdkOut>({
    prompt,
    chars = 0,
    system,
    jsonTail = "",
    outputFormat,
    model: modelOverride,
    parse = (out) => out as T,
  }: {
    prompt: string | AsyncIterable<unknown>;
    chars?: number;
    system?: string;
    jsonTail?: string;
    outputFormat?: OutputFormat;
    model?: string;
    parse?: (out: SdkOut) => T;
  }): Promise<T> {
    const steps = this.steps(
      prompt,
      system,
      jsonTail,
      outputFormat,
      modelOverride,
      this.timeoutMs + chars * MS_PER_CHAR,
    );
    let lastErr: unknown;
    for (const [tier, step] of steps.entries()) {
      const breaker = this.breaker(step.name);
      if (!breaker.allows()) {
        lastErr ??= breaker.lastError;
        log.debug({ step: step.name }, "enrich: circuit open, skipping step");
        continue;
      }
      let raw: SdkOut;
      try {
        raw = await step.call();
      } catch (err) {
        // Only an outage trips the breaker. A rejected key still moves down the chain,
        // but opening a circuit on it would hold jots forever behind a failure no
        // cooldown can fix, instead of posting them un-enriched.
        if (isRecoverable(err)) breaker.failure(err);
        lastErr = err;
        log.warn({ err, step: step.name, tier }, "enrich: step failed");
        continue;
      }
      // It answered, so it's up. Whether the answer is usable is another question, and
      // one the breaker stays out of: a rejection quotes the answer, and "500 metres" in
      // it would read as a 5xx.
      breaker.success();
      try {
        const out = parse(raw);
        // `tier` indexes enrichment's chain. A call with its own model (the voice fix)
        // runs a different chain, so its position says nothing about enrichment.
        if (!modelOverride) await this.settle(tier, step.name, lastErr);
        log.info(
          { step: step.name, tier, usage: raw.usage },
          "enrich: step answered",
        );
        return out;
      } catch (err) {
        lastErr = err;
        log.warn({ err, step: step.name, tier }, "enrich: unusable answer");
      }
    }
    return this.allDown(lastErr);
  }

  private steps(
    prompt: string | AsyncIterable<unknown>,
    system: string | undefined,
    jsonTail: string,
    outputFormat: OutputFormat | undefined,
    modelOverride: string | undefined,
    timeoutMs: number,
  ): { name: string; call: () => Promise<SdkOut> }[] {
    const sdkSystem =
      system && outputFormat ? system + USE_OUTPUT_TOOL : system;
    const groqMessages: GroqMessage[] | undefined =
      typeof prompt === "string"
        ? [
            ...(system
              ? [{ role: "system" as const, content: system + jsonTail }]
              : []),
            { role: "user", content: prompt },
          ]
        : undefined;
    return [
      ...this.models(modelOverride ?? this.model).map((model) => ({
        name: model ?? "default",
        call: () =>
          this.runSdk(prompt, sdkSystem, outputFormat, model, timeoutMs),
      })),
      ...(groqMessages
        ? this.fallbacks.map((fallback) => ({
            name: fallback.name ?? fallback.model,
            call: () =>
              (this.deps.groqChat ?? groqChat)(
                fallback.gateway,
                fallback.model,
                groqMessages,
                timeoutMs,
              ),
          }))
        : []),
    ];
  }

  private async allDown(lastErr: unknown): Promise<never> {
    if (this.available()) throw lastErr;
    if (this.tier !== DOWN) {
      log.error(
        { err: lastErr },
        "enrich: every model is down — holding jots until one is back",
      );
      this.tier = DOWN;
      await this.announce("down", "", lastErr);
    }
    throw new ModelsDownError(lastErr);
  }

  private async settle(
    tier: number,
    model: string,
    err?: unknown,
  ): Promise<void> {
    if (tier === this.tier) return;
    log.warn({ from: this.tier, to: tier, model }, "enrich: switching model");
    this.tier = tier;
    await this.announce(tier === 0 ? "primary" : "fallback", model, err);
  }

  private async runSdk(
    prompt: unknown,
    systemPrompt: string | undefined,
    outputFormat: OutputFormat | undefined,
    model: string | undefined,
    timeoutMs: number,
  ): Promise<SdkOut> {
    // The abort kills the CLI subprocess; the race is what guarantees this returns even
    // if the stream never ends after it.
    const abortController = new AbortController();
    const timer = setTimeout(
      () =>
        abortController.abort(
          new Error(
            `timeout after ${timeoutMs / 1000}s (${model ?? "default"})`,
          ),
        ),
      timeoutMs,
    );
    const timedOut = new Promise<never>((_, reject) =>
      abortController.signal.addEventListener(
        "abort",
        () => reject(abortController.signal.reason),
        { once: true },
      ),
    );
    const consume = this.consume(
      prompt,
      systemPrompt,
      outputFormat,
      model,
      abortController,
    );
    consume.catch(() => {}); // after a timeout nothing awaits it; a late throw is noise
    try {
      return await Promise.race([consume, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async consume(
    prompt: unknown,
    systemPrompt: string | undefined,
    outputFormat: OutputFormat | undefined,
    model: string | undefined,
    abortController: AbortController,
  ): Promise<SdkOut> {
    let text = "";
    let structuredOutput: unknown;
    const usage = { input: 0, output: 0 };
    const stream = this.deps.query({
      prompt: prompt as any,
      options: {
        // The StructuredOutput tool call is a turn of its own, plus one for the SDK to
        // re-ask a model that answered in text instead.
        maxTurns: outputFormat ? 3 : 1,
        allowedTools: [],
        abortController,
        // Linking a journal line needs no reasoning, and haiku's default thinking cost
        // 6-7s a call, pushing it past ENRICH_TIMEOUT_MS while the answer took under 1s.
        thinking: { type: "disabled" },
        // The 5.5 models can't turn thinking off (the CLI ignores "disabled" for them),
        // so low effort is what keeps their thinking short. Models without effort drop it.
        effort: "low",
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(model ? { model } : {}),
        ...(outputFormat ? { outputFormat } : {}),
      },
    });
    for await (const msg of stream as AsyncIterable<any>) {
      if (msg.type === "assistant") {
        for (const block of msg.message?.content ?? [])
          if (block.type === "text") text += block.text;
        const messageUsage = msg.message?.usage;
        if (messageUsage) {
          usage.input += messageUsage.input_tokens ?? 0;
          usage.output += messageUsage.output_tokens ?? 0;
        }
      } else if (msg.type === "result") {
        // A named error subtype (e.g. error_max_structured_output_retries) means
        // the SDK already retried against the schema server-side and gave up, and a
        // "success" with is_error set is an API error (529, 401…) carried in `result`.
        // Either is a failed call, so the next step in the chain kicks in.
        if (msg.is_error || (msg.subtype && msg.subtype !== "success"))
          throw new Error(
            `agent gave up producing a usable result (${msg.subtype}): ${msg.errors?.join("; ") || msg.result || ""}`,
          );
        if (typeof msg.result === "string" && !text) text = msg.result;
        if (msg.structured_output !== undefined)
          structuredOutput = msg.structured_output;
      }
    }
    return { text, usage, structuredOutput };
  }
}
