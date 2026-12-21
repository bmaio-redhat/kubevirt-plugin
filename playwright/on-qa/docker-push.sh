#!/usr/bin/env bash
# Push ON_QA image to quay.io/bmaio/kubevirt-ui-onqa-tests (never E2E playwright-tests).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

REGISTRY="${QUAY_REGISTRY:-quay.io}"
USER="${QUAY_USERNAME:?Set QUAY_USERNAME in .env}"
PASS="${QUAY_PASSWORD:?Set QUAY_PASSWORD in .env}"
LOCAL="${ON_QA_LOCAL_IMAGE:-localhost/kubevirt-on-qa:latest}"
REPO="${QUAY_ON_QA_REPOSITORY:-bmaio/kubevirt-ui-onqa-tests}"
TAGS=(latest release-4.23)
IMAGE="${REGISTRY}/${REPO}"

if [[ "${REPO}" == *kubevirt-ui-playwright-tests* ]]; then
  echo "Refusing to push ON_QA into E2E repo ${REPO}" >&2
  exit 1
fi

echo "Pushing ${LOCAL} → ${IMAGE}:{${TAGS[*]}}"
podman login "${REGISTRY}" -u "${USER}" -p "${PASS}"
for tag in "${TAGS[@]}"; do
  podman tag "${LOCAL}" "${IMAGE}:${tag}"
  podman push "${IMAGE}:${tag}"
  echo "OK ${IMAGE}:${tag}"
done
