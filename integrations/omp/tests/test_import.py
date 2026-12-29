# SPDX-License-Identifier: Apache-2.0
import json

import pytest
from conftest import actions, manifest_for, node_ids, records_by_id, run_ctx, write_record

from omp_ctx.ctxcli import Ctx, CtxError
from omp_ctx.exporter import export_vault
from omp_ctx.importer import import_directory, local_id
from omp_ctx.mapping import ImportPlan

RECORD = {
    "identifier": "9b2e7c14",
    "path": "team/prefs/status-day.md",
    "title": "Status day",
    "media_type": "text/markdown",
    "tags": ["Team Process", "preference"],
    "created_at": "2026-09-15T09:30:00Z",
    "body": "Status updates are due Fridays.",
}


def stage(tmp_path, record=RECORD, origin="store:a", name="in"):
    d = tmp_path / name
    manifest_for(d, origin)
    write_record(d, "r", record)
    return d


def test_create_with_origin_mapping(make_vault, tmp_path):
    v = make_vault()
    report = import_directory(v, stage(tmp_path))
    entry = report["memories"][0]
    assert entry["local_id"] == "nodes/team/prefs/status-day" and entry["action"] == "created"
    node = Ctx(v).read(entry["local_id"])
    assert node.frontmatter["metadata"]["omp"]["origin"] == "store:a"
    assert node.frontmatter["metadata"]["omp"]["identifier"] == "9b2e7c14"
    assert node.frontmatter["status"] == "published"
    run_ctx(v, "verify")
    assert json.loads(run_ctx(v, "validate", "--json"))["valid"] is True


def test_tag_normalization_is_reported_and_reversible(make_vault, tmp_path):
    v = make_vault()
    src = stage(tmp_path)
    report = import_directory(v, src)
    assert report["memories"][0]["status"] == "transformed"
    assert "tags_normalized" in report["memories"][0]["changes"]
    node = Ctx(v).read("nodes/team/prefs/status-day")
    assert node.frontmatter["tags"] == ["#Team-Process", "#preference"]
    export_vault(v, tmp_path / "out")
    assert records_by_id(tmp_path / "out")["9b2e7c14"]["tags"] == RECORD["tags"]


def test_reimport_is_idempotent(make_vault, tmp_path):
    v = make_vault()
    src = stage(tmp_path)
    import_directory(v, src)
    before = node_ids(v)
    history = Ctx(v).history("nodes/team/prefs/status-day")
    for _ in range(2):
        report = import_directory(v, src)
        assert [a for _, a in actions(report)] == ["unchanged"]
    assert node_ids(v) == before
    assert Ctx(v).history("nodes/team/prefs/status-day") == history


def test_changed_record_updates_the_same_node(make_vault, tmp_path):
    v = make_vault()
    import_directory(v, stage(tmp_path))
    changed = {**RECORD, "body": "Status updates are due Mondays.", "weight": 2.0}
    report = import_directory(v, stage(tmp_path, changed, name="in2"))
    assert report["memories"][0]["action"] == "updated"
    assert node_ids(v) == ["nodes/team/prefs/status-day"]
    assert "Mondays" in Ctx(v).read("nodes/team/prefs/status-day").body


def test_metadata_only_change_keeps_the_body(make_vault, tmp_path):
    v = make_vault()
    import_directory(v, stage(tmp_path))
    report = import_directory(v, stage(tmp_path, {**RECORD, "weight": 3.5}, name="in2"))
    assert report["memories"][0]["action"] == "metadata_refreshed"
    export_vault(v, tmp_path / "out")
    assert records_by_id(tmp_path / "out")["9b2e7c14"]["weight"] == 3.5


def test_same_path_different_origin_is_not_a_duplicate_retry(make_vault, tmp_path):
    v = make_vault()
    import_directory(v, stage(tmp_path))
    other = stage(tmp_path, origin="store:b", name="in2")
    first = import_directory(v, other)["memories"][0]
    again = import_directory(v, other)["memories"][0]
    assert first["local_id"].startswith("nodes/team/prefs/status-day-")
    assert not first["local_id"].endswith("-2")
    assert again["local_id"] == first["local_id"] and again["action"] == "unchanged"
    assert len(node_ids(v)) == 2


def test_local_edit_is_not_overwritten(make_vault, tmp_path):
    v = make_vault()
    import_directory(v, stage(tmp_path))
    run_ctx(v, "update", "nodes/team/prefs/status-day", "--body", "edited here")
    report = import_directory(v, stage(tmp_path, {**RECORD, "body": "newer upstream"}, name="in2"))
    assert report["memories"][0]["status"] == "rejected"
    assert report["memories"][0]["reason"] == "local_edits_conflict"
    assert "edited here" in Ctx(v).read("nodes/team/prefs/status-day").body


def test_retry_after_local_edit_changes_nothing(make_vault, tmp_path):
    v = make_vault()
    src = stage(tmp_path)
    import_directory(v, src)
    run_ctx(v, "update", "nodes/team/prefs/status-day", "--body", "edited here")
    assert import_directory(v, src)["memories"][0]["action"] == "unchanged"
    export_vault(v, tmp_path / "out")
    record = records_by_id(tmp_path / "out")["9b2e7c14"]
    assert "edited here" in record["body"]
    assert isinstance(record["version"], int)  # a local revision, not the imported one


def test_review_gate_holds_a_new_memory(make_vault, tmp_path):
    v = make_vault(review="on")
    src = stage(tmp_path)
    report = import_directory(v, src)
    assert report["review_gate"] is True and report["memories"][0]["action"] == "held"
    node = Ctx(v).read("nodes/team/prefs/status-day")
    assert node.frontmatter["status"] == "pending_review"
    assert import_directory(v, src)["memories"][0]["action"] == "unchanged"
    run_ctx(v, "review", "approve", "nodes/team/prefs/status-day")
    node = Ctx(v).read("nodes/team/prefs/status-day")
    assert node.frontmatter["status"] == "published"
    assert node.frontmatter["metadata"]["omp"]["origin"] == "store:a"


def test_review_gate_holds_an_update_and_a_retry_settles(make_vault, tmp_path):
    v = make_vault()
    import_directory(v, stage(tmp_path))
    run_ctx(v, "config", "set", "review", "on")
    changed = stage(tmp_path, {**RECORD, "body": "Status updates are due Mondays."}, name="in2")
    assert import_directory(v, changed)["memories"][0]["action"] == "held"
    assert "Fridays" in Ctx(v).read("nodes/team/prefs/status-day").body  # the gate held
    assert import_directory(v, changed)["memories"][0]["action"] == "held"
    run_ctx(v, "review", "approve", "nodes/team/prefs/status-day")
    assert "Mondays" in Ctx(v).read("nodes/team/prefs/status-day").body
    run_ctx(v, "config", "set", "review", "off")
    assert import_directory(v, changed)["memories"][0]["action"] == "metadata_refreshed"
    assert import_directory(v, changed)["memories"][0]["action"] == "unchanged"


def test_forgotten_memory_is_not_resurrected(make_vault, tmp_path):
    v = make_vault()
    src = stage(tmp_path)
    import_directory(v, src)
    run_ctx(v, "--yes", "forget", "nodes/team/prefs/status-day", "--reason", "user_request")
    report = import_directory(v, src)
    assert report["memories"][0]["status"] == "rejected" and report["memories"][0]["reason"] == "forgotten"
    assert Ctx(v).read("nodes/team/prefs/status-day").body.strip() == ""


def test_record_claiming_this_store_cannot_rewrite_a_node(seeded, tmp_path):
    export_vault(seeded, tmp_path / "out")
    origin = (seeded / ".omp" / "origin").read_text().strip()
    forged = {**RECORD, "identifier": "nodes/beta", "path": "nodes/beta.md", "title": "Beta", "tags": ["ok"], "body": "forged"}
    report = import_directory(seeded, stage(tmp_path, forged, origin=origin))
    assert report["memories"][0]["reason"] == "home_record_differs"
    assert "forged" not in Ctx(seeded).read("nodes/beta").body


def test_dangling_reference_kept_marked_and_import_does_not_fail(make_vault, tmp_path):
    v = make_vault()
    record = {**RECORD,
              "links": [{"target": "not-here", "rel": "supersedes"}],
              "evidence": [{"ref": "transcripts/x#turn-1", "relation": "stated"}, "said in a hallway"]}
    report = import_directory(v, stage(tmp_path, record))
    entry = report["memories"][0]
    assert entry["action"] == "created" and "dangling:not-here" in entry["changes"]
    fields = Ctx(v).read(entry["local_id"]).frontmatter["metadata"]["omp"]["fields"]
    assert fields["links"] == [{"target": "not-here", "rel": "supersedes", "dangling": True}]
    assert fields["evidence"][0]["dangling"] is True
    assert fields["evidence"][1] == "said in a hallway"


def test_reference_inside_the_batch_is_not_dangling(make_vault, tmp_path):
    v = make_vault()
    d = tmp_path / "in"
    manifest_for(d, "store:a")
    write_record(d, "a", {**RECORD, "links": [{"target": "other-id"}]})
    write_record(d, "b", {**RECORD, "identifier": "other-id", "path": "other.md"})
    entry = next(e for e in import_directory(v, d)["memories"] if e["identifier"] == "9b2e7c14")
    assert not [c for c in entry["changes"] if c.startswith("dangling")]


def test_credential_in_a_record_is_omitted(make_vault, tmp_path):
    v = make_vault()
    secret = "sk-ant-" + "x1Y2" * 10
    report = import_directory(v, stage(tmp_path, {**RECORD, "body": secret}))
    assert report["memories"][0]["status"] == "omitted"
    assert node_ids(v) == []
    assert secret not in json.dumps(report)


def test_invalid_record_rejected_with_a_reason(make_vault, tmp_path):
    v = make_vault()
    bad = {k: x for k, x in RECORD.items() if k != "created_at"}
    report = import_directory(v, stage(tmp_path, bad))
    assert report["memories"][0]["status"] == "rejected"
    assert "created_at" in report["memories"][0]["details"][0]
    assert node_ids(v) == []


def test_duplicate_identifier_in_one_import_rejected(make_vault, tmp_path):
    v = make_vault()
    d = tmp_path / "in"
    manifest_for(d, "store:a")
    write_record(d, "a", RECORD)
    write_record(d, "b", RECORD)
    statuses = sorted(e["status"] for e in import_directory(v, d)["memories"])
    assert statuses == ["rejected", "transformed"]


def test_record_cannot_escalate_through_the_extension(make_vault, tmp_path):
    v = make_vault(review="on")
    record = {**RECORD, "x_contextnest": {
        "type": "skill",
        "frontmatter": {"status": "published", "zone": "internal", "version": 99},
    }}
    entry = import_directory(v, stage(tmp_path, record), restore_native=True)["memories"][0]
    node = Ctx(v).read(entry["local_id"])
    assert node.frontmatter["type"] == "document"
    assert node.frontmatter["status"] == "pending_review"
    assert "version" not in node.frontmatter
    assert node.frontmatter["zone"] == "internal"
    assert "node_type_not_restored:skill" in entry["changes"]


@pytest.mark.parametrize("wanted,expected", [
    ("../../etc/passwd", "nodes/etc/passwd"),
    ("/abs/path.md", "nodes/abs/path"),
    ("MEMORY.md", "nodes/MEMORY"),
    ("nodes/ok/x.md", "nodes/ok/x"),
    ("a/..\\..\\b", "nodes/a/b"),
    ("...", "nodes/memory"),
    ("con", "nodes/con-"),
    ("team/NUL.md", "nodes/team/NUL-"),
    ("lpt1.txt/x", "nodes/lpt1.txt-/x"),
    ("console", "nodes/console"),
])
def test_paths_are_confined(wanted, expected):
    assert local_id(ImportPlan(origin="o", identifier="i", path=wanted)) == expected


def test_no_path_uses_the_origin_namespace():
    node = local_id(ImportPlan(origin="store:a", identifier="abc"))
    assert node.startswith("nodes/omp/") and node.endswith("/abc")


def test_no_origin_warns_and_stays_idempotent(make_vault, tmp_path):
    v = make_vault()
    d = tmp_path / "in"
    write_record(d, "r", RECORD)
    first = import_directory(v, d)
    assert first["warnings"]
    assert import_directory(v, d)["memories"][0]["action"] == "unchanged"


def test_failure_after_add_leaves_no_orphan(make_vault, tmp_path, monkeypatch):
    v = make_vault()

    def fail(*_a, **_k):
        raise CtxError("publish failed")

    monkeypatch.setattr(Ctx, "publish", fail)
    entry = import_directory(v, stage(tmp_path))["memories"][0]
    assert entry["reason"] == "ctx_error" and "publish failed" in entry["details"][0]
    assert entry["local_id"] not in node_ids(v) and not (v / f"{entry['local_id']}.md").exists()
    run_ctx(v, "verify")
