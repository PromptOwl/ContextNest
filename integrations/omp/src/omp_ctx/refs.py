# SPDX-License-Identifier: Apache-2.0
"""Finding references in a body and deciding whether they resolve (draft v0.6, 3.5.5).

Two comparison rules apply, and they are kept apart:

- A reference that names a memory (a `links` target, an `evidence` ref) is an identifier.
  Identifiers compare as exact strings, code point by code point: no case folding, no
  trimming, no Unicode normalization (issue #30). `nodes/` and `.md` are ctx's own spellings
  of the same node id and are still accepted.
- A wiki link written in a body (`[[Some Title]]`) is ctx's authoring convention, which
  matches ids and titles without regard to case. It is used only for inline body links.
"""

from __future__ import annotations

import re
from typing import Callable, Iterable

_FENCE = re.compile(r"^(```|~~~).*?^\1\s*$", re.S | re.M)
_CODE = re.compile(r"`[^`\n]+`")
_WIKI = re.compile(r"\[\[([^\]|#\n]+)(?:[#|][^\]\n]*)?\]\]")
_URI = re.compile(r"contextnest://[^\s)\]>\"'`]+")


def inline_targets(body: str) -> list[str]:
    """Wiki links and contextnest:// URIs in a body, in order, code spans left out."""
    text = _CODE.sub("", _FENCE.sub("", body))
    hits = [(m.start(), m.group(1).strip()) for m in _WIKI.finditer(text)]
    hits += [(m.start(), m.group(0).rstrip(".,;:")) for m in _URI.finditer(text)]
    return list(dict.fromkeys(target for _, target in sorted(hits)))


def _bare(ref: str) -> str:
    ref = ref.removeprefix("contextnest://").split("?", 1)[0].split("#", 1)[0]
    ref = re.sub(r"@\d+$", "", ref)
    return ref.removesuffix(".md").strip("/")


class Resolver:
    """Resolves a reference against the ids and titles a reader can reach."""

    def __init__(self, ids: Iterable[str], titles: Iterable[str] = ()) -> None:
        self._exact: set[str] = set()
        self._loose: set[str] = set()
        for i in ids:
            self._exact.add(i)
            bare = _bare(i)
            for key in (bare, bare.removeprefix("nodes/")):
                self._exact.add(key)
            for key in (bare, bare.removeprefix("nodes/"), bare.rsplit("/", 1)[-1]):
                self._loose.add(key.lower())
        self._loose.update(t.strip().lower() for t in titles if t)

    def resolves(self, ref: str) -> bool:
        """Exact identifier comparison, for links and evidence (#30)."""
        if ref in self._exact:
            return True
        if "://" in ref and not ref.startswith("contextnest://"):
            return False
        bare = _bare(ref)
        if bare in self._exact:
            return True
        # contextnest://<nest>/<id>: the nest segment is not part of the local id
        if ref.startswith("contextnest://") and "/" in bare and not bare.startswith("nodes/"):
            return bare.split("/", 1)[1] in self._exact
        return False

    def resolves_wiki(self, ref: str) -> bool:
        """ctx's wiki-link convention, for links written inline in a body only."""
        if self.resolves(ref):
            return True
        if "://" in ref and not ref.startswith("contextnest://"):
            return False
        bare = _bare(ref).lower()
        if bare in self._loose:
            return True
        if ref.startswith("contextnest://") and "/" in bare and not bare.startswith("nodes/"):
            return bare.split("/", 1)[1] in self._loose
        return False


class LazyResolver:
    """A Resolver for one memory: a reference that names a node file resolves on a file check;
    anything else (a title, a dangling link) falls back to the full Resolver, built once."""

    def __init__(self, exists: Callable[[str], bool], full: Callable[[], Resolver]) -> None:
        self._exists, self._make, self._full = exists, full, None

    def _file(self, ref: str) -> bool:
        if "://" in ref and not ref.startswith("contextnest://"):
            return False
        bare = _bare(ref)
        if ref.startswith("contextnest://") and "/" in bare and not bare.startswith("nodes/"):
            bare = bare.split("/", 1)[1]  # contextnest://<nest>/<id>
        return self._exists("nodes/" + bare.removeprefix("nodes/"))

    def full(self) -> Resolver:
        if self._full is None:
            self._full = self._make()
        return self._full

    def resolves(self, ref: str) -> bool:
        return self._file(ref) or self.full().resolves(ref)

    def resolves_wiki(self, ref: str) -> bool:
        return self._file(ref) or self.full().resolves_wiki(ref)
