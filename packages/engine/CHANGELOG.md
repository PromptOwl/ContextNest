# @promptowl/contextnest-engine

## 3.9.0

### Minor Changes

- 846d36b: A view's `data` block can now bind to tasks: `data: {select, fields?, limit?, board?}` sits beside the unchanged `{binding, as?}` form, and the two never mix. `fields` takes at most 16 distinct names from the new `VIEW_TASK_FIELDS` export; `columns`, `rank_key` and `rank` need a `board`. `list` blocks also accept the task fields in `VIEW_LIST_TASK_FIELDS`. Layouts from 3.7 and 3.8 validate unchanged. In TypeScript, a view block's `data` is now a union of the two forms, so narrow it (`"binding" in block.data`) before you read `binding`.

### Patch Changes

- 233f646: `ctx move` and `context_move` keep the destination folder name as you type it, as `ctx add` does. Before, `ctx move <doc> "team notes"` moved the document to `team-notes`, so you could not move a document into an existing folder whose name has spaces or capitals. A folder path that contains `..` is now refused.
- 679b652: Pack `includes` and `excludes` entries accept a bare node id (`nodes/<id>` or `sources/<id>`), the same shorthand a selector accepts. Before, a bare id failed with `Invalid contextnest:// URI … URI must start with contextnest://`, so `pack:<id>` broke on every pack that `ctx init --starter` writes. Full `contextnest://` URIs work as before. Any other entry is still refused.

## 3.8.0

### Minor Changes

- e00f128: `setStructure` takes an optional third argument, `{ name }`. A host that knows a folder is a nest passes the nest name: when the folder has no `.context/config.yaml` (an older or imported nest), `setStructure` first writes a minimal config (`version: 1` and that name), then saves the rules. Older and imported nests can now save structure rules without a host workaround. Without a name, a missing config is still refused, so an arbitrary folder never becomes a vault. A folder that does not exist is refused either way, and nothing is created for it.
- 94f1d84: Add `OperationContext.vaultLockHeld`. A host that already holds `withVaultLock(storage.root)` sets it, and mutating operations (create, update, publish, delete, archive, move, import, PDF import, the embedding save) then run without taking the lock again. A host that batches many writes with `deferSeal` can take the lock once and run the writes in parallel inside it, instead of paying one lock round trip per write and running them one at a time. On a network mount (Cloud Storage), a 100-node bulk update measured about 2.3 s per node with the per-write lock, run one at a time.

## 3.7.0

### Minor Changes

- 52f4e3d: Catalog reads say who last edited a document. `context_get` and `context_list` (with `include_last_edit: true`) can return an optional `last_edit` block, read back from version history: `version`, `edited_by` (the human, always present), `edited_at`, and the write's `client` (so `client.agent` names the agent that made the call). Entries by a `system:` author are skipped. The engine serves it only when the host sets `showEditors: true` on the operation context; it is off by default, so a host that serves public readers leaks no names by upgrading. The bundled MCP server turns it on. Spec §9.5.
- 542e752: **The checkpoint chain no longer grows one huge file, and a write no longer pays for the whole history.** Every seal used to append a whole checkpoint (the version and chain hash of every published document) to a single `.versions/context_history.yaml`. On a network-backed mount (GCS FUSE on Cloud Run) each append re-uploads the whole object, so a 340-document vault had 350–885 MB chain files and spent ~4.5 s of every write in `appendCheckpoint`.

  - New seals go to segment files under `.versions/.checkpoints/` (`000000001.yaml`, …). Each segment opens with one full checkpoint, and every later entry records only what changed (`changed_versions` / `changed_chain_hashes`, plus `removed_*` when a document leaves). A seal appends to the newest segment only, and a new segment starts every 500 checkpoints (new `NestStorage` option `checkpointsPerSegment`). The bytes a seal writes, and the file it rewrites, no longer depend on how long the chain is. `checkpoint_hash` is still computed over the full maps, so the chain verifies exactly as before (spec §7.2 updated).
  - **Existing vaults migrate lazily.** A legacy `context_history.yaml` keeps reading and verifying. The next seal starts the first segment, linked to its last checkpoint, and the legacy file is never written again (no rewrite on the write path). `ctx checkpoint rebuild` replaces both with segments.
  - `readCheckpointHistory`, `readLatestCheckpoint`, `readCheckpointChainState`, `sealWrites`, `context_verify` and `scanCheckpointDrift` keep their signatures. `CheckpointChainState`'s `head` gains an optional `segment`. An unreadable newest segment is quarantined along with the rest of the chain (`.versions/.checkpoints.corrupt-<time>/`), the same as an unreadable `context_history.yaml` before.
  - Imports carry segment files (`.versions/.checkpoints/<n>.yaml`) like the other root ledgers, so an export restores with its chain.
  - **Don't roll back to an older engine after a vault has migrated.** An older engine reads only `context_history.yaml`, so it would append from the pre-migration head and fork the chain. `verify` reports the fork, and `ctx checkpoint rebuild` repairs it.

## 3.6.0

### Minor Changes

- `ctx validate` lists every dangling reference (`[[wikilink]]`, `contextnest://` node link, `depends_on`) with its document and line, as warnings that leave the exit code alone; `--json` adds a `dangling` array. `ctx delete` names the documents that will be left linking to a deleted one, and still deletes it. The engine exports `findDanglingReferences`. A `folder` given with its `nodes/` root (`nodes/briefs`) now files under `nodes/briefs` on create and import, not `nodes/nodes/briefs`.
- Archive and move are engine operations. `context_archive` takes a node out of lists and retrieval and keeps its history; `context_unarchive` restores the status it left. `context_move` moves a node with its history and any PDF, so `ctx move` now works on local vaults. `ctx archive` and `ctx unarchive` are new. The engine also exports `moveDocument`, `restoreSealedVersion` and `readVersionSource` for hosts that keep their own records beside the vault.

## 3.5.0

### Minor Changes

- 047de33: A view's `html` block may now declare `write_to`: the ids of earlier `data` blocks its artifact is allowed to write rows back to. Each entry must name an earlier block (the same rule `data_from` follows) and that block must be a `data` block; anything else is refused under §13 rule 35. The field only declares intent — the host still decides on every write whether the viewer may. Views without `write_to` validate exactly as before.

### Patch Changes

- b6d3bcd: Vaults imported before versions were made whole numbers no longer corrupt their checkpoint chain on every write. A published document still carrying a decimal front-matter version (`version: 2.1`) is recorded in the checkpoint as-is, and the checkpoint reader now accepts it instead of rejecting the whole `context_history.yaml` as `Expected integer, received float`, quarantining it as `.corrupt` and restarting the chain.

## 3.4.0

### Minor Changes

- e206eda: **Faster index regeneration on network storage; hosts can skip the agent config files.**

  - `regenerateIndex` writes the agent config files (`CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.windsurfrules`, `.github/copilot-instructions.md`) side by side instead of one after another. They embed the document list, so they change on almost every write; on a GCS-mounted vault that loop cost about 1.3 s per save.
  - New `NestStorage` option `agentConfigs` (default `true`). A host that serves the vault and never hands those files to a coding agent (the hosted Community server) passes `false`, and each write stops rewriting them. The CLI and MCP server keep the default, so nothing changes for local vaults.

- 578da7a: **Hosts can seal writes later, in a batch.** A new `OperationContext.deferSeal` makes `context_create`, `context_update`, `context_publish`, `context_delete` and `context_import_pdf` stop at the document and its version entry: no nest checkpoint and no index update on the request. A publish answers `checkpoint: null` (the `context_publish` output schema now allows it). The host then calls `sealWrites(storage, { changed, published, triggeredBy })`, which seals every published document in one checkpoint and updates the index once, under the vault lock. `writePublishedVersion` (a publish without its checkpoint) is exported too. Version chains are written on the request, so `verify` is clean before and after the seal. The CLI and MCP server never defer: nothing changes for them.
- 45c9934: **Bare `ctx` sets you up on first run.** The first time `ctx` is run with no arguments in a terminal and no vault exists, a guided setup creates a local vault (`ctx init --starter developer`, registered as `main`), signs in to a team server (`ctx login https://nest.promptowl.ai --as promptowl`), does both, or skips. It never prompts in CI or without a TTY, and existing users are never onboarded. After that, bare `ctx` prints the command list and **exits 0 (was 1)**, with a "No vault yet" line when there is no vault. The engine registry gains optional top-level `onboarded_at` / `skipped_at` markers and a new `markOnboarding()` export; older CLIs ignore the markers.
- 78f2ab5: **Hosts can supply the vault manifest themselves.** New `NestStorage` option `manifest`: a function returning every document's `manifestEntry`, from a record the host updates with each document write (the hosted Community server will serve it from its database). With it, a write's index update and checkpoint take the vault's documents from that record: no vault crawl, no folder re-reads, and no manifest file or pending list on disk. It works without `CONTEXTNEST_MANIFEST`. Returning `null` falls back to the crawl. `manifestEntry` and `ManifestEntry` are now exported, and manifest entries carry `updated_at` so INDEX.md can be built from them. The CLI and MCP server do not set the option: nothing changes for local vaults.

### Patch Changes

- **`ctx index` and suggestion approval update the index under the vault lock.** `ctx index` now crawls and writes inside the vault lock, and the index update after `approve_suggestion` (MCP) / `ctx drift approve` takes the lock too, so a concurrent write can no longer slip in between. Also ships an experimental manifest-based write path (`.context/manifest/`, off unless `CONTEXTNEST_MANIFEST=on`): with it on, a write's index update and checkpoint read only the changed folder instead of crawling the vault, and `ctx verify` / `context_verify` warn (`stale_index`) about documents changed outside ctx. With it off, which is the default, nothing else changes and no manifest files are written.

## 3.3.0

### Minor Changes

- 1950fba: **`ctx login <server>` now registers the server, so its nests are usable straight away.**

  - A server-wide login adds a remote to your vaults, marked `scope: server` in `~/.contextnest/config.yaml`. It holds no key (the alias borrows the one in the secure store) and never takes your default vault unless it is your first entry. Its nests show as `<alias>/<nest>` in `ctx vault list`; address one with `--vault <alias>/<nest>`, or read across all of them with `--vault <alias>`. The alias comes from the host (`nest.promptowl.ai` → `promptowl`) or `--as`; `--no-register` keeps the old key-only behaviour; a `--nest` login registers nothing.
  - **Already logged in?** A person at a terminal now sees one line on stderr on every command, until the server is registered (`ctx vault add <alias> --url <server>/mcp`) or hints are off (`ctx hints off`, or `CONTEXTNEST_NO_HINTS=1`). Agents, CI, pipes and `--json` never see it. `ctx doctor` and `ctx login --list [--json]` show which login each alias uses, and the Claude Code plugin mentions an unregistered login at session start.
  - **Re-authenticating:** auth errors now carry the exact command (`ctx login https://… [--account x]`) instead of `<server>`. `ctx login <alias>` signs in again for a registered alias. At a terminal, a rejected key offers to sign in on the spot and then runs the command you asked for.
  - New: `ctx vault rename <old> <new>`; `vault list` shows `[server]` / `[nest]`, and a rejected key reads "key rejected" while an unreachable server reads "not answering". The registry's optional `scope` (`nest`, or `server` as written by login) is ignored by older versions, so mixed installs keep working.
  - Migration: if you logged in before this release, run the `ctx vault add …` command the hint prints. (Don't re-run `ctx login`: it mints a second key on the server.) A registry rewritten by an older ctx drops `scope`; those remotes are then probed as before.

## 3.2.0

### Minor Changes

- **Retrieval modes: stemmed lexical search, plus opt-in semantic and hybrid search over published versions.**

  - Lexical search now applies English (Porter) stemming at index and query time, so `migrations` finds `migration`. Stopwords are still dropped.
  - **Ranking change (affects every existing vault, no config needed):** lexical scores are now the plain BM25 sum. MiniSearch's matched-term coordination factor is divided out (`search.coordination: true` restores it), and the default field boosts drop from title 3 / tags 2 / description 1.5 to all 1 (`search.field_boosts`). Exact title/#tag matches are pinned first in every mode, so title lookup keeps working. On MultiHop-RAG, NDCG@10 goes 0.657 → 0.706. See `docs/retrieval-modes.md`.
  - New `ctx embed` / MCP `context_embed` builds an embedding index of **published** documents only. It is keyed by id + version + content hash, stored in `.context/embeddings/` (git-ignored), and is incremental.
  - `ctx search --mode lexical|semantic|hybrid [--rerank]` / `context_search` `mode` + `rerank`. Hybrid uses weighted reciprocal rank fusion (k0 = 60, default lexical 1 : semantic 2, `search.fusion_weights`) and pins exact title/#tag matches. Hits carry per-signal `scores`, and the response names the `mode` that ran.
  - Rerank works on passages by default (`search.rerank.unit: passage`). Each candidate's best ~300-token window is picked locally with stemmed BM25 (no API call), and the windows go to the reranker in one request of up to 100 passages. The hit carries its window as `passage`. The default `top_n` is 100.
  - Providers are pluggable and optional: Amazon Bedrock (Cohere Embed v4, Titan v2, Cohere Rerank 3.5, using a Bedrock API key over fetch or a lazily imported `@aws-sdk/client-bedrock-runtime`), and any OpenAI-compatible `/embeddings` endpoint (OpenAI, Ollama, vLLM). The base install adds no provider dependency.
  - The default mode stays lexical. A vault's `search.mode` applies only once an index exists. See `docs/retrieval-modes.md`.

### Patch Changes

- **Dependency updates.** `@modelcontextprotocol/sdk` `^1.29.0` → `^1.31.0` (engine runtime dependency, and the version bundled into the CLI and MCP server), and `fast-xml-parser` `^4.5.7` → `^5.7.0` (engine runtime dependency, used by the JATS/PubMed importers). Transitive security bumps: `body-parser` 2.3.0, `fast-uri` 3.1.8, `hono` 4.13.13, `proxy-addr` 2.0.8.
- **Importing files checks for name collisions with one listing per folder.** `context_import` with `files[]` used to check every incoming path with its own existence check — a network round trip per file on a Cloud Storage mount, about a third of all storage operations a large import made. It now lists each target folder once and compares names case-folded, so a name a case-insensitive file system already holds (`Notes.md` against an incoming `notes.md`) still counts as taken and the incoming file lands beside it as `notes-2.md`.
- **Importing publishes each document's new version as a full snapshot.** Storing a version as a diff first rebuilds the previous version from its keyframe and every diff since — on a Cloud Storage mount, a round trip per artifact for every imported document that already carries history. `context_import` with `discover` or `files[]` now stores that version as a keyframe instead, which reads nothing back. Each imported document keeps one extra full copy on disk, and `ctx history --diff` shows no diff for that one version. Publishing by `ids` only (bulk approval) still stores diffs.
- **`ctx read` and the other commands that act on an existing document find a node at the root of an Obsidian (flat) vault.** `read`, `publish`, `history`, `reconstruct`, `update`, `delete`, `forget` and `forget-log` put `nodes/` in front of every id without a folder, so `ctx read my-node` looked for `nodes/my-node` and failed with `DOCUMENT_NOT_FOUND` for every node in a flat vault. They now send the id as typed (a `contextnest://` URI is reduced to its path, `.md` and a leading `/` are dropped) and let the engine resolve it for the vault's layout: the root-level node when there is one, else `nodes/<id>`. Against a remote nest the same commands, plus `move` and task `log`, retry a bare id once under `nodes/` when the nest answers `DOCUMENT_NOT_FOUND`, so nests that do not resolve a bare id themselves keep working. A `nodes/<id>` document that will not parse is still the one a bare id names, so the command reports why rather than a not-found.

## 3.1.0

### Minor Changes

- `ctx login`: a key saved for one nest (`--nest <id>`) now works through a server alias as `--vault <alias>/<nest>`, even with no server-wide key saved. The alias lists the nests every saved key can see, and a command naming one nest signs in with that nest's key (else the server-wide one). `ctx login --account <name>` keeps a second account's keys on the same server, and an HTTP remote picks it with the new optional registry field `account` (`ctx vault add … --url … --account <name>`); `ctx logout` and `ctx login --list` take `--account` too. Keys saved without `--account` are unchanged.

### Patch Changes

- **Importing a document with a fractional version no longer publishes a fractional version.** A hand-edited `version: 1.1` was bumped to `2.1` on publish, and a host that stores versions in an integer column (Community on Postgres) refused the whole import. Import now repairs a `version` that is not a whole number of at least 1 (rounded down, else `1`) and reports it in `warnings`, like the other frontmatter repairs. As a backstop, every publish rounds a fractional frontmatter version down before bumping it, so no write path can mint one.
- **Large imports and whole-vault crawls keep their I/O slots busy.** Bounded-parallel work (import staging and checks, bulk publish, history reads, vault scans) ran in fixed batches: each batch waited for its slowest file before the next started, so on a network mount (Cloud Storage via gcsfuse) one slow round trip left the other slots idle. It now runs as a sliding pool — the next file starts as soon as any finishes — with the same bound on files in flight and results still in input order. Hosts can also raise that bound for `context_import` with the new `OperationContext.limits.ioConcurrency` (default 32 file operations; bulk publish runs half as many documents). The value is the host's to set, never a caller input.

## 3.0.0

### Major Changes

- 12d0667: **An imported forget is applied only to a copy of what it forgot, and logged once.**

  - `context_import` re-applies an imported forget only to a pre-forget copy: a local document whose live text, live body, or any sealed version carries content the forget erased. A record naming a document here that holds none of it is refused (reported under `.versions/chain_events.yaml`) and not logged. A record reusing the id of a logged event with a different record is refused too — the log is deduplicated by id, so it would have been applied with no audit record of its own. A record scoped to versions is recorded but not applied to a live document: the engine forgets whole documents.
  - This is a correctness filter, not authorization: a record carrying hashes a reader can obtain (a document's own checksum) still passes. Which callers may import forget records is the host's to decide; the engine applies no forget tier here.
  - Imported forget records are logged as their own fields, never verbatim (a YAML alias chain in one used to expand into a log of hundreds of megabytes), with only distinct `sha256:` hashes kept, and in one read and one write of the log, however many (5000 used to take minutes under the vault lock). An imported chain-event log whose YAML aliases expand it past its own size is refused whole. A forget record that cannot be logged as a valid event is refused, never applied unlogged; an unquoted YAML timestamp is logged as ISO. Rebuilding a copy's versions reads at most 64 Mi characters per history, budget or not. `NestStorage.appendChainEvents` appends a batch; `ChainEventLog.appendBatch` uses it.
  - **Breaking (API):** `applyImportedTombstones` now returns `{ applied, refused }` instead of `string[]`, and `TombstoneIndex` carries `eventIds`.
  - Version files (history, keyframes, diffs) are read only when they are regular files, opened without blocking and checked on the open handle: a FIFO in their place no longer hangs verify, reconstruct or update.
  - A JATS reference DOI, and the CLI's vault alias and nest labels, are trimmed in linear time. A structure-rule format (regex or token pattern) is at most 200 characters; compiling a token pattern walked it from every `{`.

### Minor Changes

- 0cf9677: `ctx import pubmed` searches PubMed, filters by licence, and tags MEDLINE publication types.

  - **Search goes to PubMed, not PMC.** PMC's esearch silently ignores MeSH (`[mh]`, `[majr]`) and publication-type (`[pt]`) qualifiers, so `chronic pain[mh] AND systematic review[pt]` used to import unrelated case reports and trials. The term now runs against db=pubmed restricted to PMC full text (`"pubmed pmc"[sb]` is added unless present); PMIDs map to PMCIDs via esummary and the JATS is fetched from PMC as before. Behaviour change: the summary line reads "N match(es) in PubMed with PMC full text", and a term written for PMC's search syntax may match differently.
  - **`--license <list>`** (`cc-by,cc0`, `cc-by-nc`, … or `commercial` = CC BY + CC0 + public domain) drops articles under any other licence: a PMC `[uid]` + licence-filter pre-check avoids downloads, and the JATS `<license>` decides (no declared licence → dropped). Drops are reported as skipped.
  - **`--max` counts imported articles** (after the licence filter); up to 6× as many candidates are considered (2× without `--license`).
  - **`#pubtype-*` comes from MEDLINE publication types** when PubMed's are known (`import pubmed`, `enrich pubtator`): Systematic Review → `#pubtype-systematic-review`, Meta-Analysis → `#pubtype-meta-analysis`, both → `#pubtype-srma`, (Practice) Guideline → `#pubtype-guideline`, RCT → `#pubtype-rct`, Review → `#pubtype-review`, …; the raw list is `metadata.publication_types`. The JATS `article-type` moves to `#article-type-*` on those twins (still `metadata.article_type`); a publisher `custom-meta document_type` tag is kept. Plain `ctx import jats` is unchanged. Publication types survive re-import like PubTator enrichment, an unchanged twin is republished once when its types become known, and `enrich pubtator` re-visits papers enriched before publication types existed.
  - Engine: `jatsToDocument(...).meta.license_slug` exposes the normalised licence (`cc-by`, `cc-by-nc`, `cc0`, `cc-mark`, …) the `#license-*` tag carries.

- 12d0667: **Structure rules: a nest owner can enforce folder layout, naming formats, placement and templates.**

  **Behaviour changes in every vault, with or without structure rules:**

  - No NEW documents under a root-level `packs/` folder (packs live there). Existing ones stay readable but can no longer be published.
  - A new or updated document id may not contain `\` or a control character, or run over 1024 characters. A NEW name may not be over 251 bytes.
  - Existing documents with such ids stay readable and erasable. One already on disk whose names the file system holds (up to 255 bytes, or UTF-16 units on Windows) can still be updated and published, as long as its id is within 1024 characters.
  - `encryptVault` refuses to run when sealed files exist but `.context/encryption.yaml` is gone (see `unreadable-documents.md`).

  - New optional `.context/config.yaml` keys (spec §11.1.1): `structure` (`enforce`, `closed`), path-pattern `folders` entries with `types`, `folder_name`, `file_name` (token patterns like `{date}-{slug}` or a guarded `/regex/`), `template`, `required` and `files`, and named `templates` with `required_sections`.
  - Every write enforces them when `structure.enforce` is true — `context_create`, `context_update`, `context_delete`, `context_import` (both `files[]` and `documents[]`, with a refused document's history and folder files refused too), `context_import_pdf`, approving a held edit (`approveReview`) or drift suggestion (`approveSuggestion`), every publish (`publishDocument`/`publishDocuments` judge it: a first publish in full, a later one against the last sealed version — so `context_publish`, `context_import ids[]`, `context_update publish:true`, review approval and the legacy tools all agree; an import overwrite is judged as its publish before it lands; history that cannot be rebuilt is judged in full and never blocks the publish that repairs it, and a refused publish quarantines nothing; grandfathering trusts only a sealed head that rebuilds, versions strictly increasing, and matches its own content hashes (`sealedHead`), judged in the normalized view those hashes cover, with headings read by one line model (CR, LF and CRLF each end a line, as CommonMark does) for the live file and the head alike; a segment over 1000 entries, or whose replay walks over 128 Mi characters (the text's length once per diff, counted as it replays), is not trusted; one import reads, hashes and replays at most `limits.importReplayChars` (default 512 Mi) across its histories — its verdicts and its bulk publish share it, the bulk publish judging in the order given and never cutting short a document that passes the full check or has no history — and over it `files[]` are refused and asked to split, while a document the publish could not judge is reported "not published — publish it in a separate call" (a `NaN` setting is the default, never unlimited), and no history is read past 64 Mi characters (no version file over 320 MiB (five bytes per character of the 64 Mi cap) is read at all, nor a history.yaml on disk over 16 MiB parsed); histories are read outside the replay queue, one artifact at a time, and no file larger than five bytes per character of room left in its cap and the budget — nor any file that is not a regular file (a FIFO, a device) — read at all; a restored history the same as the one on disk is rebuilt once; a document that passes the full check is never replayed, so the budget only touches documents that break a rule; replays run one at a time and yield to the event loop; every patch application (replay, reconstruct, held edits, suggestion approval) applies a hunk only where its header says, in order and inside the text — every engine patch was made against exactly that text — so no patch can buy a search across the document or a copy past its end; a held edit or suggestion that no longer applies — or would land elsewhere than it was made, checked against the body it proposed (`applyStagedEdit`) — is reported stale — a held edit in the review listing and the current proposal too, so a later hold never builds on one it cannot carry (`applyPatchBounded`); a forget stub (`status: forgotten`, empty body) owes no required sections, so an enforced vault's own export round-trips, and grants nothing as a baseline — nor does a `source` under `sources/` or a head that does not parse; an imported history's head is judged as an update over the head the vault holds now (so a grandfathered document's own export restores over it); an unreadable on-disk history refuses its set, an unparseable one may be replaced; an import judges only files that will land (a refused file takes its history with it, `history.yaml` is written last) and judges a document against the head its history will have after the call, and an import is refused when the history the vault will hold after it (its files over what is there — under its own `history.yaml` and under the one already on disk) does not rebuild and verify, or ends in a version the full check refuses — a document may still arrive before or after its history; an import refuses any path spelling a machinery folder another way (`.versions::$DATA`, `.ver\u200Bsions`), so a decoy never vouches for the files beside it; an import never replaces a sealed PDF binary — sidecar (judged against the bytes on disk, or the sealed head's `pdf.sha256` when none are there) or archive — with other bytes, judged on the bytes on disk, so the same bytes always land, a sidecar with none on disk lands (verify and publish hold it to its `.md`, so chunked restores land in any order), and neither a retyped `.md` nor an unverifiable history frees a pdf node's sidecar; a `.pdf` beside an ordinary document is an ordinary file whose replaced bytes are archived first, and a never-sealed node takes the sidecar its `.md` names; a refused document or sidecar takes its family (the other of the pair, its history), a refused archived PDF does not; a document's `.versions/` folder takes no nested paths and no file in its place, nor in the place of `.versions/`, no folder in the place of a root ledger (`context_history.yaml`, `context_latest.yaml`, `chain_events.yaml` — one would stop every checkpoint or forget), and no dot-named entry (an import could otherwise plant the vault's own write lock); a set that brings a version file is always replayed; the history already on disk is judged with the call's files only where their bytes match its pinned hashes, and only when that changes its head; new PDF versions come through `context_import_pdf`), `ctx pull`, and the deprecated MCP `create_document` / `update_document` / `delete_document`. Refusals are `VALIDATION_FAILED` with a message naming the rule and the expected format; a rule that does not compile refuses writes with `CONFIG_ERROR` only in an enforced vault, never blocks reads, and `context_structure` reports it as `error`. Report-only rules write and refuse nothing. Existing content is grandfathered. Existing `folders:` blocks (template labels, any folder name) keep working.
  - Owner regexes are restricted to an exact grammar (no repeated groups, ≤ 3-digit quantifier bounds, literal braces/brackets escaped) and matched by a linear-time position-set matcher — never the backtracking engine; token patterns run on it too, and classes follow ECMAScript Annex B (`[\d-z]` is a union, not a range). Malformed rule keys no longer make the config unreadable; they refuse writes only in an enforced vault. The reserved-path guard runs on every publish and folds case fully (`ſ`), drops NTFS `:stream` suffixes and refuses control characters. `NestStorage.init` keeps the rules over a re-init (and refuses a config that is not YAML but names them), and `ctx init` filters starters through them and publishes them as one batch. `enforce` other than `true`/`false`, or a `structure` that is not a mapping, is a CONFIG_ERROR, never off (`isEnforced`; `context_structure` reports it as enforced). First publishes scaffold in one directory crawl per top-level folder and one linear subtree pass (deep ids and wide batches no longer hold the vault lock), and only published or approved documents occupy a folder. `structure: false` is off. Re-init refuses any config that is not valid YAML. Imported file paths are size-checked before writing, reads measure the `.md` file an id names, and import failures report vault-relative paths, so no error reports the vault's absolute path. Imports keep `INDEX.md`/`README.md` names (refused beside another spelling of the name, in the folder or the call, and never renamed); an export's `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` are slugified like any other file and come back as draft nodes, key a `./`-spelled document's history as its slug does, and plan colliding names in linear lookups. Heading parsing and rule-key trimming are linear. `setStructure` refuses a config symlinked outside the vault. Token patterns are limited to ≤ 3 non-adjacent variable-width tokens, rule sets to 256 folder rules, and each (format, name) is evaluated once per check.
  - No create, update, import or publish touches a document under `.context/`, `.versions/`, `_suggestions/` or the root `packs/`, or with a `\` or control character in its id, or an id over 1024 characters or with a name over 251 bytes (`assertWritableDocumentId`; an update checks before it writes; trusted restores are not exempt; rollbacks, czar direct edits and suggestion approvals too, via `commitNewVersion`). Deletes and forgets — imported forgets included — refuse `.context/`, `.versions/` and `_suggestions/` paths (`assertErasableDocumentId`; `assertNotMachineryPath` also backs `NestStorage.writeDocument`/`deleteDocument`), and an imported forget record naming no document of the vault (`../`) is neither logged nor applied. A name with `~` and a digit is checked where it resolves (`assertResolvesOutsideMachinery`, on every write and erase): an NTFS short name (`VERSIO~1`) for a reserved folder is refused, while `Plan~2` stays an ordinary, writable and erasable name. Name comparisons drop default-ignorable code points (HFS+ ignores them). Rules compare roots and exemptions exactly; enforced rules refuse another spelling of the content root (`NODES/`, `nodes./`, `nodes:x/`) as `FOLDER_NOT_ALLOWED`, since one volume reads it as `nodes/` and another as an unjudged folder. Those root-spelling refusals apply only under enforced rules; there, existing `Nodes/` documents stay editable (grandfathered) but cannot be newly created there. A rule key's `Nodes/` prefix matches without case.
  - An enforced write that creates a folder also creates its required subfolders and files (drafts from their templates; best effort, never failing the write). A write held for review is scaffolded on its first publish, whichever surface approves it (`scaffoldFirstPublish`). A required file can be deleted only as the last document in its folder.
  - New core op `context_structure` (`folder`, `report`) — on the MCP server automatically, and as `ctx structure [--folder] [--report] [--json]`, local and remote with identical JSON. `ctx add` without `--body` starts from the folder's template.
  - New engine exports: `enforcedStructure`, `missingFolders`, `scaffoldFolders`, `scaffoldFirstPublish`, `assertStructurePublish`, `structurePublishViolations`, `isEnforced`, `assertStructureUpdate`, `assertStructureDelete`, `assertWritableDocumentId`, `assertNotMachineryPath`, `assertErasableDocumentId`, `assertResolvesOutsideMachinery`, `assertWritableDocumentPath`, `machineryAliasSegment`, `sealedHead`, `assertFitsFileSystem`, `comparableSegment`, `compileStructure`, `checkDocument`, `checkUpdate`, `checkFolder`, `checkDeleteDocument`, `checkDeleteFolder`, `scaffoldPlan`, `auditStructure`, `resolveFolder`, `describeStructure`, `enforceStructure`, `setStructure` (rewrites only the rule blocks of `config.yaml`), `structureReport` (the compliance report for any rules, saved or a host's draft — Community judges a draft with it before saving), and `OperationContext.structure: "skip"` for trusted hosts restoring a whole vault.
  - **Security:** an imported `.pdf` in an encrypted vault now lands sealed (it was written as plaintext), and a forgotten PDF's bytes are refused at any path and under any name, not only as an archive, and a `.md` with broken frontmatter is still checked for a forgotten path or body. `context_verify` reports an unreadable version artifact instead of failing the vault. A version artifact that is present but unreadable (a directory, EACCES) is corrupt history, never "missing" (`readKeyframe`/`readDiff`). Heading, section and link scanning and the frontmatter delimiter share one line model (CR, LF, CRLF); `extractSection` returns LF-joined text. `context_import` `files[]` no longer writes anything under `.context/` or a document under the root `packs/` (an import could previously overwrite `config.yaml`, turning off the review gate), and no write op accepts a document id under `.context/` (Windows trailing-dot names included). Trusted hosts restoring a vault pass `structure: "skip"`.
  - Plugin: session start shows the pinned/working-directory vault's rules; the capture and curator agents check `ctx structure` before writing.

- 12d0667: **One unreadable file no longer takes a vault down, and bare ids find the document they created.**

  - A document whose frontmatter does not parse or has the wrong shape (`tags: 5`, a scalar), or (in an encrypted vault) whose sealed bytes do not open with the vault's key, is skipped by listing and search instead of failing them for the whole vault — and a write no longer reports failure after landing because of one. `context_verify` and `ctx verify` name it as `unreadable_document`. A checkpoint sealed while a document is unreadable carries forward the entry the previous checkpoint held for it, so the chain never records a deletion that did not happen. A single scalar tag (`tags: project`, as Obsidian writes it) now reads as a one-tag list.
  - A vault whose key is missing or wrong, or whose files are sealed under a key its config does not hold, still refuses to read — never listing empty. `encryptVault` refuses to mint a new key while sealed files are present and the config is gone.
  - `context_import` refuses a document that would not read (a host restoring a whole vault keeps what it brings).
  - `context_verify` reports a `history.yaml` that is a folder or a link as `unreadable_history`; it used to drop the document from the check and pass.
  - A bare id (`doc`) that names no document resolves to the one `context_create` made for it (`nodes/doc`) in `context_update`, `context_get`, `context_delete`, `context_forget` and `context_forget_log`; a document at the bare id itself still wins (flat vaults). Every such id is validated before anything is read for it.
  - New: `NestStorage.readDocumentText(id, raw)` reads a document from text as the vault would read it from disk; `discoverDocuments` takes `onUnreadable`; `FrontmatterShapeError` and `ForeignVaultKeyError` are exported.

### Patch Changes

- 12d0667: **Publishing a large document no longer freezes the process.** A new version of a document was stored as a diff against the previous one, which meant rebuilding that version from its keyframe and diffs, then diffing the whole text, all without letting other work run. On a 10 MB document with a dozen versions that held the process for seconds, and every other request waited, including requests for other vaults. Three changes: rebuilding a past version now lets other work run as it goes; a version is stored as a full snapshot instead of a diff when the document is over 1 MiB on either side (the new text or the previous one), so publishing it never replays its history or diffs a large text; and the index rebuild after a write skips the link scan for bodies that contain no links. Every version still rebuilds to exactly the same bytes, and existing histories are untouched. The trade-off for documents over 1 MiB: each new version takes a full copy on disk, and `ctx history --diff` / `context_versions` show no diff for those versions.
- 2272496: A selector with `OR`, `AND` or `NOT` written as words (`#a OR #b`) now fails with a hint naming the right operator (`|`, a space or `+`, `-`) instead of suggesting `nodes/OR` or `#OR`. `ctx validate` also checks every pack's `query` and reports one that won't parse, so a broken pack shows up before someone queries it. It also reports a pack file that is not valid YAML or is missing a required field (both used to crash validate or be skipped silently), and packs saved as `.yaml` are now read alongside `.yml`. In `ctx validate --json`, pack errors carry a string `rule` (`"pack-query"` or `"pack-file"`) where document rules are numbers.

## 2.12.0

### Minor Changes

- ce831be: Add the `view` node type (spec §1.12): a governed composition of other nodes. A view's required `view` frontmatter block is a layout of blocks (`md`, `list`, `summary`, `html`, `table`, `kpi`, `chart`, `callout`, `metric`, `data`) that name what to show and where it comes from. Being frontmatter, the layout is versioned and hashed like any node, so approving a view approves its layout.

  - **Validation (rules 30–36, §13.5):** the block is required on `type: view` and forbidden elsewhere, needs at least one block with exactly one kind each, and is strict at every level. Every `ref`/`binding` must be a node path or `contextnest://` URI, never a URL, so no URL, credential or unknown key can ride inside a view. Refs carry no `@`/`#` suffix: an `md` block pins with `version`. Selectors must parse, `from`/`data_from` must name an earlier block's id, and a `render: pinned` view must pin every `md` block.
  - **Writes:** `context_create`, `context_update`, `context_import` and the MCP `create_document`/`update_document` tools take a `view` parameter. A node can be created as a view or re-typed to and from one in a single call, as with `source` and `skill`.
  - **Resolution:** new `resolveView(node, { documents, reconstructVersion?, includeDrafts? })` resolves `md`, `list` and `callout` blocks from the vault under retrieval visibility (published only by default; forgotten nodes never resolve). A pinned version is served only while its node is still published. `documents` is the reader's scope: the engine applies status visibility, and access control and `audience` are the caller's. It returns a structured result, a markdown rendering and what a render receipt needs: each `md` block's `ref@version` and content hash, each `list` block's members and set hash, and `viewFingerprint(view)` over the layout. Other kinds come back as `status: "server"` for the serving implementation.

  This only widens the vocabulary, so no existing document changes bytes or hashes. §13 rule 6 now counts 15 node types (it said 13).

### Patch Changes

- 0d7f082: **Folder import does less storage I/O.** On a network-backed vault (Cloud Storage via gcsfuse) every file operation is a round trip, and a few hundred documents paid several of them each in places where none were needed.

  - `context_import` checks whether its incoming files already exist in the vault in parallel, not one file at a time. Path planning is unchanged: same targets, same `-2`/`-3` collision numbering, same warnings.
  - A checkpoint sealed with no readable head (the first one in a new or freshly imported nest, or after an unreadable `context_history.yaml`) no longer walks the vault and reads every `history.yaml`. It takes the hashes the publish just sealed and reads history only for published documents those don't cover, as a seal on top of an existing head already did.
  - `publishDocuments` takes an optional `preloaded` map of documents the caller already read under the same lock; discover-mode `context_import` passes its scan, so each document is no longer read a second time before it is published.
  - Publishing a document with no history lists its `.versions/` directory once instead of twice (`nextVersion` and `createVersion` accept an optional `knownSealed`).

  Sealed versions, chain hashes and checkpoints are the same as before.

## 2.11.0

### Minor Changes

- 2c90a57: Add `task` to `NODE_TYPES`: a unit of work on a project board. The body is markdown, and board fields (`assignee`, `due`, `priority`, `parent`) are ordinary `metadata` keys. There are no type-specific validation rules (it validates like `document`), and whether a task goes through review is up to the server's governance. This only widens the vocabulary, so no existing document changes bytes or hashes. Spec §1.6 and the MCP `frontmatter_fields.type` enum list it.

### Patch Changes

- 7b09d12: **A PDF import resolves an explicit id to its on-disk casing (#117).**

  On a case-insensitive filesystem (macOS, Windows), `context_import_pdf` / `ctx import pdf --id nodes/report` finds an existing `nodes/Report.md`, but used to carry on under the caller's spelling: it versioned the node as `nodes/report`, wrote the sidecar to `nodes/report.pdf` and recorded `pdf.file: nodes/report.pdf`, which then failed validation rule 26 against the id discovery reports. The import now resolves the id to the spelling each directory lists before it derives the sidecar path, `pdf.file` or the version history from it, and returns that id. `deleteDocument` likewise removes a pdf node's sidecar when the node is addressed in another casing. A node written before this fix, whose `pdf.file` carries the caller's casing, is repaired by a same-bytes re-import, and is still deleted with its sidecar when addressed in that casing. On a case-sensitive filesystem nothing changes.

  New: `NestStorage.resolveDocumentIdCasing(id)`.

## 2.10.0

### Minor Changes

- fbfd50a: **Publishing reads far less from disk, and bulk approval keeps the reviewer's note.**

  - A publish now reads each document's version history once instead of five times, and no longer reads the document back after writing it: the history is reused across picking the next version number, rebuilding the previous version for the diff, and appending the new entry, all under the same lock. The checkpoint takes the chain hash of the entry just appended instead of re-reading the history, and the index rebuild reuses the checkpoint just sealed. Chains, version numbers, diffs and checkpoints are computed exactly as before; only repeated reads are gone. On network-backed storage each of those reads was a round trip.
  - `context_import` takes an optional `note`, recorded in the version history of every document the call publishes. With `ids` alone (for example a bulk approval) the batch's single index rebuild rewrites only the folders of those documents.
  - New optional inputs for callers that already hold the data: `knownHistory` on `VersionManager.nextVersion`, `createVersion` and `reconstructVersion`; the just-sealed entries on `CheckpointManager.createCheckpointFromVault`; `latestCheckpoint` on `regenerateIndex`; `indexOnlyBatchFolders` on `publishDocuments`. `publishDocument` now also returns the `checkpoint` it sealed. Calls without them behave as before.

- 1b97da6: **Publishing or approving one document no longer rewrites every folder's index.** The index rebuild that follows a publish now rewrites only the INDEX.md of the folder the document lives in, since a folder's index lists only its own documents; context.yaml is still rebuilt in full. Agent configuration files (CLAUDE.md, GEMINI.md, .cursorrules and the rest) are only written when their content actually changed. On a nest with many folders this makes each publish, and each approval in a bulk review, far cheaper. The rebuild takes a new optional changedIds option to scope it; calls without it behave as before.
- 6c9738a: **`context_search` returns `count`, the total number of matches, next to `results`.**

  With `limit` set, a capped page could read as the whole answer. `searchOp.output` now has a required `count: z.number().int().nonnegative()`, filled with every published match _before_ the `limit` slice. The name matches the hosted REST and MCP search responses, which already return `count`. `total`, which carried the same number, stays as a deprecated alias so existing clients keep working. `ctx search` (local and remote) reads `count` first and falls back to `total`, so its "… N more — raise --limit" footer now also appears against a hosted nest that sends only `count`.

### Patch Changes

- fbfd50a: **Approving an external edit or suggestion, rolling back, and publishing from the MCP server now read less from disk.** Approving a staged suggestion reads the document's version history once instead of four times, and a rollback or direct edit once instead of three times; version numbering, diffs and chain hashes are computed exactly as before. The MCP server's create, update and publish tools rebuild only the published document's folder index and reuse the checkpoint the publish just sealed, matching `context_publish`.
- fbfd50a: **A publish no longer re-creates directories that already exist.** Every write on the publish path — the document, its diff or keyframe, its history entry, the checkpoint, each folder index and each agent configuration file — first ran a `mkdir -p` on its directory, about ten per publish, and on network-backed storage each one is a round trip even when the directory is already there. Writes now go straight to the file and create the directory only if it turns out to be missing, then write once more; the checkpoint append, which only ever extends an existing file, no longer touches directories at all. A publish into an existing folder drops from twelve directory calls to the two the vault lock needs. New folders are still created on demand, and nothing is kept in memory.
- fbfd50a: **Rebuilding a past version reads its files together.** Reconstructing a version read its keyframe and then each diff after it one at a time — up to ten back-to-back reads, each a round trip on network-backed storage. The files it needs are known from the history up front, so they are now read together, up to ten at a time, and applied in the same order — a window is applied and released before the next is read, so memory stays bounded however long the replay. Every publish rebuilds the previous version to compute its diff, so this shortens every publish, as well as version reads and integrity checks. Results and errors are unchanged: a missing or unreadable file fails at the same point it did before.
- fbfd50a: **Approving a held edit rebuilds the approved content once.** `approveReview` (used by `ctx review approve`, the review gate and the MCP review tools) rebuilt the document's approved content once to check its holds and again to apply the chosen hold, each time reading the version history twice. It now rebuilds it once and reuses it, and the rebuild uses the history it already read: five history reads become two, and the keyframe-and-diff replay runs once instead of twice. Stacking a new held edit (`currentReviewProposal`) and staging one (`stageReviewHold`) benefit the same way.
- 6c9738a: **Full-text search ignores stopwords, weights titles, and drops weak partial matches, so a natural-language question retrieves the nodes about its topic.**

  Hosts pass the user's question straight through as the search text. Words like "what", "is", "the" and "for" were indexed and OR-matched, so every node containing "the" came back as a hit, and chat hosts cited them. `Resolver.search` (behind `context_search`, `ctx search`, and `contextnest://search/…` in `context_query`) now drops English stopwords from both the index and the query, boosts title (×3), tags (×2) and description (×1.5) over body, and drops partial hits scoring below 5% of the best hit. Documents matching every query term are always kept. A query made only of stopwords returns nothing.

- fbfd50a: **A publish lists the vault once instead of twice.** Sealing the checkpoint and rebuilding the index after a publish each read and parsed every document in the vault. The checkpoint's listing is now handed to the index rebuild, which uses it instead of listing again (`regenerateIndex` takes it as `docs`; `publishDocument` returns it as `vaultDocs`). Applies to `context_publish`, create/update with publish, review approval, bulk `context_import`, and the MCP server's publish tools. Without a document cache (the CLI and the MCP server) this halves the reads a publish makes on a large or network-mounted vault.
- fbfd50a: **Publishing no longer re-reads the whole forget log each time.** Every publish checks the vault's forget log so forgotten content cannot come back, and that meant reading and parsing the entire log — which grows with every delete and forget — on every publish. The parsed log is now reused until the file's size or modification time changes or it is replaced, so a publish costs one file stat instead of a full read. Only a log of up to 256 KB is kept in memory; a larger one is read on each check as before, so memory use stays bounded. A forget recorded by any process on the same storage changes the file and is picked up on the next check, so the protection is unchanged.

## 2.9.1

### Patch Changes

- f066122: Sealing a checkpoint no longer reads every document's history. Each publish seals one, and it used to read every `history.yaml` in the vault, under the vault lock. On a network-backed mount that is one round trip per document, so a single publish (a governance approval) took close to a minute on a large vault. The seal now reuses the previous checkpoint's chain hash for each document whose version did not change, and reads only the rest. A history that the same storage instance rewrote, moved aside or deleted is always read again, because a repair can re-hash a version without changing its number. Checkpoint contents are the same as before.
- 40d6eba: Anti-resurrection: `context_import` (and any other write) now refuses erased content under a new title. Forgotten bodies were matched by a hash of the raw body, so the same text wrapped in different blank lines (`ctx add` writes `"\nX\n"`, an import `"X"`) never matched. Bodies are now trimmed before hashing; the untrimmed hash is still checked so forgets recorded by earlier versions keep refusing an exact copy.
- 40d6eba: An explicit `status:forgotten` selector now returns the forgotten stub from `ctx query`, `context_query` and the query-backed resolve surfaces (spec §6.3.3). The query engine matched the stub and then dropped it in its retrieval gate, and its default (graph) mode reads a published-only `context.yaml` that never holds stubs. A selector that asks for `status:forgotten` in a positive position now runs in full mode and keeps stubs; every other selector still hides them.
- 40d6eba: `contextnest://search/…` selectors in graph mode (the default for `context_query`, `ctx query` and the deprecated MCP `search` tool) now match body text. They searched only the titles, tags and descriptions in `context.yaml`, so a word that appeared only in a document's body returned nothing. Graph mode now seeds from the same published full-text index `context_search` uses.

## 2.9.0

### Minor Changes

- 88040ab: Opt-in encrypted vault mode. `ctx init --encrypted` and `ctx vault encrypt` (migrate in place, resumable) store note bodies, keyframes, diffs, suggestion patches, history notes, `context.yaml` and pdf binaries encrypted at rest with AES-256-GCM (Node built-in `crypto`, no new dependencies). `ctx vault decrypt` reverses it. Front matter stays plaintext for indexing. The data key is wrapped by a key held in the CLI's secure credential store (OS keychain, or the encrypted file store; interim 0600 file only when neither is available; `CONTEXTNEST_VAULT_KEY` overrides) and by a one-time recovery passphrase shown at init (`CONTEXTNEST_VAULT_PASSPHRASE` to unlock). `content_hash`/`chain_hash` stay defined over the plaintext, so `ctx verify` gives identical results for an encrypted and a plain copy of the same history. Without the key, verify reports `encrypted_key_required` and never passes. New verify findings: `decryption_failed` (GCM tamper detection) and `unencrypted_file`. Default vaults are unchanged. See docs/encrypted-vaults.md for the threat model.

  Also fixes a pre-existing bug where the first version of every new document was annotated "Chain restarted — no readable history.yaml": the restart check counted the keyframe the same call had just written.

- c143ac4: The forget protocol: erase a node and keep `verify` passing (spec §6.3)

  `ctx forget <path> --reason <code> [--requested-by <who>]` (MCP / API:
  `context_forget`) erases a node's content from its whole history — every
  keyframe, diff, archived PDF binary, staged suggestion and version note — while
  keeping each version entry's `content_hash` and `chain_hash` unchanged and
  marking it `tombstone: true`. Because a chain hash is computed from the content
  hash, never from the content, every later entry and every checkpoint binding
  still verifies: `ctx verify` treats a tombstoned entry as hash-only and reports
  it under `tombstoned`, not as an error. The reason is a closed code
  (`user_request | legal | retention_expiry | error`), never free text.

  The live file becomes an empty stub with the new sixth status `forgotten`,
  sealed as a keyframe version and a checkpoint. Every `contextnest://` URI for
  the path — floating or pinned `@N` — resolves to that stub (status
  `forgotten`, empty body), not to nothing. Forgotten nodes are excluded from
  retrieval, search, listings and selectors unless `status:forgotten` is asked
  for. `forgotten` cannot be set through create/update. Readers that predate it
  normalize it to `draft`, which keeps the stub out of default retrieval.
  Reconstructing a forgotten version fails with `VERSION_FORGOTTEN`.

  Every forget appends a `document.forgotten` event to
  `.versions/chain_events.yaml`: who, when, reason code, requested-by and which
  versions, plus the erased content's hashes, never the content itself.
  `ctx forget-log [path]` (`context_forget_log`) reads it back.

  Anti-resurrection: that record refuses the forgotten content wherever it turns
  up. Publishing or creating at a forgotten path, publishing a body whose checksum
  matches an erased revision, and importing (`context_import` `files`) a
  pre-forget live file, keyframe, diff, history or PDF are all refused
  (`FORGOTTEN_DOCUMENT`), at the original path or under a new name. An import
  that carries a `chain_events.yaml` has its forget records merged into the
  receiving vault's log instead of overwriting it, and they are re-applied to any
  pre-forget copy the receiving vault holds. A copied vault carries its
  tombstones. `ctx verify` reports `forgotten_content_present` (erased content
  back on disk) and `unrecorded_tombstone` (a tombstone or `forgotten` status no
  recorded forget accounts for).

  **`ctx delete` is now logged.** `context_delete` (and the legacy
  `delete_document` tool) removes the file and its history exactly as before,
  and also appends an audit-only `document.forgotten` event with `mode: delete`
  (who, when, reason code, the deleted versions' content hashes), visible in
  `ctx forget-log`. It refuses nothing: the path can be re-created and a
  renamed copy of the content keeps verifying, and an import never deletes local
  documents because of it. The new `reason_code` / `requested_by` inputs
  (`--reason`, `--requested-by`) go on the record; `purge: true`
  (`ctx delete --purge`) deletes without one. To erase content and refuse its
  return, use `ctx forget`.

  Not in this release: version-range forget (§6.3.2 re-keyframing), lineage
  `review_required` flags (§6.3.4) and the `expires_at` / `retain_until` lifespan
  keys (§6.3.5).

- 0987465: Add `PENDING_CONFIRMATION` to the operation error catalog (`ERROR_CODES`) and to `context_create`'s declared errors. A governed host that holds agent writes for a reviewer (the Community push-confirmation gate) answers a create with this code: the write was accepted, not failed, and does not exist until a reviewer confirms it. Clients can now branch on the canonical code instead of a host-local string.
- 668acf7: Human review gate, on by default for new vaults. `ctx init` writes `review: on` to `.context/config.yaml`; with it on, `ctx add` / `ctx update` and MCP `context_create` / `context_update` hold the write for approval instead of publishing it — a new document lands as `pending_review`, an edit to a published document is staged under `_suggestions/` while the published version keeps serving, and nothing is versioned or checkpointed until approved. At a terminal the CLI asks `Held for review. Publish? [y]es / [n]o / [a]lways (turn review off)`; without one it never blocks and prints `Held for review: ctx review approve <path>   (turn off: ctx config set review off)`. MCP results carry `held_for_review` and a sentence telling the agent the user can say "turn off review". New: `ctx review [list|approve|reject]`, `ctx config get|set review`, `--publish` on add/update, the `context_review` MCP tool, and a `review` input on the `context_create` / `context_update` catalog ops. Vaults without the key (created before this release) keep publishing immediately.

  The deprecated MCP `create_document` / `update_document` tools are gated the same way. `ctx review approve|reject` act only on held writes (`pending_review` nodes or held edits), never on plain drafts; `ctx config` / `ctx review` refuse a remote `<server>/<nest>` alias. The Claude Code plugin knows about held writes: the capture and curator agents report them for the user to approve instead of claiming a publish, and the sweep-check hook skips a held `ctx update` rather than diffing an older, unrelated edit.

- 1cdd7b1: Integrity check rebuilds every recorded version, and repair reports what a
  reader can still be served

  `ctx verify` / `context_verify` proved each version artifact matched what the
  history _records_ — never that the chain still _replays_. An import that
  overwrote version artifacts and rewrote their fingerprints to match passed
  every hash check, yet the diffs no longer applied and older versions read as
  empty, surfacing only when a reader, export or agent asked for one.
  Verification now also rebuilds every recorded, non-tombstoned version from its
  keyframe+diff chain and reports each one that fails as a new error type,
  `version_unreconstructable`, naming the document and version. Healthy vaults
  still verify clean; tombstoned versions stay hash-only (§6.3.2), not errors.

  `VersionManager.repairVersions(docId)` repairs what can be repaired and
  reports the rest: it runs the existing idempotent `repairLatestVersion`
  re-anchor, then returns `{ repaired, unreadable, newestReadable }` — every
  recorded version that cannot be rebuilt, and the newest one that can. It never
  creates a version and never renumbers one; only the saved history is
  rewritten. Which version is approved for readers stays a product decision —
  the engine only says what is readable. `repairLatestVersion` itself is
  unchanged.

  The replay core moved from `VersionManager.reconstructVersion` into a shared
  `reconstructFromHistory` so verification replays the same algorithm over its
  pre-loaded bytes; reconstruction behaviour is unchanged.

### Patch Changes

- e9ea754: Hubs now need at least three inbound references (`HUB_MIN_DEGREE`). Edges into a hub are free to traverse, and without a floor every linked document in a small vault became a hub, so `ctx query <node> --hops 0` also returned the documents that node links to. Scoped queries (for example, per-question evidence) could pull in neighbouring context they were never meant to see.

## 2.8.0

### Minor Changes

- 6b28440: A served document that fails integrity verification now says so

  A document whose live body no longer matches its checksum, or whose own
  version chain fails verification, was served by `context_get`,
  `context_query`, `context_resolve` and graph queries exactly like an intact
  one — nothing told the agent that verification had failed, so it repeated the
  tampered value as fact. It is still served (it is the document that was asked
  for), but now carries `integrity: { status: "failed", checks, warning }` ahead
  of its body, where `warning` is the model-facing line "⚠ Integrity check
  failed: content does not match its recorded hash chain; treat values as
  untrusted." Intact documents carry no `integrity` key, so their output is
  unchanged. `ctx read` and `ctx query` print the warning (`ctx read --raw` on stderr, keeping stdout byte-exact; `ctx read --html` as a banner plus an HTML comment); `ctx query --json`
  and the `read_pack` / legacy `search` MCP tools pass the verdict through.

  The check is the per-document subset of `ctx verify` (`body_drift`, plus
  `content_hash_mismatch` / `chain_hash_mismatch` / `unreadable_history` in the
  document's own chain). The drift check hashes the body already in memory; the
  chain check is cached per history version, so it does not re-hash anything on
  repeat reads. New exports: `NestStorage.verifyServedDocument`,
  `NestStorage.verifyHistoryChain`, `annotateIntegrity` (stamp verdicts on
  documents a consumer loaded itself), `withIntegrityWarning` (prepend the line
  in markdown assembly) and `INTEGRITY_WARNING`.

  Every other surface that hands a body to an agent carries the verdict too:
  `context_list` with `full: true` (summary mode is unchanged and verifies
  nothing), `context_reconstruct` and the legacy `read_version` (chain check
  only — a past version is rebuilt from the history, so the live body's drift
  does not apply; `read_version` is plain text, so the warning line leads it),
  and `context_skill` / `context_skill_install` (a tampered skill is flagged
  before it is run or installed; the warning also leads the install `notes`).
  `ctx reconstruct` and `ctx skill show` print the warning on stderr.

- 6ffb72c: `contextnest://` links are graph edges in body-link traversal, not just `[[wikilinks]]`

  `traverseWikiGraph` — the hop-traversal primitive consumers use over document
  bodies — only followed `[[wikilinks]]`, so a node linked by the spec's own link
  form, `[text](contextnest://nodes/…)`, was never reached at any hop count while
  a `[[wikilink]]` at the same distance was. It now follows both: a
  `contextnest://` link, including the pinned and anchored forms
  (`contextnest://nodes/foo@3#bar`), produces the same edge a `[[nodes/foo]]`
  wikilink does. Dangling links are dropped; links inside code spans and fences
  are ignored, as for wikilinks. `resolveWikiSeeds` / `resolveWikiTarget` accept
  `contextnest://` seeds. New exports: `extractLinkedIds` (every node a body links
  to, both forms, resolved), `resolveContextLink`, `contextLinkTarget` (the
  shared pin/anchor stripping `buildRelationships` now also uses).

  Index-time edges now agree with traversal on _whether_ a link is an edge, not
  only on where it points: `buildRelationships` (context.yaml, backlinks) no
  longer emits a `reference` edge for a local `contextnest://` link whose target
  is not a published document — a dangling node link, a draft, or a
  tag/folder/search URI. These are counted in the new
  `RelationshipStats.unresolvedContextLinks` and reported by `ctx index`.
  Cross-namespace links (with an authority) still produce an edge to their full
  URI. Self-links via `contextnest://` are dropped, as they already were for
  wikilinks.

## 2.7.0

### Minor Changes

- 309d2b4: Import scientific literature as markdown twins: `ctx import jats`, `ctx import pubmed`, `ctx enrich pubtator`

  **Engine** gains `jatsToDocument()` — a deterministic, offline JATS XML →
  markdown converter (PubMed Central `*.nxml`, publisher deposits, AGA's
  `nigel-enrich` envelope). The twin's frontmatter carries the NLM-curated graph
  as query tags (`#pubtype-srma`, `#year-2024`, `#journal-…`, keywords,
  `#license-cc-by`, `#status-retracted`, `#has-erratum`) and `metadata` holds
  `doi` / `pmid` / `pmcid`, authors, the parsed reference list and
  `source_sha256`. The body keeps one paragraph per line with its JATS id as a
  trailing block anchor (`… ^p_4_2`), GFM tables, figure captions, LaTeX math
  and numbered references. `linkCitations()` / `buildCitationIndex()` turn
  references that name another paper in the vault into `[[wikilinks]]`.

  **CLI**: `ctx import jats <paths…>` (idempotent on `source_sha256`, one
  checkpoint per batch, `--keep-xml`, re-links earlier papers when a cited one
  arrives), `ctx import pubmed --term …` (E-utilities → PMC open-access JATS →
  same importer), and `ctx enrich pubtator` (NCBI PubTator 3 entities and
  relations, MeSH-normalised, promoted to `#mesh-` tags). NCBI's 3 req/s limit
  is throttled and retried; `NCBI_API_KEY` raises it.

  `ctx read --html` now renders `[[wikilinks]]`, trailing block anchors,
  pandoc-style `^sup^` / `~sub~` and escaped pipes in table cells.

- 2d2f7b0: Add the `pdf` node type — a PDF as a first-class, versioned document (spec 1.1, §1.11)

  A `type: pdf` node's body is the text extracted from the PDF (`<!-- page N -->`
  before each page), and the PDF itself is stored beside the node as a binary
  sidecar, `<id>.pdf`. The new `pdf:` frontmatter block — `file`, `sha256`,
  `bytes`, `pages`, `text_layer`, `extractor`, `extractor_version`,
  `extracted_at` — binds the binary by SHA-256, and because it is frontmatter it
  is inside every version's content hash, so the PDF rides the existing hash
  chain.

  - **Import:** new core operation `context_import_pdf` (`{ bytes_base64, id?,
title?, filename?, folder?, tags?, description?, publish?, note? }` →
    `{ id, version, created, unchanged, status, checkpoint, pdf, text_layer }`),
    exposed automatically as an MCP tool, and `ctx import pdf <file...>` in the
    CLI. Passing the `id` of an existing pdf node adds a new version; the
    previous binary is archived at `.versions/<doc>/<sha256-hex>.pdf`.
    Identical bytes are a no-op. Non-PDF input (no `%PDF-` header) and
    encrypted PDFs are refused; the size cap is 50 MB by default, set by the
    host through `OperationContext.limits.pdfMaxBytes`.
  - **Scanned PDFs** import with an empty body and `text_layer: false` (no OCR).
  - **Integrity:** `verifyVaultIntegrity`, `context_verify` and `ctx verify`
    re-hash every sidecar and archived binary and report `sidecar_drift` /
    `sidecar_missing`.
  - **Lifecycle:** deleting a pdf node removes its sidecar; `context_update`
    keeps the `pdf:` block, allows title/tag/metadata/status edits, and refuses
    body edits and re-typing (import a new PDF instead). `context_create`
    cannot make a pdf node.
  - **Governance paths:** rollback restores the version's binary to the
    sidecar (archiving what it replaces); suggestion approvals and czar direct
    edits may change a pdf node's metadata but not its text or `pdf:` block.
    A `context_import` of `files` re-points a renamed pdf node's `pdf.file`
    (with a warning — the binary itself does not travel as text).
  - **Publish guard:** a pdf node cannot be published (any path — publish,
    update, bulk/folder import) unless its sidecar is present and hashes to
    `pdf.sha256`; `INTEGRITY_ERROR` otherwise.
  - **Validation:** rules 25–29 — the `pdf:` block is present iff `type: pdf`,
    and `pdf.file` must be the node's own `<id>.pdf`.
  - **Engine exports** for hosts: `extractPdf`, `isPdf`, `readPdfBinary` (a
    version's verified bytes), `readPdfMeta`, `pdfSidecarPath`, `sha256Bytes`,
    `pdfMetaSchema`, `PdfMeta`, `DEFAULT_PDF_MAX_BYTES`, `PDF_IMPORTER_VERSION`,
    and `NestStorage.writeVaultBinary` / `readVaultBinary` / `removeVaultFile` /
    `archivePdfBinary` / `readArchivedPdf` / `verifyPdfSidecars`.
  - **New dependency:** `unpdf` 1.7.0 (pdf.js for serverless runtimes, pure JS),
    loaded lazily — only when a PDF is imported. Bundled into the CLI and MCP
    server as before.
  - Spec 1.1 also lists `agent`, `artifact` and `table` in §1.6 and corrects
    §13 rules 6 and 7.

  Plain documents are unaffected: their bytes, checksums and chain hashes are
  identical, `.pdf` files are never discovered as nodes, and the `source:` /
  `skill:` rules are unchanged.

### Patch Changes

- d55709f: Graph queries return the same documents in the same order every time, and a hub no longer pulls in everything that links to it

  **Order.** `readDocuments` filled its result map as each parallel file read
  settled, so the same `ctx query` against the same vault could return the same
  set in a different order from run to run. It now returns documents in the order
  requested, which makes graph-mode results stable run to run.

  **Hub direction.** "Edges to a hub are free" was also applied when walking an
  edge backwards, so seeding a hub (for example with a tag the hub carries) pulled
  in every document that links to it at zero hop cost, even with `--hops 0`. The
  free rule now follows the direction of travel: reaching a hub is free, leaving
  one costs a hop, and walking back along `depends_on` (to a dependent rather than
  a dependency) costs a hop.

  The spec now documents behavior the engine already had: the keyframe cadence
  (versions 1, 11, 21, …), hash-input normalization (BOM stripped, line endings
  to LF), the delete-and-recreate exception to `cross_chain_mismatch`, and the
  traversal cost rules for `hops` (new §5.1.1).

- Tag validation errors now name the offending tag and the rule it breaks (e.g. `tags[1]: invalid tag "2026-09-17" — …`) instead of zod's bare `Invalid`. `ctx add/update --tags` fails fast with every bad tag listed before any I/O, and the published JSON Schema still advertises the tag `pattern`. `ctx drift reject` no longer points at the nonexistent `ctx read-version`; it suggests `ctx reconstruct <path> <version>`.

## 2.6.0

### Minor Changes

- b4d44bc: Add `client` — caller attribution on every read and write

  Every `core` operation now accepts an optional `client` object naming the
  calling agent and its session, plus any custom scalar keys:

  ```jsonc
  {
    "title": "API Design",
    "content": "…",
    "client": { "agent": "claude-code", "session_id": "s-9f2" }
  }
  ```

  A write that publishes records it on the version-history entry it seals, so
  `context_versions` answers "which agent wrote v7, in which session"; a graph
  read stamps it on the §9.2 access traces it emits; every other operation hands
  it to extension `authorize` / `onResult` hooks.

  Everything about it is optional: the object, and each field within it. No
  operation requires it, and an unattributed call is a valid call.

  **MCP** fills both fields from the connection when the caller sends none —
  `agent` from the `initialize` handshake's `clientInfo.name`, `session_id` from a
  per-process id (over stdio, one process is one client connection). Caller values
  win, merged per key, so supplying only `agent` still gains a session id. Set
  `CONTEXTNEST_NO_ATTRIBUTION=1` to derive nothing, or `CONTEXTNEST_AGENT` /
  `CONTEXTNEST_SESSION_ID` to override what the connection reports — precedence
  per key is caller > env > connection. With nothing to record, `client` is left
  off the record entirely rather than written as `{}`.

  **CLI** gains three global flags: `--agent <name>`, `--session <id>` and a
  repeatable `--client <key=value>`, with `CONTEXTNEST_AGENT` /
  `CONTEXTNEST_SESSION_ID` as env fallbacks so a wrapping agent sets them once per
  session. `ctx history` renders the recorded block on each version, distinct from
  `By:`, which is the authoring identity. Values from `--client` are stored as
  strings — coercing `version=1.0` to `1` would lose characters from an audit
  record.

  `client` is a label, not an identity claim: never authenticated, never used to
  authorize, and deliberately not an input to any hash chain, so histories
  recorded before the field existed keep verifying byte-for-byte. It is bounded
  (scalar values ≤ 512 chars, ≤ 16 custom keys) because it lands in an append-only
  audit trail, and a near-miss on a reserved key (`sessionId`) is rejected rather
  than filed as a custom key, which would leave the write silently unattributed.
  It is distinct from the `metadata` argument, which is frontmatter and describes
  the document rather than the call.

  Specified in `CONTEXT_NEST_SPEC.md` §9.4 (with §9.4.1 reserved/custom keys and
  §9.4.2 binding conventions), and the `client` field on version entries in §6.2.

## 2.5.0

### Minor Changes

- 2b9ae05: Registry hygiene and `ctx doctor`.

  A real registry was found with its default pointing at a deleted `/tmp` scratchpad and four of nine aliases `[missing]`: `ctx init` auto-registered every vault it created, including the throwaway ones agents and test runs make under the OS temp dir, and nothing could clean them up short of editing `config.yaml` by hand. Separately, the installed CLI sat two minors behind npm and the Claude Code plugin one behind its release for months, unnoticed, and `ctx init --help` listed five starters while `--list-starters` had six.

  - `ctx vault prune [--dry-run] [-y]` removes local aliases whose vault is no longer on disk (directory gone, or `.context/config.yaml` gone — the same rule `vault list` marks `[missing]`). Remotes are never touched. If the default was among them it is cleared and the command says so. Destructive: refuses without `--yes` when there is no TTY, and `--dry-run` previews against a throwaway copy of the registry. Engine: new `pruneVaults()`.
  - `ctx init` no longer registers a vault whose root is under `os.tmpdir()` (realpath on both sides, resolving the nearest existing ancestor so a directory init is about to create is judged correctly). It prints `Not registering: vault is under the temp dir (pass --register to force)`; `--register`, or an explicit `--vault <alias>` / `--set-default`, registers anyway. Outside the temp dir nothing changes.
  - `ctx vault list` prints `default vault is missing — run ctx vault prune` when the default alias points at a missing vault, and `default vault "<alias>" is not registered — run ctx vault default <alias>` when it names no entry at all (prune cannot fix that one). `ctx doctor` renders the same two remediations, and both surfaces now share the rule.
  - `ctx init --help` generates the `--starter` list from the starter registry, so it cannot drift from `--list-starters` again.
  - `ctx doctor [--json]` reports the CLI version, the bundled engine version (new `ENGINE_VERSION` export, baked in at build time), the latest published CLI version from `npm view` (3s timeout; offline or `CONTEXTNEST_DOCTOR_OFFLINE=1` → `null`, never an error), registry health (path, counts, missing aliases, whether the default is missing), whether the current directory is inside a vault and under which alias, and the installed Claude Code plugin version from `installed_plugins.json` (honours `CLAUDE_CONFIG_DIR`). Always exits 0. A prerelease sorts before the release it leads to, so `2.5.0-beta.1` is not reported as up to date with a published `2.5.0`.

- f88f102: Selectors accept a bare node id, and one grammar line is published everywhere.

  `ctx query "nodes/gtm/foo"` and `ctx resolve "nodes/gtm/foo"` now select that one node: a token starting with `nodes/` or `sources/` lexes as the same URI atom as `contextnest://nodes/gtm/foo`, composes with the rest of the grammar (`nodes/gtm/foo + #strategy`, `nodes/a | nodes/b`, `nodes/a - #old`), and terminates on the same delimiters the scheme form does. `sources/<id>` does the same for a source node. A bare word without that prefix still fails with `INVALID_SELECTOR`, but the message now suggests the fix: `Unexpected token "gtm/foo" at position 0 — did you mean "nodes/gtm/foo" (a node id) or "#gtm/foo" (a tag)?`. An unknown `word:` filter lists the valid ones (`type, status, tag, pack, transport, server`). The quoted spelling of a bad token (`"gtm/foo"`) gets the same hint instead of an opaque `INVALID_URI` from a layer down.

  The engine exports a single `SELECTOR_GRAMMAR` constant and every surface that teaches the grammar renders it verbatim, replacing four copies that disagreed with the lexer: `ctx query --help` and `ctx resolve --help` (previously no grammar at all), the `ctx init` banner (advertised `path:` and `&`, which throw, and called `+` "union"), the CLI README Selectors section (labelled `#api + #v2` as Union), the generated CLAUDE.md / agent-config block (gains a `nodes/<id>` example), and the `context_query` and `context_resolve` tool descriptions (`context_query` claimed `[[Title]]` and `scope:`, which the lexer does not accept; `context_resolve` taught no grammar at all). `CONTEXT_NEST_SPEC.md` §2.1 lists the new atom, so the normative source agrees too. Structural tests hold each surface to the constant, and the line is ASCII so it survives a legacy Windows console. Real `path:` / `folder:` filters remain out of scope.

- 5e0251f: `[[wikilinks]]` become `reference` edges at index time, so `--hops` works on vaults authored in wiki style.

  `buildRelationships()` only extracted `contextnest://` inline links and `depends_on`, so a vault whose documents link each other with `[[Title]]` — the common Obsidian/wiki convention — indexed with an empty `relationships:` list in `context.yaml`. Graph-aware queries then had nothing to traverse: `ctx query --hops N` returned only the seed documents and hubs were empty, with no hint that anything was wrong.

  - `buildRelationships()` (and therefore `buildBacklinks()`, so the engine backlinks API and `context.yaml` cannot disagree) now resolves `[[Title]]`, `[[title]]` (case-insensitive), `[[Title|alias]]`, `[[Title#anchor]]` and `[[nodes/id]]` through the same `wiki-graph` helpers the query side uses, emitting `{from, to, type: "reference"}` edges. Edges are de-duplicated by (from, to, type) — a doc that links the same target both ways yields one edge — and self-links are dropped. Wikilink edges count toward hubs like any other inbound reference.
  - Unresolvable wikilinks produce no edge and are counted. New `buildRelationshipsWithStats()` and `generateContextYamlWithStats()` return `{edges, fromWikilinks, unresolvedWikilinks}` alongside the result; `resolveWikiTarget()` is exported.
  - `ctx index` prints `N relationship edges (M from wikilinks, K unresolved)` after `Generated context.yaml`. A non-zero unresolved count is the hint that a link's title matches no published document.

### Patch Changes

- Bump `js-yaml` from 4.2.0 to 4.3.1 (npm_and_yarn security advisory group).
- df17b1f: Cap the tag list in generated agent configs, and make folder import produce nodes that validate.

  The `## Vault Overview` block written into CLAUDE.md (and the other agent config files) listed every tag in the vault — around 700 on a real vault, malformed ones included — and became the bulk of the agent's system prompt. It now lists the 40 most-used tags (ties alphabetical) followed by `… and N more (run ctx list --json for all)`, and leaves out any tag that fails the spec's tag rule (§13 rule 5), since such a tag cannot be queried anyway.

  `context_import` used to land whatever a notes tool exported: files named `Untitled 1.md` or `?tab=t.vdb3f3osszzz.md` became nodes at those ids, frontmatter with no `title`, `type: note`, and hashtag lists pasted into one tag all went through as-is — so `ctx validate` failed on the vault and `ctx list` printed `undefined`. Import now repairs the minimum needed for each node to validate and reports every repair in a new `warnings: string[]` on the result:

  - Paths sent through `files[]` are slugified segment by segment (`nodes/Dr. Smith.md` → `nodes/dr-smith.md`, `nodes/?tab=t.vdb3f3osszzz.md` → `nodes/tab-t-vdb3f3osszzz.md`); already-clean segments and dot-directories such as `.versions` are untouched, so an exported version chain still lines up with its document. Two files that slugify alike are kept apart (`-2`, `-3`), and a document renamed that way takes its `.versions/<stem>/` history with it rather than leaving it in another document's directory.
  - A path already in the vault is not overwritten: the incoming file lands beside it as `<name>-2`, with a warning. Set the new `overwrite: true` to replace it instead — which is what a retried batch, or a caller using `files[]` as an update path, wants.
  - A missing `title` is derived from the body's first `# heading`, else from the original filename with its casing intact (`Dr. Smith`).
  - A missing `type` is written as `document` (deliberate, so `type:document` selectors reach imported notes); a `type` outside the spec's node types is coerced to `document` with a warning.
  - Tags that fail the tag rule are dropped with a warning; an entry containing `#` is split into its hashtags first, so `"#gtm #contextnest"` becomes two tags rather than one invalid one.
  - The same frontmatter repairs apply on `discover`, for documents a caller wrote into the vault itself.
  - A file whose frontmatter is already valid and states its `type` is written byte for byte, as before.

  `ctx list` prints `(untitled)` instead of `undefined` for a node that has no title, so existing vaults with such nodes remain readable. Rewriting those existing nodes (`ctx validate --fix`) is a follow-up.

- c15544b: Rank `ctx search` / `context_search` by relevance, attach a `score` to every hit, and default `--limit` to 10.

  On a 673-document vault, `ctx search "strategy roadmap 2026"` returned 607 hits with the first screen sorted alphabetically by id — the strategy node itself was nowhere near the top. The resolver's MiniSearch index had scored the hits correctly, but the selector evaluator collapsed them into a `Set` and then filtered the discovery list against it, which re-sorted every match into id order and dropped the score; and because the executor had to slugify the query into one lexer-safe URI token, the hyphen-joined words ran as an OR search, so nearly every document matched. `context_search` now calls the resolver's new `search()` directly with the raw query: documents matching every query term come first, then partial matches, each tier by descending BM25 score, and each result carries a numeric `score` plus a top-level `total` (matches before `limit`). The evaluator now preserves the resolver's order, so `ctx query "contextnest://search/…"` in full mode comes back ranked too. `ctx search` prints the top 10 unless `--limit` says otherwise (`--limit 0` prints everything) and, when the list is cut, ends with `… N more — raise --limit`; `--json` includes `score`. Remote nests get the same rendering, degrading gracefully when the remote engine sends no `score`/`total`.

- c3378c4: Refuse to auto-index or read a directory that is not a vault.

  When nothing else resolved a vault (no `--vault`, no env override, no local vault above cwd, no registry default), `ctx` fell through to the bare working directory and treated it as one: `ctx query "#x"` in a plain folder printed "No context.yaml found. Auto-indexing vault..." and wrote a `context.yaml` there, and `ctx list` then reported every `.md` under the folder as a draft document. From `$HOME`, `ctx search` crashed on an unrelated YAML file.

  - The CLI and the MCP server now refuse that bare-cwd fallback (via one shared engine helper, `assertVaultRoot`) unless the directory is a real vault root (`.context/config.yaml`; a bare `context.yaml` left behind by the old bug does not count). Both print `Error [NO_VAULT]: <dir> is not a Context Nest vault. Run "ctx init" here, or name a vault — "ctx --vault <alias>", or CONTEXTNEST_VAULT=<alias> on any surface (registered: a, b, c).` — exit 1, nothing written. Registered remote nests are named alongside local ones, and `contextnest-mcp` (which has no `--vault` flag) gets a hint that works there. The check lives in the shared vault-resolution helper, so every read command (`query`, `resolve`, `search`, `list`, `read`, `info`, `verify`, `validate`, `history`, `pack list`, `checkpoint list`, …) and, for free, the vault write commands (`add`, `update`, `index`, …) are covered. `ctx init` and the `ctx vault *` registry commands are exempt. `contextnest-mcp` started from a non-vault directory with nothing else resolving prints the same message and exits non-zero instead of serving the directory. The other resolution steps are unchanged: a local vault above cwd and a registry default still resolve as before.
  - New `NoVaultError` (code `NO_VAULT`) in the engine, following the existing error-class pattern.
  - `ctx vault which` marks a bare-cwd resolution that is not a vault as refused (`refused: true` in `--json`), instead of reporting a directory every other command now rejects.
  - `GraphQueryEngine.query()` only auto-generates a missing `context.yaml` when the storage root is a real vault (`.context/config.yaml` present). A real vault whose `context.yaml` was deleted still regenerates it on the next query.

## 2.4.0

### Minor Changes

- a061c4a: Refuse unknown write parameters instead of silently dropping them, and accept `body`/`content` as aliases.

  A caller that misnamed a parameter — `content` where `update_document` takes `body` — got a success response for a write that never landed: zod's default object mode stripped the key, the handler saw no body, the version bumped, `updated_at` moved, and a checkpoint and chain hash were written over unchanged text. The only way to notice was to read the document back and compare.

  - `EngineApi.run()` now rejects any key an operation's input schema does not declare (`VALIDATION_FAILED`, naming the unknown keys and listing the accepted ones).
  - The MCP server registers every tool through `registerTool` with a strict ZodObject, so the schema it publishes (`additionalProperties: false`) is the one it enforces. Previously it advertised strictness and stripped instead.
  - `context_create` / `context_update` accept `body` as an alias for `content`, and `create_document` / `update_document` accept `content` as an alias for `body`. Two values that disagree are refused rather than resolved by preference.
  - `context_create`, `context_update`, `create_document` and `update_document` take a `description`. It is one of the three fields the metadata index matches on, so a node without one is markedly harder to retrieve; update clears it with an empty string, matching `metadata`'s null convention.
  - `list_documents` gains the `path` filter its canonical twin `context_list` has as `folder`, matching on segment boundaries.

  Also: make `type: source` nodes writable at all.

  `create_document` built a `skill:` block for skill nodes but had no `source` equivalent, and skipped `validateDocument` entirely. A `type: source` node was therefore written and published with no `source:` block — which §13 rule 9 requires, but only enforces on the way out. Every subsequent update then failed validation, with no parameter able to supply the missing field: the node was write-once, recoverable only by `delete_document`, which destroys its version history. `context_create` was better behaved (it validates, so it failed loudly) but source nodes were simply uncreatable there.

  - New `applyTypedBlocks` settles `source` and `skill` against a node's post-write `type` BEFORE anything is written, shared by `context_create`, `context_update`, `create_document` and `update_document`. Entering `source`/`skill` requires that block (rules 9 / 18); leaving it drops the old one (rules 17 / 19).
  - `context_create` and `create_document` take a `source` block; `create_document` now validates before the write, so an invalid create leaves nothing on disk.
  - `context_update` and `update_document` take `type`, `source`, `trigger`, `tools_required` and `output_format`, so a node broken by this bug can be repaired without losing its history, and a node can be re-typed with its block swapped in the same call.
  - `sourceMetaSchema` is exported, so the write operations accept a source block against the same shape frontmatter validation enforces.

- ca294a1: Serialize concurrent vault writes behind a per-vault lock.

  Every mutating operation read-modify-writes the nest-level
  `.versions/context_history.yaml` hash chain. With nothing serializing that,
  concurrent writers corrupted it _silently_ — measured with 6 parallel
  `ctx update` processes on one vault: all bodies landed, 3 checkpoint seals were
  lost, and `ctx verify` then reported `cross_chain_mismatch`. Reachable with two
  terminals today; guaranteed once parallel agents write the same vault.

  - New `vault-lock.ts`, exported as `withVaultLock`, `VaultLockTimeoutError` and
    `LOCK_DIRNAME`. The mechanism is `mkdir` of `<root>/.versions/.lock` — atomic
    on POSIX and Windows alike, no open file handle. Writers acquire with jittered
    bounded backoff; reads never lock.
  - A holder heartbeats while its critical section runs, so a live writer is never
    judged stale however long the write takes. Only a holder that stops
    heartbeating (a crashed process) goes stale and is stolen, and each
    acquisition writes an owner token so a stolen holder cannot delete the next
    writer's live lock on its way out.
  - Every mutating core executor and the four approval-path entry points
    (`approveSuggestion`, `rejectSuggestion`, `rollbackDocument`,
    `czarDirectEdit`) run inside the lock.
  - New `VAULT_LOCK_TIMEOUT` error code on the affected core operations, returned
    when the lock cannot be acquired within the bound. **Callers that map engine
    error codes need an entry for it.**

  Out of scope, so the boundary stays explicit: several server _instances_ over
  shared object storage (a filesystem lock cannot span that; the upgrade path is
  optimistic concurrency on the chain's parent `chain_hash`), and a vault inside a
  Dropbox/iCloud-synced folder edited from two machines.

- ca294a1: Vault-hosted skills: install a `type: skill` node into an agent harness

  A skill node can now be rendered as a Claude Code `SKILL.md`, a Cursor rule, a
  Codex skill, or raw markdown, and installed into the caller's project or home
  directory. `skill.trigger` becomes the harness's local matcher — the one field
  that must exist locally, since matching happens before anything can be fetched,
  so a skill node without a trigger is refused rather than given a guessed one.

  The default install writes a **loader**: the trigger plus an instruction to fetch
  the procedure from the vault at runtime. A loader cannot go stale because it
  never holds a copy. `mode: "full"` embeds an offline snapshot instead, and says
  out loud that the copy will drift.

  - New engine module `skills.ts` (`renderSkill`, `buildInstallManifest`).
  - New catalog operations `context_skill` and `context_skill_install`, which the
    MCP server registers automatically — 38 tools now.
  - New CLI commands `ctx skill <path>` and `ctx skill install <path> [--write]`.
    Writes land outside the vault, so they go through the same never-clobber guard
    and dry-run accounting as `ctx read --out`.
  - New `skills.bootstrap` key in `.context/config.yaml`, naming the skill that
    teaches an agent to use this vault. `context_init` returns it as
    `config.skill_bootstrap`.
  - Node bodies can write `{{server_alias}}` / `{{vault_id}}` / `{{node_path}}`
    instead of hardcoding an `mcp__…__` prefix that is only correct on one client.

### Patch Changes

- c567793: Read the `structuredContent` half of a remote nest's reply.

  A nest that also serves chat clients answers with human-readable prose in
  `content` and the catalog payload alongside it in `structuredContent`. The
  remote client only read `content`, so every operation against such a nest
  failed as "returned a non-JSON payload" — and on the error path a typed
  `DOCUMENT_NOT_FOUND` was downgraded to `INTERNAL`. Both paths now read the
  structured half when it is there, and fall back to parsing the text when it
  is not.

  Follow-on fixes for what that contract implies:

  - `context_versions` no longer requires `keyframe_interval`, `keyframe`,
    `content_hash` or `chain_hash` — a nest that stores content whole and
    enforces integrity server-side has no keyframe+diff model and omits them.
    The equivalents it does report (per-version `status`, top-level
    `approved_version`) are now part of the schema, and `ctx history` reads them
    instead of labelling every approved version "draft".
  - `ctx publish` against a nest that publishes through steward review falls
    back to `context_submit_review` and reports the node as submitted rather
    than published.
  - `ctx verify` against a nest that exposes no `context_verify` refuses with a
    clear message instead of failing on an unknown tool.

- a061c4a: Refuse unknown keys inside nested write objects too, and let `context_import` carry typed blocks.

  The unknown-key guard added alongside the strict MCP tool schemas reads an operation's OUTER shape only, so nested objects went on silently stripping — the same failure it was written to stop, one level down. A bulk import saying `body` instead of `content` published a node with the wrong text; a `source` block with a typo'd `server` was written incomplete and sealed into the chain.

  - `importDoc` and `importFile` are strict. The `files[]` case was the sharper one: the executor writes `f.content ?? ""`, so a stripped key landed an EMPTY file and still counted itself in `written`.
  - The `source` parameter of `context_create`, `context_update`, `create_document` and `update_document` is strict at each call site. `sourceMetaSchema` itself stays lenient by design — it also parses documents already on disk, where an unrecognized key is a file to keep reading rather than a caller to refuse. Making the base strict would start failing existing vault files.
  - `context_import` accepts `description` and the typed-block fields (`source`, `trigger`, `tools_required`, `output_format`, `inputs`, `guard_rails`). `buildDraftNode` already forwarded them to `applyTypedBlocks`, but the schema dropped them first, so `type: source` and `type: skill` nodes could not be imported at all — import was the one write surface the source-node fix missed.
  - `metadata` stays permissive; arbitrary keys are its purpose.

  Also repairs two handlers mangled in the merge of the vault-lock and strict-schema branches: `create_document` and `update_document` had a block-bodied arrow around `lockedHandler(...)`, whose return value was therefore discarded — the tool resolved `undefined` and the write ran unawaited. Both are back to the concise form the other locked tools use.

## 2.3.0

### Minor Changes

- eebbbbd: Folder-scoped discovery and folder listing.

  `context_list` and `NestStorage.discoverDocuments` accept `folder` (a path relative to the vault root, i.e. the id prefix) and `recursive`.

  New `context_folders` operation and `NestStorage.listFolders`: the vault's folders and their document counts, read from directory entries without opening a single document. Discovery's cost is parsing every markdown file it finds, so a caller that only needs the vault's shape — a navigable tree, a folder picker, per-folder counts — now pays none of it. Folders are read rather than inferred from the documents inside them, so a folder holding only subfolders still appears.

  This narrows the crawl rather than the result. Previously the only way to browse one folder was to read and parse every document in the vault and filter afterwards, which costs the same as not filtering — painful on a large vault, and worse on a network-backed mount where each document is a round trip. With `recursive: false` a folder's subfolders are never opened either, so a lazily-expanded document tree pays only for the level it is showing.

  The vault walk now also stops descending once no pattern can match any deeper, so existing callers with non-recursive patterns (e.g. `listSuggestionIds`) stop reading subtrees they were already discarding.

- e247037: Stop making every write pay for the whole checkpoint chain, and stop letting a broken chain block the author.

  Writes on a mature vault were timing out while reads stayed instant. The cause was the same file at both ends of every write. `.versions/context_history.yaml` gains one entry per published document per checkpoint and is never pruned, and each write both **read it whole** (`regenerateIndex` parsed and schema-validated the entire chain to stamp one field into `context.yaml`) and **wrote it whole** (sealing loaded the chain, pushed one checkpoint, and dumped it back with an fsync). Cost per write was O(chain size), so cumulative cost was quadratic — and on a network-backed mount the fsync re-uploaded the entire file each time. Read paths never touch it, which is why only writes degraded.

  - `regenerateIndex` and the publish seal now take the chain's head through `readLatestCheckpoint()` — a small pointer file validated against the chain's size, a bounded tail read of the chain, then a full read only for a file too small to have a usable tail. None of the three grows with the chain.
  - `context_query` did the same thing on the way in, loading the whole chain to stamp one number onto each trace it logs — so the hottest read path paid the cost too, ~3.3s per query on that same chain, now 6ms. It takes a non-throwing variant: a retrieval must not fail because the chain file hiccuped, and a trace recording checkpoint 0 is a far smaller harm than a query that errors. Write paths keep the throwing read, where a transient failure has to surface rather than be mistaken for "no chain".
  - Sealing **appends** one checkpoint instead of rewriting the file. The bytes are identical either way: `yaml.dump({checkpoints: […]})` emits exactly `checkpoints:` followed by each item indented two spaces, which is what the append writes. Whole-file rewrites remain for the §7.3 rebuild.
  - The pointer is a cache, never an authority. It is stamped with the chain file's size and mtime and rejected when either moves, so a rebuild, a restored backup or an append from another process invalidates it instead of mislinking. That is a staleness check, not a proof of identity — the chain's own hash linkage remains what `verify` checks.
  - Reading the chain reports a state, not a nullable checkpoint: `absent`, `empty`, `head`, or `unreadable`, with any other I/O failure thrown. Only `unreadable` licenses the quarantine below. Collapsing those was a data-loss bug in its own right — a valid `checkpoints: []` would be renamed aside as corrupt, and on the network-backed mounts this change exists for, one flaky read would rename a healthy multi-megabyte chain aside and restart numbering at 1.

  An unreadable integrity file no longer refuses the write, either. A torn `history.yaml` — a null-byte-padded interrupted write, a hand edit, a schema-invalid file — used to throw `CorruptHistoryError` out of every publish and every edit of that document, permanently, from every surface. The document was fine; only its ledger was unreadable, and there was no way for the author to get past it.

  - `VersionManager.historyOrRepair()` moves an unreadable `history.yaml` aside as `history.corrupt-<ts>.yaml` and reports the document as having no history, so the current write restarts the chain from a fresh keyframe. The same policy now covers an unreadable `context_history.yaml`.
  - Nothing is destroyed to do it. The quarantined bytes stay on disk, and numbering continues past every `v{N}` artifact already sealed there (`nextVersion` now consults the artifacts as well as the ledger), so no keyframe or diff is ever reused — `writeVersionArtifact`'s exclusive create remains the backstop.
  - The break stays visible: the entry that begins the replacement chain carries a note saying so, `verify` still reports the gap, and the quarantined file names it.
  - The pre-publish seed is skipped on that restart path. It exists to rescue a body with no artifact; after a quarantine every artifact is still on disk, and seeding would write `v{current}.md` at a number the old chain may already have sealed as a keyframe — throwing, and putting the author right back behind the corruption.

  Behaviour change: publishing a document whose history is corrupt now succeeds by quarantining, where it previously failed with `CorruptHistoryError`. `storage.readHistory()` itself still throws — the resilience is in `VersionManager`, so the low-level reader stays honest for callers that need to know.

## 2.2.0

### Minor Changes

- Tell remote timeouts and auth failures apart from an unreachable remote, and read the payload from the right field.

  `connectRemoteNest()` collapsed three distinct failure modes into `RemoteUnreachableError`:

  - `RemoteTimeoutError` (`REMOTE_TIMEOUT`) — a call that times out after a successful handshake was delivered and may have executed. Reporting it as "unreachable" told users nothing had happened when a node had in fact been created, and the retry then collided with it.
  - `RemoteAuthError` (`REMOTE_AUTH_FAILED`) — HTTP 401/403 at connect or mid-call. The server answered on purpose, so the body already says why. This also keeps a dead credential off the CLI's exit-3 path, where a plugin hook would otherwise have stopped syncing silently.
  - `REMOTE_HTTP_DEFAULT_TIMEOUT_MS` is 30s for HTTP; a scale-to-zero host cold-starts past the 10s stdio default with the write already landed.

  Tool results are now read from `structuredContent` when present, on both the success and error paths. The catalog payload lives there (MCP 2025-06-18) and the text block is prose for chat clients that need not mirror it, so parsing text first failed on every op against a `contextnest-community` nest. A non-JSON payload is quoted in the error, which prose, an HTML error page and an empty response were previously indistinguishable in.

  CLI: `remoteHistory` falls back to `entry.status === "published"`, which is how Community reports it — otherwise every version rendered as `draft`.

- Remote nests: point `ctx` at a nest served over MCP and use it like a local vault.

  The vault registry grows a top-level `remotes:` map — stdio or HTTP specs, env-ref-only auth, sharing one alias namespace with local `vaults:`. Older CLIs strip the unknown key and keep working. `resolveNest()` resolves an alias to either a local path or a remote spec at the documented precedence; `resolveVaultPath()` wraps it and fails with a clear local-only error when an alias points at a remote.

  `--vault <remote-alias>` then routes read and write commands through an MCP client (`connectRemoteNest()`, SDK loaded lazily) instead of the local engine, with JSON output shape-identical to the local path. Local-only commands fail fast on a remote alias rather than pretending to work, and an unreachable remote exits 3 naming the alias.

  The wire contract is the engine's canonical operation catalog, so the MCP server now binds every core op under its canonical `context_*` name with catalog-sourced schemas, keeps the legacy tool names as deprecated aliases, and returns catalog output shapes and structured `{code, message}` errors. That closes the drift between engine, CLI and MCP server on the remote path.

  Capability-aware behaviour on top of it:

  - `ctx publish` against a remote that has no `context_publish` routes through the remote's review flow instead of failing — Community publishes via steward review.
  - `ctx verify` refuses to report a verification the remote cannot perform, rather than fabricating a pass.

## 2.1.0

### Minor Changes

- 6b6ffcb: Flatten the dependency tree and publish the dependency graph.

  Installing the CLI now pulls **2 packages with no nesting** (1 with `--omit=optional`), down from 104 packages at depth 7. **The MCP server installs nothing at all**, down from 97 packages at depth 11.

  The CLI and MCP server are binaries, not libraries, so their dependencies are now compiled into `dist/` and declared as devDependencies. Unused code is dropped in the process — the MCP server no longer ships the SDK's express, hono, ajv and jose transports, none of which a stdio server touches. Every bundled package is listed with its version and licence in `DEPENDENCIES.md`, so nothing is hidden by being bundled.

  The engine is a library and keeps real dependencies — 7 packages at depth 2, down from 76. Four were removed outright without losing any behaviour:

  - `unified` / `remark-parse` / `remark-gfm` (58 packages) — the markdown AST was used only to find `contextnest://` links and section headings, which a fence-aware line scanner does directly.
  - `fast-glob` (18 packages) — replaced by a small `*` / `**` matcher over a `readdir` walk.
  - `gray-matter` (11 packages) — frontmatter is split in-tree and parsed with the `js-yaml` the engine already depended on, instead of a second, older copy of it.
  - `cli-table3` (7 packages) — declared but never imported.

  Alongside that:

  - **No install scripts.** The CLI's `postinstall` banner is gone; installing the package now executes none of our code. The same guidance is one `ctx` away in the top-level help.
  - **Minimal install profile.** `chalk` moved to `optionalDependencies`, so `npm install -g @promptowl/contextnest-cli --omit=optional` installs a colour-free CLI — a single package — with every command, flag and output format unchanged.
  - **Published dependency graph.** `DEPENDENCIES.md` records every installed and bundled package, why it is there, and its licence. CI regenerates it and fails on drift, verifies that every module a published bundle imports is a declared dependency, and uploads the machine-readable graph as a build artifact.

- 0610438: Give `context_import` the whole folder-import flow, instead of half of it.

  Importing an existing vault took two passes over every document before
  publishing even started. The importer scanned the vault itself, rewrote each
  file to stamp its own metadata (an `author` that is the importing user, a title
  falling back to the filename), and only then handed the ids back to be
  published — which rewrites each file again. On a network-backed mount that is
  two extra round trips per document, and the scan is duplicated work the engine
  had already done.

  Three additions close that gap:

  - `files[]` writes an existing vault's files in **verbatim**, at their own
    relative paths. Nothing is synthesized, so the source's frontmatter survives
    (`version`, `checksum`, custom keys a generated draft would drop), and files
    that are not documents travel too — `.versions/<doc>/history.yaml` included,
    which is what lets an imported version chain still reconstruct. Paths are
    guarded: `..` and absolute paths are rejected per-file rather than aborting
    the import.
  - `publish: false` stages files without publishing them. An upload that arrives
    in several batches can stage every batch and publish once at the end, so the
    import seals ONE checkpoint rather than one per batch.
  - `discover: true` makes the vault itself the input. The engine scans, decides
    publish-vs-hold from each file's own frontmatter, publishes the batch under a
    single checkpoint, and returns a record per document (`id`, `title`,
    `version`, `status`, `tags`, `content`) — enough for a governance layer to
    record the import without re-reading the vault. `exclude_ids` skips what an
    earlier run already took, so a re-import is idempotent.

  **Publishing is opt-in.** Only a document whose frontmatter explicitly says
  `published` or `approved` gets published. Everything else is held as a draft,
  including a document that states no status at all — saying nothing is not
  consent. A vault of hand-authored notes carries no governance state, and
  importing it should not decide on the author's behalf that every note is fit to
  serve to an AI. Held is recoverable, since you can approve what belongs;
  published-by-default is not, because the exposure has already happened by the
  time anyone reviews it. A held document is stamped with an explicit
  `status: draft` rather than left implied, so a file read outside the engine is
  never ambiguous — except where the author already stated `pending_review` or
  `rejected`, which is theirs to keep.

  The metadata stamp now rides along with the publish write through a new
  `frontmatter` hook on `publishDocuments`, so it costs no pass of its own.

  Two supporting pieces:

  - `parser.explicitStatus(node)` returns the status the author actually wrote, or
    `null`. `parseDocument` defaults a missing `status` to `draft`, so
    `frontmatter.status` cannot tell a deliberate draft from a status-less
    hand-authored note. Import needs that distinction: a status-less file is fair
    game to publish, an explicit `draft` or `pending_review` must stay
    unpublished. Aliases are normalized first, so an import cannot slip a
    not-yet-approved document past the hold by spelling its status differently.
  - `storage.writeVaultFile(relPath, content)` writes a file into the vault
    verbatim under a path-traversal guard, parsing nothing.

### Patch Changes

- 6147ce4: Read the whole-vault crawls in parallel batches instead of one file at a time.

  `discoverDocuments`, `findAllHistories` and the per-folder `INDEX.md` writes in
  `regenerateIndex` each walked their files with an `await` inside a loop. On a
  local disk that is free; on a network-backed vault mount every read is a round
  trip, so a crawl cost one latency per file — and a bulk publish runs three such
  crawls, which is what made importing a few hundred documents take minutes.

  Batching overlaps those round trips. Ordering and error handling are unchanged:
  documents still come back sorted by id, and an unreadable history is still
  skipped and reported through `onUnreadable` exactly once.

  Bulk publish already batched its per-document work through its own sliding
  window; both now share one helper, so there is a single implementation of
  "bounded-parallel map, preserving order". Publish keeps its own (lower) default
  and its caller-configurable `concurrency` option — its unit is a document, each
  costing several file operations, so the two bounds describe different amounts of
  in-flight I/O.

- c18b730: Reject titles and ids that carry no usable characters

  A title of `###`, `...`, `!!!` or spaces slugifies to nothing. `context_create` already refused it, but a server that derives the id itself and calls the storage primitives directly went straight through: the document was written to `nodes/.md`, a dotfile discovery never lists, no id can address, and the next symbols-only title collided with. The write reported success and left a document nobody could open or delete.

  - `assertSafeDocumentId` — which `normalizeDocumentId`, `publishDocuments` and the update path all funnel through — now rejects any path segment with no letter or number, alongside the existing `..` traversal check. The rule is `\p{L}`/`\p{N}`, not the a-z0-9 slug rule, because existing ids are read back through the same guard and a vault may legitimately hold `nodes/日本語`.
  - `context_update` now rejects a supplied `title` with no letter or number in any script. A rename leaves the id alone, so this is the `\p{L}`/`\p{N}` rule rather than create's a-z0-9 slug rule — a document created with an explicit id may legitimately be titled `日本語`, and it stays renameable.

## 2.0.0

### Major Changes

- f6e7bcb: `context_import` publishes documents already in the vault, and reports progress

  Folder importers write files into the vault themselves — the file's path _is_
  its document id, and its frontmatter is already authored. Until now
  `context_import` could only create nodes from `title` + `content`, minting a new
  `nodes/<folder>/<slug>` id for each, so those importers fell back to looping
  `publishDocument` one document at a time. That loop is O(N²): every publish
  seals its own checkpoint, and every checkpoint re-scans the entire vault.

  `context_import` now takes an optional `ids` array alongside `documents`. Ids are
  published as-is, with paths and frontmatter untouched. Both modes feed one
  `publishDocuments` call, so a mixed batch still seals ONE checkpoint and
  regenerates the index ONCE.

  - `BulkPublishOptions.onProgress(done, total)` fires as each document settles,
    published or failed.
  - `OperationContext.onProgress` carries that sink to any operation. It lives on
    the context rather than in an operation's input because inputs must stay
    JSON-serializable for the MCP/REST wire; in-process callers supply it, wire
    transports leave it undefined.
  - `ctx publish --all` bulk-publishes every unpublished document in the vault
    through the operation, with a live counter.
  - The MCP server exposes `context_import` as its first catalog-driven tool —
    description and schema come from the engine descriptor, so the surface cannot
    drift from the CLI and Community ones.

  **Breaking (`context_import` output):** `created` is renamed to `published`, and
  `checkpoint` is added. `failed` entries now carry `id` (for the `ids` path) _or_
  `title` (for the `documents` path) instead of `title` unconditionally. The
  operation catalog shipped in 1.3.0 with no consumers on any surface, so nothing
  in-tree depended on the old shape.

- c86ba71: Opening a vault takes one call, and `context_overview` is gone

  `context_init` returned only `CONTEXT.md`, `context_overview` returned counts and
  a node list, and neither returned the vault's configuration — so an agent opening
  a vault made two round trips and still could not see the config. Meanwhile the
  `vault_info` alias sat on `context_overview`, an operation that returns none of
  what `vault_info` returns.

  `context_init` now answers both halves of "open this vault" in one call: its
  `CONTEXT.md` instructions, its configuration (name, description, declared MCP
  servers), its path, and what it holds — total, counts by type and status, and the
  tag set. The node list itself is opt-in behind `include_nodes` (with `limit`),
  because counts and tags answer most opening questions and a large vault's node
  list dwarfs them. `vault_info` now aliases this operation, which actually returns
  what that name promises.

  `context_overview` is **removed**. Everything it returned, `context_init` returns.

  `context_init` also counts retired nodes. It discovers with `includeRetired`, so
  `by_status` can report `rejected` at all — the manifest previously omitted a whole
  status rather than reporting zero, the same defect `context_list` carried.

  `context_init`, `context_verify` and `context_packs` are registered as MCP tools;
  `vault_info` and `verify_integrity` keep their exact behaviour and are deprecated
  in favour of the first two.

  New CLI command `ctx info` shows a vault's instructions, configuration and
  contents (`--nodes` to list them, `--json` for the raw payload). It is
  deliberately **not** called `ctx init`: that command _creates_ a vault, where this
  one opens an existing one — same word, opposite meaning.

  `ctx verify` deliberately does **not** move onto `context_verify`. It verifies
  each document chain itself and reports unreadable histories per document, which is
  strictly more than the operation's vault-level integrity check; routing it through
  the catalog would have lost that.

- c86ba71: `context_list`, `context_get` and `context_versions` become the shared browse path

  The CLI, the MCP server and Community each grew a private copy of "filter a
  document list", and each got a different subset of the rules right. The filter
  now lives in one place — a new exported `filterDocuments(docs, filters)` — which
  `context_list` wraps and which surfaces that filter a list they already hold can
  call directly.

  **Two bugs in `context_list`, both of which made a filter silently return
  nothing:**

  - `status: "rejected"` could never match. The executor discovered documents
    without `includeRetired`, so retired ones were dropped before the status
    filter ever saw them. The CLI and MCP server each worked around this
    privately.
  - `type` compared `frontmatter.type` literally, with no `document` default. The
    field is optional, so `type: "document"` skipped every document that omits it
    — which is most of them.

  Also fixed, and previously inconsistent between surfaces: a tag now matches with
  or without its leading `#` and regardless of case. Comparing a bare filter value
  against `#`-prefixed frontmatter tags is a filter that always returns empty,
  which is worse than one that errors.

  `context_list` additionally accepts an **array of types**, so a caller browsing a
  family of types (every runnable type, say) no longer has to list everything and
  re-filter. Two more inputs let a governed surface adopt the operation rather than
  keep its own copy of discovery:

  - `include_retired` keeps retired nodes when no status filter is given. There a
    rejected document is still something its stewards act on, not one removed from
    the vault.
  - `full` returns each node's whole frontmatter and body instead of a summary, for
    callers that go on to gate and render the documents and would otherwise have to
    read every file a second time.

  **An operation whose input carried a `.refine()` could not be exposed over MCP at
  all.** A refine makes the input a `ZodEffects`, which has no `.shape` — and that
  shape is exactly what a tool is registered from. The SDK accepted the undefined
  value and published a tool advertising **no parameters**, so a client had no way
  to know what to send; `context_versions` shipped that way. The selector schemas
  are plain objects now and `resolveId` raises the same `VALIDATION_FAILED` at
  execution time. A regression test asserts each catalog tool advertises its
  declared inputs, which the old "inputSchema is defined" check sailed past.

  **Reading a node from a flat-layout vault returned NOT_FOUND.** `resolveId`
  re-rooted a bare id under `nodes/`, so every id from a vault whose documents
  carry no such prefix pointed at a document that does not exist — the same fix
  `context_update` and `context_import` already took, now applied to every
  selector-based operation.

  An id is therefore taken **exactly as stored**: a bare slug is no longer
  re-rooted under `nodes/`, so a caller migrating from `read_document` (which did
  re-root) must pass the full id. A trailing `.md` and leading slashes are still
  stripped, since callers build ids from file paths and storage appends `.md`
  itself.

  `context_get` gains three inputs, each one a thing a surface previously had to
  bypass the operation to do: `include_raw` returns the exact stored bytes for
  callers that re-serve the file verbatim, `verify_checksum` detects drift on read,
  and `allow_rejected` returns a retired node instead of refusing — reading one is
  not the same as republishing it. It is registered as an MCP tool, with
  `read_document` deprecated in its favour.

  `ctx read` runs through it. `ctx list` gains `--limit` and now runs through the
  operation. `ctx history` runs
  through `context_versions` and gains `--diff`, which it could not do at all
  before. Both `context_list` and `context_versions` are registered as MCP tools;
  `list_documents` keeps its exact behaviour and is marked deprecated in favour of
  `context_list`. `context_versions` is a new capability there — nothing exposed
  version history before, since `read_version` answers a different question.

- c86ba71: `context_update` becomes the shared update path for every surface

  The operation could not rename a node, could not set a status, and always
  published — so no surface could adopt it, and the CLI, MCP server and Community
  each kept a private copy of "edit a document". The copies drifted, and one rule
  in particular ("a lifecycle status change is metadata, not a release") was
  hand-rolled identically in two places and absent from a third.

  `context_update` now accepts:

  - `title` as the **new** title. It was previously a way to _select_ the node to
    update — but every surface addresses a node by id or path and sends a title
    only to rename, so selecting by title served no caller and collided with the
    field they all wanted. Selection is by `id`.
  - `status` — a canonical lifecycle status (normalize aliases with
    `normalizeStatus` before calling).
  - `publish` — defaults to true, and to **false** when `status` names a
    non-published lifecycle value, because those are metadata transitions rather
    than content releases. An explicit value always wins. This is the rule the CLI
    and MCP server each carried privately.
  - `note` — recorded against the publish in version history.
  - `version` — an explicit version to stamp, for governed callers that assign
    version numbers themselves for a revision awaiting review. Ignored when
    publishing, which assigns its own.

  Output gains `status` and `checkpoint`, mirroring `context_create`.

  Three behaviour changes come with it:

  - **`tags` replaces rather than merges**, matching the CLI, the MCP server and
    `context_create`. A caller that wants the old merge sends the merged set.
  - **`metadata` treats a null value as "clear this key".** A merge alone gave
    callers no way to remove metadata at all: over a JSON wire an absent key is
    indistinguishable from "leave this alone".
  - **A rejected document is refused only when no `status` is given.** Naming a new
    status is how a caller revives one, which the MCP server already allowed and
    the operation previously blocked outright.
  - **A body edit drops the stored checksum before writing.** The checksum
    describes the published body, so an edit whose publish then fails used to
    leave a stale one on disk and the next verified read reported the document as
    externally modified. Frontmatter-only edits keep it — the checksum covers the
    body alone.

  **Bug fix — updating a flat-layout vault.** The operation re-rooted a bare
  document id under `nodes/`, which silently redirected every id from a vault whose
  documents don't carry that prefix. Ids are now vetted for traversal without being
  rewritten, and the storage layer resolves them for its own layout — the same fix
  `context_import` took for its `ids` input.

  `ctx update` and a new `context_update` MCP tool both run through that one path.
  `update_document` keeps its exact behaviour and registration (including its status
  aliases) and is now marked deprecated in favour of `context_update`, so existing
  MCP clients are unaffected.

### Minor Changes

- c86ba71: The rest of the core operations become the shared path

  Search, selector query, resolution, publish, delete and version reconstruction were the last core operations each surface still implemented privately. They now run through the catalog, which completes the core namespace.

  **A version that does not exist returned a different version's content.** Reconstruction starts at the nearest keyframe at or before the version asked for and replays change logs forward. Ask for a version the history does not contain and there is nothing to replay, so it returned the keyframe's content as though it were the version requested — silently, in the one place that must never give a silently wrong answer. It refuses now. This surfaced a regression test that had been passing on exactly that wrong content: it asked for version 2 of a document left at version 1 and matched on a title both versions share.

  Three operations gained what a surface needed before it could adopt them:

  - `context_query` takes `include_drafts`, for authoring surfaces where the point is finding the draft you are working on. Without it, adoption would have silently dropped `ctx query --include-drafts`.
  - `context_publish` takes a version-history `note` and returns the `chain_hash`, both of which `ctx publish` reports.
  - `context_delete` returns the deleted node's `title`, read before removal — after the delete there is nothing left to ask.

  Node summaries now carry `description` when the document has one.

  `ctx search`, `query`, `publish`, `delete` and `reconstruct` run through the catalog; `ctx search` gains `--limit`. Six more MCP tools are registered, with `search`, `resolve`, `publish_document`, `delete_document` and `read_version` kept, unchanged, and marked deprecated.

  Two commands deliberately stay on their own implementations, and the reason is worth recording. `ctx verify` checks each document chain and reports unreadable histories per document, which is strictly more than the vault-level integrity operation. And `ctx resolve` evaluates a selector and lists what matches — despite the shared word, that is not `context_resolve`, which returns full bodies within a token budget.

  `context_packs` also returns each pack's `includes` and `excludes`. Leaving them out made it a lossy view of what is on disk — a caller listing packs had to read the file itself to see what a pack actually selects. `ctx pack list` runs through the operation now.

- 228c060: Nests carry a description, and agents can list every registered nest

  An agent targeting a nest had only its alias to go on. Nests now carry a
  human-readable description that says what the nest is _for_, and there is an
  operation to enumerate them.

  - `context_nests` lists every nest in the central registry:
    `{}` → `{ nests: [{ alias, path, description?, isDefault, exists }] }`. It is
    the first **registry-scoped** operation in the catalog — it reads
    `~/.contextnest/config.yaml` rather than one vault, so it ignores its
    `OperationContext`. The MCP server exposes it as a catalog-driven tool.
  - `NestStorage.init()` takes an optional `description` and writes it into
    `.context/config.yaml` (spec §11.1), so `ctx init --description` now reaches
    the nest's own config and not just the registry entry. `ctx init` resolves its
    interactive description prompt before creating the vault, so a prompted value
    lands in the config too.
  - `setVaultDescription(alias, description?)` and `ctx vault describe <alias>
[description]` edit a registry description after the fact. Omitting the text
    (or passing blank) removes the key rather than storing `""`, so the nest's own
    config description takes over again.

  **Description precedence**, applied wherever nest metadata is surfaced: the
  registry entry's `description` (a machine-local label for _your_ alias), then
  the nest's own `.context/config.yaml` `description` (travels with the vault),
  then its `name`. Blank counts as unset at every tier.

  **Behavior change (`ctx vault list`):** `listVaults()` previously fell back to
  the config's `name`, skipping its `description` entirely. Vaults whose config
  carries a `description` now show it instead of their `name`.

- c86ba71: `context_create` becomes the shared create path for every surface

  The operation could only derive an id from title + folder, always published, and
  could not express a skill block — so no surface could actually adopt it, and the
  CLI and MCP server each kept a private copy of "create a document". Those copies
  drifted: the same action produced different version numbers depending on which
  one you used.

  `context_create` now accepts:

  - `id` — mint your own instead of deriving from title + folder.
  - `publish: false` — leave the node a draft, for governed callers whose writes
    must clear review before becoming retrievable.
  - `note` — recorded against the publish in version history.
  - the `skill` block fields (`trigger`, `inputs`, `tools_required`,
    `output_format`, `guard_rails`), without which the operation could not produce
    a valid `type: skill` node at all.

  Output gains `status` and `checkpoint`, and a created node now carries
  `updated_at` instead of rendering blank until its first edit.

  `ctx add` and a new `context_create` MCP tool both run through that one path.
  Surface-specific authoring niceties — heading and step templates, default skill
  triggers — stay with their surface. `create_document` keeps its exact behaviour
  and registration and is now marked deprecated in favour of `context_create`, so
  existing MCP clients are unaffected.

  **Vocabulary now covers what the ecosystem actually stores.** Adopting the shared
  create path made Community validate its documents against the engine schema for
  the first time, and three shapes it has always written turned out to be invalid:

  - `agent`, `artifact` and `table` join `NODE_TYPES`. Vaults holding them failed
    `ctx validate` even though every surface reads and writes them.
  - `TAG_PATTERN` accepts `:`, so namespaced tags (`#dept:engineering`) validate.
    Strictly a widening — every previously valid tag still matches. Note the
    selector lexer does not tokenize `:` inside a tag, so namespaced tags are not
    yet addressable in a query.
  - `context_create` accepts an initial `status`, for callers that create a node
    directly into a lifecycle state other than draft (only meaningful alongside
    `publish: false`).

  **Behaviour fix — new-document version numbering.** `ctx add` wrote
  `version: 1` into frontmatter and let publish bump it, so a brand-new document's
  history began at **v2 with no v1 keyframe**. Publish owns version assignment
  (spec §6); a newly created document is now v1. The MCP server already had this
  fix, the CLI did not. Existing documents are unaffected.

### Patch Changes

- 228c060: Reject `__proto__`, `constructor` and `prototype` as vault aliases

  `registry.vaults` is a plain object keyed by a caller-supplied alias, and
  `ALIAS_PATTERN` matched `__proto__`. Two consequences:

  - `vaults["__proto__"]` returns `Object.prototype` — truthy, so it slipped past
    the `if (!entry)` guards. Writing to that entry altered `Object.prototype` for
    the whole process.
  - `addVault("__proto__", path)` assigned through `vaults[alias] = entry`, which
    replaces the object's prototype rather than adding a key.

  Aliases are now validated at every mutating entry point (`addVault`,
  `removeVault`, `setDefaultVault`, `setVaultDescription`), and alias resolution
  (`--vault`, `CONTEXTNEST_VAULT`, the MCP positional argument) does an
  own-property lookup so a prototype member can never read back as a registered
  vault. Reported by CodeQL (`js/prototype-polluting-assignment`).

## 1.3.0

### Minor Changes

- bcb1d76: Complete the `core` namespace of the API catalog (7 → 15 ops) so all three surfaces (OSS MCP, CLI, Community MCP) can bind to it instead of hand-rolling operations. Added, each with a Zod input/output descriptor + an executor bound to existing engine primitives:

  - **Lifecycle:** `context_publish` (`publish_document`), `context_delete` (`delete_document`)
  - **History/audit:** `context_versions`, `context_reconstruct` (`read_version`), `context_verify` (`verify_integrity`)
  - **Manifest/read:** `context_overview` (`vault_info`), `context_init` (loads CONTEXT.md), `context_packs`

  Without these, Phase 2 bindings would still hand-roll delete/publish/history/verify/overview — defeating the convergence goal and failing the PRD's "an OSS agent config works unchanged against a Community server" criterion. All compose engine primitives (`publishDocument`, `deleteDocument`, `readHistory`, `reconstructVersion`, `verifyVaultIntegrity`, `readContextMd`, `readPacks`) — no new logic, no duplicated schemas.

- aab37ee: Add `publishDocuments()` — bulk publish for folder importers.

  Publishing a large nest folder one file at a time via `publishDocument` is O(N²): each call seals its own checkpoint, and every checkpoint re-scans the entire vault (`discoverDocuments` + `findAllHistories` + a rewrite of the growing `context_history.yaml`). `publishDocuments(storage, ids, opts)` does the per-doc version work with bounded concurrency but seals **one** checkpoint for the whole batch and regenerates the index **once** — collapsing N full-vault rescans into a single pass. Failure-isolated: a bad/rejected file is reported in `failed[]` and skipped; the rest still publish. `publishDocument` is unchanged.

  Also exposes this over the API catalog as the `context_import` core op — bulk create-and-publish from document payloads `{ documents: [{title, content, type?, tags?, folder?, metadata?}] }` → `{ created[], failed[] }`, composing on `publishDocuments` so every binding (agent/CLI/REST) gets one O(N) bulk-import tool. `core` namespace is now 16 ops.

- bcb1d76: Add `@promptowl/contextnest-engine/api` — the canonical operation catalog, so the CLI, MCP, and REST surfaces stop hand-rolling the same operations (API convergence Phase 1).

  - **Catalog (schemas)** — `core` namespace (`context_get` / `context_query` / `context_resolve` / `context_list` / `context_search` / `context_create` / `context_update`): Zod input/output + draft-07 JSON Schema (`inputJsonSchema` / `outputJsonSchema`). Canonical names are `context_*`; OSS legacy names (`read_document`, `resolve`, …) are captured as `aliases`. Schemas compose the engine's existing domain schemas — no duplication.
  - **Executable ops** — `createEngineApi().run(name, input, ctx)` is the single implementation, bound to the engine primitives (`GraphQueryEngine`, `NestStorage`, `publishDocument`). Ungated mechanics only: published-only search, index regeneration after publish, status/tag normalization, and `validateDocument` before write. Preserves the AGPL↔Commercial line — no governance policy in the engine.
  - **Extension framework** — `EngineExtension` generalizes the existing `RbacHook` bridge seam: consumers register new operations (governance/workflow/sync) and wrap every op with `authorize` (throw to deny) + `onResult`, without forking. `NAMESPACES` advertises the implemented set for MCP `initialize` / REST manifest discovery.

- fa6db64: Add consumer-facing seams so the community server and TheOwl stop hand-rolling engine-owned logic:

  - **Stewards format** — `parseStewards` / `serializeStewards` / `STEWARDS_FILENAMES` + types. Canonical marshalling for `stewards.yaml` (format only; enforcement stays with the consumer).
  - **Wiki-link plumbing** — `extractWikiLinks` / `buildWikiTitleIndex` / `resolveWikiSeeds` / `traverseWikiGraph`. Pure, **ungated** primitives for `[[Title]]` seed resolution + hop traversal (the eligibility gate stays with the consumer).
  - **Fix** — `serializeDocument` now drops `undefined`-valued frontmatter keys instead of throwing `[object Undefined]` (these arise from the engine's own `normalizeTags([]) → undefined`). Lets consumers delete their `safePublishDocument`-style workarounds.

  Hardening on the above seams:

  - `serializeStewards` now omits keys whose entry list is empty (e.g. `{ tags: { "#x": [] } }`), matching `parseStewards` so the round-trip is symmetric.
  - `parseStewards`' lenient fallback (used only when strict YAML rejects legacy comma-joined shorthand) now accepts any sub-key indentation, not just 2 spaces — 4-space / mixed-indent legacy files no longer silently drop entries.
  - `StewardRole` documented as the canonical set, not a runtime guarantee: the format-only parser preserves non-canonical role strings as authored, so consumers must not assume the union is exhaustive.
  - `serializeDocument`'s undefined-strip is documented as shallow (top-level frontmatter only); a nested `undefined` would still throw. No current parser path produces one.
  - `parseStewards`' lenient fallback now recovers an inline `version: N` instead of silently pinning legacy files to version 1 — symmetric with its role handling (no field is dropped just because strict YAML rejected the file's shorthand).

- 01780c5: Invalid input no longer surfaces as a Node.js crash. `ctx resolve "tag:"` printed a raw stack trace with internal file paths because the selector lexer/parser threw plain `Error`, which the CLI's top-level handler deliberately rethrew.

  - **Engine:** new `InvalidSelectorError` (`INVALID_SELECTOR`, §2) thrown by the selector lexer and parser in place of plain `Error`; `VersionManager.reconstructVersion` now throws coded `VERSION_NOT_FOUND` / `RECONSTRUCTION_FAILED` (§6). These were the only uncoded throws left in `packages/*/src`, so every engine failure now carries a `code`.
  - **API catalog:** `ERROR_CODES` gains `INVALID_SELECTOR`, `VERSION_NOT_FOUND`, `RECONSTRUCTION_FAILED`; `context_reconstruct` advertises the latter two and passes them through instead of flattening missing history into `VALIDATION_FAILED`; `context_query` / `context_resolve` advertise `INVALID_SELECTOR`.
  - **CLI:** the top-level handler renders _every_ error as a one-liner (`Error [CODE]: message`), including YAML syntax errors, fs failures, and genuine bugs. Stack traces are still available on demand via `CONTEXTNEST_DEBUG=1`. Exit code stays non-zero.

  Behavioral note for API consumers: `context_reconstruct` on a document with no version history now rejects with `VERSION_NOT_FOUND` rather than `VALIDATION_FAILED`.

- 230cb4d: Per-version change logs, and version numbering that can no longer graft a second chain onto a document's history.

  **Change logs move out of `history.yaml` into their own files.** A non-keyframe version is now stored as `v{N}.diff` beside the keyframes — the unified diff taking the previous version to this one, hunk headers included, so each file is readable on its own and applies with standard patch tooling. `history.yaml` keeps metadata only, which matters because it is rewritten whole on every version: inline patches made each edit cost O(total history). Reads are backward compatible — `reconstructVersion` falls back to the patch stored inline by older histories, so existing vaults need no migration. New APIs: `NestStorage.readDiff`/`writeDiff`, `VersionManager.getDiff` (one small file read, no chain replay), and `VersionManager.externalizeDiffs` to move inline patches into files as a tidy-up.

  `context_versions` gains an opt-in `include_diff` input and a matching optional `diff` field on each version entry. Off by default: a document with dozens of versions would otherwise return dozens of patches, which is a lot of tokens to push at an agent that only asked who edited what and when.

  **Version numbers now outrank the recorded history, not just frontmatter.** `publishDocument`, `publishDocuments`, and the approval commit path all derive the next version from `VersionManager.nextVersion`, which takes the max of the caller's hint and every version already in `history.yaml`. Numbering from frontmatter alone let a document whose frontmatter lagged its history — an imported or copied vault, a restored backup, a doc whose frontmatter was reset — reuse a live version number: duplicate entries, `v{N}.md` keyframes overwritten at the same number, and `reconstructVersion` failing on the first diff after the graft, which made every later version unreadable.

  Two recoveries for chains already in that state:

  - `createVersion` falls back to writing a keyframe when the previous version cannot be reconstructed, instead of storing a diff against content it cannot rebuild. A broken chain heals on its next edit rather than failing forever.
  - `VersionManager.repairLatestVersion` re-anchors a grafted chain's latest version on the live document and drops the graft tail, without adding a version or renumbering anything already recorded. Versions from before the graft stay unreadable — those bytes were overwritten and are gone.

  `verifyDocumentChain` takes an optional fourth `readDiff` callback so a non-keyframe entry's hash is still checked once its patch lives in a file; `verifyVaultIntegrity` pre-loads those bytes the same way it already pre-loads keyframes. A non-keyframe entry with neither a diff file nor an inline patch now surfaces as `content_hash_mismatch` rather than passing silently — unlike a missing keyframe, a missing diff breaks every version after it.

### Patch Changes

- 4ea253f: Fix a corrupt `history.yaml` taking down every vault-wide operation, and stop producing corrupt ones.

  Surfaced while dogfooding: `ctx publish` threw `YAMLException: null byte is not allowed in input` from inside `findAllHistories`. One zero-filled history file — the residue of an interrupted non-atomic write — aborted the whole crawl, and with it the checkpoint seal, `ctx verify`, and the §7.3 rebuild.

  - **`findAllHistories` no longer throws on an unparseable history file.** It skips it, the way `readHistory` already did. Skipping alone would be a silent pass, though: `verifyCheckpointChain` treats a missing history as "nothing to check", so a document with a torn history would have verified green. The method now takes an optional `onUnreadable(docId, reason)` callback; `verifyVaultIntegrity` and `ctx verify` use it to report a new `unreadable_history` integrity error (also added to the `context_verify` output schema). Schema-invalid histories, previously dropped without a word, are reported the same way.
  - **`history.yaml` and `context_history.yaml` are now written durably** — temp file, `fsync`, rename over the target — instead of a truncate-in-place `writeFile` that leaves a zero-filled file if the process dies between the metadata extend and the data flush. Limited to the two hash-chain files: they are the integrity anchors and a torn one is unrecoverable, unlike a regenerable index. Temp names are unique per write (a shared `{path}.tmp` would make concurrent writers collide on ENOENT — reachable via `rebuildCheckpointHistory`, which writes `context_history.yaml` outside `withCheckpointLock`), and the rename retries briefly on `EPERM`/`EACCES`/`EBUSY`, which Windows raises when another handle holds the destination.

  - **A corrupt history can no longer destroy the versions it indexes.** `readHistory` returned `null` for a corrupt file and for an absent one alike. Since `history.yaml` is rewritten whole rather than appended to, and every write path treats `null` as a brand-new document, publishing a document whose history had been corrupted replaced it with a two-entry history: the recorded versions vanished from the index, their keyframe/diff files were orphaned on disk, `reconstruct` could no longer reach them, and `verify` then reported the vault clean because the evidence was gone. Worse, the auto-seeded pre-publish snapshot rewrote `v{N}.md` at the current version, so an existing keyframe's bytes were replaced outright. `readHistory` now raises `CorruptHistoryError` for a present-but-unreadable file and reserves `null` for "no history yet", so publish stops before touching anything.
  - **Recording a version now appends to `history.yaml` instead of rewriting it.** The rewrite was the reason a bad read could erase entries at all: the file was serialized whole from an in-memory object, so whatever that object was missing, the file lost. `createVersion` now appends a single list item under `versions:` (O_APPEND + fsync) and never reopens the bytes of the versions already recorded, which makes "old versions cannot be dropped" a property of the format rather than a check some future caller has to remember. Full rewrite is retained only for the paths that genuinely mutate existing entries (`repairLatestVersion`, `externalizeDiffs`), and `writeHistory` now forces `versions` last so the list stays open at EOF for appending.
  - **Sealed version artifacts are now immutable.** `writeKeyframe`/`writeDiff` refuse to overwrite an existing `v{N}.md`/`v{N}.diff` (exclusive create, so concurrent writers cannot race past it) and raise `VersionArtifactExistsError` instead. A sealed version's bytes are hashed into `content_hash` and chained, so rewriting one destroys the only copy and breaks the chain. The two deliberate repair paths — `repairLatestVersion` re-anchoring an unreconstructable version, and the idempotent `externalizeDiffs` — opt in with `{ overwrite: true }`.

  Compatibility: `findAllHistories`'s new parameter is optional, so existing callers are unchanged, and `unreadable_history` is an additive output enum member — no consumer in the repo switches exhaustively on the error type. Two intended behavioural changes: a vault holding an unparseable or schema-invalid `history.yaml` now reports `valid: false` where it previously reported green (that document was never actually being verified), and reads/writes against such a document now raise `CorruptHistoryError` rather than silently behaving as if the document had no history.

## 1.2.1

### Patch Changes

- Harden checkpoint-chain integrity against torn seals, tamper, concurrent-publish races, and rebuild laundering. `publishDocument` now gathers the published-docs and history snapshots inside the checkpoint lock via `createCheckpointFromVault`, so a concurrent publish can no longer slip between two separate reads and leave a document missing from — or version-skewed within — the checkpoint it seals.

## 1.2.0

### Minor Changes

- Security & correctness hardening for the new id/lifecycle work: `normalizeDocumentId` now rejects `..` path-traversal segments at the single choke point every CLI/MCP path conversion flows through (a manipulated path can no longer escape the vault root); `parseDocument` defaults a missing `status` to `draft` so a doc with no status field is no longer visible in listings yet invisible to `query`/`resolve`; and `readDocument` reads exactly `${id}.md` (no silent root fallback) so an `update_document` can never split a node into a second file.

- Replace `status: superseded` with a four-value canonical set + alias normalization.

  **Canonical statuses:** `draft`, `pending_review`, `approved`, `published`, `rejected`.

  - `draft` — editable scratch, hidden by default, surfaces with `includeDrafts: true`.
  - `pending_review` — author submitted, reviewer not yet signed off. Hidden from LLM, visible to stewards.
  - `approved` — reviewer signed off; not yet live. Hidden from LLM retrieval.
  - `published` — only canonical status surfaced to LLM retrieval by default.
  - `rejected` — terminal hide. `publishDocument` throws `RejectedDocumentError` to prevent silent resurrection.

  **Aliases (case-insensitive)** normalize to canonical at parse/write time. Unknown values fall back to `draft`. Shipped map covers `cancelled`/`canceled`/`archived`/`abandoned`/`deprecated`/`removed` → `rejected`; `superseded`/`todo`/`pending`/`wip`/`new` → `draft`; `review`/`in_review`/`in-review`/`under_review`/`under-review`/`submitted`/`needs_review`/`needs-review`/`awaiting_review`/`awaiting-review` → `pending_review`; `ready`/`reviewed`/`accepted`/`signed_off`/`signed-off` → `approved`; `active`/`live`/`released`/`final`/`shipped` → `published`.

  **API additions:** `normalizeStatus`, `STATUS_ALIASES`, `isDraft`, `isPendingReview`, `isApproved`, `isRejected`, `RejectedDocumentError`.

  **Deprecations (kept for back-compat, never thrown post this release):** `SupersededDocumentError`, `isSuperseded`. `storage.discoverDocuments({ includeSuperseded })` is accepted as an alias for `{ includeRetired }`.

  Legacy `status: superseded` on disk is auto-normalized to `draft` at parse time — no data migration required.

  **Error-code rename (downstream-visible).** The publish-guard error now reports `code: "REJECTED_DOCUMENT"` (was `"SUPERSEDED_DOCUMENT"`). Downstream code that branches on the error code must update its check. The deprecated `SupersededDocumentError` class is still exported but is never thrown after this release. Safe because no version with `SUPERSEDED_DOCUMENT` was ever published to npm.

  **Spec:** `CONTEXT_NEST_SPEC.md` §1.5 + new §1.5.1 document the lifecycle + alias rules.

- Add a central vault registry (`~/.contextnest/config.yaml`) that maps short aliases to vault paths, resolved by a single `resolveVaultPath` precedence chain: explicit alias → `CONTEXTNEST_VAULT` (alias) → `CONTEXTNEST_VAULT_PATH` (path) → positional arg → local walk-up → registry default → cwd. Explicit sources throw on a bad value; persistent ones warn and fall through so a stale setting never locks the user out.

  New public exports: `addVault`, `removeVault`, `setDefaultVault`, `listVaults`, `resolveVaultPath`, `readRegistry`, `findLocalVault`, `isVaultRoot`, `getRegistryDir`, `getRegistryPath`, `ALIAS_PATTERN`, `normalizeDocumentId`, the `UnknownAliasError` class, and the `VaultRegistry` / `VaultRegistryEntry` types. Registry writes are atomic and owner-only, with a Windows `EPERM` copy fallback.

  `normalizeDocumentId` is the single source of truth for path→id normalization (a bare slug resolves into `nodes/`), and `readDocument` falls back to the vault root for a `nodes/<slug>` id so a node that lives at the vault root stays readable by its slug. Root-level `*.md` discovery now requires frontmatter before treating a root file as a node (structured layout only), so scaffold files (`CHANGELOG`, `CONTRIBUTING`, `LICENSE`, …) are no longer ingested as nodes.

## 1.1.1

### Patch Changes

- Patch release with reliability fixes for vault init and history crawl.

  **@promptowl/contextnest-cli**

  - `ctx init` now targets the current working directory instead of walking up to find an ancestor vault. Initializing a vault is always a "create here" operation; walking up could resolve to a stray ancestor `.context/config.yaml` (e.g. `~/.context/config.yaml`) and misresolve init to the wrong directory. The `CONTEXTNEST_VAULT_PATH` env override still wins.

  **@promptowl/contextnest-engine**

  - Harden `findAllHistories()` and `readPacks()` against unreadable directories. Both crawls now pass `suppressErrors: true` to `fast-glob` so a single permission-denied directory under the vault root no longer crashes checkpoint rebuild or pack loading.

  **@promptowl/contextnest-mcp-server**

  - Internal: picks up the engine reliability fixes above (no surface API change).

## 1.1.0

### Minor Changes

- Minor release: documentation and selector fixes.

  ### Engine

  - Selector lexer now supports the `tag:#X` atom (spec alias for `tag:X`), so hashtag-prefixed tag queries parse correctly.

  ### Docs

  - Updated README and package metadata (description, keywords) across the engine, CLI, and MCP server.

## 1.0.0

### Major Changes

- # v1.0 — Governance, Integrity & Multi-Zone Security

  First stable major. Transforms ContextNest from direct-write doc store
  into governed, auditable, security-aware knowledge platform.

  ## Breaking changes

  ### Suggestion workflow (engine + CLI + MCP)

  Direct writes replaced by `stage → approve / reject` flow.

  New engine APIs:

  - `stageSuggestion`, `listSuggestions`, `readSuggestion`
  - `approveSuggestion`, `rejectSuggestion`, `quarantineSuggestion`
  - `rollbackDocument`, `czarDirectEdit`

  New CLI commands:

  - `contextnest stage <path>`
  - `contextnest list <path>`
  - `contextnest approve <path> <suggestionId>`
  - `contextnest reject <path> <suggestionId>`

  MCP server exposes equivalent tools.

  ### RBAC enforcement

  - New `RbacHook` interface gates governance actions.
  - Production must supply real hook + actor metadata.
  - CLI ships permissive local stub.

  ### Per-document hash chain

  Every mutation appended to `ChainEventLog` via `HashChainEvent`.

  Integrity APIs:

  - `detectDrift`, `verifyRemoteDelta`
  - Checkpoint drift validation
  - `UNSTAGED_DRIFT_SENTINEL`

  New error types:

  - `ChainBreakError`, `ZoneChallengeError`
  - `QuarantineError`, `UnauthorizedActionError`

  ### Classification & multi-zone

  - Classification manifest parsing
  - `classifyDocument`, zone challenge detection
  - New types: `GovernanceTier`, `SuggestionSource`, `PendingChange`, `SuggestionMeta`

  ### Storage / indexing

  - `NestStorage.regenerateIndex()` centralizes index regeneration.
  - CLI + MCP delegate to engine API.
  - `NestStorage.readDocument` accepts options.

  ## Other

  - `runHygienistScan()` for vault hygiene checks.
  - ReDoS hardening in `classification.ts`.
  - Wide test coverage: approval, chain log, classification, RBAC,
    suggestions, drift, integration paths.

  ## Migration

  1. Replace direct writes with `stageSuggestion` + `approveSuggestion`.
  2. Use `czarDirectEdit` only for trusted admin edits.
  3. Implement production `RbacHook`.
  4. Run `verify` + checkpoint after upgrade.
  5. One-time integrity pass on existing vaults if needed.
