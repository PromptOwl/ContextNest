/**
 * `context_search` keeps its index between calls — PO-1985.
 *
 * Every search used to read and parse the whole vault and build a new
 * full-text index (seconds on a few thousand notes). An index that is kept is
 * only right while it says what a fresh build would, so this suite has two
 * halves:
 *
 *  - the work: a search with nothing changed opens no note and indexes no
 *    note. Work is COUNTED (note reads, notes handed to MiniSearch), never
 *    timed; `pnpm bench:search` is the one place that looks at the clock;
 *  - the truth: after every kind of change, a search on the kept index equals
 *    a search on a copy of the vault in a directory no cache has seen.
 *
 * How an implementation notices a change is its own business. One thing the
 * tests grant it: file times are coarse, so a note written moments ago may be
 * read again to be sure. The counting tests therefore let the vault sit for
 * SETTLE_MS first.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import MiniSearch from "minisearch";
import { NestStorage } from "../storage.js";
import { GraphQueryEngine } from "../graph-query-engine.js";
import { VersionManager } from "../versioning.js";
import { Resolver } from "../resolver.js";
import { createEngineApi, type OperationContext } from "../api/index.js";
import { encryptVault } from "../encryption/migrate.js";
import { MemoryKeyStore, setDefaultVaultKeyStore } from "../encryption/key-store.js";

// ─── Counting and steering file access ───────────────────────────────────────

const io = vi.hoisted(() => ({
  /** Absolute paths of the files read, in order. */
  reads: [] as string[],
  /** Runs after a file's bytes were read, before the reader gets them. */
  afterRead: undefined as ((path: string) => Promise<void> | void) | undefined,
  /** Report file times in whole seconds, as some file systems keep them. */
  wholeSeconds: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const coarse = <T extends object | undefined>(st: T): T => {
    if (!io.wholeSeconds || !st) return st;
    const out = Object.create(st) as Record<string, unknown>;
    const from = st as unknown as Record<string, number | bigint>;
    for (const t of ["mtime", "ctime"]) {
      const ms = from[`${t}Ms`];
      const seconds = Math.floor(Number(ms) / 1000);
      const set = (key: string, value: unknown) =>
        Object.defineProperty(out, key, { value, enumerable: true, configurable: true });
      set(`${t}Ms`, typeof ms === "bigint" ? BigInt(seconds) * 1000n : seconds * 1000);
      set(t, new Date(seconds * 1000));
      if (`${t}Ns` in st) set(`${t}Ns`, BigInt(seconds) * 1_000_000_000n);
    }
    return out as T;
  };
  const mocked = {
    ...real,
    readFile: (async (path: unknown, ...rest: unknown[]) => {
      const data = await (real.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
      if (typeof path === "string") {
        io.reads.push(path);
        await io.afterRead?.(path);
      }
      return data;
    }) as typeof real.readFile,
    open: (async (path: unknown, ...rest: unknown[]) => {
      if (typeof path === "string") io.reads.push(path);
      return (real.open as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof real.open,
    stat: (async (...a: Parameters<typeof real.stat>) => coarse(await real.stat(...a))) as typeof real.stat,
    lstat: (async (...a: Parameters<typeof real.lstat>) => coarse(await real.lstat(...a))) as typeof real.lstat,
  };
  return { ...mocked, default: mocked };
});

/** Notes handed to a full-text index. Every way in ends in `add`. */
let indexed = 0;
const realAdd = MiniSearch.prototype.add;

/** What a piece of work cost: note reads, and notes put into an index. */
async function costOf(work: () => Promise<unknown>): Promise<{ noteReads: number; notesIndexed: number }> {
  io.reads.length = 0;
  indexed = 0;
  await work();
  return { noteReads: io.reads.filter((p) => p.endsWith(".md")).length, notesIndexed: indexed };
}
const NOTHING = { noteReads: 0, notesIndexed: 0 };

// ─── Vaults ──────────────────────────────────────────────────────────────────

const api = createEngineApi();
const dirs: string[] = [];

/** Longer than the coarsest file times in use (2 s), so no write looks recent. */
const SETTLE_MS = 3_000;
const settle = () => new Promise((r) => setTimeout(r, SETTLE_MS));

interface Note {
  title: string;
  body: string;
  tags?: string[];
  status?: string;
  description?: string;
}

const text = (n: Note) =>
  `---\ntitle: ${n.title}\ntype: document\nstatus: ${n.status ?? "published"}\n` +
  (n.description ? `description: ${n.description}\n` : "") +
  (n.tags ? `tags:\n${n.tags.map((t) => `  - "#${t}"`).join("\n")}\n` : "") +
  `---\n\n${n.body}\n`;

const fileOf = (dir: string, id: string) => join(dir, ...id.split("/")) + ".md";

async function put(dir: string, id: string, note: Note | string): Promise<void> {
  const file = fileOf(dir, id);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof note === "string" ? note : text(note), "utf-8");
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ctxnest-search-cache-"));
  dirs.push(dir);
  return dir;
}

/** "lantern" is in most notes; "compass" and "harbor" tell them apart. */
const BASE: Record<string, Note> = {
  "nodes/alpha": { title: "Alpha", body: "The lantern room. A compass hangs by the door.", tags: ["light"] },
  "nodes/bravo": { title: "Bravo", body: "Lantern lantern lantern.", tags: ["light", "spare"] },
  "nodes/charlie": { title: "Charlie", body: "Harbor notes with one lantern among many other words entirely." },
  "nodes/deep/delta": { title: "Delta", body: "Harbor and compass.", description: "Where the lantern oil is kept" },
  "nodes/deep/echo": { title: "Echo", body: "Unfinished lantern sketch.", status: "draft" },
  "nodes/deep/foxtrot": { title: "Foxtrot", body: "Retired lantern plan.", status: "rejected" },
  "sources/golf": { title: "Golf", body: "Compass, compass, harbor, lantern." },
};
const QUERIES = ["lantern", "compass", "harbor lantern", "light", "sextant", "Alpha"];

async function baseVault(): Promise<string> {
  const dir = await tempDir();
  for (const [id, note] of Object.entries(BASE)) await put(dir, id, note);
  return dir;
}

/** A storage lives as long as its server; the query engine is new per call. */
function context(storage: NestStorage): OperationContext {
  return {
    storage,
    query: new GraphQueryEngine(storage),
    versions: new VersionManager(storage),
    actor: "tester@example.com",
  };
}

interface Found {
  results: Array<{ id: string; title: string; status: string; tags?: string[]; score: number; scores: { lexical: number } }>;
  count: number;
  total: number;
  mode: string;
}

/** Ten digits: the same sum added up in another order may differ in the last. */
const digits = (n: number) => Number(n.toPrecision(10));

async function search(storage: NestStorage, query: string): Promise<Found> {
  const out = (await api.run("context_search", { query }, context(storage))) as Found;
  return {
    ...out,
    results: out.results.map((r) => ({ ...r, score: digits(r.score), scores: { lexical: digits(r.scores.lexical) } })),
  };
}
const ids = (found: Found) => found.results.map((r) => r.id);

/** What a server that has never seen this vault answers. */
async function fresh(dir: string, queries: string[]): Promise<Found[]> {
  const copy = await tempDir();
  await cp(dir, copy, { recursive: true });
  const storage = new NestStorage(copy);
  const out: Found[] = [];
  for (const q of queries) out.push(await search(storage, q));
  return out;
}

/** The first search after a change is the one that must already be right. */
async function expectAsFresh(storage: NestStorage, queries = QUERIES): Promise<void> {
  const kept: Found[] = [];
  for (const q of queries) kept.push(await search(storage, q));
  expect(kept).toEqual(await fresh(storage.root, queries));
}

beforeEach(() => {
  io.reads.length = 0;
  io.afterRead = undefined;
  io.wholeSeconds = false;
  MiniSearch.prototype.add = function (this: MiniSearch, doc: unknown) {
    indexed++;
    return realAdd.call(this, doc as never);
  };
});
afterEach(() => {
  io.afterRead = undefined;
  io.wholeSeconds = false;
  MiniSearch.prototype.add = realAdd;
});
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

// ─── The work ────────────────────────────────────────────────────────────────

const PUBLISHED = Object.values(BASE).filter((n) => !n.status).length;

describe("context_search does not rebuild what has not changed", () => {
  it("a second search reads and indexes no note, whatever it asks", async () => {
    const storage = new NestStorage(await baseVault());
    await settle();
    await search(storage, "lantern");

    for (const q of ["lantern", ...QUERIES]) {
      expect(await costOf(() => search(storage, q)), `search "${q}"`).toEqual(NOTHING);
    }
  });

  it("a cold server builds the index once", async () => {
    const storage = new NestStorage(await baseVault());
    await settle();
    const cost = await costOf(async () => {
      for (const q of QUERIES) await search(storage, q);
    });
    expect(cost).toEqual({ noteReads: Object.keys(BASE).length, notesIndexed: PUBLISHED });
  });

  it("searches that reach a cold server together share one build", async () => {
    const storage = new NestStorage(await baseVault());
    await settle();
    let found: Found[] = [];
    const cost = await costOf(async () => {
      found = await Promise.all(QUERIES.map((q) => search(storage, q)));
    });
    expect(cost).toEqual({ noteReads: Object.keys(BASE).length, notesIndexed: PUBLISHED });
    expect(found).toEqual(await fresh(storage.root, QUERIES));
  });

  it("after a change has been picked up, searches are free again", async () => {
    const storage = new NestStorage(await baseVault());
    await search(storage, "lantern");
    await put(storage.root, "nodes/hotel", { title: "Hotel", body: "A sextant." });
    expect(ids(await search(storage, "sextant"))).toEqual(["nodes/hotel"]);
    await settle();
    await search(storage, "sextant");

    expect(await costOf(() => search(storage, "sextant"))).toEqual(NOTHING);
    await expectAsFresh(storage);
  });

  it("two vaults in one process each keep their own", async () => {
    const one = new NestStorage(await baseVault());
    const two = new NestStorage(await baseVault());
    // Same ids, other words: an index shared by id or by shape would show here.
    await put(two.root, "nodes/alpha", { title: "Alpha", body: "A sextant, and nothing else." });
    await settle();
    expect(ids(await search(one, "sextant"))).toEqual([]);
    expect(ids(await search(two, "sextant"))).toEqual(["nodes/alpha"]);

    const cost = await costOf(async () => {
      for (let i = 0; i < 3; i++) {
        expect(ids(await search(one, "sextant"))).toEqual([]);
        expect(ids(await search(two, "sextant"))).toEqual(["nodes/alpha"]);
      }
    });
    expect(cost).toEqual(NOTHING);

    await put(one.root, "nodes/bravo", { title: "Bravo", body: "sextant" });
    expect(ids(await search(one, "sextant"))).toEqual(["nodes/bravo"]);
    expect(ids(await search(two, "sextant"))).toEqual(["nodes/alpha"]);
  });
});

// ─── The truth, after a change ───────────────────────────────────────────────

interface Change {
  /** Turns the base vault into the one the server has already searched. */
  before?: (dir: string) => Promise<void>;
  /** `run` goes through the server's own storage; `dir` is anyone's disk. */
  change: (dir: string, run: (op: string, input: object) => Promise<unknown>) => Promise<unknown>;
  /** A search whose answer the change moves, so a stale index cannot pass. */
  query: string;
  from: string[];
  to: string[];
}

const OLD = new Date("2026-01-01T00:00:00Z");
const edit = async (dir: string, id: string, from: string, to: string) => {
  const file = fileOf(dir, id);
  const raw = await readFile(file, "utf-8");
  if (!raw.includes(from)) throw new Error(`${id} does not contain ${from}`);
  await writeFile(file, raw.replace(from, to), "utf-8");
};
/** As git, sync tools and most editors write: a new file moved over the old. */
const replaceFile = async (dir: string, id: string, note: Note, at?: Date) => {
  const file = fileOf(dir, id);
  await writeFile(`${file}.tmp`, text(note), "utf-8");
  if (at) await utimes(`${file}.tmp`, at, at);
  await rename(`${file}.tmp`, file);
};

const CHANGES: Record<string, Change> = {
  // Through the server.
  "a note created": {
    change: (_d, run) => run("context_create", { id: "nodes/new", title: "New", content: "sextant" }),
    query: "sextant", from: [], to: ["nodes/new"],
  },
  "a note updated": {
    change: (_d, run) => run("context_update", { id: "nodes/alpha", content: "sextant" }),
    query: "sextant", from: [], to: ["nodes/alpha"],
  },
  "a note retitled": {
    change: (_d, run) => run("context_update", { id: "nodes/alpha", title: "Sextant" }),
    query: "sextant", from: [], to: ["nodes/alpha"],
  },
  "a draft published": {
    change: (_d, run) => run("context_publish", { id: "nodes/deep/echo" }),
    query: "sketch", from: [], to: ["nodes/deep/echo"],
  },
  "a note taken back to draft": {
    change: (_d, run) => run("context_update", { id: "nodes/alpha", status: "draft" }),
    query: "door", from: ["nodes/alpha"], to: [],
  },
  "a note archived": {
    change: (_d, run) => run("context_archive", { id: "nodes/alpha" }),
    query: "door", from: ["nodes/alpha"], to: [],
  },
  "a note archived, then unarchived and published": {
    change: async (_d, run) => {
      await run("context_archive", { id: "nodes/alpha" });
      await run("context_unarchive", { id: "nodes/alpha" });
      await run("context_publish", { id: "nodes/alpha" });
      await run("context_archive", { id: "nodes/bravo" });
    },
    query: "light", from: ["nodes/alpha", "nodes/bravo"], to: ["nodes/alpha"],
  },
  "a note moved": {
    change: (_d, run) => run("context_move", { id: "nodes/alpha", folder: "deep" }),
    query: "door", from: ["nodes/alpha"], to: ["nodes/deep/alpha"],
  },
  "a note deleted": {
    change: (_d, run) => run("context_delete", { id: "nodes/alpha" }),
    query: "door", from: ["nodes/alpha"], to: [],
  },
  "a note forgotten": {
    change: (_d, run) => run("context_forget", { id: "nodes/alpha", reason_code: "user_request" }),
    query: "door", from: ["nodes/alpha"], to: [],
  },

  // By another process on the same vault.
  "another process's update": {
    change: (dir) => {
      const theirs = context(new NestStorage(dir));
      return api.run("context_update", { id: "nodes/alpha", content: "sextant" }, theirs);
    },
    query: "sextant", from: [], to: ["nodes/alpha"],
  },

  // On disk, past the engine.
  "a file added": {
    change: (dir) => put(dir, "nodes/new/place/india", { title: "India", body: "sextant" }),
    query: "sextant", from: [], to: ["nodes/new/place/india"],
  },
  "a file edited in place": {
    change: (dir) => edit(dir, "nodes/alpha", "door", "sextant beside the window"),
    query: "sextant", from: [], to: ["nodes/alpha"],
  },
  "a file edited to the same size": {
    change: (dir) => edit(dir, "nodes/alpha", "compass", "sextant"),
    query: "sextant", from: [], to: ["nodes/alpha"],
  },
  "a file edited to the same size, its old modified time put back": {
    before: (dir) => utimes(fileOf(dir, "nodes/alpha"), OLD, OLD),
    change: async (dir) => {
      await edit(dir, "nodes/alpha", "compass", "sextant");
      await utimes(fileOf(dir, "nodes/alpha"), OLD, OLD);
    },
    query: "sextant", from: [], to: ["nodes/alpha"],
  },
  "a file replaced by one of the same size and modified time": {
    before: (dir) => utimes(fileOf(dir, "nodes/alpha"), OLD, OLD),
    change: (dir) => {
      const { body, ...rest } = BASE["nodes/alpha"];
      return replaceFile(dir, "nodes/alpha", { ...rest, body: body.replace("compass", "sextant") }, OLD);
    },
    query: "sextant", from: [], to: ["nodes/alpha"],
  },
  "two files swapped, size and modified time alike": {
    before: async (dir) => {
      await put(dir, "nodes/one", { title: "Juliet", body: "sextant" });
      await put(dir, "nodes/two", { title: "Romeoo", body: "octants" });
      for (const id of ["nodes/one", "nodes/two"]) await utimes(fileOf(dir, id), OLD, OLD);
    },
    change: async (dir) => {
      const [one, two] = [fileOf(dir, "nodes/one"), fileOf(dir, "nodes/two")];
      await rename(one, `${one}.tmp`);
      await rename(two, one);
      await rename(`${one}.tmp`, two);
    },
    query: "sextant", from: ["nodes/one"], to: ["nodes/two"],
  },
  "a file renamed": {
    change: (dir) => rename(fileOf(dir, "nodes/alpha"), fileOf(dir, "nodes/zulu")),
    query: "door", from: ["nodes/alpha"], to: ["nodes/zulu"],
  },
  "a folder renamed": {
    change: (dir) => rename(join(dir, "nodes", "deep"), join(dir, "nodes", "shallow")),
    query: "oil", from: ["nodes/deep/delta"], to: ["nodes/shallow/delta"],
  },
  "a file moved out of sight, into a dot folder": {
    change: async (dir) => {
      await mkdir(join(dir, "nodes", ".trash"));
      await rename(fileOf(dir, "nodes/alpha"), fileOf(dir, "nodes/.trash/alpha"));
    },
    query: "door", from: ["nodes/alpha"], to: [],
  },
  "a file deleted": {
    change: (dir) => rm(fileOf(dir, "nodes/alpha")),
    query: "door", from: ["nodes/alpha"], to: [],
  },
  "one file deleted and another added": {
    change: async (dir) => {
      await rm(fileOf(dir, "nodes/alpha"));
      await put(dir, "nodes/alpine", BASE["nodes/alpha"]);
    },
    query: "door", from: ["nodes/alpha"], to: ["nodes/alpine"],
  },
  "a branch checked out: files replaced, added and removed at once": {
    change: async (dir) => {
      await replaceFile(dir, "nodes/bravo", { title: "Bravo", body: "sextant" });
      await rm(fileOf(dir, "nodes/alpha"));
      await rm(join(dir, "nodes", "deep"), { recursive: true });
      await put(dir, "nodes/kilo", { title: "Kilo", body: "sextant sextant and other words" });
    },
    query: "sextant", from: [], to: ["nodes/bravo", "nodes/kilo"],
  },
  "every note deleted": {
    change: async (dir) => {
      await rm(join(dir, "nodes"), { recursive: true });
      await rm(join(dir, "sources"), { recursive: true });
      await mkdir(join(dir, "nodes"));
    },
    query: "door", from: ["nodes/alpha"], to: [],
  },
  "a status edited from published to rejected": {
    change: (dir) => edit(dir, "nodes/alpha", "status: published", "status: rejected"),
    query: "door", from: ["nodes/alpha"], to: [],
  },
  "a status edited from draft to published": {
    change: (dir) => edit(dir, "nodes/deep/echo", "status: draft", "status: published"),
    query: "sketch", from: [], to: ["nodes/deep/echo"],
  },
  "a note whose frontmatter breaks": {
    change: (dir) => edit(dir, "nodes/alpha", "title: Alpha", "title: [Alpha"),
    query: "door", from: ["nodes/alpha"], to: [],
  },
  "a note whose broken frontmatter is repaired": {
    before: (dir) => edit(dir, "nodes/alpha", "title: Alpha", "title: [Alpha"),
    change: (dir) => edit(dir, "nodes/alpha", "title: [Alpha", "title: Alpha"),
    query: "door", from: [], to: ["nodes/alpha"],
  },
};

describe("context_search answers as a fresh build would after", () => {
  // Built and searched up front, after ONE wait: a change must also be seen
  // in files that had long been still, not only in ones recent enough to be
  // looked at again anyway.
  const vaults = new Map<string, NestStorage>();
  beforeAll(async () => {
    for (const [name, c] of Object.entries(CHANGES)) {
      const dir = await baseVault();
      await c.before?.(dir);
      vaults.set(name, new NestStorage(dir));
    }
    await settle();
    for (const storage of vaults.values()) for (const q of QUERIES) await search(storage, q);
  }, 120_000);

  it.each(Object.entries(CHANGES))("%s", async (name, { change, query, from, to }) => {
    const storage = vaults.get(name)!;
    expect(ids(await search(storage, query)).sort()).toEqual(from);

    await change(storage.root, (op, input) => api.run(op, input, context(storage)));

    expect(ids(await search(storage, query)).sort()).toEqual(to);
    await expectAsFresh(storage, [...QUERIES, query]);
  });

  it("a vault that gains a nodes/ folder, which decides what counts as a note", async () => {
    const dir = await tempDir();
    // At the root of a structured vault, a file that names nothing but a
    // status is scaffolding; in a plain folder of notes it is a note.
    await put(dir, "loose", "---\nstatus: published\n---\n\nOne sextant.\n");
    await put(dir, "papers/lima", { title: "Lima", body: "sextant" });
    const storage = new NestStorage(dir);
    await settle();
    expect(ids(await search(storage, "sextant")).sort()).toEqual(["loose", "papers/lima"]);

    // Neither file changes, and both stop being notes.
    await put(dir, "nodes/mike", { title: "Mike", body: "sextant" });
    expect(ids(await search(storage, "sextant"))).toEqual(["nodes/mike"]);
    await expectAsFresh(storage, ["sextant", "one"]);
  });

  it("many changes in a row, each searched at once", async () => {
    const storage = new NestStorage(await baseVault());
    await search(storage, "lantern");
    for (let i = 0; i < 12; i++) {
      const id = Object.keys(BASE)[i % 3];
      if (i % 4 === 3) await rm(fileOf(storage.root, id));
      else await put(storage.root, id, { ...BASE[id], body: `${BASE[id].body} sextant${" lantern".repeat(i)}` });
      await expectAsFresh(storage);
    }
  });
});

describe("two changes a file's times cannot tell apart", () => {
  // Same length, written in place: only the bytes differ.
  const WORDS = ["sextant", "octants", "compass", "sounder", "anchors", "rudders"];
  const note = (word: string) => ({ title: "Alpha", body: `Take the ${word}.` });

  it.each([
    ["the file system's own times", false],
    ["times kept in whole seconds", true],
  ])("each search sees the last write — %s", async (_name, wholeSeconds) => {
    io.wholeSeconds = wholeSeconds;
    const dir = await tempDir();
    await put(dir, "nodes/alpha", note("lantern"));
    const storage = new NestStorage(dir);
    expect(ids(await search(storage, "lantern"))).toEqual(["nodes/alpha"]);

    let last = "lantern";
    for (const word of WORDS) {
      await put(dir, "nodes/alpha", note(word));
      expect(ids(await search(storage, word)), `"${word}" was just written`).toEqual(["nodes/alpha"]);
      expect(ids(await search(storage, last)), `"${last}" is gone`).toEqual([]);
      last = word;
    }
  });
});

describe("a change while the index is being built", () => {
  const isNote = (storage: NestStorage, path: string, id: string) =>
    relative(storage.root, path).split(sep).join("/") === `${id}.md`;

  it("a note changed after the build had read it is found by the next search", async () => {
    const storage = new NestStorage(await baseVault());
    let done = false;
    io.afterRead = async (path) => {
      if (done || !isNote(storage, path, "nodes/alpha")) return;
      done = true;
      await edit(storage.root, "nodes/alpha", "compass", "sextant");
    };
    await search(storage, "lantern");
    expect(done).toBe(true);
    expect(ids(await search(storage, "sextant"))).toEqual(["nodes/alpha"]);
    await expectAsFresh(storage);
  });

  it("a note added after the build had listed the vault is found by the next search", async () => {
    const storage = new NestStorage(await baseVault());
    let done = false;
    io.afterRead = async (path) => {
      if (done || !isNote(storage, path, "nodes/alpha")) return;
      done = true;
      await put(storage.root, "nodes/new", { title: "New", body: "sextant" });
    };
    await search(storage, "lantern");
    expect(done).toBe(true);
    expect(ids(await search(storage, "sextant"))).toEqual(["nodes/new"]);
    await expectAsFresh(storage);
  });

  it("a search made after the change does not settle for the build that began before it", async () => {
    const storage = new NestStorage(await baseVault());
    let read!: () => void;
    let release!: () => void;
    const alphaRead = new Promise<void>((r) => (read = r));
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    io.afterRead = async (path) => {
      if (held || !isNote(storage, path, "nodes/alpha")) return;
      held = true;
      read();
      await gate;
    };
    const first = search(storage, "lantern");
    await alphaRead; // the build holds the old text
    await edit(storage.root, "nodes/alpha", "compass", "sextant");
    const second = search(storage, "sextant");
    // Time for the second search to come upon the running build. Too little
    // could only let a wrong index pass, never fail a right one.
    await new Promise((r) => setTimeout(r, 250));
    release();
    const [, found] = await Promise.all([first, second]);
    expect(ids(found)).toEqual(["nodes/alpha"]);
  });

  it("a build that failed is not kept", async () => {
    const storage = new NestStorage(await baseVault());
    let failed = false;
    io.afterRead = (path) => {
      if (failed || !isNote(storage, path, "nodes/charlie")) return;
      failed = true;
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    };
    await expect(search(storage, "lantern")).rejects.toThrow("EIO");
    await expectAsFresh(storage);
  });
});

describe("what else decides a search's answer", () => {
  it("search settings are read on every call", async () => {
    const storage = new NestStorage(await baseVault());
    await storage.init("settings");
    const config = join(storage.root, ".context", "config.yaml");
    const plain = await readFile(config, "utf-8");
    await settle();
    await search(storage, "harbor lantern");
    const orders = new Set<string>();
    for (const block of [
      "",
      "search:\n  field_boosts:\n    description: 40\n",
      "search:\n  coordination: true\n",
      "search:\n  full_match_first: false\n  field_boosts:\n    body: 9\n    title: 0.1\n",
      "",
    ]) {
      await writeFile(config, `${plain}\n${block}`, "utf-8");
      await expectAsFresh(storage);
      orders.add(JSON.stringify((await search(storage, "harbor lantern")).results.map((r) => [r.id, r.score])));
    }
    expect(orders.size, "each setting changes the answer").toBe(4);
  });

  it("a caller changing its results does not change the next search", async () => {
    const storage = new NestStorage(await baseVault());
    await settle();
    const before = structuredClone(await search(storage, "light"));
    const mine = (await api.run("context_search", { query: "light" }, context(storage))) as Found;
    expect(mine.count).toBe(2);
    for (const r of mine.results) {
      r.title = "Changed";
      r.tags!.length = 0;
      r.tags!.push("#mine");
    }
    expect(await search(storage, "light")).toEqual(before);
  });

  it("a sealed vault that loses its encryption config stops answering", async () => {
    setDefaultVaultKeyStore(new MemoryKeyStore());
    try {
      const storage = new NestStorage(await baseVault());
      await storage.init("sealed");
      await encryptVault(storage, { scrypt: { N: 2 ** 10, r: 8, p: 1 } });
      const server = new NestStorage(storage.root);
      await settle();
      expect(ids(await search(server, "door"))).toEqual(["nodes/alpha"]);

      // The notes stay as they are; what opened them is gone. The engine looks
      // at the config once a second.
      await rm(join(storage.root, ".context", "encryption.yaml"));
      await settle();
      await expect(search(server, "door")).rejects.toMatchObject({ code: "VAULT_LOCKED" });
    } finally {
      setDefaultVaultKeyStore(null);
    }
  });

  it("context_query's search selector sees changes too", async () => {
    const storage = new NestStorage(await baseVault());
    await storage.regenerateIndex();
    const find = async () => {
      const input = { query: "contextnest://search/sextant", hops: 0 };
      const out = (await api.run("context_query", input, context(storage))) as { documents: Array<{ id: string }> };
      return out.documents.map((d) => d.id);
    };
    await search(storage, "sextant");
    expect(await find()).toEqual([]);
    await edit(storage.root, "nodes/alpha", "compass", "sextant");
    expect(await find()).toEqual(["nodes/alpha"]);
    await edit(storage.root, "nodes/alpha", "status: published", "status: draft");
    expect(await find()).toEqual([]);
  });
});

// ─── The ranking ─────────────────────────────────────────────────────────────

/** Sixty-four notes from a fixed recipe, with ties, drafts and retired notes. */
async function rankedVault(): Promise<string> {
  const words = ("anchor buoy compass deck engine ferry galley harbor island jetty keel lantern mast " +
    "navigate ocean pilot quay rudder sail tide").split(" ");
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const dir = await tempDir();
  for (let i = 0; i < 64; i++) {
    const pick = () => words[Math.floor((next(1000) * next(1000)) / 1_000_000 * words.length)];
    const body = Array.from({ length: 4 + next(60) }, pick).join(" ");
    await put(dir, `nodes/area-${i % 5}/note-${String(i).padStart(2, "0")}`, {
      title: i % 8 === 0 ? `The ${pick()} and the ${pick()}` : `Note ${i}`,
      // Every sixteenth body is the same, so equal scores have an order to keep.
      body: i % 16 === 5 ? "The lantern on the quay." : `Of the ${body}.`,
      tags: i % 3 === 0 ? [pick(), "logbook"] : undefined,
      description: i % 4 === 0 ? `About ${pick()} ${pick()}` : undefined,
      status: i % 11 === 10 ? "draft" : i % 13 === 12 ? "rejected" : undefined,
    });
  }
  return dir;
}

const RANKED_QUERIES = [
  "lantern",
  "lanterns navigating",
  "the quay",
  "what is the tide at the harbor",
  "rudder sail tide ocean",
  "#logbook",
  "logbook compass",
  "Note 22",
  "mast",
  "no such word",
];

describe("ranking stays what it was", () => {
  const compact = (f: Found) => ({ count: f.count, top: f.results.slice(0, 12).map((r) => `${r.id} ${r.score.toFixed(6)}`) });
  const all = async (storage: NestStorage) => {
    const out: Record<string, unknown> = {};
    for (const q of RANKED_QUERIES) out[q] = compact(await search(storage, q));
    return out;
  };

  // The snapshot was recorded with the engine of contextnest-mcp-server
  // 2.16.1. It changes only when ranking is meant to change.
  it("a kept index gives 2.16.1's results, order and scores", async () => {
    const storage = new NestStorage(await rankedVault());
    const cold = await all(storage);
    expect(cold).toMatchSnapshot();
    expect(await all(storage)).toEqual(cold);
  });

  it("an index that has been through many changes ranks like a new one", async () => {
    const storage = new NestStorage(await rankedVault());
    const cold = await all(storage);
    const kept = new Map<string, string>();
    for (const n of [5, 21, 2, 37, 40]) {
      const id = `nodes/area-${n % 5}/note-${String(n).padStart(2, "0")}`;
      kept.set(id, await readFile(fileOf(storage.root, id), "utf-8"));
      await put(storage.root, id, { title: "Lantern", body: "lantern quay tide ".repeat(n), tags: ["logbook"] });
      await expectAsFresh(storage, RANKED_QUERIES);
    }
    for (const id of kept.keys()) await rm(fileOf(storage.root, id));
    await expectAsFresh(storage, RANKED_QUERIES);
    for (const [id, raw] of kept) await put(storage.root, id, raw);
    expect(await all(storage)).toEqual(cold);
  });
});

// ─── Memory ──────────────────────────────────────────────────────────────────

describe("a kept index does not pile up", () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const heap = async () => {
    for (let i = 0; i < 3; i++) {
      gc();
      await new Promise((r) => setImmediate(r));
    }
    return process.memoryUsage().heapUsed;
  };

  const NOTES = 300;
  async function wordyVault(): Promise<string> {
    const dir = await tempDir();
    await mkdir(join(dir, "nodes"));
    for (let i = 0; i < NOTES; i++) {
      const body = Array.from({ length: 200 }, (_, w) => `w${(i * 31 + w * 17) % 4000}`).join(" ");
      await writeFile(join(dir, "nodes", `n${i}.md`), text({ title: `N ${i}`, body }), "utf-8");
    }
    return dir;
  }
  /** What one index with its notes weighs: the unit the limits are in. */
  async function oneIndex(dir: string): Promise<number> {
    const before = await heap();
    const kept = new Resolver({ documents: await new NestStorage(dir).discoverDocuments() });
    const after = await heap();
    expect(kept.search("w17").length).toBeGreaterThan(0);
    return after - before;
  }

  it("changes and other settings replace the index, they do not add one", async () => {
    const dir = await wordyVault();
    const unit = await oneIndex(dir);
    const storage = new NestStorage(dir);
    await storage.init("memory");
    const config = join(dir, ".context", "config.yaml");
    const plain = await readFile(config, "utf-8");
    await search(storage, "w17");
    const before = await heap();
    for (let i = 0; i < 12; i++) {
      await put(dir, "nodes/n0", { title: "N 0", body: `sextant ${i}` });
      await writeFile(config, `${plain}\nsearch:\n  field_boosts:\n    body: ${i + 2}\n`, "utf-8");
      expect((await search(storage, "sextant")).count).toBe(1);
    }
    expect((await heap()) - before).toBeLessThan(3 * unit);
  });

  it("a vault nobody holds any more takes its index with it", async () => {
    const vaults: string[] = [];
    for (let i = 0; i < 10; i++) vaults.push(await wordyVault());
    const unit = await oneIndex(vaults[0]);
    const before = await heap();
    for (const dir of vaults) expect((await search(new NestStorage(dir), "w17")).count).toBeGreaterThan(0);
    expect((await heap()) - before).toBeLessThan(4 * unit);
  });
});

it("the whole-second file times the tests use are in effect", async () => {
  const dir = await tempDir();
  await put(dir, "nodes/a", { title: "A", body: "a" });
  io.wholeSeconds = true;
  const plain = await stat(fileOf(dir, "nodes/a"));
  const big = await stat(fileOf(dir, "nodes/a"), { bigint: true });
  expect([plain.mtimeMs % 1000, plain.ctimeMs % 1000]).toEqual([0, 0]);
  expect([big.mtimeNs % 1_000_000_000n, big.ctimeNs % 1_000_000_000n]).toEqual([0n, 0n]);
  expect(plain.isFile()).toBe(true);
});
