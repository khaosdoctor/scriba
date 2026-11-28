import type { Bot } from "grammy";
import type { ViewDeps } from "../index.ts";
import { intakeInput } from "../input.ts";
import { promptReplies } from "../replies.ts";
import { taskMessage } from "../tasks/mode.ts";
import { editReply } from "./edit-reply.ts";

export function textView(bot: Bot, deps: ViewDeps): void {
  const { command, modes, tasks, edits, jots, backfillMode } = deps;
  bot.on("message:text", async (ctx, next) => {
    if (ctx.message.text.startsWith("/")) return;
    if (modes.isOpen("command"))
      return command.handle(ctx.message.text, ctx.message.message_id);
    await next();
  });
  for (const reply of promptReplies(deps)) bot.use(reply);
  bot.on("message:text", async (ctx, next) => {
    if (tasks.isOpen()) return taskMessage(ctx, tasks, ctx.message.text);
    if (backfillMode.isOpen())
      return backfillMode.collect(intakeInput(ctx.message)!);
    await next();
  });
  bot.use(editReply(edits));
  bot.on("message:text", (ctx) => jots.intake(intakeInput(ctx.message)!));
}
