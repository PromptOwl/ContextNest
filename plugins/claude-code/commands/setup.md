---
description: Connect Claude to your Context Nest notes at nest.promptowl.ai. Safe to re-run; it never replaces anything.
argument-hint: ""
---

# Set up Context Nest

Connect Claude to the user's notes through the `contextnest` MCP server this plugin declares (https://nest.promptowl.ai/mcp). Keep it short: at most one question.

## Step 1 — is it already connected?

Call `nest_index`.

- **It lists nests.** Say "Claude is connected to your notes at nest.promptowl.ai" and name the nests in one line each. Go to Step 3.
- **It lists no nests.** The account is connected but empty. Tell the user to create a first nest at https://nest.promptowl.ai, then go to Step 3.
- **The tool is missing or asks for sign-in.** Go to Step 2.

## Step 2 — sign in

Tell the user, in three short lines:

1. Run `/mcp`, choose **plugin:contextnest:contextnest**, then **Authenticate**.
2. Sign in at nest.promptowl.ai in the browser that opens (a free account works) and approve access.
3. Come back and say "done".

When they say done, call `nest_index` again and continue from Step 1. If it still fails, say what it returned and suggest restarting Claude Code before trying `/mcp` again.

## Step 3 — close in three lines

1. Where the notes are (the nests you found).
2. What Claude now does: checks the notes when a question needs them, and saves when you say "remember…" or correct it.
3. How to look deeper: `/contextnest:recall <topic>`.

Then add one line: "For notes on this computer and faster searches, you can also install the Context Nest CLI: see the plugin README." Don't install anything yourself.

Never create a test note unasked.
