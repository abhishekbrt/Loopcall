#!/usr/bin/env bash
# Placeholder guard for the production deploy (docs/DEPLOYMENT.md §4).
#
# Verifies, BEFORE any `docker compose up`:
#   1. deploy/.env.production exists and sets non-empty DOMAIN,
#      LIVEKIT_API_KEY and LIVEKIT_API_SECRET (secret >= 32 chars);
#   2. no CHANGE_ME placeholder remains in .env.production (app side —
#      compose ${VAR:?} only catches *empty* values, not unedited
#      template values);
#   3. the rendered deploy/livekit.generated.yaml and
#      deploy/caddy.generated.yaml exist and contain no CHANGE_ME and no
#      unexpanded ${...} placeholders (LiveKit/Caddy side).
#
# Output: offending file:line pairs for placeholder hits (those lines hold
# only template placeholders by definition), plus key names / lengths —
# secret VALUES are never printed. Exit 1 if anything fails, 0 if clean.
#
# Usage: deploy/check-env.sh [env_file] [livekit_generated] [caddy_generated]
# (args default to the canonical paths relative to the repo root; the
# optional args exist so tests can point the script at /tmp copies.)
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${1:-${ROOT_DIR}/deploy/.env.production}"
LK_FILE="${2:-${ROOT_DIR}/deploy/livekit.generated.yaml}"
CADDY_FILE="${3:-${ROOT_DIR}/deploy/caddy.generated.yaml}"

fail=0
err() {
  printf 'check-env: %s\n' "$*" >&2
  fail=1
}

# Print "file:line" for every line matching $2 in $1 (content NOT printed).
report_hits() {
  local file="$1" pattern="$2" what="$3" line_no
  while IFS= read -r line_no; do
    [[ -n "${line_no}" ]] && err "${file}:${line_no}: ${what}"
  done < <(grep -n "${pattern}" "${file}" 2>/dev/null | cut -d: -f1 || true)
}

check_placeholders() {
  local file="$1" label="$2"
  if [[ ! -f "${file}" ]]; then
    err "${label} missing: ${file} (copy/render it first — see docs/DEPLOYMENT.md §4)"
    return 1
  fi
  report_hits "${file}" 'CHANGE_ME' 'CHANGE_ME placeholder remains (unedited template value?)'
}

check_rendered() {
  local file="$1" label="$2"
  if check_placeholders "${file}" "${label}"; then
    report_hits "${file}" '\${' 'unexpanded ${...} placeholder remains (render step missed?)'
  fi
}

# --- 1+2: env file (app side) -------------------------------------------------
if [[ -f "${ENV_FILE}" ]]; then
  report_hits "${ENV_FILE}" 'CHANGE_ME' 'CHANGE_ME placeholder remains (unedited template value?)'
  for key in DOMAIN LIVEKIT_API_KEY LIVEKIT_API_SECRET; do
    value="$(grep -E "^${key}=" "${ENV_FILE}" 2>/dev/null | head -n 1 | cut -d= -f2- || true)"
    value="${value%$'\r'}"
    value="${value#\"}"
    value="${value%\"}"
    value="${value#\'}"
    value="${value%\'}"
    if [[ -z "${value}" ]]; then
      err "${ENV_FILE}: ${key} is missing or empty"
    elif [[ "${key}" == "LIVEKIT_API_SECRET" && ${#value} -lt 32 ]]; then
      err "${ENV_FILE}: LIVEKIT_API_SECRET is only ${#value} chars (need >= 32; value not shown)"
    fi
  done
else
  err "env file missing: ${ENV_FILE} (cp deploy/.env.production.example deploy/.env.production — see docs/DEPLOYMENT.md §4)"
fi

# --- 3: rendered configs (LiveKit/Caddy side) ---------------------------------
check_rendered "${LK_FILE}" "rendered livekit config"
check_rendered "${CADDY_FILE}" "rendered caddy config"

if [[ "${fail}" -ne 0 ]]; then
  printf 'check-env: FAILED — fix the offenders above; do not run compose up yet.\n' >&2
  exit 1
fi
printf 'check-env: OK — no placeholders; .env.production + rendered configs ready (secret values not shown).\n'
exit 0
