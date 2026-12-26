/**
 * The full-text index `context_search` keeps between calls, one per
 * `NestStorage`. Building it reads the whole vault; checking it takes a stat
 * per document. Whenever the check cannot vouch for it, it is built again.
 */
import { mapInBatches } from "./concurrency.js";
import { sha256 } from "./integrity.js";
import { Resolver, type ResolverOptions } from "./resolver.js";
import type { DocumentStamp, NestStorage } from "./storage.js";

type Ranking = Pick<ResolverOptions, "fullMatchFirst" | "fieldBoosts" | "coordination">;

interface KeptIndex {
  resolver: Resolver;
  /** The search settings it was built with. */
  ranking: string;
  /** Every document file, stamped before its text was read. */
  stamps: Map<string, DocumentStamp>;
  /** Hash of the text that was indexed, for files whose stamp was not settled. */
  texts: Map<string, string>;
}

const kept = new WeakMap<NestStorage, KeptIndex>();
const turns = new WeakMap<NestStorage, Promise<void>>();

/** How long one search may keep the next ones waiting: a read may never return. */
const TURN_MS = 30_000;

/** Let go of a storage's index: its vault's encryption changed. */
export function dropSearchIndex(storage: NestStorage): void {
  kept.delete(storage);
}

/**
 * A resolver that answers `search` as one built right now would. Its hits
 * carry no text and belong to the index: copy what leaves the engine.
 *
 * On an encrypted vault nothing decrypted outlives the call: no index is kept.
 * Nor is one when the vault does not say whether it is encrypted.
 */
export async function searchResolver(storage: NestStorage, ranking: Ranking): Promise<Resolver> {
  if (await mayBeEncrypted(storage)) {
    kept.delete(storage);
    return new Resolver({ documents: await storage.discoverDocuments(), ...ranking });
  }
  // One at a time, each checking the vault for itself: searches that arrive
  // together share a build, and none settles for one that began before it.
  const before = turns.get(storage) ?? Promise.resolve();
  const turn = before.then(() => currentResolver(storage, ranking));
  // Settles to nothing, so that `turns` never holds an index.
  const done = turn.then(() => undefined, () => undefined);
  turns.set(storage, before.then(() => settledWithin(done, TURN_MS)));
  return turn;
}

function settledWithin(done: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    void done.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const mayBeEncrypted = (storage: NestStorage) => storage.isEncrypted().catch(() => true);

async function currentResolver(storage: NestStorage, options: Ranking): Promise<Resolver> {
  const ranking = JSON.stringify(options);
  const have = kept.get(storage);
  if (have?.ranking === ranking && (await isCurrent(storage, have))) return have.resolver;
  kept.delete(storage);

  const given = new Map<string, DocumentStamp>();
  const documents = await storage.discoverDocuments({ onStamp: (id, stamp) => given.set(id, stamp) });
  // A host may answer from a cache of its own and stamp later, or not at all:
  // only stamps given by now belong to these documents.
  const stamps = new Map(given);
  const resolver = new Resolver({ documents, ...options, dropText: true });
  const texts = new Map(
    documents.filter((d) => !stamps.get(d.id)?.settled).map((d) => [d.id, sha256(d.rawContent)]),
  );
  if (documents.length > 0 && documents.every((d) => stamps.has(d.id))) {
    kept.set(storage, { resolver, ranking, stamps, texts });
    // Asked again, and after keeping it: the vault may have been encrypted meanwhile.
    if (await mayBeEncrypted(storage)) kept.delete(storage);
  }
  return resolver;
}

/** Whether the vault still holds what was indexed. Reads only files too recent for their stamp. */
async function isCurrent(storage: NestStorage, have: KeptIndex): Promise<boolean> {
  const now = await storage.documentStamps();
  if (now.size !== have.stamps.size) return false;
  const reread: string[] = [];
  for (const [id, stamp] of now) {
    const was = have.stamps.get(id);
    if (was?.stat !== stamp.stat) return false;
    if (!was.settled) reread.push(id);
  }
  const same = await mapInBatches(reread, async (id) => {
    const text = have.texts.get(id);
    if (text === undefined) return false; // not readable then: no telling what changed
    return storage.readDocument(id).then((d) => sha256(d.rawContent) === text, () => false);
  });
  if (same.includes(false)) return false;
  // Stamped before that reading, so these vouch for the same text.
  have.stamps = now;
  return true;
}
