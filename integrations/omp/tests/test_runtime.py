# SPDX-License-Identifier: Apache-2.0
"""The runtime MCP server's Store and the `Ctx` writes it relies on, against throwaway vaults."""

import json
import subprocess
import sys
import threading

import pytest
from conftest import node_ids, run_ctx

from omp_ctx import manifest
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
