import assert from "node:assert/strict";
import { test } from "node:test";
import { serve } from "../../test/obsidian-server.ts";
import { ObsidianConnection } from "./obsidian.ts";

async function connect(initial: Iterable<[string, string]> = []) {
  const fake = await serve(initial);
  return { fake, vault: new ObsidianConnection({ url: fake.url, key: "vk" }) };
}

test("tools are found by their own name behind Bifrost's prefix, and the key rides every call", async () => {
  const { fake, vault } = await connect([
    ["notes/a.md", "---\nx: 1\n---\nbody"],
  ]);
  // Byte for byte, frontmatter included: read_note would have split it off.
  assert.equal(await vault.getFile("notes/a.md"), "---\nx: 1\n---\nbody");
  assert.deepEqual(fake.seen.at(-1), {
    method: "GET",
    tool: "read_note_lines",
    path: "notes/a.md",
    auth: "vk",
  });
});

test("a missing note reads as null and deletes as done; other errors throw", async () => {
  const { fake, vault } = await connect();
  assert.equal(await vault.getFile("nope.md"), null);
  await vault.deleteFile("nope.md");
  assert.equal(await vault.listDirectory("nowhere"), null);

  fake.vault.set("a.md", "x");
  const mend = fake.fail("DELETE a.md", 500);
  await assert.rejects(() => vault.deleteFile("a.md"), /obsidian delete a.md/);
  mend();
  const listing = fake.fail("list_directory notes", 500);
  await assert.rejects(() => vault.listDirectory("notes"), /obsidian list/);
  listing();
});

test("delete sends the confirmation path and goes to the vault's own trash", async () => {
  const { fake, vault } = await connect([["notes/a.md", "x"]]);
  await vault.deleteFile("notes/a.md");
  assert.equal(fake.vault.has("notes/a.md"), false);
  assert.equal(fake.seen.at(-1)?.tool, "delete_note");
});

test("a dead gateway costs one reconnect, not the call", async () => {
  const { fake, vault } = await connect([["a.md", "x"]]);
  assert.equal(await vault.getFile("a.md"), "x");
  fake.down(502);
  assert.equal(await vault.getFile("a.md"), "x");
  // Down for good: the retry fails too and the error reaches the caller.
  fake.down(502, 10);
  await assert.rejects(() => vault.getFile("a.md"));
  fake.down(502, 0);
  assert.equal(await vault.getFile("a.md"), "x");
});

test("a tool the gateway doesn't expose is named in the error", async () => {
  const fake = await serve();
  const vault = new ObsidianConnection({ url: fake.url, key: "vk" });
  // Reach the private lookup through a tool the fake never registers.
  await assert.rejects(
    () =>
      (
        vault as unknown as {
          call: (tool: string, args: object) => Promise<unknown>;
        }
      ).call("patch_note", {}),
    /no patch_note tool/,
  );
});

test("a tool added to the gateway after the session opened is found on a fresh tool list", async () => {
  const { fake, vault } = await connect([["a.md", "x"]]);
  fake.hidden.add("write_binary");
  assert.equal(await vault.getFile("a.md"), "x"); // the session lists tools without it
  fake.hidden.delete("write_binary");
  await vault.putFile("assets/a.ogg", new Uint8Array([104, 105]));
  assert.equal(fake.vault.get("assets/a.ogg"), "hi");
});

test("frontmatters reads ten at a time and notesInfo skips the empty call", async () => {
  const notes: [string, string][] = Array.from({ length: 12 }, (_, i) => [
    `n/${i}.md`,
    `---\naliases: [a${i}]\n---\n`,
  ]);
  const { fake, vault } = await connect(notes);
  const read = await vault.frontmatters(notes.map(([path]) => path));
  assert.equal(read.length, 12);
  assert.deepEqual(read[11], {
    path: "n/11.md",
    frontmatter: { aliases: ["a11"] },
  });
  assert.equal(
    fake.seen.filter((call) => call.tool === "read_multiple_notes").length,
    2,
  );
  const before = fake.seen.length;
  assert.deepEqual(await vault.notesInfo([]), []);
  assert.equal(fake.seen.length, before);
});

test("an unreachable gateway fails the call and the next one tries again", async () => {
  const vault = new ObsidianConnection({
    url: "http://127.0.0.1:1/mcp",
    key: "vk",
  });
  await assert.rejects(() => vault.getFile("a.md"));
  await assert.rejects(() => vault.getFile("a.md"));
});
