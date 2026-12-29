# SPDX-License-Identifier: Apache-2.0
"""A thin, PROVISIONAL manifest.

The draft moved the manifest to a separate forthcoming proposal (v0.6 3.5.1, Notes D) and
this is working text only. This module writes the smallest thing an import needs, namely the origin,
and marks it provisional. Record logic must not depend on anything here but `origin`, so that
replacing this file is all the later proposal costs.
"""

from __future__ import annotations

import json
import time
import uuid
from pathlib import Path
from typing import Any

from . import PROTOCOL_VERSION
from .mapping import COMPARATOR

ORIGIN_FILE = Path(".omp") / "origin"
NOTE = "Provisional. Follows the working text in draft v0.6 Notes D, which a separate proposal will replace."


def store_origin(vault: Path) -> str:
    """ctx has no store id yet, so mint one once per vault and keep it beside the vault data.

    `.omp/origin` is not a node: `ctx verify`, `validate`, `list` and `index` do not see it.
    Creation is exclusive, so two first runs at once agree on one origin.
    """
    path = vault / ORIGIN_FILE
    path.parent.mkdir(exist_ok=True)
    origin = f"store:{uuid.uuid4()}"
    try:
        with path.open("x", encoding="utf-8") as f:
            f.write(origin + "\n")
        return origin
    except FileExistsError:
        pass
    for _ in range(50):  # the winner may not have written its line yet
        stored = path.read_text(encoding="utf-8").strip()
        if stored:
            return stored
        time.sleep(0.02)
    raise RuntimeError(f"{path} is empty")


def build(origin: str, exported_at: str, media_types: list[str], selection: str) -> dict[str, Any]:
    return {
        "provisional": True,
        "provisional_note": NOTE,
        "protocol_version": PROTOCOL_VERSION,
        "profiles": ["minimal"],
        "origin": origin,
        "exported_at": exported_at,
        "selection": selection,
        "intent": "copy",
        "version_comparator": COMPARATOR,
        "media_types": media_types,
    }


def read_origin(directory: Path) -> str | None:
    path = directory / "manifest.json"
    if not path.is_file():
        return None
    origin = json.loads(path.read_text(encoding="utf-8")).get("origin")
    return origin if isinstance(origin, str) and origin else None
