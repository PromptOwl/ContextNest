# SPDX-License-Identifier: Apache-2.0
# Test image. Public base images, pinned by digest. Python for the adapter, Node for ctx.
# ctx (@promptowl/contextnest-cli 3.6.0, a separate AGPL program) is installed from npm with a
# lockfile (integrity hashes) and no lifecycle scripts.
FROM node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS node
FROM python:3.12-slim-bookworm@sha256:935c3c5b12357a7e10caa9c1e6ca5692344d97cf229832ef584be2cec9fc03df
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
WORKDIR /opt/ctx
COPY docker/ctx.package.json package.json
COPY docker/ctx.package-lock.json package-lock.json
RUN npm ci --ignore-scripts --no-audit --no-fund && ln -s /opt/ctx/node_modules/.bin/ctx /usr/local/bin/ctx
WORKDIR /app
# Hash-pinned, wheels only: pip runs no package build code. Includes `mcp` for the live test.
COPY docker/requirements.lock /tmp/requirements.lock
RUN pip install --no-cache-dir --require-hashes --only-binary :all: -r /tmp/requirements.lock
COPY pyproject.toml README.md LICENSE ./
COPY src ./src
RUN pip install --no-cache-dir --no-deps --no-build-isolation .
COPY fixtures ./fixtures
COPY tests ./tests
# conftest.py refuses to run without this, so the suite never touches a real vault on a host.
ENV OMP_CTX_TEST_CONTAINER=1
CMD ["pytest"]
