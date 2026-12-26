/**
 * File system abstraction for vault operations.
 * Supports both structured and Obsidian-compatible layouts (§1.1).
 */

import {
  access,
  appendFile,
  readFile,
  writeFile,
  mkdir,
  open,
  stat,
  unlink,
  rm,
  rename,
  readdir,
  realpath,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join, dirname, basename, isAbsolute, relative, sep } from "node:path";
import yaml from "js-yaml";
import type { z } from "zod";
import { globFiles } from "./glob.js";
import { comparableSegment } from "./structure.js";
import { parseDocument, serializeDocument } from "./parser.js";
import { parseConfig } from "./config.js";
import {
  INTEGRITY_WARNING,
  detectDrift,
  sha256,
  sha256Bytes,
  verifyDocumentChain,
  verifyCheckpointChain,
} from "./integrity.js";
import { reconstructFromHistory } from "./reconstruct.js";
import { generateContextYaml } from "./index-generator.js";
import { generateIndexMd } from "./index-md-generator.js";
import { generateAgentConfigs, mergeAgentConfig } from "./agent-configs.js";
import { mapInBatches } from "./concurrency.js";
import { resolveIdCasing } from "./id-casing.js";
import { dropSearchIndex } from "./search-index.js";
import {
  MANIFEST_DIR,
  MANIFEST_FILE,
  MANIFEST_FORMAT,
  MANIFEST_MAX_BYTES,
  manifestEnabled,
  buildManifest,
  manifestDocuments,
  manifestEntry,
  manifestLinks,
  parseManifest,
  serializeManifest,
  serializeManifestEntry,
  type Manifest,
  type ManifestEntry,
} from "./manifest.js";
import {
  buildTombstoneIndex,
  carriesForgottenBody,
  isPathForgotten,
  type TombstoneIndex,
} from "./tombstones.js";
import type {
  Frontmatter,
  ContextNode,
  NestConfig,
  ReviewMode,
  DocumentHistory,
  VersionEntry,
  Checkpoint,
  CheckpointHistory,
  Pack,
  ContextYaml,
  PendingChange,
  VerificationReport,
  IntegrityFailure,
} from "./types.js";
import {
  ConfigError,
  ContextNestError,
  CorruptHistoryError,
  DocumentNotFoundError,
  VersionArtifactExistsError,
  FrontmatterShapeError,
} from "./errors.js";
import {
  packSchema,
  documentHistorySchema,
  checkpointSchema,
  checkpointHistorySchema,
  checkpointDeltaSchema,
  checkpointSegmentSchema,
} from "./schemas.js";
import {
  ForeignVaultKeyError,
  VaultCrypto,
  VaultLockedError,
  WrongVaultKeyError,
  type VaultCryptoOptions,
} from "./encryption/vault-crypto.js";
import {
  DecryptionFailedError,
  isArmoredText,
  isSealedBinary,
  isSealedField,
  type SealKind,
} from "./encryption/envelope.js";

/** Sentinel suggestion_id used before a drift has been staged into `_suggestions/`. */
export const UNSTAGED_DRIFT_SENTINEL = "unstaged-drift";

/**
 * What a read of the checkpoint chain found (`.versions/.checkpoints/`, or the
 * legacy `.versions/context_history.yaml` before the first segment).
 *
 * Deliberately four cases, not a nullable checkpoint. The publish seal
 * quarantines a chain it cannot read, so "unreadable" has to be separable from
 * "absent" and from "valid but holds nothing" — and a transient I/O failure has
 * to be neither, which is why {@link NestStorage.readCheckpointChainState}
 * throws rather than reporting one.
 */
export type CheckpointChainState =
  /** No chain file yet. */
  | { kind: "absent" }
  /** Valid, with no checkpoints — what a rebuild writes over an empty vault. */
  | { kind: "empty" }
  /**
   * The newest checkpoint, to link the next one onto. `segment` names the
   * segment file holding it (by its first checkpoint number); absent when the
   * head is still in the legacy `context_history.yaml`.
   */
  | { kind: "head"; checkpoint: Checkpoint; segment?: number }
  /** Present and genuinely unparseable. The only state that licenses a quarantine. */
  | { kind: "unreadable"; reason: string };

/**
 * A read failed because of that one file — bad YAML, frontmatter of the wrong
 * shape, or a body that will not decrypt — not because of the vault (locked,
 * no permission, I/O). The document is there; it just will not read.
 * Discovery skips such a file (reporting it) and `givenId` still resolves a
 * bare id to it, so both agree on what counts: change the rule here only.
 */
export function isUnreadableDocumentError(err: unknown): boolean {
  return (
    err instanceof yaml.YAMLException ||
    err instanceof FrontmatterShapeError ||
    (err as { code?: string } | null)?.code === "DECRYPTION_FAILED"
  );
}

/**
 * Normalize a user-supplied document path/slug into a canonical document id.
 *
 * Single source of truth shared by every client (CLI, MCP) so a bare slug
 * resolves to the same place no matter which surface created it:
 *   - strips a trailing `.md` extension,
 *   - strips leading slashes,
 *   - defaults a bare slug (no `/`) into `nodes/` so it lands where discovery
 *     scans; explicit folder paths (`nodes/x`, `sources/y`) are respected as-is.
 *   - rejects `..` segments — callers always join the id against the vault root,
 *     so a traversal sequence would escape the vault (arbitrary read/write/delete
 *     via a manipulated CLI/MCP path).
 *
 * @example normalizeDocumentId("my-doc")        // "nodes/my-doc"
 * @example normalizeDocumentId("sources/cfg")   // "sources/cfg"
 * @example normalizeDocumentId("/nodes/x.md")   // "nodes/x"
 * @example normalizeDocumentId("../../etc/x")   // throws — path traversal
 */
export function normalizeDocumentId(raw: string): string {
  const trimmed = raw.replace(/\.md$/, "").replace(/^\/+/, "");
  assertSafeDocumentId(trimmed);
  return trimmed.includes("/") ? trimmed : `nodes/${trimmed}`;
}

/**
 * Reject an id that would escape the vault root, or that names no document.
 * Callers join ids against the root verbatim, so every id arriving from outside
 * must clear this.
 *
 * Split out of `normalizeDocumentId` because that also re-roots a bare slug
 * under `nodes/` — wrong for an id a flat-layout vault already resolved, which
 * needs the traversal check WITHOUT the rewrite.
 */
/** Longest document id a write accepts (paths stay well inside PATH_MAX). */
const MAX_DOCUMENT_ID_LENGTH = 1024;
/**
 * Longest id segment: NAME_MAX (255 bytes) less the longest extension a node
 * writes beside it (`.pdf`). A longer name cannot exist on disk, so no document
 * is frozen by this.
 */
const MAX_SEGMENT_BYTES = 251;

/** Segments that hold vault machinery at any depth — never a document. */
const RESERVED_SEGMENTS = new Set([".context", ".versions", "_suggestions"]);

/**
 * Refuse a document id a WRITE must never create: anything under `.context/`
 * (the vault's settings — structure rules, review gate), `.versions/` (sealed
 * history), `_suggestions/` (staged edits), or the vault-root `packs/`.
 * Case-folded, with trailing dots and spaces and any `:stream`
 * suffix dropped, because Windows drops them: `.context.` IS `.context` there. Reads keep going through
 * {@link assertSafeDocumentId} alone.
 *
 * `existing`: the id names a document already on disk. Each name is held to
 * what the file system holds (as for an erase), not to the stricter limit
 * for new names, so a document with a long name is not frozen against edits.
 * The whole id stays capped at MAX_DOCUMENT_ID_LENGTH either way.
 */
export function assertWritableDocumentId(raw: string, existing = false): void {
  if (existing) assertFitsFileSystem(raw, 255, MAX_DOCUMENT_ID_LENGTH, true);
  else assertFitsFileSystem(raw);
  const shown = JSON.stringify(raw.length > 80 ? `${raw.slice(0, 80)}…` : raw);
  assertSafeDocumentId(raw);
  // A backslash is a separator on Windows but a literal file-name character
  // on POSIX, so the path a check judges and the file storage writes would
  // differ. Ids use "/".
  if (raw.includes("\\")) {
    throw new ContextNestError(`Invalid document id "${raw}": use "/" between folders, not "\\"`, "INVALID_DOCUMENT_ID");
  }
  // A control character is never a name, and NUL makes fs throw an error
  // that carries the absolute vault path.
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ContextNestError(
      `Invalid document id ${shown}: control characters are not allowed`,
      "INVALID_DOCUMENT_ID",
    );
  }
  assertNotMachineryPath(raw);
  const segments = raw
    .split("/")
    .map(comparableSegment)
    .filter((seg) => seg !== "");
  if (segments[0] === "packs") {
    throw new ContextNestError(
      `${shown}: "packs" is a reserved path (.context, .versions, _suggestions, and the vault-root packs) and cannot hold documents`,
      "VALIDATION_FAILED",
    );
  }
}

/**
 * {@link assertWritableDocumentId} and {@link assertResolvesOutsideMachinery}
 * together: what every writer that touches files keyed by a document id
 * (history, sidecars, staged edits) calls before its first write.
 */
export async function assertWritableDocumentPath(root: string, id: string): Promise<void> {
  try {
    assertWritableDocumentId(id);
  } catch (err) {
    // Only a name the new-name limits refuse is looked up on disk.
    if (!(err instanceof ContextNestError && err.code === "INVALID_DOCUMENT_ID")) throw err;
    assertWritableDocumentId(id, true);
    const exists = await stat(join(root, `${id}.md`)).then((s) => s.isFile(), () => false);
    if (!exists) throw err;
  }
  await assertResolvesOutsideMachinery(root, id);
}

/**
 * Refuse a path a file system cannot hold, before anything touches one: an
 * over-long path otherwise costs a stat per ancestor folder before failing
 * with an error that names the absolute vault path. Never echoes the path
 * back whole. Document ids pass through this with room for the extension a
 * node writes beside them; imported file paths, which carry their own, are
 * held to NAME_MAX itself.
 */
export function assertFitsFileSystem(
  raw: string,
  maxSegmentBytes = MAX_SEGMENT_BYTES,
  maxLength = MAX_DOCUMENT_ID_LENGTH,
  /**
   * Measure a name as this platform's file system does — NTFS counts UTF-16
   * units, so 86 CJK characters (258 UTF-8 bytes) is a legal name there. For
   * reads and erases of what may already exist; new names stay in bytes, so
   * a vault written anywhere fits everywhere.
   */
  native = false,
): void {
  const shown = JSON.stringify(raw.length > 80 ? `${raw.slice(0, 80)}…` : raw);
  if (raw.length > maxLength) {
    throw new ContextNestError(
      `Invalid path ${shown}: longer than ${maxLength} characters`,
      "INVALID_DOCUMENT_ID",
    );
  }
  const size = native && process.platform === "win32" ? (seg: string) => seg.length : (seg: string) => Buffer.byteLength(seg);
  if (raw.split(/[/\\]/).some((seg) => size(seg) > maxSegmentBytes)) {
    throw new ContextNestError(
      `Invalid path ${shown}: a folder or file name is longer than ${maxSegmentBytes} bytes`,
      "INVALID_DOCUMENT_ID",
    );
  }
}

/**
 * The first segment of a path that is another spelling of a machinery folder
 * — it resolves to `.context`, `.versions` or `_suggestions` on some file
 * system (case, trailing dots, `:stream`, ignorable code points) but is not
 * spelled so. Undefined when there is none.
 */
export function machineryAliasSegment(path: string): string | undefined {
  return path.split(/[/\\]+/).find((seg) => {
    const folded = comparableSegment(seg);
    return RESERVED_SEGMENTS.has(folded) && folded !== seg;
  });
}

/**
 * Refuse an id that names vault machinery: a `.context`, `.versions` or
 * `_suggestions` segment at any depth, compared as a file system resolves it.
 * NestStorage.writeDocument/deleteDocument call this as a backstop; deletes
 * and forgets go through {@link assertErasableDocumentId}, so a legacy id the
 * full write guard would refuse (`Nodes/…`, an over-long name) can still be
 * erased.
 */
export function assertNotMachineryPath(raw: string): void {
  assertSafeDocumentId(raw);
  const reserved = raw.split(/[/\\]+/).map(comparableSegment).find((seg) => RESERVED_SEGMENTS.has(seg));
  if (reserved) {
    const shown = JSON.stringify(raw.length > 80 ? `${raw.slice(0, 80)}…` : raw);
    throw new ContextNestError(
      `${shown}: "${reserved}" is a reserved path (.context, .versions, _suggestions, and the vault-root packs) and cannot hold documents`,
      "VALIDATION_FAILED",
    );
  }
}

/**
 * Refuse erasing (delete, forget — imported forgets too) anything but a
 * document: {@link assertNotMachineryPath} and {@link assertResolvesOutsideMachinery}.
 * Nothing else here — a legacy id the write guard would refuse (`Nodes/…`,
 * an over-long name) stays erasable — except a name no file system could
 * hold, refused before its error could name the vault path.
 */
export async function assertErasableDocumentId(root: string, id: string): Promise<void> {
  assertFitsFileSystem(id, 255, 4096, true);
  assertNotMachineryPath(id);
  await assertResolvesOutsideMachinery(root, id);
}

/**
 * Refuse an id whose path resolves into vault machinery although its
 * spelling does not: an NTFS short name (`VERSIO~1`, which Windows expands —
 * fs/promises `realpath` has `realpath.native` semantics), or a symlink or
 * junction inside the vault pointing at `.versions/`, `.context/` or
 * `_suggestions/` (a git checkout can create one). Resolves the deepest part
 * of the path that exists, so a new file under an aliased folder is caught
 * too. Where nothing resolves differently, `Plan~2` is an ordinary name.
 * Every document write and erase reaches this: two realpaths and
 * log(depth) stats.
 */
export async function assertResolvesOutsideMachinery(root: string, id: string): Promise<void> {
  const segs = id.split("/");
  let base: string;
  try {
    base = await realpath(root);
  } catch {
    return;
  }
  // The deepest part of the path that exists, by binary search: existence is
  // monotone along prefixes, and resolving each prefix in turn costs depth².
  const at = (n: number) => join(root, ...segs.slice(0, n - 1), n === segs.length ? `${segs[n - 1]}.md` : segs[n - 1]);
  let lo = 0; // longest prefix known to exist (0 = the root)
  let hi = segs.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const exists = await stat(at(mid)).then(
      () => true,
      () => false,
    );
    if (exists) lo = mid;
    else hi = mid - 1;
  }
  if (lo === 0) return;
  const finalResolved = await realpath(at(lo)).catch(() => null);
  if (finalResolved === null) return;
  const inVault = relative(base, finalResolved);
  // Outside the vault is no machinery of this one — but a folder named `..x` is inside.
  if (inVault === ".." || inVault.startsWith(`..${sep}`) || isAbsolute(inVault)) return;
  assertNotMachineryPath([...inVault.split(/[/\\]+/), ...segs.slice(lo)].join("/").replace(/\.md$/i, ""));
}

export function assertSafeDocumentId(raw: string): void {
  // No file system holds more; refused here so an error never names the vault
  // path. Measured on the file the id names: its leaf carries `.md`.
  assertFitsFileSystem(`${raw}.md`, 255, 4096, true);
  const segments = raw.split(/[/\\]/);
  if (segments.some((seg) => seg === "..")) {
    throw new ContextNestError(
      `Invalid document id "${raw}": path traversal ("..") is not allowed.`,
      "INVALID_DOCUMENT_ID",
    );
  }
  // A segment with no letter or digit anywhere means a caller derived this id
  // from a title that carries none — "###", "...", "   ". Empty lands the write
  // at `nodes/.md`: a dotfile discovery never lists, no id can address, and the
  // next such title collides with. Punctuation-only segments are addressable but
  // just as unusable. Reject the id rather than store the ghost.
  //
  // Any script counts (\p{L}/\p{N}), NOT the a-z0-9 slug rule: ids for existing
  // documents get read back through here, and a vault may hold "nodes/日本語".
  if (segments.some((seg) => !/[\p{L}\p{N}]/u.test(seg))) {
    throw new ContextNestError(
      `Invalid document id "${raw}": every path segment needs at least one letter or number.`,
      "INVALID_DOCUMENT_ID",
    );
  }
}

/**
 * Normalize a folder path used to scope discovery: drops empty segments,
 * accepts either separator, and rejects `..` — the path is joined against the
 * vault root to start the crawl, so a traversal sequence would read outside it.
 *
 * `""` is the vault root, which is why this cannot reuse `assertSafeDocumentId`
 * (that requires every segment to name something).
 *
 * Splitting on the separator rather than trimming with an anchored `\/+` also
 * keeps this linear: that pattern retries at every position of a long run of
 * slashes, which is quadratic on a hostile path (CodeQL js/polynomial-redos).
 */
export function normalizeFolder(raw: string): string {
  const segments = raw.split(/[/\\]/).filter(Boolean);
  if (segments.includes("..")) {
    throw new ContextNestError(
      `Invalid folder "${raw}": path traversal ("..") is not allowed.`,
      "INVALID_DOCUMENT_ID",
    );
  }
  return segments.join("/");
}

/**
 * Markdown that lives in the vault but is not a knowledge node: version
 * artifacts, generated indexes, agent-config scaffold. Shared by document
 * discovery and folder listing so the two can never disagree about which files
 * count — a folder holding only these is not a folder of documents.
 */
export const NON_DOCUMENT_BASENAMES = new Set([
  "INDEX.md",
  // Agent-config / scaffold files are not knowledge nodes.
  "CLAUDE.md",
  "GEMINI.md",
  "AGENTS.md",
  "README.md",
]);

/**
 * Globs matching every file an encrypted vault seals. ONE list on purpose:
 * migrate's `sensitiveFiles` (what gets sealed) and verify's
 * `findUnencryptedFiles` (what must be sealed) both build on it, so a new
 * sensitive artifact cannot be added to one and silently missed by the other.
 */
export const SENSITIVE_FILE_GLOBS = [
  "**/*.md",
  "**/.versions/*/*.md",
  "**/.versions/*/*.diff",
  "**/.versions/*/*.pdf",
  "**/_suggestions/**/*.patch",
  "**/_suggestions/**/*.meta.yaml",
  "**/*.pdf",
  "context.yaml",
];

/** A document id's folder, as discoverDocuments' `folder` takes it ("" at the root). */
function folderOfId(id: string): string {
  const slash = id.lastIndexOf("/");
  return slash < 0 ? "" : id.slice(0, slash);
}

/**
 * Run a write; only if its directory is missing, create it and write once more.
 * The directory almost always exists, and an up-front `mkdir -p` is a round
 * trip per write on a network mount.
 */
async function writeInDir<T>(dir: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    await mkdir(dir, { recursive: true });
    return write();
  }
}

/** Largest chain_events.yaml whose parsed events `readTombstones` keeps in memory. */
export const CHAIN_EVENT_CACHE_MAX_BYTES = 256 * 1024;

const NON_DOCUMENT_FILES = [
  "**/node_modules/**",
  "**/.versions/**",
  "**/.context/**",
  // Root-only, unlike the basenames below: a CONTEXT.md nested in a folder is
  // an authored document, the one at the vault root is the vault's preamble.
  "CONTEXT.md",
  "context.yaml",
  ...[...NON_DOCUMENT_BASENAMES].map((name) => `**/${name}`),
];

/** A folder of documents, and how many sit directly in it. */
export interface FolderEntry {
  /** Path relative to the vault root — the id prefix, e.g. `nodes/gtm`. */
  path: string;
  /** Documents directly in this folder, not counting its subfolders. */
  count: number;
}

/** Options for `NestStorage.readDocument`. */
export interface ReadDocumentOptions {
  /**
   * When true, recompute the body hash and compare against the stored
   * frontmatter checksum (bridge-function-spec Story 3.1, Story 2.1).
   *
   * On drift:
   *   - If a last-approved keyframe exists for the document, the returned
   *     `ContextNode` contains the APPROVED content — never the live
   *     drifted bytes (hootie-inbox-spec §4.2: "document remains at last
   *     approved state for injection purposes").
   *   - A `pendingChange` field is attached pointing at the drifted hash.
   *     If no staged suggestion exists yet, `suggestion_id` is
   *     `UNSTAGED_DRIFT_SENTINEL`; the suggestions module will overwrite it
   *     when the drift is staged.
   *   - If no keyframe is available (legacy doc with no version history),
   *     the live bytes are returned with `pendingChange` attached so the
   *     caller is at least aware of the drift.
   *
   * Default: false (backward compatible — no behavior change for existing
   * callers that just want raw parsed bytes).
   */
  verifyChecksum?: boolean;
}

export type LayoutMode = "structured" | "obsidian";

/**
 * What a document's file looked like, from a stat alone. Equal stamps mean an
 * unchanged document only when `settled`: a second write inside the tick of
 * the file system's clock leaves the same times behind.
 */
export interface DocumentStamp {
  stat: string;
  settled: boolean;
}

/** The coarsest file times in use (FAT) are two seconds apart. */
const FILE_TIME_TICK_MS = 2000n;

/**
 * `rename` onto an existing target is atomic on POSIX but contended on Windows:
 * if any other handle has the destination open — a concurrent replace of the
 * same file, an antivirus scanner, the search indexer — MoveFileEx fails with
 * EPERM/EACCES/EBUSY rather than waiting. The contention is transient, so retry
 * briefly before giving up.
 *
 * Tradeoff: fixed backoff schedule, ~500ms total across 10 attempts. If a real
 * workload starts losing writes here, the fix is a per-path write queue, not a
 * longer sleep.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  const RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);
  const MAX_ATTEMPTS = 10;

  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (attempt >= MAX_ATTEMPTS - 1 || !RETRYABLE.has(code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, Math.min(2 ** attempt, 250)));
    }
  }
}

/**
 * Move an unreadable integrity file aside and return where it went.
 *
 * The hash-chain files are the only record of what a document's history was, so
 * a caller that cannot parse one must never be the caller that deletes it.
 * Renaming keeps every byte for forensics and repair while freeing the canonical
 * name, which is what lets a write proceed instead of failing on a file nobody
 * can read. `.corrupt-<ts>` sits outside every glob the engine crawls
 * (`history.yaml`, `**\/.versions/*\/history.yaml`), so a quarantined file is
 * inert rather than re-read on the next pass.
 */
async function quarantine(path: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.endsWith(".yaml")
    ? path.slice(0, -".yaml".length) + `.corrupt-${stamp}.yaml`
    : `${path}.corrupt-${stamp}`; // a folder: the chain's segments
  await renameWithRetry(path, dest);
  return dest;
}

const CHECKPOINT_HISTORY_HEADER = "# Auto-generated. Do not edit manually.\n";

/** The legacy single-file chain, relative to `.versions/`. Read-only once a segment exists. */
const LEGACY_HISTORY_FILE = "context_history.yaml";

/**
 * Segments of the chain, relative to `.versions/`. The leading dot keeps it
 * clear of every document's history folder (no document is named so) and makes
 * an import refuse it as the vault's own machinery.
 */
const CHECKPOINT_SEGMENT_DIR = ".checkpoints";

/** Default for {@link NestStorageOptions.checkpointsPerSegment}. */
const CHECKPOINTS_PER_SEGMENT = 500;

type CheckpointDelta = z.infer<typeof checkpointDeltaSchema>;

/** A segment's file name: the number of the checkpoint it opens with. */
function segmentFileName(first: number): string {
  return `${String(first).padStart(9, "0")}.yaml`;
}

/** What `next` changed in one map since `prev`. Own keys only: ids are data. */
function diffMap<V>(prev: Record<string, V>, next: Record<string, V>): { changed: Record<string, V>; removed: string[] } {
  const changed: Record<string, V> = {};
  for (const [k, v] of Object.entries(next)) {
    if (!Object.hasOwn(prev, k) || prev[k] !== v) changed[k] = v;
  }
  return { changed, removed: Object.keys(prev).filter((k) => !Object.hasOwn(next, k)) };
}

function applyMap<V>(prev: Record<string, V>, changed: Record<string, V>, removed: string[] = []): Record<string, V> {
  const next = { ...prev, ...changed };
  for (const k of removed) delete next[k];
  return next;
}

/** `next` as what changed since `prev`; same hash, a fraction of the bytes. */
function checkpointDelta(prev: Checkpoint, next: Checkpoint): CheckpointDelta {
  const versions = diffMap(prev.document_versions, next.document_versions);
  const hashes = diffMap(prev.document_chain_hashes, next.document_chain_hashes);
  return {
    checkpoint: next.checkpoint,
    at: next.at,
    triggered_by: next.triggered_by,
    changed_versions: versions.changed,
    changed_chain_hashes: hashes.changed,
    ...(versions.removed.length > 0 ? { removed_versions: versions.removed } : {}),
    ...(hashes.removed.length > 0 ? { removed_chain_hashes: hashes.removed } : {}),
    checkpoint_hash: next.checkpoint_hash,
  };
}

/**
 * A segment's text: its first checkpoint whole, every later one as a delta on
 * the one before. Appending `segmentItem(delta)` to it yields exactly the text
 * this would produce for the longer list.
 */
function encodeSegment(checkpoints: readonly Checkpoint[]): string {
  const entries = checkpoints.map((cp, i) => (i === 0 ? cp : checkpointDelta(checkpoints[i - 1], cp)));
  return CHECKPOINT_HISTORY_HEADER + yaml.dump({ checkpoints: entries }, { lineWidth: -1, noRefs: true });
}

/** One list item as it sits under `checkpoints:`, indented two spaces. */
function segmentItem(entry: Checkpoint | CheckpointDelta): string {
  return yaml
    .dump([entry], { lineWidth: -1, noRefs: true })
    .split("\n")
    .map((line) => (line.length > 0 ? `  ${line}` : line))
    .join("\n");
}

/**
 * Full checkpoints from a parsed segment, or why it cannot yield them. Only the
 * first entry may lack a predecessor, so it must be whole.
 */
function decodeSegment(entries: ReadonlyArray<Checkpoint | CheckpointDelta>): Checkpoint[] | string {
  const out: Checkpoint[] = [];
  for (const entry of entries) {
    if ("document_versions" in entry) {
      out.push(entry);
      continue;
    }
    const prev = out.at(-1);
    if (!prev) return `checkpoint ${entry.checkpoint} is a delta with nothing before it`;
    out.push({
      checkpoint: entry.checkpoint,
      at: entry.at,
      triggered_by: entry.triggered_by,
      document_versions: applyMap(prev.document_versions, entry.changed_versions, entry.removed_versions),
      document_chain_hashes: applyMap(prev.document_chain_hashes, entry.changed_chain_hashes, entry.removed_chain_hashes),
      checkpoint_hash: entry.checkpoint_hash,
    });
  }
  return out;
}

/** Options for {@link NestStorage}. */
export interface NestStorageOptions {
  /**
   * Key material for an encrypted vault (see `encryption/`). Omitted, the
   * storage finds the key itself — `CONTEXTNEST_VAULT_KEY`, then the default
   * key store. Ignored for a plain vault.
   */
  encryption?: VaultCryptoOptions;
  /**
   * Every document's manifest entry (`manifestEntry`), from a record the host
   * keeps itself and updates in the same step as each document write (the
   * hosted server: its database). `null` when the host cannot vouch for it.
   *
   * When set, the index update and the checkpoint take the vault's documents
   * from it: no crawl, no folder re-reads, no manifest file or pending list on
   * disk. The host owns its freshness — an entry it misses is a document the
   * index and the next checkpoint do not see until `ctx index` crawls.
   */
  manifest?: () => Promise<Record<string, ManifestEntry> | null>;

  /**  
   * Keep the agent config files (CLAUDE.md, GEMINI.md, .cursorrules, …) in
   * step with the index on every regeneration. Default true. A host that
   * serves the vault and never hands those files to a coding agent (a hosted
   * server) turns it off: they embed the document list, so each write would
   * otherwise rewrite five files nobody reads.
   */
  agentConfigs?: boolean;

  /**
   * Checkpoints per segment file of the chain (default 500). A segment opens
   * with one whole checkpoint and records only what changed after it, and a
   * seal writes to the newest segment alone — which is all a network-backed
   * mount re-uploads per seal. Lower bounds that upload; higher writes fewer
   * whole checkpoints.
   */
  checkpointsPerSegment?: number;
}

/**
 * A version artifact that is absent reads as null; one that is present but
 * unreadable (a directory, EACCES, EMFILE) is corrupt history, never "missing"
 * — a reader that fell back past it (an inline diff, a neighbouring keyframe)
 * would rebuild a version the disk does not hold.
 */
function missingArtifact(err: unknown, docId: string): null {
  if (err instanceof CorruptHistoryError) throw err;
  if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
  throw new CorruptHistoryError(docId, err instanceof Error ? err.message : String(err), err);
}

/** A ceiling on how many bytes a version-history read may take in. */
export interface ReadLimit {
  maxBytes?: number;
}

/**
 * Read a version-history file (history.yaml, a keyframe, a diff) — only a
 * regular file, and under a limit not one over it: a judge that must not hold
 * more than so much never reads it whole. A FIFO or a device could block or
 * never end, so the file is opened without blocking and judged on the open
 * handle — nothing can swap in between the check and the read. Not a regular
 * file, or over the limit, is "cannot be read" (an I/O-class refusal), never
 * "missing".
 */
async function readHistoryFile(path: string, opts: ReadLimit, docId: string): Promise<string> {
  const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new CorruptHistoryError(docId, `${basename(path)} is not a regular file`, "not-a-file");
    }
    if (opts.maxBytes !== undefined && st.size > opts.maxBytes) {
      throw new CorruptHistoryError(docId, `${basename(path)} is ${st.size} bytes, over the ${opts.maxBytes} this read allows`, "too-large");
    }
    return await handle.readFile("utf-8");
  } finally {
    await handle.close();
  }
}

/** Artifact kind a vault-relative path holds, for sealing on import. */
function kindForVaultPath(relPath: string): { kind: SealKind; docId: string } | null {
  const norm = relPath.replace(/\\/g, "/");
  const version = /^(?:(.*)\/)?\.versions\/([^/]+)\/v\d+\.(md|diff)$/.exec(norm);
  if (version) {
    const docId = version[1] ? `${version[1]}/${version[2]}` : version[2];
    return { kind: version[3] === "md" ? "keyframe" : "diff", docId };
  }
  if (norm.endsWith(".md") && !norm.split("/").some((seg) => seg.startsWith("."))) {
    const base = norm.split("/").pop()!;
    if (NON_DOCUMENT_BASENAMES.has(base) || norm === "CONTEXT.md") return null;
    return { kind: "doc", docId: norm.slice(0, -3) };
  }
  return null;
}

export class NestStorage {
  constructor(
    public readonly root: string,
    private readonly options: NestStorageOptions = {},
  ) {}

  /**
   * Encryption state: a VaultCrypto for an encrypted vault, null for a plain
   * one. Loading reads `.context/encryption.yaml` only; the key itself is
   * fetched on the first seal/open.
   *
   * Re-validated against the config file's mtime at most once per second, so
   * a long-lived process (the MCP server) notices a `ctx vault encrypt` /
   * `decrypt` run from another terminal instead of writing plaintext into a
   * vault that just became encrypted (or ciphertext into one that stopped).
   */
  private cryptoLoad: Promise<VaultCrypto | null> | undefined;
  private cryptoStamp = { checkedAt: 0, mtimeMs: -1 as number };
  private cryptoPinned = false;
  /** In-flight re-check, shared so a batch of parallel reads loads once. */
  private cryptoRefresh: Promise<VaultCrypto | null> | undefined;

  /** The vault's encryption handle, or null for a plain (default) vault. */
  async getVaultCrypto(): Promise<VaultCrypto | null> {
    if (this.cryptoLoad && (this.cryptoPinned || Date.now() - this.cryptoStamp.checkedAt <= 1000)) {
      return this.cryptoLoad;
    }
    this.cryptoRefresh ??= this.refreshVaultCrypto().finally(() => {
      this.cryptoRefresh = undefined;
    });
    return this.cryptoRefresh;
  }

  private async refreshVaultCrypto(): Promise<VaultCrypto | null> {
    const now = Date.now();
    const mtimeMs = await stat(VaultCrypto.configPath(this.root)).then(
      (st) => st.mtimeMs,
      () => -1,
    );
    if (this.cryptoPinned && this.cryptoLoad) return this.cryptoLoad;
    if (!this.cryptoLoad || mtimeMs !== this.cryptoStamp.mtimeMs) {
      // Verdicts computed under a different encryption state are stale.
      if (this.cryptoLoad) this.historyVerdicts.clear();
      dropSearchIndex(this);
      this.cryptoLoad = VaultCrypto.load(this.root, this.options.encryption);
    }
    this.cryptoStamp = { checkedAt: now, mtimeMs };
    return this.cryptoLoad;
  }

  /**
   * Pin the encryption handle, bypassing the on-disk config — for the vault
   * encrypt/decrypt operations only, which run under the vault lock and move
   * the config themselves.
   */
  setVaultCrypto(crypto: VaultCrypto | null): void {
    this.cryptoLoad = Promise.resolve(crypto);
    this.cryptoPinned = true;
    this.historyVerdicts.clear();
    dropSearchIndex(this);
  }

  async isEncrypted(): Promise<boolean> {
    return (await this.getVaultCrypto()) !== null;
  }

  /**
   * Read a text artifact, decrypting in memory when it is sealed. A plaintext
   * file inside an encrypted vault (an editor dropped it in, a migration was
   * interrupted) still reads — `ctx verify` reports it as `unencrypted_file`
   * and the next write through the engine seals it.
   */
  private async readText(absPath: string, kind: SealKind | SealKind[], what: string): Promise<string> {
    const raw = await readFile(absPath, "utf-8");
    return this.openText(raw, kind, what);
  }

  private async openText(raw: string, kind: SealKind | SealKind[], what: string): Promise<string> {
    if (!isArmoredText(raw)) return raw;
    const crypto = await this.getVaultCrypto();
    if (!crypto) {
      throw new ContextNestError(
        `${what} is encrypted, but this vault has no .context/encryption.yaml — the file came from an encrypted vault, or the config was deleted.`,
        "VAULT_LOCKED",
      );
    }
    return crypto.openText(raw, kind, what);
  }

  /**
   * Seal text for disk when the vault is encrypted; identity otherwise.
   * `docId` is unused while one vault key seals everything — it is the seam
   * where per-document keys (crypto-shred for forget) plug in.
   */
  private async sealText(docId: string, kind: SealKind, plaintext: string): Promise<string> {
    const crypto = await this.getVaultCrypto();
    return crypto ? crypto.sealText(kind, plaintext) : plaintext;
  }

  private async sealBytes(docId: string, bytes: Uint8Array): Promise<Uint8Array> {
    const crypto = await this.getVaultCrypto();
    return crypto ? crypto.sealBytes(bytes) : bytes;
  }

  private async openBytes(bytes: Buffer, what: string): Promise<Buffer> {
    if (!isSealedBinary(bytes)) return bytes;
    const crypto = await this.getVaultCrypto();
    if (!crypto) throw new ContextNestError(`${what} is encrypted, but this vault has no encryption config.`, "VAULT_LOCKED");
    return crypto.openBytes(bytes, what);
  }

  /** Seal the free-text fields of a history entry (`note`, legacy inline `diff`). */
  private async sealEntry(docId: string, entry: VersionEntry): Promise<VersionEntry> {
    const crypto = await this.getVaultCrypto();
    if (!crypto) return entry;
    const out = { ...entry };
    if (typeof out.note === "string" && !isSealedField(out.note)) out.note = await crypto.sealNote(out.note);
    if (typeof out.diff === "string" && !isSealedField(out.diff)) out.diff = await crypto.sealNote(out.diff);
    return out;
  }

  /**
   * Open a history's sealed fields. Locked, they stay sealed rather than
   * failing the read: nothing hashed lives in them (`note` is not a chain
   * input), and leaving the ciphertext in place means a read-modify-write can
   * never replace it with a placeholder.
   */
  private async openHistoryFields(docId: string, history: DocumentHistory): Promise<DocumentHistory> {
    if (!history.versions.some((v) => isSealedField(v.note) || isSealedField(v.diff))) return history;
    const crypto = await this.getVaultCrypto();
    if (!crypto) return history;
    try {
      await crypto.unlock();
    } catch (err) {
      if (err instanceof VaultLockedError || err instanceof WrongVaultKeyError) return history;
      throw err;
    }
    // A field that will not open stays sealed: a tampered note is not a chain
    // input, and a tampered legacy inline diff then re-hashes as ciphertext,
    // which verify reports as a content_hash_mismatch rather than crashing.
    const tryOpen = async (value: string, what: string): Promise<string> => {
      try {
        return await crypto.openNote(value, what);
      } catch (err) {
        if (err instanceof ContextNestError) return value;
        throw err;
      }
    };
    const versions = await Promise.all(
      history.versions.map(async (v) => {
        const out = { ...v };
        if (isSealedField(out.note)) out.note = await tryOpen(out.note, `${docId} v${v.version} note`);
        if (isSealedField(out.diff)) out.diff = await tryOpen(out.diff, `${docId} v${v.version} diff`);
        return out;
      }),
    );
    return { ...history, versions };
  }

  /**
   * The key-less half of a chain check: `chain_hash` linkage over the stored
   * `content_hash`es, with every content re-hash skipped (keyframes and diffs
   * are ciphertext; a sealed legacy inline diff would hash as a false
   * mismatch). Never a substitute for a full verify — callers pair it with an
   * `encrypted_key_required` finding.
   */
  verifyChainLinkage(docId: string, history: DocumentHistory): VerificationReport["errors"] {
    const stripped = { ...history, versions: history.versions.map(({ diff: _diff, ...v }) => v) };
    return verifyDocumentChain(docId, stripped, () => null).errors;
  }

  /**
   * Null when content can be verified; otherwise why not (encrypted vault, no
   * key or the wrong one). Verification treats non-null as a hard failure.
   */
  async encryptionLockState(): Promise<string | null> {
    const crypto = await this.getVaultCrypto();
    if (!crypto) return null;
    try {
      await crypto.unlock();
      return null;
    } catch (err) {
      if (err instanceof VaultLockedError) return "encrypted, key required — content hashes cannot be checked without the vault key";
      if (err instanceof WrongVaultKeyError) return `encrypted, key rejected — ${err.message}`;
      throw err;
    }
  }

  /**
   * Sensitive files in an encrypted vault that are NOT sealed: documents,
   * keyframes, diffs, suggestion files, context.yaml, pdf binaries. Empty for
   * a plain vault. Reported by verify as `unencrypted_file`.
   */
  async findUnencryptedFiles(): Promise<VerificationReport["errors"]> {
    if (!(await this.isEncrypted())) return [];
    const files = await globFiles(
      this.root,
      SENSITIVE_FILE_GLOBS,
      ["**/node_modules/**", "**/.context/**", "CONTEXT.md", ...[...NON_DOCUMENT_BASENAMES].map((n) => `**/${n}`)],
    );
    const errors: VerificationReport["errors"] = [];
    for (const file of [...new Set(files)].sort()) {
      const abs = join(this.root, file);
      let sealed: boolean;
      if (file.endsWith(".pdf")) {
        sealed = isSealedBinary(await readFile(abs));
      } else {
        const text = await readFile(abs, "utf-8");
        // A root-level scaffold file (README-like, no front matter) is not a
        // node and is not sealed; only files the engine would treat as content.
        if (file.endsWith(".md") && !file.includes("/") && !text.startsWith("---")) continue;
        sealed = isArmoredText(text);
      }
      if (!sealed) {
        errors.push({ type: "unencrypted_file", document: file, expected: "sealed", actual: "plaintext" });
      }
    }
    return errors;
  }

  /**
   * In-process serialization chain for the checkpoint history
   * read-modify-write. See `withCheckpointLock`.
   */
  private checkpointWriteChain: Promise<unknown> = Promise.resolve();

  /** Disambiguates concurrent `writeFileDurable` temp files. See that method. */
  private tmpWriteCounter = 0;

  /** chain_events.yaml as last parsed, keyed by its stat. See `readTombstones`. */
  private chainEventCache?: { size: number; mtimeMs: number; ino: number; events: readonly unknown[] };

  /**
   * Per-document history verdicts for the serve path, keyed by doc id and
   * stamped with the digest of the history.yaml bytes they were computed from.
   * A new version rewrites history.yaml, so the stamp changes and the chain is
   * re-verified; an unchanged history is not re-hashed on every read. See
   * `verifyServedDocument`.
   */
  private historyVerdicts = new Map<
    string,
    { digest: string; errors: VerificationReport["errors"] }
  >();

  /**
   * Documents whose history.yaml this instance wrote, rewrote, moved aside or
   * deleted since the last checkpoint. A checkpoint reuses the previous head's
   * chain hash only for a document NOT in here whose version is unchanged — a
   * rewrite (`repairLatestVersion`) can re-hash a version without renumbering
   * it, and a delete + re-create can reuse a version number. See
   * `CheckpointManager.createCheckpointFromVault`.
   */
  private touchedHistories = new Map<string, number>();
  private touchSeq = 0;

  private markHistoryTouched(docId: string): void {
    this.touchedHistories.set(docId, ++this.touchSeq);
  }

  /** Which histories were touched since the last seal, each with its mark. */
  touchedHistorySnapshot(): ReadonlyMap<string, number> {
    return new Map(this.touchedHistories);
  }

  /**
   * Clear the marks a seal consumed. A mark set again after the snapshot (a
   * write that landed during the seal) has a new number, so it stays for the
   * next seal.
   */
  clearTouchedHistories(snapshot: ReadonlyMap<string, number>): void {
    for (const [id, seq] of snapshot) {
      if (this.touchedHistories.get(id) === seq) this.touchedHistories.delete(id);
    }
  }

  /**
   * Run `fn` with exclusive access to the checkpoint history file, serializing
   * concurrent callers in this process. `createCheckpoint` reads the chain's
   * head and appends a checkpoint linked onto it; without this lock concurrent publishes
   * (e.g. `Promise.all`) each read the same base history and the last writer
   * clobbers the rest, silently dropping checkpoints.
   *
   * In-process only: this does NOT guard separate OS processes, which would
   * require file-level locking.
   */
  async withCheckpointLock<T>(fn: () => Promise<T>): Promise<T> {
    // Invoke fn with no arguments on both settle paths: `.then(fn, fn)` would
    // pass the prior critical section's rejection reason as fn's first argument.
    const run = this.checkpointWriteChain.then(
      () => fn(),
      () => fn(),
    );
    // Keep the chain alive regardless of how `run` settles so a rejected
    // critical section does not wedge every subsequent caller.
    this.checkpointWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Detect layout mode. If nodes/ directory exists, structured; otherwise Obsidian.
   */
  async detectLayout(): Promise<LayoutMode> {
    try {
      const s = await stat(join(this.root, "nodes"));
      return s.isDirectory() ? "structured" : "obsidian";
    } catch {
      return "obsidian";
    }
  }

  /**
   * Discover all markdown documents in the vault.
   * Skips hidden directories (.-prefixed) and node_modules.
   *
   * By default, documents with `status: rejected` are EXCLUDED — they stay
   * on disk for audit history but never surface to retrieval (CLI / MCP /
   * community / desktop all inherit this). Callers that need the full set
   * (integrity checks, hygienist, regenerateIndex, version audit) pass
   * `{ includeRetired: true }`.
   *
   * Back-compat: `includeSuperseded` is accepted as a deprecated alias for
   * `includeRetired`. Either flag opens the filter.
   *
   * `folder` scopes the crawl to one directory (a path relative to the vault
   * root, i.e. the id prefix — `nodes/gtm`, not `gtm`). This narrows the READ,
   * not just the result: a caller browsing one folder of a large vault never
   * opens the rest of it. With `recursive: false` only that folder's own
   * documents are read, so its subfolders cost nothing either.
   */
  async discoverDocuments(
    options: {
      includeRetired?: boolean;
      includeSuperseded?: boolean;
      folder?: string;
      recursive?: boolean;
      /**
       * A document whose frontmatter does not parse, or (vault unlocked) whose
       * sealed bytes do not open, is skipped — one bad file used to take every
       * list, search and checkpoint down — and named here. Verify reports it.
       */
      onUnreadable?: (id: string, reason: string) => void;
      /**
       * Every file of the crawl, stamped BEFORE it was read. See
       * `documentStamps`. An override that passes this on vouches that its
       * documents come from those files and nothing else.
       */
      onStamp?: (id: string, stamp: DocumentStamp) => void;
    } = {},
  ): Promise<ContextNode[]> {
    const layout = await this.detectLayout();
    const files = await this.documentFiles(layout, options);

    const parsed = await mapInBatches(files, async (file) => {
      const filePath = join(this.root, file);
      const id = file.replace(/\.md$/, "");
      options.onStamp?.(id, await this.stampDocument(file, layout));
      let node: ContextNode;
      try {
        node = parseDocument(filePath, await this.readText(filePath, "doc", id), id);
      } catch (err) {
        // A missing or wrong key fails at unlock (VAULT_LOCKED,
        // VAULT_KEY_MISMATCH), and a file sealed under a key this vault does
        // not hold is the vault's condition, not the file's: all still throw —
        // a vault never lists empty for want of its key.
        if (err instanceof ForeignVaultKeyError) throw err;
        if (!isUnreadableDocumentError(err)) throw err;
        options.onUnreadable?.(id, err instanceof Error ? err.message : String(err));
        return null;
      }
      // Root-level discovery (structured layout) globs *.md at the vault root so
      // a node can live anywhere. But a vault root commonly holds scaffold files
      // (CHANGELOG, CONTRIBUTING, LICENSE, SECURITY, …) that are NOT knowledge
      // nodes. Require authored frontmatter before treating a root file as a node
      // — an authored node always has frontmatter; plain scaffold markdown does
      // not. parseDocument injects a default `status` even when none was present,
      // so the scaffold signal is "no authored keys beyond that injected status".
      // (Only root-level files in structured layout: nodes/ and sources/ files
      // are always nodes, and Obsidian notes legitimately have no frontmatter.)
      const isRootLevel = !file.includes("/");
      const authoredKeys = Object.keys(node.frontmatter).filter((k) => k !== "status");
      if (layout === "structured" && isRootLevel && authoredKeys.length === 0) {
        return null;
      }
      return node;
    });
    const nodes = parsed.filter((n): n is ContextNode => n !== null);

    const includeRetired = options.includeRetired || options.includeSuperseded;
    if (includeRetired) return nodes;
    return nodes.filter((n) => n.frontmatter.status !== "rejected");
  }

  /** The files `discoverDocuments` reads, in its order. */
  private async documentFiles(
    layout: LayoutMode,
    options: { folder?: string; recursive?: boolean } = {},
  ): Promise<string[]> {
    let patterns: string[];
    const folder = options.folder === undefined ? undefined : normalizeFolder(options.folder);
    if (folder !== undefined) {
      // One directory. An empty folder means the vault root itself, whose
      // own *.md files are the root-level nodes.
      const prefix = folder ? `${folder}/` : "";
      patterns = options.recursive === false
        ? [`${prefix}*.md`]
        : [`${prefix}**/*.md`];
    } else if (layout === "structured") {
      // Include root-level *.md so a node is discoverable wherever it lives,
      // not only under nodes/ or sources/. Agent-config and scaffold files at
      // the root are excluded via the ignore list below.
      patterns = ["*.md", "nodes/**/*.md", "sources/**/*.md"];
    } else {
      patterns = ["**/*.md"];
    }

    return (await globFiles(this.root, patterns, NON_DOCUMENT_FILES)).sort();
  }

  /**
   * One stamp per document file, by id, without reading any: a caller that
   * kept something built from `discoverDocuments` compares these with the
   * stamps of its crawl (`onStamp`) to learn whether it is still current.
   */
  async documentStamps(): Promise<Map<string, DocumentStamp>> {
    const layout = await this.detectLayout();
    return new Map(
      await mapInBatches(
        await this.documentFiles(layout),
        async (file) => [file.replace(/\.md$/, ""), await this.stampDocument(file, layout)] as const,
      ),
    );
  }

  /** The layout is part of the stamp: it decides which root files are documents. */
  private async stampDocument(file: string, layout: LayoutMode): Promise<DocumentStamp> {
    const now = BigInt(Date.now());
    const st = await stat(join(this.root, file), { bigint: true }).catch(() => null);
    if (!st) return { stat: "", settled: false };
    const written = st.mtimeMs > st.ctimeMs ? st.mtimeMs : st.ctimeMs;
    return {
      stat: [layout, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":"),
      // No inode (0: some network shares) means no telling a replaced file apart.
      settled: st.ino !== 0n && written < now - FILE_TIME_TICK_MS,
    };
  }

  /**
   * The vault's folders, WITHOUT reading a single document.
   *
   * Discovery's cost is not the directory walk, it is opening and parsing every
   * markdown file it finds. A caller that only needs the shape of the vault — a
   * navigable tree, a folder picker, per-folder counts — pays none of that here:
   * the walk yields paths, and paths alone answer the question.
   *
   * Counts are of files, so they include retired documents; a status is only
   * knowable by reading the file, which is the thing this avoids. Ancestors are
   * included even when they hold no document of their own, so a tree built from
   * this is fully navigable. `folder` and `recursive` scope it exactly as they
   * scope `discoverDocuments`.
   */
  async listFolders(
    options: { folder?: string; recursive?: boolean } = {},
  ): Promise<FolderEntry[]> {
    const base = options.folder === undefined ? "" : normalizeFolder(options.folder);
    const found: FolderEntry[] = [];

    // Directories are read, not inferred from the documents inside them: a
    // folder holding nothing but subfolders is still a folder, and inferring
    // from files would silently drop it.
    const scan = async (rel: string, depth: number): Promise<void> => {
      let entries;
      try {
        entries = await readdir(join(this.root, rel), { withFileTypes: true });
      } catch {
        return; // unreadable subtree — same tolerance as the vault crawl
      }
      let count = 0;
      const children: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory()) {
          // Dot-directories (.versions, .context, .git, .obsidian), package
          // installs, and staged-suggestion stores hold no knowledge nodes.
          if (entry.name.startsWith(".")) continue;
          if (entry.name === "node_modules" || entry.name === "_suggestions") continue;
          children.push(rel ? `${rel}/${entry.name}` : entry.name);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          if (!NON_DOCUMENT_BASENAMES.has(entry.name)) count++;
        }
      }
      if (rel !== base) found.push({ path: rel, count });
      // Sibling directories are independent reads, and on a network mount each
      // one is a round trip — the very cost this function exists to avoid.
      // Batched rather than unbounded so a wide vault can't exhaust file
      // handles. Push order stops being deterministic; the caller sorts.
      if (depth > 0) {
        await mapInBatches(children, (child) => scan(child, depth - 1));
      }
    };

    await scan(base, options.recursive === false ? 1 : Infinity);
    return found.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Read a document from text as this vault would read it from disk — opened
   * when sealed, then parsed. Throws when it would not read (frontmatter that
   * does not parse, sealed bytes that do not open with this vault's key).
   */
  async readDocumentText(id: string, raw: string): Promise<ContextNode> {
    return parseDocument(join(this.root, `${id}.md`), await this.openText(raw, "doc", id), id);
  }

  /**
   * The id of an existing document as it is spelled on disk (issue #117).
   *
   * `readDocument` returns the id it was given. On a case-insensitive
   * filesystem that may not be the spelling discovery reports (`nodes/report`
   * reads `nodes/Report.md`), so a caller about to derive paths from the id —
   * a pdf sidecar, `pdf.file`, version history — resolves it here first.
   * Unchanged on a case-sensitive filesystem, and for an id with no file.
   */
  async resolveDocumentIdCasing(id: string): Promise<string> {
    return resolveIdCasing(id, (relDir) =>
      readdir(relDir ? join(this.root, ...relDir.split("/")) : this.root),
    );
  }

  /**
   * One key per document file, whatever spelling reaches it: its device and
   * inode, from one stat — exact on every file system, case-folding or not.
   * Where a file system reports no inode (0: FAT, some network shares), the
   * id as spelled on disk ({@link resolveDocumentIdCasing}, which lists the
   * folders on its path).
   */
  async documentFileKey(id: string): Promise<string> {
    const st = await stat(join(this.root, `${id}.md`), { bigint: true }).catch(() => null);
    if (st && st.ino !== 0n) return `inode:${st.dev}:${st.ino}`;
    return `id:${await this.resolveDocumentIdCasing(id)}`;
  }

  /**
   * Read a single document by its id (relative path without .md).
   *
   * Default behavior (no options): reads the live `.md` file and returns
   * the parsed node verbatim. Backward-compatible with all existing callers.
   *
   * With `verifyChecksum: true`: detects out-of-band edits per
   * bridge-function-spec Story 3.1 + Story 2.1. On drift the returned
   * node carries the last-approved canonical content (never the drifted
   * live bytes — hootie-inbox-spec §4.2) plus a `pendingChange` flag.
   */
  async readDocument(
    id: string,
    options: ReadDocumentOptions = {},
  ): Promise<ContextNode> {
    // Read the file at exactly `${id}.md`. We deliberately do NOT fall back to a
    // root-level file for a `nodes/<slug>` id: writes always target `${id}.md`,
    // so a read that silently resolved elsewhere would split a later
    // update_document into a second file and leave the original stale. Root-level
    // nodes remain discoverable via list/search; they are addressed by their own
    // (root) id, not by a normalized `nodes/` slug.
    const filePath = join(this.root, `${id}.md`);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DocumentNotFoundError(id);
      }
      throw err;
    }
    const liveContent = await this.openText(raw, "doc", id);

    const liveNode = parseDocument(filePath, liveContent, id);
    if (!options.verifyChecksum) {
      return liveNode;
    }

    const drift = detectDrift(liveContent, liveNode.frontmatter.checksum);
    if (!drift.drifted) {
      return liveNode;
    }

    // Drift detected. Try to serve last-approved canonical content
    // (hootie-inbox-spec §4.2). Live bytes are NEVER promoted into
    // canonical state here — that happens only via approval (step 7).
    const approved = await this.readLatestApprovedKeyframe(id);
    const pendingChange: PendingChange = {
      suggestion_id: UNSTAGED_DRIFT_SENTINEL,
      detected_at: new Date().toISOString(),
      source: "out-of-band-edit",
      proposed_hash: drift.actualHash,
    };

    if (approved) {
      const approvedNode = parseDocument(filePath, approved.content, id);
      return { ...approvedNode, pendingChange };
    }

    // No keyframe to fall back to — surface drift on the live node so the
    // caller at least knows. Engine still does not mutate the live file.
    return { ...liveNode, pendingChange };
  }

  /**
   * Compute drift for a document without touching the live file (read-only).
   * Returns `null` when the document does not exist.
   *
   * Useful for the checkpoint hook and background hygienist (step 9 / 10).
   */
  async detectDocumentDrift(
    id: string,
  ): Promise<ReturnType<typeof detectDrift> | null> {
    const filePath = join(this.root, `${id}.md`);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
    const liveContent = await this.openText(raw, "doc", id);
    const liveNode = parseDocument(filePath, liveContent, id);
    return detectDrift(liveContent, liveNode.frontmatter.checksum);
  }

  /**
   * Regenerate derived vault files after any mutation: context.yaml,
   * per-folder INDEX.md, and agent-config files (CLAUDE.md, GEMINI.md,
   * .cursorrules, etc.).
   *
   * Single source for mcp-server, cli, and desktop. Each agent-config file
   * is merged with its existing on-disk content so user-authored sections
   * outside engine-managed blocks are preserved.
   *
   * `changedIds` scopes the INDEX.md rewrite to the folders holding those docs
   * (a folder's INDEX.md lists only its own docs). context.yaml is always rebuilt.
   * The ids must not have changed folder — a move needs the full rebuild.
   * `latestCheckpoint` is the head the caller just sealed, saving its re-read.
   * `docs` is a crawl (includeRetired) the caller took after its last document
   * write — the checkpoint's — saving a second full crawl.
   *
   * With `changedIds` and no `docs`, the vault is not crawled: the manifest
   * (manifest.ts) is brought up to date for just those ids and context.yaml is
   * built from it, and each changed folder's INDEX.md from a read of that
   * folder alone. A missing or stale manifest falls back to the crawl, and
   * every crawl rewrites the manifest from what it read.
   */
  async regenerateIndex(
    opts: {
      changedIds?: string[];
      latestCheckpoint?: Checkpoint;
      docs?: ContextNode[];
    } = {},
  ): Promise<void> {
    const config = await this.readConfig();
    // Only the LATEST checkpoint reaches context.yaml, so this must not load the
    // whole chain: regenerateIndex runs after every single write, and the
    // chain grows by one entry per checkpoint.
    // Parsing it here is what made writes time out on a mature vault while reads
    // — which never come through this path — stayed instant.
    const latestCheckpoint = opts.latestCheckpoint ?? (await this.readLatestCheckpoint());
    const head = latestCheckpoint?.checkpoint ?? 0;
    const packs = await this.readPacks();

    // A caller that just sealed hands the head over; the manifest it found
    // was written against the head before.
    const manifest =
      opts.changedIds && !opts.docs
        ? await this.currentManifest(opts.latestCheckpoint ? [head, head - 1] : [head])
        : null;

    let contextYaml: ContextYaml;
    // Per-folder INDEX.md must list retired docs too so stewards can find
    // them; context.yaml gets filtered to published only below.
    let folders: Map<string, ContextNode[]>;
    // The pending ids the manifest written below covers.
    let covered: number;
    if (manifest) {
      // Every folder re-read is one a crawl would list, so all their INDEX.md files are due.
      ({ folders, pendingBytes: covered } = await this.refreshManifest(manifest, opts.changedIds!));
      const published = manifestDocuments(manifest).filter((d) => d.frontmatter.status === "published");
      contextYaml = generateContextYaml(published, config, latestCheckpoint, { linksOf: manifestLinks(manifest) });
      manifest.checkpoint = head;
      manifest.index_generated_at = contextYaml.generated_at;
      await this.writeManifest(manifest);
    } else {
      // Read before our own crawl, so it covers them. A crawl handed in was
      // taken earlier, by the caller: it vouches for no pending id.
      covered = opts.docs ? 0 : (await this.readPending()).bytes;
      const docs = opts.docs ?? (await this.discoverDocuments({ includeRetired: true }));
      const published = docs.filter((d) => d.frontmatter.status === "published");
      contextYaml = generateContextYaml(published, config, latestCheckpoint);
      const scope = opts.changedIds ? new Set(opts.changedIds.map(folderOfId)) : null;
      folders = new Map();
      for (const doc of docs) {
        const folder = folderOfId(doc.id);
        if (scope && !scope.has(folder)) continue;
        if (!folders.has(folder)) folders.set(folder, []);
        folders.get(folder)!.push(doc);
      }
      await this.writeManifest(buildManifest(docs, { checkpoint: head, indexGeneratedAt: contextYaml.generated_at }));
    }
    // Only once the manifest that covers them is on disk: a crash before this
    // leaves them pending, and the next update re-reads them.
    await this.dropPending(covered);
    await this.writeContextYaml(contextYaml);

    // Distinct folders write distinct INDEX.md files, so the writes are
    // independent — batch them (an imported vault can carry hundreds).
    await mapInBatches(
      [...folders].filter(([folder]) => folder !== ""),
      async ([folder, folderDocs]) => {
        const title = folder
          .split("/")
          .pop()!
          .replace(/-/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase());
        await this.writeIndexMd(folder, generateIndexMd(folder, title, folderDocs));
      },
    );

    if (this.options.agentConfigs === false) return;
    const hasMcpServer = !!(config?.servers && Object.keys(config.servers).length > 0);
    const agentConfigs = generateAgentConfigs({
      config,
      contextYaml,
      packs,
      hasMcpServer,
    });

    // Distinct files: written side by side, so a network mount pays one
    // round trip for all of them, not one per file.
    await Promise.all(
      agentConfigs.map(async (file) => {
        const filePath = join(this.root, file.path);

        let existing: string | null = null;
        try {
          existing = await readFile(filePath, "utf-8");
        } catch {
          // file does not exist yet
        }

        const merged = mergeAgentConfig(existing, file.content);
        // Usually unchanged between writes — skip the rewrite.
        if (merged !== existing) {
          await writeInDir(dirname(filePath), () => writeFile(filePath, merged, "utf-8"));
        }
      }),
    );
  }

  /**
   * Full vault integrity check: document chains, checkpoint chain, and
   * live-body drift against stored frontmatter checksums.
   *
   * Single entry point used by mcp-server, cli, desktop. Detects:
   *   - content_hash_mismatch / chain_hash_mismatch in version history
   *   - cross_chain_mismatch / checkpoint_hash_mismatch in checkpoints
   *   - body_drift when live `.md` body sha256 != frontmatter.checksum
   *   - unreadable_history when a history.yaml exists but cannot be parsed
   *   - unreadable_document when a document's frontmatter does not parse, or
   *     its sealed bytes do not open with the vault's key
   *   - version_unreconstructable when a recorded version no longer rebuilds
   *     from its keyframe+diff chain (see verifyHistoryChain)
   *   - sidecar_drift / sidecar_missing for pdf nodes (see verifyPdfSidecars)
   */
  async verifyVaultIntegrity(): Promise<VerificationReport> {
    const errors: VerificationReport["errors"] = [];
    // Encrypted and no usable key: the content hashes cannot be recomputed, so
    // this can NEVER be a pass. Chain linkage (history.yaml is plaintext) and
    // the checkpoint chain are still checked, and reported alongside.
    const lock = await this.encryptionLockState();
    if (lock) {
      errors.push({ type: "encrypted_key_required", document: undefined, expected: null, actual: lock });
      const histories = await this.findAllHistories((docId, reason) => {
        errors.push({ type: "unreadable_history", document: docId, expected: null, actual: reason });
      });
      for (const [docId, history] of histories) {
        errors.push(...this.verifyChainLinkage(docId, history));
      }
      const cps = await this.readCheckpointHistory();
      if (cps) {
        const report = verifyCheckpointChain(cps.checkpoints, histories);
        if (!report.valid) errors.push(...report.errors);
      }
      return { valid: false, errors };
    }
    // A history we cannot parse is an unverifiable document, not a clean one —
    // report it instead of letting the crawl skip it into a silent pass.
    const allHistories = await this.findAllHistories((docId, reason) => {
      errors.push({
        type: "unreadable_history",
        document: docId,
        expected: null,
        actual: reason,
      });
    });
    const checkpointHistory = await this.readCheckpointHistory();

    const tombstoned: NonNullable<VerificationReport["tombstoned"]> = [];
    for (const [docId, history] of allHistories) {
      errors.push(...(await this.verifyHistoryChain(docId, history)));
      for (const entry of history.versions) {
        if (entry.tombstone) tombstoned.push({ document: docId, version: entry.version });
      }
    }

    if (checkpointHistory) {
      const report = verifyCheckpointChain(
        checkpointHistory.checkpoints,
        allHistories,
      );
      if (!report.valid) errors.push(...report.errors);
    }

    errors.push(...(await this.findUnencryptedFiles()));

    // Integrity check must verify every doc on disk, including retired ones,
    // and name any it cannot read.
    const liveDocs = await this.discoverDocuments({
      includeRetired: true,
      onUnreadable: (id, reason) => errors.push({ type: "unreadable_document", document: id, expected: null, actual: reason }),
    });
    errors.push(...(await this.verifyPdfSidecars(liveDocs)));
    // Forget protocol (§6.3): erased content must stay erased, and every
    // tombstone must be accounted for by a recorded forget.
    errors.push(...(await this.verifyTombstones(allHistories, liveDocs)));
    for (const doc of liveDocs) {
      const drift = await this.detectDocumentDrift(doc.id);
      if (drift && drift.drifted) {
        errors.push({
          type: "body_drift",
          document: doc.id,
          expected: drift.storedHash,
          actual: drift.actualHash,
        });
      }
    }

    const stale = await this.staleIndexIds(liveDocs);
    return {
      valid: errors.length === 0,
      errors,
      ...(tombstoned.length > 0 ? { tombstoned } : {}),
      ...(stale.length > 0 ? { stale_index: stale } : {}),
    };
  }

  /**
   * Documents the current manifest describes differently from disk — what
   * edits outside the engine left for `ctx index` (see
   * VerificationReport.stale_index). `docs` is a crawl (includeRetired) the
   * caller already took. Empty when no manifest is current.
   */
  async staleIndexIds(docs?: ContextNode[]): Promise<string[]> {
    const manifest = await this.currentManifest([await this.readLatestCheckpointNumber()]);
    if (!manifest) return [];
    const onDisk = buildManifest(docs ?? (await this.discoverDocuments({ includeRetired: true })), {
      checkpoint: 0,
      indexGeneratedAt: "",
    }).documents;
    const same = (id: string) =>
      !!manifest.documents[id] &&
      !!onDisk[id] &&
      serializeManifestEntry(manifest.documents[id]) === serializeManifestEntry(onDisk[id]);
    // An engine write that has not reached an index update yet (a rollback,
    // a czar edit, an unpublished import) is pending: the next write re-reads
    // its whole folder, so nothing there waits on `ctx index`.
    const pendingFolders = new Set((await this.readPending()).ids.map((id) => folderOfId(id).toLowerCase()));
    return [...new Set([...Object.keys(manifest.documents), ...Object.keys(onDisk)])]
      .filter((id) => !same(id) && !pendingFolders.has(folderOfId(id).toLowerCase()))
      .sort();
  }

  /**
   * Forget-protocol checks (§6.3) over every history and live document:
   *
   *   - `forgotten_content_present` — an artifact (or inline diff) still on
   *     disk for a tombstoned version; a NON-tombstoned entry whose
   *     content_hash a recorded forget erased (a pre-forget history restored
   *     over the tombstones); a forgotten stub that carries a body; a live
   *     document at a forgotten path, or whose body matches an erased one.
   *   - `unrecorded_tombstone` — a tombstone, forget stub or
   *     `status: forgotten` node that no recorded forget accounts for. A
   *     tombstone is hash-only by design, so without this an entry could be
   *     "forgotten" by hand to hide a tampered version.
   *
   * Read-only, like the rest of verification.
   */
  async verifyTombstones(
    histories: Map<string, DocumentHistory>,
    docs?: ContextNode[],
  ): Promise<VerificationReport["errors"]> {
    const errors: VerificationReport["errors"] = [];
    const index = await this.readTombstones();

    for (const [docId, history] of histories) {
      for (const entry of history.versions) {
        if (entry.tombstone) {
          const leftovers: string[] = [];
          if (entry.diff) leftovers.push("inline diff");
          // Present but unreadable (a directory, EACCES) is still present.
          const present = (read: Promise<string | null>) => read.then((c) => c !== null, () => true);
          if (await present(this.readKeyframe(docId, entry.version))) leftovers.push(`v${entry.version}.md`);
          if (await present(this.readDiff(docId, entry.version))) leftovers.push(`v${entry.version}.diff`);
          if (leftovers.length > 0) {
            errors.push({
              type: "forgotten_content_present",
              document: docId,
              version: entry.version,
              expected: null,
              actual: `erased version still has ${leftovers.join(", ")}`,
            });
          }
          if (!index.contentHashes.has(entry.content_hash)) {
            errors.push({
              type: "unrecorded_tombstone",
              document: docId,
              version: entry.version,
              expected: "a document.forgotten event recording this content_hash",
              actual: entry.content_hash,
            });
          }
        } else if (index.contentHashes.has(entry.content_hash)) {
          errors.push({
            type: "forgotten_content_present",
            document: docId,
            version: entry.version,
            expected: "tombstone",
            actual: `version recorded as forgotten is no longer tombstoned (${entry.content_hash})`,
          });
        }
        if (entry.forget_stub && !isPathForgotten(index, docId)) {
          errors.push({
            type: "unrecorded_tombstone",
            document: docId,
            version: entry.version,
            expected: "a node-level document.forgotten event",
            actual: "forget_stub",
          });
        }
      }
    }

    // Crawling here (no docs given): a document that cannot be read is
    // reported, never skipped into a pass.
    const liveDocs =
      docs ??
      (await this.discoverDocuments({
        includeRetired: true,
        onUnreadable: (id, reason) => errors.push({ type: "unreadable_document", document: id, expected: null, actual: reason }),
      }));
    for (const doc of liveDocs) {
      if (doc.frontmatter.status !== "forgotten") {
        if (index.records.length === 0) continue;
        // A live document back at a path a forget retired,
        // or carrying an erased revision's body anywhere: restored content.
        if (isPathForgotten(index, doc.id) || carriesForgottenBody(index, doc.rawContent)) {
          errors.push({
            type: "forgotten_content_present",
            document: doc.id,
            expected: "no live content for forgotten material",
            actual: isPathForgotten(index, doc.id)
              ? "a live document holds a forgotten path"
              : "the body matches a forgotten revision",
          });
        }
        continue;
      }
      if (doc.body.trim() !== "") {
        errors.push({
          type: "forgotten_content_present",
          document: doc.id,
          expected: "empty body",
          actual: `forgotten stub carries ${doc.body.trim().length} characters of body`,
        });
      }
      if (!isPathForgotten(index, doc.id)) {
        errors.push({
          type: "unrecorded_tombstone",
          document: doc.id,
          expected: "a node-level document.forgotten event",
          actual: "status: forgotten",
        });
      }
    }
    return errors;
  }

  /**
   * Every forget recorded in this vault's chain-event log, indexed for the
   * anti-resurrection checks (see tombstones.ts). Empty when nothing was ever
   * forgotten.
   */
  async readTombstones(): Promise<TombstoneIndex> {
    // Every publish consults the log, and the engine only ever appends to it
    // (each append changes its size), so its parsed events are reused until a
    // stat says the file changed — by this process or any other on the same
    // mount. The inode catches a same-size replacement by rename (a restore,
    // a sync tool, an editor); an in-place same-size rewrite within one mtime
    // tick would still be missed. The stat is taken BEFORE the read, so a
    // write racing the read leaves a stale key and only forces a re-read.
    // A fresh index is built per call because callers fold records into it.
    const info = await stat(this.chainEventLogPath()).catch(() => null);
    const cached = this.chainEventCache;
    if (
      info &&
      cached &&
      cached.size === info.size &&
      cached.mtimeMs === info.mtimeMs &&
      cached.ino === info.ino
    ) {
      return buildTombstoneIndex(cached.events);
    }
    this.chainEventCache = undefined;
    let events: unknown[];
    try {
      events = await this.readChainEventLog();
      // Bounded: a log past the cap is read per check, as before, rather than
      // pinned in memory for the life of the process.
      if (info && info.size <= CHAIN_EVENT_CACHE_MAX_BYTES) {
        this.chainEventCache = { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, events };
      }
    } catch (err) {
      // Every publish consults this, so an unparseable log must not lock the
      // vault. The per-node records (forgotten stubs, tombstoned history
      // entries) still refuse what they cover; the log-only checks lapse
      // until it is repaired — say so rather than fail silently.
      console.warn(
        `[forget] .versions/chain_events.yaml is unreadable (${err instanceof Error ? err.message : String(err)}); ` +
          "vault-wide anti-resurrection checks are degraded until it is repaired",
      );
      events = [];
    }
    return buildTombstoneIndex(events);
  }

  /**
   * Verify one document's version chain (§8.4 steps 2-3), re-hashing its
   * keyframe and diff files. Returns the errors; empty means intact.
   *
   * Keyframe bytes are pre-loaded so the (synchronous) verifyDocumentChain
   * callback can re-hash them. Without this the keyframe content check is
   * skipped, and a tampered v{N}.md keyframe — canonical file + history.yaml
   * left intact — goes undetected. Keyframe files are small; the reads are
   * cheap, and the chain check still works when one is missing.
   *
   * Non-keyframe entries hash their change log, which now lives in a
   * v{N}.diff file rather than inline on the entry — pre-load those too, or
   * a tampered diff file goes unchecked exactly the way a tampered keyframe
   * used to.
   */
  async verifyHistoryChain(
    docId: string,
    history: DocumentHistory,
  ): Promise<VerificationReport["errors"]> {
    const keyframeContent = new Map<number, string>();
    const diffContent = new Map<number, string>();
    const cryptoErrors: VerificationReport["errors"] = [];
    for (const entry of history.versions) {
      try {
        if (entry.keyframe) {
          const content = await this.readKeyframe(docId, entry.version);
          if (content !== null) keyframeContent.set(entry.version, content);
        } else {
          const diff = await this.readDiff(docId, entry.version);
          if (diff !== null) diffContent.set(entry.version, diff);
        }
      } catch (err) {
        // A sealed artifact that fails GCM authentication was tampered with (or
        // sealed under another key): a finding for that version, and never a
        // silent skip — the artifact is also withheld from the chain check, so
        // it cannot count as verified.
        if (!(err instanceof ContextNestError)) throw err;
        if (err instanceof VaultLockedError || err instanceof WrongVaultKeyError) throw err;
        cryptoErrors.push({
          // Unreadable on disk (a directory, EACCES): its bytes match no hash.
          type: err instanceof CorruptHistoryError ? "content_hash_mismatch" : "decryption_failed",
          document: docId,
          version: entry.version,
          expected: entry.content_hash,
          actual: err.message,
        });
      }
    }
    const report = verifyDocumentChain(
      docId,
      history,
      (version) => keyframeContent.get(version) ?? null,
      (version) => diffContent.get(version) ?? null,
    );

    // The hash checks above prove each artifact matches what the history
    // RECORDS — not that the chain still REPLAYS. An import that overwrote
    // artifacts and rewrote their fingerprints to match (a grafted chain)
    // passes every hash check, yet applying its diffs breaks partway and the
    // version reads as empty. So: rebuild every recorded version from the
    // same pre-loaded bytes and report each one that cannot be rebuilt.
    // Tombstoned versions are skipped — their content was erased on purpose
    // (§6.3.2), which is not damage. A grafted history can record the same
    // version number twice; audit each number once.
    const rebuildErrors: VerificationReport["errors"] = [];
    const audited = new Set<number>();
    for (const entry of history.versions) {
      if (entry.tombstone || audited.has(entry.version)) continue;
      audited.add(entry.version);
      try {
        await reconstructFromHistory(
          docId,
          history,
          entry.version,
          (version) => keyframeContent.get(version) ?? null,
          (version) => diffContent.get(version) ?? null,
        );
      } catch (err) {
        rebuildErrors.push({
          type: "version_unreconstructable",
          document: docId,
          version: entry.version,
          expected: null,
          actual: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return [...cryptoErrors, ...report.errors, ...rebuildErrors];
  }

  /**
   * Integrity verdict for ONE document about to be served to an agent: the
   * per-document subset of `verifyVaultIntegrity` — `body_drift` (live body vs
   * its frontmatter checksum), and `content_hash_mismatch` /
   * `chain_hash_mismatch` / `unreadable_history` in its own version chain.
   *
   * Returns `undefined` when nothing failed — including a document with no
   * checksum or no history yet, which is unverified rather than tampered.
   * Never throws for an integrity problem: a failing document is still served
   * (it is the document asked about); the verdict rides along so the agent is
   * told not to trust its values.
   *
   * Cost: the drift check hashes the body already in memory. The chain check
   * reads history.yaml and is cached against the digest of its bytes, so the
   * keyframe/diff re-hash runs once per document version, not once per read.
   * Limitation: a keyframe/diff file tampered AFTER its version was verified
   * in this process is caught by `ctx verify`, not here, until history.yaml
   * next changes. Checkpoint cross-chain checks stay vault-level (`ctx verify`).
   */
  async verifyServedDocument(
    doc: ContextNode,
    options: {
      /**
       * false = chain check only. For content served FROM the history (a
       * reconstructed past version) rather than from the live file, whose
       * body is not what is being served.
       */
      checkBody?: boolean;
    } = {},
  ): Promise<IntegrityFailure | undefined> {
    const checks = new Set<string>();

    // rawContent is empty on synthesized nodes (e.g. a CLI rebuild of a get
    // payload); no bytes means nothing to compare, not a mismatch.
    if (
      options.checkBody !== false &&
      doc.rawContent &&
      detectDrift(doc.rawContent, doc.frontmatter.checksum).drifted
    ) {
      checks.add("body_drift");
    }

    // Deliberately NOT readHistory(): the cache is keyed on the raw bytes,
    // which readHistory does not expose. The failure mapping mirrors it —
    // ENOENT = no history (unverified, not failed); any other read error, a
    // YAML error or a schema failure (readHistory's CorruptHistoryError cases)
    // = unreadable_history, which is also what verifyVaultIntegrity reports.
    // Keep the two in step if readHistory gains a new failure case.
    let historyText: string | null = null;
    try {
      historyText = await readFile(this.historyPath(doc.id), "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") checks.add("unreadable_history");
    }
    if (historyText !== null) {
      const digest = sha256(historyText);
      let cached = this.historyVerdicts.get(doc.id);
      if (!cached || cached.digest !== digest) {
        let errors: VerificationReport["errors"];
        const parsed = (() => {
          try {
            return documentHistorySchema.safeParse(yaml.load(historyText!));
          } catch {
            return null;
          }
        })();
        if (!parsed || !parsed.success) {
          errors = [
            { type: "unreadable_history", document: doc.id, expected: null, actual: "unparseable" },
          ];
        } else {
          errors = await this.verifyHistoryChain(doc.id, parsed.data as DocumentHistory);
        }
        cached = { digest, errors };
        this.historyVerdicts.set(doc.id, cached);
      }
      for (const e of cached.errors) checks.add(e.type);
    }

    if (checks.size === 0) return undefined;
    return { status: "failed", checks: [...checks], warning: INTEGRITY_WARNING };
  }

  /**
   * Return the most recent keyframe content for a document, if any.
   * Walks the history backward looking for the last `keyframe: true` entry
   * with an extant `v{N}.md` file. Returns `null` for legacy docs with no
   * history or no keyframes on disk.
   */
  async readLatestApprovedKeyframe(
    id: string,
  ): Promise<{ version: number; content: string } | null> {
    const history = await this.readHistory(id);
    if (!history || history.versions.length === 0) return null;
    for (let i = history.versions.length - 1; i >= 0; i--) {
      const entry = history.versions[i];
      if (!entry.keyframe) continue;
      const content = await this.readKeyframe(id, entry.version);
      if (content !== null) {
        return { version: entry.version, content };
      }
    }
    return null;
  }

  /**
   * Write a document to disk.
   *
   * With `{ exclusive: true }` the write is fail-if-exists (O_EXCL) so a
   * create-and-write is atomic: two concurrent creates for the same id can't
   * both pass a separate exists-check and clobber each other (TOCTOU). The
   * loser gets DOCUMENT_ALREADY_EXISTS. Default (overwrite) is unchanged.
   */
  async writeDocument(
    id: string,
    content: string,
    options: { exclusive?: boolean } = {},
  ): Promise<void> {
    assertNotMachineryPath(id);
    await assertResolvesOutsideMachinery(this.root, id);
    const filePath = join(this.root, `${id}.md`);
    const onDisk = await this.sealText(id, "doc", content);
    await this.markPending(id);
    try {
      await writeInDir(dirname(filePath), () =>
        writeFile(filePath, onDisk, {
          encoding: "utf-8",
          ...(options.exclusive ? { flag: "wx" } : {}),
        }),
      );
    } catch (err) {
      if (options.exclusive && (err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ContextNestError(`Document "${id}" already exists`, "DOCUMENT_ALREADY_EXISTS");
      }
      throw err;
    }
  }

  /**
   * Write a file into the vault VERBATIM at a caller-given relative path.
   *
   * For ingesting an existing vault — a folder or archive a user is importing.
   * Those bytes must land exactly as they arrived: the frontmatter is the
   * source's own (`version`, `checksum`, custom keys a synthesized draft would
   * drop), and not every file is a document — `.versions/<doc>/history.yaml`
   * is what makes an imported version chain reconstruct at all. So this writes
   * what it is given and parses nothing.
   *
   * Path safety is the whole risk surface here, since the path comes from
   * outside: `..` and absolute paths are rejected so an import cannot write
   * outside the vault root.
   */
  async writeVaultFile(relPath: string, content: string): Promise<void> {
    const filePath = this.vaultFilePath(relPath);
    await mkdir(dirname(filePath), { recursive: true });
    // Encrypted vault: an import lands sealed like any other write. Verbatim
    // still holds for the PLAINTEXT — it is what gets sealed, byte for byte, so
    // every hash the source recorded keeps verifying.
    let onDisk: string | Uint8Array = content;
    if ((await this.isEncrypted()) && !isArmoredText(content)) {
      const target = kindForVaultPath(relPath);
      if (/\.pdf$/i.test(relPath)) {
        // A sidecar or its archive: sealed as bytes, as writeVaultBinary does.
        const bytes = Buffer.from(content, "utf-8");
        if (!isSealedBinary(bytes)) onDisk = await this.sealBytes(relPath.replace(/\.[^./\\]+$/, ""), bytes);
      } else if (target) {
        onDisk = await this.sealText(target.docId, target.kind, content);
      } else if (/(^|\/)\.versions\/[^/]+\/history\.yaml$/.test(relPath.replace(/\\/g, "/"))) {
        const norm = relPath.replace(/\\/g, "/");
        const m = /^(?:(.*)\/)?\.versions\/([^/]+)\/history\.yaml$/.exec(norm)!;
        const docId = m[1] ? `${m[1]}/${m[2]}` : m[2];
        const parsed = documentHistorySchema.safeParse(yaml.load(content));
        if (parsed.success) {
          const history = parsed.data as DocumentHistory;
          const versions: VersionEntry[] = [];
          for (const v of history.versions) versions.push(await this.sealEntry(docId, v));
          onDisk = yaml.dump({ ...history, versions }, { lineWidth: -1, noRefs: true });
        }
      }
    }
    const rel = relPath.replace(/\\/g, "/");
    if (rel.endsWith(".md")) await this.markPending(rel.slice(0, -3));
    await writeFile(filePath, onDisk, typeof onDisk === "string" ? "utf-8" : undefined);
  }

  /**
   * Whether a vault-relative path already holds a file. Same path guard as
   * `writeVaultFile`, so an import can plan where a batch lands before it
   * writes anything, and never overwrites what it did not write.
   *
   * A path that escapes the vault reads as absent rather than throwing —
   * planning must not sink a whole batch over one bad path. `writeVaultFile`
   * is the guard that actually refuses it, so the caller sees that path fail
   * on its own. Do not read a `false` here as "safe to write".
   */
  /**
   * The entry names of a vault folder (`""` is the root), as the file system
   * spells them; empty when there is none. Same path guard.
   */
  async vaultEntryNames(relDir: string): Promise<string[]> {
    try {
      return await readdir(relDir === "" ? this.root : this.vaultFilePath(relDir));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return [];
      throw err;
    }
  }

  async hasVaultFile(relPath: string): Promise<boolean> {
    try {
      await access(this.vaultFilePath(relPath));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Write BYTES into the vault at a vault-relative path — the binary twin of
   * {@link writeVaultFile}, behind the same path guard (`..` and absolute
   * paths refused). Durable: written to a temp file, flushed, then renamed
   * over the target, so a crash never leaves a torn file that a `pdf.sha256`
   * would then report as tampering.
   *
   * For declared binary sidecars (a pdf node's `<id>.pdf`, §1.11). Nothing
   * here makes a binary a node — discovery reads `.md` only.
   */
  async writeVaultBinary(relPath: string, bytes: Uint8Array): Promise<void> {
    const filePath = this.vaultFilePath(relPath);
    await mkdir(dirname(filePath), { recursive: true });
    const docId = relPath.replace(/\\/g, "/").replace(/\.[^./]+$/, "");
    await this.writeFileDurable(filePath, await this.sealBytes(docId, bytes));
  }

  /**
   * Read a vault file's bytes — decrypted in memory for a sealed sidecar in an
   * encrypted vault. Same path guard as {@link writeVaultBinary}.
   */
  async readVaultBinary(relPath: string): Promise<Buffer> {
    return this.openBytes(await readFile(this.vaultFilePath(relPath)), relPath);
  }

  /**
   * Remove a vault file. Same path guard. Returns false when there was nothing
   * to remove rather than throwing — removal is idempotent.
   */
  async removeVaultFile(relPath: string): Promise<boolean> {
    try {
      await unlink(this.vaultFilePath(relPath));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  /** Directory holding a document's version artifacts. */
  private versionsDir(docId: string): string {
    return join(this.root, dirname(docId), ".versions", basename(docId));
  }

  /**
   * Preserve a pdf node's binary in its version history, content-addressed:
   * `.versions/<doc>/<sha256-hex>.pdf` (§6.1, §1.11). Called with the PRIOR
   * sidecar before a new one replaces it, so every version's `pdf.sha256`
   * still names bytes that exist.
   *
   * Idempotent: a file already at that name is left alone — same name, same
   * bytes, unless it was tampered with, which verification reports instead of
   * this call silently repairing. Returns the archived file's absolute path.
   */
  async archivePdfBinary(docId: string, bytes: Uint8Array): Promise<string> {
    const hex = sha256Bytes(bytes).slice("sha256:".length);
    const dir = this.versionsDir(docId);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${hex}.pdf`);
    try {
      await access(path);
      return path;
    } catch {
      // Not archived yet.
    }
    await this.writeFileDurable(path, await this.sealBytes(docId, bytes));
    return path;
  }

  /**
   * Bytes of an archived pdf binary by its `sha256:<hex>` (or bare hex), or
   * null when the history holds no such binary.
   */
  async readArchivedPdf(docId: string, sha256: string): Promise<Buffer | null> {
    const hex = sha256.replace(/^sha256:/, "");
    if (!/^[a-f0-9]{64}$/.test(hex)) return null;
    try {
      const raw = await readFile(join(this.versionsDir(docId), `${hex}.pdf`));
      return await this.openBytes(raw, `${docId} archived pdf ${hex}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /**
   * Re-hash every pdf node's binaries (§8.4): the live sidecar against the
   * `pdf.sha256` in the node's frontmatter, and each archived prior binary
   * against the hash that names it. A sidecar swapped on disk without a new
   * version therefore surfaces as `sidecar_drift`; one that is gone as
   * `sidecar_missing`.
   *
   * `docs` lets a caller that already discovered the vault skip a second walk.
   */
  async verifyPdfSidecars(docs?: ContextNode[]): Promise<VerificationReport["errors"]> {
    const errors: VerificationReport["errors"] = [];
    const nodes =
      docs ??
      (await this.discoverDocuments({
        includeRetired: true,
        onUnreadable: (id, reason) => errors.push({ type: "unreadable_document", document: id, expected: null, actual: reason }),
      }));
    for (const doc of nodes) {
      const pdf = doc.frontmatter.pdf;
      if (doc.frontmatter.type !== "pdf" || !pdf || typeof pdf.file !== "string") continue;
      // A forgotten pdf node's binaries were erased with the rest of its
      // content (§6.3); the stub keeps the block only as a record of hashes.
      if (doc.frontmatter.status === "forgotten") continue;
      let bytes: Buffer | null = null;
      try {
        bytes = await this.readVaultBinary(pdf.file);
      } catch (err) {
        errors.push({
          type: "sidecar_missing",
          document: doc.id,
          expected: typeof pdf.sha256 === "string" ? pdf.sha256 : null,
          actual:
            (err as NodeJS.ErrnoException).code === "ENOENT"
              ? `no file at ${pdf.file}`
              : `unreadable ${pdf.file}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      if (bytes) {
        const actual = sha256Bytes(bytes);
        if (actual !== pdf.sha256) {
          errors.push({
            type: "sidecar_drift",
            document: doc.id,
            expected: typeof pdf.sha256 === "string" ? pdf.sha256 : null,
            actual,
          });
        }
      }

      let archived: string[] = [];
      try {
        archived = (await readdir(this.versionsDir(doc.id))).filter((n) =>
          /^[a-f0-9]{64}\.pdf$/.test(n),
        );
      } catch {
        // No version history yet.
      }
      for (const name of archived.sort()) {
        const expected = `sha256:${name.slice(0, 64)}`;
        let actual: string;
        try {
          actual = sha256Bytes(
            await this.openBytes(await readFile(join(this.versionsDir(doc.id), name)), `${doc.id} archived ${name}`),
          );
        } catch (err) {
          // One unreadable entry is a finding about that entry, not a reason
          // to abandon verifying the rest of the vault.
          errors.push({
            type: "sidecar_missing",
            document: doc.id,
            expected,
            actual: `unreadable archived binary ${name}: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        if (actual !== expected) {
          errors.push({ type: "sidecar_drift", document: doc.id, expected, actual });
        }
      }
    }
    return errors;
  }

  /** Resolve a caller-given vault-relative path, refusing anything that escapes. */
  private vaultFilePath(relPath: string): string {
    const segments = String(relPath ?? "")
      .split(/[/\\]/)
      .filter(Boolean);
    if (
      segments.length === 0 ||
      isAbsolute(relPath) ||
      segments.some((seg) => seg === "..")
    ) {
      throw new ContextNestError(
        `Invalid vault file path "${relPath}": must be a relative path inside the vault.`,
        "INVALID_DOCUMENT_ID",
      );
    }
    return join(this.root, ...segments);
  }

  /**
   * Rewrite a document's frontmatter in place. Cuts no version, and the checksum
   * covers the body alone, so the drift scanner sees nothing. An `undefined`
   * value drops the key.
   */
  async patchFrontmatter(node: ContextNode, patch: Partial<Frontmatter>): Promise<ContextNode> {
    const next = { ...node, frontmatter: { ...node.frontmatter, ...patch } };
    await this.writeDocument(node.id, serializeDocument(next));
    return next;
  }

  /** Carry a document's version artifacts to a new id. A document with none is fine. */
  async moveHistory(from: string, to: string): Promise<void> {
    assertNotMachineryPath(to);
    await assertResolvesOutsideMachinery(this.root, to);
    for (const id of [from, to]) {
      this.historyVerdicts.delete(id);
      this.markHistoryTouched(id);
    }
    const target = this.versionsDir(to);
    await mkdir(dirname(target), { recursive: true });
    try {
      await rename(this.versionsDir(from), target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  /**
   * Delete a document and its version history from the vault — and, for a pdf
   * node, its binary sidecar (archived prior binaries go with `.versions/`).
   */
  async deleteDocument(id: string): Promise<void> {
    assertNotMachineryPath(id);
    await assertResolvesOutsideMachinery(this.root, id);
    // Drop the cached serve-path verdict with the document it describes.
    this.historyVerdicts.delete(id);
    this.markHistoryTouched(id);
    const filePath = join(this.root, `${id}.md`);
    // A pdf node owns the binary beside it (§1.11): find it BEFORE the .md —
    // the only record of it — is gone. Only the node's own `<id>.pdf` is ever
    // removed; a block naming some other path is invalid (§13 rule 26), and
    // deleting a file on the say-so of an invalid block is how a node would
    // delete another node's binary.
    let sidecar: string | null = null;
    try {
      const raw = await this.readText(filePath, "doc", id);
      const fm = parseDocument(filePath, raw, id).frontmatter;
      if (fm.type === "pdf" && fm.pdf?.file) {
        // Compared against the on-disk spelling: on a case-insensitive
        // filesystem the caller may have reached `nodes/Report.md` as
        // `nodes/report` (#117). The caller's spelling still counts, for a
        // node written before #117 that recorded it — both name this node's
        // own file. Never a case-folded compare: on a case-sensitive
        // filesystem that could name another node's binary.
        const onDisk = await this.resolveDocumentIdCasing(id);
        if (fm.pdf.file === `${onDisk}.pdf` || fm.pdf.file === `${id}.pdf`) {
          sidecar = fm.pdf.file;
        }
      }
    } catch {
      // Missing or unparseable: the unlink below reports the former, and an
      // unparseable file declares no sidecar.
    }
    await this.markPending(id);
    try {
      await unlink(filePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DocumentNotFoundError(id);
      }
      throw err;
    }

    // Clean up version history if it exists
    const docName = basename(id);
    const docDir = dirname(id);
    const versionsDir = join(this.root, docDir, ".versions", docName);
    try {
      await rm(versionsDir, { recursive: true });
    } catch {
      // No version history to clean up
    }

    if (sidecar) await this.removeVaultFile(sidecar);
  }

  /**
   * Batch-read documents by ID. Only loads bodies for requested IDs.
   * Parallelizes reads for performance. Missing documents are silently skipped.
   */
  async readDocuments(ids: string[]): Promise<Map<string, ContextNode>> {
    // Reads run in parallel, but the map is filled afterwards in `ids` order:
    // inserting as each read settles made result order depend on filesystem
    // timing, so the same query could return the same set in a different order.
    const docs = await Promise.all(
      ids.map(async (id) => {
        try {
          return await this.readDocument(id);
        } catch {
          // Skip missing documents (may have been deleted since index was built)
          return null;
        }
      }),
    );
    const results = new Map<string, ContextNode>();
    ids.forEach((id, i) => {
      const doc = docs[i];
      if (doc) results.set(id, doc);
    });
    return results;
  }

  /**
   * Read CONTEXT.md vault identity file (§1.2).
   */
  async readContextMd(): Promise<string | null> {
    try {
      return await readFile(join(this.root, "CONTEXT.md"), "utf-8");
    } catch {
      return null;
    }
  }

  /**
   * Read .context/config.yaml (§11.1).
   */
  async readConfig(): Promise<NestConfig | null> {
    try {
      const content = await readFile(
        join(this.root, ".context", "config.yaml"),
        "utf-8",
      );
      return parseConfig(content);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  /**
   * Read context.yaml (§5).
   */
  async readContextYaml(): Promise<ContextYaml | null> {
    try {
      const raw = await readFile(
        join(this.root, "context.yaml"),
        "utf-8",
      );
      const content = await this.openText(raw, "index", "context.yaml");
      return yaml.load(content) as ContextYaml;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      // An index that will not open (sealed under a key this vault does not
      // hold) is just stale: report "no index" so the caller regenerates it,
      // exactly as for a missing file.
      if (err instanceof DecryptionFailedError) return null;
      throw err;
    }
  }

  /**
   * Write context.yaml.
   */
  async writeContextYaml(data: ContextYaml): Promise<void> {
    const content = "# Auto-generated. Do not edit manually.\n" + yaml.dump(data, {
      lineWidth: -1,
      noRefs: true,
      sortKeys: false,
    });
    await writeFile(join(this.root, "context.yaml"), await this.sealText("", "index", content), "utf-8");
  }

  /**
   * Read the vault manifest (manifest.ts). A cache: missing, unreadable, or
   * written in another format all read as `null`, and the caller crawls.
   */
  async readManifest(): Promise<Manifest | null> {
    try {
      const path = join(this.root, MANIFEST_DIR, MANIFEST_FILE);
      // Untrusted and parsed whole: a file past the cap is not read at all.
      if ((await stat(path)).size > MANIFEST_MAX_BYTES) return null;
      const raw = await readFile(path, "utf-8");
      const data = parseManifest(await this.openText(raw, "index", "manifest"));
      return data?.format === MANIFEST_FORMAT && data.documents && typeof data.documents === "object" ? data : null;
    } catch {
      return null;
    }
  }

  /**
   * The manifest, only if it still describes the vault: written against one
   * of `heads` (checkpoint numbers) and alongside the context.yaml on disk. A
   * writer that does not keep the manifest (an older engine, a restore) moves
   * one or the other, and the caller crawls instead.
   *
   * This guards against OTHER WRITERS, not tampering: `generated_at` is a
   * timestamp read from one line of context.yaml, so a hand edit that keeps
   * that line passes. Tampering with the manifest itself is caught by
   * parseManifest (it can only cost a crawl); documents edited by hand are
   * what `verify` reports as `stale_index`.
   */
  async currentManifest(heads: number[]): Promise<Manifest | null> {
    if (this.options.manifest) {
      // The host's record is current by contract: no stamps to compare.
      const documents = await this.options.manifest();
      return documents
        ? { format: MANIFEST_FORMAT, checkpoint: heads[0] ?? 0, index_generated_at: "", documents }
        : null;
    }
    if (!manifestEnabled()) return null; // POC switch (manifest.ts)
    const manifest = await this.readManifest();
    if (!manifest || !heads.includes(manifest.checkpoint)) return null;
    if (manifest.layout !== (await this.detectLayout())) return null;
    return (await this.readIndexGeneratedAt()) === manifest.index_generated_at ? manifest : null;
  }

  /**
   * context.yaml's `generated_at`, from its own line: parsing the whole index
   * (it lists every document and edge) to compare one stamp cost more than the
   * write it guards. Anything unreadable is `null`.
   */
  private async readIndexGeneratedAt(): Promise<string | null> {
    try {
      const raw = await readFile(join(this.root, "context.yaml"), "utf-8");
      const line = (await this.openText(raw, "index", "context.yaml")).match(/^generated_at:.*$/m)?.[0];
      const value = line ? (yaml.load(line) as { generated_at?: unknown } | null)?.generated_at : undefined;
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }

  /**
   * Bring `manifest` up to date for `ids`, and for every id written since the
   * last index update (the pending list), by re-reading their FOLDERS the way
   * the crawl reads them: on-disk spelling of every id, the layout's patterns,
   * the same exclusions. A per-id read would key a case-variant id twice and
   * index files the crawl never lists. Returns each folder's documents (for
   * its INDEX.md); `onUnreadable` hears what the crawl would have skipped.
   *
   * ponytail: a folder deleted outright under a case-variant spelling keeps
   * its stale keys until `ctx index`; resolve the parent's spelling if seen.
   */
  async refreshManifest(
    manifest: Manifest,
    ids: Iterable<string>,
    onUnreadable?: (id: string, reason: string) => void,
  ): Promise<{ folders: Map<string, ContextNode[]>; pendingBytes: number }> {
    const pending = await this.readPending();
    if (this.options.manifest) {
      // The host's record already holds these writes: each changed folder's
      // documents come from it, not from a read of the folder.
      const wanted = new Set([...ids, ...pending.ids].map(folderOfId));
      const read = new Map<string, ContextNode[]>();
      for (const doc of manifestDocuments(manifest)) {
        const folder = folderOfId(doc.id);
        if (!wanted.has(folder)) continue;
        if (!read.has(folder)) read.set(folder, []);
        read.get(folder)!.push(doc);
      }
      return { folders: read, pendingBytes: pending.bytes };
    }
    const spelled = new Set([...ids, ...pending.ids].map(folderOfId));
    // Each folder as the crawl knows it: where it really is under the vault
    // root. An 8.3 short name, a case variant or a link to an in-layout folder
    // names the real folder (which is re-read); a link into `.versions` or out
    // of the vault names no crawlable folder (nothing is read or written
    // through it). A folder that is gone keeps its spelling, case-resolved as
    // far as its parents exist, so its stale entries are dropped.
    const realRoot = await realpath(this.root).catch(() => this.root);
    const folders = new Set<string>();
    for (const folder of spelled) {
      if (!folder) {
        folders.add("");
        continue;
      }
      const real = await realpath(join(this.root, ...folder.split("/"))).catch(() => null);
      if (real) {
        const rel = relative(realRoot, real);
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) folders.add(rel.split(sep).join("/"));
        continue;
      }
      folders.add(await resolveIdCasing(folder, (relDir) =>
        readdir(relDir ? join(this.root, ...relDir.split("/")) : this.root), ""));
    }
    const read = new Map<string, ContextNode[]>();
    for (const folder of folders) {
      const docs = (await this.folderInLayout(folder))
        ? await this.discoverDocuments({ includeRetired: true, folder, recursive: false, onUnreadable })
        : [];
      for (const id of Object.keys(manifest.documents)) {
        if (folderOfId(id) === folder) delete manifest.documents[id];
      }
      for (const doc of docs) manifest.documents[doc.id] = manifestEntry(doc);
      if (docs.length) read.set(folder, docs);
    }
    return { folders: read, pendingBytes: pending.bytes };
  }

  /**
   * Whether the full crawl reads this folder's own files: its layout's
   * patterns, no dot or `node_modules` segment. Judged on the REAL folder
   * (refreshManifest resolves links and short names first), so `VERSIO~1`
   * pointing at sealed history is judged as `.versions`.
   */
  private async folderInLayout(folder: string): Promise<boolean> {
    if (folder.split("/").some((s) => s.startsWith(".") || s === "node_modules")) return false;
    if ((await this.detectLayout()) !== "structured") return true;
    const top = folder.split("/")[0];
    return folder === "" || top === "nodes" || top === "sources";
  }

  /**
   * The pending list when the host keeps the manifest: the host's record has
   * every write, but a write that skipped its index update (a crash, an
   * unpublished import) still owes its folder an INDEX.md rewrite. In memory —
   * a file would cost a round trip per write on a network mount.
   *
   * ponytail: lost on restart, so that folder's INDEX.md stays stale until its
   * next write or `ctx index`; persist it if hosts start serving INDEX.md.
   */
  private readonly hostPending: string[] = [];

  private pendingPath(): string {
    return join(this.root, MANIFEST_DIR, "pending");
  }

  /**
   * Note, BEFORE a document file changes, that the manifest's entry for it may
   * be wrong until an index update re-reads it. A write that never reaches one
   * (a crash, an import that publishes nothing) is caught by the next. With no
   * manifest directory there is no manifest to go stale.
   */
  private async markPending(id: string): Promise<void> {
    if (this.options.manifest) {
      this.hostPending.push(id);
      return;
    }
    if (!manifestEnabled()) return;
    await appendFile(this.pendingPath(), `${id}\n`).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
  }

  /** The pending ids, and how many bytes of the list they took — what a later {@link dropPending} may remove. */
  private async readPending(): Promise<{ ids: string[]; bytes: number }> {
    // With a host manifest each entry counts as one "byte".
    if (this.options.manifest) return { ids: [...this.hostPending], bytes: this.hostPending.length };
    const raw = await readFile(this.pendingPath()).catch(() => Buffer.alloc(0));
    return { ids: raw.toString("utf-8").split("\n").filter(Boolean), bytes: raw.length };
  }

  /**
   * Remove the first `bytes` of the pending list: the ids a manifest now on
   * disk covers. Never the whole file — an id appended after they were read
   * (a write racing an unlocked rebuild) is not covered, and must stay.
   */
  private async dropPending(bytes: number): Promise<void> {
    if (bytes === 0) return;
    if (this.options.manifest) {
      this.hostPending.splice(0, bytes);
      return;
    }
    const raw = await readFile(this.pendingPath()).catch(() => null);
    if (!raw) return;
    const rest = raw.subarray(bytes);
    if (rest.length === 0) await unlink(this.pendingPath()).catch(() => {});
    else await writeFile(this.pendingPath(), rest);
  }

  /** Write the vault manifest atomically, sealed like context.yaml, in a directory git ignores. */
  async writeManifest(manifest: Manifest): Promise<void> {
    // The host keeps its own record; the POC switch (manifest.ts) off writes nothing.
    if (this.options.manifest || !manifestEnabled()) return;
    const dir = join(this.root, MANIFEST_DIR);
    const content = await this.sealText("", "index", serializeManifest({ ...manifest, layout: await this.detectLayout() }));
    const write = () => this.writeFileDurable(join(dir, MANIFEST_FILE), content);
    // The directory is made (with its .gitignore) only when missing: an
    // up-front mkdir is a round trip per write on a network mount.
    try {
      await write();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, ".gitignore"), "*\n");
      await write();
    }
  }

  /**
   * Read document history from .versions/{docName}/history.yaml (§6.2).
   *
   * `null` means "this document has no history yet" and nothing else. A file
   * that is present but unreadable raises {@link CorruptHistoryError}.
   *
   * The distinction is load-bearing. Every write path reads this, and each one
   * treats `null` as a brand-new document; because history.yaml is rewritten
   * whole rather than appended to, a corrupt file that read as `null` was
   * silently replaced by a two-entry history on the next publish — orphaning the
   * recorded versions' keyframe/diff files and taking `reconstruct` with them.
   */
  async readHistory(docId: string, opts: ReadLimit = {}): Promise<DocumentHistory | null> {
    let content: string;
    try {
      content = await readHistoryFile(this.historyPath(docId), opts, docId);
    } catch (err) {
      // Absent is the only benign case. Present-but-unreadable (EACCES, EISDIR,
      // an I/O error) must not read as a fresh document either.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      // Already ours (over the read limit): one message, not wrapped twice.
      if (err instanceof CorruptHistoryError) throw err;
      throw new CorruptHistoryError(
        docId,
        err instanceof Error ? err.message : String(err),
        err,
      );
    }

    let raw: unknown;
    try {
      raw = yaml.load(content);
    } catch (err) {
      throw new CorruptHistoryError(
        docId,
        err instanceof Error ? err.message : String(err),
      );
    }

    const result = documentHistorySchema.safeParse(raw);
    if (!result.success) {
      throw new CorruptHistoryError(
        docId,
        `failed schema validation (${result.error.issues[0]?.message ?? "unknown issue"})`,
      );
    }
    return this.openHistoryFields(docId, result.data as DocumentHistory);
  }

  /**
   * Move a document's unreadable history.yaml aside, returning its new name.
   *
   * Frees the canonical name so the next write can start a readable chain,
   * without destroying the only record of the old one. Pair it with
   * {@link maxRecordedVersion}: numbering must still clear whatever the
   * quarantined chain sealed, or the fresh chain reuses version numbers and
   * collides with the artifacts already on disk.
   */
  async quarantineHistory(docId: string): Promise<string> {
    this.markHistoryTouched(docId);
    return quarantine(this.historyPath(docId));
  }

  /**
   * Highest version this document has a sealed artifact for on disk.
   *
   * Read from the `v{N}.md` / `v{N}.diff` files rather than history.yaml, so it
   * still answers when the history is missing or unparseable — which is exactly
   * when it is needed. Returns 0 for a document with no artifacts.
   */
  async maxRecordedVersion(docId: string): Promise<number> {
    const dir = join(this.root, dirname(docId), ".versions", basename(docId));
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return 0;
    }
    let max = 0;
    for (const name of entries) {
      const match = /^v(\d+)\.(md|diff)$/.exec(name);
      if (match) max = Math.max(max, Number(match[1]));
    }
    return max;
  }

  /**
   * Durable write for the hash-chain files: write a sibling temp file, flush it
   * to disk, then rename over the target.
   *
   * A plain `writeFile` truncates and extends in place. If the process dies (or
   * the machine loses power) after the metadata grows but before the data is
   * flushed, the file comes back zero-filled — the "null byte is not allowed in
   * input" YAMLException seen from `findAllHistories`. Reserved for
   * history.yaml and the checkpoint chain's segments: they are the integrity
   * anchors, and a torn one is unrecoverable, unlike a regenerable index.
   *
   * The temp name is unique per call. A shared `{path}.tmp` would make
   * concurrent writers to the same target collide: both open and truncate the
   * same temp file, the first rename consumes it, and the second fails ENOENT.
   * That is not hypothetical — concurrent `writeHistory` calls on one document
   * overlap. Unique temps keep last-write-wins semantics instead of turning
   * that overlap into a throw.
   */
  private async writeFileDurable(path: string, content: string | Uint8Array): Promise<void> {
    const tmp = `${path}.${process.pid}.${++this.tmpWriteCounter}.tmp`;
    const handle = await open(tmp, "w");
    try {
      if (typeof content === "string") await handle.writeFile(content, "utf-8");
      else await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await renameWithRetry(tmp, path);
    } catch (err) {
      // Never leave the temp behind if the rename itself failed.
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  /** Absolute path of a document's history.yaml. */
  private historyPath(docId: string): string {
    return join(
      this.root,
      dirname(docId),
      ".versions",
      basename(docId),
      "history.yaml",
    );
  }

  /**
   * Rewrite a document's history.yaml in full.
   *
   * Only for the paths that genuinely MUTATE existing entries — re-anchoring a
   * version, moving inline patches into files. Recording a NEW version goes
   * through {@link appendVersionEntry}, which cannot touch the bytes of the
   * entries already on disk. Prefer that: a full rewrite is only ever as correct
   * as the object handed to it, and an object built from a bad read is how a
   * corrupt history silently became a two-entry one.
   *
   * `versions` is forced last so the serialized list stays open at the end of
   * the file for appending. Anything else here is a latent break in append.
   */
  async writeHistory(docId: string, history: DocumentHistory): Promise<void> {
    this.markHistoryTouched(docId);
    const { versions: plainVersions, ...rest } = history;
    const versions: VersionEntry[] = [];
    for (const v of plainVersions) versions.push(await this.sealEntry(docId, v));
    await mkdir(dirname(this.historyPath(docId)), { recursive: true });
    const content = yaml.dump(
      { ...rest, versions },
      { lineWidth: -1, noRefs: true },
    );
    await this.writeFileDurable(this.historyPath(docId), content);
  }

  /**
   * Record one new version by APPENDING it to history.yaml.
   *
   * The bytes of every previously recorded version are never reopened for
   * writing, so no bug in a caller — and no failed read — can drop them. That is
   * the difference between "we check before rewriting" and "there is nothing to
   * rewrite": the old full-rewrite path lost v1–v4 whenever the read that fed it
   * came back empty, and a guard on the read is only as good as the next code
   * path that forgets it.
   *
   * The file's header (`keyframe_interval` + the `versions:` key) belongs to
   * whichever caller CREATES the file, and it is written in the same operation
   * as that caller's own entry. Deciding on the header from an observed size
   * would be a check-then-act race: concurrent first-time appends each see an
   * empty file and each prepend a header, leaving two `versions:` keys and an
   * unparseable history (measured: ~70% of documents corrupted under load).
   * Exclusive create is what makes it exact — the OS picks one winner, and it
   * holds across processes, which an in-process lock would not.
   *
   * Every write goes out under O_APPEND and is fsynced. `writeHistory` keeps
   * `versions` last so the list stays open at EOF for these appends.
   */
  async appendVersionEntry(
    docId: string,
    entry: VersionEntry,
    keyframeInterval: number,
  ): Promise<void> {
    this.markHistoryTouched(docId);
    const path = this.historyPath(docId);

    // One list item, indented to sit under `versions:`. Indenting a whole YAML
    // document by a fixed amount keeps it valid, including multi-line scalars.
    const block = yaml
      .dump([await this.sealEntry(docId, entry)], { lineWidth: -1, noRefs: true })
      .split("\n")
      .map((line) => (line.length > 0 ? `  ${line}` : line))
      .join("\n");
    const header = `keyframe_interval: ${keyframeInterval}\nversions:\n`;

    // Create-and-write in one shot. Exactly one caller can win `wx`, so exactly
    // one header is ever written — and it lands together with its entry, so the
    // file is never left as a header with no versions under it.
    try {
      const created = await writeInDir(dirname(path), () => open(path, "wx"));
      try {
        await created.write(header + block);
        await created.sync();
      } finally {
        await created.close();
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    const handle = await open(path, "a");
    try {
      // The file exists. A zero-length one normally means an external
      // truncation, so write the header rather than append into a headerless
      // file.
      //
      // Known residual window: the winner's `wx` open creates a 0-byte file and
      // resolves BEFORE its write lands, so a loser that gets EEXIST, reopens
      // and stats inside that gap would also see 0 and also write a header,
      // giving two `versions:` keys. Not closed here because it needs the loser
      // to complete three threadpool round-trips inside the winner's single
      // queued write, and it did not occur in 60 rounds of 32-way contention on
      // a single new file (nor 1200 docs of 3-way). If it ever does, the result
      // is an unparseable history — loud (CorruptHistoryError), not silent — and
      // the fix is to have the loser re-stat with a bounded wait instead of
      // trusting the first observation.
      const { size } = await handle.stat();
      await handle.write(size === 0 ? header + block : block);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /**
   * Read a keyframe version file.
   */
  async readKeyframe(docId: string, version: number, opts: ReadLimit = {}): Promise<string | null> {
    const docName = basename(docId);
    const docDir = dirname(docId);
    const keyframePath = join(
      this.root,
      docDir,
      ".versions",
      docName,
      `v${version}.md`,
    );
    let raw: string;
    try {
      raw = await readHistoryFile(keyframePath, opts, docId);
    } catch (err) {
      return missingArtifact(err, docId);
    }
    // Decryption errors propagate on purpose: a keyframe that cannot be opened
    // must never read as "no keyframe" — that is how a verify passes silently.
    return this.openText(raw, "keyframe", `${docId} v${version} keyframe`);
  }

  /**
   * Write a version artifact (`v{N}.md` / `v{N}.diff`).
   *
   * Sealed versions are immutable: the artifact's bytes are hashed into
   * `content_hash` and chained, so overwriting one destroys the only copy of
   * that version's content AND silently breaks the chain. The default refuses,
   * via an exclusive create rather than an exists-check, so two writers cannot
   * race past the guard. Repair paths that must genuinely re-anchor an artifact
   * opt in with `overwrite`.
   */
  private async writeVersionArtifact(
    docId: string,
    version: number,
    fileName: string,
    content: string,
    overwrite: boolean,
  ): Promise<void> {
    const docName = basename(docId);
    const docDir = dirname(docId);
    const dir = join(this.root, docDir, ".versions", docName);
    const path = join(dir, fileName);
    content = await this.sealText(docId, fileName.endsWith(".diff") ? "diff" : "keyframe", content);

    if (overwrite) {
      await writeInDir(dir, () => this.writeFileDurable(path, content));
      return;
    }

    let handle;
    try {
      handle = await writeInDir(dir, () => open(path, "wx"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new VersionArtifactExistsError(docId, version, fileName);
      }
      throw err;
    }
    try {
      await handle.writeFile(content, "utf-8");
      // Flush before the history entry that hashes this content is recorded.
      // history.yaml is fsynced; without this the artifact it points at could
      // still be in the page cache, so a power loss could leave a durable entry
      // referencing truncated or missing content.
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /**
   * Write a keyframe version file. Refuses to overwrite a sealed one unless
   * `options.overwrite` is set — see {@link writeVersionArtifact}.
   */
  async writeKeyframe(
    docId: string,
    version: number,
    content: string,
    options: { overwrite?: boolean } = {},
  ): Promise<void> {
    await this.writeVersionArtifact(
      docId,
      version,
      `v${version}.md`,
      content,
      options.overwrite ?? false,
    );
  }

  /**
   * Read the change log for a non-keyframe version — the unified diff taking
   * v{version-1} to v{version}, stored beside the keyframes as v{version}.diff.
   *
   * Returns null when there is no diff file. Histories written before diffs
   * were externalized carry the patch inline on the version entry instead, so
   * callers fall back to `entry.diff` (see VersionManager.reconstructVersion) —
   * that fallback is what keeps pre-existing nests readable without migration.
   */
  async readDiff(docId: string, version: number, opts: ReadLimit = {}): Promise<string | null> {
    const docName = basename(docId);
    const docDir = dirname(docId);
    const diffPath = join(
      this.root,
      docDir,
      ".versions",
      docName,
      `v${version}.diff`,
    );
    let raw: string;
    try {
      raw = await readHistoryFile(diffPath, opts, docId);
    } catch (err) {
      return missingArtifact(err, docId);
    }
    return this.openText(raw, "diff", `${docId} v${version} diff`);
  }

  /**
   * Write the change log for a non-keyframe version.
   *
   * Content is the unified diff exactly as produced by `createPatch` — hunk
   * headers included — so the file is readable on its own and applies with
   * standard patch tooling.
   *
   * Refuses to overwrite a sealed change log unless `options.overwrite` is set
   * — see {@link writeVersionArtifact}.
   */
  async writeDiff(
    docId: string,
    version: number,
    diff: string,
    options: { overwrite?: boolean } = {},
  ): Promise<void> {
    await this.writeVersionArtifact(
      docId,
      version,
      `v${version}.diff`,
      diff,
      options.overwrite ?? false,
    );
  }

  /**
   * Erase a version's stored content — its `v{N}.md` keyframe and/or
   * `v{N}.diff` change log (§6.3.2). The ONE path allowed to remove a sealed
   * artifact: the forget protocol, which keeps the entry's hashes so the
   * chain still verifies. `only` narrows it to one of the two files (a
   * re-keyed version keeps its new keyframe and loses its diff). Returns the
   * file names removed.
   */
  async removeVersionArtifacts(
    docId: string,
    version: number,
    only?: "keyframe" | "diff",
  ): Promise<string[]> {
    const removed: string[] = [];
    const names =
      only === "keyframe"
        ? [`v${version}.md`]
        : only === "diff"
          ? [`v${version}.diff`]
          : [`v${version}.md`, `v${version}.diff`];
    for (const name of names) {
      try {
        await unlink(join(this.versionsDir(docId), name));
        removed.push(name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    return removed;
  }

  /**
   * Erase archived pdf binaries (`.versions/<doc>/<sha256-hex>.pdf`) for a
   * forget (§6.3). With `hashes`, only those (`sha256:<hex>`); without, all.
   * Returns the hashes removed.
   */
  async removeArchivedPdfs(docId: string, hashes?: ReadonlySet<string>): Promise<string[]> {
    let names: string[];
    try {
      names = (await readdir(this.versionsDir(docId))).filter((n) => /^[a-f0-9]{64}\.pdf$/.test(n));
    } catch {
      return [];
    }
    const removed: string[] = [];
    for (const name of names) {
      const hash = `sha256:${name.slice(0, 64)}`;
      if (hashes && !hashes.has(hash)) continue;
      await unlink(join(this.versionsDir(docId), name)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
      removed.push(hash);
    }
    return removed;
  }

  /**
   * Erase every staged suggestion for a document (`_suggestions/<doc>/`) —
   * their patches carry the document's content, so a node-level forget takes
   * them too (§6.3).
   */
  async removeSuggestions(docId: string): Promise<void> {
    await rm(this.suggestionDir(docId), { recursive: true, force: true });
  }

  /**
   * Path layout for staged suggestions (bridge-function-spec Story 3.1):
   *
   *   {docDir}/_suggestions/{docName}/{suggestionId}.patch
   *   {docDir}/_suggestions/{docName}/{suggestionId}.meta.yaml
   *
   * Mirrors the `.versions/` layout for consistency.
   */
  private suggestionDir(docId: string): string {
    const docName = basename(docId);
    const docDir = dirname(docId);
    return join(this.root, docDir, "_suggestions", docName);
  }

  /** Write a unified-diff patch for a staged suggestion. */
  async writeSuggestionPatch(
    docId: string,
    suggestionId: string,
    patch: string,
  ): Promise<string> {
    const dir = this.suggestionDir(docId);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${suggestionId}.patch`);
    await writeFile(path, await this.sealText(docId, "suggestion", patch), "utf-8");
    return path;
  }

  /** Write the YAML meta record for a staged suggestion. */
  async writeSuggestionMeta(
    docId: string,
    suggestionId: string,
    meta: unknown,
  ): Promise<string> {
    const dir = this.suggestionDir(docId);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${suggestionId}.meta.yaml`);
    const content = yaml.dump(meta, { lineWidth: -1, noRefs: true });
    await writeFile(path, await this.sealText(docId, "suggestion", content), "utf-8");
    return path;
  }

  /** Read a staged suggestion's patch text, or null when absent. */
  async readSuggestionPatch(
    docId: string,
    suggestionId: string,
  ): Promise<string | null> {
    let raw: string;
    try {
      raw = await readFile(
        join(this.suggestionDir(docId), `${suggestionId}.patch`),
        "utf-8",
      );
    } catch {
      return null;
    }
    return this.openText(raw, "suggestion", `${docId} suggestion ${suggestionId}`);
  }

  /** Read a staged suggestion's parsed meta, or null when absent. */
  async readSuggestionMeta(
    docId: string,
    suggestionId: string,
  ): Promise<unknown | null> {
    let raw: string;
    try {
      raw = await readFile(
        join(this.suggestionDir(docId), `${suggestionId}.meta.yaml`),
        "utf-8",
      );
    } catch {
      return null;
    }
    const text = await this.openText(raw, "suggestion", `${docId} suggestion ${suggestionId} meta`);
    try {
      return yaml.load(text);
    } catch {
      return null;
    }
  }

  /** List all suggestion IDs staged for a document, sorted by file name. */
  async listSuggestionIds(docId: string): Promise<string[]> {
    const dir = this.suggestionDir(docId);
    // A missing suggestions directory yields no matches rather than throwing.
    const files = await globFiles(dir, "*.meta.yaml");
    return files
      .map((f) => f.replace(/\.meta\.yaml$/, ""))
      .sort();
  }

  /**
   * Move a staged suggestion's patch + meta files into the per-doc archive
   * (hootie-inbox-spec §7: governance history permanently retained).
   *
   * Layout: `{docDir}/_suggestions/{docName}/_archive/{kind}/{id}.{patch|meta.yaml}`.
   * Returns the absolute archive directory.
   */
  async archiveSuggestion(
    docId: string,
    suggestionId: string,
    kind: "approved" | "rejected",
  ): Promise<string> {
    const srcDir = this.suggestionDir(docId);
    const destDir = join(srcDir, "_archive", kind);
    await mkdir(destDir, { recursive: true });
    const patchSrc = join(srcDir, `${suggestionId}.patch`);
    const metaSrc = join(srcDir, `${suggestionId}.meta.yaml`);
    const patchDest = join(destDir, `${suggestionId}.patch`);
    const metaDest = join(destDir, `${suggestionId}.meta.yaml`);
    await rename(patchSrc, patchDest);
    await rename(metaSrc, metaDest);
    return destDir;
  }

  /** Absolute path of a file under `.versions/`. */
  private versionsPath(file: string): string {
    return join(this.root, ".versions", file);
  }

  /** Absolute path of the folder holding the chain's segments. */
  private checkpointSegmentDir(): string {
    return this.versionsPath(CHECKPOINT_SEGMENT_DIR);
  }

  /** A segment's path relative to `.versions/`, as the pointer records it. */
  private segmentFile(first: number): string {
    return `${CHECKPOINT_SEGMENT_DIR}/${segmentFileName(first)}`;
  }

  /**
   * Absolute path of the latest-checkpoint pointer.
   *
   * A cache, never an authority: it is validated against the size and mtime of
   * the chain file holding the head before use and can be deleted at any time
   * without losing anything — see {@link readLatestCheckpoint}.
   */
  private latestCheckpointPath(): string {
    return this.versionsPath("context_latest.yaml");
  }

  /**
   * The first checkpoint number of every segment, ascending; [] when there are
   * none. The listing, not the pointer, says which segment is newest: a seal
   * that rolled to a new segment may have died before re-pointing.
   */
  private async listCheckpointSegments(): Promise<number[]> {
    let names: string[];
    try {
      names = await readdir(this.checkpointSegmentDir());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    // Only the canonical spelling: anything else (`1.yaml`, a 23-digit name)
    // would list as a segment the engine never reads or writes.
    return names
      .filter((name) => /^\d{9}\.yaml$/.test(name))
      .map((name) => Number(name.slice(0, -".yaml".length)))
      .sort((a, b) => a - b);
  }

  /**
   * One segment's checkpoints, deltas expanded, or why it does not parse. An
   * I/O failure propagates: only a file that reads and will not parse is
   * unreadable.
   */
  private async readCheckpointSegment(first: number): Promise<Checkpoint[] | { unreadable: string }> {
    const file = this.segmentFile(first);
    const content = await readFile(this.versionsPath(file), "utf-8");
    let raw: unknown;
    try {
      raw = yaml.load(content);
    } catch (err) {
      return { unreadable: `${file}: ${err instanceof Error ? err.message : String(err)}` };
    }
    const result = checkpointSegmentSchema.safeParse(raw);
    if (!result.success) {
      return { unreadable: `${file}: failed schema validation (${result.error.issues[0]?.message ?? "unknown issue"})` };
    }
    const decoded = decodeSegment(result.data.checkpoints as Array<Checkpoint | CheckpointDelta>);
    return typeof decoded === "string" ? { unreadable: `${file}: ${decoded}` } : decoded;
  }

  /**
   * Read the whole checkpoint chain (§7.2): the legacy `context_history.yaml`
   * if there is one, then every segment in order, deltas expanded to full
   * checkpoints.
   *
   * Loads every checkpoint, which is O(checkpoints × published docs) in
   * memory. Only the paths that genuinely need every checkpoint — verify, the
   * §7.3 rebuild, listings — should call it. To link a new checkpoint onto the
   * chain, or to stamp the latest one into context.yaml, use
   * {@link readLatestCheckpoint}. Null when there is no chain, or when any part
   * of it does not read.
   */
  async readCheckpointHistory(): Promise<CheckpointHistory | null> {
    try {
      const checkpoints: Checkpoint[] = [];
      let found = false;
      const firsts = await this.listCheckpointSegments();
      // The legacy file is the chain's prefix only when the segments start after
      // it. Beside segments that start at 1 it is a stray (an imported copy, a
      // rebuild that died before removing it), not part of this chain.
      if (firsts.length === 0 || firsts[0] > 1) {
        try {
          const raw = yaml.load(await readFile(this.versionsPath(LEGACY_HISTORY_FILE), "utf-8"));
          const result = checkpointHistorySchema.safeParse(raw);
          if (!result.success) return null;
          for (const checkpoint of result.data.checkpoints as Checkpoint[]) checkpoints.push(checkpoint);
          found = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
        }
      }
      for (const first of firsts) {
        const segment = await this.readCheckpointSegment(first);
        if (!Array.isArray(segment)) return null;
        for (const checkpoint of segment) checkpoints.push(checkpoint);
        found = true;
      }
      return found ? { checkpoints } : null;
    } catch {
      return null;
    }
  }

  /**
   * The state of the checkpoint chain, read without loading it.
   *
   * Four outcomes, because collapsing them is a data-loss bug: the seal
   * quarantines a chain it cannot read, so "unreadable" MUST be distinguishable
   * from "absent", from "readable but holds nothing", and above all from a
   * transient I/O failure — on the network-backed mounts this whole change
   * exists for, one flaky read would otherwise rename a healthy multi-megabyte
   * chain aside and restart numbering at 1.
   *
   * Mirrors how {@link readHistory} discriminates for a single document: only a
   * file that is present and genuinely unparseable is corrupt. Any other error
   * propagates, so the write fails loudly and is retried rather than silently
   * discarding the chain.
   *
   * Once a segment exists the head is in the newest one, and the legacy
   * `context_history.yaml` is never read here again. The head comes from the
   * pointer file, else from reading that one segment — bounded by the segment
   * size, never by the chain.
   */
  async readCheckpointChainState(): Promise<CheckpointChainState> {
    const first = (await this.listCheckpointSegments()).at(-1);
    if (first === undefined) return this.readLegacyChainState();

    // A failed stat or read propagates, never reads as "absent": that would
    // start a new chain over the top of this one.
    const file = this.segmentFile(first);
    const s = await stat(this.versionsPath(file));
    const pointed = await this.readLatestCheckpointPointer(file, { size: s.size, mtimeMs: s.mtimeMs });
    if (pointed) return { kind: "head", checkpoint: pointed, segment: first };

    // No tail shortcut: the last entry is usually a delta, so the head is
    // rebuilt from the whole checkpoint the segment opens with.
    const segment = await this.readCheckpointSegment(first);
    if (!Array.isArray(segment)) return { kind: "unreadable", reason: segment.unreadable };
    const head = segment.at(-1);
    // A segment is never written empty (rebuild writes none instead), so an
    // empty one is damage: quarantined, not treated as a fresh start that would
    // overwrite the segments before it.
    if (!head) return { kind: "unreadable", reason: `${file}: holds no checkpoint` };
    return { kind: "head", checkpoint: head, segment: first };
  }

  /**
   * {@link readCheckpointChainState} for a vault with no segment yet: the head
   * is in `context_history.yaml`, from three sources, cheapest first: the
   * pointer file, a bounded tail read, then a full read for a file too small to
   * have a usable tail.
   */
  private async readLegacyChainState(): Promise<CheckpointChainState> {
    const path = this.versionsPath(LEGACY_HISTORY_FILE);
    let info: { size: number; mtimeMs: number };
    try {
      const s = await stat(path);
      info = { size: s.size, mtimeMs: s.mtimeMs };
    } catch (err) {
      // Absent is the only benign case; a permission or I/O failure here must
      // not read as "no chain", which is what would license a quarantine.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
      throw err;
    }

    const pointed = await this.readLatestCheckpointPointer(LEGACY_HISTORY_FILE, info);
    if (pointed) return { kind: "head", checkpoint: pointed };

    const tailed = await this.readLatestCheckpointFromTail(info.size);
    if (tailed) return { kind: "head", checkpoint: tailed };

    // Neither shortcut resolved a head, so the file has to be read properly —
    // and this read is the one that decides corrupt vs merely empty.
    let content: string;
    try {
      content = await readFile(path, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
      throw err;
    }
    let raw: unknown;
    try {
      raw = yaml.load(content);
    } catch (err) {
      return { kind: "unreadable", reason: err instanceof Error ? err.message : String(err) };
    }
    const result = checkpointHistorySchema.safeParse(raw);
    if (!result.success) {
      return {
        kind: "unreadable",
        reason: `failed schema validation (${result.error.issues[0]?.message ?? "unknown issue"})`,
      };
    }
    const head = (result.data as CheckpointHistory).checkpoints.at(-1);
    // Valid YAML with no checkpoints — what older rebuilds wrote for a vault
    // with nothing published. Empty is not broken.
    return head ? { kind: "head", checkpoint: head } : { kind: "empty" };
  }

  /**
   * The most recent checkpoint, or null when there is none to link onto.
   *
   * Convenience over {@link readCheckpointChainState} for callers that only
   * want to stamp the head somewhere (regenerateIndex). An unreadable chain
   * reads as "no checkpoint yet" here rather than failing the caller's write;
   * a transient I/O failure still propagates.
   */
  async readLatestCheckpoint(): Promise<Checkpoint | null> {
    const state = await this.readCheckpointChainState();
    return state.kind === "head" ? state.checkpoint : null;
  }

  /**
   * The newest checkpoint's number, or 0 when there is none.
   *
   * For READ paths, which want the number only to stamp it onto an audit
   * record. Never throws: a retrieval query must not fail because the chain
   * file hiccuped, and a trace entry recording checkpoint 0 is a far smaller
   * harm than a query that errors.
   *
   * Write paths take {@link readCheckpointChainState} instead, where a
   * transient failure MUST surface rather than be mistaken for "no chain" —
   * that mistake is what licenses a quarantine.
   */
  async readLatestCheckpointNumber(): Promise<number> {
    try {
      return (await this.readLatestCheckpoint())?.checkpoint ?? 0;
    } catch {
      return 0;
    }
  }

  /**
   * Pointer-file half of {@link readCheckpointChainState}.
   *
   * Valid only for the chain file it names (`history_file`, relative to
   * `.versions/`; absent in pointers written before segments, which named the
   * legacy file) and only while that file's size AND mtime match. That is a
   * cheap staleness check, not a proof of identity: an external rewrite that
   * lands on the same byte count within the same mtime tick would still
   * validate. It closes the realistic cases — a rebuild, a restored backup, an
   * append from another process — and the chain's own hash linkage remains
   * what `verify` checks.
   */
  private async readLatestCheckpointPointer(
    file: string,
    info: { size: number; mtimeMs: number },
  ): Promise<Checkpoint | null> {
    try {
      const raw = yaml.load(await readFile(this.latestCheckpointPath(), "utf-8"));
      const pointer = raw as {
        history_file?: unknown;
        history_bytes?: unknown;
        history_mtime_ms?: unknown;
        checkpoint?: unknown;
      };
      if ((pointer?.history_file ?? LEGACY_HISTORY_FILE) !== file) return null;
      if (pointer?.history_bytes !== info.size) return null;
      if (pointer?.history_mtime_ms !== info.mtimeMs) return null;
      const parsed = checkpointSchema.safeParse(pointer.checkpoint);
      return parsed.success ? (parsed.data as Checkpoint) : null;
    } catch {
      return null;
    }
  }

  /**
   * Tail-read half of {@link readLegacyChainState}.
   *
   * Finds the last list item by scanning for a two-space-indented
   * `- checkpoint:` line. That is exact for files this class writes, and only
   * for those: every writer dumps with `lineWidth: -1` so no scalar wraps, and
   * a `Checkpoint`'s own values cannot contain a newline — `triggered_by` is a
   * document id or a generated label, and the map keys are document ids, which
   * `assertSafeDocumentId` constrains. Storing free text on a Checkpoint would
   * break that assumption, so this must be revisited if the shape gains one.
   * A wrong slice is not silent corruption: it fails to parse or fails the
   * schema, and the caller falls back to a full read.
   */
  private async readLatestCheckpointFromTail(
    historyBytes: number,
  ): Promise<Checkpoint | null> {
    const TAIL_BYTES = 64 * 1024;
    const start = Math.max(0, historyBytes - TAIL_BYTES);
    let text: string;
    try {
      const handle = await open(this.versionsPath(LEGACY_HISTORY_FILE), "r");
      try {
        const buf = Buffer.alloc(historyBytes - start);
        // A short read is normal on network-backed mounts. Decoding the
        // untouched remainder would splice NUL bytes onto the text and send an
        // otherwise-fine chain down the slow path.
        const { bytesRead } = await handle.read(buf, 0, buf.length, start);
        text = buf.subarray(0, bytesRead).toString("utf-8");
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
    // A window that starts mid-file almost certainly starts mid-line; drop the
    // partial one rather than feeding it to the parser.
    if (start > 0) {
      const firstBreak = text.indexOf("\n");
      if (firstBreak === -1) return null;
      text = text.slice(firstBreak + 1);
    }
    const marker = "\n  - checkpoint:";
    const at = text.lastIndexOf(marker);
    const item = at === -1
      ? (text.startsWith("  - checkpoint:") ? text : null)
      : text.slice(at + 1);
    if (item === null) return null;
    try {
      const dedented = item
        .split("\n")
        .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
        .join("\n");
      const raw = yaml.load(dedented);
      const parsed = checkpointSchema.safeParse(
        Array.isArray(raw) ? raw[0] : raw,
      );
      return parsed.success ? (parsed.data as Checkpoint) : null;
    } catch {
      return null;
    }
  }

  /** Re-point the cache at `checkpoint`, stamped with the identity of `file`, the chain file holding it. */
  private async writeLatestCheckpointPointer(
    checkpoint: Checkpoint,
    file: string,
  ): Promise<void> {
    let info: { size: number; mtimeMs: number };
    try {
      const s = await stat(this.versionsPath(file));
      info = { size: s.size, mtimeMs: s.mtimeMs };
    } catch {
      return; // nothing to point at; the read path falls back cleanly
    }
    // Not writeFileDurable: this file is a cache. A torn one fails its staleness
    // check and costs one segment read, so paying an fsync per write to protect
    // it would trade away the thing being fixed for nothing.
    await writeFile(
      this.latestCheckpointPath(),
      "# Auto-generated cache of the newest checkpoint. Safe to delete.\n" +
        yaml.dump(
          {
            history_file: file,
            history_bytes: info.size,
            history_mtime_ms: info.mtimeMs,
            checkpoint,
          },
          { lineWidth: -1, noRefs: true },
        ),
      "utf-8",
    );
  }

  /**
   * Append one checkpoint to the chain (§7.2), linked onto `head`: the state
   * {@link readCheckpointChainState} returned under the same lock. Read again
   * when omitted.
   *
   * APPEND, to a bounded file, of only what changed. Sealing once loaded the
   * whole chain, pushed one entry and dumped it back; then it appended a whole
   * checkpoint — every published document's version and chain hash — to one
   * ever-growing `context_history.yaml`, which a network-backed mount
   * re-uploads in full on every append (hundreds of MB, seconds per write).
   * Now the newest segment takes the checkpoint as a delta on `head`, so both
   * the bytes a seal writes and the file it rewrites stay the same size however
   * long the chain gets.
   *
   * A full segment rolls to a new one that opens with the whole checkpoint, so
   * every segment decodes on its own. So does a head still in the legacy
   * `context_history.yaml`: that file is never written again, which is the
   * whole migration — no rewrite of it on the hot path.
   */
  async appendCheckpoint(
    checkpoint: Checkpoint,
    head?: { checkpoint: Checkpoint; segment?: number },
  ): Promise<void> {
    if (!head) {
      const state = await this.readCheckpointChainState();
      if (state.kind !== "head") throw new Error(`no checkpoint to append onto (the chain is ${state.kind})`);
      head = state;
    }
    const perSegment = this.options.checkpointsPerSegment ?? CHECKPOINTS_PER_SEGMENT;
    if (head.segment === undefined || checkpoint.checkpoint - head.segment >= perSegment) {
      const file = this.segmentFile(checkpoint.checkpoint);
      await mkdir(this.checkpointSegmentDir(), { recursive: true });
      await this.writeFileDurable(this.versionsPath(file), encodeSegment([checkpoint]));
      await this.writeLatestCheckpointPointer(checkpoint, file);
      return;
    }
    // No mkdir: this only extends a segment that exists.
    const file = this.segmentFile(head.segment);
    const handle = await open(this.versionsPath(file), "a");
    try {
      await handle.write(segmentItem(checkpointDelta(head.checkpoint, checkpoint)));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.writeLatestCheckpointPointer(checkpoint, file);
  }

  /**
   * Begin a fresh chain with `checkpoint` as its first entry.
   *
   * For the states {@link appendCheckpoint} cannot extend: no chain, or one
   * holding no checkpoint to link onto.
   *
   * `quarantineExisting` is the CALLER's finding, never inferred here. Deciding
   * from the file's size would conflate "unreadable" with "valid and empty" and
   * — far worse — with a transient read failure, so a flaky mount could rename a
   * healthy chain aside and restart numbering at 1. Only
   * {@link readCheckpointChainState} can tell those apart, so only it decides.
   * The whole chain goes aside, legacy file and segments alike: the new chain
   * restarts at 1, and nothing older may sit in front of it.
   */
  async startCheckpointHistory(
    checkpoint: Checkpoint,
    options: { quarantineExisting?: string } = {},
  ): Promise<void> {
    if (options.quarantineExisting !== undefined) {
      for (const path of [this.versionsPath(LEGACY_HISTORY_FILE), this.checkpointSegmentDir()]) {
        try {
          const quarantined = await quarantine(path);
          console.warn(
            `[checkpoint] the chain is unreadable (${options.quarantineExisting}); ` +
              `${path} preserved as ${basename(quarantined)}, starting a new chain`,
          );
        } catch (err) {
          // Absent, or another process moved it first. Losing that race is
          // fine — the file is preserved either way, and failing the publish
          // over it is not.
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
    }
    await this.writeCheckpointHistory({ checkpoints: [checkpoint] });
  }

  /**
   * Write the whole checkpoint chain — for the rebuild path (§7.3) and for
   * starting a fresh chain. The publish path appends instead; see
   * {@link appendCheckpoint}.
   *
   * Replaces every segment and the legacy `context_history.yaml`. Each segment
   * is written atomically (temp + rename) before anything stale is removed, so
   * the folder never empties mid-write. Takes no lock: a fresh chain is started
   * under the checkpoint lock already, and the rebuild re-derives if a publish
   * lands mid-write (see `rebuildCheckpointHistory`).
   */
  async writeCheckpointHistory(history: CheckpointHistory): Promise<void> {
    const dir = this.checkpointSegmentDir();
    await mkdir(dir, { recursive: true });
    const perSegment = Math.max(1, this.options.checkpointsPerSegment ?? CHECKPOINTS_PER_SEGMENT);
    const written = new Set<number>();
    for (let i = 0; i < history.checkpoints.length; i += perSegment) {
      const segment = history.checkpoints.slice(i, i + perSegment);
      written.add(segment[0].checkpoint);
      await this.writeFileDurable(join(dir, segmentFileName(segment[0].checkpoint)), encodeSegment(segment));
    }
    // A crash between here and the end leaves old segments beside the new
    // ones; verify flags the break and a re-run of the rebuild clears it.
    // An empty chain leaves an empty folder, which reads as absent (no chain).
    for (const first of await this.listCheckpointSegments()) {
      if (!written.has(first)) await unlink(join(dir, segmentFileName(first))).catch(() => {});
    }
    await unlink(this.versionsPath(LEGACY_HISTORY_FILE)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    // Keep the pointer in step with the chain it caches. Without this a rebuild
    // would leave it naming a checkpoint the rewritten chain no longer ends
    // with; the staleness check would catch that, but re-pointing is exact and free.
    const latest = history.checkpoints.at(-1);
    const last = [...written].at(-1);
    if (latest && last !== undefined) await this.writeLatestCheckpointPointer(latest, this.segmentFile(last));
    else await unlink(this.latestCheckpointPath()).catch(() => {});
  }

  /**
   * Path to the chain-events log file (zone-classification-rbac-spec §6,
   * hootie-inbox-spec §8). Lives alongside the checkpoint history.
   */
  private chainEventLogPath(): string {
    return join(this.root, ".versions", "chain_events.yaml");
  }

  /**
   * Read the raw chain-event log. Returns an empty array if the file is
   * absent or unreadable. Callers should validate entries via
   * `hashChainEventSchema` before consuming — this method does not
   * schema-check, to stay symmetric with the other low-level readers.
   */
  async readChainEventLog(): Promise<unknown[]> {
    try {
      const raw = await readFile(this.chainEventLogPath(), "utf-8");
      const parsed = yaml.load(raw);
      if (Array.isArray(parsed)) return parsed;
      // Tolerate documents that wrap the list under an `events:` key.
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).events)) {
        return (parsed as { events: unknown[] }).events;
      }
      return [];
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  /**
   * Append a single chain event to the log. Atomic at the YAML-document
   * level (write a fresh full file each time). Caller is responsible for
   * ensuring the event is schema-valid.
   */
  async appendChainEvent(event: unknown): Promise<void> {
    await this.appendChainEvents([event]);
  }

  /** Append events in order: one read and one write of the log, however many. */
  async appendChainEvents(events: readonly unknown[]): Promise<void> {
    if (events.length === 0) return;
    const existing = await this.readChainEventLog();
    existing.push(...events);
    const dir = join(this.root, ".versions");
    await mkdir(dir, { recursive: true });
    const content =
      "# Hash chain events — append only. Do not edit manually.\n" +
      yaml.dump(existing, { lineWidth: -1, noRefs: true });
    await writeFile(this.chainEventLogPath(), content, "utf-8");
  }

  /**
   * Read all packs from packs/ directory (§3). Pass `problems` to collect
   * files that are not valid YAML or not a valid pack instead of throwing on
   * the first / silently skipping the rest (`ctx validate` does).
   */
  async readPacks(problems?: Array<{ file: string; message: string }>): Promise<Pack[]> {
    const packFiles = await globFiles(this.root, ["packs/**/*.yml", "packs/**/*.yaml"]);
    const packs: Pack[] = [];
    for (const file of packFiles.sort()) {
      const content = await readFile(join(this.root, file), "utf-8");
      let raw: unknown;
      try {
        raw = yaml.load(content);
      } catch (err) {
        if (!problems) throw err;
        problems.push({ file, message: `invalid YAML: ${(err as Error).message.split("\n")[0]}` });
        continue;
      }
      const result = packSchema.safeParse(raw);
      if (result.success) {
        packs.push(result.data as Pack);
      } else {
        problems?.push({
          file,
          message: result.error.issues.map((i) => `${i.path.join(".") || "pack"}: ${i.message}`).join("; "),
        });
      }
    }
    return packs;
  }

  /**
   * Write an INDEX.md file.
   */
  async writeIndexMd(folder: string, content: string): Promise<void> {
    const indexPath = join(this.root, folder, "INDEX.md");
    await writeInDir(dirname(indexPath), () => writeFile(indexPath, content, "utf-8"));
  }

  /**
   * Write CONTEXT.md.
   */
  async writeContextMd(content: string): Promise<void> {
    await writeFile(join(this.root, "CONTEXT.md"), content, "utf-8");
  }

  /**
   * Write .context/config.yaml.
   */
  async writeConfig(config: NestConfig): Promise<void> {
    const configDir = join(this.root, ".context");
    await mkdir(configDir, { recursive: true });
    const content = yaml.dump(config, { lineWidth: -1, noRefs: true });
    await writeFile(join(configDir, "config.yaml"), content, "utf-8");
  }

  /**
   * Find all document history files across the nest.
   * Used for checkpoint rebuild (§7.3).
   *
   * A history file that cannot be parsed (truncated / null-byte-padded by an
   * interrupted write, hand-edited into invalid YAML, failing the schema) is
   * SKIPPED rather than thrown from: one corrupt file used to abort the whole
   * crawl, taking `ctx verify`, `ctx publish`'s checkpoint seal and the §7.3
   * rebuild down with it. Skipping alone would be a silent green though —
   * `verifyCheckpointChain` treats a missing history as "nothing to check" — so
   * callers that verify pass `onUnreadable` and report the file as an
   * `unreadable_history` integrity error.
   */
  async findAllHistories(
    onUnreadable?: (docId: string, reason: string) => void,
  ): Promise<Map<string, DocumentHistory>> {
    // A folder or link in history.yaml's place is unreadable too, not absent.
    const notFiles: string[] = [];
    const historyFiles = await globFiles(
      this.root,
      "**/.versions/*/history.yaml",
      [],
      false,
      notFiles,
    );
    // Extract doc ID from path: e.g. "nodes/.versions/api-design/history.yaml" -> "nodes/api-design"
    const docIdOf = (file: string): string | null => {
      const parts = file.split("/");
      const versionsIdx = parts.indexOf(".versions");
      if (versionsIdx === -1) return null;
      const docDir = parts.slice(0, versionsIdx).join("/");
      const docName = parts[versionsIdx + 1];
      return docDir ? `${docDir}/${docName}` : docName;
    };
    for (const file of notFiles) {
      const docId = docIdOf(file);
      if (docId) onUnreadable?.(docId, "history.yaml is not a regular file");
    }

    // Read in batches, then fold in input order so the map's iteration order
    // (and the order `onUnreadable` fires) stays what a serial crawl produced.
    const read = await mapInBatches(historyFiles, async (file) => {
      const docId = docIdOf(file);
      if (docId === null) return null;
      try {
        const raw = yaml.load(await readFile(join(this.root, file), "utf-8"));
        return { docId, raw, error: null as string | null };
      } catch (err) {
        return { docId, raw: null, error: err instanceof Error ? err.message : String(err) };
      }
    });

    const histories = new Map<string, DocumentHistory>();
    for (const entry of read) {
      if (!entry) continue;
      if (entry.error !== null) {
        onUnreadable?.(entry.docId, entry.error);
        continue;
      }
      const result = documentHistorySchema.safeParse(entry.raw);
      if (result.success) {
        // Sealed free-text fields are opened when the key is at hand, so a
        // legacy inline `diff` re-hashes as its plaintext during verify.
        histories.set(entry.docId, await this.openHistoryFields(entry.docId, result.data as DocumentHistory));
      } else {
        onUnreadable?.(entry.docId, `history.yaml failed schema validation`);
      }
    }

    return histories;
  }

  /**
   * Initialize a new vault with the given layout mode.
   */
  async init(
    name: string,
    layout: LayoutMode = "structured",
    description?: string,
    options: { review?: ReviewMode } = {},
  ): Promise<void> {
    // A re-init keeps the vault's structure rules (§11.1.1): re-initializing
    // must never be a way to drop them. They are read as plain YAML, so a
    // config that fails validation elsewhere still hands them over; one that
    // is not YAML at all may hold them however spelled, so it is refused
    // rather than overwritten.
    const configPath = join(this.root, ".context", "config.yaml");
    const prior = await readFile(configPath, "utf-8").catch(() => null);
    const rules: Record<string, unknown> = {};
    if (prior !== null) {
      let parsed: unknown;
      try {
        parsed = yaml.load(prior);
      } catch {
        throw new ConfigError(
          `${configPath} is not valid YAML — fix or remove it before re-initializing (it may hold structure rules that would be lost).`,
        );
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of ["structure", "folders", "templates"]) {
          const value = (parsed as Record<string, unknown>)[key];
          if (value !== undefined) rules[key] = value;
        }
      }
    }
    await mkdir(this.root, { recursive: true });

    if (layout === "structured") {
      await mkdir(join(this.root, "nodes"), { recursive: true });
      await mkdir(join(this.root, "sources"), { recursive: true });
      await mkdir(join(this.root, "packs"), { recursive: true });
    }

    await mkdir(join(this.root, ".context"), { recursive: true });
    await mkdir(join(this.root, ".versions"), { recursive: true });

    // Write default config. The description is the nest's OWN (spec §11.1) — it
    // travels with the vault, unlike the registry entry's machine-local label.
    const config: NestConfig = {
      version: 1,
      name,
      ...(description?.trim() ? { description } : {}),
      defaults: { status: "draft" },
      // Only when asked: `ctx init` passes `on` so new vaults hold agent
      // writes for review. Embedders calling init() directly keep the
      // pre-gate config (no key → publish by default).
      ...(options.review ? { review: options.review } : {}),
      ...rules,
    };
    await this.writeConfig(config);

    // Write CONTEXT.md
    const contextMd = `---
title: "${name}"
---

# ${name}

## How to Use This Vault

1. Read \`.context/config.yaml\` for nest configuration and folder descriptions
2. Read \`INDEX.md\` for a summary of all documents, their types, status, and tags
3. Use \`context.yaml\` to understand the document graph
4. Start with hub documents (highest inbound links) for broad context
5. Follow \`contextnest://\` links within documents to traverse related content

## Operating Instructions

- Always cite sources by document path
- Prefer published documents over drafts
`;
    await this.writeContextMd(contextMd);
  }
}
