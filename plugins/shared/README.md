# Context Nest

Context Nest gives your agent a shared, governed brain: versioned markdown notes that you or your team keep. The agent finds the notes a question needs, cites them, and saves what you ask it to remember.

Your notes can live online at [nest.promptowl.ai](https://nest.promptowl.ai), on your own computer, or both.

## Before you start

- **Online notes:** a nest.promptowl.ai account. A free account works.
- **Notes on this computer, and automatic checks of them:** Node 20 or later and the `ctx` command-line tool. Setup offers to install `ctx`.

## Install in Antigravity

```text
agy plugin install https://github.com/PromptOwl/ContextNest/tree/main/plugins/shared
```

Then connect your notes:

- **Online:** in the CLI, open `/plugin`, expand `contextnest` under **Installed**, and choose **Sign in**. In the app, sign in from the plugin's page. Approve in the browser.
- **On this computer:** ask the agent to "set up Context Nest". It asks one question and creates the folder.

For Gemini CLI, see [docs/gemini.md](docs/gemini.md). For other agents, see [docs](docs).

## Try it

- "What do our Context Nest notes say about this project?"
- "Remember this decision in Context Nest."
- "We changed the refund window to 30 days. Update our notes."

## What is included

| Part | What it does |
| --- | --- |
| MCP server `nest` | Reads and writes your online notes after you sign in. |
| Skill `contextnest-setup` | Connects your notes, online or on this computer. |
| Skill `contextnest-recall` | Finds notes on a topic and answers with citations. |
| Skill `contextnest-capture` | Saves what you ask to keep. |
| Skill `contextnest-curate` | Lands a correction in every note that has the old fact. |
| Skill `contextnest-structure` | Shows the folder and naming rules of a set of notes. |
| Rule `contextnest` | Tells the agent when to check your notes and how to cite them. |
| Hooks | Check the notes on this computer automatically. See the next section. |

## What runs on its own

The hooks use the Context Nest command-line tool, `ctx`. If `ctx` is not installed, they do nothing, and they never download it. The agent can still use your online notes through the MCP server. To add `ctx`, ask the agent to set up Context Nest, or run `npm install -g @promptowl/contextnest-cli`.

With `ctx` installed:

- **When a session starts:** they list the notes you have connected.
- **On each prompt:** they search the notes on this computer and give the matches to the agent.
- **After the agent updates a note with `ctx`:** they look for other notes, on this computer or in the same nest, that still have the old fact.
- **When the agent finishes:** they check if you asked to save or correct something. If you did, the agent handles it on your next prompt.

Change this in `~/.contextnest/plugin-settings.json`:

| Setting | Value | Result |
| --- | --- | --- |
| `retrieval_mode` | `off` | No search on each prompt. |
| `capture_mode` | `off` | No save check and no search after an update. |
| `search_scope` | `all` | The automatic searches include your online notes. |
| `vault` | the name of one set of notes | The search on each prompt uses only those notes, online or not. |

## What it sends

- **Your prompts:** the hooks do not send them to nest.promptowl.ai unless you set `search_scope` to `all` or choose online notes in `vault`.
- **Online notes:** when the agent uses them, its searches, reads and writes go to nest.promptowl.ai, after you sign in.
- **Notes on this computer:** Context Nest does not upload them unless you choose to put them online.
- **The agent:** notes that it reads become part of your conversation.

## Help

- Problems and questions: [GitHub issues](https://github.com/PromptOwl/ContextNest/issues) or support@promptowl.ai
- [Privacy policy](https://promptowl.ai/privacy-policy) and [terms of service](https://promptowl.ai/terms-of-service)
- License: AGPL-3.0
- To change this plugin, read [docs/development.md](docs/development.md).
