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
  Gating | gating              @gating (excludes @cnv-settings / @migration)
  Tier1  | tier1 | t1          @tier1
  Tier2  | tier2 | t2          @tier2
  Settings | settings          @cnv-settings
  Migrations | migrations      @migration
  auto                         all projects (pass through args)

Non-priv (test / test):
  Tier1NonPriv | tier1-nonpriv | t1-nonpriv
  Tier2NonPriv | tier2-nonpriv | t2-nonpriv

ON_QA (EnMaaS AI validate — all flags forwarded to on-qa-validate):
  on-qa | onqa | ON_QA
    ./playwright-runner.sh on-qa -V 5.0.z
    ./playwright-runner.sh on-qa -V 4.23.0 -t CNV-102889 --skip-bundle
    ./playwright-runner.sh on-qa --pr 5254 -V 4.23.0
    ./playwright-runner.sh on-qa --explore bootablevolumes --scenarios 3
    ./playwright-runner.sh on-qa --help

Local console — inline IS_LOCAL=1 wins over IS_LOCAL=0 in .env:
  IS_LOCAL=1 ./playwright-runner.sh gating --workers=4

CI debug harness (failures → skipped) — enabled by default via this runner:
  CI_DEBUG=0 ./playwright-runner.sh tier1 --workers=4   # hard failures

Examples:
  ./playwright-runner.sh gating --workers=4
  ./playwright-runner.sh tier1 --workers=4
  ./playwright-runner.sh tier2 --workers=4
  ./playwright-runner.sh settings --workers=1
  ./playwright-runner.sh migrations --workers=2
EOF
}

PROJECT="${1:-Gating}"
shift || true

case "${PROJECT}" in
  -h | --help | help)
    usage
    exit 0
    ;;
  on-qa | onqa | ON_QA | OnQa)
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
esac

# Opt-in harness: off for direct npx/scripts/run-playwright.sh; on for all runner tiers.
export CI_DEBUG="${CI_DEBUG:-1}"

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
  migrations | Migrations)
    PROJECT="Migrations"
    ;;
  tier1-nonpriv | t1-nonpriv | Tier1NonPriv)
    PROJECT="Tier1NonPriv"
    export NON_PRIV=1
    export TEST_USERNAME="${TEST_USERNAME:-test}"
    export TEST_PASSWORD="${TEST_PASSWORD:-test}"
    # EnvVariables.testUserPassword reads TEST_USER_PASSWORD first; keep both in sync.
    export TEST_USER_PASSWORD="${TEST_USER_PASSWORD:-$TEST_PASSWORD}"
    export TEST_IDP="${TEST_IDP:-test-users}"
    export HEADLESS="${HEADLESS:-true}"
    ;;
  tier2-nonpriv | t2-nonpriv | Tier2NonPriv)
    PROJECT="Tier2NonPriv"
    export NON_PRIV=1
    export TEST_USERNAME="${TEST_USERNAME:-test}"
    export TEST_PASSWORD="${TEST_PASSWORD:-test}"
    export TEST_USER_PASSWORD="${TEST_USER_PASSWORD:-$TEST_PASSWORD}"
    export TEST_IDP="${TEST_IDP:-test-users}"
    export HEADLESS="${HEADLESS:-true}"
    ;;
esac

if [[ "${PROJECT}" != "auto" ]]; then
  exec ./scripts/run-playwright.sh "--project=${PROJECT}" "$@"
fi

exec ./scripts/run-playwright.sh "$@"
