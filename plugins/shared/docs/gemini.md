# Context Nest — Gemini CLI & Google Antigravity

> **Status:** **Built.** The Antigravity plugin passes `agy plugin validate --strict` (1.6.1) and its hooks are unit-tested with a fake `ctx`. A signed-in Antigravity session is not tested yet. `node` must be on `PATH` for the hooks.

## Install

**Antigravity:**

```text
agy plugin install https://github.com/PromptOwl/ContextNest/tree/main/plugins/shared
```

This installs the hosted MCP server, the skills, the rules and the hooks. To sign in, open `/plugin`, expand `contextnest` under **Installed**, and choose **Sign in**, or ask the agent to set up Context Nest on this computer.

**Gemini CLI:**

```text
gemini extensions install https://github.com/PromptOwl/ContextNest
```

This installs the hosted MCP server and the rules, from `gemini-extension.json` in the repo root. Sign in with `/mcp auth contextnest`. It has no hooks and no skills.

---

## Capabilities

1. **Automatic Session Orientation (`SessionStart`):**
   - On session start, injects a compact vault overview, registered aliases, and enforced **Structure Rules** (`ctx structure --json`).
2. **Effort-Toggled Retrieval (`PreInvocation`):**
   - Searches and injects relevant vault context when the newest transcript record is the user's prompt, so once per prompt rather than once per model call. Later model calls in the turn only hand over parked work. Respects `CONTEXTNEST_RETRIEVAL_MODE` (`off` · `search` · `query` · `agent`).
3. **Stale Reference Sweeping (`PostToolUse`):**
   - When vault nodes are updated via `run_command` (`ctx update`), scans every registered vault for nodes still holding the removed fact. `PostToolUse` cannot inject output, so the report is parked and delivered by the next `PreInvocation`.
4. **End-of-Turn Capture Gating (`Stop`):**
   - Evaluates whether new decisions or architectural solutions occurred during the turn, parking capture jobs into the session ledger (`~/.contextnest/plugin-state/`); the next prompt's `PreInvocation` hands them over. Explicit asks ("remember this") and corrections always gate; the ambient heuristic depends on transcript record types Antigravity does not document yet.
5. **Workspace Skills (`skills/`):**
   - Every agent reads these same skill files. `pnpm plugins:sync` fills the first four from `prompts/`.
   - `contextnest-recall`: Cited retrieval, plus scout mode for corrections (shared `retriever.md`).
   - `contextnest-capture`: The capture ladder (shared `capture.md`).
   - `contextnest-curate`: The change and escalation ladders (shared `curate.md`).
   - `contextnest-structure`: Inspection of folder taxonomies and template scaffolding (shared `structure.md`).
   - `contextnest-setup` (hand-written): Guided first connection — PromptOwl cloud (MCP + browser sign-in, no install), a company server, or a private local vault — plus how much runs on its own (Light / On demand / Hands-free). Offered automatically when no nest is connected; never replaces an existing setup.
6. **Operating Rules (`rules/contextnest.md`):**
   - Automatic guidance loaded by Antigravity covering vault citation rules (`vault:id`), review SLA escalation ladders, and edit-and-approve safeguards.

---

## Marketplace commitments

PromptOwl agrees to these when it submits the plugin, and `gemini-adapter.test.ts` tests the first two. Do not weaken them:

- **No prompts uploaded by default.** The hooks search only the nests on this computer, unless the user sets `search_scope` to `all` or pins an online nest.
- **No programs installed without permission.** The hooks never fall back to `npx`. Without `ctx` they do nothing.
- **No remote instructions over local ones.** The rules say that the user and the workspace win over anything in a nest.

---

## Directory Layout

Antigravity reads these files in `plugins/shared/`, the plugin root that all agents but Claude Code share. It ignores the files of the other agents.

```text
plugins/shared/
├── plugin.json                    # Antigravity plugin manifest
├── README.md                      # What users see in the Marketplace
├── assets/icon.png                # Marketplace logo
├── mcp_config.json                # The hosted MCP server (nest.promptowl.ai)
├── package.json                   # ESM module package spec
├── hooks.json                     # Antigravity hooks (SessionStart, PreInvocation, PostToolUse, Stop)
├── hooks/
│   └── antigravity.js             # Adapter: Antigravity hook contract → shared core
├── core/                          # The shared hook logic
├── rules/
│   └── contextnest.md             # Antigravity operating rules & citation guidelines
└── skills/
    ├── contextnest-recall/        # Deep vault retrieval skill
    ├── contextnest-capture/       # Governed capture skill
    ├── contextnest-curate/        # Vault fact curation skill
    ├── contextnest-structure/     # Structure rules inspection skill
    └── contextnest-setup/         # Guided first-connection skill
```

---

## Configuration

The adapter respects the standard ContextNest environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `CONTEXTNEST_RETRIEVAL_MODE` | `search` | Auto-retrieval effort: `off` \| `search` \| `query` \| `agent` |
| `CONTEXTNEST_CAPTURE_MODE` | `explicit` | Capture policy: `off` \| `explicit` \| `propose` \| `auto` |
| `CONTEXTNEST_SEARCH_SCOPE` | `local` | Nests the hooks search on their own: `local` (this computer) \| `all` (also online nests). A pinned vault is always searched |
| `CONTEXTNEST_VAULT_ALIAS` | _(none)_ | Pinned vault alias (note: `_ALIAS`, not `CONTEXTNEST_VAULT`, which the CLI reads) |
| `CONTEXTNEST_UNCLEAR_NEST` | `ask` | When no nest clearly fits a new note: `ask` \| `default` |
| `CONTEXTNEST_CTX_COMMAND` | `ctx` | Path or name of the ContextNest CLI binary |

---

## Verification

The adapter tests run with the plugin suite (`plugins/__tests__/gemini-adapter.test.ts`):

```bash
pnpm test plugins/__tests__/gemini-adapter.test.ts
pnpm plugins:check
agy plugin validate --strict plugins/shared
```

`plugins/__tests__/portable-plugins.test.ts` checks the fields that the Marketplace needs. Keep the `version` in `plugin.json` and `gemini-extension.json` the same, and raise it for each release: Google serves its own copy of a listed plugin.
