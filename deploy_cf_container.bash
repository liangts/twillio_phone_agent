#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME_DIR="${ROOT_DIR}/cf-runtime"
SECRETS_FILE="${ROOT_DIR}/.env"
EXTRA_SECRETS_FILE="${ROOT_DIR}/.env.cloudflare-runtime"
TMP_SECRETS_FILE=""

cleanup() {
  if [[ -n "${TMP_SECRETS_FILE}" && -f "${TMP_SECRETS_FILE}" ]]; then
    rm -f "${TMP_SECRETS_FILE}"
  fi
}

trap cleanup EXIT

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required" >&2
  exit 1
fi

docker info >/dev/null

if [[ ! -f "${SECRETS_FILE}" ]]; then
  echo "missing ${SECRETS_FILE}" >&2
  exit 1
fi

TMP_SECRETS_FILE="$(mktemp)"
cat "${SECRETS_FILE}" > "${TMP_SECRETS_FILE}"

if [[ -f "${EXTRA_SECRETS_FILE}" ]]; then
  printf '\n' >> "${TMP_SECRETS_FILE}"
  cat "${EXTRA_SECRETS_FILE}" >> "${TMP_SECRETS_FILE}"
fi

if [[ ! -d "${RUNTIME_DIR}/node_modules" ]]; then
  npm --prefix "${RUNTIME_DIR}" install
fi

npx --prefix "${RUNTIME_DIR}" wrangler secret bulk "${TMP_SECRETS_FILE}" \
  --config "${RUNTIME_DIR}/wrangler.jsonc"

npx --prefix "${RUNTIME_DIR}" wrangler deploy \
  --config "${RUNTIME_DIR}/wrangler.jsonc" \
  --containers-rollout immediate \
  "$@"
