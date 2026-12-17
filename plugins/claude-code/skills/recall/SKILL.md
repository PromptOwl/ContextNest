---
name: recall
description: Deeply retrieve Context Nest notes for a topic and answer with citations. Use when you need the full graph of related notes beyond a quick search.
---

Deeply retrieve context from the user's **Context Nest** notes for the topic in `$ARGUMENTS` and answer with citations. Use the tools of the `contextnest` MCP server this plugin declares.

## Steps

1. **Choose the nest.** Call `nest_index`. Pick the nest whose name fits `$ARGUMENTS`; if none clearly fits, work across all nests (leave `nest` out).
2. **Find seeds.** Call `context_search` with `$ARGUMENTS`. Note the ids and tags of the best hits.
3. **Load deeply.** Call `context_query` with a tag selector built from those tags (`#a | #b`, `+` to AND, `-` to exclude) and `hops: 3`. If results are thin, widen the selector or call `context_get` on individual hits.
4. **Answer.** Summarize what the notes say about `$ARGUMENTS`, citing each point as `nest:id`. End with a one-line list of the node ids used. If the notes have nothing on the topic, say so directly.

This is read-only. Do not create or change anything.
