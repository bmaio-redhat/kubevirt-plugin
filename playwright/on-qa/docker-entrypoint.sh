#!/usr/bin/env bash
# ON_QA container entrypoint (local runs). Jenkins overrides command to sleep +
# copies /app/node_modules itself — see cnv vars/testsUtils.groovy.
set -euo pipefail

WORKSPACE="${ON_QA_WORKSPACE:-/workspace}"
cd "${WORKSPACE}"

if [[ ! -f package.json ]]; then
  echo "ERROR: ${WORKSPACE}/package.json missing — mount the kubevirt-plugin repo root at /workspace" >&2
  echo "  e.g. podman run -v \"\$PWD:/workspace:Z\" -w /workspace ..." >&2
  exit 1
fi

if [[ ! -d node_modules ]]; then
  if [[ -d /app/node_modules ]]; then
    echo "Copying node_modules from /app"
    cp -a /app/node_modules .
  else
    echo "node_modules missing — running npm ci --ignore-scripts ..."
    npm ci --ignore-scripts --no-audit
  fi
fi

if [[ "${ON_QA_INSTALL_BROWSERS:-}" == "1" ]]; then
  echo "ON_QA_INSTALL_BROWSERS=1 — installing chrome-for-testing for playwright-cli ..."
  playwright-cli install-browser chrome-for-testing
fi

if ! command -v playwright-cli >/dev/null 2>&1; then
  echo "ERROR: playwright-cli not on PATH (image build incomplete)" >&2
  exit 1
fi
if ! command -v oc >/dev/null 2>&1; then
  echo "ERROR: oc not on PATH (image build incomplete)" >&2
  exit 1
fi
if ! command -v rg >/dev/null 2>&1; then
  echo "ERROR: rg (ripgrep) not on PATH — locator codebase self-check needs it" >&2
  exit 1
fi

export ON_QA_VALIDATE=1
# Same path as Jenkins ENTRY_COMMAND / local: playwright-runner forwards all flags.
exec ./playwright-runner.sh on-qa "$@"
