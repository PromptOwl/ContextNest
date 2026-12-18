---
"@promptowl/contextnest-engine": patch
---

Pack `includes` and `excludes` entries accept a bare node id (`nodes/<id>` or `sources/<id>`), the same shorthand a selector accepts. Before, a bare id failed with `Invalid contextnest:// URI … URI must start with contextnest://`, so `pack:<id>` broke on every pack that `ctx init --starter` writes. Full `contextnest://` URIs work as before. Any other entry is still refused.
