import type { Api, Bot, Context } from "grammy";
import { logger } from "../../libs/log.ts";
import type { AdminService } from "../../services/admin.ts";
import type { BackfillService } from "../../services/backfill.ts";
import type { BackfillModeService } from "../../services/backfill-mode.ts";
import type { CommandService } from "../../services/command.ts";
import type { EditService } from "../../services/edits.ts";
import type { HabitService } from "../../services/habits.ts";
import type { JotService } from "../../services/jots.ts";
import type { Modes } from "../../services/modes.ts";
import type { RatingService } from "../../services/rating.ts";
import type { SettingsService } from "../../services/settings.ts";
import type { TaskService } from "../../services/tasks.ts";
import { callbackViews } from "./callbacks.ts";
import { COMMANDS } from "./commands.ts";
import { errorHandler } from "./errors.ts";
import { attachmentView } from "./journal/attachment.ts";
import { editedView } from "./journal/edited.ts";
import { fallbackView } from "./journal/fallback.ts";
import { reactionView } from "./journal/reaction.ts";
import { textView } from "./journal/text.ts";
import { voiceView } from "./journal/voice.ts";
import type { MenuLifetime } from "./settings/menu-lifetime.ts";

const log = logger("bot");

export type ViewDeps = {
  ownerId: number;
  rating: RatingService;
  habits: HabitService;
  settings: SettingsService;
  menus: MenuLifetime;
  modes: Modes;
  command: CommandService;
  tasks: TaskService;
  jots: JotService;
  edits: EditService;
  admin: AdminService;
  backfill: BackfillService;
  backfillMode: BackfillModeService;
};

const describe = (ctx: Context) => ({
  kind: Object.keys(ctx.update).find((key) => key !== "update_id"),
  data: ctx.callbackQuery?.data ?? ctx.entities("bot_command")[0]?.text,
});

export function registerViews(bot: Bot, deps: ViewDeps): void {
  bot.catch(errorHandler(deps.jots));
  bot.use(async (ctx, next) => {
    if (ctx.from?.id !== deps.ownerId) return;
    log.debug(describe(ctx), "update received");
    await next();
  });
  for (const command of COMMANDS)
    bot.command(command.command, (ctx) => command.run(ctx, deps));
  textView(bot, deps);
  voiceView(bot, deps);
  attachmentView(bot, deps);
  editedView(bot, deps);
  for (const view of callbackViews(deps)) bot.use(view);
  reactionView(bot, deps);
  fallbackView(bot);
}

export async function publishCommands(
  api: Pick<Api, "setMyCommands">,
): Promise<void> {
  await api
    .setMyCommands(
      COMMANDS.map(({ command, description }) => ({ command, description })),
    )
    .catch((err) => log.warn({ err }, "setMyCommands failed"));
}
