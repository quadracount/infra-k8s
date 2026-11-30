#!/usr/bin/env sh
# Pruebas e2e del sistema completo: levanta un stack aislado con docker compose
# (otro nombre de proyecto, otros puertos y base de datos nueva), corre e2e/ por
# GraphQL contra el BFF y lo borra al terminar.
#
# Se ejecuta desde infra-k8s, con todos los repos clonados en la misma carpeta:
#   ./scripts/e2e.sh
# Para dejar el stack arriba al terminar y revisarlo:  KEEP=1 ./scripts/e2e.sh
set -eu
cd "$(dirname "$0")/.."

export COMPOSE_PROJECT_NAME=quadracount-e2e
export COMPOSE_FILE=docker-compose.yml:e2e/docker-compose.e2e.yml
# El frontend no hace falta: las pruebas hablan con el BFF por GraphQL, como él
SERVICES="mongodb rabbitmq groups-service balances-service activity-service bff-gateway mcp-server"

cleanup() {
  if [ -z "${KEEP:-}" ]; then
    docker compose down -v --remove-orphans >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "== Levantando el stack de pruebas ($COMPOSE_PROJECT_NAME)"
# shellcheck disable=SC2086
docker compose up --build --wait --detach $SERVICES

echo "== Pruebas e2e"
BFF_URL=http://127.0.0.1:23000/graphql \
RABBITMQ_API=http://127.0.0.1:25672 \
E2E_COMPOSE=1 \
  node --test --test-concurrency=1 "e2e/*.test.mjs"
