# SPDX-License-Identifier: Apache-2.0
"""Credential pattern scan (working draft §8.6).

Reports which pattern matched and where, never the matched text. The patterns aim at
credential shapes, so a false positive is possible; an omitted memory is always reported,
so a person can look at it.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Iterator

_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("private_key_block", re.compile(r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----")),
    ("aws_access_key_id", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("github_token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b")),
    ("slack_token", re.compile(r"\bxox[abeoprs]-[A-Za-z0-9-]{10,}\b")),
    ("anthropic_key", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b")),
    ("openai_key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("huggingface_token", re.compile(r"\bhf_[A-Za-z0-9]{30,}\b")),
    ("stripe_key", re.compile(r"\b[sr]k_live_[A-Za-z0-9]{20,}\b")),
    ("contextnest_key", re.compile(r"\bcnst_[A-Za-z0-9_-]{16,}\b")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")),
    ("url_password", re.compile(r"\b[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s:@]{6,}@")),
    (
        "assigned_secret",
        re.compile(
            r"(?i)\b(?:password|passwd|pwd|secret|api[_-]?key|auth[_-]?token|access[_-]?token)"
            r"\b[\"']?\s*[:=]\s*[\"']?(?P<value>[^\s\"'`,;]{8,})"
        ),
    ),
)

_PLACEHOLDER = re.compile(r"(?i)^(?:[<{$%\[]|x{4,}|\*{3,}|\.{3}|your|example|changeme|redacted|placeholder)")


@dataclass(frozen=True)
class Finding:
    pattern: str
    field: str


def _walk(value: Any, where: str) -> Iterator[tuple[str, str]]:
    if isinstance(value, str):
        yield where, value
    elif isinstance(value, dict):
        for k, v in value.items():
            yield from _walk(v, f"{where}.{k}" if where else str(k))
    elif isinstance(value, (list, tuple)):
        for i, v in enumerate(value):
            yield from _walk(v, f"{where}[{i}]")


def scan(value: Any, where: str = "") -> list[Finding]:
    """Every credential pattern found in a value or nested structure, deduplicated."""
    found: dict[tuple[str, str], Finding] = {}
    for field, text in _walk(value, where):
        for name, pattern in _PATTERNS:
            for match in pattern.finditer(text):
                groups = match.groupdict()
                if "value" in groups and _PLACEHOLDER.match(groups["value"]):
                    continue
                found.setdefault((name, field), Finding(name, field))
                break
    return list(found.values())
