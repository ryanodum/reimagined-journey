#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 ]]; then echo "Usage: bash tools/local-staff-mail.sh CONTAINER RECIPIENT" >&2; exit 2; fi
docker exec -i "$1" psql -XqtA -U postgres -v recipient="$2" <<'SQL'
SELECT body_text FROM fsm_hub_mail.local_staff_mailbox WHERE recipient=lower(:'recipient') ORDER BY delivered_at DESC LIMIT 1;
SQL
