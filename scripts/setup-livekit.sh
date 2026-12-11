#!/usr/bin/env bash
# Download the pinned LiveKit server binary into tools/ (gitignored).
# Idempotent: skips the download when tools/livekit-server already exists
# and is executable.
set -euo pipefail

VERSION="1.14.0"
URL="https://github.com/livekit/livekit/releases/download/v${VERSION}/livekit_${VERSION}_linux_amd64.tar.gz"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TOOLS_DIR="${ROOT_DIR}/tools"
BINARY="${TOOLS_DIR}/livekit-server"

mkdir -p "${TOOLS_DIR}"

if [[ -x "${BINARY}" ]]; then
  echo "livekit-server ${VERSION} already present at ${BINARY}, skipping download"
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
ARCHIVE="${TMP_DIR}/livekit_${VERSION}_linux_amd64.tar.gz"

echo "Downloading ${URL} ..."
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "${URL}" -o "${ARCHIVE}"
elif command -v wget >/dev/null 2>&1; then
  wget -q "${URL}" -O "${ARCHIVE}"
else
  echo "error: curl or wget is required to download LiveKit" >&2
  exit 1
fi

echo "Extracting livekit-server into ${TOOLS_DIR} ..."
tar -xzf "${ARCHIVE}" -C "${TOOLS_DIR}"

# The release tarball normally contains ./livekit-server at its root; if a
# future tarball nests it, hoist the binary to tools/livekit-server.
if [[ ! -x "${BINARY}" ]]; then
  FOUND="$(find "${TOOLS_DIR}" -name 'livekit-server' -type f | head -n 1)"
  if [[ -z "${FOUND}" ]]; then
    echo "error: livekit-server not found in downloaded archive" >&2
    exit 1
  fi
  mv "${FOUND}" "${BINARY}"
fi

chmod +x "${BINARY}"
echo "Installed ${BINARY}"
