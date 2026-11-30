-- Communications, marketing, published sites and scoped AI assistants.
-- Applied after field service and finance; tenant isolation policies follow in the security migration.

CREATE TABLE communication_settings (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  suppress_appointment_link boolean NOT NULL DEFAULT false,
  company_reply_email text NOT NULL,
  last_eta_minutes smallint CHECK (last_eta_minutes BETWEEN 5 AND 60),
  business_timezone text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id)
);

CREATE TABLE reply_routing_rules (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  work_type text NOT NULL,
  member_id uuid,
  use_company_mailbox boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id, work_type),
  CHECK (NOT use_company_mailbox OR member_id IS NULL)
);

CREATE TABLE phone_numbers (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  e164 text NOT NULL CHECK (e164 ~ '^\+[1-9][0-9]{6,14}$'),
  provider text NOT NULL,
  provider_number_id text NOT NULL,
  country char(2) NOT NULL CHECK (country IN ('US','CA','GB')),
  registration_state text NOT NULL CHECK (registration_state IN ('pending','verified','rejected','released')),
  forward_to_e164 text,
  inbound_target text NOT NULL CHECK (inbound_target IN ('forward','receptionist','disabled')),
  provisioned_for text NOT NULL CHECK (provisioned_for IN ('human','receptionist','both')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (provider, provider_number_id)
);

CREATE UNIQUE INDEX active_local_number ON phone_numbers(e164) WHERE registration_state <> 'released';

CREATE TABLE communication_threads (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  client_id uuid,
  remote_address text NOT NULL,
  local_number_id uuid,
  unread boolean NOT NULL DEFAULT true,
  archived_at timestamptz,
  latest_activity_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
  FOREIGN KEY (tenant_id, local_number_id) REFERENCES phone_numbers(tenant_id, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, local_number_id, remote_address)
);

CREATE INDEX communication_inbox ON communication_threads(tenant_id, unread, latest_activity_at DESC);

CREATE TABLE message_templates (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email','sms','mms')),
  locale text NOT NULL,
  revision int NOT NULL CHECK (revision>0),
  subject text,
  body text NOT NULL,
  variable_keys text[] NOT NULL DEFAULT '{}',
  updated_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,kind,channel,locale,revision)
);

CREATE TABLE communication_messages (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL,
  staff_id uuid,
  template_id uuid,
  source text NOT NULL CHECK (source IN ('manual','receptionist','transactional','automation','survey','review')),
  channel text NOT NULL CHECK (channel IN ('email','sms','mms')),
  direction text NOT NULL CHECK (direction IN ('inbound','outbound')),
  body_ciphertext bytea NOT NULL,
  sms_chars int CHECK (sms_chars BETWEEN 0 AND 1600),
  subject text,
  reply_to text,
  scheduled_at timestamptz,
  sent_at timestamptz,
  provider text,
  provider_message_id text,
  command_key text NOT NULL,
  visit_id uuid,
  job_id uuid,
  quote_id uuid,
  invoice_id uuid,
  sent_document_asset_id uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, thread_id) REFERENCES communication_threads(tenant_id, id),
  FOREIGN KEY (tenant_id, staff_id) REFERENCES members(tenant_id, id),
  FOREIGN KEY (tenant_id, template_id) REFERENCES message_templates(tenant_id, id),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES visits(tenant_id, id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
  FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
  FOREIGN KEY (tenant_id, sent_document_asset_id) REFERENCES media_assets(tenant_id, id),
  UNIQUE (tenant_id,command_key),
  UNIQUE (tenant_id,provider,provider_message_id)
);

CREATE TABLE message_recipients (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL,
  address text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('to','cc','bcc')),
  contact_id uuid,
  channel_consent_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES communication_messages(tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts(tenant_id, id),
  UNIQUE (tenant_id,message_id,address,kind)
);

CREATE TABLE message_media (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position>0),
  mms boolean NOT NULL,
  byte_count bigint NOT NULL CHECK (byte_count>0),
  CHECK (NOT mms OR (position<=10 AND byte_count<=5000000)),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES communication_messages(tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id),
  UNIQUE (tenant_id,message_id,position)
);

CREATE TABLE message_delivery_events (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL,
  recipient_id uuid,
  event_type text NOT NULL CHECK (event_type IN ('queued','sent','delivered','bounced','opened','failed')),
  provider_event_key text NOT NULL,
  occurred_at timestamptz NOT NULL,
  reason_code text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES communication_messages(tenant_id, id),
  FOREIGN KEY (tenant_id, recipient_id) REFERENCES message_recipients(tenant_id, id),
  UNIQUE (tenant_id,provider_event_key)
);

CREATE TABLE channel_suppressions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  address text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email','sms')),
  scope text NOT NULL CHECK (scope IN ('marketing','all')),
  suppressed_at timestamptz NOT NULL,
  resumed_at timestamptz,
  reason text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE UNIQUE INDEX active_suppression ON channel_suppressions(tenant_id,address,channel,scope) WHERE resumed_at IS NULL;

CREATE TABLE reminder_rules (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  subject_kind text NOT NULL CHECK (subject_kind IN ('visit','assessment')),
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 2),
  channel text NOT NULL CHECK (channel IN ('sms','email')),
  offset_minutes integer NOT NULL CHECK (offset_minutes>=0),
  local_send_time time,
  enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id,subject_kind,slot)
);

CREATE TABLE appointment_notices (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  visit_id uuid,
  request_id uuid,
  rule_id uuid,
  kind text NOT NULL CHECK (kind IN ('booking','reminder','reschedule','on_my_way')),
  revision bigint NOT NULL CHECK (revision>0),
  eta_minutes smallint CHECK (eta_minutes BETWEEN 5 AND 60),
  due_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('scheduled','sent','cancelled','skipped')),
  message_id uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES visits(tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES requests(tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES reminder_rules(tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES communication_messages(tenant_id, id),
  CHECK (num_nonnulls(visit_id,request_id)=1)
);

CREATE INDEX pending_appointment_notices ON appointment_notices(tenant_id,due_at) WHERE status='scheduled';

CREATE TABLE satisfaction_surveys (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL,
  client_id uuid NOT NULL,
  message_id uuid NOT NULL,
  response_token_hash bytea NOT NULL,
  scale_min smallint NOT NULL DEFAULT 0 CHECK (scale_min IN (0,1)),
  scale_max smallint NOT NULL DEFAULT 10 CHECK (scale_max=10),
  score smallint CHECK (score BETWEEN scale_min AND scale_max),
  feedback text,
  responded_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES communication_messages(tenant_id, id),
  UNIQUE (tenant_id,response_token_hash)
);

CREATE TABLE automation_definitions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  version int NOT NULL CHECK (version>0),
  stable_key uuid NOT NULL,
  trigger_object text NOT NULL CHECK (trigger_object IN ('quote','invoice')),
  trigger_event text NOT NULL,
  delay_days int NOT NULL CHECK (delay_days BETWEEN 0 AND 90),
  local_hour smallint CHECK (local_hour IN (8,19)),
  enabled boolean NOT NULL DEFAULT false,
  configured_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, configured_by) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,stable_key,version)
);

CREATE TABLE automation_conditions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  definition_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 6),
  field text NOT NULL CHECK (field IN ('status','client_tag','line_item')),
  comparison text NOT NULL CHECK (comparison IN ('equals','includes','excludes')),
  operand text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, definition_id) REFERENCES automation_definitions(tenant_id, id),
  UNIQUE (tenant_id,definition_id,position)
);

CREATE TABLE automation_actions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  definition_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position>0),
  action text NOT NULL CHECK (action IN ('send_notice','add_tag','archive_quote')),
  template_id uuid,
  tag_value text,
  CHECK ((action='send_notice') = (template_id IS NOT NULL)),
  CHECK ((action='add_tag') = (tag_value IS NOT NULL)),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, definition_id) REFERENCES automation_definitions(tenant_id, id),
  FOREIGN KEY (tenant_id, template_id) REFERENCES message_templates(tenant_id, id),
  UNIQUE (tenant_id,definition_id,position)
);

CREATE TABLE automation_executions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  definition_id uuid NOT NULL,
  source_event_id uuid NOT NULL,
  quote_id uuid,
  invoice_id uuid,
  due_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('scheduled','running','completed','skipped','failed')),
  action_cursor smallint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, definition_id) REFERENCES automation_definitions(tenant_id, id),
  FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
  CHECK (num_nonnulls(quote_id,invoice_id)=1),
  UNIQUE (tenant_id,definition_id,source_event_id)
);

CREATE TABLE brand_versions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  revision int NOT NULL CHECK (revision>0),
  logo_id uuid,
  primary_color text NOT NULL CHECK (primary_color ~ '^#[0-9a-fA-F]{6}$'),
  accent_color text NOT NULL CHECK (accent_color ~ '^#[0-9a-fA-F]{6}$'),
  voice_style text NOT NULL,
  voice_instructions text,
  emoji_channels text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, logo_id) REFERENCES media_assets(tenant_id, id),
  UNIQUE (tenant_id,revision)
);

CREATE TABLE business_sites (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  subdomain text NOT NULL CHECK (subdomain = lower(subdomain)),
  story text NOT NULL CHECK (char_length(story)<=1000),
  chat_enabled boolean NOT NULL DEFAULT false,
  brand_version_id uuid,
  theme jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_version_id) REFERENCES brand_versions(tenant_id, id),
  UNIQUE (subdomain)
);

CREATE TABLE site_releases (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  site_id uuid NOT NULL,
  revision int NOT NULL CHECK (revision>0),
  state text NOT NULL CHECK (state IN ('draft','review','rejected','live','retired')),
  submitted_at timestamptz,
  reviewed_at timestamptz,
  published_at timestamptz,
  review_reason text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES business_sites(tenant_id, id),
  UNIQUE (tenant_id,site_id,revision)
);

CREATE UNIQUE INDEX one_live_site_release ON site_releases(tenant_id,site_id) WHERE state='live';

CREATE TABLE site_pages (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  release_id uuid NOT NULL,
  parent_id uuid,
  slug text NOT NULL,
  position smallint NOT NULL CHECK (position>=0),
  navigation_label text NOT NULL,
  title text NOT NULL,
  description text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, release_id) REFERENCES site_releases(tenant_id, id),
  UNIQUE (tenant_id,release_id,id),
  FOREIGN KEY (tenant_id,release_id,parent_id) REFERENCES site_pages(tenant_id,release_id,id),
  UNIQUE (tenant_id,release_id,slug),
  CHECK (parent_id IS DISTINCT FROM id)
);

CREATE TABLE site_sections (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  page_id uuid NOT NULL,
  section_type text NOT NULL CHECK (section_type IN ('hero','cards','text','gallery','faq','banner','testimonials','form','reviews','showcase')),
  position smallint NOT NULL CHECK (position>=0),
  content jsonb NOT NULL CHECK (jsonb_typeof(content)='object'),
  form_id uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, page_id) REFERENCES site_pages(tenant_id, id),
  FOREIGN KEY (tenant_id, form_id) REFERENCES booking_forms(tenant_id, id),
  UNIQUE (tenant_id,page_id,position) DEFERRABLE INITIALLY IMMEDIATE
);

CREATE TABLE site_domains (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  site_id uuid NOT NULL,
  hostname text NOT NULL CHECK (hostname=lower(hostname)),
  setup_method text NOT NULL CHECK (setup_method IN ('manual','entri','ionos')),
  dns_challenge text NOT NULL,
  state text NOT NULL CHECK (state IN ('requested','verifying','verified','active','failed','expired')),
  registrar_order_key text,
  renewal_at date,
  certificate_ref text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES business_sites(tenant_id, id),
  UNIQUE (hostname)
);

CREATE TABLE site_visits (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  site_id uuid NOT NULL,
  page_slug text NOT NULL,
  visitor_digest bytea NOT NULL,
  session_key uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  request_id uuid,
  source text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES business_sites(tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES requests(tenant_id, id)
);

CREATE INDEX site_visits_daily ON site_visits(tenant_id,site_id,occurred_at);

CREATE TABLE sender_identities (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  email text NOT NULL,
  display_name text NOT NULL,
  challenge_hash bytea NOT NULL,
  verified_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id,email)
);

CREATE TABLE campaign_drafts (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('one_off','automated','template','referral')),
  sender_id uuid,
  copied_from uuid,
  brand_version_id uuid,
  subject text NOT NULL,
  body_blocks jsonb NOT NULL CHECK (jsonb_typeof(body_blocks)='array'),
  cta_label text,
  cta_url text,
  state text NOT NULL CHECK (state IN ('draft','scheduled','running','complete','paused','cancelled')),
  scheduled_at timestamptz,
  activation_at timestamptz,
  trigger_kind text CHECK (trigger_kind IN ('inactive_client','lost_lead','awaiting_quote','referral')),
  CHECK ((cta_label IS NULL)=(cta_url IS NULL)),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, sender_id) REFERENCES sender_identities(tenant_id, id),
  FOREIGN KEY (tenant_id, copied_from) REFERENCES campaign_drafts(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_version_id) REFERENCES brand_versions(tenant_id, id)
);

CREATE TABLE campaign_filters (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  field text NOT NULL CHECK (field IN ('tag','city','client_status','service','work_history','job_type','upcoming_visit')),
  predicate text NOT NULL CHECK (predicate IN ('is','is_not','contains','before','after')),
  operand jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign_drafts(tenant_id, id)
);

CREATE TABLE campaign_exceptions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  client_id uuid NOT NULL,
  include_client boolean NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign_drafts(tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
  UNIQUE (tenant_id,campaign_id,client_id)
);

CREATE TABLE campaign_runs (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  command_key text NOT NULL,
  snapshot_at timestamptz NOT NULL,
  approved_recipient_count int NOT NULL CHECK (approved_recipient_count BETWEEN 0 AND 15000),
  content_snapshot jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign_drafts(tenant_id, id),
  UNIQUE (tenant_id,command_key)
);

CREATE TABLE campaign_recipients (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  client_id uuid NOT NULL,
  email text NOT NULL,
  position int NOT NULL CHECK (position BETWEEN 1 AND 15000),
  received_at timestamptz,
  provider_message_id text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES campaign_runs(tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
  UNIQUE (tenant_id,run_id,client_id),
  UNIQUE (tenant_id,run_id,position)
);

CREATE INDEX campaign_attribution_lookup ON campaign_recipients(tenant_id,client_id,received_at DESC);

CREATE TABLE campaign_receipts (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('queued','failed','delivered','opened','clicked','unsubscribed')),
  provider_event_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, recipient_id) REFERENCES campaign_recipients(tenant_id, id),
  UNIQUE (tenant_id,provider_event_id)
);

CREATE TABLE campaign_attributions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  booked_at timestamptz NOT NULL,
  freeze_at timestamptz NOT NULL,
  revenue_minor bigint NOT NULL DEFAULT 0,
  currency char(3) NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
  FOREIGN KEY (tenant_id, recipient_id) REFERENCES campaign_recipients(tenant_id, id),
  UNIQUE (tenant_id,job_id)
);

CREATE TABLE social_accounts (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  channel text NOT NULL CHECK (channel IN ('facebook','instagram','google_business')),
  provider_object_id text NOT NULL,
  credential_vault_ref text NOT NULL,
  verified_at timestamptz,
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id,channel,provider_object_id)
);

CREATE TABLE business_profiles (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  social_account_id uuid,
  provider_location_id text,
  verification_state text NOT NULL CHECK (verification_state IN ('draft','pending','verified','suspended')),
  display_name text NOT NULL,
  description text,
  categories text[] NOT NULL DEFAULT '{}',
  services text[] NOT NULL DEFAULT '{}',
  booking_form_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, social_account_id) REFERENCES social_accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, booking_form_id) REFERENCES booking_forms(tenant_id, id)
);

CREATE TABLE google_reviews (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL,
  provider_review_id text NOT NULL,
  author_display text NOT NULL,
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body text NOT NULL,
  reviewed_at timestamptz NOT NULL,
  reply_draft text CHECK (char_length(reply_draft)<=1024),
  published_reply text CHECK (char_length(published_reply)<=1024),
  replied_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, profile_id) REFERENCES business_profiles(tenant_id, id),
  UNIQUE (tenant_id,profile_id,provider_review_id)
);

CREATE TABLE review_request_rules (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_name text NOT NULL CHECK (event_name IN ('visit.completed','job.closed','invoice.paid')),
  initial_channel text NOT NULL CHECK (initial_channel IN ('sms','email')),
  delay_minutes int NOT NULL CHECK (delay_minutes>=0),
  template_id uuid,
  follow_up_days int[] NOT NULL DEFAULT '{}' CHECK (cardinality(follow_up_days)<=2),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, template_id) REFERENCES message_templates(tenant_id, id),
  UNIQUE (tenant_id,event_name)
);

CREATE TABLE review_asks (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  source_event_id uuid NOT NULL,
  initial_at timestamptz NOT NULL,
  next_eligible_at timestamptz NOT NULL,
  follow_ups_sent smallint NOT NULL DEFAULT 0 CHECK (follow_ups_sent BETWEEN 0 AND 2),
  completed_at timestamptz,
  initial_message_id uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES review_request_rules(tenant_id, id),
  FOREIGN KEY (tenant_id, initial_message_id) REFERENCES communication_messages(tenant_id, id),
  UNIQUE (tenant_id,source_event_id)
);

CREATE INDEX review_cooldown ON review_asks(tenant_id,client_id,next_eligible_at DESC);

CREATE TABLE review_competitors (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL,
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 10),
  place_id text NOT NULL,
  display_name text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, profile_id) REFERENCES business_profiles(tenant_id, id),
  UNIQUE (tenant_id,profile_id,slot),
  UNIQUE (tenant_id,profile_id,place_id)
);

CREATE TABLE competitor_observations (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  competitor_id uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  rating numeric(2,1) CHECK (rating BETWEEN 1 AND 5),
  review_count int NOT NULL CHECK (review_count>=0),
  insights jsonb,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, competitor_id) REFERENCES review_competitors(tenant_id, id),
  UNIQUE (tenant_id,competitor_id,observed_at)
);

CREATE TABLE referral_programs (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  reward_kind text NOT NULL CHECK (reward_kind IN ('fixed','percentage')),
  reward_minor bigint,
  basis_points smallint,
  currency char(3) NOT NULL,
  effective_at timestamptz NOT NULL,
  CHECK ((reward_kind='fixed' AND reward_minor>0 AND reward_minor IS NOT NULL AND basis_points IS NULL) OR (reward_kind='percentage' AND basis_points BETWEEN 1 AND 10000 AND basis_points IS NOT NULL AND reward_minor IS NULL)),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE referral_credits (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  program_id uuid NOT NULL,
  referrer_id uuid NOT NULL,
  referred_id uuid NOT NULL,
  qualifying_job_id uuid NOT NULL,
  earned_at timestamptz NOT NULL,
  currency char(3) NOT NULL,
  reward_minor bigint,
  basis_points smallint,
  CHECK (num_nonnulls(reward_minor,basis_points)=1),
  CHECK (reward_minor>0),
  CHECK (basis_points BETWEEN 1 AND 10000),
  CHECK (referrer_id<>referred_id),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, program_id) REFERENCES referral_programs(tenant_id, id),
  FOREIGN KEY (tenant_id, referrer_id) REFERENCES clients(tenant_id, id),
  FOREIGN KEY (tenant_id, referred_id) REFERENCES clients(tenant_id, id),
  FOREIGN KEY (tenant_id, qualifying_job_id) REFERENCES jobs(tenant_id, id),
  UNIQUE (tenant_id,program_id,referred_id)
);

CREATE TABLE referral_redemptions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  credit_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  journal_id uuid,
  amount_minor bigint NOT NULL CHECK (amount_minor>0),
  applied_at timestamptz NOT NULL,
  removed_at timestamptz,
  reversal_journal_id uuid,
  CHECK (reversal_journal_id IS NULL OR removed_at IS NOT NULL),
  CHECK (removed_at IS NULL OR journal_id IS NULL OR reversal_journal_id IS NOT NULL),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, credit_id) REFERENCES referral_credits(tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id) REFERENCES journal_entries(tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_journal_id) REFERENCES journal_entries(tenant_id, id),
  UNIQUE (tenant_id,journal_id)
);

CREATE UNIQUE INDEX invoice_one_reward ON referral_redemptions(tenant_id,invoice_id) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX credit_one_use ON referral_redemptions(tenant_id,credit_id) WHERE removed_at IS NULL;

CREATE TABLE marketing_showcases (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  job_id uuid,
  review_id uuid,
  author_id uuid NOT NULL,
  title text NOT NULL,
  summary text NOT NULL,
  recommended_reason text,
  status text NOT NULL CHECK (status IN ('suggested','draft','approved','declined','published')),
  CHECK (num_nonnulls(job_id,review_id)=1),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
  FOREIGN KEY (tenant_id, review_id) REFERENCES google_reviews(tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES members(tenant_id, id)
);

CREATE TABLE showcase_media (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  showcase_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position>=0),
  usage_approved_by uuid,
  usage_approved_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, showcase_id) REFERENCES marketing_showcases(tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id),
  FOREIGN KEY (tenant_id, usage_approved_by) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,showcase_id,position)
);

CREATE TABLE social_posts (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  author_id uuid NOT NULL,
  showcase_id uuid,
  brand_version_id uuid,
  sibling_group_id uuid,
  body text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','scheduled','sending','sent','missed','cancelled')),
  scheduled_at timestamptz,
  sent_at timestamptz,
  provider_post_id text,
  failure_reason text,
  revision int NOT NULL DEFAULT 1 CHECK (revision>0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES social_accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES members(tenant_id, id),
  FOREIGN KEY (tenant_id, showcase_id) REFERENCES marketing_showcases(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_version_id) REFERENCES brand_versions(tenant_id, id),
  UNIQUE (tenant_id,account_id,provider_post_id)
);

CREATE INDEX scheduled_social_posts ON social_posts(tenant_id,scheduled_at) WHERE status='scheduled';

CREATE TABLE social_post_media (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position>=0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, post_id) REFERENCES social_posts(tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id),
  UNIQUE (tenant_id,post_id,position)
);

CREATE TABLE marketing_focus_lines (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email_frequency text NOT NULL CHECK (email_frequency IN ('reduced','steady','increased')),
  social_frequency text NOT NULL CHECK (social_frequency IN ('reduced','steady','increased')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id,name)
);

CREATE TABLE marketing_priorities (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  line_id uuid NOT NULL,
  service_id uuid NOT NULL,
  rank smallint NOT NULL CHECK (rank BETWEEN 1 AND 3),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, line_id) REFERENCES marketing_focus_lines(tenant_id, id),
  FOREIGN KEY (tenant_id, service_id) REFERENCES services(tenant_id, id),
  UNIQUE (tenant_id,line_id,rank),
  UNIQUE (tenant_id,line_id,service_id)
);

CREATE TABLE marketing_plans (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  quarter_start date NOT NULL CHECK (extract(day FROM quarter_start)=1 AND extract(month FROM quarter_start) IN (1,4,7,10)),
  line_id uuid NOT NULL,
  revision int NOT NULL CHECK (revision>0),
  generation_context jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, line_id) REFERENCES marketing_focus_lines(tenant_id, id),
  UNIQUE (tenant_id,line_id,quarter_start,revision)
);

CREATE TABLE marketing_activities (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email','website','facebook','instagram','google_business')),
  idea text NOT NULL,
  due_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('suggested','draft','approved','declined','scheduled','published','missed','cancelled')),
  campaign_id uuid,
  post_id uuid,
  showcase_id uuid,
  approved_by uuid,
  approved_at timestamptz,
  version int NOT NULL DEFAULT 1 CHECK (version>0),
  CHECK (status NOT IN ('approved','scheduled','published') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES marketing_plans(tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaign_drafts(tenant_id, id),
  FOREIGN KEY (tenant_id, post_id) REFERENCES social_posts(tenant_id, id),
  FOREIGN KEY (tenant_id, showcase_id) REFERENCES marketing_showcases(tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES members(tenant_id, id)
);

CREATE TABLE profile_photo_recommendations (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL,
  job_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  reason text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('pending','approved','declined','published')),
  decided_by uuid,
  provider_photo_id text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, profile_id) REFERENCES business_profiles(tenant_id, id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,profile_id,asset_id)
);

CREATE TABLE reward_referrals (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  link_id uuid NOT NULL,
  program_id uuid NOT NULL,
  referred_client_id uuid,
  request_id uuid,
  referrer_id uuid NOT NULL,
  assigned_by uuid,
  created_at timestamptz NOT NULL,
  CHECK (num_nonnulls(referred_client_id,request_id)>=1),
  CHECK (referrer_id IS DISTINCT FROM referred_client_id),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, link_id) REFERENCES hub_referral_links(tenant_id, id),
  FOREIGN KEY (tenant_id, program_id) REFERENCES referral_programs(tenant_id, id),
  FOREIGN KEY (tenant_id, referred_client_id) REFERENCES clients(tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES requests(tenant_id, id),
  FOREIGN KEY (tenant_id, referrer_id) REFERENCES clients(tenant_id, id),
  FOREIGN KEY (tenant_id, assigned_by) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,program_id,referred_client_id)
);

CREATE TABLE receptionist_settings (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number_id uuid,
  form_id uuid,
  voice_enabled boolean NOT NULL DEFAULT false,
  sms_enabled boolean NOT NULL DEFAULT false,
  reschedule_enabled boolean NOT NULL DEFAULT false,
  cancel_enabled boolean NOT NULL DEFAULT false,
  voice_name text NOT NULL,
  background_sound text,
  answer_delay_seconds smallint NOT NULL CHECK (answer_delay_seconds>=0),
  pause_at_cap boolean NOT NULL DEFAULT true,
  timezone text NOT NULL,
  forwarded_from_e164 text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, number_id) REFERENCES phone_numbers(tenant_id, id),
  FOREIGN KEY (tenant_id, form_id) REFERENCES booking_forms(tenant_id, id),
  UNIQUE (tenant_id)
);

CREATE TABLE receptionist_knowledge (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('company','policy','service','faq')),
  source_url text,
  retrieved_at timestamptz,
  body text NOT NULL,
  revision int NOT NULL CHECK (revision>0),
  approved_by uuid,
  active boolean NOT NULL DEFAULT false,
  CHECK (NOT active OR approved_by IS NOT NULL),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES members(tenant_id, id)
);

CREATE TABLE receptionist_greetings (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  audience text NOT NULL CHECK (audience IN ('known','unknown','all')),
  local_weekdays smallint[] NOT NULL,
  local_starts time NOT NULL,
  local_ends time NOT NULL,
  priority int NOT NULL,
  greeting text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id,priority)
);

CREATE TABLE receptionist_ivr_options (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  greeting_id uuid NOT NULL,
  digit char(1) NOT NULL CHECK (digit ~ '^[0-9*#]$'),
  action text NOT NULL CHECK (action IN ('intake','booking','transfer','callback')),
  target text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, greeting_id) REFERENCES receptionist_greetings(tenant_id, id),
  UNIQUE (tenant_id,greeting_id,digit)
);

CREATE TABLE receptionist_rules (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  keyword text NOT NULL,
  action text NOT NULL CHECK (action IN ('transfer_call','alert_staff','callback')),
  forward_to_e164 text,
  member_id uuid,
  CHECK ((action='transfer_call' AND forward_to_e164 IS NOT NULL) OR (action IN ('alert_staff','callback') AND member_id IS NOT NULL)),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,keyword)
);

CREATE TABLE receptionist_test_numbers (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  e164 text NOT NULL,
  verified_at timestamptz NOT NULL,
  approved_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,e164)
);

CREATE TABLE receptionist_cycles (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at>starts_at),
  included_count int CHECK (included_count IS NULL OR included_count>=0),
  overage_minor int NOT NULL CHECK (overage_minor>=0),
  currency char(3) NOT NULL,
  used_count int NOT NULL DEFAULT 0 CHECK (used_count>=0),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id,starts_at)
);

CREATE TABLE receptionist_conversations (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  provider_session_id text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('voice','sms','site_chat')),
  cycle_id uuid,
  number_id uuid,
  remote_address text,
  client_id uuid,
  is_test boolean NOT NULL DEFAULT false,
  state text NOT NULL CHECK (state IN ('offered','engaged','paused','completed','transferred','disconnected')),
  outcome text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  booking_visit_id uuid,
  intake_request_id uuid,
  recording_vault_ref text,
  consent_recorded_at timestamptz,
  summary_ciphertext bytea,
  purge_after timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, cycle_id) REFERENCES receptionist_cycles(tenant_id, id),
  FOREIGN KEY (tenant_id, number_id) REFERENCES phone_numbers(tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
  FOREIGN KEY (tenant_id, booking_visit_id) REFERENCES visits(tenant_id, id),
  FOREIGN KEY (tenant_id, intake_request_id) REFERENCES requests(tenant_id, id),
  UNIQUE (tenant_id,channel,provider_session_id)
);

CREATE TABLE receptionist_turns (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  sequence int NOT NULL CHECK (sequence>=0),
  speaker text NOT NULL CHECK (speaker IN ('caller','assistant','staff','tool')),
  transcript_ciphertext bytea NOT NULL,
  audio_offset_ms int CHECK (audio_offset_ms>=0),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES receptionist_conversations(tenant_id, id),
  UNIQUE (tenant_id,conversation_id,sequence)
);

CREATE TABLE receptionist_charges (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  cycle_id uuid NOT NULL,
  billable_index int NOT NULL CHECK (billable_index>0),
  amount_minor int NOT NULL CHECK (amount_minor>=0),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES receptionist_conversations(tenant_id, id),
  FOREIGN KEY (tenant_id, cycle_id) REFERENCES receptionist_cycles(tenant_id, id),
  UNIQUE (tenant_id,conversation_id),
  UNIQUE (tenant_id,cycle_id,billable_index)
);

CREATE TABLE receptionist_callbacks (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  member_id uuid NOT NULL,
  reason text NOT NULL,
  state text NOT NULL CHECK (state IN ('open','acknowledged','complete')),
  due_at timestamptz NOT NULL,
  completed_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES receptionist_conversations(tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)
);

CREATE TABLE missed_call_recoveries (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  e164 text NOT NULL,
  reserved_at timestamptz NOT NULL,
  message_id uuid,
  disposition text NOT NULL CHECK (disposition IN ('reserved','sent','suppressed','throttled','failed')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES receptionist_conversations(tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES communication_messages(tenant_id, id),
  UNIQUE (tenant_id,conversation_id)
);

CREATE INDEX recent_missed_call ON missed_call_recoveries(tenant_id,e164,reserved_at DESC) WHERE disposition IN ('reserved','sent');

CREATE TABLE ai_sessions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  member_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('support_chat','support_voice','business_chat','business_voice','insights','draft','marketing')),
  model_key text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)
);

CREATE TABLE ai_exchanges (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL,
  turn_number int NOT NULL CHECK (turn_number>=0),
  prompt_ciphertext bytea NOT NULL,
  response_ciphertext bytea,
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES ai_sessions(tenant_id, id),
  UNIQUE (tenant_id,session_id,turn_number)
);

CREATE TABLE assistant_grants (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  member_id uuid NOT NULL,
  oauth_grant_id uuid NOT NULL,
  external_app text NOT NULL,
  selected_tools text[] NOT NULL,
  revoked_at timestamptz,
  CHECK (selected_tools <@ ARRAY['search_clients','search_properties','search_requests','search_quotes','search_jobs','search_invoices','upsert_client','upsert_property','create_request','create_quote']::text[]),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,oauth_grant_id)
);

CREATE TABLE ai_tool_calls (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  session_id uuid,
  grant_id uuid,
  conversation_id uuid,
  tool text NOT NULL,
  request_key text NOT NULL,
  arguments_hash bytea NOT NULL,
  decision text NOT NULL CHECK (decision IN ('denied','allowed','succeeded','failed')),
  policy_version text NOT NULL,
  resource_id uuid,
  occurred_at timestamptz NOT NULL,
  CHECK (num_nonnulls(session_id,grant_id,conversation_id)=1),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES ai_sessions(tenant_id, id),
  FOREIGN KEY (tenant_id, grant_id) REFERENCES assistant_grants(tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES receptionist_conversations(tenant_id, id),
  UNIQUE (tenant_id,request_key)
);

CREATE TABLE ai_quote_settings (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  auto_draft boolean NOT NULL DEFAULT false,
  high_value_minor bigint CHECK (high_value_minor>=0),
  currency char(3) NOT NULL,
  request_archive_days int CHECK (request_archive_days>0),
  quote_archive_days int CHECK (quote_archive_days>0),
  approved_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id)
);

CREATE TABLE ai_draft_proposals (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  quote_id uuid NOT NULL,
  generation_key text NOT NULL,
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('one_off','automatic')),
  state text NOT NULL CHECK (state IN ('draft','reviewed','sent','discarded')),
  source_refs jsonb NOT NULL,
  reviewed_by uuid,
  created_at timestamptz NOT NULL,
  reviewed_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES requests(tenant_id, id),
  FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
  FOREIGN KEY (tenant_id, reviewed_by) REFERENCES members(tenant_id, id),
  UNIQUE (tenant_id,generation_key)
);

CREATE TABLE quote_value_alerts (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  proposal_id uuid NOT NULL,
  threshold_minor bigint NOT NULL,
  actual_minor bigint NOT NULL CHECK (actual_minor>threshold_minor),
  notified_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES ai_draft_proposals(tenant_id, id),
  UNIQUE (tenant_id,proposal_id)
);

-- Historical cycles snapshot the plan terms applicable at the instant of admission.
ALTER TABLE receptionist_cycles ADD CONSTRAINT nonoverlapping_conversation_cycles
  EXCLUDE USING gist (tenant_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&);

-- Atomically admit one billable conversation, including simultaneous calls to the same number.
-- The public-site chat product and verified test numbers are exempt from phone/SMS usage.
CREATE FUNCTION engage_receptionist_conversation(tenant_key uuid, conversation_key uuid)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  conversation receptionist_conversations%ROWTYPE;
  cycle receptionist_cycles%ROWTYPE;
  settings receptionist_settings%ROWTYPE;
  charge integer;
BEGIN
  SELECT * INTO STRICT conversation FROM receptionist_conversations
   WHERE tenant_id=tenant_key AND id=conversation_key FOR UPDATE;
  IF conversation.state NOT IN ('offered','paused') THEN RETURN conversation.state; END IF;
  IF conversation.channel <> 'site_chat' THEN
    SELECT * INTO STRICT settings FROM receptionist_settings WHERE tenant_id=tenant_key FOR SHARE;
    IF (conversation.channel='sms' AND NOT settings.sms_enabled)
      OR (conversation.channel='voice' AND NOT settings.voice_enabled) THEN
      UPDATE receptionist_conversations SET state='paused' WHERE tenant_id=tenant_key AND id=conversation_key;
      RETURN 'paused';
    END IF;
    IF conversation.is_test THEN
      IF NOT EXISTS (SELECT FROM receptionist_test_numbers
                     WHERE tenant_id=tenant_key AND e164=conversation.remote_address) THEN
        RAISE EXCEPTION 'Unknown Receptionist test number' USING ERRCODE='23514';
      END IF;
    ELSE
      SELECT * INTO STRICT cycle FROM receptionist_cycles WHERE tenant_id=tenant_key AND id=conversation.cycle_id
        AND conversation.started_at>=starts_at AND conversation.started_at<ends_at FOR UPDATE;
      IF cycle.included_count IS NOT NULL AND cycle.used_count >= cycle.included_count AND settings.pause_at_cap THEN
        UPDATE receptionist_conversations SET state='paused' WHERE tenant_id=tenant_key AND id=conversation_key;
        RETURN 'paused';
      END IF;
      charge := CASE WHEN cycle.used_count >= cycle.included_count THEN cycle.overage_minor ELSE 0 END;
      INSERT INTO receptionist_charges(tenant_id,conversation_id,cycle_id,billable_index,amount_minor,recorded_at)
        VALUES (tenant_key,conversation_key,cycle.id,cycle.used_count+1,charge,transaction_timestamp());
      UPDATE receptionist_cycles SET used_count=used_count+1 WHERE tenant_id=tenant_key AND id=cycle.id;
    END IF;
  END IF;
  UPDATE receptionist_conversations SET state='engaged' WHERE tenant_id=tenant_key AND id=conversation_key;
  RETURN 'engaged';
END
$$;

-- A single source event must not initiate a second initial Google review ask during
-- the six-month cooldown, even when different workers race on different event types.
ALTER TABLE review_asks ADD CONSTRAINT nonoverlapping_client_review_asks
 EXCLUDE USING gist (tenant_id WITH =,client_id WITH =,tstzrange(initial_at,next_eligible_at,'[)') WITH &&);
ALTER TABLE review_asks ADD CHECK (next_eligible_at>initial_at);

-- Rewards share the same outstanding balance as cash and account-credit allocations.
CREATE FUNCTION invoice_unallocated(t uuid,i uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
 SELECT invoice_balance_before_rewards(t,i)-coalesce(sum(amount_minor),0)
 FROM referral_redemptions WHERE tenant_id=t AND invoice_id=i AND journal_id IS NOT NULL AND removed_at IS NULL
$$;

CREATE FUNCTION validate_referral_redemption() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bill invoices%ROWTYPE;
  credit referral_credits%ROWTYPE;
  expected_minor bigint;
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Record removal with a dated reversal' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.removed_at IS NOT NULL OR
       (NEW.tenant_id,NEW.id,NEW.credit_id,NEW.invoice_id,NEW.applied_at,NEW.amount_minor)
       IS DISTINCT FROM (OLD.tenant_id,OLD.id,OLD.credit_id,OLD.invoice_id,OLD.applied_at,OLD.amount_minor)
       OR (OLD.journal_id IS NOT NULL AND OLD.journal_id IS DISTINCT FROM NEW.journal_id) THEN
      RAISE EXCEPTION 'Redemption identity, amount and past postings are immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  SELECT * INTO STRICT bill FROM invoices WHERE tenant_id=NEW.tenant_id AND id=NEW.invoice_id FOR UPDATE;
  SELECT * INTO STRICT credit FROM referral_credits WHERE tenant_id=NEW.tenant_id AND id=NEW.credit_id FOR UPDATE;
  IF bill.client_id<>credit.referrer_id OR bill.currency<>credit.currency THEN
    RAISE EXCEPTION 'Referral credit client or currency mismatch' USING ERRCODE='23514';
  END IF;
  IF NEW.removed_at IS NOT NULL THEN
    IF NEW.reversal_journal_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM journal_entries WHERE tenant_id=NEW.tenant_id AND id=NEW.reversal_journal_id AND posted AND reversal_of=NEW.journal_id
    ) THEN RAISE EXCEPTION 'Missing posted reversal for the original reward entry' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF (bill.state='draft' AND NEW.journal_id IS NOT NULL)
      OR (bill.state='issued' AND NEW.journal_id IS NULL)
      OR bill.state NOT IN ('draft','issued') THEN
    RAISE EXCEPTION 'Reserve a draft reward or post an issued reward' USING ERRCODE='23514';
  END IF;
  expected_minor:=coalesce(credit.reward_minor,round(greatest(bill.subtotal_minor-bill.discount_minor,0)::numeric*credit.basis_points/10000));
  IF expected_minor<>NEW.amount_minor OR NEW.amount_minor>invoice_unallocated(NEW.tenant_id,NEW.invoice_id) THEN
    RAISE EXCEPTION 'Reward must be applied whole to an eligible balance' USING ERRCODE='23514';
  END IF;
  IF NEW.journal_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM journal_entries j JOIN journal_lines l ON (l.tenant_id,l.entry_id)=(j.tenant_id,j.id)
    WHERE j.tenant_id=NEW.tenant_id AND j.id=NEW.journal_id AND j.posted AND j.currency=bill.currency
    GROUP BY j.id HAVING sum(l.credit_minor)=NEW.amount_minor
  ) THEN RAISE EXCEPTION 'Reward requires a matching posted journal' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER enforce_referral_redemption BEFORE INSERT OR UPDATE OR DELETE ON referral_redemptions
FOR EACH ROW EXECUTE FUNCTION validate_referral_redemption();

CREATE FUNCTION verify_issued_referral_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT FROM invoices i JOIN referral_redemptions r ON (r.tenant_id,r.invoice_id)=(i.tenant_id,i.id)
    WHERE i.tenant_id=NEW.tenant_id AND i.id=NEW.id AND i.state<>'draft' AND r.journal_id IS NULL AND r.removed_at IS NULL
  ) THEN RAISE EXCEPTION 'Issue reserved referral rewards in the same transaction as the invoice' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER issued_referral_reservation AFTER UPDATE OF state ON invoices
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_issued_referral_reservation();
