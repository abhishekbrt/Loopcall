#!/usr/bin/env bash
# Download the pinned LiveKit server binary into tools/ (gitignored).
# Idempotent: skips the download when tools/livekit-server already exists,
# is executable, and reports the pinned version. Downloaded tarballs are
# SHA256-verified before extraction.
set -euo pipefail

VERSION="1.14.0"
URL="https://github.com/livekit/livekit/releases/download/v${VERSION}/livekit_${VERSION}_linux_amd64.tar.gz"
# SHA256 of livekit_1.14.0_linux_amd64.tar.gz. Source: GitHub release asset
# digest for livekit/livekit v1.14.0 (gh api .../releases/tags/v1.14.0),
# cross-checked against sha256sum of a locally held tarball — they agree.
EXPECTED_SHA256="9e1e8fccab70d0b5c0c9a507e94d0935fa8aead7aeef9bb4140a1127a1af793b"

ARCH="$(uname -m)"
if [[ "${ARCH}" != "x86_64" ]]; then
  echo "error: this script only supports x86_64 Linux (detected architecture '${ARCH}'); download livekit_${VERSION} for your platform from https://github.com/livekit/livekit/releases/tag/v${VERSION}" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TOOLS_DIR="${ROOT_DIR}/tools"
BINARY="${TOOLS_DIR}/livekit-server"

mkdir -p "${TOOLS_DIR}"

if [[ -x "${BINARY}" ]]; then
  INSTALLED_VERSION="$("${BINARY}" --version 2>/dev/null || true)"
  if [[ "${INSTALLED_VERSION}" == *"${VERSION}"* ]]; then
    echo "livekit-server ${VERSION} already present at ${BINARY}, skipping download"
    exit 0
  fi
  echo "Existing ${BINARY} does not report version ${VERSION} (got: '${INSTALLED_VERSION}'); re-downloading"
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

echo "Verifying SHA256 checksum ..."
if ! echo "${EXPECTED_SHA256}  ${ARCHIVE}" | sha256sum -c -; then
  echo "error: SHA256 checksum mismatch for ${ARCHIVE} (expected ${EXPECTED_SHA256}); refusing to extract" >&2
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
