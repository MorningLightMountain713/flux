#!/usr/bin/env bash
# fetch-flux-mesh-deb.sh [ARCH...]
#
# Puts the flux-mesh deb test-infra/flux-mesh.pin names into test-infra/flux-mesh-debs/,
# where the fluxos image's build takes it, for each ARCH (amd64 by default). The
# release is on the private RunOnFlux/flux-mesh, so this runs where `gh` is signed
# in; the directory is then copied to the clone that builds the images. A deb that
# does not match its pinned sha256 is removed and the script fails.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=flux-mesh.pin
source "$here/flux-mesh.pin"
out="$here/flux-mesh-debs"
mkdir -p "$out"
if command -v sha256sum >/dev/null 2>&1; then HASH=sha256sum; else HASH="shasum -a 256"; fi

for arch in "${@:-amd64}"; do
  case "$arch" in
    amd64) want="$FLUX_MESH_SHA256_AMD64" ;;
    arm64) want="$FLUX_MESH_SHA256_ARM64" ;;
    *) echo "no pinned flux-mesh for architecture $arch" >&2; exit 1 ;;
  esac
  deb="flux-mesh_${FLUX_MESH_VERSION}-1_${arch}.deb"
  if [ ! -f "$out/$deb" ]; then
    gh release download "v${FLUX_MESH_VERSION}" -R RunOnFlux/flux-mesh -p "$deb" -D "$out"
  fi
  got="$($HASH "$out/$deb" | cut -d' ' -f1)"
  if [ "$got" != "$want" ]; then
    rm -f "$out/$deb"
    echo "$deb is $got; flux-mesh.pin says $want" >&2
    exit 1
  fi
  echo "$out/$deb"
done
