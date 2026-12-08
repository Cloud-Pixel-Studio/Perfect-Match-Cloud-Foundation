#!/usr/bin/env bash
set -euo pipefail

# This command shuts down the synthetic CI stack. There is no demo or
# production mode and no input for a remote daemon, data directory or project.
if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ||
      ${RUNNER_OS:-} != Linux || -n ${DOCKER_HOST:-} || -n ${DOCKER_CONTEXT:-} ||
      ! ${GITHUB_RUN_ID:-} =~ ^[1-9][0-9]*$ || ! ${GITHUB_RUN_ATTEMPT:-} =~ ^[1-9][0-9]*$ ||
      ! ${PMC_RELEASE_IMAGE_TAG:-} =~ ^[a-f0-9]{40}$ ]]; then
  echo "Restore rehearsal requires an isolated hosted Linux Actions run." >&2
  exit 1
fi
if [[ $(docker context show) != default || $(git rev-parse HEAD) != "$PMC_RELEASE_IMAGE_TAG" ]]; then
  echo "Restore rehearsal requires the local Docker daemon and exact tested checkout." >&2
  exit 1
fi

env_file=${RUNNER_TEMP:?}/pmcloud/dev.env
[[ -f "$env_file" && ! -L "$env_file" ]]
umask 077
rehearsal=$(mktemp -d "$RUNNER_TEMP/pmcloud-data-recovery.XXXXXXXX")
source_project=pmcloud
restored_project="pmcloud-restore-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
base=(docker compose --env-file "$env_file" -f docker-compose.yml -f infrastructure/ci/patched-vendors.compose.yml)
source=("${base[@]}" -p "$source_project")
target=("${base[@]}" -p "$restored_project" -f infrastructure/ci/recovery.compose.yml)
stateful=(postgres keycloak seaweedfs clamav)
volumes=(postgres_data keycloak_data seaweedfs_data clamav_data)
restore_started=false
cleanup() {
  if [[ "$restore_started" == true ]]; then
    "${target[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  rm -rf -- "$rehearsal"
}
trap cleanup EXIT

check_volume() {
  local project=$1 logical_name=$2 actual
  actual=$(docker volume inspect --format '{{.Driver}} {{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}}' "${project}_${logical_name}")
  if [[ "$actual" != "local $project $logical_name" ]]; then
    echo "Unexpected Compose volume identity for $logical_name." >&2
    return 1
  fi
  if [[ -n $(docker ps -q --filter "volume=${project}_${logical_name}") ]]; then
    echo "Volume $logical_name is still in use by a running container." >&2
    return 1
  fi
}

volume_helper=(
  docker run --rm --pull never --network none --read-only --user 0
  --cap-drop ALL --cap-add DAC_OVERRIDE --cap-add CHOWN --cap-add FOWNER --cap-add FSETID
)
probe=(uv run --project apps/api --no-sync python scripts/ci_recovery_probe.py "$env_file")
before=$("${probe[@]}")
[[ "$before" =~ ^[a-f0-9]{64}$ ]]

echo "Stopping synthetic writes and gracefully shutting down stateful services."
outage_start=$SECONDS
"${source[@]}" stop -t 45 api web
"${source[@]}" stop -t 45 "${stateful[@]}"
for service in "${stateful[@]}"; do
  cid=$("${source[@]}" ps --all -q "$service")
  [[ "$cid" =~ ^[a-f0-9]{12,64}$ ]]
  stopped=$(docker inspect --type container --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$cid")
  if [[ ! "$stopped" =~ ^exited\ (0|143)\ false$ ]]; then
    echo "Unclean shutdown for $service." >&2
    exit 1
  fi
done
check_volume "$source_project" postgres_data
# The database path is supplied by the image and evaluated inside the helper.
# shellcheck disable=SC2016
"${volume_helper[@]}" \
  --mount "type=volume,src=${source_project}_postgres_data,dst=/var/lib/postgresql,readonly,volume-nocopy" \
  --entrypoint sh pmcloud-postgres:local -ec 'status=$(LC_ALL=C pg_controldata "$PGDATA"); printf "%s\n" "$status" | grep -Eq "^Database cluster state:[[:space:]]+shut down$"'

for volume in "${volumes[@]}"; do
  check_volume "$source_project" "$volume"
  "${volume_helper[@]}" \
    --mount "type=volume,src=${source_project}_${volume},dst=/state,readonly,volume-nocopy" \
    --entrypoint tar pmcloud-postgres:local -C /state -czf - . > "$rehearsal/$volume.tar.gz"
done
(
  cd "$rehearsal"
  sha256sum -- ./*.tar.gz > snapshots.sha256
  # A mismatched checksum must be rejected before creating any target volume.
  printf '%064d  ./postgres_data.tar.gz\n' 0 > mismatched.sha256
  if sha256sum --check --strict --status mismatched.sha256; then
    echo "Snapshot checksum accepted mismatched evidence." >&2
    exit 1
  fi
  sha256sum --check --strict --status snapshots.sha256
)

if [[ -n $(docker volume ls -q --filter "label=com.docker.compose.project=$restored_project") ||
      -n $(docker ps -aq --filter "label=com.docker.compose.project=$restored_project") ]]; then
  echo "Restore target must be a fresh Compose project." >&2
  exit 1
fi
restore_start=$SECONDS
restore_started=true
echo "Restoring verified snapshots into a fresh project."
"${target[@]}" up --no-start --no-deps --no-build --pull never "${stateful[@]}" api web
for service in "${stateful[@]}" api web; do
  source_cid=$("${source[@]}" ps --all -q "$service")
  target_cid=$("${target[@]}" ps --all -q "$service")
  [[ "$source_cid" =~ ^[a-f0-9]{12,64}$ && "$target_cid" =~ ^[a-f0-9]{12,64}$ ]]
  source_image=$(docker inspect --type container --format '{{.Image}}' "$source_cid")
  target_image=$(docker inspect --type container --format '{{.Image}}' "$target_cid")
  [[ "$source_image" =~ ^sha256:[a-f0-9]{64}$ && "$target_image" == "$source_image" ]]
done
for volume in "${volumes[@]}"; do
  check_volume "$restored_project" "$volume"
  # Inspect the destination from inside its private helper before writing.
  # shellcheck disable=SC2016
  "${volume_helper[@]}" -i \
    --mount "type=volume,src=${restored_project}_${volume},dst=/state,volume-nocopy" \
    --entrypoint sh pmcloud-postgres:local -ec \
    'test -z "$(ls -A /state)" && tar -C /state -xzpf -' < "$rehearsal/$volume.tar.gz"
done

# Skip all initializers so fixtures, identities and storage can only come
# from the recovered snapshots.
"${target[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 240 "${stateful[@]}"
"${target[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 180 api web
after=$("${probe[@]}")
[[ "$after" == "$before" ]]
restore_seconds=$((SECONDS - restore_start))
outage_seconds=$((SECONDS - outage_start))
jq -n --arg source "$PMC_RELEASE_IMAGE_TAG" --arg run "$GITHUB_RUN_ID" \
  --arg attempt "$GITHUB_RUN_ATTEMPT" --arg digest "$after" \
  --argjson restore "$restore_seconds" --argjson outage "$outage_seconds" \
  '{
    schema_version: 1, source_sha: $source, workflow_run_id: $run, workflow_run_attempt: $attempt,
    synthetic: true, production_authorized: false, snapshots_verified: true, mismatch_rejected: true,
    stores: ["postgresql", "keycloak-dev-file", "seaweedfs", "clamav-signatures"],
    business_fingerprint_sha256: $digest, restore_seconds: $restore, interruption_seconds: $outage,
    verified: ["same_service_images", "fresh_oidc_logins", "identity_signing_keys", "approved_revision_and_audit",
      "private_pdf_bytes_and_cache_policy", "anonymous_and_cross_tenant_denied"]
  }' > "$rehearsal/receipt.json"
mv -- "$rehearsal/receipt.json" artifacts/coordinated-recovery.json
printf 'Synthetic recovery verified in %s seconds from restore start.\n' "$restore_seconds"
