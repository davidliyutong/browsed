# browsed container build orchestration via docker buildx bake.
#
# Single source of truth for multi-arch (linux/amd64, linux/arm64) image builds
# and upstream toolchain/base-image version pins (managed by Renovate).
#
# Usage:
#   docker buildx bake --print                          # inspect resolved plan (JSON)
#   docker buildx bake --load --set '*.platform=linux/amd64' all
#   VERSION=v0.1.0 docker buildx bake --push all        # multi-arch build + push
#   docker buildx bake browsers                         # build browser-base + browser-chromium

# ---------------------------------------------------------------------------
# Top-level variables (env-overridable)
# ---------------------------------------------------------------------------

variable "REGISTRY"        { default = "ghcr.io" }
variable "AUTHOR"          { default = "davidliyutong" }
variable "NAME_PREFIX"     { default = "browsed" }
variable "VERSION"         { default = "latest" }
variable "STAGING_POSTFIX" { default = "" }

# Build environment & mirror configuration
variable "TZ"             { default = "UTC" }
variable "APT_MIRROR"     { default = "mirror.sjtu.edu.cn" }
variable "USE_APT_MIRROR" { default = "false" }

# ---------------------------------------------------------------------------
# Centralized upstream version pins (Renovate-managed)
# ---------------------------------------------------------------------------

# renovate: datasource=docker depName=golang
variable "GO_VERSION"     { default = "1.26" }
# renovate: datasource=docker depName=node
variable "NODE_VERSION"   { default = "24" }
# renovate: datasource=docker depName=debian
variable "DEBIAN_VERSION" { default = "bookworm-slim" }
# renovate: datasource=npm depName=pnpm
variable "PNPM_VERSION"   { default = "12.8.1" }

# ---------------------------------------------------------------------------
# Common scaffolding
# ---------------------------------------------------------------------------

target "_common" {
  platforms = ["linux/amd64", "linux/arm64"]
  args = {
    VERSION        = VERSION
    TZ             = TZ
    APT_MIRROR     = APT_MIRROR
    USE_APT_MIRROR = USE_APT_MIRROR
    GO_VERSION     = GO_VERSION
    NODE_VERSION   = NODE_VERSION
    DEBIAN_VERSION = DEBIAN_VERSION
    PNPM_VERSION   = PNPM_VERSION
  }
  labels = {
    "org.opencontainers.image.source"   = "https://github.com/${AUTHOR}/browsed"
    "org.opencontainers.image.url"      = "https://github.com/${AUTHOR}/browsed"
    "org.opencontainers.image.version"  = VERSION
    "org.opencontainers.image.licenses" = "MIT"
  }
}

# ---------------------------------------------------------------------------
# Concrete image targets
# ---------------------------------------------------------------------------

target "ingress" {
  inherits   = ["_common"]
  context    = "nb-ingress"
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}/${AUTHOR}/${NAME_PREFIX}-ingress:${VERSION}${STAGING_POSTFIX}"]
  labels = {
    "org.opencontainers.image.title"       = "${NAME_PREFIX}-ingress"
    "org.opencontainers.image.description" = "Userspace NetBird ingress proxy for browsed"
  }
}

target "console" {
  inherits   = ["_common"]
  context    = "console"
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}/${AUTHOR}/${NAME_PREFIX}-console:${VERSION}${STAGING_POSTFIX}"]
  labels = {
    "org.opencontainers.image.title"       = "${NAME_PREFIX}-console"
    "org.opencontainers.image.description" = "browsed control plane, web UI, and WS-RFB proxy"
  }
}

target "browser-base" {
  inherits   = ["_common"]
  context    = "images/browser-base"
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}/${AUTHOR}/${NAME_PREFIX}-browser-base:${VERSION}${STAGING_POSTFIX}"]
  labels = {
    "org.opencontainers.image.title"       = "${NAME_PREFIX}-browser-base"
    "org.opencontainers.image.description" = "Minimal GUI + Unix-socket TigerVNC base image for browsed"
  }
}

target "browser-chromium" {
  inherits   = ["_common"]
  context    = "images/browser-chromium"
  dockerfile = "Dockerfile"
  contexts = {
    "base-image" = "target:browser-base"
  }
  args = {
    BASE_IMAGE = "base-image"
  }
  tags = ["${REGISTRY}/${AUTHOR}/${NAME_PREFIX}-browser-chromium:${VERSION}${STAGING_POSTFIX}"]
  labels = {
    "org.opencontainers.image.title"       = "${NAME_PREFIX}-browser-chromium"
    "org.opencontainers.image.description" = "Isolated persistent Chromium runtime image for browsed"
  }
}

# ---------------------------------------------------------------------------
# Groups
# ---------------------------------------------------------------------------

group "default" {
  targets = ["ingress", "console", "browser-base", "browser-chromium"]
}

group "all" {
  targets = ["ingress", "console", "browser-base", "browser-chromium"]
}

group "browsers" {
  targets = ["browser-base", "browser-chromium"]
}

group "platform" {
  targets = ["ingress", "console"]
}
