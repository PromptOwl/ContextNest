# SPDX-License-Identifier: Apache-2.0
"""ctx -> OMP -> ctx with nothing lost, and the unknown-field and body cases."""

import shutil

import pytest
from conftest import KIT, actions, manifest_for, node_ids, records_by_id, requires_kit, run_ctx, write_record

from omp_ctx.ctxcli import Ctx
from omp_ctx.exporter import export_vault
from omp_ctx.importer import import_directory

VOLATILE = {"created_at", "updated_at", "version", "checksum"}


def strip_ext(record):
    out = dict(record)
    ext = dict(out.pop("contextnest.node", {}))
    ext.pop("origin_key", None)
    ext.pop("body_checksum", None)
    return out, ext


def test_vault_to_records_to_vault_to_records_loses_nothing(seeded, make_vault, tmp_path):
    first = tmp_path / "first"
    export_vault(seeded, first)
    target = make_vault("target")
    report = import_directory(target, first, restore_native=True)
    assert all(e["action"] == "created" for e in report["memories"])

    second = tmp_path / "second"
    export_vault(target, second)
    a, b = records_by_id(first), records_by_id(second)
    assert sorted(a) == sorted(b)
    for identifier in a:
        left, left_ext = strip_ext(a[identifier])
        right, right_ext = strip_ext(b[identifier])
        assert right == left, identifier
        assert right_ext == left_ext, identifier


def test_nodes_match_after_the_round_trip(seeded, make_vault, tmp_path):
    export_vault(seeded, tmp_path / "out")
    target = make_vault("target")
    import_directory(target, tmp_path / "out", restore_native=True)
    assert node_ids(seeded) == node_ids(target)
    src, dst = Ctx(seeded), Ctx(target)
    for node_id in node_ids(seeded):
        a, b = src.read(node_id), dst.read(node_id)
        assert a.body == b.body, node_id
        left = {k: v for k, v in a.frontmatter.items() if k not in VOLATILE | {"metadata"}}
        right = {k: v for k, v in b.frontmatter.items() if k not in VOLATILE | {"metadata"}}
        assert left == right, node_id
        left_meta = a.frontmatter.get("metadata") or {}
        right_meta = {k: v for k, v in (b.frontmatter.get("metadata") or {}).items() if k != "omp"}
        assert left_meta == right_meta, node_id
    run_ctx(target, "verify")


def test_default_import_keeps_ctx_fields_inert_but_loses_nothing_on_export(seeded, make_vault, tmp_path):
    export_vault(seeded, tmp_path / "first")
    target = make_vault("target")
    import_directory(target, tmp_path / "first")
    assert Ctx(target).read("nodes/deep/gamma").frontmatter["type"] == "document"
    assert "zone" not in Ctx(target).read("nodes/rich").frontmatter
    export_vault(target, tmp_path / "second")
    a, b = records_by_id(tmp_path / "first"), records_by_id(tmp_path / "second")
    assert b["nodes/deep/gamma"]["contextnest.node"]["type"] == "snippet"
    assert b["nodes/rich"]["contextnest.node"]["frontmatter"] == a["nodes/rich"]["contextnest.node"]["frontmatter"]


def test_a_memory_comes_home_without_a_duplicate(seeded, make_vault, tmp_path):
    export_vault(seeded, tmp_path / "out")
    other = make_vault("other")
    import_directory(other, tmp_path / "out")
    export_vault(other, tmp_path / "back")
    before = node_ids(seeded)
    report = import_directory(seeded, tmp_path / "back")
    assert {a for _, a in actions(report)} == {"unchanged"}
    assert node_ids(seeded) == before


def test_second_hop_keeps_the_first_origin(seeded, make_vault, tmp_path):
    export_vault(seeded, tmp_path / "a")
    origin = (seeded / ".omp" / "origin").read_text().strip()
    b, c = make_vault("b"), make_vault("c")
    import_directory(b, tmp_path / "a")
    export_vault(b, tmp_path / "b-out")
    import_directory(c, tmp_path / "b-out")
    assert Ctx(c).read("nodes/alpha").frontmatter["metadata"]["omp"]["origin"] == origin


def test_unknown_fields_survive(make_vault, tmp_path):
    src = tmp_path / "in"
    manifest_for(src, "store:a")
    record = {
        "identifier": "u1", "media_type": "text/markdown", "created_at": "2026-01-01T00:00:00Z",
        "body": "x\n", "x_vendor_score": 0.42, "attributes": {"nested": {"kept": [1, 2, {"deep": True}]}},
    }
    write_record(src, "r", record)
    v = make_vault()
    entry = import_directory(v, src)["memories"][0]
    assert "unknown_field_kept:x_vendor_score" in entry["changes"]
    export_vault(v, tmp_path / "out")
    back = records_by_id(tmp_path / "out")["u1"]
    assert back["x_vendor_score"] == 0.42
    assert back["attributes"] == record["attributes"]


@requires_kit
def test_all_optional_fields_survive_from_the_full_fixture(make_vault, tmp_path):
    src = tmp_path / "in"
    manifest_for(src, "store:a")
    (src / "memories").mkdir()
    shutil.copy(KIT / "fixtures/minimal/valid/example-interchange.json", src / "memories")
    v = make_vault()
    import_directory(v, src)
    export_vault(v, tmp_path / "out")
    original = records_by_id(src)["9b2e7c14-3f6a-4d1e-8a5b-2c7f9e0d4b31"]
    back = records_by_id(tmp_path / "out")[original["identifier"]]
    # Draft v0.6 3.5.5: a reference the store cannot resolve is kept and marked dangling. So the
    # transcript ref comes back as the original entry plus only `dangling: true`, and the
    # entry already marked dangling comes back unchanged. Every other field must match exactly. That
    # includes links: the target is this memory's own id, so it resolves and stays unmarked.
    expected = {
        **original,
        "evidence": [
            {"ref": "transcripts/2026-09-15-standup#turn-14", "relation": "stated", "dangling": True},
            {"ref": "https://wiki.example.com/team/process", "relation": "observed", "dangling": True},
        ],
    }
    for name, value in expected.items():
        assert back[name] == value, name


@pytest.mark.parametrize("body", ["", "no final newline", "\n\n  spaced  \n\n", "---\nlooks: like frontmatter\n---\n", "unicode: café 日本語\n"])
def test_bodies_come_back_exactly(make_vault, tmp_path, body):
    src = tmp_path / "in"
    manifest_for(src, "store:a")
    write_record(src, "r", {"identifier": "b", "media_type": "text/plain", "created_at": "2026-01-01T00:00:00Z", "body": body})
    v = make_vault()
    import_directory(v, src)
    assert import_directory(v, src)["memories"][0]["action"] == "unchanged"
    export_vault(v, tmp_path / "out")
    back = records_by_id(tmp_path / "out")["b"]
    assert back["body"] == body and back["media_type"] == "text/plain"
    assert "title" not in back and "protocol_version" not in back


def test_two_origins_with_one_identifier_stay_unique_in_an_export(make_vault, tmp_path):
    v = make_vault()
    for origin, name in (("store:a", "a"), ("store:b", "b")):
        d = tmp_path / name
        manifest_for(d, origin)
        write_record(d, "r", {"identifier": "MEMORY.md", "path": "MEMORY.md", "media_type": "text/markdown",
                              "created_at": "2026-01-01T00:00:00Z", "body": f"from {origin}\n"})
        import_directory(v, d)
    result = export_vault(v, tmp_path / "out")
    assert len(records_by_id(tmp_path / "out")) == 2
    assert any("identifier_collision_used_node_id:MEMORY.md" in c for e in result.report["memories"] for c in e.get("changes", []))
