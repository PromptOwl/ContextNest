# SPDX-License-Identifier: Apache-2.0
"""omp-ctx: export, import and check."""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

from .check import check_directory
from .ctxcli import CtxError
from .exporter import ExportError, export_vault
from .importer import import_directory
from .uids import assign_uids


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="omp-ctx", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("export", help="write a vault's published nodes as memory records")
    p.add_argument("--vault", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--origin", help="override the store origin (default: minted once in <vault>/.omp/origin)")
    p.add_argument("--status", action="append", help="statuses to export, repeatable (default: published)")
    p.add_argument("--no-protocol-version", action="store_true", help="leave the optional protocol_version field out")
    p.add_argument("--force", action="store_true", help="replace records already in --out")

    p = sub.add_parser("import", help="write memory records into a vault, with a report")
    p.add_argument("--vault", type=Path, required=True)
    p.add_argument("--in", dest="source", type=Path, required=True)
    p.add_argument("--origin", help="the origin, when the directory has no manifest")
    p.add_argument("--report", type=Path, help="report path (default: <in>/reports/import-<time>.json)")
    p.add_argument("--restore-native", action="store_true",
                   help="trust this source: put node type and extra frontmatter back on the node")

    p = sub.add_parser("assign-uids", help="write a stable uid into local nodes that have none (opt-in)")
    p.add_argument("--vault", type=Path, required=True)
    p.add_argument("--dry-run", action="store_true")

    p = sub.add_parser("check", help="validate records against the JSON Schema")
    p.add_argument("directory", type=Path)
    p.add_argument("--json", action="store_true")
    return parser


def _tally(entries: list[dict]) -> str:
    return ", ".join(f"{n} {status}" for status, n in sorted(Counter(e["status"] for e in entries).items())) or "nothing"


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        if args.command == "export":
            result = export_vault(
                args.vault, args.out, origin=args.origin, statuses=tuple(args.status or ["published"]),
                protocol_version=not args.no_protocol_version, force=args.force,
            )
            print(f"exported: {_tally(result.report['memories'])}. Report: {args.out / 'export-report.json'}")
            return 0
        if args.command == "import":
            report = import_directory(
                args.vault, args.source, origin=args.origin,
                restore_native=args.restore_native, report_path=args.report,
            )
            print(f"imported: {_tally(report['memories'])}. Report: {report['report_path']}")
            for warning in report["warnings"]:
                print(f"warning: {warning}", file=sys.stderr)
            return 1 if any(e["status"] == "rejected" for e in report["memories"]) else 0
        if args.command == "assign-uids":
            assigned = assign_uids(args.vault, dry_run=args.dry_run)
            for a in assigned:
                print(f"{a['node']}: {a['uid']}")
            print(f"{'would assign' if args.dry_run else 'assigned'} {len(assigned)} uid(s)")
            return 0
        result = check_directory(args.directory)
        if args.json:
            print(json.dumps({"checked": result.checked, "ok": result.ok, "failures": result.failures}, indent=2))
        else:
            for name, problems in result.failures.items():
                for problem in problems:
                    print(f"{name}: {problem}")
            print(f"checked {result.checked}, {len(result.failures)} failed")
        return 0 if result.ok else 1
    except (CtxError, ExportError, OSError, ValueError) as e:
        print(f"omp-ctx: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
