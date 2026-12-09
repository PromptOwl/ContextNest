# SPDX-License-Identifier: Apache-2.0
"""OMP runtime MCP server (RUNTIME.md v0.1, Part 4) over a Context Nest vault.

Hand-rolled stdio JSON-RPC 2.0 (newline-delimited), so it adds no dependency. Every call runs
`ctx` against the vault in `CONTEXTNEST_VAULT_PATH` (or argv[1]), pinned by `Ctx`.

    CONTEXTNEST_VAULT_PATH=/path/to/vault python -m omp_ctx.runtime_mcp

Records are built by the exchange adapter's own mapping (`mapping.to_record`), then projected
to the 4.0 runtime shape. Nothing here maps a field a second way.

- A memory is a node at `nodes/memories/<uuid>` whose frontmatter `uid` is that UUID (3.1).
- `rev` is the ctx version as a string. ctx keeps every version, so `lookup` serves an old
  `rev` exactly with `ctx reconstruct`.
"""

from __future__ import annotations

import json
import os
import sys
import uuid
from typing import Any

from . import mapping
from .ctxcli import Ctx, split_document
from .refs import Resolver

PROTOCOL = "2025-06-18"
PREFIX = "nodes/memories/"
MAX_LIMIT = {"recall": 100, "list": 1000}
MAX_REQUEST = 4 * 1024 * 1024  # characters in one JSON-RPC line
CAPABILITIES: dict[str, Any] = {
    "protocol_version": mapping.PROTOCOL_VERSION,
    "runtime": {
        # forget is not offered in this build; observe/decorate are harness calls we do not run.
        "calls": {"remember": True, "recall": True, "lookup": True, "forget": False,
                  "observe": False, "decorate": False, "list": True},
        "extensions": ["list"],  # list is not a RUNTIME.md v0.1 call
        "bindings": ["tools"],
        "system_fields": "ignore",
        "recall": {"shape": False, "extra_parameters": [], "risk_assessed": False},
        "remember": {"extra_parameters": []},
        "async_remember": False,
    },
}
TOOLS = [
    {"name": "remember", "description": "Save a memory (RUNTIME.md 4.1). Create: body (+ title, tags). Revise: identifier + supersedes=[current rev]. Returns {identifier, rev, receipt}.",
     "inputSchema": {"type": "object", "required": ["body"], "properties": {
         "body": {"type": "string"}, "title": {"type": "string"},
         "tags": {"type": "array", "items": {"type": "string"}},
         "identifier": {"type": "string"}, "supersedes": {"type": "array", "items": {"type": "string"}},
         "session_id": {"type": "string"}}}},
    {"name": "recall", "description": "Find memories matching a query (RUNTIME.md 4.2). Returns {results: [{memory, score}]}, best first.",
     "inputSchema": {"type": "object", "required": ["query"], "properties": {
         "query": {"type": "string"}, "limit": {"type": "integer", "default": 5},
         "tags": {"type": "array", "items": {"type": "string"}, "description": "every tag must match"},
         "session_id": {"type": "string"}}}},
    {"name": "lookup", "description": "Exact read of one memory by identifier (RUNTIME.md 4.3); with rev, that exact past revision (ctx keeps history).",
     "inputSchema": {"type": "object", "required": ["identifier"], "properties": {
         "identifier": {"type": "string"}, "rev": {"type": "string"}}}},
    {"name": "list", "description": "Extension (not in RUNTIME.md v0.1): enumerate the current memory of every identifier in this vault, head revs only. "
                                    "Returns {results: [{identifier, rev, type, title, tags, updated_at}], next_cursor}.",
     "inputSchema": {"type": "object", "properties": {
         "type": {"type": "string", "description": "ctx node type"}, "tag": {"type": "string"},
         "limit": {"type": "integer", "default": 100},
         "cursor": {"type": "string", "description": "next_cursor from the previous page"}}}},
    {"name": "capabilities", "description": "The RUNTIME.md 4.7 capability declaration of this server.",
     "inputSchema": {"type": "object", "properties": {}}},
]
# 1.2: fields the system mints or owns; an agent-supplied value is dropped and named in receipt.ignored.
SYSTEM_FIELDS = {"origin", "created_at", "updated_at", "rev", "ancestors", "checksum", "protocol_version",
                 "scope", "access", "provenance", "consent", "risk", "version", "weight", "auditable"}
# Request fields this build reads. Other 4.1 fields (media_type, path, valid_*, links, evidence,
# space, provenance_hint, idempotency_key) are not stored yet, so they are named in ignored too.
_READ = {"body", "title", "tags", "identifier", "supersedes", "session_id"}


def _uuid(s: str) -> str | None:
    try:
        return str(uuid.UUID(s)) if s else None
    except ValueError:
        return None


def _memory(nid: str) -> bool:
    return nid.startswith(PREFIX) and _uuid(nid[len(PREFIX):]) is not None


def _limit(value: Any, default: int, tool: str) -> int:
    return min(max(int(value if value is not None else default), 1), MAX_LIMIT[tool])


class Store:
    def __init__(self, vault: str | os.PathLike[str]) -> None:
        self.ctx = Ctx(vault)

    # ------------------------------------------------------------------ helpers
    def node_id(self, identifier: str) -> str | None:
        ident = _uuid(identifier)
        return PREFIX + ident if ident and self.ctx.exists(PREFIX + ident) else None

    def versions(self, nid: str) -> list[dict[str, Any]]:
        return self.ctx.history(nid)

    def head_rev(self, nid: str) -> str | None:
        hist = self.versions(nid)
        return str(hist[-1]["version"]) if hist else None

    def memory(self, nid: str, frontmatter: dict[str, Any], body: str, history: list[dict[str, Any]],
               rev: str, resolver: Resolver) -> dict[str, Any]:
        """The adapter's record (mapping.to_record), projected to 4.0: no checksum (1.2), plus rev."""
        # A revision written before the uid landed (ctx add, then the uid publish) still names
        # the same memory: the identifier is the memory's, never the revision's (3.1).
        frontmatter = {**frontmatter, "uid": frontmatter.get("uid") or nid[len(PREFIX):]}
        node = mapping.ExportNode(id=nid, frontmatter=frontmatter, body=body, history=history,
                                  file_time=None, resolver=resolver)
        rec = mapping.to_record(node)
        rec.pop("checksum", None)  # 1.2: MUST NOT be returned
        out = {"identifier": rec.pop("identifier"), "rev": rev}
        ancestors = [str(v["version"]) for v in reversed(history) if str(v["version"]) != rev]
        if ancestors:
            out["ancestors"] = ancestors
        out.update(rec)
        return out

    def listed(self) -> tuple[list[dict[str, Any]], Resolver]:
        """One `ctx list` per call: the nodes, and the resolver built from them."""
        nodes = self.ctx.list_nodes()
        return nodes, Resolver([n["id"] for n in nodes])

    # ------------------------------------------------------------------ 4.3
    def lookup(self, identifier: str, rev: str | None = None) -> dict[str, Any]:
        nid = self.node_id(identifier)
        if nid is None:
            return {"error": "not_found"}
        history = self.versions(nid)
        if not history:
            return {"error": "unavailable"}  # held for review: on disk, not yet a revision
        head = str(history[-1]["version"])
        if rev is None or rev == head:
            node = self.ctx.read(nid)
            fm, body, served = node.frontmatter, node.body, head
        else:
            if rev not in {str(v["version"]) for v in history}:
                return {"error": "not_found"}
            proc = self.ctx.run("reconstruct", nid, rev, check=False)
            if proc.returncode != 0:
                return {"error": "unavailable"}
            fm, body = split_document(proc.stdout.removesuffix("\n"))
            served = rev
            history = [v for v in history if int(v["version"]) <= int(rev)]
        return {"results": [{"memory": self.memory(nid, fm, body, history, served, self.listed()[1])}]}

    # ------------------------------------------------------------------ 4.2
    def recall(self, query: str, limit: int = 5, tags: list[str] | None = None) -> dict[str, Any]:
        want = {t.lstrip("#") for t in (tags or [])}
        nodes, resolver = self.listed()
        # Runtime memories only (their identifier is a UUID, 3.1), with every requested tag. Both
        # are judged from the one `ctx list`, so only hits that are returned cost a read.
        wanted = {n["id"] for n in nodes if _memory(n["id"]) and want <= set(mapping.native_tags(n))}
        # `ctx search` cannot scope to a folder, so a --limit would cut before this filter and
        # come back short. Search output is ids and scores only; reads stop at `limit`.
        results = []
        for hit in self.ctx._json("search", query, "--json", "--limit", "0"):
            nid = hit["id"]
            if nid not in wanted:
                continue
            history = self.versions(nid)
            if not history:
                continue  # held for review: not yet a revision
            node = self.ctx.read(nid)
            mem = self.memory(nid, node.frontmatter, node.body, history, str(history[-1]["version"]), resolver)
            results.append({"memory": mem, "score": hit.get("score")})
            if len(results) >= limit:
                break
        return {"results": results}

    # ------------------------------------------------------------- extension
    def list_memories(self, node_type: str | None = None, tag: str | None = None,
             limit: int = 100, cursor: str | None = None) -> dict[str, Any]:
        """Every runtime memory's head, in node-id order, via `ctx list` (+ its --type/--tag filters).
        rev and updated_at come from the head of `ctx history`. cursor = offset into the list."""
        args = ["list", "--json", "--limit", "0"]
        args += ["--type", node_type] if node_type else []
        args += ["--tag", tag.lstrip("#")] if tag else []
        nodes = sorted((n for n in self.ctx._json(*args) if _memory(n["id"])), key=lambda n: n["id"])
        start, results = max(int(cursor or 0), 0), []
        for n in nodes[start:start + limit]:
            history = self.versions(n["id"])
            if not history:
                continue  # held for review: not yet a revision, same as recall
            head = history[-1]
            results.append({"identifier": n["id"][len(PREFIX):], "rev": str(head["version"]),
                            "type": n.get("type"),
                            "title": n.get("title") or self.ctx.read(n["id"]).body.strip()[:80],
                            "tags": mapping.native_tags(n), "updated_at": mapping.iso(head.get("edited_at"))})
        out: dict[str, Any] = {"results": results}
        if start + limit < len(nodes):
            out["next_cursor"] = str(start + limit)
        return out

    # ------------------------------------------------------------------ 4.1
    def remember(self, args: dict[str, Any]) -> dict[str, Any]:
        ignored = sorted(k for k in args if k not in _READ and not k.startswith("."))

        def rejected(reason: str, detail: str) -> dict[str, Any]:
            r: dict[str, Any] = {"outcome": "rejected", "reason": reason, "detail": detail}
            return {"receipt": {**r, "ignored": ignored} if ignored else r}

        def ok(outcome: str, nid: str) -> dict[str, Any]:
            receipt: dict[str, Any] = {"outcome": outcome, **({"ignored": ignored} if ignored else {})}
            return {"identifier": nid[len(PREFIX):], "rev": self.head_rev(nid), "receipt": receipt}

        body = args.get("body")
        if not isinstance(body, str) or not body.strip():
            return rejected("invalid", "body is required")
        tags = args.get("tags")
        if tags is not None and (not isinstance(tags, list) or not all(isinstance(t, str) for t in tags)):
            return rejected("invalid", "tags must be a list of strings")
        tags = [mapping.normalize_tag(t) for t in tags] if tags is not None else None
        title = args.get("title")
        ident, sup = args.get("identifier"), args.get("supersedes")
        if bool(ident) != bool(sup):
            return rejected("invalid", "identifier and supersedes go together (4.1)")

        if not ident:  # create
            uid = str(uuid.uuid4())
            nid = PREFIX + uid
            first = body.strip().splitlines()[0][:60]
            self.ctx.add(nid, node_type="document", title=title or first, tags=tags or [], body=body)
            with self.ctx.undo_add_on_error(nid):
                # The adapter's identifier rule is `uid`, else path; write it so mapping.to_record yields the UUID.
                self.ctx.patch_frontmatter(nid, {"uid": uid})
                if self.ctx.review_on():  # never bypass the gate: held until a person approves
                    res = ok("created", nid)
                    res["receipt"]["detail"] = "held for review; lookup returns unavailable until approved"
                    return res
                self.ctx.publish(nid, "omp runtime: create")
                return ok("created", nid)

        nid = self.node_id(str(ident))
        if nid is None:
            return rejected("unknown_identifier", str(ident))
        if not isinstance(sup, list) or not all(isinstance(s, str) for s in sup):
            return rejected("invalid", "supersedes must be a list of revs")
        history = self.versions(nid)
        known = {str(v["version"]) for v in history}
        if not set(sup) <= known:
            return rejected("invalid", f"supersedes names no revision of {ident}: {sorted(set(sup) - known)}")
        head = str(history[-1]["version"])
        if head not in sup:
            return rejected("stale", f"current rev is {head}")
        # Read + merge: `ctx update --body` replaces the whole body, which is what a revision
        # means here; title and tags are carried over unless the request names them, and an
        # empty read aborts rather than writing over a node we could not see.
        cur = self.ctx.read(nid)
        if not cur.frontmatter:
            return rejected("invalid", "could not read the current revision; nothing written")
        self.ctx.update(nid, body=body, title=title, tags=tags)
        return ok("updated", nid)


def call(store: Store, name: str, args: dict[str, Any]) -> Any:
    if name == "remember":
        return store.remember(args)
    if name == "recall":
        return store.recall(args["query"], _limit(args.get("limit"), 5, "recall"), args.get("tags"))
    if name == "lookup":
        return store.lookup(args["identifier"], args.get("rev"))
    if name == "list":
        return store.list_memories(args.get("type"), args.get("tag"), _limit(args.get("limit"), 100, "list"), args.get("cursor"))
    if name == "capabilities":
        return CAPABILITIES
    raise ValueError(f"unknown tool {name}")


def handle(store: Store, msg: Any) -> dict[str, Any] | None:
    if not isinstance(msg, dict):  # JSON-RPC batches (arrays) are not supported by this server
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "batch requests are not supported"}}
    method, mid = msg.get("method"), msg.get("id")
    if mid is None:  # notification (e.g. notifications/initialized)
        return None
    if method == "initialize":
        result: Any = {"protocolVersion": msg.get("params", {}).get("protocolVersion", PROTOCOL),
                       "capabilities": {"tools": {}},
                       "serverInfo": {"name": "omp-ctx-runtime", "version": "0.1.0"},
                       "instructions": "OMP runtime capability declaration (RUNTIME.md 4.7): "
                                       + json.dumps(CAPABILITIES)}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        p = msg.get("params", {})
        try:
            out = call(store, p.get("name"), p.get("arguments") or {})
            result = {"content": [{"type": "text", "text": json.dumps(out, indent=2, ensure_ascii=False)}]}
        except Exception as e:  # noqa: BLE001  tool errors go back to the model, not the transport
            result = {"content": [{"type": "text", "text": f"error: {e}"}], "isError": True}
    elif method == "ping":
        result = {}
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"method not found: {method}"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def main() -> int:
    if sys.argv[1:] == ["--capabilities"]:
        print(json.dumps(CAPABILITIES, indent=2))
        return 0
    vault = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("CONTEXTNEST_VAULT_PATH")
    if not vault:
        print("set CONTEXTNEST_VAULT_PATH (or pass the vault path)", file=sys.stderr)
        return 2
    store = Store(vault)
    # Phase 1 transport: one JSON object per line. No batches (see handle), and a line longer
    # than MAX_REQUEST is skipped unread past the limit and answered with an error.
    while line := sys.stdin.readline(MAX_REQUEST + 1):
        if len(line) > MAX_REQUEST:
            while line and not line.endswith("\n"):
                line = sys.stdin.readline(MAX_REQUEST)
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "request too large"}}
        elif not line.strip():
            continue
        else:
            try:
                reply = handle(store, json.loads(line))
            except json.JSONDecodeError:
                reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}
        if reply is not None:
            sys.stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
