/**
 * When the kept search index is NOT used, and when a build is saved — PO-1985.
 * What it must answer is in search-index-cache.test.ts. A build is counted by
 * the crawl it starts with.
 */
import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NestStorage } from "../storage.js";
import { searchResolver } from "../search-index.js";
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

afterEach(() => setDefaultVaultKeyStore(null));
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
});
