#!/bin/sh
# Contract ids come from artifacts/deployment.json unless the environment sets them.
# KEEPER_SECRET (a fee-only testnet key) must come from the environment: never baked into the image.
set -eu
cd /app
if [ -z "${KEEPER_SECRET:-}" ] && [ -z "${KEEPER_SIGNER_COMMAND:-}" ]; then
  echo "KEEPER_SECRET is not set (docs/operations/RUNBOOK.md, 'Server keeper')" >&2
  exit 2
fi
: "${AEGIS_ADAPTER_ID:=$(node -p "require('./artifacts/deployment.json').contracts.aegisAdapter.id")}"
: "${AEGIS_POOL_GUARD_ID:=$(node -p "require('./artifacts/deployment.json').contracts.poolGuard.id")}"
export AEGIS_ADAPTER_ID AEGIS_POOL_GUARD_ID
exec node scripts/testnet/src/keeper.ts "$@"
