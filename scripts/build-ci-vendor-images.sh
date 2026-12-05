#!/usr/bin/env bash
set -euo pipefail

source_sha=${1:?Usage: build-ci-vendor-images.sh SOURCE_SHA}
if [[ $# -ne 1 || ! "$source_sha" =~ ^[0-9a-f]{40}$ || "$(git rev-parse HEAD)" != "$source_sha" ]]; then
  echo 'Vendor image build requires the checked-out source SHA.' >&2
  exit 1
fi

python3 scripts/check-third-party-image-pins.py
docker build --platform linux/amd64 --target corretto-evaluation --tag "pmcloud-keycloak:${source_sha}" \
  --file infrastructure/ci/keycloak-sqlite.Dockerfile .
for component in seaweedfs clamav; do
  docker build --platform linux/amd64 --target "$component" --tag "pmcloud-${component}:${source_sha}" \
    --file infrastructure/ci/patched-vendors.Dockerfile .
done
