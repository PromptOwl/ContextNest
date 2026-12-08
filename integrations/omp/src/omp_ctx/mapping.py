# SPDX-License-Identifier: Apache-2.0
"""The field table: every mapping between a Context Nest node and an OMP memory record.

This file implements the memory object of OMP editors' draft v0.6. `FIELDS` is the one place
that says how a field travels, in both directions. If the draft renames, moves or retiers a
field, change the rows here and
nothing else. The exporter and importer only walk this table.

Where a value lives on a node:

    native frontmatter        title, tags, derived_from, ...
    metadata.omp              the bookkeeping for an imported memory:
        origin, identifier    the origin-to-local mapping (§8.2)
        record_digest         the record as received, for idempotent re-import (§8.4)
        node_digest           the node as written, to spot local edits afterwards
        fields                every OMP or unknown field with no native home (§3.2)
        synthesized           fields ctx forced us to fill in that the record did not have
        body_original         the exact body, when ctx normalized what it stored
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Any, Callable

from . import PROTOCOL_VERSION
from .refs import Resolver, inline_targets

DEFAULT_AUTHOR = "cli@contextnest.local"  # ctx's fallback author: not evidence of anyone
OWN_AGENT = "omp-ctx"
MARKDOWN = "text/markdown"
# Extension fields carry a dot prefix naming the system (v0.6 proposal I-21). Records written
# by earlier versions of this adapter used `x_contextnest`; it is still read on import.
EXTENSION = "contextnest.node"
LEGACY_EXTENSION = "x_contextnest"
COMPARATOR = "integer"  # declared once per export in the manifest (v0.6 proposal I-4)

# Frontmatter ctx owns or this adapter maps. Anything else on a node is carried in the
# extension field, and a foreign record may never set one of these through that field.
RESERVED_FRONTMATTER = frozenset(
    {"title", "type", "tags", "status", "created_at", "updated_at", "version",
     "checksum", "metadata", "derived_from", "uid", "author"}
)
# Node types that change what an agent does with a node. Never restored from a record.
EXECUTABLE_TYPES = frozenset({"skill", "tool", "agent", "prompt", "persona", "view", "source"})
TAG_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_:-]*$")

ABSENT: Any = object()


def canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)


def digest(value: Any) -> str:
    return "sha256:" + hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def node_digest(title: Any, tags: list[str], body: str) -> str:
    return digest([title, sorted(tags), body])


def native_tags(frontmatter: dict[str, Any]) -> list[str]:
    return [str(t).lstrip("#") for t in frontmatter.get("tags") or []]


def iso(value: Any) -> str | None:
    """YAML may hand back a datetime for an unquoted timestamp. The draft wants ISO 8601."""
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat().replace("+00:00", "Z")
    if isinstance(value, date):
        return f"{value.isoformat()}T00:00:00Z"
    return str(value)


def evidence_entry(ref: str, relation: str, *, dangling: bool = False, **extra: Any) -> dict[str, Any]:
    """One `evidence` entry (§4.4), in the shape Appendix A shows. Shared with other tools."""
    entry: dict[str, Any] = {"ref": ref, "relation": relation, **extra}
    if dangling:
        entry["dangling"] = True
    return entry


# --------------------------------------------------------------------- export side
@dataclass
class ExportNode:
    """A node as ctx reports it, and what an export needs to know around it."""

    id: str
    frontmatter: dict[str, Any]
    body: str
    history: list[dict[str, Any]]
    file_time: str | None
    resolver: Resolver
    protocol_version: bool = True
    changes: list[str] = field(default_factory=list)

    @property
    def omp(self) -> dict[str, Any]:
        meta = self.frontmatter.get("metadata")
        omp = meta.get("omp") if isinstance(meta, dict) else None
        return omp if isinstance(omp, dict) else {}

    @property
    def fields(self) -> dict[str, Any]:
        fields = self.omp.get("fields")
        return fields if isinstance(fields, dict) else {}

    @property
    def unedited(self) -> bool:
        """True when this node still is what an import wrote: nobody has edited it since."""
        wrote = self.omp.get("node_digest")
        raw_tags = native_tags(self.frontmatter)
        return bool(wrote) and wrote == node_digest(self.frontmatter.get("title"), raw_tags, self.body)

    def synthesized(self, name: str) -> bool:
        return self.unedited and name in (self.omp.get("synthesized") or [])

    def carried(self, name: str, *, only_if_unedited: bool = False) -> Any:
        if only_if_unedited and not self.unedited:
            return ABSENT
        return self.fields.get(name, ABSENT)


# --------------------------------------------------------------------- import side
@dataclass
class ImportPlan:
    """What one record becomes on a node."""

    origin: str
    identifier: str = ""
    title: str | None = None
    tags: list[str] = field(default_factory=list)
    body: str = ""
    path: str | None = None
    node_type: str = "document"
    derived_from: list[str] = field(default_factory=list)
    extra_frontmatter: dict[str, Any] = field(default_factory=dict)
    extra_metadata: dict[str, Any] = field(default_factory=dict)
    fields: dict[str, Any] = field(default_factory=dict)
    synthesized: list[str] = field(default_factory=list)
    changes: list[str] = field(default_factory=list)


def normalize_tag(tag: str) -> str:
    """Bring a tag inside ctx's pattern: starts with a letter; letters, digits, _ : -."""
    tag = tag.strip().lstrip("#")
    tag = re.sub(r"[^A-Za-z0-9_:-]+", "-", tag).strip("-")
    if not tag:
        return "tag"
    return tag if tag[0].isalpha() else f"t-{tag}"


# --------------------------------------------------------------------- row functions
def _identifier_out(n: ExportNode) -> Any:
    uid = n.frontmatter.get("uid")
    if uid:
        return str(uid)
    carried = n.omp.get("identifier")
    if carried:
        return str(carried)
    n.changes.append("identifier_is_path")  # item 1: ctx has no stable id, `move` changes this
    if unicodedata.normalize("NFC", n.id) != n.id:
        n.changes.append("identifier_not_nfc")  # emitted as-is: same code points every export (#30)
    return n.id


def _identifier_in(value: Any, p: ImportPlan) -> None:
    p.identifier = value


def _path_out(n: ExportNode) -> Any:
    carried = n.carried("path", only_if_unedited=True)
    return f"{n.id}.md" if carried is ABSENT else carried


def _path_in(value: Any, p: ImportPlan) -> None:
    p.path = value
    p.fields["path"] = value


def _title_out(n: ExportNode) -> Any:
    if n.synthesized("title"):
        return ABSENT
    return n.frontmatter.get("title", ABSENT)


def _title_in(value: Any, p: ImportPlan) -> None:
    p.title = value


def _tags_out(n: ExportNode) -> Any:
    carried = n.carried("tags", only_if_unedited=True)
    if carried is not ABSENT:
        return carried
    raw = n.frontmatter.get("tags")
    if not raw:
        return ABSENT
    tags = native_tags(n.frontmatter)
    if any(str(t).startswith("#") for t in raw):
        n.changes.append("tags_hash_stripped")
    return tags


def _tags_in(value: Any, p: ImportPlan) -> None:
    normalized = list(dict.fromkeys(normalize_tag(t) for t in value))
    p.tags = normalized
    if normalized != value:
        p.fields["tags"] = value  # keep what the origin said; the node holds the ctx form
        p.changes.append("tags_normalized")


def _media_type_out(n: ExportNode) -> Any:
    carried = n.carried("media_type")
    return MARKDOWN if carried is ABSENT else carried


def _media_type_in(value: Any, p: ImportPlan) -> None:
    if value != MARKDOWN:
        p.fields["media_type"] = value
        p.changes.append("media_type_kept_in_metadata")


def _created_at_out(n: ExportNode) -> Any:
    carried = n.carried("created_at")
    if carried is not ABSENT:
        return carried
    value = iso(n.frontmatter.get("created_at"))
    if value:
        return value
    if n.history and n.history[0].get("edited_at"):
        n.changes.append("created_at_from_history")
        return iso(n.history[0]["edited_at"])
    n.changes.append("created_at_from_file_time")
    return n.file_time


def _updated_at_out(n: ExportNode) -> Any:
    if n.omp and n.unedited:
        return n.carried("updated_at")  # this node's own time is only the import's time
    return iso(n.frontmatter.get("updated_at")) or ABSENT


def _version_out(n: ExportNode) -> Any:
    if n.omp and n.unedited:
        return n.carried("version")
    version = n.frontmatter.get("version")
    # A scalar; the comparator is declared once in the manifest (v0.6 proposal I-4), and the
    # scalar also passes the base text, which leaves the shape open.
    return version if isinstance(version, int) and not isinstance(version, bool) else ABSENT


def _local_contributors(n: ExportNode) -> list[dict[str, Any]]:
    """History says who published each revision. ctx's default author says nothing.

    A revision with both an agent and a human gives two entries (OMP v0.2 §4.1-4.3):
    the agent wrote it, and the human approved it and is the accountable human.
    """
    entries: list[dict[str, Any]] = []
    author = n.frontmatter.get("author")
    if author and author != DEFAULT_AUTHOR:
        entries.append({"id": str(author), "kind": "human", "contribution": "authored"})
    for i, rev in enumerate(n.history):
        client = rev.get("client") if isinstance(rev.get("client"), dict) else {}
        agent = client.get("agent")
        if agent == OWN_AGENT:
            continue
        contribution = "authored" if i == 0 else "edited"
        by = rev.get("edited_by")
        human = str(by) if by and by != DEFAULT_AUTHOR else None
        revision: list[dict[str, Any]] = []
        if agent and human:
            revision.append({"id": f"agent:{agent}", "kind": "agent", "name": str(agent), "contribution": contribution})
            revision.append({"id": human, "kind": "human", "name": human, "contribution": "approved"})
        elif human:
            revision.append({"id": human, "kind": "human", "contribution": contribution})
        elif agent:
            revision.append({"id": f"agent:{agent}", "kind": "agent", "name": str(agent), "contribution": contribution})
        if rev.get("edited_at"):
            for entry in revision:
                entry["at"] = iso(rev["edited_at"])
        entries.extend(revision)
    return entries


def _provenance_out(n: ExportNode) -> Any:
    carried = n.carried("provenance")
    carried = [] if carried is ABSENT else list(carried)
    local = [] if (n.omp and n.unedited) else _local_contributors(n)
    if n.history and not local and not carried and not n.omp:
        n.changes.append("default_author_dropped")
    return (carried + local) or ABSENT


def _evidence_out(n: ExportNode) -> Any:
    entries: list[Any] = []
    derived = n.frontmatter.get("derived_from") or []
    for ref in [derived] if isinstance(derived, str) else derived:
        entries.append(evidence_entry(str(ref), "derived"))
    carried = n.carried("evidence")
    if carried is not ABSENT:
        entries.extend(carried)
    for entry in entries:
        if not isinstance(entry, dict) or "ref" not in entry:
            continue
        if n.resolver.resolves(str(entry["ref"])):
            entry.pop("dangling", None)
        elif not entry.get("dangling"):
            entry["dangling"] = True
            n.changes.append(f"dangling_evidence:{entry['ref']}")
    return entries or ABSENT


def _evidence_in(value: Any, p: ImportPlan) -> None:
    rest: list[Any] = []
    for entry in value:
        simple = isinstance(entry, dict) and set(entry) <= {"ref", "relation", "dangling"}
        if simple and entry.get("relation") == "derived":
            p.derived_from.append(str(entry["ref"]))
        else:
            rest.append(entry)
    if rest:
        p.fields["evidence"] = rest


def _links_out(n: ExportNode) -> Any:
    carried = n.carried("links")
    links: list[Any] = [] if carried is ABSENT else [dict(x) for x in carried]
    for link in links:
        if n.resolver.resolves(str(link.get("target", ""))):
            link.pop("dangling", None)
        else:
            link["dangling"] = True
    seen = {link.get("target") for link in links}
    for target in inline_targets(n.body):
        if target not in seen and not n.resolver.resolves_wiki(target):
            links.append({"target": target, "dangling": True})
            seen.add(target)
            n.changes.append(f"dangling_link:{target}")
    return links or ABSENT


def _protocol_version_out(n: ExportNode) -> Any:
    if n.omp and n.unedited:
        return n.carried("protocol_version")
    return PROTOCOL_VERSION if n.protocol_version else ABSENT


def _body_out(n: ExportNode) -> Any:
    original = n.omp.get("body_original")
    return original if isinstance(original, str) and n.unedited else n.body


def _body_in(value: Any, p: ImportPlan) -> None:
    p.body = value


def _extension_out(n: ExportNode) -> Any:
    """What ctx knows that the draft has no field for, so a ctx receiver loses nothing."""
    carried = n.carried(EXTENSION)
    fm = n.frontmatter
    ext: dict[str, Any] = dict(carried) if carried is not ABSENT else {}
    if carried is ABSENT:
        ext["type"] = fm.get("type", "document")
        if fm.get("status"):
            # v0.6 parks `status` (proposal I-14): a store state, carried as an extension.
            ext["status"] = fm["status"]
    if n.omp.get("origin"):
        ext["origin_key"] = {"origin": n.omp["origin"], "identifier": n.omp.get("identifier")}
    if fm.get("checksum"):
        ext["body_checksum"] = fm["checksum"]  # body only, so not the draft's `checksum`
    meta = {k: v for k, v in (fm.get("metadata") or {}).items() if k != "omp"}
    if meta:
        ext["metadata"] = meta
    other = {k: v for k, v in fm.items() if k not in RESERVED_FRONTMATTER}
    if other:
        ext["frontmatter"] = other
    return ext or ABSENT


def _extension_in(value: Any, p: ImportPlan) -> None:
    p.fields[EXTENSION] = value


def _carry(name: str) -> Callable[[Any, ImportPlan], None]:
    def inn(value: Any, p: ImportPlan) -> None:
        p.fields[name] = value

    return inn


def _carried_out(name: str, *, only_if_unedited: bool = False) -> Callable[[ExportNode], Any]:
    def out(n: ExportNode) -> Any:
        return n.carried(name, only_if_unedited=only_if_unedited)

    return out


# --------------------------------------------------------------------- the table
@dataclass(frozen=True)
class Field:
    omp: str  # field name in the draft
    tier: str  # tier in §3.2, or "extension"
    home: str  # where it lives on a node
    out: Callable[[ExportNode], Any]  # node -> value, or ABSENT
    inn: Callable[[Any, ImportPlan], None]  # value -> plan


FIELDS: tuple[Field, ...] = (
    Field("identifier", "required", "uid, else metadata.omp.identifier, else node id", _identifier_out, _identifier_in),
    Field("protocol_version", "optional", "metadata.omp.fields", _protocol_version_out, _carry("protocol_version")),
    Field("path", "optional", "node id + .md", _path_out, _path_in),
    Field("title", "optional", "title", _title_out, _title_in),
    Field("media_type", "required", "text/markdown, else metadata.omp.fields", _media_type_out, _media_type_in),
    Field("stub", "optional", "metadata.omp.fields", _carried_out("stub"), _carry("stub")),
    Field("tags", "optional", "tags (with #); original in metadata.omp.fields", _tags_out, _tags_in),
    Field("scope", "ACL-required", "metadata.omp.fields", _carried_out("scope"), _carry("scope")),
    Field("created_at", "required", "metadata.omp.fields, else created_at, else history v1, else file time", _created_at_out, _carry("created_at")),
    Field("valid_from", "optional", "metadata.omp.fields", _carried_out("valid_from"), _carry("valid_from")),
    Field("valid_until", "optional", "metadata.omp.fields", _carried_out("valid_until"), _carry("valid_until")),
    Field("version", "audit-required", "version, as an integer comparator", _version_out, _carry("version")),
    Field("updated_at", "optional", "updated_at", _updated_at_out, _carry("updated_at")),
    Field("checksum", "audit-required", "metadata.omp.fields; ctx's body-only hash is not exported here", _carried_out("checksum", only_if_unedited=True), _carry("checksum")),
    Field("provenance", "optional", "history edited_by, minus the default author", _provenance_out, _carry("provenance")),
    Field("evidence", "optional", "derived_from, plus metadata.omp.fields", _evidence_out, _evidence_in),
    Field("links", "optional", "inline links that dangle, plus metadata.omp.fields", _links_out, _carry("links")),
    Field("weight", "optional", "metadata.omp.fields", _carried_out("weight"), _carry("weight")),
    Field("body", "required", "body", _body_out, _body_in),
    Field(EXTENSION, "extension", "type, other metadata and frontmatter", _extension_out, _extension_in),
)
BY_NAME = {f.omp: f for f in FIELDS}


def to_record(node: ExportNode) -> dict[str, Any]:
    """Node -> record. Fields carried from an import that the table does not know come last."""
    record: dict[str, Any] = {}
    for row in FIELDS:
        value = row.out(node)
        if value is not ABSENT and value is not None:
            record[row.omp] = value
    for name, value in node.fields.items():
        if name not in BY_NAME:
            record[name] = value  # unknown fields MUST be preserved on export (1.3)
    if "checksum" not in record and "version" in record and not node.omp:
        record["checksum"] = u1_checksum(record)  # a local revision only; never for a carried one
    return record


def u1_checksum(record: dict[str, Any]) -> str:
    """`checksum` as v0.6 proposal U-1 defines it: identifier, version, created_at, updated_at
    and media_type as UTF-8 lines, then the body bytes. Follows a proposal, not adopted text."""
    parts = [record["identifier"]]
    if "version" in record:
        parts.append(str(record["version"]))
    parts.append(record["created_at"])
    if "updated_at" in record:
        parts.append(record["updated_at"])
    parts.append(record["media_type"])
    data = "".join(p + "\n" for p in parts).encode("utf-8") + record["body"].encode("utf-8")
    return "sha256:" + hashlib.sha256(data).hexdigest()


def to_plan(record: dict[str, Any], origin: str) -> ImportPlan:
    """Record -> plan. A field the table does not know is kept, not dropped."""
    plan = ImportPlan(origin=origin)
    for name, value in record.items():
        if name == LEGACY_EXTENSION and EXTENSION not in record:
            name = EXTENSION  # written by an earlier version of this adapter
        row = BY_NAME.get(name)
        if row:
            row.inn(value, plan)
        else:
            plan.fields[name] = value
            plan.changes.append(f"unknown_field_kept:{name}")
    if plan.title is None:
        plan.title = plan.identifier
        plan.synthesized.append("title")
    return plan


def origin_key(record: dict[str, Any], manifest_origin: str) -> tuple[str, str]:
    """The global key (§8.1). A memory that passed through a store keeps its first origin."""
    ext = record.get(EXTENSION, record.get(LEGACY_EXTENSION))
    key = ext.get("origin_key") if isinstance(ext, dict) else None
    if isinstance(key, dict) and key.get("origin") and key.get("identifier"):
        return str(key["origin"]), str(key["identifier"])
    return manifest_origin, str(record["identifier"])


def restorable(plan: ImportPlan) -> None:
    """Opt-in: put a ctx record's type and frontmatter back on the node, minus anything that
    could widen what the record may do (§8.7): reserved keys and executable node types."""
    ext = plan.fields.get(EXTENSION)
    if not isinstance(ext, dict):
        return
    node_type = ext.get("type")
    if isinstance(node_type, str) and node_type not in EXECUTABLE_TYPES:
        plan.node_type = node_type
    elif node_type:
        plan.changes.append(f"node_type_not_restored:{node_type}")
    frontmatter = ext.get("frontmatter")
    if isinstance(frontmatter, dict):
        plan.extra_frontmatter = {k: v for k, v in frontmatter.items() if k not in RESERVED_FRONTMATTER}
    metadata = ext.get("metadata")
    if isinstance(metadata, dict):
        plan.extra_metadata = {k: v for k, v in metadata.items() if k != "omp"}
