import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ObsidianClient,
  type ObsidianConfig,
} from "../data/repositories/notes.ts";
import { testConfig } from "./config.ts";

/**
 * A stand-in for the obsidian MCP behind Bifrost (mcpvault's tools, with Bifrost's
 * `obsidian_default_` prefix), served over the real streamable HTTP transport on loopback
 * so the client's session, headers and error handling are exercised rather than mocked
 * out. The vault is a map of path → content; every tool call is recorded so a test can
 * assert what reached the network. `method` names the HTTP verb the old REST call would
 * have been (GET read, PUT write, DELETE delete), `tool` the MCP tool itself.
 */
export type FakeObsidian = {
  url: string;
  vault: Map<string, string>;
  seen: { method: string; tool: string; path: string; auth?: string }[];
  /** Held back until a test releases it, to force overlap. */
  stall: (key: string) => () => void;
  /** Answer one `"<METHOD> <path>"` with a tool error instead of serving it; 404 reads
   *  as mcpvault's "not found", anything else as some other failure. */
  fail: (key: string, status: number) => () => void;
  /** Answer the next N HTTP requests with this status, as a dead gateway would. */
  down: (status: number, times?: number) => void;
  /** Tools left out of the tool list, as on a gateway that hasn't added them yet. */
  hidden: Set<string>;
  close: () => Promise<void>;
};

const PREFIX = "obsidian_default_files-";
const VERBS: Record<string, string> = {
  read_note_lines: "GET",
  write_note: "PUT",
  patch_note: "PUT",
  write_binary: "PUT",
  delete_note: "DELETE",
};

/** Enough YAML for the fake's frontmatter: `key: value`, `key: [a, b]` and block lists. */
function frontmatterOf(text: string): Record<string, unknown> {
  const block = text.match(/^---\n([\s\S]*?)\n---/)?.[1];
  if (!block) return {};
  const out: Record<string, unknown> = {};
  let listKey = "";
  for (const line of block.split("\n")) {
    const item = line.match(/^\s*-\s*(.*)$/);
    if (item && listKey) {
      (out[listKey] as string[]).push(
        (item[1] ?? "").replace(/^["']|["']$/g, ""),
      );
      continue;
    }
    const pair = line.match(/^(\w+):\s*(.*)$/);
    if (!pair) continue;
    const key = pair[1] ?? "";
    const value = pair[2] ?? "";
    listKey = value ? "" : key;
    out[key] = value.startsWith("[")
      ? value
          .slice(1, -1)
          .split(",")
          .map((part) => part.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean)
      : value || [];
  }
  return out;
}

// A content hash stands in for mtime: it moves exactly when the note changes.
const modified = (text: string) =>
  [...text].reduce((hash, ch) => (hash * 31 + ch.charCodeAt(0)) | 0, 7);

type Args = Record<string, unknown>;
type Reply = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (text: string): Reply => ({ content: [{ type: "text", text }] });
const err = (text: string): Reply => ({
  ...ok(`Error: ${text}`),
  isError: true,
});

function run(vault: Map<string, string>, tool: string, args: Args): Reply {
  const path = String(args.path ?? "").replace(/^\/+/, "");
  switch (tool) {
    case "read_note_lines": {
      const text = vault.get(path);
      if (text === undefined)
        return err(`ENOENT: no such file or directory, open '/vault/${path}'`);
      const lines = text.split("\n");
      const start = Math.min(Math.max(Number(args.startLine), 1), lines.length);
      const end = Math.min(Math.max(Number(args.endLine), start), lines.length);
      return ok(lines.slice(start - 1, end).join("\n"));
    }
    case "write_note":
      vault.set(path, String(args.content));
      return ok(`Successfully wrote note: ${path} (mode: overwrite)`);
    case "patch_note": {
      // mcpvault's: an exact find-and-replace that refuses no match or several.
      const text = vault.get(path);
      if (text === undefined) return err(`File not found: ${path}`);
      const old = String(args.oldString);
      const count = text.split(old).length - 1;
      const answer = (success: boolean, message: string) => ({
        ...ok(JSON.stringify({ success, path, message })),
        ...(success ? {} : { isError: true }),
      });
      if (count === 0)
        return answer(false, `String not found in note: "${old.slice(0, 50)}"`);
      if (count > 1) return answer(false, `Found ${count} occurrences`);
      vault.set(
        path,
        text.replace(old, () => String(args.newString)),
      );
      return answer(true, "Successfully replaced 1 occurrence");
    }
    case "write_binary": {
      const bytes = Buffer.from(String(args.contentBase64), "base64");
      vault.set(path, bytes.toString("utf8"));
      return ok(JSON.stringify({ path, bytes: bytes.length }));
    }
    case "delete_note":
      if (args.confirmPath !== args.path)
        return err("confirmation path does not match");
      if (!vault.delete(path)) return err(`File not found: ${path}`);
      return ok(JSON.stringify({ success: true, path }));
    case "list_directory": {
      const dir = path === "" || path === "/" ? "" : `${path}/`;
      const dirs = new Set<string>();
      const files: string[] = [];
      for (const key of vault.keys()) {
        if (!key.startsWith(dir)) continue;
        const [head = "", ...rest] = key.slice(dir.length).split("/");
        if (rest.length) dirs.add(head);
        else files.push(head);
      }
      if (dir && !dirs.size && !files.length)
        return err(`Directory not found: ${path}`);
      return ok(
        JSON.stringify({ dirs: [...dirs].sort(), files: files.sort() }),
      );
    }
    case "get_notes_info":
      return ok(
        JSON.stringify(
          (args.paths as string[])
            .filter((p) => vault.has(p))
            .map((p) => ({ path: p, modified: modified(vault.get(p) ?? "") })),
        ),
      );
    case "read_multiple_notes": {
      const paths = args.paths as string[];
      if (paths.length > 10)
        return err("Maximum 10 files per batch read request");
      return ok(
        JSON.stringify({
          ok: paths
            .filter((p) => vault.has(p))
            .map((p) => ({
              path: p,
              frontmatter: frontmatterOf(vault.get(p) ?? ""),
            })),
          err: paths.filter((p) => !vault.has(p)).map((p) => ({ path: p })),
        }),
      );
    }
    case "search_notes": {
      const needle = String(args.query).toLowerCase();
      const prefix = String(args.pathPrefix ?? "");
      const hits = [...vault.entries()]
        .filter(
          ([p, text]) =>
            p.startsWith(prefix) &&
            (p.toLowerCase().includes(needle) ||
              text.toLowerCase().includes(needle)),
        )
        .slice(0, Number(args.limit ?? 5))
        .map(([p, text]) => ({
          p,
          ex: text
            .split("\n")
            .find((line) => line.toLowerCase().includes(needle))
            ?.trim(),
        }));
      return ok(JSON.stringify(hits));
    }
    default:
      return err(`Unknown tool: ${tool}`);
  }
}

const TOOLS = [
  "read_note_lines",
  "write_note",
  "patch_note",
  "write_binary",
  "delete_note",
  "list_directory",
  "get_notes_info",
  "read_multiple_notes",
  "search_notes",
];

const servers: FakeObsidian[] = [];
after(async () => {
  for (const server of servers) await server.close();
});

export async function serve(
  initial: Iterable<[string, string]> = [],
): Promise<FakeObsidian> {
  const vault = new Map<string, string>(initial);
  const seen: FakeObsidian["seen"] = [];
  const gates = new Map<string, Promise<void>>();
  const broken = new Map<string, number>();
  const outage = { status: 0, times: 0 };
  const hidden = new Set<string>();

  const mcp = (auth: string | undefined) => {
    const server = new Server(
      { name: "fake-obsidian", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: TOOLS.filter((name) => !hidden.has(name)).map((name) => ({
        name: `${PREFIX}${name}`,
        inputSchema: { type: "object" as const },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tool = request.params.name.replace(PREFIX, "");
      const args = (request.params.arguments ?? {}) as Args;
      const path = String(args.path ?? "").replace(/^\/+/, "");
      const method = VERBS[tool] ?? tool;
      seen.push({ method, tool, path, auth });
      const key = `${method} ${path}`;
      await gates.get(key);
      const status = broken.get(key);
      if (status !== undefined)
        return status === 404
          ? err(`File not found: ${path}`)
          : err(`nope (${status})`);
      return run(vault, tool, args);
    });
    return server;
  };

  // Stateless: every POST gets its own server and transport, so there is no session
  // to lose and every request is answered on its own.
  const http = createServer(async (req, res) => {
    if (outage.times > 0) {
      outage.times--;
      return void res.writeHead(outage.status).end("gateway down");
    }
    const header = req.headers["x-bf-vk"];
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    const server = mcp(Array.isArray(header) ? header[0] : header);
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const fake: FakeObsidian = {
    url: `http://127.0.0.1:${port}/mcp/default-full`,
    vault,
    seen,
    stall: (key: string) => {
      let release = () => {};
      gates.set(
        key,
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      return () => {
        gates.delete(key);
        release();
      };
    },
    fail: (key: string, status: number) => {
      broken.set(key, status);
      return () => void broken.delete(key);
    },
    down: (status: number, times = 1) => {
      outage.status = status;
      outage.times = times;
    },
    hidden,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
  servers.push(fake);
  return fake;
}

export async function client(
  over: Partial<ObsidianConfig> = {},
  initial: Iterable<[string, string]> = [],
) {
  const fake = await serve(initial);
  const obsidian = new ObsidianClient({
    ...testConfig.obsidian,
    url: fake.url,
    key: "hunter2",
    ...over,
  });
  return { obsidian, fake };
}
