#!/usr/bin/env sh
# Activa o desactiva el LLM del mcp-server en un cluster que ya está corriendo.
# Se ejecuta desde infra-k8s:
#   ./scripts/enable-llm.sh            activa Groq (lee GROQ_API_KEY del entorno o de .env)
#   ./scripts/enable-llm.sh anthropic  activa Claude (lee ANTHROPIC_API_KEY)
#   ./scripts/enable-llm.sh off        vuelve al parser por reglas
#
# La key se guarda en el Secret quadracount-secrets; nunca se muestra ni va a git.
set -eu

NS=quadracount
PROVIDER="${1:-groq}"

if [ "$PROVIDER" = "off" ]; then
  kubectl patch configmap quadracount-config -n "$NS" --type merge -p '{"data":{"LLM_MODE":"fallback"}}' >/dev/null
  kubectl rollout restart deployment/mcp-server -n "$NS" >/dev/null
  echo "LLM desactivado: el mcp-server usa el parser por reglas."
  exit 0
fi

case "$PROVIDER" in
  groq) KEY_NAME=GROQ_API_KEY ;;
  anthropic) KEY_NAME=ANTHROPIC_API_KEY ;;
  *) echo "Proveedor desconocido: $PROVIDER (usa groq, anthropic u off)" >&2; exit 1 ;;
esac

# La key sale de la variable de entorno o, si no está, del archivo .env de esta carpeta
KEY=$(printenv "$KEY_NAME" || true)
if [ -z "$KEY" ] && [ -f .env ]; then
  KEY=$(grep -E "^$KEY_NAME=" .env | tail -1 | cut -d= -f2- | tr -d '\r"' || true)
fi
if [ -z "$KEY" ]; then
  echo "Falta $KEY_NAME: agrégala a infra-k8s/.env (línea $KEY_NAME=...) o como variable de entorno." >&2
  exit 1
fi

kubectl patch secret quadracount-secrets -n "$NS" --type merge \
  -p "{\"stringData\":{\"$KEY_NAME\":\"$KEY\"}}" >/dev/null
kubectl patch configmap quadracount-config -n "$NS" --type merge \
  -p "{\"data\":{\"LLM_MODE\":\"llm\",\"LLM_PROVIDER\":\"$PROVIDER\"}}" >/dev/null
# Las variables de entorno se leen al arrancar: hay que reiniciar el pod
kubectl rollout restart deployment/mcp-server -n "$NS" >/dev/null
kubectl rollout status deployment/mcp-server -n "$NS" --timeout=120s >/dev/null

echo "LLM activado ($PROVIDER). Al interpretar un texto, el log debe decir \"Borrador generado por el LLM\":"
echo "  kubectl logs deploy/mcp-server -n $NS -f"
