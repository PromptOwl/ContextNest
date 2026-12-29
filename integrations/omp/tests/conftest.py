# SPDX-License-Identifier: Apache-2.0
"""Every vault here is a throwaway, created by `ctx init` in pytest's tmp dir."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Callable

import pytest

from omp_ctx.check import load_records
from omp_ctx.ctxcli import Ctx

ROOT = Path(os.environ.get("OMP_CTX_ROOT", Path(__file__).resolve().parents[1]))
HERE = Path(__file__).resolve().parent
# The v0.6 conformance kit is optional: tests that need its fixtures or runner skip without it.
KIT = Path(os.environ["OMP_CONFORMANCE_KIT"]) if os.environ.get("OMP_CONFORMANCE_KIT") else None
requires_kit = pytest.mark.skipif(KIT is None, reason="OMP_CONFORMANCE_KIT not set; see README")

if shutil.which("ctx") is None:  # pragma: no cover
    pytest.exit("ctx is required. Run the suite with docker/Dockerfile.", returncode=2)
assert os.environ.get("OMP_CTX_TEST_CONTAINER") == "1", "run the suite in the container: see docker/run-tests.sh"


def run_ctx(vault: Path, *args: str) -> str:
    env = {**os.environ, "CONTEXTNEST_VAULT_PATH": str(vault)}
    proc = subprocess.run(["ctx", *args], cwd=vault, env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    assert proc.returncode == 0, proc.stderr or proc.stdout
    return proc.stdout


@pytest.fixture
def make_vault(tmp_path: Path) -> Callable[..., Path]:
    def make(name: str = "v", review: str = "off") -> Path:
        vault = tmp_path / name
        vault.mkdir()
        run_ctx(vault, "init", "-n", name, "-y")
        run_ctx(vault, "config", "set", "review", review)
        return vault

    return make


def edit_frontmatter(vault: Path, node: str, text: str) -> None:
    """Fixture setup only: ctx has no flag for these keys."""
    path = vault / f"{node}.md"
    path.write_text(path.read_text().replace("status:", f"{text}\nstatus:", 1))


@pytest.fixture
def seeded(make_vault: Callable[..., Path]) -> Path:
    """A vault with the shapes the tests care about."""
    v = make_vault("seeded")
    run_ctx(v, "add", "nodes/alpha", "--title", "Alpha note", "--tags", "pref,team-x", "--body", "See [[beta]] for why.")
    run_ctx(v, "add", "nodes/beta", "--title", "Beta", "--tags", "#ok", "--body", "Beta body.\n\n  indented\n")
    run_ctx(v, "add", "nodes/deep/gamma", "--title", "Gamma", "--type", "snippet", "--body", "Gamma points at [[nodes/nowhere]].")
    run_ctx(v, "add", "nodes/owned", "--title", "Owned", "--body", "first")
    run_ctx(v, "update", "nodes/owned", "--body", "second")
    run_ctx(v, "publish", "nodes/owned", "-a", "person@example.com", "-m", "signed")
    run_ctx(v, "add", "nodes/rich", "--title", "Rich", "--body", "Has more frontmatter.")
    edit_frontmatter(v, "nodes/rich", "metadata:\n  owners:\n    - pat\nderived_from:\n  - contextnest://nodes/beta\n  - https://example.com/source\nzone: internal")
    run_ctx(v, "publish", "nodes/rich", "-a", "person@example.com", "-m", "fm")
    return v


def records_by_id(directory: Path) -> dict[str, dict]:
    return {r["identifier"]: r for _, r in load_records(directory)}


def write_record(directory: Path, name: str, record: dict) -> None:
    (directory / "memories").mkdir(parents=True, exist_ok=True)
    (directory / "memories" / f"{name}.json").write_text(json.dumps(record))


def manifest_for(directory: Path, origin: str) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "manifest.json").write_text(json.dumps({"origin": origin}))


def actions(report: dict) -> list[tuple[str, str]]:
    return [(e["status"], e["action"]) for e in report["memories"]]


def node_ids(vault: Path) -> list[str]:
    return sorted(n["id"] for n in Ctx(vault).list_nodes())
