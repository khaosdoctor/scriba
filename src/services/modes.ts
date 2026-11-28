import { logger } from "../libs/log.ts";
import type { Notifier } from "./notifier.ts";

const log = logger("modes");

export type Mode = "task" | "command" | "backfill";

export type OpenOutcome = "opened" | "already" | "busy";

const TIMEOUT_NOTICE: Record<Mode, string> = {
  task: "📝 Task mode timed out — back to journaling.",
  command: "🧭 Command mode timed out — back to journaling.",
  backfill: "🗓 Backfill mode timed out — back to journaling.",
};

const IDLE_MS = 15 * 60_000;

export class Modes {
  private active?: { mode: Mode; onClose?: () => void };
  private timer?: NodeJS.Timeout;

  constructor(
    private notifier: Pick<Notifier, "notify">,
    private idleMs = IDLE_MS,
  ) {}

  current(): Mode | undefined {
    return this.active?.mode;
  }

  isOpen(mode: Mode): boolean {
    return this.active?.mode === mode;
  }

  open(mode: Mode, onClose?: () => void): OpenOutcome {
    if (this.active && this.active.mode !== mode) return "busy";
    if (this.active) {
      log.info(`${mode} mode already open`);
      return "already";
    }
    this.active = { mode, onClose };
    this.touch();
    log.info(`${mode} mode opened`);
    return "opened";
  }

  close(): void {
    const open = this.active;
    this.active = undefined;
    clearTimeout(this.timer);
    if (!open) return;
    log.info(`${open.mode} mode closed`);
    open.onClose?.();
  }

  touch(): void {
    clearTimeout(this.timer);
    const mode = this.active?.mode;
    if (!mode) return;
    this.timer = setTimeout(() => {
      log.info(`${mode} mode idle — closing`);
      this.close();
      void this.notifier.notify(TIMEOUT_NOTICE[mode]).catch(() => {});
    }, this.idleMs);
    this.timer.unref();
  }
}
