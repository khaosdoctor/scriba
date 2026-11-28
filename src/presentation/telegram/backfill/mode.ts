import type { Context } from "grammy";
import type { BackfillModeService } from "../../../services/backfill-mode.ts";
import type { OpenOutcome } from "../../../services/modes.ts";
import type { CommandView } from "../commands.ts";

const INTRO = [
  "🗓 Backfill mode is on.",
  "",
  "Send everything that happened on a past day: text, voice, photos, videos. I'll hold each one (👀) instead of writing it.",
  "",
  "Send /done when you're finished and I'll ask which day they belong to. They're filed in the order you sent them, at made-up daytime clocks.",
].join("\n");

const REFUSALS: Record<Exclude<OpenOutcome, "opened">, string> = {
  already: "🗓 Backfill mode is already on. /done closes it.",
  busy: "Another mode is open. Send /done to close it first, then /backfill.",
};

/** Shared by /backfill and the /menu button. */
export async function openBackfillMode(
  ctx: Context,
  backfillMode: BackfillModeService,
): Promise<void> {
  const outcome = backfillMode.start();
  await ctx.reply(outcome === "opened" ? INTRO : REFUSALS[outcome]);
}

export const backfillCommand: CommandView = {
  command: "backfill",
  description: "Hold every message for a past day (/done to pick the day)",
  example:
    "/backfill, then a few messages and /done → pick the day they all happened on",
  run: (ctx, { backfillMode }) => openBackfillMode(ctx, backfillMode),
};
