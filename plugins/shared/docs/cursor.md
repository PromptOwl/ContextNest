# Context Nest — Cursor

> **Status:** **Built, no hooks.** The plugin has the hosted MCP server, five skills and one rule. It is not in the Cursor Marketplace yet, so install it from a checkout.

Gives [Cursor](https://cursor.com/docs/plugins) the Context Nest operating rules, the skills and your online notes. The agent reads and writes online notes through the MCP server. It reaches notes on this computer through the [`ctx`](../../../packages/cli) CLI.

## Before you start

- **Online notes:** a nest.promptowl.ai account. A free account works.
- **Notes on this computer:** Node 20 or later and the `ctx` CLI. The `contextnest-setup` skill offers to install it.

## Install

1. Copy `plugins/shared/` to `~/.cursor/plugins/local/contextnest`. Do not use a symlink or a junction: Cursor rejects a link that points outside `~/.cursor/plugins/local`, and shows no error. Run these commands from the root of this repository. To update the plugin, run them again.

   macOS and Linux:
   ```bash
   mkdir -p ~/.cursor/plugins/local
   rm -rf ~/.cursor/plugins/local/contextnest
   cp -R plugins/shared ~/.cursor/plugins/local/contextnest
   ```
   Windows (PowerShell):
   ```powershell
   $dest = "$HOME\.cursor\plugins\local\contextnest"
   New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
   if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
   Copy-Item -Recurse plugins\shared $dest
   ```
2. In Cursor, run **Developer: Reload Window** from the Command Palette.
3. Open **Customize**. Expected result: the `contextnest` plugin shows one MCP server, five skills and one rule. If Cursor also imports the Context Nest plugin for Claude Code, a second **Context Nest** shows with an **Imported** badge. That is a different plugin.
4. Sign in to the `contextnest` MCP server and approve in the browser. Skip this step if you use only notes on this computer.
5. Ask "What do our Context Nest notes say about this project?". Expected result: the answer cites your notes, or says that it found none.

To use notes on this computer, ask the agent to "set up Context Nest".

## What Cursor reads

| File | Source |
| --- | --- |
| `.cursor-plugin/plugin.json` | The plugin manifest |
| `mcp.json` | The hosted MCP server, `https://nest.promptowl.ai/mcp` |
| `rules/contextnest.mdc` | The operating rules, always on. Cursor needs its own frontmatter, so this file is separate from `rules/contextnest.md`. When you change one, change the other. The manifest lists it in an array, because Cursor reads a plain string as a directory. |
| `skills/contextnest-recall` | `prompts/retriever.md` (digest mode and scout mode) |
| `skills/contextnest-capture` | `prompts/capture.md` |
| `skills/contextnest-curate` | `prompts/curate.md` |
| `skills/contextnest-structure` | `prompts/structure.md` |
| `skills/contextnest-setup` | Written by hand |

Every agent reads the same skill files in `plugins/shared/`. `pnpm plugins:sync` fills the first four skill bodies from `prompts/`. Edit the prompt, not the skill. The marketplace entry is `.cursor-plugin/marketplace.json` at the repository root.

Do not move these files to a `plugins/cursor/` directory. A Cursor manifest cannot use `..` in a path, so that directory would need its own copy of the skills.

## Not included

- Auto-retrieval on each prompt, the capture gate and the correction sweep. Cursor has plugin hooks, but the shared hook core is not wired in. The Codex adapter (`plugins/shared/hooks/codex.js`) is the model to copy.
