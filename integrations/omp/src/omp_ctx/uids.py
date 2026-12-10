# SPDX-License-Identifier: Apache-2.0
"""Stable identifiers for ctx nodes, at the adapter layer.

ctx 3.6 has no stable id: a node's id is its path, and `ctx move` changes it, so an export
after a move looks like a new memory. Until ctx mints one itself, this opt-in command writes a
`uid` (a lowercase UUID, the canonical form #30 recommends) into each local node that has
none. The exporter already prefers `uid` over the path. Imported nodes are skipped: their
identifier belongs to their origin (v0.6 proposal I-8).
"""

from __future__ import annotations

import uuid
from pathlib import Path

from .ctxcli import Ctx


def assign_uids(vault: Path, *, dry_run: bool = False, ctx: Ctx | None = None) -> list[dict[str, str]]:
    ctx = ctx or Ctx(vault)
    assigned: list[dict[str, str]] = []
    for item in ctx.list_nodes():
        node = ctx.read(item["id"])
        meta = node.frontmatter.get("metadata")
        imported = isinstance(meta, dict) and isinstance(meta.get("omp"), dict) and meta["omp"].get("identifier")
        if node.frontmatter.get("uid") or imported:
            continue
        uid = str(uuid.uuid4())
        assigned.append({"node": node.id, "uid": uid})
        if not dry_run:
            ctx.patch_frontmatter(node.id, {"uid": uid})
            if item.get("status") == "published":
                ctx.publish(node.id, "omp-ctx: assign a stable uid")
    return assigned
