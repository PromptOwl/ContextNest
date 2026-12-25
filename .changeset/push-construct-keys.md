---
"@promptowl/contextnest-cli": patch
---

`ctx push` keeps an agent's or skill's construct keys on the hosted copy (PO-2043). For `agent` and `skill` documents it sends a `construct` block (`name`, `tools`, `allowed-tools`, `reads`, `writes`, `mode`, `drive`, `source`, `runs`), plus `schedule`, `model` and `description`. It reads them from the top of the frontmatter, where Claude Code keeps them, or from `metadata`. A value of the wrong shape is left out, and push says so. Put `source` under `metadata.construct`, because a top-level `source` is only valid on source nodes. Other document types send nothing new.

`ctx pull` keeps the same keys under `metadata` when the source nest returns them.

A push does not change documents that are already on the hosted nest, so it does not add the keys to an agent or skill you pushed before.
