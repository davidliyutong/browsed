# syntax=docker/dockerfile:1

ARG BASE_IMAGE=base-image
FROM ${BASE_IMAGE}

LABEL org.opencontainers.image.source="https://github.com/davidliyutong/browsed" \
      org.opencontainers.image.licenses="MIT"

USER root

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        chromium \
        chromium-l10n; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/*; \
    install -d -o browser -g browser -m 0755 /etc/chromium/policies/managed

COPY rootfs/ /

RUN set -eux; \
    chmod 0755 \
        /etc/browsed/prestart.d/10-chromium.sh \
        /usr/local/bin/start-chromium.sh; \
    chown root:root /etc/browsed/prestart.d/10-chromium.sh

ENV CHROMIUM_SANDBOX=false

USER browser:browser
WORKDIR /home/browser
