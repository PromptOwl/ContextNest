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

/**
 * A resolver that answers `search` as one built right now would. Its hits
 * carry no text and belong to the index: copy what leaves the engine.
 *
 * On an encrypted vault nothing decrypted outlives the call: no index is kept.
 */
export async function searchResolver(storage: NestStorage, ranking: Ranking): Promise<Resolver> {
  if (await storage.isEncrypted()) {
    kept.delete(storage);
    return new Resolver({ documents: await storage.discoverDocuments(), ...ranking });
  }
  // One at a time, each checking the vault for itself: searches that arrive
  // together share a build, and none settles for one that began before it.
  const turn = (turns.get(storage) ?? Promise.resolve()).then(() => currentResolver(storage, ranking));
  // Settles to nothing, so that `turns` never holds an index.
  turns.set(storage, turn.then(() => undefined, () => undefined));
  return turn;
}

async function currentResolver(storage: NestStorage, options: Ranking): Promise<Resolver> {
  const ranking = JSON.stringify(options);
  const have = kept.get(storage);
  if (have?.ranking === ranking && (await isCurrent(storage, have))) return have.resolver;
  kept.delete(storage);

  const stamps = new Map<string, DocumentStamp>();
  const documents = await storage.discoverDocuments({ onStamp: (id, stamp) => stamps.set(id, stamp) });
  const resolver = new Resolver({ documents, ...options, dropText: true });
  const texts = new Map(
    documents.filter((d) => !stamps.get(d.id)?.settled).map((d) => [d.id, sha256(d.rawContent)]),
  );
  // Asked again: the vault may have been encrypted while it was read.
  if (!(await storage.isEncrypted())) kept.set(storage, { resolver, ranking, stamps, texts });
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
