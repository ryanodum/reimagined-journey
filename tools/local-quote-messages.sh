#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 || ! $1 =~ ^[a-f0-9]{12,64}$ ]]; then
  echo "Usage: bash tools/local-quote-messages.sh <workspace-container-id> <email-or-E.164-phone>" >&2
  exit 2
fi
if [[ $(docker inspect --format '{{index .Config.Labels "fsm.disposable.mode"}}' "$1") != workspace ]]; then
  echo "Select the disposable container printed by dev:workspace." >&2
  exit 2
fi
docker exec -i "$1" psql -XqAt -v ON_ERROR_STOP=1 -v recipient="$2" -U postgres <<'SQL'
SELECT subject||E'\n'||body FROM quote_delivery_sim_mailbox
WHERE lower(recipient)=lower(:'recipient') ORDER BY received_at DESC,id DESC LIMIT 1;
SQL
