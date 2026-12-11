# syntax=docker/dockerfile:1

ARG DEBIAN_VERSION=bookworm-slim
ARG BASE_IMAGE=debian:${DEBIAN_VERSION}
FROM ${BASE_IMAGE}

LABEL org.opencontainers.image.source="https://github.com/davidliyutong/browsed" \
      org.opencontainers.image.licenses="MIT"

ARG TZ=UTC
ARG APT_MIRROR="deb.debian.org"
ARG USE_APT_MIRROR="false"

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=${TZ} \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    DISPLAY=:1 \
    HOME=/home/browser \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/dbus-session.sock \
    BROWSER_WIDTH=1440 \
    BROWSER_HEIGHT=900 \
    BROWSER_START_URL=about:blank \
    BROWSER_LOCALE=en-US

# Configure optional APT mirror (supports Debian Bookworm DEB822 and legacy sources.list)
# and install minimal GUI/VNC/supervision stack.
RUN set -eux; \
    if [ "${USE_APT_MIRROR}" != "false" ] && [ -n "${APT_MIRROR}" ]; then \
        mirror_host="${APT_MIRROR#http://}"; \
        mirror_host="${mirror_host#https://}"; \
        mirror_host="${mirror_host%/}"; \
        for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
            if [ -f "${f}" ]; then \
                sed -i "s|deb\.debian\.org|${mirror_host}|g; s|security\.debian\.org|${mirror_host}|g" "${f}"; \
            fi; \
        done; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        dbus-x11 \
        fonts-liberation \
        fonts-noto-cjk \
        fonts-noto-color-emoji \
        openbox \
        procps \
        supervisor \
        tigervnc-standalone-server \
        tigervnc-tools \
        tini \
        tzdata \
        x11-xserver-utils; \
    if [ -f "/usr/share/zoneinfo/${TZ}" ]; then \
        ln -snf "/usr/share/zoneinfo/${TZ}" /etc/localtime; \
        printf '%s\n' "${TZ}" > /etc/timezone; \
    fi; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/*

# Create non-root runtime user browser (uid=1000, gid=1000) and required directories.
RUN set -eux; \
    if id -u 1000 >/dev/null 2>&1; then \
        userdel -r "$(id -un 1000)"; \
    fi; \
    if getent group 1000 >/dev/null 2>&1; then \
        groupdel "$(getent group 1000 | cut -d: -f1)"; \
    fi; \
    groupadd --gid 1000 browser; \
    useradd --uid 1000 --gid 1000 --create-home --home-dir /home/browser --shell /bin/bash browser; \
    install -d -o browser -g browser -m 0755 \
        /home/browser/.config/openbox \
        /data/profile \
        /data/files/downloads \
        /data/files/uploads \
        /var/log/supervisor; \
    install -d -o root -g root -m 0755 /etc/browsed/prestart.d; \
    install -d -o browser -g browser -m 0770 /run/vnc; \
    install -d -o root -g root -m 1777 /tmp/.X11-unix

COPY rootfs/ /

RUN set -eux; \
    chmod 0755 \
        /usr/local/bin/browser-entrypoint.sh \
        /usr/local/bin/wait-for-x11.sh \
        /usr/local/bin/wait-for-dbus.sh \
        /usr/local/bin/start-xvnc.sh \
        /usr/local/bin/start-openbox.sh \
        /usr/local/bin/start-vncconfig.sh; \
    chown -R root:root /etc/browsed; \
    chown -R browser:browser /home/browser

USER browser:browser
WORKDIR /home/browser

ENTRYPOINT ["/usr/local/bin/browser-entrypoint.sh"]
