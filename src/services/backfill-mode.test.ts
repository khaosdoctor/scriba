import assert from "node:assert/strict";
import test from "node:test";
import type { IntakeInput } from "../domain/jot/structures.ts";
import { BackfillModeService } from "./backfill-mode.ts";
import { Modes } from "./modes.ts";

const NOW = new Date(2026, 9, 31, 12, 0, 0).getTime();

function setup(over: { failOn?: number } = {}) {
  const notices: string[] = [];
  const sent: { text: string; buttons: string[] }[] = [];
  const reacts: [number, string][] = [];
  const filed: IntakeInput[] = [];
  const modes = new Modes({ notify: async (text) => void notices.push(text) });
  const draws = [0.9, 0.1, 0.5];
  const service = new BackfillModeService({
    modes,
    jots: {
      intake: async (input) => {
        if (input.messageId === over.failOn) throw new Error("obsidian down");
        filed.push(input);
      },
    },
    notifier: {
      send: async (text, opts) => {
        sent.push({
          text,
          buttons: (opts?.keyboard?.inline_keyboard ?? [])
            .flat()
            .map((button) => button.callback_data),
        });
        return 1;
      },
      react: async (messageId, emoji) => void reacts.push([messageId, emoji]),
    },
    now: () => NOW,
    random: () => draws.shift() ?? 0,
  });
  return { service, modes, sent, reacts, filed, notices };
}

const message = (messageId: number, rawText = `entry ${messageId}`) => ({
  kind: "text" as const,
  messageId,
  sentAt: NOW + messageId,
  rawText,
});

test("held messages wait for /done, then go in sent order at ascending clocks on the picked day", async () => {
  const { service, modes, sent, reacts, filed } = setup();
  assert.equal(service.start(), "opened");
  assert.equal(service.isOpen(), true);
  for (const id of [1, 2, 3]) await service.collect(message(id));
  assert.deepEqual(reacts, [
    [1, "👀"],
    [2, "👀"],
    [3, "👀"],
  ]);
  assert.deepEqual(filed, []);
  assert.deepEqual((await service.file("2026-10-29")).outcome, "collecting");

  modes.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    sent[0]!.text,
    "🗓 Backfill mode off. Which day did these 3 entries happen on?",
  );
  assert.ok(sent[0]!.buttons.includes("bf:b:2026-10-30"));

  assert.deepEqual(await service.file("2026-10-29"), {
    outcome: "filed",
    count: 3,
  });
  assert.deepEqual(
    filed.map(({ messageId, day, time }) => [messageId, day, time]),
    [
      [1, "2026-10-29", "09:24:00"],
      [2, "2026-10-29", "15:00:00"],
      [3, "2026-10-29", "20:36:00"],
    ],
  );
  assert.equal((await service.file("2026-10-29")).outcome, "empty");
});

test("one failed intake doesn't stop the rest of the batch", async () => {
  const { service, modes, filed } = setup({ failOn: 1 });
  service.start();
  await service.collect(message(1));
  await service.collect(message(2));
  modes.close();
  assert.equal((await service.file("2026-10-29")).count, 2);
  assert.deepEqual(
    filed.map(({ messageId }) => messageId),
    [2],
  );
});

test("an empty batch says so, today is refused, and discard drops the batch", async () => {
  const { service, modes, sent } = setup();
  service.start();
  assert.equal(service.discard(), "collecting");
  modes.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    sent.map(({ text }) => text),
    ["🗓 Backfill mode off — nothing to file."],
  );
  service.start();
  await service.collect(message(1));
  modes.close();
  assert.equal((await service.file("2026-10-31")).outcome, "future");
  assert.equal(service.discard(), 1);
  assert.equal((await service.file("2026-10-29")).outcome, "empty");
});

test("one held entry is asked about in the singular, and the calendar pages by month", async () => {
  const { service, modes, sent } = setup();
  service.start();
  await service.collect(message(1));
  await service.askDay();
  assert.equal(
    sent[0]!.text,
    "🗓 Backfill mode off. Which day did this entry happen on?",
  );
  modes.close();
  const rows = service.calendar("2026-10").inline_keyboard;
  assert.equal(rows[0]![0]!.callback_data, "bf:p:2026-09");
  assert.equal(rows.at(-1)![0]!.callback_data, "bf:x");
});

test("the day question failing to send is logged, not thrown", async () => {
  const modes = new Modes({ notify: async () => {} });
  const service = new BackfillModeService({
    modes,
    jots: { intake: async () => {} },
    notifier: {
      send: async () => {
        throw new Error("telegram is down");
      },
      react: async () => {},
    },
  });
  service.start();
  modes.close();
  await new Promise((resolve) => setImmediate(resolve));
});
