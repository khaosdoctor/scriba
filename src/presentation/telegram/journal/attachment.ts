import type { Bot } from "grammy";
import type { ViewDeps } from "../index.ts";
import { intakeInput } from "../input.ts";

export function attachmentView(
  bot: Bot,
  { jots, backfillMode }: ViewDeps,
): void {
  bot.on(["message:photo", "message:video", "message:video_note"], (ctx) => {
    const input = intakeInput(ctx.message)!;
    if (backfillMode.isOpen()) return backfillMode.collect(input);
    return jots.intake(input);
  });
}
