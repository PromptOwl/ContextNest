# SPDX-License-Identifier: Apache-2.0
"""`ctx` as a separate process. This package links nothing from Context Nest.

Every call runs with `CONTEXTNEST_VAULT_PATH` pinned and cwd set to the vault, because `ctx`
outside a vault falls back to a registered default vault. A path that is not a vault is
refused here, before `ctx` can do that.

The one thing `ctx` (3.6 and 3.7) has no command for is writing `metadata`, `derived_from` or
`uid`. See `patch_frontmatter`, the only direct write, which is why encrypted vaults are refused.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

import yaml

from .mapping import OWN_AGENT


class CtxError(RuntimeError):
    """`ctx` exited non-zero or returned something unexpected."""


@dataclass
class RawNode:
    id: str
    frontmatter: dict[str, Any]
    body: str


# The opening fence, then everything up to a closing fence on a line of its own. LF or CRLF;
# the closing fence may end the file.
_FRONTMATTER = re.compile(r"---\r?\n(.*?)^---[ \t]*(?:\r?\n|\Z)", re.S | re.M)


def split_document(text: str, *, required: bool = False) -> tuple[dict[str, Any], str]:
    """Frontmatter and body of a node file, as `ctx read --raw` prints it.

    Text without a frontmatter block is all body, unless `required`, when it is an error.
    """
    m = _FRONTMATTER.match(text)
    if m is None:
        if re.match(r"---\r?\n", text):
            raise CtxError("node has an unterminated frontmatter block")
        if required:
            raise CtxError("node has no frontmatter block")
        return {}, text
    frontmatter = yaml.safe_load(m.group(1)) or {}
    if not isinstance(frontmatter, dict):
        raise CtxError("node frontmatter is not a mapping")
    body = text[m.end():]
    return frontmatter, body[2:] if body.startswith("\r\n") else body.removeprefix("\n")


class Ctx:
    def __init__(
        self, vault: str | os.PathLike[str], *, ctx_bin: str | None = None, timeout: float = 120.0, agent: str = OWN_AGENT
    ) -> None:
        self.agent = agent
        self.vault = Path(vault).resolve()
        if not (self.vault / ".context" / "config.yaml").is_file():
            raise CtxError(f"{self.vault} is not a Context Nest vault (no .context/config.yaml)")
        if (self.vault / ".context" / "encryption.yaml").exists():
            # patch_frontmatter reads and writes node files directly: it would see ciphertext.
            raise CtxError(f"{self.vault} is an encrypted vault, which omp-ctx does not support yet")
        self.bin = ctx_bin or os.environ.get("CTX_BIN") or "ctx"
        if shutil.which(self.bin) is None:
            raise CtxError(f"`{self.bin}` not found. Install @promptowl/contextnest-cli.")
        self.timeout = timeout
        self.env = {**os.environ, "CONTEXTNEST_VAULT_PATH": str(self.vault)}
        self.env.pop("CONTEXTNEST_AGENT", None)

    def run(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        proc = subprocess.run(
            [self.bin, "--agent", self.agent, *args],
            cwd=self.vault, env=self.env, capture_output=True, text=True,
            timeout=self.timeout, stdin=subprocess.DEVNULL,
        )
        if check and proc.returncode != 0:
            raise CtxError(f"ctx {' '.join(args[:2])}: {(proc.stderr or proc.stdout).strip()}")
        return proc

    def _json(self, *args: str) -> Any:
        out = self.run(*args).stdout
        try:
            return json.loads(out)
        except json.JSONDecodeError as e:
            raise CtxError(f"expected JSON from ctx {args[0]}, got {out[:120]!r}") from e

    # reads
    def list_nodes(self, status: str | None = None) -> list[dict[str, Any]]:
        args = ["list", "--json", "--limit", "0"]
        return self._json(*(args + ["--status", status] if status else args))

    def read(self, node_id: str) -> RawNode:
        out = self.run("read", node_id, "--raw").stdout
        frontmatter, body = split_document(out.removesuffix("\n"))  # read adds one newline
        return RawNode(node_id, frontmatter, body)

    def history(self, node_id: str) -> list[dict[str, Any]]:
        proc = self.run("history", node_id, "--json", check=False)
        if proc.returncode != 0:
            return []  # a node that was never published has no history yet
        try:
            return json.loads(proc.stdout).get("versions", [])
        except json.JSONDecodeError:
            return []  # e.g. a file renamed outside ctx: ctx prints a notice, not JSON

    def review_on(self) -> bool:
        return self.run("config", "get", "review").stdout.strip() == "on"

    def held(self) -> set[str]:
        return {item["id"] for item in self._json("review", "list", "--json")}

    def exists(self, node_id: str) -> bool:
        return self._node_file(node_id).is_file()

    def file_time(self, node_id: str) -> str | None:
        path = self._node_file(node_id)
        if not path.is_file():
            return None
        stamp = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
        return stamp.isoformat(timespec="seconds").replace("+00:00", "Z")

    # writes. None of these pass --publish: with review on, ctx holds them for a person.
    def add(self, node_id: str, *, node_type: str, title: str, tags: list[str], body: str) -> None:
        with _body_file(body) as path:
            args = ["add", node_id, "--type", node_type, "--title", title, "--body-file", path]
            self.run(*(args + ["--tags", ",".join(tags)] if tags else args))

    def update(self, node_id: str, *, body: str, title: str | None = None, tags: list[str] | None = None) -> None:
        with _body_file(body) as path:
            args = ["update", node_id, "--body-file", path]
            if title is not None:
                args += ["--title", title]
            if tags is not None:
                args += ["--tags", ",".join(tags)]
            self.run(*args)

    def publish(self, node_id: str, message: str) -> None:
        self.run("publish", node_id, "-m", message)

    @contextmanager
    def undo_add_on_error(self, node_id: str) -> Iterator[None]:
        """Wrap the steps after `add`: if one fails, the half-made node is deleted, not left behind."""
        try:
            yield
        except BaseException:
            self.run("delete", node_id, "--yes", check=False)
            raise

    def patch_frontmatter(self, node_id: str, updates: dict[str, Any]) -> None:
        """Write frontmatter keys `ctx` has no command for, straight into the node file.

        This is the only direct write in the package. `ctx update` keeps these keys but cannot
        set them, and the draft's preservation rule needs `metadata.omp`. The caller runs
        `ctx publish` afterwards, so the change lands in version history; `ctx` hashes bodies
        only, so the checksum does not cover it. The read-modify-write holds `ctx`'s own vault
        write lock, so it never interleaves with a `ctx` write. Line endings are kept.
        """
        path = self._node_file(node_id)
        if not path.is_file():
            raise CtxError(f"{node_id} does not exist")
        with self._vault_lock():
            text = path.read_bytes().decode("utf-8")
            frontmatter, body = split_document(text, required=True)
            frontmatter.update(updates)
            nl = "\r\n" if text.startswith("---\r\n") else "\n"
            head = yaml.safe_dump(frontmatter, sort_keys=False, allow_unicode=True, width=1000).replace("\n", nl)
            tmp = path.with_name(f".{path.name}.tmp")
            tmp.write_bytes(f"---{nl}{head}---{nl}{nl}{body}".encode("utf-8"))
            tmp.replace(path)

    @contextmanager
    def _vault_lock(self) -> Iterator[None]:
        """`ctx`'s per-vault write lock (engine vault-lock.ts): an atomic mkdir of .versions/.lock,
        with an owner token, stolen once it has not been touched for 30 s. Works on Windows too."""
        lock = self.vault / ".versions" / ".lock"
        lock.parent.mkdir(exist_ok=True)
        token, deadline = str(uuid.uuid4()), time.monotonic() + 60
        while True:
            try:
                lock.mkdir()
                break
            except FileExistsError:
                try:
                    if time.time() - lock.stat().st_mtime > 30:
                        shutil.rmtree(lock, ignore_errors=True)
                        continue
                except FileNotFoundError:
                    continue
                if time.monotonic() > deadline:
                    raise CtxError("the vault write lock is held by another writer; retry") from None
                time.sleep(0.05)
        (lock / "owner").write_text(token, encoding="utf-8")
        try:
            yield
        finally:
            try:
                if (lock / "owner").read_text(encoding="utf-8") == token:
                    shutil.rmtree(lock, ignore_errors=True)
            except OSError:
                pass

    def _node_file(self, node_id: str) -> Path:
        path = (self.vault / f"{node_id}.md").resolve()
        if not path.is_relative_to(self.vault):
            raise CtxError(f"{node_id} is outside the vault")
        return path


class _body_file:
    """Bodies go through a file, never argv: no shell escaping, no argument length limit."""

    def __init__(self, body: str) -> None:
        self.body = body

    def __enter__(self) -> str:
        self.dir = tempfile.TemporaryDirectory(prefix="omp-ctx-")
        path = Path(self.dir.name) / "body.md"
        path.write_text(self.body, encoding="utf-8")
        return str(path)

    def __exit__(self, *exc: object) -> None:
        self.dir.cleanup()
