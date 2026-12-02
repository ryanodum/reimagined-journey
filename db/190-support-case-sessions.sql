-- A closed case cannot receive session updates. Release unfulfilled reservations left by earlier versions.
UPDATE onboarding_sessions s
SET status = 'canceled'
FROM support_cases c
WHERE (c.tenant_id, c.id) = (s.tenant_id, s.case_id)
  AND c.status = 'closed'
  AND s.status = 'scheduled';
