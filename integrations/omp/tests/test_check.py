# SPDX-License-Identifier: Apache-2.0
import json
import subprocess

import pytest
from conftest import KIT, ROOT, requires_kit, write_record

from omp_ctx.check import check_directory, errors, schema_path
from omp_ctx.mapping import BY_NAME, FIELDS

FIXTURES = ROOT / "fixtures"
VALID = KIT / "fixtures/minimal/valid" if KIT else None
INVALID = KIT / "fixtures/minimal/invalid" if KIT else None
KIT_EXPECTED = {f["file"]: f for f in json.loads((KIT / "fixtures/expected.json").read_text())["fixtures"]} if KIT else {}


@pytest.mark.parametrize("path", sorted(VALID.glob("*.json")) if KIT else [], ids=lambda p: p.stem)
def test_kit_valid_fixtures_pass(path):
    assert errors(json.loads(path.read_text())) == []


@pytest.mark.parametrize("path", sorted(INVALID.glob("*.json")) if KIT else [], ids=lambda p: p.stem)
def test_kit_invalid_fixtures_fail_where_the_kit_says(path):
    problems = errors(json.loads(path.read_text()))
    want = KIT_EXPECTED[f"minimal/invalid/{path.name}"]["pointer"]
    assert problems, path.name
    assert want in [p.split(": ", 1)[0] for p in problems], problems


@requires_kit
def test_kit_selftest_passes():
    proc = subprocess.run(["python", str(KIT / "run.py"), "selftest"], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stdout[-2000:]


@requires_kit
def test_bundled_schema_matches_the_kit():
    assert json.loads(schema_path().read_text()) == json.loads((KIT / "schema/memory-object.v0.6.minimal.schema.json").read_text())


def test_field_table_covers_section_3_2():
    spec_fields = {
        "identifier", "path", "title", "protocol_version", "media_type", "stub", "tags", "scope",
        "created_at", "valid_from", "valid_until", "version", "updated_at", "checksum",
        "provenance", "evidence", "links", "weight",
    }
    assert spec_fields | {"body"} <= set(BY_NAME)
    schema = json.loads(schema_path().read_text())
    assert set(schema["properties"]) == spec_fields | {"body"}
    assert set(schema["required"]) == {r.omp for r in FIELDS if r.tier == "required"}


def cli(*args):
    return subprocess.run(["omp-ctx", *map(str, args)], capture_output=True, text=True)


@requires_kit
def test_protocol_version_is_optional_and_its_format_is_open():
    assert "protocol_version" not in json.loads(schema_path().read_text())["required"]
    smallest = json.loads((VALID / "smallest.json").read_text())
    assert "protocol_version" not in smallest and errors(smallest) == []
    for value in ("0.6", "2026-11-06", "draft-6"):
        assert errors({**smallest, "protocol_version": value}) == []


@requires_kit
def test_cli_check(tmp_path):
    assert cli("check", VALID).returncode == 0
    result = cli("check", INVALID)
    assert result.returncode == 1 and "bad-media-type.json" in result.stdout
    assert json.loads(cli("check", INVALID, "--json").stdout)["ok"] is False
    empty = tmp_path / "empty"
    empty.mkdir()
    assert cli("check", empty).returncode == 1  # nothing checked is not a pass


def test_cli_end_to_end(seeded, make_vault, tmp_path):
    out = tmp_path / "out"
    result = cli("export", "--vault", seeded, "--out", out)
    assert result.returncode == 0, result.stderr
    assert cli("check", out).returncode == 0
    target = make_vault("target")
    first = cli("import", "--vault", target, "--in", out)
    assert first.returncode == 0, first.stderr
    second = cli("import", "--vault", target, "--in", out, "--report", tmp_path / "r.json")
    assert second.returncode == 0
    entries = json.loads((tmp_path / "r.json").read_text())["memories"]
    assert {e["action"] for e in entries} == {"unchanged"}


def test_cli_reports_a_bad_vault_cleanly(tmp_path):
    result = cli("export", "--vault", tmp_path, "--out", tmp_path / "o")
    assert result.returncode == 2 and "not a Context Nest vault" in result.stderr


@requires_kit
def test_duplicate_identifier_fails_check(tmp_path):
    for name in ("a", "b"):
        write_record(tmp_path, name, json.loads((VALID / "smallest.json").read_text()))
    failures = check_directory(tmp_path).failures
    assert any("duplicate" in p for ps in failures.values() for p in ps)


def test_thin_shape_is_rejected_on_purpose(make_vault, tmp_path):
    """Issue I-21's shape carries no created_at, so §3.2's required field is missing."""
    problems = errors(json.loads((FIXTURES / "other-shapes/attributes-record.json").read_text()))
    assert problems == ["(record): 'created_at' is a required property"]
