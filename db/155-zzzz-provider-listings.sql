CREATE TABLE marketplace_provider_listings (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),provider_key text NOT NULL UNIQUE CHECK(provider_key~'^[a-z][a-z0-9_-]{1,50}$'),
 display_name text NOT NULL,feature_id text NOT NULL CHECK(feature_id~'^AP-[0-9]{3}$'),
 allowed_regions text[] NOT NULL DEFAULT ARRAY[]::text[],connect_route text NOT NULL CHECK(connect_route='/integrations/'||provider_key),
 published_at timestamptz
);
GRANT SELECT ON marketplace_provider_listings TO fsm_app_runtime;
