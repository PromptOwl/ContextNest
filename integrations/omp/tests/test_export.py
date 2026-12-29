# SPDX-License-Identifier: Apache-2.0
from pathlib import Path

from conftest import edit_frontmatter, records_by_id, run_ctx

from omp_ctx.check import check_directory, errors
from omp_ctx.ctxcli import Ctx
from omp_ctx.exporter import export_vault
from omp_ctx.mapping import u1_checksum
from omp_ctx.scan import scan


def test_minimal_required_fields_and_schema(seeded, tmp_path):
    out = tmp_path / "out"
    export_vault(seeded, out)
    assert check_directory(out).ok
    alpha = records_by_id(out)["nodes/alpha"]
    assert alpha["media_type"] == "text/markdown"
    assert alpha["created_at"].startswith("20")
    assert alpha["protocol_version"] == "0.6"
    assert alpha["path"] == "nodes/alpha.md"
    assert alpha["title"] == "Alpha note"
    assert alpha["version"] == 1
    assert alpha["checksum"] == u1_checksum(alpha)  # v0.6 proposal U-1; ctx's own hash covers the body only
    assert alpha["contextnest.node"]["body_checksum"].startswith("sha256:")


def test_raw_read_matches_ctx_body(seeded):
    ctx = Ctx(seeded)
    for item in ctx.list_nodes():
        assert ctx.read(item["id"]).body == ctx.run("read", item["id"], "--body").stdout


def test_protocol_version_can_be_left_out(seeded, tmp_path):
    export_vault(seeded, tmp_path / "out", protocol_version=False)
    assert all("protocol_version" not in r for r in records_by_id(tmp_path / "out").values())


def test_tags_stripped_and_reported(seeded, tmp_path):
    result = export_vault(seeded, tmp_path / "out")
    assert records_by_id(tmp_path / "out")["nodes/alpha"]["tags"] == ["pref", "team-x"]
    entry = next(e for e in result.report["memories"] if e["node"] == "nodes/alpha")
    assert entry["status"] == "transformed" and "tags_hash_stripped" in entry["changes"]


def test_default_author_dropped_not_invented(seeded, tmp_path):
    result = export_vault(seeded, tmp_path / "out")
    records = records_by_id(tmp_path / "out")
    assert "provenance" not in records["nodes/beta"]
    assert "cli@contextnest.local" not in (tmp_path / "out" / "memories").joinpath(
        next(p.name for p in (tmp_path / "out" / "memories").iterdir())
    ).read_text()
    entry = next(e for e in result.report["memories"] if e["node"] == "nodes/beta")
    assert "default_author_dropped" in entry["changes"]


def test_real_author_kept_default_revisions_skipped(seeded, tmp_path):
    export_vault(seeded, tmp_path / "out")
    provenance = records_by_id(tmp_path / "out")["nodes/owned"]["provenance"]
    assert [p["id"] for p in provenance] == ["person@example.com"]
    assert provenance[0]["kind"] == "human" and provenance[0]["contribution"] == "edited"


def test_recorded_agent_becomes_agent_contributor(make_vault, tmp_path):
    v = make_vault()
    run_ctx(v, "--agent", "notes-bot", "add", "nodes/a", "--title", "A", "--body", "x")
    export_vault(v, tmp_path / "out")
    assert records_by_id(tmp_path / "out")["nodes/a"]["provenance"][0]["kind"] == "agent"


def _contributors(*history):
    from omp_ctx.mapping import ExportNode, to_record
    from omp_ctx.refs import Resolver

    node = ExportNode("nodes/a", {"title": "A"}, "x\n", list(history), None, Resolver([]))
    return to_record(node).get("provenance"), node.changes


def test_agent_and_human_on_one_revision_are_both_kept():
    at = "2026-11-01T10:00:00Z"
    provenance, _ = _contributors(
        {"edited_by": "reviewer@x", "edited_at": at, "client": {"agent": "notes-agent", "session_id": "s1"}},
    )
    assert provenance == [
        {"id": "agent:notes-agent", "kind": "agent", "name": "notes-agent", "contribution": "authored", "at": at},
        {"id": "reviewer@x", "kind": "human", "name": "reviewer@x", "contribution": "approved", "at": at},
    ]
    assert not errors({"identifier": "a", "media_type": "text/markdown", "created_at": at, "body": "", "provenance": provenance})


def test_agent_and_human_on_a_later_revision_marks_the_agent_as_editor():
    provenance, _ = _contributors(
        {"edited_by": "cli@contextnest.local", "client": {"agent": "notes-bot"}},
        {"edited_by": "reviewer@x", "client": {"agent": "notes-agent"}},
    )
    assert [(p["id"], p["contribution"]) for p in provenance] == [
        ("agent:notes-bot", "authored"),
        ("agent:notes-agent", "edited"),
        ("reviewer@x", "approved"),
    ]


def test_single_contributor_revisions_unchanged():
    provenance, _ = _contributors(
        {"edited_by": "cli@contextnest.local", "client": {"agent": "notes-bot"}},
        {"edited_by": "pat@x"},
        {"edited_by": "reviewer@x", "client": {"agent": "omp-ctx"}},
    )
    assert provenance == [
        {"id": "agent:notes-bot", "kind": "agent", "name": "notes-bot", "contribution": "authored"},
        {"id": "pat@x", "kind": "human", "contribution": "edited"},
    ]


def test_default_author_alone_still_dropped():
    provenance, changes = _contributors({"edited_by": "cli@contextnest.local"})
    assert provenance is None and "default_author_dropped" in changes


def test_agent_and_human_through_ctx(make_vault, tmp_path):
    v = make_vault()
    run_ctx(v, "--agent", "notes-agent", "add", "nodes/a", "--title", "A", "--body", "x")
    run_ctx(v, "--agent", "notes-agent", "publish", "nodes/a", "-a", "reviewer@example.com", "-m", "ok")
    export_vault(v, tmp_path / "out")
    assert check_directory(tmp_path / "out").ok
    provenance = records_by_id(tmp_path / "out")["nodes/a"]["provenance"]
    pairs = [(p["id"], p["kind"], p.get("contribution")) for p in provenance]
    agent, human = ("agent:notes-agent", "agent", "edited"), ("reviewer@example.com", "human", "approved")
    assert agent in pairs and human in pairs
    assert pairs.index(agent) < pairs.index(human)


def test_dangling_link_and_evidence_marked(seeded, tmp_path):
    export_vault(seeded, tmp_path / "out")
    records = records_by_id(tmp_path / "out")
    assert records["nodes/deep/gamma"]["links"] == [{"target": "nodes/nowhere", "dangling": True}]
    assert "links" not in records["nodes/alpha"]  # [[beta]] resolves
    assert records["nodes/rich"]["evidence"] == [
        {"ref": "contextnest://nodes/beta", "relation": "derived"},
        {"ref": "https://example.com/source", "relation": "derived", "dangling": True},
    ]


def test_link_to_an_omitted_draft_dangles(make_vault, tmp_path):
    v = make_vault()
    run_ctx(v, "add", "nodes/pub", "--title", "P", "--body", "see [[nodes/draftish]]")
    run_ctx(v, "config", "set", "review", "on")
    run_ctx(v, "add", "nodes/draftish", "--title", "D", "--body", "held")
    export_vault(v, tmp_path / "out")
    records = records_by_id(tmp_path / "out")
    assert list(records) == ["nodes/pub"]
    assert records["nodes/pub"]["links"][0]["dangling"] is True


def test_credential_omitted_and_reported_without_the_value(make_vault, tmp_path):
    v = make_vault()
    secret = "ghp_" + "a1B2c3D4" * 5
    run_ctx(v, "add", "nodes/leak", "--title", "Leak", "--body", f"token is {secret}")
    run_ctx(v, "add", "nodes/clean", "--title", "Clean", "--body", "see [[nodes/leak]]")
    result = export_vault(v, tmp_path / "out")
    records = records_by_id(tmp_path / "out")
    assert "nodes/leak" not in records
    assert records["nodes/clean"]["links"] == [{"target": "nodes/leak", "dangling": True}]
    entry = next(e for e in result.report["memories"] if e["node"] == "nodes/leak")
    assert entry["status"] == "omitted" and entry["findings"][0]["pattern"] == "github_token"
    for path in (tmp_path / "out").rglob("*.json"):
        assert secret not in path.read_text()


def test_credential_in_frontmatter_is_caught(make_vault, tmp_path):
    v = make_vault()
    run_ctx(v, "add", "nodes/m", "--title", "M", "--body", "plain")
    edit_frontmatter(v, "nodes/m", "metadata:\n  note: AKIAIOSFODNN7EXAMPLE")
    result = export_vault(v, tmp_path / "out")
    assert result.report["memories"][0]["status"] == "omitted"


def test_scan_leaves_prose_and_placeholders_alone():
    assert scan("The token budget is 8000. password: <your-password>. api_key=YOUR_KEY_HERE") == []
    assert scan("cnst_... is the key prefix") == []
    assert [f.pattern for f in scan("password = hunter2hunter2")] == ["assigned_secret"]


def test_created_at_falls_back_to_history_then_file_time(make_vault, tmp_path):
    v = make_vault()
    run_ctx(v, "add", "nodes/a", "--title", "A", "--body", "x")
    path = v / "nodes" / "a.md"
    path.write_text("\n".join(line for line in path.read_text().split("\n") if not line.startswith("created_at")))
    result = export_vault(v, tmp_path / "out")
    record = records_by_id(tmp_path / "out")["nodes/a"]
    assert not errors(record)
    assert "created_at_from_history" in result.report["memories"][0]["changes"]
    assert record["created_at"] == Ctx(v).history("nodes/a")[0]["edited_at"]


def test_created_at_last_resort_is_file_time(make_vault):
    from omp_ctx.mapping import ExportNode, to_record
    from omp_ctx.refs import Resolver

    node = ExportNode("nodes/a", {"title": "A"}, "x\n", [], "2026-01-02T03:04:05Z", Resolver([]))
    assert to_record(node)["created_at"] == "2026-01-02T03:04:05Z"
    assert "created_at_from_file_time" in node.changes


def test_export_is_stable_and_refuses_to_mix(seeded, tmp_path):
    export_vault(seeded, tmp_path / "a")
    export_vault(seeded, tmp_path / "b")
    assert records_by_id(tmp_path / "a") == records_by_id(tmp_path / "b")
    try:
        export_vault(seeded, tmp_path / "a")
    except RuntimeError as e:
        assert "--force" in str(e)
    else:
        raise AssertionError("expected a refusal")


def test_origin_is_minted_once_and_manifest_is_provisional(seeded, tmp_path):
    import json

    export_vault(seeded, tmp_path / "a")
    export_vault(seeded, tmp_path / "b")
    a = json.loads((tmp_path / "a" / "manifest.json").read_text())
    b = json.loads((tmp_path / "b" / "manifest.json").read_text())
    assert a["origin"] == b["origin"] and a["origin"].startswith("store:")
    assert a["provisional"] is True and a["intent"] == "copy"


def test_refuses_a_path_that_is_not_a_vault(tmp_path):
    from omp_ctx.ctxcli import CtxError
    import pytest

    with pytest.raises(CtxError, match="not a Context Nest vault"):
        Ctx(tmp_path)
