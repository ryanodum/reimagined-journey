// Match template words at token boundaries so ordinary hostnames and opaque keys
// containing similar text (e.g. myexample.com) remain usable.
const templateWord = /(?:^|[^a-z0-9])(?:your-|(?:replace-with|changeme\d*|placeholder\d*)(?=$|[^a-z0-9]))/i;
const exampleDomain = /(?:^|[^a-z0-9-])example\.(?:com|test)(?=$|[^a-z0-9.-])/i;

export function requireProductionRuntime(
  env: NodeJS.ProcessEnv,
  { role }: { role?: 'api' | 'worker' } = {},
): void {
  if (env.NODE_ENV !== 'production') return;

  const violations: string[] = [];
  if (env.FSM_TURNSTILE_SECRET_KEY && !env.NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY?.trim()) {
    violations.push('NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY is required when FSM_TURNSTILE_SECRET_KEY is configured');
  }
  if (env.NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY && !env.FSM_TURNSTILE_SECRET_KEY?.trim()) {
    violations.push('FSM_TURNSTILE_SECRET_KEY is required when NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY is configured');
  }
  if (env.FSM_QBO_ENVIRONMENT !== undefined && !['sandbox', 'production'].includes(env.FSM_QBO_ENVIRONMENT)) {
    violations.push('FSM_QBO_ENVIRONMENT must be sandbox or production');
  }
  if (env.FSM_SAAS_BILLING_MODE && !['stripe', 'production'].includes(env.FSM_SAAS_BILLING_MODE)) {
    violations.push('FSM_SAAS_BILLING_MODE must be stripe, production, or unset');
  }
  if (env.FSM_STORAGE_MODE !== 's3') violations.push('FSM_STORAGE_MODE must be s3');
  for (const name of [
    'FSM_STORAGE_ENDPOINT', 'FSM_STORAGE_BUCKET', 'FSM_STORAGE_REGION',
    'FSM_STORAGE_ACCESS_KEY_ID', 'FSM_STORAGE_SECRET_ACCESS_KEY',
    'FSM_SECURITY_KEY', 'FSM_COMMS_VAULT_KEY', 'FSM_EXPORT_ENCRYPTION_KEY',
    'FSM_DEVELOPER_HOOK_KEY', 'FSM_AI_HISTORY_KEY', 'FSM_ACCOUNTING_VAULT_KEY',
    'FSM_HUB_MAIL_KEY', 'FSM_STRIPE_SECRET_KEY',
  ]) {
    const value = env[name]?.trim();
    if (!value) {
      violations.push(`${name} is required`);
      continue;
    }
    const hostname = name === 'FSM_STORAGE_ENDPOINT' ? URL.parse(value)?.hostname : undefined;
    const subject = hostname?.replace(/\.$/, '') || value;
    if (templateWord.test(value) || exampleDomain.test(subject) ||
        (name === 'FSM_STORAGE_BUCKET' && value.toLowerCase() === 'fieldwork-example')) {
      violations.push(`${name} must be configured with a non-placeholder value`);
    }
  }

  // Both dispatch and booking currently implement Google as their live transport.
  if (env.FSM_ROUTES_MODE !== 'google') violations.push('FSM_ROUTES_MODE must be google');
  for (const name of [
    'FSM_VEHICLE_SMS_MODE', 'FSM_QUOTE_MESSAGES_MODE', 'FSM_TELEPHONY_MODE',
    'FSM_WORKFORCE_MAIL_MODE', 'FSM_HUB_MAIL_MODE',
  ]) {
    if (env[name] !== 'production') violations.push(`${name} must be production`);
  }
  // These adapters have live defaults when NODE_ENV is production.
  for (const name of [
    'FSM_FIELD_PUSH_MODE', 'FSM_ASSISTANT_PROVIDER',
    'FSM_REQUEST_AI_PROVIDER', 'FSM_PLACES_MODE', 'FSM_PROPERTY_MODE',
  ]) {
    if (env[name] === 'simulator') violations.push(`${name} cannot be simulator`);
  }
  if (env.FSM_MEDIA_EMBEDDINGS_MODE !== 'production' && env.FSM_MEDIA_EMBEDDINGS_MODE !== 'disabled') {
    violations.push('FSM_MEDIA_EMBEDDINGS_MODE must be production or disabled');
  }
  if ((role === 'worker' || env.FSM_READY_CHECK_REDIS === '1') && !env.FSM_REDIS_URL?.trim()) {
    violations.push('FSM_REDIS_URL is required');
  }
  if (violations.length) throw new Error('Invalid production configuration:\n- ' + violations.join('\n- '));
}
