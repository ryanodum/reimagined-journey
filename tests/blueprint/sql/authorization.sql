BEGIN;
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM role_capabilities WHERE role_key='admin'
                   AND capability='margin' AND action='configure' AND scope='all')
       OR NOT EXISTS (SELECT FROM role_capabilities WHERE role_key='owner'
                   AND capability='team' AND action='configure' AND scope='all') THEN
        RAISE EXCEPTION 'Administrator presets do not cover role assignment and job-cost configuration';
    END IF;
    IF EXISTS (SELECT FROM role_capabilities WHERE role_key='field_crew' AND
               (capability IN ('margin','pricing','payout_account','team')
                OR capability='schedule' AND action='read' AND scope='all')) THEN
        RAISE EXCEPTION 'Field preset exposes privileged grants';
    END IF;
    IF (SELECT count(*) FROM principal_capabilities WHERE principal='mcp_application' AND capability='mcp'
        AND action IN ('search','intake','quote_create')) <> 3 THEN
        RAISE EXCEPTION 'Missing MCP resource capabilities';
    END IF;
    IF EXISTS (SELECT FROM principal_capabilities WHERE principal='mcp_application'
        AND (capability<>'mcp' OR action NOT IN ('search','intake','quote_create'))) THEN
        RAISE EXCEPTION 'Undeclared MCP write capability';
    END IF;
    IF EXISTS (SELECT FROM principal_capabilities WHERE principal='portal_preview' AND
               action NOT IN ('read','confirmation','share')) THEN
        RAISE EXCEPTION 'Preview grants include a mutation';
    END IF;
    IF EXISTS (SELECT FROM principal_capabilities WHERE principal='central_analyst'
               AND action IN ('invite','members')) THEN
        RAISE EXCEPTION 'Analyst can administer central memberships';
    END IF;
END
$$;
ROLLBACK;
