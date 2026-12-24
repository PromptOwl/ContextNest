#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Builds the pinned test image and runs the pytest suite in it. Nothing runs on the host.
# HOME is out/home in this checkout (gitignored). The container runs as the calling user.
#
# Optional: OMP_CONFORMANCE_KIT=/path/to/kit, the directory of the OMP v0.6 conformance kit
# that holds schema/ and run.py. It is mounted read-only; without it the kit tests skip.
set -eu
cd "$(dirname "$0")/.."
docker build -q -t omp-ctx-adapter:test -f docker/Dockerfile . >/dev/null
mkdir -p out/home
if [ -n "${OMP_CONFORMANCE_KIT:-}" ]; then
  kit=$(cd "$OMP_CONFORMANCE_KIT" && pwd)
  exec docker run --rm --user "$(id -u):$(id -g)" -e HOME=/out/home -v "$PWD/out:/out" \
    -e OMP_CONFORMANCE_KIT=/kit -v "$kit:/kit:ro" omp-ctx-adapter:test pytest -p no:cacheprovider "$@"
fi
exec docker run --rm --user "$(id -u):$(id -g)" -e HOME=/out/home -v "$PWD/out:/out" \
  omp-ctx-adapter:test pytest -p no:cacheprovider "$@"
