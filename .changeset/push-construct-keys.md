---
"@promptowl/contextnest-cli": patch
---

`ctx push` keeps an agent's or skill's construct keys on the hosted copy (PO-2043). For `agent` and `skill` documents it sends a `construct` block (`name`, `tools`, `allowed-tools`, `reads`, `writes`, `mode`, `drive`, `source`, `runs`), plus `schedule`, `model` and `description`. It reads them from the top of the frontmatter, where Claude Code keeps them, or from `metadata`. Other document types send nothing new.
