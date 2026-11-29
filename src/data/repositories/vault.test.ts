import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "../../test/obsidian-server.ts";
import { ObsidianConnection } from "../connections/obsidian.ts";
import type { ObsidianClient } from "./notes.ts";
import { VaultRepository, vaultPath } from "./vault.ts";

/** A vault behind the fake MCP, with the writes and deletes recorded instead of sent. */
async function fixture(initial: Iterable<[string, string]> = []) {
  const fake = await serve([["notes/a.md", "# A\nhello vault\n"], ...initial]);
  const written: { path: string; content: string }[] = [];
  const deleted: string[] = [];
  const obsidian = {
    writeNote: async (path: string, content: string) => {
      written.push({ path, content });
    },
    deleteNote: async (path: string) => {
      deleted.push(path);
    },
  } as unknown as ObsidianClient;
  const vault = new ObsidianConnection({ url: fake.url, key: "vk" });
  return {
    fake,
    written,
    deleted,
    tools: new VaultRepository(vault, obsidian),
  };
}

test("vault tools read, list and search through the MCP", async () => {
  const { tools } = await fixture();
  assert.match(await tools.read("notes/a.md"), /hello vault/);
  assert.match(await tools.read("/notes/a"), /hello vault/); // .md and leading slash
  assert.match(await tools.listNotes(), /notes\/a\.md/);
  assert.match(await tools.searchNotes("hello"), /^notes\/a\.md: hello vault$/);
  await assert.rejects(
    () => tools.read("notes/b.md"),
    /note not found: notes\/b\.md/,
  );
});

test("a path that is blank, holds a NUL or climbs out of the vault is refused before a call", async () => {
  const { fake, tools } = await fixture();
  const before = fake.seen.length;
  for (const bad of ["", "  ", "a\0b", "../secret.md", "notes/../../x.md"])
    await assert.rejects(() => tools.read(bad), /required|invalid|escapes/);
  assert.equal(fake.seen.length, before);
  assert.equal(vaultPath("/notes/a.md"), "notes/a.md");
});

test("write keeps an explicit extension and delete goes through Obsidian", async () => {
  const { tools, written, deleted } = await fixture();
  assert.equal(
    await tools.write("notes/x.md", "abc"),
    "wrote notes/x.md (3 characters)",
  );
  assert.equal(
    await tools.write("notes/y", "z"),
    "wrote notes/y.md (1 characters)",
  );
  assert.deepEqual(
    written.map((write) => write.path),
    ["notes/x.md", "notes/y.md"],
  );
  assert.equal(await tools.delete("notes/old"), "deleted notes/old.md");
  await assert.rejects(() => tools.delete("../a"), /escapes the vault/);
  assert.deepEqual(deleted, ["notes/old.md"]);
});

test("listing skips dot folders and non-notes, takes one note path and reports an empty folder", async () => {
  const { tools } = await fixture([
    [".obsidian/hidden.md", "hidden"],
    ["files/pic.png", "binary"],
  ]);
  assert.equal(await tools.listNotes(), "notes/a.md");
  assert.equal(await tools.listNotes("notes/a.md"), "notes/a.md");
  assert.equal(await tools.listNotes("files"), "(no notes here)");
  assert.equal(await tools.listNotes("nowhere"), "(no notes here)");
});

test("a long listing is cut at 400 notes and says how many are hidden", async () => {
  const notes: [string, string][] = Array.from({ length: 405 }, (_, i) => [
    `many/n${i}.md`,
    "x",
  ]);
  const { tools } = await fixture(notes);
  const out = await tools.listNotes("many");
  assert.equal(out.split("\n").length, 401);
  assert.match(out, /… 5 more not shown; narrow the directory/);
});

test("read truncates a note over 200000 characters", async () => {
  const { tools } = await fixture([["notes/big.md", "a".repeat(200_050)]]);
  assert.equal(
    await tools.read("notes/big.md"),
    `${"a".repeat(200_000)}\n… (truncated at 200000 characters)`,
  );
});

test("search needs a query, reports no match, stays in its folder and stops at 20 hits", async () => {
  const hits: [string, string][] = Array.from({ length: 25 }, (_, i) => [
    `hits/h${i}.md`,
    "first\nNeedle here\n",
  ]);
  const { tools } = await fixture([...hits, ["other/o.md", "needle"]]);
  await assert.rejects(() => tools.searchNotes("  "), /query is required/);
  assert.equal(await tools.searchNotes("zzz"), 'no note matches "zzz"');
  const lines = (await tools.searchNotes("needle", "hits")).split("\n");
  assert.equal(lines.length, 20);
  assert.match(lines[0] ?? "", /^hits\/h\d+\.md: Needle here$/);
});

test("the agent lists a folder named internal that the link index skips", async () => {
  const { tools } = await fixture([["internal/tpl.md", "template"]]);
  assert.match(await tools.listNotes("internal"), /internal\/tpl\.md/);
  await tools.rebuild();
  assert.ok(!tools.list().some((entry) => entry.note === "tpl"));
  assert.ok(tools.list().some((entry) => entry.note === "a"));
});

test("rebuild indexes titles and aliases, skipping non-notes and dot folders", async () => {
  const { tools } = await fixture([
    ["Norway.md", "---\naliases: [no, Noruega]\n---\nbody"],
    ["Fume Extractor.md", '---\naliases:\n  - Fume\n  - "Extractor"\n---\n'],
    ["Empty.md", "---\naliases: []\n---\n"],
    ["notes.txt", "ignored"],
    [".obsidian/hidden.md", "hidden"],
  ]);
  assert.equal(await tools.rebuild(), 4);
  assert.deepEqual(tools.stats(), { files: 4, aliases: 8 });
  const has = (note: string, alias: string) =>
    tools.list().some((entry) => entry.note === note && entry.alias === alias);
  assert.ok(has("Norway", "Norway"));
  assert.ok(has("Norway", "Noruega"));
  assert.ok(has("Fume Extractor", "Extractor"));
  assert.ok(has("a", "a"));
  assert.ok(has("Empty", "Empty"));
});

test("rebuild is incremental: only changed notes are read, and adds, edits and deletes show", async () => {
  const { fake, tools } = await fixture([
    ["A.md", "---\naliases: [aa]\n---\n"],
  ]);
  const reads = () =>
    fake.seen.filter((call) => call.tool === "read_multiple_notes").length;
  assert.equal(await tools.rebuild(), 2);
  assert.ok(tools.list().some((entry) => entry.alias === "aa"));

  const before = reads();
  await tools.rebuild();
  assert.equal(reads(), before); // nothing moved, nothing read

  fake.vault.set("B.md", "body");
  fake.vault.set("A.md", "---\naliases: [bb]\n---\n");
  assert.equal(await tools.rebuild(), 3);
  assert.ok(tools.list().some((entry) => entry.note === "B"));
  assert.ok(tools.list().some((entry) => entry.alias === "bb"));
  assert.ok(!tools.list().some((entry) => entry.alias === "aa"));

  fake.vault.delete("B.md");
  assert.equal(await tools.rebuild(), 2);
  assert.ok(!tools.list().some((entry) => entry.note === "B"));
});

test("overlapping rebuilds share one pass", async () => {
  const { tools } = await fixture();
  const first = tools.rebuild();
  assert.equal(tools.rebuild(), first);
  assert.equal(await first, 1);
});

test("startIndex builds at once, refreshes on its timer and logs a failure instead of throwing", async () => {
  const { fake, tools } = await fixture();
  tools.startIndex(50);
  try {
    for (let tries = 0; tries < 40 && !tools.stats().files; tries++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(tools.stats().files, 1);
    fake.vault.set("New.md", "new");
    for (let tries = 0; tries < 40 && tools.stats().files < 2; tries++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(tools.stats().files, 2);
    // A gateway that stays down fails the pass; the timer keeps going.
    fake.down(502, 1_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fake.down(502, 0);
  } finally {
    tools.stopIndex();
  }
});

test("a gateway that is down at boot fails the first build without throwing", async () => {
  const vault = new ObsidianConnection({
    url: "http://127.0.0.1:1/mcp",
    key: "vk",
  });
  const tools = new VaultRepository(vault, {} as ObsidianClient);
  tools.startIndex(60_000);
  tools.stopIndex();
  await assert.rejects(() => tools.rebuild());
});

const until = async (cond: () => boolean) => {
  for (let tries = 0; tries < 80 && !cond(); tries++)
    await new Promise((resolve) => setTimeout(resolve, 25));
};

test("the index is saved after a pass and restored at the next start, before any call", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriba-index-"));
  const state = join(dir, "link-index.json");
  try {
    const fake = await serve([["Norway.md", "---\naliases: [Noruega]\n---\n"]]);
    const vault = new ObsidianConnection({ url: fake.url, key: "vk" });
    const first = new VaultRepository(vault, {} as ObsidianClient, state);
    await first.rebuild();
    assert.match(await readFile(state, "utf8"), /Noruega/);

    // The next start has the links at once, even with the gateway down for its first pass.
    fake.down(502, 1_000);
    const next = new VaultRepository(vault, {} as ObsidianClient, state);
    next.startIndex(60_000);
    await until(() => next.stats().files > 0);
    next.stopIndex();
    assert.ok(next.list().some((entry) => entry.alias === "Noruega"));
    fake.down(502, 0);

    // A pass that changes nothing leaves the file alone.
    await writeFile(state, "{}");
    await first.rebuild();
    assert.equal(await readFile(state, "utf8"), "{}");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing or broken state file is a cold start, and a failed save keeps the index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriba-index-"));
  try {
    const fake = await serve([["A.md", "a"]]);
    const vault = new ObsidianConnection({ url: fake.url, key: "vk" });
    const broken = join(dir, "broken.json");
    await writeFile(broken, "not json");
    const cold = new VaultRepository(vault, {} as ObsidianClient, broken);
    cold.startIndex(60_000);
    await until(() => cold.stats().files > 0);
    cold.stopIndex();
    assert.equal(cold.stats().files, 1);

    // A directory that doesn't exist can't be written: the pass still succeeds.
    const unwritable = new VaultRepository(
      vault,
      {} as ObsidianClient,
      join(dir, "missing", "index.json"),
    );
    assert.equal(await unwritable.rebuild(), 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
