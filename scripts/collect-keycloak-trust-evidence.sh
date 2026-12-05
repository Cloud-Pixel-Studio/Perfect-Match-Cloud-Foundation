#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 3 || $# -gt 4 ]]; then
  echo "Usage: $0 CONTAINER_ID IMAGE_CONFIG_ID EVIDENCE_JSON [ubi|debian]" >&2
  exit 2
fi
container=$1
config_id=$2
output=$3
case ${4:-ubi} in
  ubi)
    java_store=/etc/pki/ca-trust/extracted/java/cacerts
    system_bundle=/etc/pki/tls/certs/ca-bundle.crt
    ;;
  debian)
    java_store=/etc/ssl/certs/java/cacerts
    system_bundle=/etc/ssl/certs/ca-certificates.crt
    ;;
  *)
    echo 'Unknown Keycloak trust store layout.' >&2
    exit 2
    ;;
esac
if [[ ! $container =~ ^[0-9a-f]{64}$ || ! $config_id =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo 'Expected an exact container ID and image configuration digest.' >&2
  exit 2
fi
rm -f -- "$output"
if [[ $(docker inspect --format '{{.Image}}' "$container") != "$config_id" ]]; then
  echo 'The running Keycloak container does not match the scanned image.' >&2
  exit 1
fi

temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
# Variables in this snippet are evaluated by the Bash process inside the container.
# shellcheck disable=SC2016
docker exec "$container" /bin/bash -euc '
  test -z "${KC_TRUSTSTORE_PATHS:-}"
  if test -e /opt/keycloak/conf/truststores; then
    entries=$(ls -A /opt/keycloak/conf/truststores)
    test -z "$entries"
  fi
  test ! -e /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
  test ! -e /var/run/secrets/kubernetes.io/serviceaccount/service-ca.crt
  if grep -azq -- "-Djavax.net.ssl.trustStore" /proc/1/cmdline; then
    echo "The Java trust store was overridden." >&2
    exit 1
  else
    test "$?" = 1
  fi
  java_binary=$(readlink -f "$(command -v java)")
  java_security="${java_binary%/bin/java}/lib/security"
  test ! -e "$java_security/jssecacerts"
  test "$(readlink -f "$java_security/cacerts")" = "$1"
  keytool -list -rfc -cacerts -storepass changeit
' bash "$java_store" > "$temporary/java-roots.pem"
docker exec "$container" cat "$system_bundle" > "$temporary/system-roots.pem"
python3 "$(dirname "$0")/keycloak_trust_evidence.py" --image-id "$config_id" \
  --java-store "$temporary/java-roots.pem" --system-bundle "$temporary/system-roots.pem" --output "$output"
