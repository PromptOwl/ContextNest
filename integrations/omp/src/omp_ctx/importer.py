# SPDX-License-Identifier: Apache-2.0
"""A directory of memory records -> ctx vault, with a per-memory import report (draft §8.4)."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import manifest
from .check import errors, load_records
from .ctxcli import Ctx, CtxError, RawNode
from .exporter import write_json
from .mapping import (
    ImportPlan, digest, native_tags, node_digest, origin_key, restorable, to_plan,
)
from .refs import Resolver
from .scan import scan

_UNSAFE = re.compile(r"[^\w./ -]+", re.UNICODE)
# Names Windows will not create, with or without an extension (CON, con.md, LPT1 ...).
_RESERVED = re.compile(r"(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?", re.I)


def local_id(plan: ImportPlan) -> str:
    """The node id a record would like. `path` carries the hierarchy (§3.2) when present."""
    if plan.path:
        wanted = plan.path
    else:
        key = hashlib.sha256(plan.origin.encode("utf-8")).hexdigest()[:8]
        wanted = f"omp/{key}/{plan.identifier}"
    parts = [_UNSAFE.sub("-", p).strip(" .") for p in wanted.replace("\\", "/").split("/")]
    parts = [p for p in parts if p and p != ".."] or ["memory"]
    parts[-1] = parts[-1].removesuffix(".md") or "memory"
    joined = "/".join(f"{p}-" if _RESERVED.fullmatch(p) else p for p in parts)
    return joined if joined.startswith(("nodes/", "sources/")) else f"nodes/{joined}"


def _suffixed(node_id: str, key: tuple[str, str]) -> str:
    """A different memory sits at that id. The suffix depends only on the key, so a retry
    lands on the same id instead of on a new `-2`."""
    return f"{node_id}-{hashlib.sha256(repr(key).encode('utf-8')).hexdigest()[:8]}"


@dataclass
class _Local:
    """What the vault holds, indexed for matching."""

    by_key: dict[tuple[str, str], str]
    ids: set[str]
    forgotten: set[str]
    titles: list[str]


def _index(ctx: Ctx) -> _Local:
    listed = ctx.list_nodes()
    forgotten = {n["id"] for n in ctx.list_nodes("forgotten")}
    by_key: dict[tuple[str, str], str] = {}
    for item in listed + [{"id": i} for i in forgotten]:
        meta = ctx.read(item["id"]).frontmatter.get("metadata")
        omp = meta.get("omp") if isinstance(meta, dict) else None
        if isinstance(omp, dict) and omp.get("origin") and omp.get("identifier"):
            by_key[(omp["origin"], omp["identifier"])] = item["id"]
    return _Local(by_key, {n["id"] for n in listed} | forgotten, forgotten, [n.get("title", "") for n in listed])


def _mark_dangling(plan: ImportPlan, resolver: Resolver) -> list[str]:
    """§8.5: hold every reference, mark what cannot be resolved here, never fail on it."""
    marked: list[str] = []
    for name, key in (("links", "target"), ("evidence", "ref")):
        items = plan.fields.get(name)
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict) or key not in item:
                continue
            if resolver.resolves(str(item[key])):
                item.pop("dangling", None)
            else:
                item["dangling"] = True
                marked.append(str(item[key]))
    marked.extend(ref for ref in plan.derived_from if not resolver.resolves(ref))
    return marked


def _omp_block(plan: ImportPlan, key: tuple[str, str], record_digest: str, node: RawNode) -> dict[str, Any]:
    block: dict[str, Any] = {
        "origin": key[0],
        "identifier": key[1],
        "record_digest": record_digest,
        "node_digest": node_digest(node.frontmatter.get("title"), native_tags(node.frontmatter), node.body),
        "fields": plan.fields,
    }
    if plan.synthesized:
        block["synthesized"] = plan.synthesized
    if node.body != plan.body:
        block["body_original"] = plan.body  # ctx normalized it: an empty body, a final newline
    return block


def _write_metadata(ctx: Ctx, node_id: str, plan: ImportPlan, key: tuple[str, str], record_digest: str) -> None:
    node = ctx.read(node_id)
    existing = node.frontmatter.get("metadata")
    metadata = dict(existing) if isinstance(existing, dict) else {}
    metadata.update(plan.extra_metadata)
    metadata["omp"] = _omp_block(plan, key, record_digest, node)
    updates: dict[str, Any] = {"metadata": metadata, **plan.extra_frontmatter}
    if plan.derived_from:
        updates["derived_from"] = plan.derived_from
    ctx.patch_frontmatter(node_id, updates)


def _create(ctx: Ctx, node_id: str, plan: ImportPlan, key: tuple[str, str], rd: str, gate: bool) -> str:
    ctx.add(node_id, node_type=plan.node_type, title=plan.title or plan.identifier, tags=plan.tags, body=plan.body)
    with ctx.undo_add_on_error(node_id):
        _write_metadata(ctx, node_id, plan, key, rd)
        if gate:
            return "held"  # a person approves it with `ctx review approve`
        ctx.publish(node_id, "omp-ctx import: metadata")
        return "created"


def _update(ctx: Ctx, node_id: str, plan: ImportPlan, key: tuple[str, str], rd: str, gate: bool) -> str:
    ctx.update(node_id, title=plan.title or plan.identifier, tags=plan.tags, body=plan.body)
    if gate:
        return "held"  # bookkeeping follows on the first import after the edit is approved
    _write_metadata(ctx, node_id, plan, key, rd)
    ctx.publish(node_id, "omp-ctx import: metadata")
    return "updated"


def _reconcile(
    ctx: Ctx, node_id: str, plan: ImportPlan, key: tuple[str, str], rd: str, gate: bool, home: bool
) -> tuple[str, str | None]:
    """A record matched a node. Returns (action, conflict reason)."""
    node = ctx.read(node_id)
    meta = node.frontmatter.get("metadata")
    omp = meta.get("omp", {}) if isinstance(meta, dict) else {}
    if omp.get("record_digest") == rd:
        return "unchanged", None
    current = node_digest(node.frontmatter.get("title"), native_tags(node.frontmatter), node.body)
    incoming = node_digest(plan.title, plan.tags, plan.body)
    same = current == incoming or current == node_digest(plan.title, plan.tags, plan.body + "\n")
    if home:
        # A record claiming this store as its origin is a claim (§8.7). It may confirm a node
        # that is already here. It never rewrites one: that is a person's call.
        return ("unchanged", None) if same else ("none", "home_record_differs")
    if same:
        _write_metadata(ctx, node_id, plan, key, rd)
        if not gate:
            ctx.publish(node_id, "omp-ctx import: metadata")
        return "metadata_refreshed", None
    if omp.get("node_digest") not in (None, current):
        return "none", "local_edits_conflict"  # never overwrite an edit made here
    if node_id in ctx.held():
        return "held", None
    return _update(ctx, node_id, plan, key, rd, gate), None


def import_directory(
    vault: Path,
    source: Path,
    *,
    origin: str | None = None,
    restore_native: bool = False,
    report_path: Path | None = None,
    ctx: Ctx | None = None,
) -> dict[str, Any]:
    ctx = ctx or Ctx(vault)
    warnings: list[str] = []
    manifest_origin = origin or manifest.read_origin(source)
    if not manifest_origin:
        manifest_origin = "unknown:" + hashlib.sha256(str(source.resolve()).encode()).hexdigest()[:16]
        warnings.append("no origin in a manifest or --origin: retries match only from this same directory")
    own_origin = manifest.store_origin(ctx.vault)
    gate = ctx.review_on()
    local = _index(ctx)
    loaded = load_records(source)

    prepared: list[tuple[str, Any, list[str], str | None]] = []
    batch_ids: list[str] = []
    seen: set[str] = set()
    for name, record in loaded:
        problems = errors(record)
        if not problems and record["identifier"] in seen:
            problems = ["identifier: duplicate in this import (§3.2)"]
        findings = [] if problems else scan(record)
        reason = "invalid_record" if problems else "credential_pattern" if findings else None
        detail = problems or [f"{f.pattern} in {f.field}" for f in findings]
        prepared.append((name, record, detail, reason))
        if not reason:
            seen.add(record["identifier"])
            batch_ids.append(str(record["identifier"]))
            if isinstance(record.get("path"), str):
                batch_ids.append(record["path"])
    resolver = Resolver(sorted(local.ids) + batch_ids, local.titles)

    entries: list[dict[str, Any]] = []
    for name, record, detail, reason in prepared:
        identifier = record.get("identifier") if isinstance(record, dict) else None
        entry: dict[str, Any] = {"source": name, "identifier": identifier}
        if reason == "invalid_record":
            entries.append({**entry, "status": "rejected", "reason": reason, "details": detail, "action": "none"})
            continue
        if reason:
            entries.append({**entry, "status": "omitted", "reason": reason, "details": detail, "action": "none"})
            continue

        key = origin_key(record, manifest_origin)
        rd = digest(record)
        plan = to_plan(record, key[0])
        plan.identifier = key[1]
        if restore_native:
            restorable(plan)
        dangling = _mark_dangling(plan, resolver)

        matched = local.by_key.get(key)
        home = matched is None and key[0] == own_origin and key[1] in local.ids
        if home:
            matched = key[1]  # a memory coming home: its identifier is the local id
        node_id = matched or local_id(plan)
        try:
            # §6.5: a forgotten memory stays forgotten, whichever way the record arrives
            if node_id in local.forgotten:
                entries.append({**entry, "local_id": node_id, "status": "rejected", "reason": "forgotten", "action": "none"})
                continue
            if matched:
                action, conflict = _reconcile(ctx, node_id, plan, key, rd, gate, home)
                if conflict:
                    entries.append({**entry, "local_id": node_id, "status": "rejected", "reason": conflict, "action": action})
                    continue
            else:
                if node_id in local.ids:
                    node_id = _suffixed(node_id, key)
                    plan.changes.append("local_id_suffixed")
                action = _create(ctx, node_id, plan, key, rd, gate)
                local.by_key[key] = node_id
                local.ids.add(node_id)
        except CtxError as e:
            entries.append({**entry, "local_id": node_id, "status": "rejected", "reason": "ctx_error", "details": [str(e)], "action": "none"})
            continue
        changes = plan.changes + [f"dangling:{ref}" for ref in dangling]
        entries.append({
            **entry, "local_id": node_id, "origin": key[0],
            "status": "transformed" if changes else "accepted", "changes": changes, "action": action,
        })

    now = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    report = {"origin": manifest_origin, "imported_at": now, "review_gate": gate, "warnings": warnings, "memories": entries}
    target = report_path or source / "reports" / f"import-{now.replace(':', '')}.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    write_json(target, report)
    report["report_path"] = str(target)
    return report
