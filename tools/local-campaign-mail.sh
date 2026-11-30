#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 || ! $1 =~ ^[a-f0-9]{12,64}$ ]]; then
  echo "Usage: bash tools/local-campaign-mail.sh <workspace-container-id> <recipient-email>" >&2
  exit 2
fi
if [[ $(docker inspect --format '{{index .Config.Labels "fsm.disposable.mode"}}' "$1") != workspace ]]; then
  echo "Select the disposable container printed by dev:workspace." >&2
  exit 2
fi
docker exec -i "$1" psql -XqAt -v ON_ERROR_STOP=1 -v recipient="$2" -U postgres <<'SQL'
SELECT m.subject||E'\n'||m.body FROM campaign_diagnostic_mailbox m JOIN campaign_diagnostics d USING(tenant_id,id)
WHERE lower(m.recipient)=lower(:'recipient') ORDER BY d.sent_at DESC,m.id DESC LIMIT 1;
SQL
