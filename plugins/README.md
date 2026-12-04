# Context Nest agent plugins

Plugins that make coding agents **vault-aware** (auto-retrieve relevant context) and **self-maintaining** (auto-capture new knowledge), all by driving the existing [`ctx`](../packages/cli) CLI.

```text
plugins/
├── shared/        The single source of truth, and the plugin root for every agent
│                  except Claude Code: hook core, prompts, skills, rules, one small
│                  manifest or adapter for each agent.
└── claude-code/   Claude Code plugin (built). Skills + agents, no hooks. ← install this
```

## How the pieces fit

`plugins/shared/core/*.js` is pure (stdin/env in, hook-output JSON out, shelling to `ctx`) and imports no agent-specific API.

**One directory serves six agents.** Codex, Gemini/Antigravity, OpenCode, Grok Build, Muse Code and Zed all read `plugins/shared/` in place. Each agent has only a manifest, a hook map or an install step that points at the same `core/`, `skills/` and `rules/`. There is no copy for an agent, so there is nothing to keep in sync. To add an agent, add its manifest or adapter to `plugins/shared/`. Do not add a directory.

**Claude Code keeps its own directory.** It runs capture and curation as background agents, not as skills, and it loads every skill in its plugin root. It ships no hooks, because the Claude plugin directory accepts command hooks only from Verified organizations: the `check-notes` and `keep-notes` skills stand in for automatic retrieval and capture, so it needs no copy of the core. An installed Claude plugin cannot read files outside its own directory, so `plugins/claude-code/` holds a vendored copy of each agent prompt:

```bash
pnpm plugins:sync     # fill agent/skill prompt bodies from shared/prompts
pnpm plugins:check    # CI guard — fails if a vendored copy drifts from shared/
```

Edit `plugins/shared/prompts/`, never the `BEGIN SHARED` regions in `plugins/claude-code/`.

**Two Claude Code editions, one source.** `pnpm plugins:editions` builds `dist/plugin-editions/directory/` (hookless, the tree above as it is) and `dist/plugin-editions/full/` (adds the hooks, `core/` from `shared/core/`, the settings and `/contextnest:config` from `editions/claude-code-full/`). `pnpm plugins:editions:check` validates both without writing.

The sync also fills the skill bodies in `shared/skills/*` from `shared/prompts/*`, because the Claude Code agents use the same prompts. Hook messages name the Claude Code agents; `shared/rules/contextnest.md` maps each one to the matching skill.

## Integration surface per agent

| Agent | Surface | Reads | Status |
| --- | --- | --- | --- |
| Claude Code | `ctx` CLI via skills + background agents (no hooks) | `claude-code/` | **Built** |
| Codex | `ctx` CLI via lifecycle hooks (Claude-compatible) + skills + rules | `shared/.codex-plugin/plugin.json` | **Built** |
| Gemini CLI & Antigravity | `ctx` CLI via lifecycle hooks + skills + rules | `shared/plugin.json`, `shared/hooks.json` | **Built** |
| OpenCode | `ctx` CLI via in-process plugin hooks (OpenCode 1 and 2) + skills + rules | `shared/package.json` → `opencode/index.js` | **Built** |
| Grok Build | `ctx` CLI via rules + skills (hook output is ignored) | `shared/skills/plugin.json` | **Built** |
| Muse Code | `ctx` CLI via rules + skills (no hooks) | `shared/skills/`, installed by command | **Built** |
| Zed | `ctx` CLI via rules + skills (no hooks) | `shared/skills/`, copied by the user | **Built** |

See [`claude-code/README.md`](claude-code/README.md) and [`shared/docs/`](shared/docs) for the install steps of each agent.
