<!-- SPDX-License-Identifier: Apache-2.0 -->
# OMP bridge for ContextNest (`integrations/omp/`)

- **Phase 1 of po-1769.** This folder is a bridge: a Python adapter that drives the `ctx` CLI
  as a separate process. It is not part of the TypeScript packages or the pnpm workspace; its
  own workflow (`.github/workflows/omp-bridge.yml`) runs the suites below on changes here.
- **Native OMP support is planned and will replace it.** Phase 2 of po-1769 moves OMP export
  and import into `ctx` and the OMP runtime calls into the MCP server
  (`packages/mcp-server`). This folder's tests are the acceptance tests for that work.
- **License: this folder is Apache-2.0** ([LICENSE](LICENSE)). The rest of this repository is
  AGPL-3.0 (see the root [LICENSE](../../LICENSE)).

It connects ContextNest to the
[Open Memory Protocol](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol)
(OMP), using ContextNest's `ctx` CLI
([`@promptowl/contextnest-cli`](https://www.npmjs.com/package/@promptowl/contextnest-cli)).
It has two parts:

- **Exchange.** `omp-ctx export` and `omp-ctx import` move memories between a ContextNest vault
  and OMP memory objects (editors' draft v0.6, minimal profile, plus the per-record audit
  items where ctx records a named human).
- **Runtime.** `omp-ctx-mcp` is a stdio MCP server for the runtime surface of the RUNTIME.md
  v0.1 proposal: `remember`, `recall`, `lookup`, a `capabilities` declaration, and a `list`
  extension.

The draft is not adopted and every requirement in it is still proposed. This bridge makes
no conformance claim. Related OMP discussion: [issue #79](https://github.com/The-AI-Disclosures-Project/Open-Memory-Protocol/issues/79).

## What is different about this store

- **Every revision is kept.** ctx versions each node, so `lookup` with an older `rev` returns
  that exact past revision (served by `ctx reconstruct`), not only the head. Each memory
  carries its `rev` and the list of earlier revisions as `ancestors`.
- **Stale writes are rejected.** A revise sends `supersedes: [rev]`. If `rev` is no longer the
  head, `remember` returns `rejected` with reason `stale` and the current `rev`. The check and
  the write run under the bridge's own lock (`<vault>/.omp/write.lock`), so two omp-ctx writers
  cannot both land on one `rev`. A writer that is not omp-ctx (plain `ctx update`, another
  tool) does not take that lock and can still slip in, until ctx has compare-and-swap.
- **Discovery.** `list` (an extension, not a RUNTIME.md v0.1 call) enumerates every runtime
  memory once, at its head `rev`, with paging.
- **Review gate.** With ctx's `review: on`, writes are held for a person and are not readable
  until approved. Neither the adapter nor the server approves anything.

## Quickstart (Docker)

Everything runs in Docker. Nothing is installed on the host. Run the commands from this
folder; the Docker build context is `integrations/omp/`, not the repository root.

```bash
git clone https://github.com/PromptOwl/ContextNest.git && cd ContextNest/integrations/omp
docker/run-tests.sh          # builds the image, runs the pytest suite
scripts/run-live-test.sh     # official mcp client <-> omp-ctx-mcp, on a throwaway vault
```

The image uses public base images pinned by digest (`python:3.12-slim-bookworm`,
`node:22-bookworm-slim`), installs `ctx` from npm (`@promptowl/contextnest-cli` 3.7.1, from a
lockfile with integrity hashes, no install scripts) and the Python dependencies from a
hash-pinned lock, wheels only. Containers run as the calling user (`--user $(id -u):$(id -g)`)
with HOME under `out/`, which is gitignored.

To use the tools against your own vault, inside the image or any environment with `ctx` on
PATH:

```bash
omp-ctx export --vault PATH --out DIR     # published nodes -> DIR/memories/*.json
omp-ctx import --vault PATH --in DIR      # records -> nodes, with a per-memory import report
omp-ctx check DIR                         # validate records against the minimal-profile schema

CONTEXTNEST_VAULT_PATH=/path/to/vault omp-ctx-mcp   # runtime server on stdio
omp-ctx-mcp --capabilities                          # prints docs/capabilities.json
```

## Tests

| What | Command | Needs |
|---|---|---|
| Unit and integration suite, real `ctx` and throwaway vaults | `docker/run-tests.sh` | Docker |
| Same, plus the tests that use the shared conformance kit | `OMP_CONFORMANCE_KIT=/path/to/kit docker/run-tests.sh` | a checkout of the v0.6 kit (the directory with `schema/` and `run.py`) |
| Live runtime test with the official `mcp` Python client | `scripts/run-live-test.sh` | Docker |

The kit is optional. Without it, the tests that read its fixtures or call its runner are
skipped. The minimal-profile schema that `export`, `import` and `check` validate against is
bundled in `src/omp_ctx/schema/`. The live test prints a transcript ending in a `RESULT:` line;
a saved run is in `docs/runtime-live-test.txt`.

## Runtime capabilities

| Call | Backed by | Status |
|---|---|---|
| `remember` (create) | `ctx add nodes/memories/<uuid>`, then `uid` written and `ctx publish` | built: `created` |
| `remember` (revise) | under the bridge lock: check the head, read and merge, then `ctx update` | built: `updated` (with review on, `detail` says it is held and `rev` does not move); `rejected` with `stale`, `unknown_identifier` or `invalid` |
| `recall` | `ctx search --json`, filtered to runtime memories; `tags` (all must match), `limit` | built: heads only, with `rev` and `score` |
| `lookup` (head) | `ctx read` | built |
| `lookup` (older `rev`) | `ctx reconstruct <path> <version>` | built: the exact past revision |
| `list` (extension) | `ctx list --json` (`--type`, `--tag`), then `ctx history` per head | built: declared as `"list": true` and `"extensions": ["list"]`; `limit` (default 100) and `cursor` |
| `capabilities` | none | built: `docs/capabilities.json` |
| `forget` | none | not offered (`false`) |
| `observe`, `decorate` | none | not offered (`false`) |

- `identifier` is a UUID. The node lives at `nodes/memories/<uuid>` with `uid: <uuid>`.
- `rev` is the ctx version as a string. `ancestors` lists earlier versions, nearest first.
- `system_fields: ignore`. System fields (RUNTIME.md 1.2), and the 4.1 request fields this build
  does not store (`media_type`, `path`, `valid_*`, `links`, `evidence`, `space`,
  `provenance_hint`, `idempotency_key`), are dropped and named in the response's
  `receipt.ignored`.
- Records come from the same mapping the exporter uses, projected to the runtime shape:
  `checksum` is dropped and `rev` and `ancestors` are added.

## Exchange mapping

| Case | Behavior |
|---|---|
| `identifier` | `uid` if a node has one, else the id an import recorded, else the node path. ctx has no stable id yet, so a move changes a path-based identifier; `omp-ctx assign-uids` writes stable uids (opt-in) |
| `media_type` | `text/markdown` on export. Any other type is kept and comes back on re-export |
| `created_at` | Frontmatter, then the first history entry, then the file time. The export report says which |
| Unknown fields | Kept under `metadata.omp.fields` and restored on export |
| Origin | `metadata.omp.origin` and `.identifier`. A re-exported memory keeps its original origin |
| Re-import | Matches on origin plus identifier. An unchanged record writes nothing; a changed record updates the same node |
| Local edits | A node edited since import is never overwritten. The record is rejected, with a reason |
| Default author | ctx's fallback author `cli@contextnest.local` names nobody, so it is dropped. With no other author, `provenance` is left out |
| Agent and human on one revision | A history entry with a real `edited_by` and a `client.agent` gives two entries: the agent (`authored` or `edited`), then the human (`approved`) |
| Dangling references | Kept and marked `dangling: true`. An import never fails on one |
| Credential-like content | Pattern scan on export and import. The memory is omitted and reported by pattern name, never by value |
| Tags | `#` stripped on export. Normalized to ctx's pattern on import, reported as `transformed`; originals come back on export |
| `protocol_version` | `"0.6"` on export; `--no-protocol-version` leaves it out |
| Review gate | Imports never pass `--publish`. With `review: on`, ctx holds them for a person |

All field mapping is in one table, `FIELDS` in `src/omp_ctx/mapping.py`.

Each export writes `export-report.json`. Each import writes a report, by default to
`DIR/reports/`, listing every memory as `accepted`, `transformed`, `omitted` or `rejected`,
with an `action`: `created`, `updated`, `metadata_refreshed`, `unchanged`, `held` or `none`.
Reports stay outside the memory object.

## Limitations and what is not covered

- **No `forget`, `observe` or `decorate`.** The capability declaration says so.
- **Runtime requests store only `body`, `title` and `tags`.** Other 4.1 fields are reported in
  `receipt.ignored`, not stored.
- **`recall` sees only runtime memories** (UUID-identified nodes under `nodes/memories/`), not
  every node in a vault.
- **The stale check is atomic among omp-ctx writers only.** `ctx update` has no
  expected-version argument, and ctx's vault lock cannot be held across a `ctx` call (ctx takes
  it itself and it is not re-entrant). A non-omp-ctx writer can still race a revise.
- **One direct file write.** ctx has no command to set `metadata`, `derived_from` or `uid`, so
  the adapter writes those keys into the node file under ctx's vault write lock and then runs
  `ctx publish`. A new memory lands as two versions. The lock code mirrors the engine's
  `vault-lock.ts` and must track it; its stale-lock steal is claimed per lock generation, so
  two omp-ctx waiters cannot both steal, but a `ctx` process steals the engine's way.
- **ctx's checksum covers the body only.** It travels as `contextnest.node.body_checksum`, not
  as the draft's `checksum`.
- **The store origin is minted by the adapter** in `<vault>/.omp/origin`, since ctx has none.
- **The manifest is provisional.** The draft moved it to a separate proposal; `manifest.json`
  here is marked `"provisional": true`.
- **Audit profile** is met only for revisions that name a human.
- **Encrypted vaults are refused.** `ctx` has no flag for `metadata`, `derived_from` or `uid`,
  so the adapter writes those frontmatter keys into the node file itself, under `ctx`'s vault
  write lock, and then runs `ctx publish`. That direct write cannot work on ciphertext.
- Tested with `ctx` 3.7.1 and the official `mcp` Python SDK 1.30.0.

## Licensing

- This folder (`integrations/omp/`) is licensed under Apache-2.0. See [LICENSE](LICENSE). The
  rest of the ContextNest repository is AGPL-3.0.
- It calls the separately installed `ctx` CLI (`@promptowl/contextnest-cli`), which is licensed
  under AGPL-3.0.
- The adapter does not bundle or link `ctx` code. It runs `ctx` as a separate process
  (`subprocess`) and reads its output. The test image installs `ctx` from npm at build time.
