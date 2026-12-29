# SPDX-License-Identifier: Apache-2.0
"""ctx vault -> a directory of memory records."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import manifest
from .check import errors
from .ctxcli import Ctx, RawNode
from .mapping import ExportNode, to_record
from .refs import Resolver
from .scan import scan


class ExportError(RuntimeError):
    pass


def record_filename(identifier: str) -> str:
    return hashlib.sha256(identifier.encode("utf-8")).hexdigest()[:16] + ".json"


def write_json(path: Path, value: Any) -> None:
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


@dataclass
class ExportResult:
    report: dict[str, Any]
    records: list[dict[str, Any]]


def export_vault(
    vault: Path,
    out: Path,
    *,
    origin: str | None = None,
    statuses: tuple[str, ...] = ("published",),
    protocol_version: bool = True,
    force: bool = False,
    ctx: Ctx | None = None,
) -> ExportResult:
    ctx = ctx or Ctx(vault)
    memories = out / "memories"
    if memories.is_dir() and any(memories.iterdir()):
        if not force:
            raise ExportError(f"{memories} is not empty; pass --force to replace it")
        for stale in memories.glob("*.json"):
            stale.unlink()
    memories.mkdir(parents=True, exist_ok=True)

    listed = ctx.list_nodes()
    wanted = [n for n in listed if n.get("status") in statuses]
    entries: list[dict[str, Any]] = []
    candidates: list[RawNode] = []

    # §8.6 first, so that a reference to an omitted memory reads as dangling like any other.
    for item in wanted:
        node = ctx.read(item["id"])
        findings = scan({"frontmatter": node.frontmatter, "body": node.body})
        if findings:
            entries.append({
                "node": node.id, "status": "omitted", "reason": "credential_pattern",
                "findings": [{"pattern": f.pattern, "field": f.field} for f in findings],
            })
        else:
            candidates.append(node)

    known = [n.id for n in candidates]
    for n in candidates:  # a link in an imported memory names its origin identifier
        meta = n.frontmatter.get("metadata")
        omp = meta.get("omp") if isinstance(meta, dict) else None
        if isinstance(omp, dict) and omp.get("identifier"):
            known.append(str(omp["identifier"]))
    resolver = Resolver(known, [n.frontmatter.get("title", "") for n in candidates])
    records: list[dict[str, Any]] = []
    seen: dict[str, str] = {}
    for raw in candidates:
        node = ExportNode(
            id=raw.id, frontmatter=raw.frontmatter, body=raw.body, history=ctx.history(raw.id),
            file_time=ctx.file_time(raw.id), resolver=resolver, protocol_version=protocol_version,
        )
        record = to_record(node)
        if record["identifier"] in seen:  # two origins can share an identifier in one store
            node.changes.append(f"identifier_collision_used_node_id:{record['identifier']}")
            record["identifier"] = raw.id
        seen[record["identifier"]] = raw.id
        problems = errors(record)
        if problems:
            entries.append({"node": raw.id, "status": "omitted", "reason": "invalid_record", "errors": problems})
            continue
        records.append(record)
        entries.append({
            "node": raw.id, "identifier": record["identifier"],
            "status": "transformed" if node.changes else "accepted", "changes": node.changes,
        })
        write_json(memories / record_filename(record["identifier"]), record)

    now = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    selection = "snapshot" if len(wanted) == len(listed) else "selection"
    media_types = sorted({r["media_type"] for r in records})
    origin = origin or manifest.store_origin(ctx.vault)
    write_json(out / "manifest.json", manifest.build(origin, now, media_types, selection))
    report = {"origin": origin, "exported_at": now, "memories": entries}
    write_json(out / "export-report.json", report)
    return ExportResult(report, records)
