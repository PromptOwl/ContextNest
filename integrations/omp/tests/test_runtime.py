# SPDX-License-Identifier: Apache-2.0
"""The runtime MCP server's Store and the `Ctx` writes it relies on, against throwaway vaults."""

import json
import os
import subprocess
import sys
import threading
import time

import pytest
from conftest import node_ids, run_ctx

from omp_ctx import ctxcli, manifest
from omp_ctx.ctxcli import Ctx, CtxError, split_document
from omp_ctx.runtime_mcp import MAX_REQUEST, Store, call, handle


@pytest.mark.parametrize("text,expected", [
    ("---\ntitle: a\n---\n\nbody\n", ({"title": "a"}, "body\n")),
    ("---\r\ntitle: a\r\n---\r\n\r\nbody\r\n", ({"title": "a"}, "body\r\n")),
    ("---\n---\n", ({}, "")),
    ("---\ntitle: a\n---", ({"title": "a"}, "")),
    ("no frontmatter", ({}, "no frontmatter")),
])
def test_split_document(text, expected):
    assert split_document(text) == expected


def test_split_document_refuses_what_it_cannot_split():
    with pytest.raises(CtxError, match="unterminated"):
        split_document("---\ntitle: a\n")
    with pytest.raises(CtxError, match="no frontmatter"):
        split_document("just a body", required=True)


def test_patch_frontmatter_on_a_crlf_node(make_vault):
    v = make_vault()
    run_ctx(v, "add", "nodes/w", "--title", "W", "--body", "line one\nline two")
    path = v / "nodes" / "w.md"
    path.write_bytes(path.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
    Ctx(v).patch_frontmatter("nodes/w", {"uid": "u-1"})
    raw = path.read_bytes()
    assert raw.startswith(b"---\r\n") and raw.count(b"---\r\n") == 2  # one block, not a second in front
    assert b"\n" not in raw.replace(b"\r\n", b"")  # CRLF kept
    node = Ctx(v).read("nodes/w")
    assert node.frontmatter["uid"] == "u-1" and node.frontmatter["title"] == "W"
    assert node.body.replace("\r\n", "\n").strip() == "line one\nline two"


def test_patch_frontmatter_refuses_a_file_without_frontmatter(make_vault):
    v = make_vault()
    run_ctx(v, "add", "nodes/w", "--body", "x")
    (v / "nodes" / "w.md").write_text("no frontmatter here\n")
    with pytest.raises(CtxError, match="no frontmatter"):
        Ctx(v).patch_frontmatter("nodes/w", {"uid": "u"})
    assert (v / "nodes" / "w.md").read_text() == "no frontmatter here\n"


def test_patch_frontmatter_waits_for_the_vault_lock(make_vault):
    v = make_vault()
    run_ctx(v, "add", "nodes/w", "--body", "x")
    lock = v / ".versions" / ".lock"
    lock.mkdir()  # held by another writer
    done = threading.Event()
    t = threading.Thread(target=lambda: (Ctx(v).patch_frontmatter("nodes/w", {"uid": "u"}), done.set()))
    t.start()
    t.join(0.5)
    assert not done.is_set() and "uid" not in (v / "nodes" / "w.md").read_text()
    lock.rmdir()
    t.join(10)
    assert done.is_set() and not lock.exists()
    assert Ctx(v).read("nodes/w").frontmatter["uid"] == "u"


def test_encrypted_vault_is_refused(make_vault):
    v = make_vault()
    (v / ".context" / "encryption.yaml").write_text("version: 1\n")
    with pytest.raises(CtxError, match="encrypted vault"):
        Ctx(v)


def test_remember_failure_after_add_leaves_no_orphan(make_vault, monkeypatch):
    v = make_vault()
    store = Store(v)
    before = node_ids(v)

    def fail(*_a, **_k):
        raise CtxError("publish failed")

    monkeypatch.setattr(store.ctx, "publish", fail)
    out = handle(store, {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                         "params": {"name": "remember", "arguments": {"body": "hello"}}})
    assert out["result"]["isError"] and "publish failed" in out["result"]["content"][0]["text"]
    assert node_ids(v) == before and [p.name for p in (v / "nodes" / "memories").glob("*.md")] in ([], ["INDEX.md"])
    run_ctx(v, "verify")


def test_list_clamps_cursor_and_limit(make_vault):
    v = make_vault()
    store = Store(v)
    ids = sorted(call(store, "remember", {"body": f"memory {i}"})["identifier"] for i in range(3))
    page = call(store, "list", {"cursor": "-5", "limit": -1})
    assert [r["identifier"] for r in page["results"]] == ids[:1] and page["next_cursor"] == "1"
    assert [r["identifier"] for r in call(store, "list", {"limit": 0})["results"]] == ids[:1]
    assert [r["identifier"] for r in call(store, "list", {"limit": 10**9})["results"]] == ids


def test_recall_filters_by_tag_and_limit(make_vault):
    v = make_vault()
    store = Store(v)
    a = call(store, "remember", {"body": "orange cat", "tags": ["pets"]})["identifier"]
    call(store, "remember", {"body": "orange car", "tags": ["cars"]})
    run_ctx(v, "add", "nodes/other", "--body", "orange outside the memories folder")
    assert [r["memory"]["identifier"] for r in call(store, "recall", {"query": "orange", "tags": ["pets"]})["results"]] == [a]
    assert len(call(store, "recall", {"query": "orange", "limit": 1})["results"]) == 1


def test_batch_and_oversized_requests_are_refused(make_vault):
    v = make_vault()
    assert handle(Store(v), [{"jsonrpc": "2.0", "id": 1, "method": "ping"}])["error"]["code"] == -32600
    big = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping", "params": {"x": "a" * MAX_REQUEST}})
    ping = json.dumps({"jsonrpc": "2.0", "id": 2, "method": "ping"})
    proc = subprocess.run([sys.executable, "-m", "omp_ctx.runtime_mcp", str(v)], input=f"{big}\n{ping}\n",
                          capture_output=True, text=True, timeout=60)
    replies = [json.loads(line) for line in proc.stdout.splitlines()]
    assert replies == [{"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "request too large"}},
                       {"jsonrpc": "2.0", "id": 2, "result": {}}]


def test_origin_is_one_file_ctx_ignores(make_vault):
    v = make_vault()
    run_ctx(v, "add", "nodes/a", "--body", "x")
    results: list[str] = []
    threads = [threading.Thread(target=lambda: results.append(manifest.store_origin(v))) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(set(results)) == 1 and (v / ".omp" / "origin").read_text().strip() == results[0]
    assert json.loads(run_ctx(v, "verify", "--json"))["valid"] is True
    assert json.loads(run_ctx(v, "validate", "--json"))["valid"] is True
    run_ctx(v, "index")
    assert ".omp" not in (v / "context.yaml").read_text() and node_ids(v) == ["nodes/a"]


def test_history_tells_no_history_from_a_failure(make_vault):
    v = make_vault(review="on")
    run_ctx(v, "add", "nodes/held", "--body", "x")
    assert Ctx(v).history("nodes/held") == []  # never published: ctx says so, exit 0
    with pytest.raises(CtxError, match="not found"):
        Ctx(v).history("nodes/nope")


@pytest.mark.parametrize("asked,answered", [("2025-03-26", "2025-03-26"), ("1999-01-01", "2025-11-25"), (None, "2025-11-25")])
def test_initialize_negotiates_the_protocol_version(make_vault, asked, answered):
    params = {"protocolVersion": asked} if asked else {}
    out = handle(Store(make_vault()), {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": params})
    assert out["result"]["protocolVersion"] == answered


def test_revise_with_review_on_reports_held(make_vault):
    v = make_vault()
    store = Store(v)
    made = call(store, "remember", {"body": "first"})
    run_ctx(v, "config", "set", "review", "on")
    out = call(store, "remember", {"identifier": made["identifier"], "supersedes": [made["rev"]], "body": "second"})
    assert out["rev"] == made["rev"] and out["receipt"]["outcome"] == "updated"
    assert out["receipt"]["detail"].startswith("held for review")
    assert call(store, "lookup", {"identifier": made["identifier"]})["results"][0]["memory"]["body"].strip() == "first"


def test_concurrent_revises_of_one_rev_one_wins(make_vault):
    v = make_vault()
    made = call(Store(v), "remember", {"body": "first"})
    gate, outs = threading.Barrier(2), []

    def revise(body):
        store = Store(v)  # its own Ctx, as a second omp-ctx process would have
        gate.wait()
        outs.append(call(store, "remember", {"identifier": made["identifier"], "supersedes": [made["rev"]], "body": body}))

    threads = [threading.Thread(target=revise, args=(b,)) for b in ("from A", "from B")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    receipts = sorted((o["receipt"]["outcome"], o["receipt"].get("reason")) for o in outs)
    assert receipts == [("rejected", "stale"), ("updated", None)]
    winner = next(o for o in outs if o["receipt"]["outcome"] == "updated")
    assert next(o for o in outs if o is not winner)["receipt"]["detail"] == f"current rev is {winner['rev']}"
    run_ctx(v, "verify")


def _age(path, seconds=120):
    old = time.time() - seconds
    os.utime(path, (old, old))


def test_stale_lock_is_stolen_by_one_waiter_only(make_vault):
    v = make_vault()
    lock, claims = v / ".versions" / ".lock", v / ".omp" / "steal"
    lock.mkdir()
    (lock / "owner").write_text("dead-holder")
    _age(lock)
    inside, overlaps, done = [0], [], []

    def writer():
        with ctxcli.dir_lock(lock, claims):
            inside[0] += 1
            overlaps.append(inside[0])
            time.sleep(0.05)
            inside[0] -= 1
        done.append(1)

    threads = [threading.Thread(target=writer) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert len(done) == 8 and set(overlaps) == {1} and not lock.exists()
    assert [p.name for p in claims.iterdir()] == ["lock-tdead-holder"]
    run_ctx(v, "verify")


def test_a_late_stealer_cannot_remove_the_next_live_lock(make_vault, monkeypatch):
    """A and B both saw the stale lock. A steals it and takes a fresh one; B's steal comes late."""
    v = make_vault()
    lock, claims = v / ".omp" / "write.lock", v / ".omp" / "steal"
    lock.mkdir(parents=True)
    (lock / "owner").write_text("dead")
    _age(lock)
    ctxcli._steal(lock, claims)  # A
    assert not lock.exists()
    lock.mkdir()
    (lock / "owner").write_text("a-live")  # A holds the lock now
    seen = iter(["tdead"])  # B's view: the generation it judged stale
    real = ctxcli._generation
    monkeypatch.setattr(ctxcli, "_generation", lambda p: next(seen, None) or real(p))
    monkeypatch.setattr(ctxcli.time, "time", lambda: os.stat(lock).st_mtime + 120)  # and stale
    ctxcli._steal(lock, claims)  # B
    assert (lock / "owner").read_text() == "a-live"


def test_lookup_lists_the_vault_only_for_a_reference_it_cannot_stat(make_vault, monkeypatch):
    v = make_vault()
    store = Store(v)
    run_ctx(v, "add", "nodes/team/other", "--body", "x")
    linked = call(store, "remember", {"body": "see [[nodes/team/other]] and [[team/other]]"})["identifier"]
    dangling = call(store, "remember", {"body": "see [[nodes/team/Other]] and [[nowhere]]"})["identifier"]
    lists = []
    real = store.ctx.list_nodes
    monkeypatch.setattr(store.ctx, "list_nodes", lambda *a: lists.append(1) or real(*a))
    assert "links" not in call(store, "lookup", {"identifier": linked})["results"][0]["memory"] and lists == []
    links = call(store, "lookup", {"identifier": dangling})["results"][0]["memory"]["links"]
    assert links == [{"target": "nowhere", "dangling": True}] and lists == [1]  # Other: a wiki link, case-free
