#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 CONTAINER_ID IMAGE_CONFIG_ID EVIDENCE_JSON" >&2
  exit 2
fi
container=$1
config_id=$2
output=$3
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
# Keep JVM diagnostic logging out of the keytool PEM stream. The running JVM's
# trust store selection is checked separately through its own command line.
# Variables in the snippet are evaluated by the Bash process inside the container.
# shellcheck disable=SC2016
docker exec --env JAVA_TOOL_OPTIONS= "$container" /bin/bash -euc '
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
  test "$(readlink -f "$java_security/cacerts")" = /etc/pki/ca-trust/extracted/java/cacerts
  keytool -list -rfc -cacerts -storepass changeit
' > "$temporary/java-roots.pem"
docker exec "$container" cat /etc/pki/tls/certs/ca-bundle.crt > "$temporary/system-roots.pem"
python3 "$(dirname "$0")/keycloak_trust_evidence.py" --image-id "$config_id" \
  --java-store "$temporary/java-roots.pem" --system-bundle "$temporary/system-roots.pem" --output "$output"
