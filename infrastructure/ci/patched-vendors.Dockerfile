FROM chrislusf/seaweedfs:4.56@sha256:01e431db4f26c46be5c9a038e52931e7a067066b4d1fa3cbf08f720481f8466d AS seaweedfs
RUN apk upgrade --no-cache busybox busybox-binsh libcrypto3 libssl3 ssl_client \
    && install -d -m 0755 -o seaweed -g seaweed /data
USER seaweed
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s CMD ["nc", "-z", "-w", "2", "127.0.0.1", "8333"]

FROM clamav/clamav:1.5.5@sha256:cc5dfc094ba3afcec914ce00a860e9263d24ac6625131fc69c943cdd2bae5f56 AS clamav
RUN apk upgrade --no-cache busybox busybox-binsh libcrypto3 libssl3 ssl_client \
    && install -d -m 0755 -o clamav -g clamav /var/lib/clamav /var/log/clamav \
    && sed -i -E '/^[#[:space:]]*SelfCheck([[:space:]]|$)/d' /etc/clamav/clamd.conf \
    && printf '\nSelfCheck 60\n' >> /etc/clamav/clamd.conf
USER clamav
ENTRYPOINT ["/init-unprivileged"]
HEALTHCHECK --start-period=6m CMD ["clamdcheck.sh"]
