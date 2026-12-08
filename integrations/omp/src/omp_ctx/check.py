# SPDX-License-Identifier: Apache-2.0
"""Validate records against the minimal-profile schema of the v0.6 conformance kit.

Only that one schema file is bundled, in `schema/`. The rest of the kit (fixtures, proposal
overlays, runner) is optional and used by the tests when OMP_CONFORMANCE_KIT points at it."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

SCHEMA_NAME = "memory-object.v0.6.minimal.schema.json"
NOT_RECORDS = {"manifest.json", "export-report.json"}
TIMESTAMP_FIELDS = ("created_at", "valid_from", "valid_until", "updated_at")
_DT = re.compile(r"^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2}))?")


def schema_path() -> Path:
    return Path(__file__).resolve().parent / "schema" / SCHEMA_NAME


@lru_cache(maxsize=1)
def _validator() -> Draft202012Validator:
    schema = json.loads(schema_path().read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


def errors(record: Any) -> list[str]:
    """Readable schema errors for one record, plus timestamps that are not real dates (the
    kit's run.py does the same). Empty means it validates."""
    found = sorted(_validator().iter_errors(record), key=lambda e: list(map(str, e.absolute_path)))
    out = [f"{'/'.join(map(str, e.absolute_path)) or '(record)'}: {e.message[:200]}" for e in found]
    if isinstance(record, dict):
        stamps = [(f, record.get(f)) for f in TIMESTAMP_FIELDS]
        for i, c in enumerate(record.get("provenance") or []):
            if isinstance(c, dict):
                stamps.append((f"provenance/{i}/at", c.get("at")))
        for where, value in stamps:
            m = _DT.match(value) if isinstance(value, str) else None
            if m:
                try:
                    datetime(*(int(g or 0) for g in m.groups()))
                except ValueError as e:
                    out.append(f"{where}: not a real date/time ({e})")
    return out


def load_records(directory: Path) -> list[tuple[str, Any]]:
    """Records in a directory: memories/*.json, a memories.json list, or bare *.json files."""
    loaded: list[tuple[str, Any]] = []
    sub = directory / "memories"
    files = sorted(sub.glob("*.json")) if sub.is_dir() else []
    combined = directory / "memories.json"
    if not files and combined.is_file():
        data = json.loads(combined.read_text(encoding="utf-8"))
        items = data if isinstance(data, list) else [data]
        return [(f"memories.json[{i}]", item) for i, item in enumerate(items)]
    if not files:
        files = sorted(p for p in directory.glob("*.json") if p.name not in NOT_RECORDS)
    for path in files:
        try:
            loaded.append((path.name, json.loads(path.read_text(encoding="utf-8"))))
        except json.JSONDecodeError as e:
            loaded.append((path.name, {"__unreadable__": str(e)}))
    return loaded


@dataclass
class CheckResult:
    checked: int = 0
    failures: dict[str, list[str]] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return self.checked > 0 and not self.failures


def check_directory(directory: Path) -> CheckResult:
    result = CheckResult()
    seen: dict[str, str] = {}
    for name, record in load_records(directory):
        result.checked += 1
        problems = errors(record)
        identifier = record.get("identifier") if isinstance(record, dict) else None
        if isinstance(identifier, str):
            if identifier in seen:
                problems.append(f"identifier: duplicate of {seen[identifier]} (v0.6 1.3 requires uniqueness in one export)")
            seen.setdefault(identifier, name)
        if problems:
            result.failures[name] = problems
    return result
