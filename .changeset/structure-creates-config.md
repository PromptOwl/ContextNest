---
"@promptowl/contextnest-engine": minor
---

`setStructure` takes an optional third argument, `{ name }`. A host that knows a folder is a nest passes the nest name: when the folder has no `.context/config.yaml` (an older or imported nest), `setStructure` first writes a minimal config (`version: 1` and that name), then saves the rules. Older and imported nests can now save structure rules without a host workaround. Without a name, a missing config is still refused, so an arbitrary folder never becomes a vault. A folder that does not exist is refused either way, and nothing is created for it.
