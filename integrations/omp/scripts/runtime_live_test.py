# SPDX-License-Identifier: Apache-2.0
"""Live runtime test: the official `mcp` Python client talks to omp_ctx.runtime_mcp over stdio,
against a fresh throwaway ctx vault. remember -> lookup -> revise -> stale revise (rejected) ->
lookup of the OLD rev (old content, via ctx reconstruct) -> recall -> list (extension) -> capabilities.

Run with scripts/run-live-test.sh (Docker). Prints the transcript saved in
docs/runtime-live-test.txt.
"""
import asyncio
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

VAULT = Path("out/runtime-vault").resolve()


def show(label, value):
    print(f">>> {label}")
    print(value if isinstance(value, str) else json.dumps(value, indent=2, ensure_ascii=False)[:1800])
    print()


def fresh_vault() -> None:
    shutil.rmtree(VAULT, ignore_errors=True)
    VAULT.mkdir(parents=True)
    env = {**os.environ, "CONTEXTNEST_VAULT_PATH": str(VAULT)}
    for args in (["init", "-n", "runtime-test"], ["config", "set", "review", "off"]):
        subprocess.run(["ctx", *args], cwd=VAULT, env=env, check=True, capture_output=True)


async def main() -> int:
    fresh_vault()
    env = {**os.environ, "CONTEXTNEST_VAULT_PATH": str(VAULT)}
    server = StdioServerParameters(command=sys.executable, args=["-m", "omp_ctx.runtime_mcp"], env=env)
    j = lambda res: json.loads(res.content[0].text)  # noqa: E731
    async with stdio_client(server) as (r, w), ClientSession(r, w) as s:
        init = await s.initialize()
        show("initialize", {"serverInfo": init.serverInfo.model_dump(), "protocolVersion": init.protocolVersion})
        show("tools/list", [t.name for t in (await s.list_tools()).tools])

        v1 = "Status updates are due Fridays from Sep 15.\n"
        created = j(await s.call_tool("remember", {"body": v1, "title": "Status updates move to Friday",
                                                   "tags": ["team-process"], "checksum": "sha256:x", "scope": "team"}))
        show("remember (create, with system fields checksum+scope)", created)
        ident, rev1 = created["identifier"], created["rev"]

        got = j(await s.call_tool("lookup", {"identifier": ident}))
        show("lookup (head)", got)

        v2 = "Status updates are due Fridays from Sep 15. They were due Tuesdays before that.\n"
        upd = j(await s.call_tool("remember", {"identifier": ident, "supersedes": [rev1], "body": v2}))
        show("remember (revise, supersedes=[rev1])", upd)

        stale = j(await s.call_tool("remember", {"identifier": ident, "supersedes": [rev1], "body": "Mondays.\n"}))
        show("remember (stale: supersedes=[rev1] again)", stale)

        unknown = j(await s.call_tool("remember", {"identifier": "00000000-0000-4000-8000-000000000000",
                                                   "supersedes": ["1"], "body": "x"}))
        show("remember (unknown identifier)", unknown)

        old = j(await s.call_tool("lookup", {"identifier": ident, "rev": rev1}))
        show("lookup (OLD rev, served by ctx reconstruct)", old)

        first = j(await s.call_tool("lookup", {"identifier": ident, "rev": "1"}))
        show("lookup (rev 1: ctx add, before the uid publish)", {k: first["results"][0]["memory"].get(k) for k in ("identifier", "rev", "body")})

        head = j(await s.call_tool("lookup", {"identifier": ident}))
        show("lookup (head after revise)", {k: head["results"][0]["memory"].get(k) for k in ("identifier", "rev", "ancestors", "body")})

        rec = j(await s.call_tool("recall", {"query": "status updates due", "tags": ["team-process"], "limit": 5}))
        show('recall "status updates due" tags=[team-process]', rec)
        miss = j(await s.call_tool("recall", {"query": "status updates due", "tags": ["nope"]}))
        show("recall with a tag nothing carries", miss)

        other = j(await s.call_tool("remember", {"body": "Release notes live in the docs repo.\n",
                                                 "title": "Where release notes live", "tags": ["docs"]}))
        show("remember (create a second memory)", other)
        listed = j(await s.call_tool("list", {}))
        show("list (extension: every identifier, head rev only)", listed)
        by_tag = j(await s.call_tool("list", {"tag": "docs"}))
        show("list tag=docs", [(e["identifier"], e["rev"], e["title"]) for e in by_tag["results"]])
        p1 = j(await s.call_tool("list", {"limit": 1}))
        p2 = j(await s.call_tool("list", {"limit": 1, "cursor": p1.get("next_cursor")}))
        show("list limit=1, then cursor", {"page1": [e["identifier"] for e in p1["results"]], "next_cursor": p1.get("next_cursor"),
                                           "page2": [e["identifier"] for e in p2["results"]], "page2_next_cursor": p2.get("next_cursor")})

        caps = j(await s.call_tool("capabilities", {}))
        show("capabilities", caps)

    m_old = old["results"][0]["memory"] if "results" in old else {}
    m_head = head["results"][0]["memory"]
    hits = rec["results"]
    on_disk = json.loads(Path("docs/capabilities.json").read_text())
    checks = {
        "created": created["receipt"]["outcome"] == "created" and created["receipt"].get("ignored") == ["checksum", "scope"],
        "lookup_head_is_rev1": got["results"][0]["memory"]["rev"] == rev1 and got["results"][0]["memory"]["body"] == v1,
        "no_checksum_on_read": "checksum" not in got["results"][0]["memory"],
        "updated": upd["receipt"]["outcome"] == "updated" and upd["rev"] != rev1,
        "stale_rejected": stale["receipt"] == {"outcome": "rejected", "reason": "stale", "detail": f"current rev is {upd['rev']}"},
        "unknown_rejected": unknown["receipt"]["reason"] == "unknown_identifier",
        "old_rev_old_content": m_old.get("rev") == rev1 and m_old.get("body") == v1,
        "rev1_same_identifier": first["results"][0]["memory"]["identifier"] == ident,
        "head_new_content": m_head["rev"] == upd["rev"] and m_head["body"] == v2 and rev1 in m_head.get("ancestors", []),
        "recall_head_only": len(hits) == 1 and hits[0]["memory"]["rev"] == upd["rev"] and hits[0]["memory"]["tags"] == ["team-process"],
        "recall_tag_filter": miss == {"results": []},
        "list_heads_only": {e["identifier"]: e["rev"] for e in listed["results"]} == {ident: upd["rev"], other["identifier"]: other["rev"]}
                           and rev1 not in [e["rev"] for e in listed["results"] if e["identifier"] == ident]
                           and all(e["title"] and e["type"] == "document" and e["updated_at"] for e in listed["results"]),
        "list_tag_filter": [e["identifier"] for e in by_tag["results"]] == [other["identifier"]],
        "list_cursor": len(p1["results"]) == len(p2["results"]) == 1 and "next_cursor" not in p2
                       and {p1["results"][0]["identifier"], p2["results"][0]["identifier"]} == {ident, other["identifier"]},
        "capabilities_match_file": caps == on_disk and caps["runtime"]["calls"]["forget"] is False
                                   and caps["runtime"]["calls"]["list"] is True and caps["runtime"]["extensions"] == ["list"],
    }
    show("checks", checks)
    ok = all(checks.values())
    ctx_version = subprocess.run(["ctx", "--version"], capture_output=True, text=True, check=True).stdout.strip()
    print("RESULT:", "PASS" if ok else "FAIL", f"(official mcp Python client <-> omp-ctx runtime stdio server, ctx {ctx_version}, throwaway vault)")
    return 0 if ok else 1


sys.exit(asyncio.run(main()))
