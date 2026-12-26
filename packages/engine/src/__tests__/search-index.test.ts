/**
 * When the kept search index is NOT used, and when a build is saved — PO-1985.
 * What it must answer is in search-index-cache.test.ts. A build is counted by
 * the crawl it starts with.
 */
import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { NestStorage } from "../storage.js";
import type { ContextNode } from "../types.js";
import { searchResolver } from "../search-index.js";
import { sha256 } from "../integrity.js";
import { encryptVault } from "../encryption/migrate.js";
import { MemoryKeyStore, setDefaultVaultKeyStore } from "../encryption/key-store.js";

const dirs: string[] = [];
const put = (dir: string, name: string, word: string) =>
  writeFile(join(dir, "nodes", `${name}.md`), `---\ntitle: ${name}\nstatus: published\n---\n\nThe ${word}.\n`);

async function vault(): Promise<NestStorage> {
  const dir = await mkdtemp(join(tmpdir(), "ctxnest-search-index-"));
  dirs.push(dir);
  await mkdir(join(dir, "nodes"));
  await put(dir, "alpha", "lantern");
  const storage = new NestStorage(dir);
  await storage.init("search-index");
  return storage;
}
const find = async (storage: NestStorage, word: string) =>
  (await searchResolver(storage, {})).search(word).map((h) => h.document.id);

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const collect = async () => {
  for (let i = 0; i < 4; i++) {
    gc();
    await new Promise((resolve) => setImmediate(resolve));
  }
};
/** Searches, and says whether that index is still in memory. */
async function watchIndex(storage: NestStorage): Promise<() => Promise<boolean>> {
  const index = new WeakRef(await searchResolver(storage, {}));
  return async () => {
    await collect();
    return index.deref() !== undefined;
  };
}

afterEach(() => {
  setDefaultVaultKeyStore(null);
  vi.useRealTimers();
});
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

describe("the kept search index", () => {
  it("is kept without the notes' text", async () => {
    const [hit] = (await searchResolver(await vault(), {})).search("lantern");
    expect(hit.document).toMatchObject({ id: "nodes/alpha", body: "", rawContent: "" });
  });

  it("is used for a note written a moment ago, once its text is read again", async () => {
    const storage = await vault();
    const builds = vi.spyOn(storage, "discoverDocuments");
    const reads = vi.spyOn(storage, "readDocument");
    await find(storage, "lantern");
    expect(await find(storage, "lantern")).toEqual(["nodes/alpha"]);
    expect(builds).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("does not outlive a note that came and went during the build", async () => {
    const storage = await vault();
    const real = storage.discoverDocuments.bind(storage);
    vi.spyOn(storage, "discoverDocuments").mockImplementationOnce(async (options) => {
      await put(storage.root, "passing", "sextant");
      const docs = await real(options);
      await rm(join(storage.root, "nodes", "passing.md"));
      return docs;
    });
    await find(storage, "sextant");
    expect(await find(storage, "sextant")).toEqual([]);
  });

  it("is never kept for an encrypted vault", async () => {
    setDefaultVaultKeyStore(new MemoryKeyStore());
    const writer = await vault();
    await encryptVault(writer, { scrypt: { N: 2 ** 10, r: 8, p: 1 } });
    const storage = new NestStorage(writer.root);
    const builds = vi.spyOn(storage, "discoverDocuments");
    for (let i = 0; i < 3; i++) expect(await find(storage, "lantern")).toEqual(["nodes/alpha"]);
    expect(builds).toHaveBeenCalledTimes(3);
  });

  it("is not kept when the vault turns out encrypted after the build", async () => {
    const storage = await vault();
    const builds = vi.spyOn(storage, "discoverDocuments");
    vi.spyOn(storage, "isEncrypted").mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(false);
    await find(storage, "lantern");
    await find(storage, "lantern");
    expect(builds).toHaveBeenCalledTimes(2);
  });

  it("is not kept when a host's own crawl gives no stamps", async () => {
    const base = await vault();
    let word = "lantern";
    class Host extends NestStorage {
      async discoverDocuments(): Promise<ContextNode[]> {
        return [await this.readDocumentText("topic/one", `---\ntitle: One\nstatus: published\n---\n\nThe ${word}.\n`)];
      }
    }
    await rm(join(base.root, "nodes", "alpha.md")); // no file of its own to stamp
    const storage = new Host(base.root);
    expect(await find(storage, "lantern")).toEqual(["topic/one"]);
    word = "sextant";
    expect(await find(storage, "sextant")).toEqual(["topic/one"]);
    expect(await find(storage, "lantern")).toEqual([]);
  });

  it.each([
    ["the old notes come first, the stamps after", 0],
    ["the stamps come again after the notes", 1],
  ])("does not take stamps of a later crawl: %s", async (_name, stale) => {
    const storage = await vault();
    const real = storage.discoverDocuments.bind(storage);
    const old = await real();
    vi.spyOn(storage, "discoverDocuments").mockImplementationOnce(async (options) => {
      return stale === 0 ? old : real(options);
    });
    const { calls } = vi.mocked(storage.discoverDocuments).mock;
    await find(storage, "lantern");
    await put(storage.root, "alpha", "sextant");
    await new Promise((resolve) => setTimeout(resolve, 2_200)); // so that its stamp is settled
    await real(calls[0][0]); // the refresh behind the request
    expect(await find(storage, "sextant")).toEqual(["nodes/alpha"]);
    expect(await find(storage, "lantern")).toEqual([]);
  });

  it("holds no note's text through its long words", async () => {
    const storage = await vault();
    const filler = "some short words here ".repeat(5_000);
    const count = 150;
    for (let i = 0; i < count; i++) {
      await put(storage.root, `n${i}`, `${filler} commit ${sha256(String(i)).slice(7, 47)} ${filler}`);
    }
    await collect();
    const before = process.memoryUsage().heapUsed;
    const kept = await searchResolver(storage, {});
    await collect();
    const held = process.memoryUsage().heapUsed - before;
    expect(kept.search(sha256("7").slice(7, 47)).map((h) => h.document.id)).toEqual(["nodes/n7"]);
    expect(held).toBeLessThan((count * filler.length * 2) / 4);
  });

  it("is dropped at once when this process encrypts the vault", async () => {
    setDefaultVaultKeyStore(new MemoryKeyStore());
    const storage = await vault();
    const held = await watchIndex(storage);
    expect(await held()).toBe(true);
    await encryptVault(storage, { scrypt: { N: 2 ** 10, r: 8, p: 1 } });
    expect(await held()).toBe(false);
  });

  it("is dropped when this process first notices that another one encrypted the vault", async () => {
    setDefaultVaultKeyStore(new MemoryKeyStore());
    const storage = await vault();
    const held = await watchIndex(storage);
    await encryptVault(new NestStorage(storage.root), { scrypt: { N: 2 ** 10, r: 8, p: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 1_100)); // the config is looked at once a second
    expect(await held(), "nothing has touched the vault yet").toBe(true);
    await storage.readDocument("nodes/alpha");
    expect(await held()).toBe(false);
  });

  it("a build that never returns does not block later searches for good", async () => {
    const storage = await vault();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const builds = vi.spyOn(storage, "discoverDocuments").mockImplementationOnce(() => new Promise(() => {}));
    void find(storage, "lantern");
    await vi.waitFor(() => expect(builds).toHaveBeenCalledTimes(1));
    let found: string[] | undefined;
    void find(storage, "lantern").then((ids) => (found = ids));
    // Waiting on immediates: timeouts are fake here.
    for (let i = 0; i < 2_000 && !found; i++) {
      vi.advanceTimersByTime(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(found).toEqual(["nodes/alpha"]);
  });

  it("a damaged encryption config beside plain notes stops no search", async () => {
    const storage = await vault();
    await writeFile(join(storage.root, ".context", "encryption.yaml"), "");
    const builds = vi.spyOn(storage, "discoverDocuments");
    expect(await find(storage, "lantern")).toEqual(["nodes/alpha"]);
    expect(await find(storage, "lantern")).toEqual(["nodes/alpha"]);
    expect(builds, "nothing is kept").toHaveBeenCalledTimes(2);
  });
});
