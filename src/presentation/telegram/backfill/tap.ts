import { type Composer, type Context, InlineKeyboard } from "grammy";
import {
  BACKFILL_NS,
  dayLabel,
  movedKeyboard,
} from "../../../libs/backfill.ts";
import { logger } from "../../../libs/log.ts";
import { isIsoDate } from "../../../libs/time.ts";
import type {
  BackfillService,
  MoveOutcome,
} from "../../../services/backfill.ts";
import type {
  BackfillModeService,
  FileOutcome,
} from "../../../services/backfill-mode.ts";
import type { Responder } from "../chat.ts";
import { namespace, type Tap } from "../namespace.ts";

const log = logger("backfill");

/** A failed move has no card text, so the card keeps its buttons and another tap retries. */
const REFUSALS: Record<
  Exclude<MoveOutcome, "moved">,
  { toast: string; alert?: boolean; card?: string }
> = {
  gone: { toast: "gone", card: "That jot is gone." },
  busy: {
    toast: "that jot is being processed or is already there",
    alert: true,
  },
  "no-line": {
    toast: "couldn't find the line",
    card: "⚠️ That line is gone from the note.",
  },
  failed: { toast: "couldn't move it, tap again to retry", alert: true },
};

async function settle(
  ctx: Tap,
  text: string,
  keyboard = new InlineKeyboard(),
): Promise<void> {
  await ctx
    .editMessageText(text, { reply_markup: keyboard })
    .catch((err: unknown) => log.warn({ err }, "backfill card settle failed"));
}

const BATCH_REFUSALS: Record<Exclude<FileOutcome, "filed">, string> = {
  collecting: "backfill mode is open again, /done first",
  empty: "nothing left to file",
  future: "pick a day before today",
};

/** The batch card's buttons: `b:<date>` files, `p:<month>` pages, `x` discards. */
async function batchTap(
  ctx: Tap,
  batch: BackfillModeService,
  action: string,
  arg: string | undefined,
  responder: Responder,
): Promise<unknown> {
  if (action === "p" && arg && isIsoDate(`${arg}-01`)) {
    await responder.ack();
    return ctx
      .editMessageReplyMarkup({ reply_markup: batch.calendar(arg) })
      .catch((err: unknown) => log.warn({ err }, "calendar redraw failed"));
  }
  if (action === "x") {
    const dropped = batch.discard();
    if (dropped === "collecting")
      return responder.ack(BATCH_REFUSALS.collecting, { alert: true });
    await responder.ack("discarded");
    return settle(ctx, `🗑 Discarded ${dropped} held entries.`);
  }
  if (!arg || !isIsoDate(arg)) {
    log.warn({ action, arg }, "backfill batch tap rejected: bad payload");
    return responder.ack("bad button");
  }
  const { outcome, count } = await batch.file(arg);
  if (outcome !== "filed")
    return responder.ack(BATCH_REFUSALS[outcome], { alert: true });
  await responder.ack("filed");
  return settle(ctx, `🗓 Filing ${count} entries under ${dayLabel(arg)}.`);
}

export function backfillView(
  backfill: BackfillService,
  batch: BackfillModeService,
): Composer<Context> {
  return namespace(
    BACKFILL_NS,
    async (ctx, [action, jotId, arg], responder) => {
      log.debug({ action, jotId, arg }, "backfill button tapped");
      if (action === "n") return responder.ack();
      if (action === "b" || action === "p" || action === "x")
        return batchTap(ctx, batch, action, jotId, responder);
      if (action === "k") {
        log.info({ jotId }, "backfill: kept on its own day");
        await responder.ack("kept");
        return settle(ctx, "🚫 Kept where it was.");
      }
      if (action === "c" && jotId && arg && isIsoDate(`${arg}-01`)) {
        await responder.ack();
        return ctx
          .editMessageReplyMarkup({
            reply_markup: backfill.calendar(jotId, arg),
          })
          .catch((err: unknown) => log.warn({ err }, "calendar redraw failed"));
      }
      const moveTo =
        action === "m" && arg && isIsoDate(arg) && backfill.isPast(arg);
      if (!moveTo && action !== "u") {
        log.warn({ action, jotId, arg }, "backfill tap rejected: bad payload");
        return responder.ack("bad button");
      }
      const outcome = moveTo
        ? await backfill.move(jotId, arg)
        : await backfill.undo(jotId);
      if (outcome !== "moved") {
        const { toast, alert, card } = REFUSALS[outcome];
        await responder.ack(toast, { alert });
        if (card !== undefined) await settle(ctx, card);
        return;
      }
      await responder.ack("moved");
      if (!moveTo) return settle(ctx, "↩️ Moved back to the day you wrote it.");
      return settle(
        ctx,
        `🗓 Moved to ${dayLabel(arg)}.`,
        new InlineKeyboard(movedKeyboard(jotId!).inline_keyboard),
      );
    },
  );
}
