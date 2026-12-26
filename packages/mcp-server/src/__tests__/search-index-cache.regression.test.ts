/**
 * [regression] The built server keeps its search index between calls — PO-1985.
 *
 * Drives dist/index.js over stdio, one server process for many searches, as a
 * client does. Work is counted, never timed: a preload logs each note the
 * server opens. What a kept index must get right is covered change by change
 * in the engine's search-index-cache.test.ts; here it is every MCP tool that
 * writes, and the two writers a server cannot hear: the `ctx` CLI and an
 * editor.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { NestStorage } from "@promptowl/contextnest-engine";

const SERVER_ENTRY = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL("../../../cli/dist/index.js", import.meta.url));
const COUNTER = new URL("./fixtures/count-note-reads.mjs", import.meta.url).href;

/** File times are coarse: a note written moments ago may be read again. */
const settle = () => new Promise((r) => setTimeout(r, 3_000));

const NOTES = 40;
const dirs: string[] = [];
const clients: Client[] = [];

/** The environment without any vault of the developer's own. */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
  delete env.CONTEXTNEST_VAULT;
  delete env.CTX_NEST_HOME;
  return { ...env, ...extra };
}

async function tempDir(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `ctx-mcp-search-${name}-`));
  dirs.push(dir);
  return dir;
}

async function vault(): Promise<string> {
  const dir = await tempDir("vault");
  await new NestStorage(dir).init("search-regression");
  await mkdir(join(dir, "nodes"), { recursive: true });
  for (let i = 0; i < NOTES; i++) {
    await writeFile(
      join(dir, "nodes", `note-${i}.md`),
      `---\ntitle: Note ${i}\ntype: document\nstatus: published\n---\n\nThe lantern of room ${i}.\n`,
      "utf-8",
    );
  }
  return dir;
}

async function connect(vaultPath: string, preload: string[] = [], env: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: "search-regression", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [...preload, SERVER_ENTRY],
      env: cleanEnv({ CONTEXTNEST_VAULT_PATH: vaultPath, ...env }),
    }),
  );
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const res = (await client.callTool({ name, arguments: args })) as {
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  const text = (res.content ?? []).map((c) => c.text ?? "").join("");
  if (res.isError) throw new Error(`${name}: ${text}`);
  return text;
}

async function find(client: Client, query: string): Promise<string[]> {
  const out = JSON.parse(await call(client, "context_search", { query })) as { results: Array<{ id: string }> };
  return out.results.map((r) => r.id).sort();
}

afterAll(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("[regression] context_search work over MCP", () => {
  it("opens every note for the first search and none for the next", async () => {
    const dir = await vault();
    const log = join(await tempDir("log"), "reads.log");
    await writeFile(log, "");
    const reads = async () => (await readFile(log, "utf-8")).split("\n").filter(Boolean).length;
    const client = await connect(dir, ["--import", COUNTER], { CTX_TEST_READ_LOG: log });
    await settle();

    const atStart = await reads();
    expect(await find(client, "lantern")).toHaveLength(NOTES);
    const first = (await reads()) - atStart;
    expect(first, "the first search builds the index, once").toBe(NOTES);

    for (const query of ["lantern", "room", "Note 7", "nothing here", "lantern"]) await find(client, query);
    expect((await reads()) - atStart - first, "notes opened by five more searches").toBe(0);
  });
});

describe("[regression] the next context_search sees every write", () => {
  let dir: string;
  let client: Client;
  beforeAll(async () => {
    dir = await vault();
    client = await connect(dir);
    await settle();
    await find(client, "lantern");
  });

  const steps: Array<[string, () => Promise<unknown>, string, string[]]> = [
    ["context_create", () => call(client, "context_create", { id: "nodes/created", title: "Created", content: "sextant" }),
      "sextant", ["nodes/created"]],
    ["context_update", () => call(client, "context_update", { id: "nodes/created", content: "octant" }),
      "octant", ["nodes/created"]],
    ["the replaced text", async () => {}, "sextant", []],
    ["context_move", () => call(client, "context_move", { id: "nodes/created", folder: "moved" }),
      "octant", ["nodes/moved/created"]],
    ["context_archive", () => call(client, "context_archive", { id: "nodes/moved/created" }), "octant", []],
    ["context_unarchive and context_publish", async () => {
      await call(client, "context_unarchive", { id: "nodes/moved/created" });
      await call(client, "context_publish", { id: "nodes/moved/created" });
    }, "octant", ["nodes/moved/created"]],
    ["context_delete", () => call(client, "context_delete", { id: "nodes/moved/created" }), "octant", []],
    ["context_forget", () => call(client, "context_forget", { id: "nodes/note-1", reason_code: "user_request" }),
      "Note 1", Array.from({ length: NOTES }, (_, i) => `nodes/note-${i}`).filter((id) => id !== "nodes/note-1").sort()],
    ["create_document and publish_document", async () => {
      await call(client, "create_document", { path: "nodes/legacy", title: "Legacy", body: "astrolabe" });
      await call(client, "publish_document", { path: "nodes/legacy" });
    }, "astrolabe", ["nodes/legacy"]],
    ["update_document", () => call(client, "update_document", { path: "nodes/legacy", body: "chronometer" }),
      "astrolabe", []],
    ["delete_document", () => call(client, "delete_document", { path: "nodes/legacy" }), "Legacy", []],
    ["context_review: a held note approved", async () => {
      await call(client, "context_create", { id: "nodes/held", title: "Held", content: "barometer", review: true });
      expect(await find(client, "barometer")).toEqual([]);
      await call(client, "context_review", { action: "approve", id: "nodes/held" });
    }, "barometer", ["nodes/held"]],
    ["the ctx CLI, another process", () =>
      promisify(execFile)(
        process.execPath,
        [CLI_ENTRY, "update", "nodes/note-2", "--body", "A hygrometer.", "--publish", "--yes"],
        { cwd: dir, env: cleanEnv({ CONTEXTNEST_VAULT_PATH: dir }) },
      ),
      "hygrometer", ["nodes/note-2"]],
    ["a file edited by hand", async () => {
      const file = join(dir, "nodes", "note-3.md");
      await writeFile(file, (await readFile(file, "utf-8")).replace("lantern", "sundial"), "utf-8");
    }, "sundial", ["nodes/note-3"]],
    ["the same file unpublished by hand", async () => {
      const file = join(dir, "nodes", "note-3.md");
      await writeFile(file, (await readFile(file, "utf-8")).replace("status: published", "status: draft"), "utf-8");
    }, "sundial", []],
    ["a file renamed by hand", async () => {
      await writeFile(join(dir, "nodes", "note-4.md"), "---\ntitle: Four\nstatus: published\n---\n\nplumbline\n", "utf-8");
      expect(await find(client, "plumbline")).toEqual(["nodes/note-4"]);
      await rename(join(dir, "nodes", "note-4.md"), join(dir, "nodes", "four.md"));
    }, "plumbline", ["nodes/four"]],
  ];

  it.each(steps)("%s", async (_name, write, query, expected) => {
    await write();
    expect(await find(client, query)).toEqual(expected);
  });

  it("and, after all of that, answers as a server started now", async () => {
    const now = await connect(dir);
    for (const query of ["lantern", "room 12", "octant", "barometer", "Note 1"]) {
      expect(await call(client, "context_search", { query })).toBe(await call(now, "context_search", { query }));
    }
  });
});
