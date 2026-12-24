# Context Nest for Claude Code

Context Nest is a context layer for Claude Code. It gives Claude a shared, governed brain: versioned markdown notes your team keeps at [nest.promptowl.ai](https://nest.promptowl.ai), which Claude checks when a question needs them and updates when you correct something.

```text
/plugin install contextnest --marketplace promptowl/contextnest
/contextnest:setup
```

Setup signs you in to nest.promptowl.ai (a free account works). The Context Nest CLI, core engine, and MCP server are open source under AGPL-3.0 (specification: Apache-2.0); Community Edition and the hosted platform at nest.promptowl.ai are separately licensed. More at [promptowl.ai/contextnest](https://promptowl.ai/contextnest).

## What it does

- **Checks your notes:** when a question depends on your own project, team or past decisions, the `check-notes` skill has Claude search your notes and cite what it used. You can also just say "check my notes".
- **Keeps them current:** say "remember…" or correct something, and the `keep-notes` skill hands it to an agent. Nothing is saved unless you ask.
- **Consistent corrections:** when you change something your notes record, the curator agent finds every note carrying the old fact, so the change lands everywhere, not in the first one found.
- **Deep recall:** `/contextnest:recall <topic>` follows the links between notes for a fuller answer.

## How it connects

The plugin declares one remote MCP server, `contextnest`, at `https://nest.promptowl.ai/mcp`. You sign in once with OAuth: run `/mcp`, choose **plugin:contextnest:contextnest**, then **Authenticate**. `/contextnest:setup` walks you through it.

The skills and agents use these tools from that server:

| Tool | What Claude uses it for |
| --- | --- |
| `nest_index` | List the nests you can read |
| `context_search` | Search notes by keyword |
| `context_get` | Read one note |
| `context_query` | Load a note and its linked notes by tag selector |
| `context_list` | Browse a nest, including drafts |
| `context_versions` | See a note's versions before a correction |
| `context_create` | Save a new note, only when you ask |
| `context_update` | Change a note, only when you ask or correct something |

## For a better experience: the Context Nest CLI

The plugin works on its own. For notes kept on this computer, faster searches, and setup from a terminal, also install the Context Nest CLI (Node 20 or later):

```text
npm install -g @promptowl/contextnest-cli
```

The CLI is a command-line tool, not an MCP server, and this plugin needs no other server. When it is installed, Claude can search your local notes as well when you ask about them. There's more at [promptowl.ai/contextnest](https://promptowl.ai/contextnest).

## What runs on its own

Nothing. The plugin has no hooks. Claude decides when to use your notes, so it can miss a time they would have helped; say "check my notes" when you want it to look. Claude saves only when you ask it to remember something or state a correction.

## What it sends

- **To nest.promptowl.ai:** search words, and the reads and writes for your nests, through the MCP server above, after you sign in.
- **Credentials:** handled by Claude Code's MCP sign-in. The plugin never reads or sends a credential itself.
- **Into your conversation:** notes Claude reads are added to your Claude Code conversation, like anything else you show Claude.

Whether a write publishes right away or waits for review is set by each nest's owners. Claude never approves its own writes.

## Components

| Type | Name | Role |
| --- | --- | --- |
| MCP server | `contextnest` | nest.promptowl.ai, signed in with OAuth |
| Skill | `check-notes` | Claude checks your notes when a question needs them |
| Skill | `keep-notes` | Saves what you ask to remember and routes corrections |
| Skill | `/contextnest:recall <topic>` | Manual deep retrieval |
| Agent | `contextnest-retriever` | Read-only digest, or an occurrence map before a correction |
| Agent | `contextnest-capture` | Walks the capture ladder and writes the minimum |
| Agent | `contextnest-curator` | Lands a correction in every note that carries the old fact |
| Command | `/contextnest:capture` | Capture on purpose |
| Command | `/contextnest:setup` | Sign in and check the connection |
