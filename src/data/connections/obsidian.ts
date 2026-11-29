import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { logger } from "../../libs/log.ts";

const log = logger("obsidian");

// Bifrost gives up on a tool call after 30s, so waiting longer would only hide a dead call.
const REQUEST_TIMEOUT_MS = 30_000;
// read_note_lines clamps both ends to the file, so this reads the whole note, byte for byte
// (read_note splits the frontmatter off and would lose its formatting on the way back).
const LAST_LINE = Number.MAX_SAFE_INTEGER;
// read_multiple_notes refuses more than this many paths in one call.
const MULTI_READ_MAX = 10;

export interface ObsidianConnectionConfig {
  url: string;
  key: string;
}

export interface DirListing {
  dirs: string[];
  files: string[];
}

export interface NoteInfo {
  path: string;
  modified: number;
}

export interface SearchHit {
  /** vault-relative path */
  p: string;
  /** excerpt around the first match */
  ex?: string;
}

interface ToolResult {
  text: string;
  isError: boolean;
}

interface Session {
  client: Client;
  tools: string[];
}

/** Opens the transport for one MCP session. Tests swap it for an in-memory pair. */
export type TransportFactory = (cfg: ObsidianConnectionConfig) => Transport;

const httpTransport: TransportFactory = (cfg) =>
  new StreamableHTTPClientTransport(new URL(cfg.url), {
    requestInit: { headers: { "x-bf-vk": cfg.key } },
  });

const isNotFound = (text: string) => /ENOENT|not found/i.test(text);

/**
 * The vault, through the obsidian MCP behind Bifrost: mcpvault's tools, which read and
 * write the files Obsidian Sync keeps in step with every other device. Bifrost prefixes
 * each tool with its client name (`obsidian_default_files-read_note`), so tools are found
 * by their own name at the end, whatever the prefix.
 */
export class ObsidianConnection {
  private session: Promise<Session> | null = null;

  constructor(
    private cfg: ObsidianConnectionConfig,
    private transport: TransportFactory = httpTransport,
  ) {}

  private open(): Promise<Session> {
    this.session ??= (async () => {
      const client = new Client({ name: "scriba", version: "1.0.0" });
      await client.connect(this.transport(this.cfg));
      const { tools } = await client.listTools();
      log.info({ tools: tools.length }, "obsidian mcp connected");
      return { client, tools: tools.map((tool) => tool.name) };
    })().catch((err) => {
      this.session = null;
      throw err;
    });
    return this.session;
  }

  private async drop(): Promise<void> {
    const session = await this.session?.catch(() => null);
    this.session = null;
    await session?.client.close().catch(() => {});
  }

  private toolName(session: Session, short: string): string {
    const name = session.tools.find(
      (tool) =>
        tool === short ||
        tool.endsWith(`-${short}`) ||
        tool.endsWith(`_${short}`),
    );
    if (!name) throw new Error(`the obsidian MCP has no ${short} tool`);
    return name;
  }

  private async callOnce(
    short: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const session = await this.open();
    const name = this.toolName(session, short);
    const res = await session.client.callTool(
      { name, arguments: args },
      undefined,
      { timeout: REQUEST_TIMEOUT_MS },
    );
    const content = (res.content ?? []) as { type: string; text?: string }[];
    const text = content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("");
    log.debug(
      { tool: short, path: args.path, isError: !!res.isError },
      "obsidian call",
    );
    return { text, isError: !!res.isError };
  }

  /** One call, retried once on a fresh session when it throws: Bifrost forgets a session
   *  it hasn't seen in a while, and the next call is the one that finds out. A tool the
   *  session's list lacks gets the same retry, since the fresh session lists the tools
   *  again: one added to the gateway after boot is found without a restart. A tool's own
   *  error (`isError`) is an answer, not a dead session, so it is not retried. */
  private async call(
    short: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    try {
      return await this.callOnce(short, args);
    } catch (err) {
      log.warn({ err, tool: short }, "obsidian call failed, reconnecting");
      await this.drop();
      return this.callOnce(short, args);
    }
  }

  private async json<T>(short: string, args: Record<string, unknown>) {
    const res = await this.call(short, args);
    if (res.isError) throw new Error(`obsidian ${short}: ${res.text}`);
    return JSON.parse(res.text) as T;
  }

  async getFile(vaultPath: string): Promise<string | null> {
    const res = await this.call("read_note_lines", {
      path: vaultPath,
      startLine: 1,
      endLine: LAST_LINE,
    });
    if (!res.isError) return res.text;
    if (isNotFound(res.text)) return null;
    throw new Error(`obsidian read ${vaultPath}: ${res.text}`);
  }

  /** Writes a note as given. No `frontmatter` argument on purpose: with one, mcpvault
   *  re-serializes the YAML; without, the text lands byte for byte. Bytes go through
   *  write_binary, the one tool that takes an attachment. */
  async putFile(vaultPath: string, body: string | Uint8Array): Promise<void> {
    const res =
      typeof body === "string"
        ? await this.call("write_note", { path: vaultPath, content: body })
        : await this.call("write_binary", {
            path: vaultPath,
            contentBase64: Buffer.from(body).toString("base64"),
            overwrite: true,
          });
    if (res.isError)
      throw new Error(`obsidian write ${vaultPath}: ${res.text}`);
  }

  /** Replaces a note only if it still reads `before`: patch_note with the whole note as
   *  the string to find, so an edit Obsidian Sync or the git loop brought in since the
   *  read makes the call fail (answered `false`) instead of being written over. An empty
   *  note has nothing to match (patch_note refuses an empty string), so it's written. */
  async swapFile(
    vaultPath: string,
    before: string,
    after: string,
  ): Promise<boolean> {
    if (!before.trim()) {
      await this.putFile(vaultPath, after);
      return true;
    }
    const res = await this.call("patch_note", {
      path: vaultPath,
      oldString: before,
      newString: after,
    });
    if (!res.isError) return true;
    if (/String not found|occurrences/.test(res.text)) return false;
    throw new Error(`obsidian write ${vaultPath}: ${res.text}`);
  }

  /** Moves the note to the vault's `.trash/`, where Obsidian's own delete puts it. */
  async deleteFile(vaultPath: string): Promise<void> {
    const res = await this.call("delete_note", {
      path: vaultPath,
      confirmPath: vaultPath,
      trashMode: "local",
    });
    if (res.isError && !isNotFound(res.text))
      throw new Error(`obsidian delete ${vaultPath}: ${res.text}`);
  }

  async listDirectory(vaultPath: string): Promise<DirListing | null> {
    const res = await this.call("list_directory", { path: vaultPath || "/" });
    if (!res.isError) return JSON.parse(res.text) as DirListing;
    if (isNotFound(res.text)) return null;
    throw new Error(`obsidian list ${vaultPath}: ${res.text}`);
  }

  /** Size and mtime for each path, no content. A path that's gone is left out. */
  async notesInfo(paths: string[]): Promise<NoteInfo[]> {
    if (!paths.length) return [];
    return this.json<NoteInfo[]>("get_notes_info", { paths });
  }

  /** The parsed frontmatter of each note, ten at a time (the tool's cap). */
  async frontmatters(
    paths: string[],
  ): Promise<{ path: string; frontmatter: Record<string, unknown> }[]> {
    const out: { path: string; frontmatter: Record<string, unknown> }[] = [];
    for (let at = 0; at < paths.length; at += MULTI_READ_MAX) {
      const { ok } = await this.json<{
        ok: { path: string; frontmatter?: Record<string, unknown> }[];
      }>("read_multiple_notes", {
        paths: paths.slice(at, at + MULTI_READ_MAX),
        includeContent: false,
        includeFrontmatter: true,
      });
      for (const note of ok)
        out.push({ path: note.path, frontmatter: note.frontmatter ?? {} });
    }
    return out;
  }

  /** mcpvault's BM25 search over note text and names; it caps `limit` at 20. */
  async search(
    query: string,
    pathPrefix: string,
    limit: number,
  ): Promise<SearchHit[]> {
    return this.json<SearchHit[]>("search_notes", {
      query,
      limit,
      ...(pathPrefix ? { pathPrefix } : {}),
    });
  }
}
