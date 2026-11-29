import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "./config.ts";

const BASE: Record<string, string> = {
  TELEGRAM_BOT_TOKEN: "t",
  ALLOWED_TELEGRAM_USER_ID: "1",
  BIFROST_KEY: "o",
};

const load = (env: Record<string, string> = {}) =>
  loadConfig({ ...BASE, ...env });

test("the sidecar url has a default", () => {
  const config = load();
  assert.match(config.transcription.parakeetUrl, /parakeet:5092/);
  assert.equal(config.enrich.backupModel, "claude-haiku-5-5");
});

test("a variable the schema doesn't know, such as a retired key, is ignored", () => {
  assert.doesNotThrow(() =>
    load({ RETIRED_API_KEY: "left over in the deploy" }),
  );
});

test("an explicit PARAKEET_URL is passed through", () => {
  const config = load({ PARAKEET_URL: "http://custom/asr" });
  assert.equal(config.transcription.parakeetUrl, "http://custom/asr");
});

test("a blank PARAKEET_URL fails at boot", () => {
  assert.throws(() => load({ PARAKEET_URL: "" }), /Invalid configuration/);
});

test("a missing required variable fails at boot and the message names it", () => {
  assert.throws(
    () => loadConfig({ ALLOWED_TELEGRAM_USER_ID: "1", BIFROST_KEY: "o" }),
    /Invalid configuration[\s\S]*TELEGRAM_BOT_TOKEN/,
  );
});

test("Bifrost serves the vault MCP and the models under one key, and needs a real one", () => {
  const config = load();
  assert.deepEqual(config.bifrost, {
    url: "https://bifrost.homelab.lsantos.me",
    key: "o",
  });
  assert.equal(
    config.obsidian.url,
    "https://bifrost.homelab.lsantos.me/mcp/default-full",
  );
  assert.equal(config.obsidian.key, "o");
  // A trailing slash can't double up in the endpoints built from it.
  assert.equal(
    load({ BIFROST_URL: "http://x/" }).obsidian.url,
    "http://x/mcp/default-full",
  );
  assert.throws(
    () => load({ BIFROST_KEY: "   " }),
    /Invalid configuration[\s\S]*BIFROST_KEY/,
  );
});

test("the TIL heading defaults to TIL", () => {
  assert.equal(load().obsidian.tilHeading, "TIL");
});

test("TIL_HEADING is trimmed, tabs and newlines included", () => {
  for (const raw of ["  TIL  ", "TIL\t", "TIL\n", "\tTIL\r\n"]) {
    const config = load({ TIL_HEADING: raw });
    assert.equal(config.obsidian.tilHeading, "TIL", JSON.stringify(raw));
  }
});

test("a blank TIL_HEADING fails at boot", () => {
  for (const raw of ["", "   ", "\t\n"])
    assert.throws(
      () => load({ TIL_HEADING: raw }),
      /Invalid configuration/,
      JSON.stringify(raw),
    );
});

test("task note paths drop the backslash Coolify puts before a quote", () => {
  const config = load({
    TASKS_WORK_NOTE: "notes/tracking notes/What\\'s going on at work.md",
    TASKS_PERSONAL_NOTE: 'notes/the \\"later\\" list.md',
  });
  assert.equal(
    config.tasks.work.path,
    "notes/tracking notes/What's going on at work.md",
  );
  assert.equal(config.tasks.personal.path, 'notes/the "later" list.md');
});

test("TIL_HEADING is configurable without touching the other headings", () => {
  const config = load({ TIL_HEADING: "Today I learned" });
  assert.equal(config.obsidian.tilHeading, "Today I learned");
  assert.equal(config.obsidian.journalHeading, "Journal");
  assert.equal(config.obsidian.habitsHeading, "Habits");
});
