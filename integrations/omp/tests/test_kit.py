# SPDX-License-Identifier: Apache-2.0
"""ctx, through this adapter, against the shared v0.6 conformance kit (OMP_CONFORMANCE_KIT).

Each test runs the kit's own runner on what the adapter produced, so a pass here is the
same result anyone gets from `python conformance/run.py`. None of it is a conformance
claim: the draft is not adopted.
"""

from __future__ import annotations

import importlib.util
import json
import unicodedata
from pathlib import Path

import pytest
from conftest import KIT, manifest_for, requires_kit, records_by_id, run_ctx, write_record

from omp_ctx.exporter import export_vault
from omp_ctx.importer import import_directory
from omp_ctx.mapping import EXTENSION, u1_checksum
from omp_ctx.refs import Resolver

kit = None
if KIT:
    _spec = importlib.util.spec_from_file_location("omp_kit", KIT / "run.py")
    kit = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(kit)


def fails(findings):
    return [str(f) for f in findings if f.level == "FAIL"]


def exported(vault: Path, out: Path) -> Path:
    export_vault(vault, out)
    return out / "memories"


@requires_kit
def test_export_passes_the_minimal_profile(seeded, tmp_path):
    memories = exported(seeded, tmp_path / "out")
    count, findings = kit.run_check(memories, "minimal", [])
    assert count >= 5 and fails(findings) == []


@requires_kit
def test_export_passes_the_proposal_overlays_it_follows(seeded, tmp_path):
    """Scalar version (I-4), path syntax (I-19), evidence shape (U-2)."""
    memories = exported(seeded, tmp_path / "out")
    _, findings = kit.run_check(memories, "minimal", ["I-4", "I-19", "U-2"])
    assert fails(findings) == []


def test_version_is_a_scalar_and_the_comparator_is_in_the_manifest(seeded, tmp_path):
    export_vault(seeded, tmp_path / "out")
    records = records_by_id(tmp_path / "out")
    versioned = [r for r in records.values() if "version" in r]
    assert versioned and all(isinstance(r["version"], int) for r in versioned)
    manifest = json.loads((tmp_path / "out/manifest.json").read_text())
    assert manifest["version_comparator"] == "integer" and manifest["protocol_version"] == "0.6"


@requires_kit
def test_a_signed_node_passes_the_audit_profile(seeded, tmp_path):
    """`ctx publish -a person@...` names a human, so that node's record is audit-shaped:
    provenance with kind human, version, and a U-1 checksum."""
    export_vault(seeded, tmp_path / "out")
    owned = records_by_id(tmp_path / "out")["nodes/owned"]
    assert owned["checksum"] == u1_checksum(owned)
    one = tmp_path / "one"
    write_record(one, "owned", owned)
    _, findings = kit.run_check(one / "memories", "audit", [])
    assert fails(findings) == []


@requires_kit
def test_unsigned_nodes_do_not_claim_the_audit_profile(make_vault, tmp_path):
    """ctx's default author names nobody, so provenance is left out (3.1.5) and the record
    honestly fails the audit profile. This is a ctx gap, not something to paper over."""
    v = make_vault()
    run_ctx(v, "add", "nodes/plain", "--title", "Plain", "--body", "No named author.")
    run_ctx(v, "publish", "nodes/plain", "-m", "x")
    export_vault(v, tmp_path / "out")
    record = records_by_id(tmp_path / "out")["nodes/plain"]
    assert "provenance" not in record
    _, findings = kit.run_check(tmp_path / "out/memories", "audit", [])
    assert any(f.pointer == "(record)" and f.level == "FAIL" for f in findings)


@requires_kit
def test_kit_records_round_trip_through_ctx(make_vault, tmp_path):
    """Every valid minimal fixture and the kit's round-trip set: import, export, compare."""
    src = tmp_path / "in"
    manifest_for(src, "https://kit.example.com")
    for path in sorted((KIT / "fixtures/minimal/valid").glob("*.json")) + sorted((KIT / "fixtures/roundtrip/in").glob("*.json")):
        write_record(src, path.stem, json.loads(path.read_text()))
    v = make_vault()
    report = import_directory(v, src)
    assert all(e["status"] in ("accepted", "transformed") for e in report["memories"]), report
    export_vault(v, tmp_path / "out")
    count, findings = kit.run_roundtrip(src / "memories", tmp_path / "out/memories")
    assert count == len(list((src / "memories").glob("*.json"))) and fails(findings) == []
    _, findings = kit.run_check(tmp_path / "out/memories", "minimal", [])
    assert fails(findings) == []


@pytest.mark.parametrize("path", sorted((KIT / "fixtures/minimal/invalid").glob("*.json")) if KIT else [], ids=lambda p: p.stem)
def test_kit_invalid_records_are_rejected_on_import(make_vault, tmp_path, path):
    src = tmp_path / "in"
    manifest_for(src, "https://kit.example.com")
    write_record(src, path.stem, json.loads(path.read_text()))
    v = make_vault()
    entry = import_directory(v, src)["memories"][0]
    assert entry["status"] == "rejected", entry


@requires_kit
def test_identifiers_compare_exactly(make_vault, tmp_path):
    """#30: MEMORY and Memory are two memories, and a reference to one never resolves to the
    other. Wiki links written in a body keep ctx's case-insensitive convention."""
    r = Resolver(["nodes/MEMORY"])
    assert r.resolves("nodes/MEMORY") and r.resolves("MEMORY") and r.resolves("contextnest://nodes/MEMORY")
    assert not r.resolves("nodes/memory") and not r.resolves("Memory")
    assert r.resolves_wiki("memory")
    nfd = unicodedata.normalize("NFD", "café")
    assert not Resolver(["nodes/café"]).resolves(f"nodes/{nfd}")

    v = make_vault()
    run_ctx(v, "add", "nodes/MEMORY", "--title", "Upper", "--body", "one")
    run_ctx(v, "add", "nodes/Memory", "--title", "Mixed", "--body", "two")
    export_vault(v, tmp_path / "out")
    ids = sorted(records_by_id(tmp_path / "out"))
    assert ids == ["nodes/MEMORY", "nodes/Memory"]
    _, findings = kit.run_check(tmp_path / "out/memories", "minimal", [])
    assert fails(findings) == [] and any("(#30)" in f.section for f in findings)


def test_reports_stay_out_of_the_record(seeded, make_vault, tmp_path):
    """#35: outcomes belong to the import or export, not to the memory object."""
    export_vault(seeded, tmp_path / "out")
    report_keys = {"action", "report", "reason", "changes", "local_id", "status"}
    for record in records_by_id(tmp_path / "out").values():
        assert not report_keys & set(record), record
    export_report = json.loads((tmp_path / "out/export-report.json").read_text())
    assert export_report["memories"] and all("status" in e for e in export_report["memories"])
    target = make_vault("target")
    report = import_directory(target, tmp_path / "out")
    assert report["memories"] and all("action" in e for e in report["memories"])
    for record in records_by_id(tmp_path / "out").values():
        assert not report_keys & set(record)


def test_store_status_travels_as_an_extension(seeded, tmp_path):
    """v0.6 parks `status` (I-14): it is not a standard field, so it rides in the extension."""
    export_vault(seeded, tmp_path / "out")
    for record in records_by_id(tmp_path / "out").values():
        assert "status" not in record
        assert record[EXTENSION]["status"] == "published"


def test_records_from_the_previous_adapter_still_import(make_vault, tmp_path):
    """`x_contextnest` (pre-I-21 name) is read as the extension."""
    src = tmp_path / "in"
    manifest_for(src, "https://old.example.com")
    write_record(src, "old", {
        "identifier": "old-1", "media_type": "text/markdown", "created_at": "2026-10-14T00:00:00Z",
        "body": "Written by v0.5 of the adapter.", "x_contextnest": {"type": "snippet"},
    })
    v = make_vault()
    import_directory(v, src)
    export_vault(v, tmp_path / "out")
    record = records_by_id(tmp_path / "out")["old-1"]
    assert record[EXTENSION]["type"] == "snippet" and "x_contextnest" not in record


def test_assigned_uids_survive_a_move(make_vault, tmp_path):
    """Adapter-layer stable identifier: after `omp-ctx assign-uids`, a moved node exports with
    the same identifier, so a receiver sees the same memory (origin plus identifier)."""
    from omp_ctx.uids import assign_uids

    v = make_vault()
    run_ctx(v, "add", "nodes/old-place", "--title", "Movable", "--body", "same memory")
    run_ctx(v, "publish", "nodes/old-place", "-m", "x")
    [assigned] = assign_uids(v)
    assert assign_uids(v) == []  # idempotent
    export_vault(v, tmp_path / "before")
    assert assigned["uid"] in records_by_id(tmp_path / "before")
    # ctx 3.6 `move` works on remote nests only; locally a move is a file rename.
    (v / "nodes/new-place.md").write_text((v / "nodes/old-place.md").read_text())
    (v / "nodes/old-place.md").unlink()
    run_ctx(v, "index")
    export_vault(v, tmp_path / "after")
    after = records_by_id(tmp_path / "after")
    assert list(after) == [assigned["uid"]] and after[assigned["uid"]]["path"] == "nodes/new-place.md"
