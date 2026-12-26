---
"@promptowl/contextnest-engine": patch
"@promptowl/contextnest-mcp-server": patch
---

`context_search` no longer reads the whole vault and builds its index again on every call (PO-1985). The MCP server, and any host that holds on to one `NestStorage`, keeps the index in memory. On a vault of 5,000 long notes a repeat search takes about 0.1 s instead of about 8 s. Results, order and scores are the same.

- Each search first checks every note's file (inode, size, modified and changed time) and builds the index again when a note was added, edited, moved or deleted, by anyone. So the first search, and the first one after a change, take as long as before.
- On an encrypted vault nothing decrypted is kept between searches, so search there is as slow as before.
- `semantic`, `hybrid` and `rerank` searches, `context_query`, and `ctx search` (a new process each time) are not faster.
- The index stays in memory for as long as the server runs: about 230 MB for 5,000 notes with 44 MB of text. The notes' own text is not kept.
