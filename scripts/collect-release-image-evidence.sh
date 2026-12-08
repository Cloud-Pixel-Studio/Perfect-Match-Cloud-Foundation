#!/usr/bin/env bash
set -euo pipefail

env_file=${1:?Usage: collect-release-image-evidence.sh ENV_FILE SOURCE_SHA RUN_ID}
source_sha=${2:?Missing source SHA}
run_id=${3:?Missing workflow run ID}
candidate_sha=${PMC_RELEASE_IMAGE_TAG:-}
output=artifacts/release-image-evidence.json
mkdir -p artifacts
# Do not permit an accidentally overlapping input/output path.
python3 - "$env_file" "$output" <<'PY'
import sys
from pathlib import Path
if Path(sys.argv[1]).resolve() == Path(sys.argv[2]).resolve():
    raise SystemExit('environment file must not overlap release evidence')
PY
rm -f "$output"
if [[ -n "$candidate_sha" && "$candidate_sha" != "$source_sha" ]]; then
  echo 'Patched runtime tag does not match the source under review.' >&2
  exit 1
fi

# The full rendered Compose configuration may contain credentials. Keep it in
# the pipe; write only validated public image references to the evidence folder.
docker compose --env-file "$env_file" config --format json |
  python3 -c 'import json,sys; sys.path.insert(0,"scripts"); from release_image_evidence import compose_vendor_references; json.dump(compose_vendor_references(json.load(sys.stdin),sys.argv[1]),sys.stdout)' "$candidate_sha" \
  > artifacts/vendor-image-references.json
vendor_line=$(python3 -c 'import json; r=json.load(open("artifacts/vendor-image-references.json")); print(" ".join(r[n] for n in ("seaweedfs","keycloak","clamav")))')
read -r seaweedfs_image keycloak_image clamav_image <<< "$vendor_line"

if [[ -n "$candidate_sha" ]]; then
  # Include the bootstrap and migration containers after their one-shot runs.
  for service in api web postgres database-bootstrap migrate identity-bootstrap \
    seaweedfs keycloak clamav clamav-database-bootstrap; do
    case "$service" in
      api|database-bootstrap|migrate|identity-bootstrap) expected_reference=pmcloud-api:${source_sha} ;;
      web) expected_reference=pmcloud-web:${source_sha} ;;
      postgres) expected_reference=pmcloud-postgres:local ;;
      seaweedfs) expected_reference=$seaweedfs_image ;;
      keycloak) expected_reference=$keycloak_image ;;
      clamav|clamav-database-bootstrap) expected_reference=$clamav_image ;;
    esac
    container=$(docker compose --env-file "$env_file" ps --all -q "$service")
    if [[ ! "$container" =~ ^[a-f0-9]{12,64}$ ]]; then
      echo "Expected exactly one CI container for $service." >&2
      exit 1
    fi
    actual_id=$(docker inspect --type container --format '{{.Image}}' "$container")
    expected_id=$(docker image inspect --format '{{.Id}}' "$expected_reference")
    if [[ ! "$expected_id" =~ ^sha256:[a-f0-9]{64}$ || "$actual_id" != "$expected_id" ]]; then
      echo "CI container image differs from the scanned candidate for $service." >&2
      exit 1
    fi
  done
fi

docker image inspect "pmcloud-api:${source_sha}" "pmcloud-web:${source_sha}" pmcloud-postgres:local \
  "$seaweedfs_image" "$keycloak_image" "$clamav_image" |
  python3 -c 'import json,sys; keys=("Id","Os","Architecture","RepoTags","RepoDigests"); json.dump([{k:r.get(k) for k in keys} for r in json.load(sys.stdin)],sys.stdout)' \
  > artifacts/scanned-images.json
python3 scripts/release_image_evidence.py \
  --inspection artifacts/scanned-images.json \
  --scan-started-at artifacts/image-scan-started-at.txt \
  --source-sha "$source_sha" --run-id "$run_id" \
  --report api "pmcloud-api:${source_sha}" artifacts/trivy-api-image.json \
  --report web "pmcloud-web:${source_sha}" artifacts/trivy-web-image.json \
  --report postgres pmcloud-postgres:local artifacts/trivy-postgres-image.json \
  --report seaweedfs "$seaweedfs_image" artifacts/trivy-seaweedfs-image.json \
  --report keycloak "$keycloak_image" artifacts/trivy-keycloak-image.json \
  --report clamav "$clamav_image" artifacts/trivy-clamav-image.json \
  --output "$output"
