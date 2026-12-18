#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}"

# shellcheck source=scripts/playwright-env.sh
source "${SCRIPT_DIR}/scripts/playwright-env.sh"
playwright_bootstrap_env ".env"

# Jenkins / cluster-dirs often set BRIDGE_* or CLUSTER_NAME+DOMAIN only.
detect_urls() {
  if [[ -z "${WEB_CONSOLE_URL:-}" ]]; then
    if [[ -n "${BRIDGE_BASE_ADDRESS:-}" ]]; then
      export WEB_CONSOLE_URL="${BRIDGE_BASE_ADDRESS}"
    elif [[ -n "${CLUSTER_NAME:-}" && -n "${CLUSTER_DOMAIN:-}" ]]; then
      export WEB_CONSOLE_URL="https://console-openshift-console.apps.${CLUSTER_NAME}.${CLUSTER_DOMAIN}"
      echo "ℹ️  Derived WEB_CONSOLE_URL=${WEB_CONSOLE_URL}"
    fi
  fi

  if [[ -z "${CLUSTER_URL:-}" && -n "${WEB_CONSOLE_URL:-}" ]]; then
    local apps_domain
    apps_domain=$(echo "${WEB_CONSOLE_URL}" | sed -n 's|.*console-openshift-console\.apps\.\(.*\)|\1|p' | sed 's|/$||')
    if [[ -n "${apps_domain}" ]]; then
      export CLUSTER_URL="https://api.${apps_domain}:6443"
      echo "ℹ️  Derived CLUSTER_URL=${CLUSTER_URL}"
    fi
  fi

  if [[ -n "${BRIDGE_KUBEADMIN_PASSWORD:-}" && -z "${OPENSHIFT_PASSWORD:-}" ]]; then
    export OPENSHIFT_PASSWORD="${BRIDGE_KUBEADMIN_PASSWORD}"
  fi
  if [[ -z "${OPENSHIFT_USERNAME:-}" ]]; then
    export OPENSHIFT_USERNAME="${OPENSHIFT_USERNAME:-kubeadmin}"
  fi
}

usage() {
  cat <<'EOF'
Usage: ./playwright-runner.sh <project> [args...]

Projects (kubeadmin):
  Gating | gating              @gating (default)
  Tier1  | tier1 | t1          @tier1
  Tier2  | tier2 | t2          @tier2
  Settings | settings          @cnv-settings

ON_QA (EnMaaS AI validate — all flags forwarded to on-qa-validate):
  on-qa | onqa | ON_QA
    ./playwright-runner.sh on-qa -V 5.1.0
    ./playwright-runner.sh on-qa -V 5.1.0 -t CNV-102889 --skip-bundle
    ./playwright-runner.sh on-qa --pr 5254 -V 5.1.0
    ./playwright-runner.sh on-qa --explore bootablevolumes --scenarios 3
    ./playwright-runner.sh on-qa --help

Local console — inline IS_LOCAL=1 wins over IS_LOCAL=0 in .env:
  IS_LOCAL=1 ./playwright-runner.sh gating --workers=4

CI debug harness (failures → skipped) — off by default; opt in with:
  CI_DEBUG=1 ./playwright-runner.sh gating --workers=4

Examples:
  ./playwright-runner.sh
  ./playwright-runner.sh gating --workers=4
  ./playwright-runner.sh tier1 --workers=4
EOF
}

PROJECT="${1:-Gating}"
if [[ $# -gt 0 ]]; then
  case "${1}" in
    -h | --help | help)
      usage
      exit 0
      ;;
    on-qa | onqa | ON_QA | OnQa)
      shift
      if [[ "${IS_LOCAL:-}" != "1" && "${IS_LOCAL:-}" != "true" ]]; then
        detect_urls
      fi
      export ON_QA_VALIDATE=1
      # playwright-cli mkdir's $HOME/.cache; Jenkins HOME=/home/jenkins is often not writable.
      if ! mkdir -p "${HOME:-/nonexistent}/.cache" 2>/dev/null; then
        export HOME="${WORKSPACE:-$(pwd)}/.on-qa-home"
        mkdir -p "${HOME}/.cache" "${HOME}/.config"
        export XDG_CACHE_HOME="${HOME}/.cache"
        export XDG_CONFIG_HOME="${HOME}/.config"
      fi
      exec npm run on-qa-validate -- "$@"
      ;;
    gating | Gating | tier1 | t1 | Tier1 | tier2 | t2 | Tier2 | settings | Settings)
      PROJECT="$1"
      shift
      ;;
    --*)
      PROJECT="Gating"
      ;;
    *)
      echo "Unknown project '${1}'." >&2
      usage >&2
      exit 1
      ;;
  esac
fi

# CI safety harness off by default (hard failures). Opt in with CI_DEBUG=1.
export CI_DEBUG="${CI_DEBUG:-0}"

case "${PROJECT}" in
  gating | Gating)
    PROJECT="Gating"
    ;;
  tier1 | t1 | Tier1)
    PROJECT="Tier1"
    ;;
  tier2 | t2 | Tier2)
    PROJECT="Tier2"
    ;;
  settings | Settings)
    PROJECT="Settings"
    ;;
esac

exec ./scripts/run-playwright.sh "--project=${PROJECT}" "$@"
