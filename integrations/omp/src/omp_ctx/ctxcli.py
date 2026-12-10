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
import contextlib
import random
import threading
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
        """Published versions, oldest first. [] only when ctx says the node has none (never
        published, e.g. held for review); any other failure raises."""
        out = self.run("history", node_id, "--json").stdout
        if out.startswith("No version history"):  # ctx prints this notice, not JSON, exit 0
            return []
        try:
            return json.loads(out)["versions"]
        except (json.JSONDecodeError, KeyError, TypeError) as e:
            raise CtxError(f"unexpected output from ctx history {node_id}: {out[:120]!r}") from e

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

    def _vault_lock(self) -> contextlib.AbstractContextManager[None]:
        """`ctx`'s own per-vault write lock, `.versions/.lock`. Not re-entrant and with no override:
        it cannot be held across a `ctx` call, because that `ctx` would wait on it."""
        return dir_lock(self.vault / ".versions" / ".lock", self.vault / ".omp" / "steal")

    def bridge_lock(self) -> contextlib.AbstractContextManager[None]:
        """omp-ctx's own write lock, `.omp/write.lock`: serializes omp-ctx writers on this vault
        across whole read-check-write sequences that run `ctx` in between. Other `ctx` writers
        do not take it."""
        return dir_lock(self.vault / ".omp" / "write.lock", self.vault / ".omp" / "steal")

    def _node_file(self, node_id: str) -> Path:
        path = (self.vault / f"{node_id}.md").resolve()
        if not path.is_relative_to(self.vault):
            raise CtxError(f"{node_id} is outside the vault")
        return path


# Mirrors the engine's packages/engine/src/vault-lock.ts and must be kept in step with it: atomic
# mkdir, owner token, heartbeat, the same timings. It differs in one place, the steal: the engine
# removes a stale lock and retries, so two waiters that both judged it stale can race (A removes
# it and takes a fresh lock, then B's late removal deletes A's live lock). Here a waiter first
# claims the stale lock's generation (its owner token, else its mtime) with an atomic mkdir of
# `<claims>/<name>-<generation>`; only the one claimant removes it, after checking it is still
# that generation. Claims are pruned once older than any waiter can be. A `ctx` process stealing
# `.versions/.lock` still uses the engine's steal.
STALE_S, HEARTBEAT_S, ACQUIRE_TIMEOUT_S, RETRY_S, CLAIM_TTL_S = 30.0, 10.0, 60.0, 0.04, 600.0


def _generation(lock: Path) -> str | None:
    """Which acquisition holds `lock` (its owner token, else its mtime); None if it is gone."""
    try:
        mtime = lock.stat().st_mtime_ns
    except FileNotFoundError:
        return None
    try:
        return "t" + (lock / "owner").read_text(encoding="utf-8").strip()
    except OSError:
        return f"m{mtime}"


def _stale(lock: Path) -> bool:
    try:
        return time.time() - lock.stat().st_mtime > STALE_S
    except FileNotFoundError:
        return False


def _steal(lock: Path, claims: Path) -> None:
    """Remove `lock` if it is stale, with at most one remover per stale generation."""
    generation = _generation(lock)  # read before the age, so a fresh lock is never judged by an old one's
    if generation is None or not _stale(lock) or not re.fullmatch(r"[A-Za-z0-9-]{1,80}", generation):
        return
    claims.mkdir(parents=True, exist_ok=True)
    for old in claims.iterdir():  # no waiter lives longer than ACQUIRE_TIMEOUT_S
        try:
            if time.time() - old.stat().st_mtime > CLAIM_TTL_S:
                old.rmdir()
        except OSError:
            pass
    try:
        (claims / f"{lock.name.lstrip('.')}-{generation}").mkdir()
    except FileExistsError:
        return  # another waiter is stealing this generation
    if _generation(lock) == generation and _stale(lock):
        shutil.rmtree(lock, ignore_errors=True)


@contextmanager
def dir_lock(lock: Path, claims: Path) -> Iterator[None]:
    """Hold the mkdir lock at `lock` for the block. Works on POSIX and Windows."""
    lock.parent.mkdir(parents=True, exist_ok=True)
    token, deadline = str(uuid.uuid4()), time.monotonic() + ACQUIRE_TIMEOUT_S
    while True:
        try:
            lock.mkdir()
            break
        except FileExistsError:
            _steal(lock, claims)
        except PermissionError:
            if os.name != "nt":  # Windows: the previous holder's lock is mid-removal
                raise
        if time.monotonic() > deadline:
            raise CtxError(f"{lock} is held by another writer; retry") from None
        time.sleep(RETRY_S + random.random() * RETRY_S)
    try:
        (lock / "owner").write_text(token, encoding="utf-8")
    except OSError:
        pass  # still exclusive; only the safe release is lost
    stop = threading.Event()

    def heartbeat() -> None:
        while not stop.wait(HEARTBEAT_S):
            try:
                os.utime(lock)
            except OSError:
                pass

    beat = threading.Thread(target=heartbeat, daemon=True)
    beat.start()
    try:
        yield
    finally:
        stop.set()
        beat.join()
        try:
            if (lock / "owner").read_text(encoding="utf-8") == token:
                shutil.rmtree(lock, ignore_errors=True)
        except OSError:
            pass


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
