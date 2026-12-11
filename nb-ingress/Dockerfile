# syntax=docker/dockerfile:1

ARG GO_VERSION=1.26
ARG DEBIAN_VERSION=bookworm-slim

FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-bookworm AS builder

ARG TARGETOS=linux
ARG TARGETARCH
ARG VERSION=dev

ENV GOTOOLCHAIN=local

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY cmd/ ./cmd/
COPY internal/ ./internal/

RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-$(go env GOARCH)} \
    go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" \
    -o /out/nb-ingress ./cmd/nb-ingress

FROM debian:${DEBIAN_VERSION} AS runtime

LABEL org.opencontainers.image.source="https://github.com/davidliyutong/browsed" \
      org.opencontainers.image.licenses="MIT"

ARG APT_MIRROR=mirror.sjtu.edu.cn
ARG USE_APT_MIRROR=false

RUN set -eux; \
    if [ "${USE_APT_MIRROR}" = "true" ] && [ -n "${APT_MIRROR}" ]; then \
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
    apt-get install -y --no-install-recommends ca-certificates; \
    rm -rf /var/lib/apt/lists/*; \
    groupadd --gid 1000 ingress; \
    useradd --uid 1000 --gid 1000 --no-create-home --shell /usr/sbin/nologin ingress; \
    install -d -m 0700 -o 1000 -g 1000 /var/lib/netbird; \
    install -d -m 0770 -o 1000 -g 1000 /run/console

COPY --from=builder --chmod=0755 /out/nb-ingress /usr/local/bin/nb-ingress

USER 1000:1000

ENV NB_HOSTNAME=browsed-console \
    NB_STATE_DIR=/var/lib/netbird \
    INGRESS_LISTEN_ADDR=:80 \
    UPSTREAM_URL=unix:///run/console/http.sock

ENTRYPOINT ["/usr/local/bin/nb-ingress"]
