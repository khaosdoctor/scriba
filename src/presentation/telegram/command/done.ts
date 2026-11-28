import type { Mode } from "../../../services/modes.ts";
import type { CommandView } from "../commands.ts";

/** Backfill says nothing here: closing it sends the day question, which says it's off. */
const OFF: Record<Exclude<Mode, "backfill">, string> = {
  task: "📝 Task mode off — back to journaling.",
  command: "🧭 Command mode off — back to journaling.",
};

export const done: CommandView = {
  command: "done",
  description: "Close the vault assistant, task or backfill session",
  example: "/done → messages go back to the journal",
  async run(ctx, { modes }) {
    const mode = modes.current();
    if (!mode) {
      await ctx.reply("Command mode isn't open.");
      return;
    }
    modes.close();
    if (mode !== "backfill") await ctx.reply(OFF[mode]);
  },
};
