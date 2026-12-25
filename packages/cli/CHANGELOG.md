# @promptowl/contextnest-cli

## 3.7.3

### Patch Changes

- 233f646: `ctx move` and `context_move` keep the destination folder name as you type it, as `ctx add` does. Before, `ctx move <doc> "team notes"` moved the document to `team-notes`, so you could not move a document into an existing folder whose name has spaces or capitals. A folder path that contains `..` is now refused.
- c1ea92f: `ctx push` keeps an agent's or skill's construct keys on the hosted copy (PO-2043). For `agent` and `skill` documents it sends a `construct` block (`name`, `tools`, `allowed-tools`, `reads`, `writes`, `mode`, `drive`, `source`, `runs`), plus `schedule`, `model` and `description`. It reads them from the top of the frontmatter, where Claude Code keeps them, or from `metadata`. A value of the wrong shape is left out, and push says so. Put `source` under `metadata.construct`, because a top-level `source` is only valid on source nodes. Other document types send nothing new.

  `ctx pull` keeps the same keys under `metadata` when the source nest returns them.

  A push does not change documents that are already on the hosted nest, so it does not add the keys to an agent or skill you pushed before.

## 3.7.2

### Patch Changes

- The footer of the page `ctx read --html` renders (`packages/cli/src/render-html.ts`) now links to the permanent PromptOwl Community Discord invite. The README uses the same invite and no longer makes claims the CLI does not support.

## 3.7.1

### Patch Changes

- 542e752: **The checkpoint chain no longer grows one huge file, and a write no longer pays for the whole history.** Every seal used to append a whole checkpoint (the version and chain hash of every published document) to a single `.versions/context_history.yaml`. On a network-backed mount (GCS FUSE on Cloud Run) each append re-uploads the whole object, so a 340-document vault had 350–885 MB chain files and spent ~4.5 s of every write in `appendCheckpoint`.

  - New seals go to segment files under `.versions/.checkpoints/` (`000000001.yaml`, …). Each segment opens with one full checkpoint, and every later entry records only what changed (`changed_versions` / `changed_chain_hashes`, plus `removed_*` when a document leaves). A seal appends to the newest segment only, and a new segment starts every 500 checkpoints (new `NestStorage` option `checkpointsPerSegment`). The bytes a seal writes, and the file it rewrites, no longer depend on how long the chain is. `checkpoint_hash` is still computed over the full maps, so the chain verifies exactly as before (spec §7.2 updated).
  - **Existing vaults migrate lazily.** A legacy `context_history.yaml` keeps reading and verifying. The next seal starts the first segment, linked to its last checkpoint, and the legacy file is never written again (no rewrite on the write path). `ctx checkpoint rebuild` replaces both with segments.
  - `readCheckpointHistory`, `readLatestCheckpoint`, `readCheckpointChainState`, `sealWrites`, `context_verify` and `scanCheckpointDrift` keep their signatures. `CheckpointChainState`'s `head` gains an optional `segment`. An unreadable newest segment is quarantined along with the rest of the chain (`.versions/.checkpoints.corrupt-<time>/`), the same as an unreadable `context_history.yaml` before.
  - Imports carry segment files (`.versions/.checkpoints/<n>.yaml`) like the other root ledgers, so an export restores with its chain.
  - **Don't roll back to an older engine after a vault has migrated.** An older engine reads only `context_history.yaml`, so it would append from the pre-migration head and fork the chain. `verify` reports the fork, and `ctx checkpoint rebuild` repairs it.

## 3.7.0

### Minor Changes

- Every local CLI write records the human author as `edited_by`. Set it with the global `--author <email>` flag or the `CONTEXTNEST_AUTHOR` env var; the flag wins, and with neither the value stays `cli@contextnest.local`. Commands with their own `-a, --author` (`publish`, `forget`, `archive`, paper imports) read the same value, so the env var is their default. `client.agent` (`--agent` / `CONTEXTNEST_AGENT`) is unchanged, and one version can carry both.
- `ctx validate` lists every dangling reference (`[[wikilink]]`, `contextnest://` node link, `depends_on`) with its document and line, as warnings that leave the exit code alone; `--json` adds a `dangling` array. `ctx delete` names the documents that will be left linking to a deleted one, and still deletes it. The engine exports `findDanglingReferences`. A `folder` given with its `nodes/` root (`nodes/briefs`) now files under `nodes/briefs` on create and import, not `nodes/nodes/briefs`.
- Archive and move are engine operations. `context_archive` takes a node out of lists and retrieval and keeps its history; `context_unarchive` restores the status it left. `context_move` moves a node with its history and any PDF, so `ctx move` now works on local vaults. `ctx archive` and `ctx unarchive` are new. The engine also exports `moveDocument`, `restoreSealedVersion` and `readVersionSource` for hosts that keep their own records beside the vault.

## 3.6.0

### Minor Changes

- Bundle engine 3.5.0: view `html` blocks can declare `write_to` (the earlier `data` blocks their artifact may write rows back to), and checkpoints accept legacy decimal document versions instead of quarantining `context_history.yaml` as `.corrupt`.

## 3.5.0

### Minor Changes

- e206eda: **Faster index regeneration on network storage; hosts can skip the agent config files.**

  - `regenerateIndex` writes the agent config files (`CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.windsurfrules`, `.github/copilot-instructions.md`) side by side instead of one after another. They embed the document list, so they change on almost every write; on a GCS-mounted vault that loop cost about 1.3 s per save.
  - New `NestStorage` option `agentConfigs` (default `true`). A host that serves the vault and never hands those files to a coding agent (the hosted Community server) passes `false`, and each write stops rewriting them. The CLI and MCP server keep the default, so nothing changes for local vaults.

- 578da7a: **Hosts can seal writes later, in a batch.** A new `OperationContext.deferSeal` makes `context_create`, `context_update`, `context_publish`, `context_delete` and `context_import_pdf` stop at the document and its version entry: no nest checkpoint and no index update on the request. A publish answers `checkpoint: null` (the `context_publish` output schema now allows it). The host then calls `sealWrites(storage, { changed, published, triggeredBy })`, which seals every published document in one checkpoint and updates the index once, under the vault lock. `writePublishedVersion` (a publish without its checkpoint) is exported too. Version chains are written on the request, so `verify` is clean before and after the seal. The CLI and MCP server never defer: nothing changes for them.
- 45c9934: **Bare `ctx` sets you up on first run.** The first time `ctx` is run with no arguments in a terminal and no vault exists, a guided setup creates a local vault (`ctx init --starter developer`, registered as `main`), signs in to a team server (`ctx login https://nest.promptowl.ai --as promptowl`), does both, or skips. It never prompts in CI or without a TTY, and existing users are never onboarded. After that, bare `ctx` prints the command list and **exits 0 (was 1)**, with a "No vault yet" line when there is no vault. The engine registry gains optional top-level `onboarded_at` / `skipped_at` markers and a new `markOnboarding()` export; older CLIs ignore the markers.
- 78f2ab5: **Hosts can supply the vault manifest themselves.** New `NestStorage` option `manifest`: a function returning every document's `manifestEntry`, from a record the host updates with each document write (the hosted Community server will serve it from its database). With it, a write's index update and checkpoint take the vault's documents from that record: no vault crawl, no folder re-reads, and no manifest file or pending list on disk. It works without `CONTEXTNEST_MANIFEST`. Returning `null` falls back to the crawl. `manifestEntry` and `ManifestEntry` are now exported, and manifest entries carry `updated_at` so INDEX.md can be built from them. The CLI and MCP server do not set the option: nothing changes for local vaults.

### Patch Changes

- **`ctx index` and suggestion approval update the index under the vault lock.** `ctx index` now crawls and writes inside the vault lock, and the index update after `approve_suggestion` (MCP) / `ctx drift approve` takes the lock too, so a concurrent write can no longer slip in between. Also ships an experimental manifest-based write path (`.context/manifest/`, off unless `CONTEXTNEST_MANIFEST=on`): with it on, a write's index update and checkpoint read only the changed folder instead of crawling the vault, and `ctx verify` / `context_verify` warn (`stale_index`) about documents changed outside ctx. With it off, which is the default, nothing else changes and no manifest files are written.

## 3.4.0

### Minor Changes

- c050c1d: `ctx add` and `ctx update` take `--body-file <file>` (or `-` for stdin), so a body with newlines, quotes or `$` needs no shell escaping; `ctx read --body` prints the body alone, ready to edit and pass back. `ctx update` now refuses to replace a body with an empty one unless `--force` — the signature of a failed read-modify-write that used to wipe the document.
- 0414023: Add `ctx setup`: pick the vault options on a web page (https://nest.promptowl.ai/setup, or `CONTEXTNEST_SETUP_URL`), then `ctx init` runs with them. `ctx init` also takes `--tools <ids|none>` to choose the agent config files without a prompt.
- 1950fba: **`ctx login <server>` now registers the server, so its nests are usable straight away.**

  - A server-wide login adds a remote to your vaults, marked `scope: server` in `~/.contextnest/config.yaml`. It holds no key (the alias borrows the one in the secure store) and never takes your default vault unless it is your first entry. Its nests show as `<alias>/<nest>` in `ctx vault list`; address one with `--vault <alias>/<nest>`, or read across all of them with `--vault <alias>`. The alias comes from the host (`nest.promptowl.ai` → `promptowl`) or `--as`; `--no-register` keeps the old key-only behaviour; a `--nest` login registers nothing.
  - **Already logged in?** A person at a terminal now sees one line on stderr on every command, until the server is registered (`ctx vault add <alias> --url <server>/mcp`) or hints are off (`ctx hints off`, or `CONTEXTNEST_NO_HINTS=1`). Agents, CI, pipes and `--json` never see it. `ctx doctor` and `ctx login --list [--json]` show which login each alias uses, and the Claude Code plugin mentions an unregistered login at session start.
  - **Re-authenticating:** auth errors now carry the exact command (`ctx login https://… [--account x]`) instead of `<server>`. `ctx login <alias>` signs in again for a registered alias. At a terminal, a rejected key offers to sign in on the spot and then runs the command you asked for.
  - New: `ctx vault rename <old> <new>`; `vault list` shows `[server]` / `[nest]`, and a rejected key reads "key rejected" while an unreachable server reads "not answering". The registry's optional `scope` (`nest`, or `server` as written by login) is ignored by older versions, so mixed installs keep working.
  - Migration: if you logged in before this release, run the `ctx vault add …` command the hint prints. (Don't re-run `ctx login`: it mints a second key on the server.) A registry rewritten by an older ctx drops `scope`; those remotes are then probed as before.

### Patch Changes

- 2501365: `ctx login` now sends the device-login secret in the body of `POST /auth/device/poll` instead of in the URL, so server and proxy access logs can't record it. Against an older Community server without that endpoint (404/405), it falls back to the old GET poll, so login keeps working.

## 3.3.0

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

- **`ctx read` and the other commands that act on an existing document find a node at the root of an Obsidian (flat) vault.** `read`, `publish`, `history`, `reconstruct`, `update`, `delete`, `forget` and `forget-log` put `nodes/` in front of every id without a folder, so `ctx read my-node` looked for `nodes/my-node` and failed with `DOCUMENT_NOT_FOUND` for every node in a flat vault. They now send the id as typed (a `contextnest://` URI is reduced to its path, `.md` and a leading `/` are dropped) and let the engine resolve it for the vault's layout: the root-level node when there is one, else `nodes/<id>`. Against a remote nest the same commands, plus `move` and task `log`, retry a bare id once under `nodes/` when the nest answers `DOCUMENT_NOT_FOUND`, so nests that do not resolve a bare id themselves keep working. A `nodes/<id>` document that will not parse is still the one a bare id names, so the command reports why rather than a not-found.

## 3.2.0

### Minor Changes

- `ctx login`: a key saved for one nest (`--nest <id>`) now works through a server alias as `--vault <alias>/<nest>`, even with no server-wide key saved. The alias lists the nests every saved key can see, and a command naming one nest signs in with that nest's key (else the server-wide one). `ctx login --account <name>` keeps a second account's keys on the same server, and an HTTP remote picks it with the new optional registry field `account` (`ctx vault add … --url … --account <name>`); `ctx logout` and `ctx login --list` take `--account` too. Keys saved without `--account` are unchanged.
- Add `ctx login` / `ctx logout`: sign in to a ContextNest server once in the browser and the CLI keeps its own API key in the secure credential store (OS keyring, else the encrypted file — never plaintext). `ctx push` uses the saved key when neither `--key` nor `CONTEXTNEST_API_KEY` is given, and a remote registered with `ctx vault add <alias> --url <server>/mcp` and no `--bearer-env` authenticates with it. `--key-stdin` saves an existing key without putting it in argv. Keys for several servers (hosted `nest.promptowl.ai`, self-hosted) and nest-scoped keys (`--nest <id>`) are held at once and matched by longest prefix; `ctx login --list` shows them without printing keys; a corrupt saved map is refused rather than overwritten. `ctx login <server> --as <alias>` also registers the server (every nest, as `<alias>/<nest>`) or one nest as a remote vault, and `ctx logout <alias>` forgets the key that alias uses. A pasted key is read from a hidden prompt, and a server without browser login falls back to it. Saved keys are long-lived API keys: one the server rejects asks you to log in again.
- Recipes can carry a `kind:` section: plugins, edge types, edges, schedules, steward seats (placeholders) and the runner handlers a package expects. The section is validated as strictly as the rest of a manifest, with unknown fields and secret-looking plugin settings refused. `ctx pull` writes it to `nodes/kinds/<recipe-id>` as a draft with lineage. The new `ctx kind apply <id> --server --nest` maps it onto a Community server's REST API. It only prints the plan unless you pass `--yes`, skips any plane the server has switched off with a clear warning, never sends secrets or enables plugins, and applies stewards only once their placeholders are mapped with `--steward @placeholder=email`.

### Patch Changes

- Commands against an HTTP remote registered without auth no longer read the OS keyring on every call when nothing was ever saved by `ctx login`. A non-secret `~/.contextnest/login-state` marker (`none` / `saved`, never the key) records whether any login exists; on Windows this skips the ~1 s PowerShell start per command. If the server still asks for a key, ctx reads the keyring once more, so keys saved by an older ctx are never missed.

## 3.1.0

### Minor Changes

- 8153389: Tasks on a remote (Community) nest: `ctx update --assignee/--due/--priority/--parent` (`""` or `none` clears), `ctx list --assignee/--priority/--due-before`, and `ctx task log <path> --note "…" [--status working|done|blocked] [--claim] [--agent <name>]`, which records an interaction on the task attributed to you, your API key and the agent. Against an older server that drops the arguments, the CLI reports it instead of claiming success. Local vaults refuse these flags, since an assignee has to be on a nest's roster.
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

### Patch Changes

- 12d0667: **An imported forget is applied only to a copy of what it forgot, and logged once.**

  - `context_import` re-applies an imported forget only to a pre-forget copy: a local document whose live text, live body, or any sealed version carries content the forget erased. A record naming a document here that holds none of it is refused (reported under `.versions/chain_events.yaml`) and not logged. A record reusing the id of a logged event with a different record is refused too — the log is deduplicated by id, so it would have been applied with no audit record of its own. A record scoped to versions is recorded but not applied to a live document: the engine forgets whole documents.
  - This is a correctness filter, not authorization: a record carrying hashes a reader can obtain (a document's own checksum) still passes. Which callers may import forget records is the host's to decide; the engine applies no forget tier here.
  - Imported forget records are logged as their own fields, never verbatim (a YAML alias chain in one used to expand into a log of hundreds of megabytes), with only distinct `sha256:` hashes kept, and in one read and one write of the log, however many (5000 used to take minutes under the vault lock). An imported chain-event log whose YAML aliases expand it past its own size is refused whole. A forget record that cannot be logged as a valid event is refused, never applied unlogged; an unquoted YAML timestamp is logged as ISO. Rebuilding a copy's versions reads at most 64 Mi characters per history, budget or not. `NestStorage.appendChainEvents` appends a batch; `ChainEventLog.appendBatch` uses it.
  - **Breaking (API):** `applyImportedTombstones` now returns `{ applied, refused }` instead of `string[]`, and `TombstoneIndex` carries `eventIds`.
  - Version files (history, keyframes, diffs) are read only when they are regular files, opened without blocking and checked on the open handle: a FIFO in their place no longer hangs verify, reconstruct or update.
  - A JATS reference DOI, and the CLI's vault alias and nest labels, are trimmed in linear time. A structure-rule format (regex or token pattern) is at most 200 characters; compiling a token pattern walked it from every `{`.

- 2272496: A selector with `OR`, `AND` or `NOT` written as words (`#a OR #b`) now fails with a hint naming the right operator (`|`, a space or `+`, `-`) instead of suggesting `nodes/OR` or `#OR`. `ctx validate` also checks every pack's `query` and reports one that won't parse, so a broken pack shows up before someone queries it. It also reports a pack file that is not valid YAML or is missing a required field (both used to crash validate or be skipped silently), and packs saved as `.yaml` are now read alongside `.yml`. In `ctx validate --json`, pack errors carry a string `rule` (`"pack-query"` or `"pack-file"`) where document rules are numbers.
- 12d0667: **One unreadable file no longer takes a vault down, and bare ids find the document they created.**

  - A document whose frontmatter does not parse or has the wrong shape (`tags: 5`, a scalar), or (in an encrypted vault) whose sealed bytes do not open with the vault's key, is skipped by listing and search instead of failing them for the whole vault — and a write no longer reports failure after landing because of one. `context_verify` and `ctx verify` name it as `unreadable_document`. A checkpoint sealed while a document is unreadable carries forward the entry the previous checkpoint held for it, so the chain never records a deletion that did not happen. A single scalar tag (`tags: project`, as Obsidian writes it) now reads as a one-tag list.
  - A vault whose key is missing or wrong, or whose files are sealed under a key its config does not hold, still refuses to read — never listing empty. `encryptVault` refuses to mint a new key while sealed files are present and the config is gone.
  - `context_import` refuses a document that would not read (a host restoring a whole vault keeps what it brings).
  - `context_verify` reports a `history.yaml` that is a folder or a link as `unreadable_history`; it used to drop the document from the check and pass.
  - A bare id (`doc`) that names no document resolves to the one `context_create` made for it (`nodes/doc`) in `context_update`, `context_get`, `context_delete`, `context_forget` and `context_forget_log`; a document at the bare id itself still wins (flat vaults). Every such id is validated before anything is read for it.
  - New: `NestStorage.readDocumentText(id, raw)` reads a document from text as the vault would read it from disk; `discoverDocuments` takes `onUnreadable`; `FrontmatterShapeError` and `ForeignVaultKeyError` are exported.

## 3.0.4

### Patch Changes

- Bundles `@promptowl/contextnest-engine` 2.12.0. `ctx` now validates, reads and imports `view` nodes (spec §1.12, rules 30–36), and `ctx import` of a folder does less storage I/O: existing-path checks run in parallel, the first checkpoint seal in a fresh nest no longer reads every `history.yaml`, and scanned documents are not re-read before publishing. No CLI command or flag changes.

## 3.0.3

### Patch Changes

- 441c0af: First-run hints: `ctx add` re-roots a path outside `nodes/`/`sources/` (structured vaults) under `nodes/` and says so, instead of writing a file that list and search never see. The held-for-review notice now says the document is not visible to search or agents until approved, and an empty `ctx search` names held matches ("N matching documents are held for review…: ctx review list") instead of a bare "No results found."

## 3.0.2

### Patch Changes

- fbfd50a: **Approving a suggestion, holding a write for review, changing a status and deleting rewrite only that document's folder index.** The MCP server's suggestion-approval, held-write, status-update and delete tools, and `ctx drift approve`, rebuilt every folder's INDEX.md after changing a single document. They now rewrite only the folder that document lives in; `context.yaml` is still rebuilt in full. This matches what publishing already does.
- 6c9738a: **`context_search` returns `count`, the total number of matches, next to `results`.**

  With `limit` set, a capped page could read as the whole answer. `searchOp.output` now has a required `count: z.number().int().nonnegative()`, filled with every published match _before_ the `limit` slice. The name matches the hosted REST and MCP search responses, which already return `count`. `total`, which carried the same number, stays as a deprecated alias so existing clients keep working. `ctx search` (local and remote) reads `count` first and falls back to `total`, so its "… N more — raise --limit" footer now also appears against a hosted nest that sends only `count`.

- 6c9738a: **Full-text search ignores stopwords, weights titles, and drops weak partial matches, so a natural-language question retrieves the nodes about its topic.**

  Hosts pass the user's question straight through as the search text. Words like "what", "is", "the" and "for" were indexed and OR-matched, so every node containing "the" came back as a hit, and chat hosts cited them. `Resolver.search` (behind `context_search`, `ctx search`, and `contextnest://search/…` in `context_query`) now drops English stopwords from both the index and the query, boosts title (×3), tags (×2) and description (×1.5) over body, and drops partial hits scoring below 5% of the best hit. Documents matching every query term are always kept. A query made only of stopwords returns nothing.

## 3.0.1

### Patch Changes

- 40d6eba: Anti-resurrection: `context_import` (and any other write) now refuses erased content under a new title. Forgotten bodies were matched by a hash of the raw body, so the same text wrapped in different blank lines (`ctx add` writes `"\nX\n"`, an import `"X"`) never matched. Bodies are now trimmed before hashing; the untrimmed hash is still checked so forgets recorded by earlier versions keep refusing an exact copy.
- 40d6eba: An explicit `status:forgotten` selector now returns the forgotten stub from `ctx query`, `context_query` and the query-backed resolve surfaces (spec §6.3.3). The query engine matched the stub and then dropped it in its retrieval gate, and its default (graph) mode reads a published-only `context.yaml` that never holds stubs. A selector that asks for `status:forgotten` in a positive position now runs in full mode and keeps stubs; every other selector still hides them.
- 55e5b66: Harden the `ctx push` confirmation-gate poll.

  - A redirect on the poll request now fails at once. It was refused but then retried, so the CLI kept polling until the timeout (15 minutes by default).
  - A `202` envelope whose `poll_url` is not a path (e.g. `@evil.example/x`) is now treated as unrecognized ("not applied", exit 1). `poll_url` is appended to `--server` and the poll carries the API key, so a non-path value could send the key to another host.

- 40d6eba: `contextnest://search/…` selectors in graph mode (the default for `context_query`, `ctx query` and the deprecated MCP `search` tool) now match body text. They searched only the titles, tags and descriptions in `context.yaml`, so a word that appeared only in a document's body returned nothing. Graph mode now seeds from the same published full-text index `context_search` uses.

## 3.0.0

### Major Changes

- 486d2a6: Privacy hardening.

  - `.context/welcome.html` no longer loads Google Analytics or Google Fonts unless the vault opted in
    with `telemetry: true` (the existing telemetry flag). Default off for new and existing vaults;
    opted out, the page makes zero network requests. Pages written by older versions keep GA until
    `ctx welcome` regenerates them.
  - Telemetry honours `DO_NOT_TRACK=1` and `CONTEXTNEST_TELEMETRY=0`, and reports the real CLI
    version instead of a hard-coded `0.3.0`.
  - The PromptOwl cloud token moves from plaintext `~/.promptowl/credentials.json` to the OS keyring
    (macOS `security`, Linux `secret-tool`, Windows Credential Manager via PowerShell; no new
    dependencies, secrets passed over stdin). Without a keyring, `CONTEXTNEST_CREDENTIALS_KEY` enables
    an AES-256-GCM file (`~/.promptowl/credentials.enc.json`, 0600). The plaintext file is migrated
    on first read and securely deleted. **Breaking for headless users with a stored token:** with no
    keyring and no key, `ctx query @org/pack` now errors instead of reading plaintext — set
    `CONTEXTNEST_CREDENTIALS_KEY` or `PROMPTOWL_ACCESS_TOKEN`. A keyring read that fails for any
    reason other than "not found" (locked Keychain, PowerShell blocked) errors rather than silently
    querying anonymously.
  - `ctx doctor` shows a Privacy line (telemetry state, credential store).

### Minor Changes

- b961e71: New `ctx pull <remote> --recipe <id>`: pull a recipe from a remote nest into the local vault. A recipe is a node (slug `recipe-<id>`) with a ```yaml recipe manifest naming the documents, skills, template files and pack to bring in. Pulled documents land as drafts with `derived_from`lineage and the upstream version. A re-pull skips what is current, applies newer upstream versions only with`--update`, and never overwrites a document or file it did not pull, nor a pulled document edited or published since. Template files must be `.yaml`/`.yml`outside`nodes/`, `packs/`and dot-folders.`--dry-run` prints the plan and writes nothing.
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

- 0987465: Finish `ctx` support for a nest that requires confirmation for agent writes.

  - `ctx add` against a remote vault no longer reports a held create as `Error [PENDING_CONFIRMATION]` with exit 1. It prints the nest's message, notes that the document does not exist until a reviewer confirms it, and exits 0, the same as `ctx push --no-wait`.
  - `ctx push` now lists documents the server `skipped` (already exists, never overwritten) and `failed`, and exits 1 when any failed. Before, it printed "Pushed N" and exited 0. After a confirmed push, it reports how many held documents were not created.
  - The `Confirm in the UI:` hint now links the nest page on the server. Before, it printed the reviewer's confirm API path, which is relative and not a page.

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

### Patch Changes

- 9545584: An offline Community server no longer slows every prompt. A failed nest-list probe behind a server alias is remembered for 60 seconds, so `ctx vault list` (which the Claude Code plugin runs on each prompt) skips it instead of waiting out another timeout. A live connection ignores the marker, and the next success replaces it. Also: `ctx vault list` no longer modifies the entries it is given, and `ctx update --help` says that `--tags ""` removes every tag.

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

- f01c369: Remote nests take the same edits a local vault does, on every nest you have registered.

  - **`ctx update --tags` and `--status` work against a remote nest.** Only `--body` did before. Tags replace the set, as they do locally. `--title` is still refused remotely: a Community nest reads `title` as the node selector, so a rename would be silently ignored.
  - **New `ctx move <path> <folder> --vault <alias>`** refiles a document on a remote Community nest (its id changes; history and links follow). A local vault has no move operation yet, so it refuses there.
  - **One registration covers every nest on a Community server.** Register the server's all-nests endpoint once (`ctx vault add contextnest --url <server>/mcp --bearer-env …`), then:
    - `ctx vault list` shows a `contextnest/<nest>` row for each nest the key can reach, with that nest's description. The list is asked for live and cached for 5 minutes, so a newly shared nest appears without registering anything.
    - `--vault contextnest/<nest>` targets one nest for any remote-capable command (read, list, search, query, add, update, move, delete, history). `<nest>` is the listed label, the nest id, or its name.
    - `--vault contextnest` with no nest runs list/search/query across every nest. Each hit carries `vault: "contextnest/<nest>"` in `--json` output, and the human output prefixes it, so a hit can be cited and edited.
    - A write through the bare server alias says to name a nest, instead of surfacing the server's argument-validation error.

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

- `ctx push` now sends each document's folder, so folder-nested docs (`nodes/<folder>/<slug>`) keep their path on the remote nest instead of landing flat at the root.
- Tag validation errors now name the offending tag and the rule it breaks (e.g. `tags[1]: invalid tag "2026-09-17" — …`) instead of zod's bare `Invalid`. `ctx add/update --tags` fails fast with every bad tag listed before any I/O, and the published JSON Schema still advertises the tag `pattern`. `ctx drift reject` no longer points at the nonexistent `ctx read-version`; it suggests `ctx reconstruct <path> <version>`.
- ed5ba01: Welcome page: replace platform-dependent emoji with inline SVG icons, polish hero (deeper midnight gradient, larger mascot, circular check), swap the broken hand-inlined mascot SVG for the official white wordmark (bundled as a data URL), and fix the vault-structure tree collapsing onto one line.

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

### Patch Changes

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

- `ctx add` against a remote nest sends the folder alongside the id, so documents stop landing flat at the nest root.

  `remoteAdd` sent only `id` to `context_create`. A nest whose inline schema for that operation predates the catalog's `id` parameter drops the key and derives the id from the title alone, so every remote `ctx add nodes/<folder>/<slug>` was written to the nest root instead of the folder the caller named. The folder is now derived from the normalized id and sent too: older nests honour `folder`, and catalog-conformant nests are unaffected because an explicit `id` still wins.

- 0a756b1: `ctx vault which --json`: machine-readable resolution (`{kind, path|endpoint, source, alias?, warning?}`), so scripted callers — the coding-agent plugin hooks in particular — can find the vault in the working directory without parsing the coloured text output.
- 5e0251f: `[[wikilinks]]` become `reference` edges at index time, so `--hops` works on vaults authored in wiki style.

  `buildRelationships()` only extracted `contextnest://` inline links and `depends_on`, so a vault whose documents link each other with `[[Title]]` — the common Obsidian/wiki convention — indexed with an empty `relationships:` list in `context.yaml`. Graph-aware queries then had nothing to traverse: `ctx query --hops N` returned only the seed documents and hubs were empty, with no hint that anything was wrong.

  - `buildRelationships()` (and therefore `buildBacklinks()`, so the engine backlinks API and `context.yaml` cannot disagree) now resolves `[[Title]]`, `[[title]]` (case-insensitive), `[[Title|alias]]`, `[[Title#anchor]]` and `[[nodes/id]]` through the same `wiki-graph` helpers the query side uses, emitting `{from, to, type: "reference"}` edges. Edges are de-duplicated by (from, to, type) — a doc that links the same target both ways yields one edge — and self-links are dropped. Wikilink edges count toward hubs like any other inbound reference.
  - Unresolvable wikilinks produce no edge and are counted. New `buildRelationshipsWithStats()` and `generateContextYamlWithStats()` return `{edges, fromWikilinks, unresolvedWikilinks}` alongside the result; `resolveWikiTarget()` is exported.
  - `ctx index` prints `N relationship edges (M from wikilinks, K unresolved)` after `Generated context.yaml`. A non-zero unresolved count is the hint that a link's title matches no published document.

## 2.4.0

### Minor Changes

- 326e718: `ctx push`: honor a nest's push-confirmation gate instead of misreporting a pending push as applied.

  A hosted nest can require a human to confirm an incoming push in the web UI before it is applied. When it does, the publish endpoint answers `202 { status: "pending_confirmation", … }` and parks the documents rather than applying them. `ctx push` treated any 2xx as success, so against a gated nest it printed "Pushed N documents" though nothing had landed.

  - On `202 pending_confirmation`, the CLI now prints the server's message and a `Confirm in the UI: <confirm_url>` line, then — unless `--no-wait` — polls `poll_url` (`/nests/:id/pending-pushes/:pid`, same Bearer key) on a capped 2s→10s backoff until the decision.
  - The process exit code reflects the outcome: `0` when the push is applied, non-zero for rejected / expired / timeout.
  - New flags: `--no-wait` (submit, print the confirm URL, exit 0 without polling) and `--timeout <sec>` (default: the server's `expires_at` window, else 15m).
  - The 200 path (ungated / allowlisted nests) is unchanged.

  Wire contract shared with the paired Community server change (PromptOwl/contextnest-community).

## 2.3.0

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

## 2.2.1

### Patch Changes

- e247037: Pick up the checkpoint-chain write fix, and stop `ctx index` reading the whole chain.

  Both binaries compile the engine into `dist/` and declare it as a devDependency, so an engine-only release would leave installed copies still running the old code — the checkpoint fix reaches `ctx` and the OSS MCP server only when they are rebuilt and republished. Every write path in both already routes through `publishDocument` / `publishDocuments` / `storage.regenerateIndex()`, so no call-site change was needed for them to inherit it.

  `ctx index` was the one exception. It reimplements `regenerateIndex` inline and carried its own copy of the whole-chain read for a single field (`checkpoints.at(-1)`); it now takes the head through `readLatestCheckpoint()` like the engine does. One-shot rather than per-write, so it was never part of the timeout, but it is the same O(chain size) cost.

## 2.2.0

### Minor Changes

- Remote nests: point `ctx` at a nest served over MCP and use it like a local vault.

  The vault registry grows a top-level `remotes:` map — stdio or HTTP specs, env-ref-only auth, sharing one alias namespace with local `vaults:`. Older CLIs strip the unknown key and keep working. `resolveNest()` resolves an alias to either a local path or a remote spec at the documented precedence; `resolveVaultPath()` wraps it and fails with a clear local-only error when an alias points at a remote.

  `--vault <remote-alias>` then routes read and write commands through an MCP client (`connectRemoteNest()`, SDK loaded lazily) instead of the local engine, with JSON output shape-identical to the local path. Local-only commands fail fast on a remote alias rather than pretending to work, and an unreachable remote exits 3 naming the alias.

  The wire contract is the engine's canonical operation catalog, so the MCP server now binds every core op under its canonical `context_*` name with catalog-sourced schemas, keeps the legacy tool names as deprecated aliases, and returns catalog output shapes and structured `{code, message}` errors. That closes the drift between engine, CLI and MCP server on the remote path.

  Capability-aware behaviour on top of it:

  - `ctx publish` against a remote that has no `context_publish` routes through the remote's review flow instead of failing — Community publishes via steward review.
  - `ctx verify` refuses to report a verification the remote cannot perform, rather than fabricating a pass.

### Patch Changes

- Tell remote timeouts and auth failures apart from an unreachable remote, and read the payload from the right field.

  `connectRemoteNest()` collapsed three distinct failure modes into `RemoteUnreachableError`:

  - `RemoteTimeoutError` (`REMOTE_TIMEOUT`) — a call that times out after a successful handshake was delivered and may have executed. Reporting it as "unreachable" told users nothing had happened when a node had in fact been created, and the retry then collided with it.
  - `RemoteAuthError` (`REMOTE_AUTH_FAILED`) — HTTP 401/403 at connect or mid-call. The server answered on purpose, so the body already says why. This also keeps a dead credential off the CLI's exit-3 path, where a plugin hook would otherwise have stopped syncing silently.
  - `REMOTE_HTTP_DEFAULT_TIMEOUT_MS` is 30s for HTTP; a scale-to-zero host cold-starts past the 10s stdio default with the write already landed.

  Tool results are now read from `structuredContent` when present, on both the success and error paths. The catalog payload lives there (MCP 2025-06-18) and the text block is prose for chat clients that need not mirror it, so parsing text first failed on every op against a `contextnest-community` nest. A non-JSON payload is quoted in the error, which prose, an HTML error page and an empty response were previously indistinguishable in.

  CLI: `remoteHistory` falls back to `entry.status === "published"`, which is how Community reports it — otherwise every version rendered as `draft`.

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

- 98fa7f3: CLI file-safety hardening: confirmation prompts, `--dry-run`, and an action log

  No `ctx` command now writes to your working directory without saying so.

  - **`--dry-run`** on every write command. It runs the real operation against a
    throwaway copy of the vault, reports the exact files that would change, and
    leaves your vault untouched — so the preview never drifts from what the
    command actually does.
  - **Action log.** Write commands end with the list of files created (`+`),
    modified (`~`) or deleted (`-`), computed by diffing the vault before and
    after. Written to stderr so `--json` output and redirected stdout stay clean.
  - **Confirmation prompts.** Interactive runs ask first; destructive commands
    (`delete`, `checkpoint rebuild`, `drift approve`, `vault remove`, re-running
    `init` over an existing vault, overwriting a `read --out` target, `push`)
    default to "no". Non-interactive callers are never blocked on stdin —
    additive commands proceed, destructive ones refuse unless `--yes`/`--force`
    is passed.
  - **No silent overwrites.** `ctx read --html --out <file>` refuses to clobber an
    existing file without `--force`.
  - **Safer egress.** `ctx push` lists the documents leaving the machine before
    sending them, refuses plaintext HTTP to a non-loopback host (which would
    expose documents and the API key on the wire), and accepts the API key from
    `CONTEXTNEST_API_KEY` so it need not appear in argv or shell history. The
    same protocol check covers a `PROMPTOWL_API_URL` override.

  Behavior change for scripts: `ctx delete`, `ctx checkpoint rebuild`,
  `ctx drift approve`, `ctx vault remove` and `ctx push` now require `--yes` (or
  `--force`) when there is no TTY.

### Patch Changes

- 98fa7f3: Fix: starter recipes scaffolded documents with an invalid node type

  Every node in all five populated starter recipes (`developer`, `executive`,
  `analyst`, `team`, `sales`) shipped `type: context` — a value that has never
  been part of `NODE_TYPES`. `ctx init --starter` writes and publishes without
  validating, so the vault looked healthy until the first `ctx update` or
  `ctx validate` on a scaffolded document, which failed with:

  ```
  Rule 6: Invalid enum value. Expected 'document' | … | 'table', received 'context'
  ```

  All 15 nodes now declare `type: document`.

  Two tests lock it down: a unit test runs the real parser and validator over
  every node of every registered recipe (so any invalid frontmatter value fails
  fast, not just this field), and a regression test asserts that a freshly
  initialized starter vault passes `ctx validate` and that a scaffolded document
  can be updated.

  **Existing vaults are not migrated.** A vault created by an earlier release
  still holds `type: context` on disk and will keep failing validation. Fix it in
  place, e.g.:

  ```bash
  grep -rl '^type: context$' nodes/ | xargs sed -i 's/^type: context$/type: document/'
  ctx index
  ```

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

- Updated dependencies [f6e7bcb]
- Updated dependencies [c86ba71]
- Updated dependencies [228c060]
- Updated dependencies [c86ba71]
- Updated dependencies [228c060]
- Updated dependencies [c86ba71]
- Updated dependencies [c86ba71]
- Updated dependencies [c86ba71]
  - @promptowl/contextnest-engine@2.0.0

## 1.2.2

### Patch Changes

- 230cb4d: `ctx verify` reads each version's change log from its own file, so non-keyframe entries are hash-checked again now that patches live beside the keyframes rather than inside the history index. Without this, verify reported a mismatch for every version that carried a patch.

  `ctx add` refuses a path that already holds a document, with `DOCUMENT_EXISTS`, and leaves the existing file untouched. It previously failed only by accident: the template it writes resets the version to 1, which collided with a number already in the chain and blew up during publish — after the original bytes had already been overwritten.

- 4ea253f: Fix a corrupt `history.yaml` taking down every vault-wide operation, and stop producing corrupt ones.

  Surfaced while dogfooding: `ctx publish` threw `YAMLException: null byte is not allowed in input` from inside `findAllHistories`. One zero-filled history file — the residue of an interrupted non-atomic write — aborted the whole crawl, and with it the checkpoint seal, `ctx verify`, and the §7.3 rebuild.

  - **`findAllHistories` no longer throws on an unparseable history file.** It skips it, the way `readHistory` already did. Skipping alone would be a silent pass, though: `verifyCheckpointChain` treats a missing history as "nothing to check", so a document with a torn history would have verified green. The method now takes an optional `onUnreadable(docId, reason)` callback; `verifyVaultIntegrity` and `ctx verify` use it to report a new `unreadable_history` integrity error (also added to the `context_verify` output schema). Schema-invalid histories, previously dropped without a word, are reported the same way.
  - **`history.yaml` and `context_history.yaml` are now written durably** — temp file, `fsync`, rename over the target — instead of a truncate-in-place `writeFile` that leaves a zero-filled file if the process dies between the metadata extend and the data flush. Limited to the two hash-chain files: they are the integrity anchors and a torn one is unrecoverable, unlike a regenerable index. Temp names are unique per write (a shared `{path}.tmp` would make concurrent writers collide on ENOENT — reachable via `rebuildCheckpointHistory`, which writes `context_history.yaml` outside `withCheckpointLock`), and the rename retries briefly on `EPERM`/`EACCES`/`EBUSY`, which Windows raises when another handle holds the destination.

  - **A corrupt history can no longer destroy the versions it indexes.** `readHistory` returned `null` for a corrupt file and for an absent one alike. Since `history.yaml` is rewritten whole rather than appended to, and every write path treats `null` as a brand-new document, publishing a document whose history had been corrupted replaced it with a two-entry history: the recorded versions vanished from the index, their keyframe/diff files were orphaned on disk, `reconstruct` could no longer reach them, and `verify` then reported the vault clean because the evidence was gone. Worse, the auto-seeded pre-publish snapshot rewrote `v{N}.md` at the current version, so an existing keyframe's bytes were replaced outright. `readHistory` now raises `CorruptHistoryError` for a present-but-unreadable file and reserves `null` for "no history yet", so publish stops before touching anything.
  - **Recording a version now appends to `history.yaml` instead of rewriting it.** The rewrite was the reason a bad read could erase entries at all: the file was serialized whole from an in-memory object, so whatever that object was missing, the file lost. `createVersion` now appends a single list item under `versions:` (O_APPEND + fsync) and never reopens the bytes of the versions already recorded, which makes "old versions cannot be dropped" a property of the format rather than a check some future caller has to remember. Full rewrite is retained only for the paths that genuinely mutate existing entries (`repairLatestVersion`, `externalizeDiffs`), and `writeHistory` now forces `versions` last so the list stays open at EOF for appending.
  - **Sealed version artifacts are now immutable.** `writeKeyframe`/`writeDiff` refuse to overwrite an existing `v{N}.md`/`v{N}.diff` (exclusive create, so concurrent writers cannot race past it) and raise `VersionArtifactExistsError` instead. A sealed version's bytes are hashed into `content_hash` and chained, so rewriting one destroys the only copy and breaks the chain. The two deliberate repair paths — `repairLatestVersion` re-anchoring an unreconstructable version, and the idempotent `externalizeDiffs` — opt in with `{ overwrite: true }`.

  Compatibility: `findAllHistories`'s new parameter is optional, so existing callers are unchanged, and `unreadable_history` is an additive output enum member — no consumer in the repo switches exhaustively on the error type. Two intended behavioural changes: a vault holding an unparseable or schema-invalid `history.yaml` now reports `valid: false` where it previously reported green (that document was never actually being verified), and reads/writes against such a document now raise `CorruptHistoryError` rather than silently behaving as if the document had no history.

- 01780c5: Invalid input no longer surfaces as a Node.js crash. `ctx resolve "tag:"` printed a raw stack trace with internal file paths because the selector lexer/parser threw plain `Error`, which the CLI's top-level handler deliberately rethrew.

  - **Engine:** new `InvalidSelectorError` (`INVALID_SELECTOR`, §2) thrown by the selector lexer and parser in place of plain `Error`; `VersionManager.reconstructVersion` now throws coded `VERSION_NOT_FOUND` / `RECONSTRUCTION_FAILED` (§6). These were the only uncoded throws left in `packages/*/src`, so every engine failure now carries a `code`.
  - **API catalog:** `ERROR_CODES` gains `INVALID_SELECTOR`, `VERSION_NOT_FOUND`, `RECONSTRUCTION_FAILED`; `context_reconstruct` advertises the latter two and passes them through instead of flattening missing history into `VALIDATION_FAILED`; `context_query` / `context_resolve` advertise `INVALID_SELECTOR`.
  - **CLI:** the top-level handler renders _every_ error as a one-liner (`Error [CODE]: message`), including YAML syntax errors, fs failures, and genuine bugs. Stack traces are still available on demand via `CONTEXTNEST_DEBUG=1`. Exit code stays non-zero.

  Behavioral note for API consumers: `context_reconstruct` on a document with no version history now rejects with `VERSION_NOT_FOUND` rather than `VALIDATION_FAILED`.

- Updated dependencies [bcb1d76]
- Updated dependencies [aab37ee]
- Updated dependencies [bcb1d76]
- Updated dependencies [fa6db64]
- Updated dependencies [4ea253f]
- Updated dependencies [01780c5]
- Updated dependencies [230cb4d]
  - @promptowl/contextnest-engine@1.3.0

## 1.2.1

### Patch Changes

- Pick up `@promptowl/contextnest-engine@1.2.1` (checkpoint-chain integrity hardening). No CLI behavior change.

## 1.2.0

### Minor Changes

- Support the new document status lifecycle (`draft`, `pending_review`, `approved`, `published`, `rejected`) and its case-insensitive aliases. `ctx update --status` and `ctx list --status` accept alias values (e.g. `active`, `cancelled`, `superseded`) and persist/filter on the canonical value; unknown values fall back to `draft`. `ctx index` rewrites any aliased on-disk status to canonical.
- Add a `ctx vault` command group (`list`, `add`, `remove`, `default`, `which`) and a global `--vault <alias>` selector usable before or after any subcommand, so any registered vault can be targeted from any directory. Resolution is delegated to the engine's central registry; `ctx vault which` reports which vault would be used and why.

  A document created by a bare slug (`ctx add foo` → `nodes/foo`) is now reachable by that same slug from every command (`read`, `publish`, `update`, `delete`, `history`, `validate`, `reconstruct`) — previously only `add` normalized into `nodes/` while the others looked at the vault root, so the document was unreachable by its slug.

### Patch Changes

- Normalize space-separated `--tags` input (e.g. `--tags "#cmd #analyze"`) into discrete tags in `ctx add` and `ctx update`, matching the existing comma-separated behavior.
- Updated dependencies:
  - @promptowl/contextnest-engine@1.2.0

## 1.1.1

### Patch Changes

- Patch release with reliability fixes for vault init and history crawl.

  **@promptowl/contextnest-cli**

  - `ctx init` now targets the current working directory instead of walking up to find an ancestor vault. Initializing a vault is always a "create here" operation; walking up could resolve to a stray ancestor `.context/config.yaml` (e.g. `~/.context/config.yaml`) and misresolve init to the wrong directory. The `CONTEXTNEST_VAULT_PATH` env override still wins.

  **@promptowl/contextnest-engine**

  - Harden `findAllHistories()` and `readPacks()` against unreadable directories. Both crawls now pass `suppressErrors: true` to `fast-glob` so a single permission-denied directory under the vault root no longer crashes checkpoint rebuild or pack loading.

  **@promptowl/contextnest-mcp-server**

  - Internal: picks up the engine reliability fixes above (no surface API change).

- Updated dependencies []:
  - @promptowl/contextnest-engine@1.1.1

## 1.1.0

### Minor Changes

- Minor release: documentation and selector fixes.

  ### Engine

  - Selector lexer now supports the `tag:#X` atom (spec alias for `tag:X`), so hashtag-prefixed tag queries parse correctly.

  ### Docs

  - Updated README and package metadata (description, keywords) across the engine, CLI, and MCP server.

### Patch Changes

- Updated dependencies []:
  - @promptowl/contextnest-engine@1.1.0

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

### Patch Changes

- Updated dependencies []:
  - @promptowl/contextnest-engine@1.0.0
