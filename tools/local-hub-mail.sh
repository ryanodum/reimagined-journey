#!/usr/bin/env bash
# Print the most recent message from a disposable local workspace mailbox.
set -euo pipefail
if [[ $# != 2 || ! $1 =~ ^[a-f0-9]{12,64}$ || $2 != *@* ]]; then
  echo "Usage: bash tools/local-hub-mail.sh <workspace-container-id> <email>" >&2
  exit 2
fi
if [[ $(docker inspect --format '{{index .Config.Labels "fsm.disposable.mode"}}' "$1") != workspace ]]; then
  echo "Select the disposable container printed by dev:workspace." >&2
  exit 2
fi
docker exec -i "$1" psql -XqAt -v ON_ERROR_STOP=1 -v recipient="$2" -U postgres <<'SQL'
SELECT body_text FROM fsm_hub_mail.local_mailbox
WHERE lower(recipient)=lower(:'recipient') ORDER BY delivered_at DESC LIMIT 1;
SQL
