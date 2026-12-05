FROM quay.io/keycloak/keycloak:26.8.2-3@sha256:7e66a96e4739239070aeaf72e4c5decf0f7f682cfc725b9f7ea2b336eaba38b3 AS keycloak-base

FROM registry.access.redhat.com/ubi9/ubi:9.9@sha256:7e9e550cff08de263c70e4808b5d93d3cc9efd371e23e5ef2700919896696609 AS rpm-update
COPY --from=keycloak-base / /patched/
ADD --checksum=sha256:05db28a5bed8569e71f3a9259451c59f4c224238708e440ee7b93f06425d2529 https://cdn-ubi.redhat.com/content/public/ubi/dist/ubi9/9/x86_64/baseos/os/Packages/s/sqlite-libs-3.34.1-12.el9_9.x86_64.rpm /tmp/sqlite-libs.rpm
RUN --network=none set -eu; \
    rpmkeys --import /etc/pki/rpm-gpg/RPM-GPG-KEY-redhat-release; \
    rpmkeys --checksig --verbose /tmp/sqlite-libs.rpm > /tmp/signature-check; \
    grep -E 'Signature.*: OK$' /tmp/signature-check; \
    rpm --root /patched -q sqlite-libs | grep -Fx 'sqlite-libs-3.34.1-11.el9_8.x86_64'; \
    rpm --root /patched -qa > /tmp/packages-before; \
    rpm --root /patched -ql sqlite-libs > /tmp/files-before; \
    rpm --root /patched -U /tmp/sqlite-libs.rpm; \
    rpm --root /patched -q sqlite-libs | grep -Fx 'sqlite-libs-3.34.1-12.el9_9.x86_64'; \
    rpm --root /patched -qa > /tmp/packages-after; \
    sed '/^sqlite-libs-/d' /tmp/packages-before | sort > /tmp/other-packages-before; \
    sed '/^sqlite-libs-/d' /tmp/packages-after | sort > /tmp/other-packages-after; \
    test "$(sha256sum < /tmp/other-packages-before)" = "$(sha256sum < /tmp/other-packages-after)"; \
    while IFS= read -r path; do \
      if test ! -e "/patched$path" && test ! -L "/patched$path"; then printf '%s\n' "$path"; fi; \
    done < /tmp/files-before > /tmp/removed-sqlite-paths
USER 1000

FROM keycloak-base AS sqlite-runtime
USER 0
COPY --from=rpm-update /patched/ /
RUN --network=none --mount=type=bind,from=rpm-update,source=/tmp/removed-sqlite-paths,target=/tmp/removed-sqlite-paths \
    set -eu; \
    while IFS= read -r path; do \
      case "$path" in /usr/*) ;; *) exit 1 ;; esac; \
      if test -f "$path" || test -L "$path"; then rm -- "$path"; fi; \
    done < /tmp/removed-sqlite-paths
USER 1000
ENV KC_HEALTH_ENABLED=true
HEALTHCHECK --interval=8s --timeout=5s --start-period=30s --retries=24 \
    CMD ["/bin/bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/9000; printf 'GET /health/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' >&3; grep -q '200 OK' <&3"]

FROM scratch AS guava-download
ADD --checksum=sha256:b530942257fb935f8b2cfaa5f8eb5bd59c555fd8e8d01b8ce98912e077ea606c https://repo.maven.apache.org/maven2/com/google/guava/guava/33.7.2-jre/guava-33.7.2-jre.jar /guava.jar
USER 1000

FROM sqlite-runtime AS guava-evaluation
USER 0
# Quarkus's fast-jar classpath refers to this vendor path. The JAR metadata records 33.7.2-jre.
RUN --network=none test -f /opt/keycloak/lib/lib/main/com.google.guava.guava-33.6.0-jre.jar && \
    test ! -L /opt/keycloak/lib/lib/main/com.google.guava.guava-33.6.0-jre.jar
COPY --from=guava-download --chown=0:0 --chmod=0644 /guava.jar /opt/keycloak/lib/lib/main/com.google.guava.guava-33.6.0-jre.jar
USER 1000

FROM amazoncorretto:21-al2023-headless@sha256:ffc954d9f2bb0d7d3d1ff01ad420ec3f4d44334275b6e39002f60f365bf7e1a8 AS corretto-evaluation
RUN dnf upgrade -y --releasever=2023.12.20261204 \
    && dnf clean all \
    && ! getent passwd 1000 \
    && printf '%s\n' 'keycloak:x:1000:0:Keycloak:/opt/keycloak:/sbin/nologin' >> /etc/passwd
# Import only the application. The JVM, trust stores and system libraries come from signed AL2023 packages.
COPY --from=guava-evaluation /opt/keycloak /opt/keycloak
WORKDIR /opt/keycloak
ENV KC_RUN_IN_CONTAINER=true KC_HEALTH_ENABLED=true
USER 1000
EXPOSE 8080 8443 9000
ENTRYPOINT ["/opt/keycloak/bin/kc.sh"]
HEALTHCHECK --interval=8s --timeout=5s --start-period=30s --retries=24 \
    CMD ["/bin/bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/9000; printf 'GET /health/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' >&3; grep -q '200 OK' <&3"]

# Retain the SQLite-only baseline as the default. CI selects the candidate explicitly.
FROM sqlite-runtime AS sqlite-default
