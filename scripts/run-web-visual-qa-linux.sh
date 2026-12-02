#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
playwright_image="mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f"
host_uid=$(id -u)
host_gid=$(id -g)

if [[ ${1:-} == --frontend-only ]]; then
  frontend_dir="${repo_root}/apps/web/.next/standalone/apps/web"
  results_dir="${repo_root}/artifacts/playwright/frontend-only"
  browser_port=${PMQMS_VISUAL_BROWSER_PORT:-3470}
  if [[ ! -f ${frontend_dir}/server.js || ! ${browser_port} =~ ^[1-9][0-9]{0,4}$ || ${browser_port} -gt 65535 ]]; then
    echo 'Build the frontend first and use a valid browser port.' >&2
    exit 2
  fi
  if curl --silent --max-time 2 http://127.0.0.1:3470/products >/dev/null; then
    echo 'Port 3470 is already serving an HTTP application.' >&2
    exit 2
  fi

  [[ -e ${frontend_dir}/.next/static ]] || ln -s ../../../../static "${frontend_dir}/.next/static"
  [[ -e ${frontend_dir}/public ]] || ln -s ../../../../public "${frontend_dir}/public"
  mkdir -p "$results_dir"

  HOSTNAME=127.0.0.1 PORT=3470 NEXT_TELEMETRY_DISABLED=1 node "${frontend_dir}/server.js" > "${results_dir}/server.log" 2>&1 &
  visual_server=$!
  trap 'kill "$visual_server" 2>/dev/null || true; wait "$visual_server" 2>/dev/null || true' EXIT
  ready=false
  for ((attempt = 0; attempt < 30; attempt++)); do
    if ! kill -0 "$visual_server" 2>/dev/null; then
      break
    fi
    if curl --fail --silent --max-time 2 http://127.0.0.1:3470/products >/dev/null; then
      ready=true
      break
    fi
    sleep 1
  done
  if [[ $ready != true ]]; then
    cat "${results_dir}/server.log" >&2
    exit 1
  fi

  docker run --rm --network host --user "${host_uid}:${host_gid}" \
    --env HOME=/tmp --env CI=true \
    --env "PLAYWRIGHT_BASE_URL=http://127.0.0.1:${browser_port}" \
    --mount "type=bind,source=${repo_root},target=/work,readonly" \
    --mount "type=bind,source=${results_dir},target=/work/artifacts/playwright" \
    --workdir /work/apps/web "$playwright_image" \
    ./node_modules/.bin/playwright test --update-snapshots=none \
      'e2e/.*\.frontend\.visual\.spec\.ts$' \
      'e2e/(company-directory|control-centers|customer-requirements|design-development|guided-journeys|products|qms-projects)\.experience\.spec\.ts$'
  exit 0
fi

env_file=${1:-"${HOME}/.config/pmcloud/dev.env"}
update=${2:-false}
# shellcheck disable=SC1090
source "$env_file"
export KEYCLOAK_USER_A_PASSWORD
export KEYCLOAK_OWNER_PASSWORD
export KEYCLOAK_MULTI_USER_PASSWORD

playwright_command="./node_modules/.bin/playwright test"
if [[ "$update" == "true" ]]; then
  playwright_command+=" --update-snapshots"
fi

if ! docker image inspect "$playwright_image" >/dev/null 2>&1; then
  docker pull "$playwright_image"
fi

docker run --rm \
  --network host \
  --env CI="${CI:-true}" \
  --env KEYCLOAK_USER_A_PASSWORD \
  --env KEYCLOAK_OWNER_PASSWORD \
  --env KEYCLOAK_MULTI_USER_PASSWORD \
  --env PLAYWRIGHT_API_URL="http://127.0.0.1:8000" \
  --env PLAYWRIGHT_BASE_URL="http://127.0.0.1:3000" \
  --mount "type=bind,source=${repo_root},target=/work" \
  --workdir /work/apps/web \
  "$playwright_image" \
  bash -lc "$playwright_command; status=\$?; chown -R ${host_uid}:${host_gid} /work/artifacts/playwright; exit \$status"
