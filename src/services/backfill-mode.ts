import type { IntakeInput } from "../domain/jot/structures.ts";
import {
  batchCalendar,
  batchCard,
  calendarRows,
  randomDaytimes,
} from "../libs/backfill.ts";
import { type Keyboard, keyboard } from "../libs/keyboard.ts";
import { logger } from "../libs/log.ts";
import { plainDate } from "../libs/time.ts";
import type { JotService } from "./jots.ts";
import type { Modes, OpenOutcome } from "./modes.ts";
import type { Notifier } from "./notifier.ts";

const log = logger("backfill-mode");

/** Set on a held message: seen, waiting for its day. Intake swaps it for ✍ later. */
const HELD_EMOJI = "👀";

export interface BackfillModeDeps {
  modes: Pick<Modes, "open" | "isOpen" | "touch">;
  jots: Pick<JotService, "intake">;
  notifier: Pick<Notifier, "send" | "react">;
  now?: () => number;
  random?: () => number;
}

export type FileOutcome = "filed" | "empty" | "collecting" | "future";

/** `/backfill`: every message is held until `/done`, then all of them are filed under
 *  the one day picked, each at a made-up daytime clock, ascending in the order sent. */
export class BackfillModeService {
  // ponytail: held in memory, so a restart drops an unfiled batch. The messages are
  // still in the chat to send again; persist them if that ever bites.
  private batch: IntakeInput[] = [];

  constructor(private deps: BackfillModeDeps) {}

  private today(): string {
    return plainDate((this.deps.now ?? Date.now)());
  }

  isOpen(): boolean {
    return this.deps.modes.isOpen("backfill");
  }

  /** Closing the mode, by /done or by going idle, asks which day the batch belongs to. */
  start(): OpenOutcome {
    const outcome = this.deps.modes.open("backfill", () => {
      void this.askDay().catch((err: unknown) =>
        log.error({ err }, "backfill day question failed to send"),
      );
    });
    log.info({ outcome }, "backfill mode start");
    return outcome;
  }

  async collect(input: IntakeInput): Promise<void> {
    this.batch.push(input);
    this.deps.modes.touch();
    log.info(
      { kind: input.kind, held: this.batch.length },
      "backfill: message held",
    );
    await this.deps.notifier.react(input.messageId, HELD_EMOJI);
  }

  async askDay(): Promise<void> {
    const count = this.batch.length;
    if (!count) {
      log.info("backfill mode closed with nothing held");
      await this.deps.notifier.send("🗓 Backfill mode off — nothing to file.");
      return;
    }
    log.info({ count }, "backfill: asking for the day");
    await this.deps.notifier.send(
      `🗓 Backfill mode off. Which day did ${count === 1 ? "this entry" : `these ${count} entries`} happen on?`,
      { keyboard: batchCard(this.today()) },
    );
  }

  calendar(month: string): Keyboard {
    return keyboard(calendarRows(batchCalendar, month, this.today()));
  }

  /** Files the held batch under `date` through the normal intake, in the order sent. */
  async file(date: string): Promise<{ outcome: FileOutcome; count: number }> {
    const count = this.batch.length;
    if (this.isOpen()) {
      log.warn({ date }, "backfill file refused: still collecting");
      return { outcome: "collecting", count };
    }
    if (!count) {
      log.warn({ date }, "backfill file refused: nothing held");
      return { outcome: "empty", count };
    }
    if (date >= this.today()) {
      log.warn({ date }, "backfill file refused: not a past day");
      return { outcome: "future", count };
    }
    const held = this.batch;
    this.batch = [];
    const times = randomDaytimes(held.length, this.deps.random);
    for (const [index, input] of held.entries()) {
      // A placeholder write that throws leaves a pending row the retry sweep picks up,
      // so one failure must not stop the rest of the batch.
      await this.deps.jots
        .intake({ ...input, day: date, time: times[index] })
        .catch((err: unknown) =>
          log.error(
            { err, messageId: input.messageId },
            "backfill intake failed",
          ),
        );
    }
    log.info({ date, count }, "backfill: batch filed");
    return { outcome: "filed", count };
  }

  discard(): number | "collecting" {
    if (this.isOpen()) return "collecting";
    const count = this.batch.length;
    this.batch = [];
    log.info({ count }, "backfill: batch discarded");
    return count;
  }
}
