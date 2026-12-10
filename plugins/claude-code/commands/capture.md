---
description: Capture something from this session into your Context Nest notes on purpose.
argument-hint: "[what to capture]"
---

# Capture to Context Nest

The user is asking for a write right now, so that is the decision point.

Requested: `$ARGUMENTS`

1. Invoke the `contextnest-capture` agent.
2. Tell it this is an **explicit, user-initiated capture**, so it should write rather than propose; the user gave consent by running this command.
3. Scope it: if `$ARGUMENTS` names something specific, capture that and nothing else. If it is empty, let the agent review the recent exchange and apply its capture ladder.
4. The ladder still applies: if the material is already in the notes, the agent extends the existing node instead of creating a duplicate.
5. Relay what was written, one line per node.

If the user is correcting something already in the notes rather than adding something new, use the `contextnest-curator` agent instead. It sweeps for every node carrying the stale fact.

If the contextnest tools are missing or ask for sign-in, offer `/contextnest:setup` first.
