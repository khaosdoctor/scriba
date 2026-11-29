import assert from "node:assert/strict";
import { test } from "node:test";
import { client, type FakeObsidian } from "../../test/obsidian-server.ts";

const counted = (fake: FakeObsidian, method: string, path?: string) =>
  fake.seen.filter(
    (request) => request.method === method && (!path || request.path === path),
  ).length;

test("paths with spaces survive the round trip, and every call carries the virtual key", async () => {
  const { obsidian, fake } = await client();
  assert.equal(
    obsidian.dailyPath("2026-08-16"),
    "notes/daily notes/2026-08-16.md",
  );
  fake.vault.set("notes/daily notes/2026-08-16.md", "# hi");

  assert.equal(
    await obsidian.readNote("notes/daily notes/2026-08-16.md"),
    "# hi",
  );
  assert.equal(fake.seen.at(-1)?.path, "notes/daily notes/2026-08-16.md");
  assert.equal(fake.seen.at(-1)?.tool, "read_note_lines");
  assert.equal(fake.seen.at(-1)?.auth, "hunter2");
});

test("a missing note is an error to read but not to delete", async () => {
  const { obsidian } = await client();
  await assert.rejects(() => obsidian.readNote("nope.md"), /note not found/);
  // Deleting something already gone is the outcome the caller wanted.
  await obsidian.deleteNote("nope.md");
});

test("readDailyNote answers null for a day that was never journaled", async () => {
  const { obsidian, fake } = await client();
  assert.equal(await obsidian.readDailyNote("2026-08-16"), null);
  fake.vault.set("notes/daily notes/2026-08-16.md", "# day");
  assert.deepEqual(await obsidian.readDailyNote("2026-08-16"), {
    path: "notes/daily notes/2026-08-16.md",
    content: "# day",
  });
});

test("ensureDailyNote fills {{date}} from the template, and leaves an existing note alone", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(
    "internal/templates/Daily Note.md",
    "# {{date}}\n\n## Journal\n- \n",
  );

  const path = await obsidian.ensureDailyNote("2026-08-16");
  assert.equal(path, "notes/daily notes/2026-08-16.md");
  assert.equal(fake.vault.get(path), "# 2026-08-16\n\n## Journal\n- \n");

  // Second call: the note exists, so nothing is written over it.
  const puts = counted(fake, "PUT");
  await obsidian.ensureDailyNote("2026-08-16");
  assert.equal(counted(fake, "PUT"), puts);
});

test("a vault with no template still gets a note with a Journal heading", async () => {
  const { obsidian, fake } = await client();
  await obsidian.ensureDailyNote("2026-08-16");
  assert.equal(
    fake.vault.get("notes/daily notes/2026-08-16.md"),
    "## Journal\n",
  );
});

test("two intakes on the first jot of the day create the note once", async () => {
  const { obsidian, fake } = await client();
  // Hold the existence check so both callers are inside ensureDailyNote at once — the
  // race the in-flight map exists to stop. Without it both 404, both PUT the blank
  // template, and the second erases the first's placeholder line.
  const release = fake.stall("GET notes/daily notes/2026-08-16.md");
  const both = Promise.all([
    obsidian.ensureDailyNote("2026-08-16"),
    obsidian.ensureDailyNote("2026-08-16"),
  ]);
  release();
  assert.deepEqual(await both, [
    "notes/daily notes/2026-08-16.md",
    "notes/daily notes/2026-08-16.md",
  ]);
  assert.equal(counted(fake, "PUT", "notes/daily notes/2026-08-16.md"), 1);
});

test("a failed creation doesn't poison the next attempt", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/daily notes/2026-08-16.md";
  // The in-flight entry has to be cleared on failure too, or the day's first jot fails
  // and every jot after it rides the same rejected promise — the day never recovers.
  const mend = fake.fail(`GET ${path}`, 500);
  await assert.rejects(() => obsidian.ensureDailyNote("2026-08-16"), /500/);
  mend();
  assert.equal(await obsidian.ensureDailyNote("2026-08-16"), path);
  assert.ok(fake.vault.has(path));
});

test("updateNote serializes read-modify-write, so no update is lost", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/a.md";
  fake.vault.set(path, "start");

  // Unserialized, both stacks would read "start" and the later PUT would drop the
  // earlier's append.
  const append = (suffix: string) =>
    obsidian.updateNote(path, async (note, write) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      write(`${note}+${suffix}`);
    });
  await Promise.all([append("one"), append("two")]);
  assert.equal(fake.vault.get(path), "start+one+two");
});

test("updateNote answers what fn returned, and writes nothing unless fn wrote new text", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/a.md";
  fake.vault.set(path, "start");

  assert.equal(
    await obsidian.updateNote(path, () => "nothing to do"),
    "nothing to do",
  );
  assert.equal(
    await obsidian.updateNote(path, (note, write) => {
      write(note);
      return "same text";
    }),
    "same text",
  );
  assert.equal(counted(fake, "PUT", path), 0);

  assert.equal(
    await obsidian.updateNote(path, (note, write) => {
      write(`${note}!`);
      return "changed";
    }),
    "changed",
  );
  assert.equal(fake.vault.get(path), "start!");
  assert.equal(counted(fake, "PUT", path), 1);
});

test("an updateNote that throws surfaces the error, writes nothing and frees the path", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set("notes/a.md", "start");
  await assert.rejects(
    () =>
      obsidian.updateNote("notes/a.md", (_note, write) => {
        write("half done");
        throw new Error("agent failed");
      }),
    /agent failed/,
  );
  assert.equal(fake.vault.get("notes/a.md"), "start");
  // The chain stores a caught tail, so one failure can't wedge the note forever.
  await obsidian.updateNote("notes/a.md", (note, write) => write(`${note}+`));
  assert.equal(fake.vault.get("notes/a.md"), "start+");
});

test("updateNote on a missing note rejects and creates nothing", async () => {
  const { obsidian, fake } = await client();
  await assert.rejects(
    () => obsidian.updateNote("nope.md", (_note, write) => write("x")),
    /note not found/,
  );
  assert.equal(fake.vault.has("nope.md"), false);
});

const LINES_PATH = "notes/daily notes/2026-08-16.md";
const LINES_NOTE = "## Journal\n- one ^aaaaaaaa\n- two ^bbbbbbbb\n";

test("updateLine hands fn the anchored line and replaces only that line", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(LINES_PATH, LINES_NOTE);
  const seen: string[] = [];
  const out = await obsidian.updateLine(
    LINES_PATH,
    "bbbbbbbb",
    (line, write) => {
      seen.push(line);
      write("- TWO ^bbbbbbbb");
      return "edited";
    },
  );
  assert.equal(out, "edited");
  assert.deepEqual(seen, ["- two ^bbbbbbbb"]);
  assert.equal(
    fake.vault.get(LINES_PATH),
    "## Journal\n- one ^aaaaaaaa\n- TWO ^bbbbbbbb\n",
  );
});

test("updateLine answers null without calling fn or writing when the anchor is gone", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(LINES_PATH, LINES_NOTE);
  let called = false;
  const out = await obsidian.updateLine(LINES_PATH, "ffffffff", () => {
    called = true;
    return "edited";
  });
  assert.equal(out, null);
  assert.equal(called, false);
  assert.equal(counted(fake, "PUT", LINES_PATH), 0);
});

test("updateLine writes nothing when the line comes back unchanged", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(LINES_PATH, LINES_NOTE);
  const out = await obsidian.updateLine(
    LINES_PATH,
    "aaaaaaaa",
    (line, write) => {
      write(line);
      return true;
    },
  );
  assert.equal(out, true);
  assert.equal(counted(fake, "PUT", LINES_PATH), 0);
});

test("setFrontmatter adds or replaces a key, and skips the write when the value is already set", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set("notes/a.md", "---\ntitle: x\n---\n\nbody\n");
  await obsidian.setFrontmatter("notes/a.md", "habitsReviewed", "true");
  assert.equal(
    fake.vault.get("notes/a.md"),
    "---\ntitle: x\nhabitsReviewed: true\n---\n\nbody\n",
  );
  await obsidian.setFrontmatter("notes/a.md", "habitsReviewed", "true");
  assert.equal(counted(fake, "PUT", "notes/a.md"), 1);
  await obsidian.setFrontmatter("notes/a.md", "title", "y");
  assert.equal(
    fake.vault.get("notes/a.md"),
    "---\ntitle: y\nhabitsReviewed: true\n---\n\nbody\n",
  );
});

test("appendJournalLine puts the bullet under the heading, not below a blank line", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/daily notes/2026-08-16.md";
  fake.vault.set(path, "# 2026-08-16\n\n## Journal\n- \n");
  await obsidian.appendJournalLine(
    "2026-08-16",
    "- _10:00:00 ::_ hi ^aaaaaaaa",
  );
  assert.equal(
    fake.vault.get(path),
    "# 2026-08-16\n\n## Journal\n- _10:00:00 ::_ hi ^aaaaaaaa\n",
  );
});

test("appendJournalLine writes a TIL jot under the TIL heading", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/daily notes/2026-08-16.md";
  fake.vault.set(path, "## Journal\n- a ^aaaaaaaa\n## TIL\n- \n## Log\n");
  await obsidian.appendJournalLine(
    "2026-08-16",
    "- _10:00:00 ::_ hi ^bbbbbbbb",
    "til",
  );
  assert.equal(
    fake.vault.get(path),
    "## Journal\n- a ^aaaaaaaa\n## TIL\n- _10:00:00 ::_ hi ^bbbbbbbb\n## Log\n",
  );
});

test("appendJournalLine appends at the end when the TIL heading is missing", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/daily notes/2026-08-16.md";
  fake.vault.set(path, "## Journal\n- a ^aaaaaaaa\n");
  await obsidian.appendJournalLine(
    "2026-08-16",
    "- _10:00:00 ::_ hi ^bbbbbbbb",
    "til",
  );
  assert.equal(
    fake.vault.get(path),
    "## Journal\n- a ^aaaaaaaa\n- _10:00:00 ::_ hi ^bbbbbbbb\n",
  );
});

test("appendJournalLine defaults to the journal section even when a TIL heading exists", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/daily notes/2026-08-16.md";
  fake.vault.set(path, "## Journal\n- a ^aaaaaaaa\n## TIL\n- \n");
  await obsidian.appendJournalLine(
    "2026-08-16",
    "- _10:00:00 ::_ hi ^bbbbbbbb",
  );
  assert.equal(
    fake.vault.get(path),
    "## Journal\n- a ^aaaaaaaa\n- _10:00:00 ::_ hi ^bbbbbbbb\n## TIL\n- \n",
  );
});

test("appendJournalLine uses the configured TIL heading", async () => {
  const { obsidian, fake } = await client({ tilHeading: "Today I Learned" });
  const path = "notes/daily notes/2026-08-16.md";
  fake.vault.set(
    path,
    "## Journal\n- a\n## Today I Learned\n- \n## TIL\n- keep\n",
  );
  await obsidian.appendJournalLine(
    "2026-08-16",
    "- _10:00:00 ::_ hi ^bbbbbbbb",
    "til",
  );
  assert.equal(
    fake.vault.get(path),
    "## Journal\n- a\n## Today I Learned\n- _10:00:00 ::_ hi ^bbbbbbbb\n## TIL\n- keep\n",
  );
});

test("appendJournalLine keeps each section's lines apart", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/daily notes/2026-08-16.md";
  fake.vault.set(path, "## Journal\n- j1\n## TIL\n- t1\n## Log\n");
  await obsidian.appendJournalLine("2026-08-16", "- t2", "til");
  await obsidian.appendJournalLine("2026-08-16", "- j2", "journal");
  assert.equal(
    fake.vault.get(path),
    "## Journal\n- j1\n- j2\n## TIL\n- t1\n- t2\n## Log\n",
  );
});

test("setDailyRating creates the day's note when it was never journaled", async () => {
  const { obsidian, fake } = await client();
  await obsidian.setDailyRating("2026-08-16", 8);
  assert.match(
    fake.vault.get("notes/daily notes/2026-08-16.md") ?? "",
    /^---\noverallRating: 8\n---/,
  );
});

test("saveAsset writes under the assets dir and answers with the vault path", async () => {
  const { obsidian, fake } = await client();
  const path = await obsidian.saveAsset(
    "2026-08-16 photo.jpg",
    new Uint8Array([104, 105]),
  );
  assert.equal(path, "internal/assets/journal/2026-08-16 photo.jpg");
  // Bytes travel base64 through write_binary, the one tool that takes an attachment.
  assert.equal(fake.seen.at(-1)?.tool, "write_binary");
  assert.equal(fake.vault.get(path), "hi");
});

test("a server error is raised rather than mistaken for a missing note", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set("notes/a.md", "ok");
  // "Not found" means no such note; any other tool error means the vault is unwell.
  // Treating it as an empty note would write over a note the client failed to read.
  const mend = fake.fail("GET notes/a.md", 500);
  await assert.rejects(
    () => obsidian.readNote("notes/a.md"),
    /obsidian read notes\/a.md: .*500/,
  );
  mend();
  assert.equal(await obsidian.readNote("notes/a.md"), "ok");
});

test("a rejected write is raised, not swallowed", async () => {
  const { obsidian, fake } = await client();
  const mend = fake.fail("PUT notes/a.md", 403);
  await assert.rejects(
    () => obsidian.writeNote("notes/a.md", "x"),
    /obsidian write notes\/a.md: .*403/,
  );
  mend();
  await obsidian.writeNote("notes/a.md", "x");
  assert.equal(fake.vault.get("notes/a.md"), "x");
});

const TIL_PATH = "notes/daily notes/2026-01-05.md";
const TIL_NOTE = [
  "## Journal",
  "- _10:00:00 ::_ first ^aaaaaaaa",
  "- _10:01:00 ::_ learned x ^bbbbbbbb",
  "## TIL",
  "- ",
  "",
].join("\n");

test("moveToTil reads once, writes once, and puts the line under TIL without its time, anchor intact", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(TIL_PATH, TIL_NOTE);
  assert.equal(await obsidian.moveToTil(TIL_PATH, "bbbbbbbb"), "moved");
  assert.equal(counted(fake, "GET", TIL_PATH), 1);
  assert.equal(counted(fake, "PUT", TIL_PATH), 1);
  assert.equal(
    fake.vault.get(TIL_PATH),
    [
      "## Journal",
      "- _10:00:00 ::_ first ^aaaaaaaa",
      "## TIL",
      "- learned x ^bbbbbbbb",
      "",
    ].join("\n"),
  );
});

test("moveToTil writes nothing when the line is gone", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(TIL_PATH, TIL_NOTE);
  assert.equal(await obsidian.moveToTil(TIL_PATH, "ffffffff"), "no-line");
  assert.equal(counted(fake, "PUT", TIL_PATH), 0);
  assert.equal(fake.vault.get(TIL_PATH), TIL_NOTE);
});

test("moveToTil writes nothing when the note has no TIL heading", async () => {
  const { obsidian, fake } = await client();
  const note = "## Journal\n- x ^aaaaaaaa\n";
  fake.vault.set(TIL_PATH, note);
  assert.equal(await obsidian.moveToTil(TIL_PATH, "aaaaaaaa"), "no-heading");
  assert.equal(counted(fake, "PUT", TIL_PATH), 0);
  assert.equal(fake.vault.get(TIL_PATH), note);
});

test("moveToTil takes the note lock, so a concurrent journal append is neither lost nor interleaved", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(TIL_PATH, TIL_NOTE);
  const release = fake.stall(`GET ${TIL_PATH}`);
  const moving = obsidian.moveToTil(TIL_PATH, "bbbbbbbb");
  const appending = obsidian.appendJournalLine("2026-01-05", "- new ^cccccccc");
  release();
  await Promise.all([moving, appending]);
  assert.deepEqual(
    fake.seen
      .filter((request) => request.path === TIL_PATH)
      .map((request) => request.method),
    ["GET", "PUT", "GET", "PUT"],
  );
  const note = fake.vault.get(TIL_PATH) ?? "";
  assert.ok(note.indexOf("^bbbbbbbb") > note.indexOf("## TIL"));
  assert.ok(note.includes("- new ^cccccccc"));
  assert.ok(note.indexOf("^cccccccc") < note.indexOf("## TIL"));
});

test("two moves at once leave the line in the TIL section exactly once", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(TIL_PATH, TIL_NOTE);
  const results = await Promise.all([
    obsidian.moveToTil(TIL_PATH, "bbbbbbbb"),
    obsidian.moveToTil(TIL_PATH, "bbbbbbbb"),
  ]);
  assert.deepEqual(results, ["moved", "moved"]);
  const note = fake.vault.get(TIL_PATH) ?? "";
  assert.equal(note.split("^bbbbbbbb").length - 1, 1);
  assert.ok(note.indexOf("^bbbbbbbb") > note.indexOf("## TIL"));
});

test("moveToTil follows a configured TIL heading", async () => {
  const { obsidian, fake } = await client({ tilHeading: "Today I Learned" });
  fake.vault.set(
    TIL_PATH,
    "## Journal\n- x ^aaaaaaaa\n## TIL\n- other ^bbbbbbbb\n## Today I Learned\n- ",
  );
  assert.equal(await obsidian.moveToTil(TIL_PATH, "aaaaaaaa"), "moved");
  assert.equal(
    fake.vault.get(TIL_PATH),
    "## Journal\n## TIL\n- other ^bbbbbbbb\n## Today I Learned\n- x ^aaaaaaaa",
  );

  const plain = await client({ tilHeading: "Today I Learned" });
  plain.fake.vault.set(TIL_PATH, "## Journal\n- x ^aaaaaaaa\n## TIL\n- ");
  assert.equal(
    await plain.obsidian.moveToTil(TIL_PATH, "aaaaaaaa"),
    "no-heading",
  );
});

test("deleteNote raises on a real failure but tolerates a 404", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set("notes/a.md", "x");
  const mend = fake.fail("DELETE notes/a.md", 500);
  await assert.rejects(() => obsidian.deleteNote("notes/a.md"), /500/);
  mend();
  await obsidian.deleteNote("notes/a.md");
  assert.equal(fake.vault.has("notes/a.md"), false);
});

const FROM = "notes/daily notes/2026-10-31.md";
const TO = "notes/daily notes/2026-10-27.md";

test("moveToDay writes the line into the other day's journal before cutting it here", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(
    FROM,
    "## Journal\n- _22:00:00 ::_ kept ^aaaaaaaa\n- _22:45:13 ::_ moved ^bbbbbbbb\n",
  );
  const result = await obsidian.moveToDay(
    FROM,
    "bbbbbbbb",
    "2026-10-27",
    "journal",
    (line) => line.replace("22:45:13", "22:45:13 (backfilled in 2026-10-31)"),
  );
  assert.equal(result, "moved");
  assert.equal(
    fake.vault.get(FROM),
    "## Journal\n- _22:00:00 ::_ kept ^aaaaaaaa\n",
  );
  assert.ok(
    fake.vault
      .get(TO)
      ?.includes("- _22:45:13 (backfilled in 2026-10-31) ::_ moved ^bbbbbbbb"),
  );
  const writes = fake.seen.filter((request) => request.method === "PUT");
  assert.ok(
    writes.findLastIndex((request) => request.path === TO) <
      writes.findIndex((request) => request.path === FROM),
  );
});

test("moveToDay leaves both notes alone when the line is gone, and keeps the line when the target write fails", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(FROM, "## Journal\n- x ^aaaaaaaa\n");
  assert.equal(
    await obsidian.moveToDay(
      FROM,
      "ffffffff",
      "2026-10-27",
      "journal",
      (line) => line,
    ),
    "no-line",
  );
  assert.equal(fake.vault.has(TO), false);
  fake.vault.set(TO, "## Journal\n");
  fake.fail(`PUT ${TO}`, 500);
  await assert.rejects(() =>
    obsidian.moveToDay(
      FROM,
      "aaaaaaaa",
      "2026-10-27",
      "journal",
      (line) => line,
    ),
  );
  assert.equal(fake.vault.get(FROM), "## Journal\n- x ^aaaaaaaa\n");
});

test("an edit synced in between the read and the write is never written over", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/a.md";
  // Added around what scriba read: the old text is still there whole, so the swap lands
  // in place and the phone's line stays, in one pass.
  fake.vault.set(path, "## Journal\n- one ^aaaaaaaa\n");
  let runs = 0;
  await obsidian.updateNote(path, (note, write) => {
    runs++;
    fake.vault.set(path, `${note}- from the phone\n`);
    write(note.replace("one", "one, enriched"));
  });
  assert.equal(
    fake.vault.get(path),
    "## Journal\n- one, enriched ^aaaaaaaa\n- from the phone\n",
  );
  assert.equal(runs, 1);

  // Changed inside what scriba read: the swap finds nothing, so the note is read again
  // and the change is made on top of the phone's.
  fake.vault.set(path, "start");
  runs = 0;
  await obsidian.updateNote(path, (note, write) => {
    runs++;
    if (runs === 1) fake.vault.set(path, "begin");
    write(`${note}+scriba`);
  });
  assert.equal(fake.vault.get(path), "begin+scriba");
  assert.equal(runs, 2);
});

test("a note that keeps changing underneath gives up after three tries, untouched", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/a.md";
  fake.vault.set(path, "v0");
  let runs = 0;
  await assert.rejects(
    () =>
      obsidian.updateNote(path, (note, write) => {
        runs++;
        fake.vault.set(path, `v${runs}`);
        write(`${note}+scriba`);
      }),
    /kept changing/,
  );
  assert.equal(runs, 3);
  assert.equal(fake.vault.get(path), "v3");
});

test("an empty note is written outright, and a refused patch is raised", async () => {
  const { obsidian, fake } = await client();
  const path = "notes/a.md";
  fake.vault.set(path, "");
  await obsidian.updateNote(path, (_note, write) => write("first"));
  assert.equal(fake.vault.get(path), "first");
  fake.fail(`PUT ${path}`, 500);
  await assert.rejects(
    () => obsidian.updateNote(path, (note, write) => write(`${note}!`)),
    /obsidian write notes\/a\.md/,
  );
  assert.equal(fake.vault.get(path), "first");
});

test("a move that runs again after a sync appends the line to the other day only once", async () => {
  const { obsidian, fake } = await client();
  fake.vault.set(FROM, "## Journal\n- _22:45:13 ::_ moved ^bbbbbbbb\n");
  fake.vault.set(TO, "## Journal\n");
  const release = fake.stall(`GET ${FROM}`);
  const moving = obsidian.moveToDay(
    FROM,
    "bbbbbbbb",
    "2026-10-27",
    "journal",
    (line) => line,
  );
  // The source changes after its first read, so the cut has to run twice.
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await new Promise((resolve) => setTimeout(resolve, 40));
  fake.vault.set(FROM, `${fake.vault.get(FROM)}- synced ^cccccccc\n`);
  assert.equal(await moving, "moved");
  const target = fake.vault.get(TO) ?? "";
  assert.equal(target.split("^bbbbbbbb").length - 1, 1);
  assert.doesNotMatch(fake.vault.get(FROM) ?? "", /bbbbbbbb/);
});
