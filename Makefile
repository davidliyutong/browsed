# browsed — self-hosted isolated remote browser platform.
# Repository: https://github.com/davidliyutong/browsed
# See `make help`. Requires: Node 24 + pnpm, Go >= 1.26, Docker + buildx + compose, uv (for E2E tests).

SHELL := /bin/bash

REGISTRY                   ?= ghcr.io
AUTHOR                     ?= davidliyutong
NAME_PREFIX                ?= browsed
VERSION                    ?= latest
TARGET                     ?= all
GROUP                      ?= all
BUILDX_BUILDER             ?= browsed-builder
BUILDX_DRIVER              ?= docker-container
HOST_ARCH                  := $(shell uname -m | sed -e 's/x86_64/amd64/' -e 's/aarch64/arm64/')
DOCKER_GID                 ?= $(shell stat -c '%g' /var/run/docker.sock 2>/dev/null || stat -f '%g' /var/run/docker.sock 2>/dev/null || echo 999)
LOCAL_TEST_PORT            ?= 18080
LOCAL_TEST_PROJECT         ?= browsed-local-test
LOCAL_TEST_BROWSER_NETWORK ?= browsed-local-test-browser-egress
PYTEST_ARGS                ?=

export REGISTRY AUTHOR NAME_PREFIX VERSION DOCKER_GID

.DEFAULT_GOAL := help
.PHONY: help install dev dev-server dev-web build build-web build-server build-ingress \
        typecheck test test-server test-ingress test-web test-static \
        buildx-preflight bake bake-multi bake-push discover \
        compose-config up down up-local-test down-local-test \
        test-e2e-deps test-e2e clean

help: ## Show this help
	@awk 'BEGIN{FS=":.*## "} /^[a-zA-Z0-9_-]+:.*## /{printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

# ---- Dependencies & Development --------------------------------------------

install: ## Install JS dependencies (console/server + console/web)
	pnpm --dir console/server install
	pnpm --dir console/web install

dev: ## Run console API (127.0.0.1:8787) and web UI (Vite :5173) with hot reload
	@trap 'kill 0' INT TERM EXIT; $(MAKE) --no-print-directory dev-server & $(MAKE) --no-print-directory dev-web & wait

dev-server: ## Run console server locally on 127.0.0.1:8787 (SQLite in ./data)
	cd console/server && DATA_DIR=../../data LISTEN_HOST=127.0.0.1 PORT=8787 PUBLIC_URL=http://127.0.0.1:5173 pnpm dev

dev-web: ## Run Vite dev server (:5173, proxies /api + WS to 127.0.0.1:8787)
	pnpm --dir console/web dev

# ---- Local Builds ----------------------------------------------------------

build: build-web build-server build-ingress ## Build web SPA, console server bundle, and nb-ingress binary

build-web: ## Build React/Kumo SPA into console/web/dist
	pnpm --dir console/web build

build-server: ## Bundle console server into console/server/dist/server.mjs
	pnpm --dir console/server build

build-ingress: ## Build static nb-ingress Go binary into bin/nb-ingress
	@mkdir -p bin
	cd nb-ingress && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ../bin/nb-ingress ./cmd/nb-ingress

# ---- Quality & Unit Tests --------------------------------------------------

typecheck: ## TypeScript typecheck (console/server + console/web)
	pnpm --dir console/server typecheck
	pnpm --dir console/web typecheck

test: typecheck test-server test-ingress ## Run typecheck + server unit tests + ingress Go tests

test-server: ## Run console/server Vitest unit tests
	pnpm --dir console/server test

test-ingress: ## Run nb-ingress go vet + race-enabled unit tests
	cd nb-ingress && go vet ./... && go test -count=1 -v -race ./...

test-web: ## Typecheck and production-build console/web
	pnpm --dir console/web typecheck && pnpm --dir console/web build

test-static: ## Run static manifest & bake hardening pytest checks (no live stack required)
	cd tests && uv run pytest -v -m static $(PYTEST_ARGS)

# ---- Docker Buildx Bake ----------------------------------------------------

buildx-preflight: ## Ensure multi-arch buildx docker-container builder is ready
	@set -euo pipefail; \
	if docker buildx inspect $(BUILDX_BUILDER) >/dev/null 2>&1; then \
		driver=$$(docker buildx inspect $(BUILDX_BUILDER) | awk '/^Driver:/ { print $$2 }'); \
		if [ "$$driver" != "$(BUILDX_DRIVER)" ]; then \
			docker buildx rm $(BUILDX_BUILDER) >/dev/null; \
			docker buildx create --name $(BUILDX_BUILDER) --driver $(BUILDX_DRIVER) >/dev/null; \
		fi; \
	else \
		docker buildx create --name $(BUILDX_BUILDER) --driver $(BUILDX_DRIVER) >/dev/null; \
	fi; \
	docker buildx use $(BUILDX_BUILDER); \
	docker buildx inspect --bootstrap >/dev/null

bake: ## Build images locally for host architecture and load into Docker (TARGET=all|browsers|console|ingress)
	docker buildx bake -f docker-bake.hcl --load --set "*.platform=linux/$(HOST_ARCH)" $(TARGET)

bake-multi: buildx-preflight ## Build multi-arch images (linux/amd64, linux/arm64) without pushing
	docker buildx bake -f docker-bake.hcl $(GROUP)

bake-push: buildx-preflight ## Build and push multi-arch images to $(REGISTRY)/$(AUTHOR)/$(NAME_PREFIX)-*
	docker buildx bake -f docker-bake.hcl --push $(GROUP)

discover: ## Print resolved docker buildx bake JSON plan
	docker buildx bake --print -f docker-bake.hcl $(GROUP)

# ---- Compose & Deployment --------------------------------------------------

compose-config: ## Validate production deploy/docker-compose.yml syntax
	docker compose -f deploy/docker-compose.yml config --quiet

up: ## Start production NetBird stack (requires deploy/.env)
	docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d

down: ## Stop production stack
	docker compose -f deploy/docker-compose.yml down

up-local-test: ## Start local E2E test stack (console strictly UDS-only + loopback test bridge)
	LOCAL_TEST_PORT=$(LOCAL_TEST_PORT) \
	PUBLIC_URL=$${PUBLIC_URL:-http://127.0.0.1:$(LOCAL_TEST_PORT)} \
	DOCKER_BROWSER_NETWORK=$(LOCAL_TEST_BROWSER_NETWORK) \
	docker compose \
		--env-file /dev/null \
		-p $(LOCAL_TEST_PROJECT) \
		-f deploy/docker-compose.yml \
		-f deploy/docker-compose.local-test.yml \
		up -d

down-local-test: ## Tear down local E2E test stack and its volumes
	DOCKER_BROWSER_NETWORK=$(LOCAL_TEST_BROWSER_NETWORK) \
	docker compose \
		--env-file /dev/null \
		-p $(LOCAL_TEST_PROJECT) \
		-f deploy/docker-compose.yml \
		-f deploy/docker-compose.local-test.yml \
		down -v --remove-orphans

# ---- E2E & Security Hardening Suite ----------------------------------------

test-e2e-deps: ## Install Python/Playwright E2E dependencies via uv
	cd tests && uv sync && uv run playwright install chromium

test-e2e: ## Run full E2E and security hardening suite against real Docker stack
	cd tests && uv run pytest -v $(PYTEST_ARGS)

# ---- Cleanup ---------------------------------------------------------------

clean: ## Remove local build outputs
	rm -rf bin console/web/dist console/server/dist .cache
