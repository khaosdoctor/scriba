import assert from "node:assert/strict";
import { test } from "node:test";
import { Repository } from "../data/repositories/index.ts";
import type { JotRepository } from "../data/repositories/jots.ts";
import type { Jot } from "../domain/jot/entity.ts";
import type { IntakeInput } from "../domain/jot/structures.ts";
import { moveAnchorLine } from "../libs/note.ts";
import { plainDate, plainTime, previousDate } from "../libs/time.ts";
import { sampleJot, withNative } from "../test/sqlite.ts";
import { JotService } from "./jots.ts";

type Moved = "moved" | "no-line" | "no-heading";

function setup(
  over: {
    moved?: Moved;
    sendFails?: (text: string) => boolean;
    jot?: object | null;
    followers?: { id: string }[];
    moveFails?: boolean;
    move?: (path: string, anchor: string) => Promise<Moved>;
  } = {},
) {
  const updates: [string, unknown][] = [];
  const marked: string[] = [];
  const lookups: string[] = [];
  const moves: [string, string][] = [];
  const sends: { text: string; opts: any }[] = [];
  const repo = {
    getJot: async (id: string) => {
      lookups.push(id);
      if (over.jot === null) return undefined;
      return {
        id,
        status: "done",
        note_path: "notes/daily notes/2026-08-16.md",
        anchor: id,
        ...over.jot,
      };
    },
    groupFollowers: async () => over.followers ?? [{ id: "f0000001" }],
    updateJot: async (id: string, patch: unknown) =>
      void updates.push([id, patch]),
    markTilOffered: async (id: string) => void marked.push(id),
  };
  const rewrites: string[] = [];
  const obsidian = {
    moveToTil: async (
      path: string,
      anchor: string,
      rewrite?: (line: string) => string,
    ) => {
      moves.push([path, anchor]);
      if (rewrite)
        rewrites.push(rewrite(`- _10:00:00 ::_ whatever ^${anchor}`));
      if (over.moveFails) throw new Error("obsidian is down");
      return over.move ? over.move(path, anchor) : (over.moved ?? "moved");
    },
  };
  const notifier = {
    send: async (text: string, opts: unknown) => {
      if (over.sendFails?.(text)) throw new Error("telegram rejected it");
      sends.push({ text, opts });
      return 1;
    },
  };
  const deps = { repo, obsidian, notifier } as never;
  return {
    jots: new JotService(deps),
    deps,
    updates,
    marked,
    lookups,
    moves,
    sends,
    rewrites,
  };
}

test("the TIL card shows the enricher's rewrite and keeps it for the move", async () => {
  const harness = setup();
  await harness.jots.askTil(
    "abcd1234",
    "At least today I learned that balloons can fly",
    "Balloons can fly",
  );
  assert.deepEqual(harness.updates, [
    ["abcd1234", { til_text: "Balloons can fly" }],
  ]);
  assert.match(harness.sends[0]!.text, /<blockquote>Balloons can fly</);
});

test("accepting files the rewrite as the TIL line and folds it into the source", async () => {
  const harness = setup({
    followers: [],
    jot: { kind: "text", til_text: "Balloons can fly" },
  });
  assert.equal(await harness.jots.answerTil("abcd1234", true), "moved");
  assert.deepEqual(harness.rewrites, ["- Balloons can fly ^abcd1234"]);
  assert.deepEqual(harness.updates, [
    ["abcd1234", { section: "til" }],
    ["abcd1234", { raw_text: "Balloons can fly" }],
  ]);
});

test("a squashed line still gets the rewrite, but no single source to fold it into", async () => {
  const harness = setup({
    jot: { kind: "text", til_text: "Balloons can fly" },
  });
  await harness.jots.answerTil("abcd1234", true);
  assert.deepEqual(harness.rewrites, ["- Balloons can fly ^abcd1234"]);
  assert.ok(
    harness.updates.every(([, patch]) => "section" in (patch as object)),
  );
});

test("accepting moves the line and follows it with the leader's and followers' section", async () => {
  const harness = setup();
  assert.equal(await harness.jots.answerTil("abcd1234", true), "moved");
  assert.deepEqual(harness.updates, [
    ["abcd1234", { section: "til" }],
    ["f0000001", { section: "til" }],
  ]);
});

test("a jot with no followers gets exactly one section update", async () => {
  const harness = setup({ followers: [] });
  await harness.jots.answerTil("abcd1234", true);
  assert.deepEqual(harness.updates, [["abcd1234", { section: "til" }]]);
});

test("a note with no TIL heading is left alone", async () => {
  const harness = setup({ moved: "no-heading" });
  assert.equal(await harness.jots.answerTil("abcd1234", true), "no-heading");
  assert.deepEqual(harness.updates, []);
});

test("a line that is gone from the note changes nothing", async () => {
  const harness = setup({ moved: "no-line" });
  assert.equal(await harness.jots.answerTil("abcd1234", true), "no-line");
  assert.deepEqual(harness.updates, []);
});

test("declining changes nothing", async () => {
  const harness = setup();
  assert.equal(await harness.jots.answerTil("abcd1234", false), "kept");
  assert.deepEqual(harness.updates, []);
  assert.deepEqual(harness.moves, []);
});

test("a purged or deleted jot is gone whatever was tapped", async () => {
  for (const jot of [null, { status: "deleted" }]) {
    for (const accept of [true, false]) {
      const harness = setup({ jot });
      assert.equal(await harness.jots.answerTil("abcd1234", accept), "gone");
      assert.deepEqual(harness.moves, []);
      assert.deepEqual(harness.updates, []);
      assert.deepEqual(harness.marked, []);
    }
  }
});

test("callback data with no jot id never looks a jot up", async () => {
  const harness = setup();
  assert.equal(await harness.jots.answerTil(undefined, true), "gone");
  assert.deepEqual(harness.lookups, []);
});

test("a failing vault write changes nothing and reports a failed move", async () => {
  const harness = setup({ moveFails: true });
  assert.equal(await harness.jots.answerTil("abcd1234", true), "failed");
  assert.deepEqual(harness.updates, []);
});

test("tapping accept twice against a real note keeps one copy of the line in the TIL section", async () => {
  let note = [
    "## Journal",
    "- _10:00:00 ::_ first ^aaaaaaaa",
    "- _10:01:00 ::_ learned x ^abcd1234",
    "## TIL",
    "- ",
  ].join("\n");
  const harness = setup({
    move: async (_path, anchor) => {
      const out = moveAnchorLine(note, anchor, "TIL");
      if ("missing" in out) return "no-line";
      note = out.note;
      return "moved";
    },
  });
  await harness.jots.answerTil("abcd1234", true);
  await harness.jots.answerTil("abcd1234", true);
  assert.equal(note.split("^abcd1234").length - 1, 1);
  assert.ok(note.indexOf("^abcd1234") > note.indexOf("## TIL"));
  assert.ok(
    harness.updates.every(([, patch]) => (patch as any).section === "til"),
  );
});

test("a fresh controller can answer a card another instance sent, since the card carries only the jot id", async () => {
  const first = setup();
  await first.jots.askTil("abcd1234", "sqlite has WAL");
  const second = new JotService(first.deps);
  assert.equal(await second.answerTil("abcd1234", true), "moved");
  assert.deepEqual(first.moves, [
    ["notes/daily notes/2026-08-16.md", "abcd1234"],
  ]);
});

test("the move uses the jot's own note, even when the tap comes the next day", async () => {
  for (const notePath of [
    "notes/daily notes/2026-08-16.md",
    "notes/daily notes/2026-12-31.md",
  ]) {
    const harness = setup({ jot: { note_path: notePath } });
    await harness.jots.answerTil("abcd1234", true);
    assert.deepEqual(harness.moves, [[notePath, "abcd1234"]]);
  }
});

test("the card is HTML with both buttons carrying the jot id", async () => {
  const harness = setup();
  await harness.jots.askTil("abcd1234", "sqlite has WAL");
  const sent = harness.sends[0]!;
  assert.equal(sent.opts.html, true);
  assert.match(sent.text, /<blockquote>sqlite has WAL<\/blockquote>/);
  assert.deepEqual(
    sent.opts.keyboard.inline_keyboard
      .flat()
      .map((button: any) => [button.text, button.callback_data]),
    [
      ["✅ Move to TIL", "ti:y:abcd1234"],
      ["🚫 Keep in Journal", "ti:n:abcd1234"],
    ],
  );
});

test("the jot's text is escaped so it cannot close the quote early", async () => {
  const harness = setup();
  await harness.jots.askTil("abcd1234", '<b>x</b> & "q" </blockquote><script>');
  const { text } = harness.sends[0]!;
  assert.ok(!text.includes("<b>x"));
  assert.ok(!text.includes("<script>"));
  assert.equal(text.split("</blockquote>").length - 1, 1);
});

test("a jot over Telegram's cap is quoted truncated, so the card still goes out and is marked", async () => {
  const harness = setup({ sendFails: (text) => text.length > 4096 });
  await harness.jots.askTil("abcd1234", "x".repeat(10_000));
  assert.equal(harness.sends.length, 1);
  assert.ok(harness.sends[0]!.text.length < 4096);
  assert.match(harness.sends[0]!.text, /…<\/blockquote>$/);
  assert.deepEqual(harness.marked, ["abcd1234"]);
});

test("a worst-case escaped jot still fits in one message", async () => {
  const harness = setup({ sendFails: (text) => text.length > 4096 });
  await harness.jots.askTil("abcd1234", "&".repeat(10_000));
  assert.equal(harness.sends.length, 1);
});

test("the jot is marked as asked only after the card was sent", async () => {
  const ok = setup();
  await ok.jots.askTil("abcd1234", "sqlite has WAL");
  assert.deepEqual(ok.marked, ["abcd1234"]);

  const failed = setup({ sendFails: () => true });
  await failed.jots.askTil("abcd1234", "sqlite has WAL");
  assert.deepEqual(failed.marked, []);
});

// --- intake ---

const NOW = Date.UTC(2026, 7, 16, 10, 0, 0);
const today = plainDate(NOW);
const notePath = `notes/daily notes/${today}.md`;

const leader = (over: Partial<Jot> = {}): Jot =>
  sampleJot("aaaaaaaa", {
    note_path: notePath,
    time: plainTime(NOW - 2000),
    raw_text: "earlier",
    received_at: NOW - 2000,
    updated_at: NOW - 2000,
    ...over,
  });

type IntakeFakes = {
  prev?: Jot;
  jot?: Jot;
  jotId?: string;
  unsquash?: boolean;
  appendFails?: boolean;
  realRepo?: JotRepository;
  /** Offer the newest inserted jot back as the still-pending one, like the real repo. */
  chain?: boolean;
};

function intakeSetup(over: IntakeFakes = {}) {
  const inserted: Jot[] = [];
  const mapped: [number, string][] = [];
  const lookups: [string, string][] = [];
  const appended: [string, string, string | undefined][] = [];
  const ensured: string[] = [];
  const queued: string[] = [];
  const reacts: [number, string][] = [];
  const notices: string[] = [];
  const repo = over.realRepo ?? {
    insertJot: async (jot: Jot) => void inserted.push(jot),
    mapMessage: async (messageId: number, id: string) =>
      void mapped.push([messageId, id]),
    lastPendingEnrichableJot: async (notePath: string, section: string) => {
      lookups.push([notePath, section]);
      return over.prev ?? (over.chain ? inserted.at(-1) : undefined);
    },
    jotForMessage: async () => over.jotId,
    getJot: async () => over.jot,
    unsquash: async () => over.unsquash ?? true,
  };
  const obsidian = {
    dailyPath: (date: string) => `notes/daily notes/${date}.md`,
    ensureDailyNote: async (date: string) => void ensured.push(date),
    appendJournalLine: async (date: string, line: string, section?: string) => {
      if (over.appendFails) throw new Error("obsidian is down");
      appended.push([date, line, section]);
    },
  };
  const notifier = {
    react: async (messageId: number, emoji: string) =>
      void reacts.push([messageId, emoji]),
    notify: async (text: string) => void notices.push(text),
  };
  const jots = new JotService({
    repo,
    obsidian,
    notifier,
    queue: { add: (ids: string[]) => void queued.push(...ids) },
    squashWindowMs: 15_000,
  } as never);
  const input = (over: Partial<IntakeInput> = {}): IntakeInput => ({
    kind: "text",
    messageId: 77,
    sentAt: NOW,
    rawText: null,
    ...over,
  });
  return {
    jots,
    inserted,
    mapped,
    lookups,
    appended,
    ensured,
    queued,
    reacts: () => reacts.map(([, emoji]) => emoji),
    reactedTo: () => reacts.map(([messageId]) => messageId),
    notices,
    intake: (over: Partial<IntakeInput> = {}) => jots.intake(input(over)),
  };
}

test("a TIL text jot is stored stripped, in the til section, and written under it", async () => {
  const harness = intakeSetup();
  await harness.intake({ rawText: "TIL: sqlite has WAL mode" });
  const row = harness.inserted[0]!;
  assert.equal(row.section, "til");
  assert.equal(row.raw_text, "sqlite has WAL mode");
  assert.deepEqual(harness.lookups, [[notePath, "til"]]);
  // Under TIL the line carries no time stamp.
  assert.deepEqual(harness.appended, [[today, `- ⏳ ^${row.id}`, "til"]]);
  assert.deepEqual(harness.mapped, [[77, row.id]]);
  assert.deepEqual(harness.queued, [row.id]);
  assert.deepEqual(harness.reacts(), ["✍"]);
  assert.deepEqual(harness.reactedTo(), [77]);
});

test("a plain text jot stays in the journal section untouched", async () => {
  const harness = intakeSetup();
  await harness.intake({ rawText: "bought milk" });
  const row = harness.inserted[0]!;
  assert.equal(row.section, "journal");
  assert.equal(row.raw_text, "bought milk");
  assert.deepEqual(harness.lookups, [[notePath, "journal"]]);
  assert.equal(harness.appended[0]?.[2], "journal");
});

test("only text jots are checked for the TIL marker", async () => {
  const audio = intakeSetup();
  await audio.intake({ kind: "audio", fileId: "f1", rawText: "TIL something" });
  assert.equal(audio.inserted[0]?.section, "journal");
  assert.equal(audio.inserted[0]?.raw_text, "TIL something");

  const image = intakeSetup();
  await image.intake({ kind: "image", fileId: "f2", rawText: "TIL: a cat" });
  assert.equal(image.inserted[0]?.section, "journal");
  assert.equal(image.inserted[0]?.raw_text, "TIL: a cat");
});

test("known limitation: 'til' the English word sends a jot to the TIL section", async () => {
  for (const [text, stored] of [
    ["til noon I slept", "noon I slept"],
    ["Til midnight", "midnight"],
    ["til 5pm", "5pm"],
  ] as const) {
    const harness = intakeSetup();
    await harness.intake({ rawText: text });
    assert.equal(harness.inserted[0]?.section, "til", text);
    assert.equal(harness.inserted[0]?.raw_text, stored, text);
    assert.equal(harness.appended[0]?.[2], "til", text);
  }
});

test("a jot with no text at all is a journal jot with a null raw_text, a captionless one keeps the empty caption", async () => {
  for (const kind of ["text", "video"] as const) {
    const none = intakeSetup();
    await none.intake({ kind, fileId: "f1" });
    assert.equal(none.inserted[0]?.section, "journal", kind);
    assert.equal(none.inserted[0]?.raw_text, null, kind);
  }

  const caption = intakeSetup();
  await caption.intake({ kind: "image", fileId: "f2", rawText: "" });
  assert.equal(caption.inserted[0]?.raw_text, "");
});

test("a TIL jot squashes into a pending TIL leader and writes no placeholder", async () => {
  const harness = intakeSetup({ prev: leader({ section: "til" }) });
  await harness.intake({ rawText: "TIL: second fact" });
  const row = harness.inserted[0]!;
  assert.equal(row.anchor, "aaaaaaaa");
  assert.equal(row.section, "til");
  assert.deepEqual(harness.reacts(), ["🤝"]);
  assert.deepEqual(harness.appended, []);
  assert.deepEqual(harness.ensured, []);
  assert.deepEqual(harness.queued, [row.id]);
});

test("a TIL leader outside the squash window is not joined", async () => {
  const harness = intakeSetup({
    prev: leader({ section: "til", received_at: NOW - 60_000 }),
  });
  await harness.intake({ rawText: "TIL: later fact" });
  const row = harness.inserted[0]!;
  assert.equal(row.anchor, row.id);
  assert.deepEqual(harness.reacts(), ["✍"]);
  assert.equal(harness.appended[0]?.[2], "til");
});

test("a voice jot squashes into a journal leader and keeps the journal section", async () => {
  const harness = intakeSetup({ prev: leader() });
  await harness.intake({ kind: "audio", fileId: "f1" });
  assert.equal(harness.inserted[0]?.anchor, "aaaaaaaa");
  assert.equal(harness.inserted[0]?.section, "journal");
  assert.deepEqual(harness.lookups, [[notePath, "journal"]]);
});

test("image and video jots never look for a squash leader", async () => {
  for (const kind of ["image", "video"] as const) {
    const harness = intakeSetup({ prev: leader() });
    await harness.intake({ kind, fileId: "f1", rawText: "" });
    assert.deepEqual(harness.lookups, [], kind);
    assert.equal(harness.inserted[0]?.section, "journal", kind);
    assert.equal(harness.inserted[0]?.anchor, harness.inserted[0]?.id, kind);
  }
});

test("a failed placeholder write still leaves the til row mapped and unqueued", async () => {
  const harness = intakeSetup({ appendFails: true });
  await assert.rejects(
    () => harness.intake({ rawText: "TIL: x y" }),
    /obsidian is down/,
  );
  assert.equal(harness.inserted[0]?.section, "til");
  assert.equal(harness.mapped.length, 1);
  assert.deepEqual(harness.queued, []);
});

test("a TIL jot does not join a pending journal jot in the real repository", async (testContext) => {
  await withNative(
    testContext,
    (dbPath) => Repository.open(dbPath),
    async (repo) => {
      await repo.jots.insertJot(leader());
      const harness = intakeSetup({ realRepo: repo.jots });
      await harness.intake({ rawText: "TIL: x y" });
      const til = await repo.jots.getJot((await repo.jots.jotForMessage(77))!);
      assert.equal(til?.section, "til");
      assert.equal(til?.anchor, til?.id);
      assert.deepEqual(harness.reacts(), ["✍"]);

      // and the other way round: a plain jot after the TIL jot skips it and rejoins the
      // journal run it left off
      await harness.intake({
        rawText: "plain",
        messageId: 78,
        sentAt: NOW + 1000,
      });
      const plain = await repo.jots.getJot(
        (await repo.jots.jotForMessage(78))!,
      );
      assert.equal(plain?.section, "journal");
      assert.equal(plain?.anchor, "aaaaaaaa");
      assert.deepEqual(harness.reacts(), ["✍", "🤝"]);
    },
  );
});

// --- filing under another day (the follow-up after the nightly rating) ---

const rated = previousDate(NOW);
const ratedPath = `notes/daily notes/${rated}.md`;

test("a jot for a past day is filed as that day's last entry", async () => {
  const harness = intakeSetup();
  await harness.intake({ rawText: "Quiet day", day: rated });
  assert.equal(harness.inserted.length, 1);
  const row = harness.inserted[0]!;
  assert.equal(row.note_path, ratedPath);
  assert.equal(row.time, "23:59:59");
  assert.equal(row.section, "journal");
  assert.equal(row.raw_text, "Quiet day");
  assert.equal(row.kind, "text");
  assert.deepEqual(harness.ensured, [rated]);
});

test("a backfilled jot takes its clock on the past day and says when it was written", async () => {
  const harness = intakeSetup();
  await harness.intake({ rawText: "Bike ride", day: rated, time: "09:15:00" });
  const row = harness.inserted[0]!;
  assert.equal(row.note_path, ratedPath);
  assert.equal(row.time, `09:15:00 (backfilled in ${today})`);
  assert.equal(row.received_at, new Date(`${rated}T09:15:00`).getTime());
  assert.match(harness.appended[0]![1], /_09:15:00 \(backfilled in /);
});

test("a TIL-prefixed answer for a past day goes into that day's til section", async () => {
  const harness = intakeSetup();
  await harness.intake({ rawText: "TIL: owls", day: rated });
  const row = harness.inserted[0]!;
  assert.equal(row.section, "til");
  assert.equal(row.raw_text, "owls");
  assert.equal(row.note_path, ratedPath);
  assert.equal(harness.appended[0]?.[2], "til");
});

test("two entries for one past day never squash, even seconds apart", async () => {
  const harness = intakeSetup({ chain: true });
  await harness.intake({ rawText: "one", day: rated });
  await harness.intake({ rawText: "two", day: rated, sentAt: NOW + 2000 });
  assert.equal(harness.inserted.length, 2);
  for (const row of harness.inserted) assert.equal(row.anchor, row.id);
  assert.deepEqual(harness.lookups, []);
  assert.deepEqual(harness.reacts(), ["✍", "✍"]);
});

test("an entry for the day it is sent on keeps its real time and skips squashing", async () => {
  const harness = intakeSetup({ chain: true });
  await harness.intake({ rawText: "now", day: today });
  const row = harness.inserted[0]!;
  assert.equal(row.time, plainTime(NOW));
  assert.equal(row.received_at, NOW);
  assert.equal(row.note_path, notePath);
  assert.deepEqual(harness.lookups, []);
});

test("the day override gives 23:59:59 on DST change days", async () => {
  const saved = process.env.TZ;
  process.env.TZ = "Europe/Stockholm";
  try {
    for (const [day, next] of [
      ["2026-03-29", new Date(2026, 2, 30, 0, 10)],
      ["2026-10-25", new Date(2026, 9, 26, 0, 10)],
    ] as const) {
      const harness = intakeSetup();
      await harness.intake({ rawText: "x", day, sentAt: next.getTime() });
      assert.equal(harness.inserted[0]?.time, "23:59:59", day);
      assert.equal(
        harness.inserted[0]?.note_path,
        `notes/daily notes/${day}.md`,
        day,
      );
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

// --- the merge opt-out ---

const tilJot = (over: Partial<Jot> = {}) =>
  leader({ section: "til", status: "done", ...over });

test("an un-squashed TIL follower is re-appended under the til section", async () => {
  const follower = tilJot({
    id: "bbbbbbbb",
    anchor: "aaaaaaaa",
    status: "pending",
  });
  const harness = intakeSetup({ jotId: "bbbbbbbb", jot: follower });
  await harness.jots.optOutOfSquash(77);
  assert.deepEqual(harness.appended, [
    [plainDate(follower.received_at), "- ⏳ ^bbbbbbbb", "til"],
  ]);
  assert.deepEqual(harness.reacts(), ["✍"]);
  assert.deepEqual(harness.reactedTo(), [77]);
});

test("an un-squashed journal follower is re-appended under the journal section", async () => {
  const follower = leader({ id: "bbbbbbbb", anchor: "aaaaaaaa" });
  const harness = intakeSetup({ jotId: "bbbbbbbb", jot: follower });
  await harness.jots.optOutOfSquash(77);
  assert.equal(harness.appended[0]?.[2], "journal");
});

test("the opt-out writes the placeholder on the jot's own day, not today's", async () => {
  const received = Date.UTC(2020, 0, 2, 23, 59, 0);
  const follower = tilJot({
    id: "bbbbbbbb",
    anchor: "aaaaaaaa",
    received_at: received,
  });
  const harness = intakeSetup({ jotId: "bbbbbbbb", jot: follower });
  await harness.jots.optOutOfSquash(77);
  assert.deepEqual(harness.ensured, [plainDate(received)]);
  assert.equal(harness.appended[0]?.[0], plainDate(received));
  assert.notEqual(plainDate(received), today);
});

test("the merge opt-out ignores an unknown message and a leader, and reports a late tap", async () => {
  const follower = tilJot({ id: "bbbbbbbb", anchor: "aaaaaaaa" });

  const unknown = intakeSetup({ jotId: undefined });
  await unknown.jots.optOutOfSquash(77);
  const isLeader = intakeSetup({ jotId: "aaaaaaaa", jot: tilJot() });
  await isLeader.jots.optOutOfSquash(77);
  for (const harness of [unknown, isLeader])
    assert.deepEqual(
      [harness.appended, harness.notices, harness.reacts()],
      [[], [], []],
    );

  const late = intakeSetup({
    jotId: "bbbbbbbb",
    jot: follower,
    unsquash: false,
  });
  await late.jots.optOutOfSquash(77);
  assert.deepEqual(late.appended, []);
  assert.match(late.notices[0]!, /too late/);
  assert.deepEqual(late.reacts(), []);
});

// --- liveness ---

test("liveJot tells a missing id, a missing jot and a deleted jot apart from a live one", async () => {
  assert.equal(await setup().jots.liveJot(undefined), "gone");
  assert.equal(await setup({ jot: null }).jots.liveJot("aaaaaaaa"), "gone");
  assert.equal(
    await setup({ jot: { status: "deleted" } }).jots.liveJot("aaaaaaaa"),
    "deleted",
  );
  const live = await setup().jots.liveJot("aaaaaaaa");
  assert.equal(typeof live === "string" ? live : live.id, "aaaaaaaa");
});

test("idForMessage reads the repository's message map", async () => {
  const jots = new JotService({
    repo: {
      jotForMessage: async (id: number) => (id === 5 ? "aaaaaaaa" : undefined),
    },
  } as never);
  assert.equal(await jots.idForMessage(5), "aaaaaaaa");
  assert.equal(await jots.idForMessage(6), undefined);
});
