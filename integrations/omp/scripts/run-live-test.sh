#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Live runtime test: the official `mcp` Python client against omp-ctx-mcp over stdio, on a
# throwaway vault in out/runtime-vault. Runs in the test image as the calling user; the
# checkout is mounted read-only and only out/ is writable. Transcript: out/runtime-live-test.txt.
set -eu
cd "$(dirname "$0")/.."
docker build -q -t omp-ctx-adapter:test -f docker/Dockerfile . >/dev/null
mkdir -p out/home out/tmp
status=0
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/w/out/home -e TMPDIR=/w/out/tmp -e PYTHONPATH=/w/src \
  -v "$PWD:/w:ro" -v "$PWD/out:/w/out" -w /w omp-ctx-adapter:test \
  python scripts/runtime_live_test.py > out/runtime-live-test.txt || status=$?
cat out/runtime-live-test.txt
exit "$status"
