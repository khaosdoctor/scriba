import { readFile, rename, writeFile } from "node:fs/promises";
import type { AliasEntry } from "../../domain/link-rule/entity.ts";
import { aliasEntries } from "../../libs/links.ts";
import { logger } from "../../libs/log.ts";
import type { ObsidianConnection } from "../connections/obsidian.ts";
import type { ObsidianClient } from "./notes.ts";

const log = logger("vault");

// Enforced here, not asked for in the prompt: a request for "the whole vault" gets a
// truncated answer, not an unbounded read.
const MAX_READ_CHARS = 200_000;
const MAX_LIST = 400;
const MAX_HITS = 20; // search_notes' own cap
// get_notes_info has no cap of its own; this keeps one request a sane size.
const INFO_BATCH = 200;

interface WalkOptions {
  limit?: number;
  skip?: string;
}

const AGENT_WALK: WalkOptions = { limit: MAX_LIST * 4 };
const INDEX_WALK: WalkOptions = { skip: "internal" };

type VaultReads = Pick<
  ObsidianConnection,
  "getFile" | "listDirectory" | "notesInfo" | "frontmatters" | "search"
>;

/**
 * A caller-supplied vault-relative path, or a throw. The MCP server refuses anything
 * outside the vault itself (`../` and symlinks alike); this only turns the obvious cases
 * into a clear answer for the agent before a round trip.
 */
export function vaultPath(requested: string): string {
  if (typeof requested !== "string" || !requested.trim())
    throw new Error("path is required");
  if (requested.includes("\0")) throw new Error("invalid path");
  const rel = requested.trim().replace(/^\/+/, "");
  if (rel.split("/").includes(".."))
    throw new Error(`path escapes the vault: ${requested}`);
  return rel;
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

export class VaultRepository {
  private byFile = new Map<
    string,
    { mtimeMs: number; aliases: AliasEntry[] }
  >();
  private flat: AliasEntry[] = [];
  private timer: NodeJS.Timeout | null = null;
  private building: Promise<number> | null = null;

  constructor(
    private vault: VaultReads,
    private obsidian: Pick<ObsidianClient, "writeNote" | "deleteNote">,
    /** Where the index is kept between restarts (next to the DB, on the data volume), so
     *  a deploy starts with the last pass's links instead of none for a full pass. */
    private statePath: string | null = null,
  ) {}

  /** Loads the saved index. A missing or unreadable file only means a cold start. */
  private async restore(): Promise<void> {
    if (!this.statePath) return;
    try {
      const saved = JSON.parse(
        await readFile(this.statePath, "utf8"),
      ) as Record<string, { mtimeMs: number; aliases: AliasEntry[] }>;
      this.byFile = new Map(Object.entries(saved));
      this.flat = [...this.byFile.values()].flatMap((entry) => entry.aliases);
      log.info({ files: this.byFile.size }, "link index restored");
    } catch (err) {
      log.warn(
        { err, path: this.statePath },
        "no saved link index, cold start",
      );
    }
  }

  /** Written to a temp file and renamed, so a crash mid-write never leaves half a file. */
  private async persist(): Promise<void> {
    if (!this.statePath) return;
    const temp = `${this.statePath}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(Object.fromEntries(this.byFile)));
      await rename(temp, this.statePath);
    } catch (err) {
      log.warn({ err, path: this.statePath }, "link index not saved");
    }
  }

  /** Every note under `dir`, breadth first, skipping dot folders (and `opts.skip`).
   *  A note path given as `dir` is its own answer. */
  private async walk(dir: string, opts: WalkOptions): Promise<string[]> {
    if (dir.endsWith(".md")) return [dir];
    const limit = opts.limit ?? Number.POSITIVE_INFINITY;
    const found: string[] = [];
    const queue = [dir];
    while (queue.length && found.length <= limit) {
      const current = queue.shift() as string;
      const listing = await this.vault.listDirectory(current);
      if (!listing) continue;
      for (const name of listing.dirs)
        if (!name.startsWith(".") && name !== opts.skip)
          queue.push(join(current, name));
      for (const name of listing.files)
        if (name.endsWith(".md")) found.push(join(current, name));
    }
    return found;
  }

  private notePath(path: string): string {
    const rel = vaultPath(path);
    return /\.[^/]+$/.test(rel) ? rel : `${rel}.md`;
  }

  async listNotes(dir = ""): Promise<string> {
    const rels = (
      await this.walk(dir ? vaultPath(dir) : "", AGENT_WALK)
    ).sort();
    const shown = rels.slice(0, MAX_LIST);
    const cut =
      rels.length > shown.length
        ? `\n… ${rels.length - shown.length} more not shown; narrow the directory or use vault_search`
        : "";
    log.info({ dir, found: rels.length }, "command: vault_list");
    return shown.length ? shown.join("\n") + cut : "(no notes here)";
  }

  async read(path: string): Promise<string> {
    const rel = this.notePath(path);
    const text = await this.vault.getFile(rel);
    if (text === null) throw new Error(`note not found: ${rel}`);
    log.info({ path: rel, chars: text.length }, "command: vault_read");
    return text.length > MAX_READ_CHARS
      ? `${text.slice(0, MAX_READ_CHARS)}\n… (truncated at ${MAX_READ_CHARS} characters)`
      : text;
  }

  async searchNotes(query: string, dir = ""): Promise<string> {
    const needle = query.trim();
    if (!needle) throw new Error("query is required");
    const hits = await this.vault.search(
      needle,
      dir ? vaultPath(dir) : "",
      MAX_HITS,
    );
    log.info({ query, hits: hits.length }, "command: vault_search");
    return hits.length
      ? hits.map((hit) => `${hit.p}: ${hit.ex ?? ""}`.trim()).join("\n")
      : `no note matches "${query}"`;
  }

  async write(path: string, content: string): Promise<string> {
    const rel = this.notePath(path);
    await this.obsidian.writeNote(rel, content);
    log.info({ path: rel, chars: content.length }, "command: vault_write");
    return `wrote ${rel} (${content.length} characters)`;
  }

  async delete(path: string): Promise<string> {
    const rel = this.notePath(path);
    await this.obsidian.deleteNote(rel);
    log.info({ path: rel }, "command: vault_delete");
    return `deleted ${rel}`;
  }

  list(): AliasEntry[] {
    return this.flat;
  }

  stats(): { files: number; aliases: number } {
    return { files: this.byFile.size, aliases: this.flat.length };
  }

  /** There is no file watcher over MCP, so the periodic pass is the only refresh; it only
   *  reads the frontmatter of notes whose mtime moved, so a short period stays light. */
  startIndex(periodicMs = 10 * 60_000): void {
    log.info({ periodicMs }, "link index starting");
    void this.restore().then(() =>
      this.rebuild().catch((err) =>
        log.error({ err }, "link index build failed"),
      ),
    );
    this.timer = setInterval(
      () =>
        void this.rebuild().catch((err) =>
          log.error({ err }, "link index rebuild failed"),
        ),
      periodicMs,
    );
    this.timer.unref();
  }

  stopIndex(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass at a time: a slow vault can't stack passes behind the timer. */
  rebuild(): Promise<number> {
    this.building ??= this.build().finally(() => {
      this.building = null;
    });
    return this.building;
  }

  private async build(): Promise<number> {
    const found = await this.walk("", INDEX_WALK);
    const present = new Set(found);
    const before = this.byFile.size;
    for (const known of this.byFile.keys())
      if (!present.has(known)) this.byFile.delete(known);
    const removed = before - this.byFile.size;

    const changed: { path: string; mtimeMs: number }[] = [];
    for (let at = 0; at < found.length; at += INFO_BATCH)
      for (const info of await this.vault.notesInfo(
        found.slice(at, at + INFO_BATCH),
      ))
        if (this.byFile.get(info.path)?.mtimeMs !== info.modified)
          changed.push({ path: info.path, mtimeMs: info.modified });

    const mtimes = new Map(changed.map((note) => [note.path, note.mtimeMs]));
    for (const note of await this.vault.frontmatters([...mtimes.keys()]))
      this.byFile.set(note.path, {
        mtimeMs: mtimes.get(note.path) as number,
        aliases: aliasEntries(note.path, note.frontmatter),
      });

    this.flat = [...this.byFile.values()].flatMap((entry) => entry.aliases);
    log.debug(
      {
        files: this.byFile.size,
        aliases: this.flat.length,
        read: changed.length,
      },
      "vault index rebuilt",
    );
    if (changed.length || removed) await this.persist();
    return this.byFile.size;
  }
}
