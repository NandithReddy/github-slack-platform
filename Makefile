SHELL := /bin/bash
.DEFAULT_GOAL := help
COMPOSE := docker compose

.PHONY: help install dev down build typecheck lint test format format-check health bootstrap ci clean

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

install: ## Install dependencies (pnpm)
	pnpm install

dev: ## Start local infra (Postgres, Redis, LocalStack) and provision resources
	$(COMPOSE) up -d --wait
	./scripts/health.sh
	./scripts/localstack-bootstrap.sh
	@echo "Local stack is up. Run 'make test' to verify the build."

down: ## Stop local infra and remove volumes
	$(COMPOSE) down -v

build: ## Build all packages
	pnpm run build

typecheck: ## Typecheck all packages
	pnpm run typecheck

lint: ## Lint all packages
	pnpm run lint

test: ## Run unit tests
	pnpm run test

format: ## Format with Prettier
	pnpm run format

format-check: ## Check formatting
	pnpm run format:check

health: ## Check local infra health
	./scripts/health.sh

bootstrap: ## Provision LocalStack resources
	./scripts/localstack-bootstrap.sh

ci: install lint typecheck build test format-check ## Run the full CI sequence locally

clean: ## Remove build artifacts
	pnpm run clean
