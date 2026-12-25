---
"@promptowl/contextnest-engine": patch
"@promptowl/contextnest-cli": patch
"@promptowl/contextnest-mcp-server": patch
---

`ctx move` and `context_move` keep the destination folder name as you type it, as `ctx add` does. Before, `ctx move <doc> "team notes"` moved the document to `team-notes`, so you could not move a document into an existing folder whose name has spaces or capitals. A folder path that contains `..` is now refused.
