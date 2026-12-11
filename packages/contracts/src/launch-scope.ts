export type DisabledLaunchModule =
  | 'bookkeeping'
  | 'financialServices'
  | 'commercialProjects'
  | 'businessUnits'
  | 'replenishment'
  | 'dispatchPro'
  | 'marketingStudio'
  | 'websiteBuilder'
  | 'receptionist'
  | 'marketplace'
  | 'developerApps'
  | 'unmeteredAssistant'
  | 'fieldTerminals'
  | 'multiLocation';

type LaunchEnv = Record<string, string | undefined>;
type DisabledRoute = Readonly<{
  prefix: string;
  module: DisabledLaunchModule;
  title: string;
  reason: string;
}>;

export function legacyModulesEnabled(env: LaunchEnv = process.env): boolean {
  return env.NEXT_PUBLIC_FSM_ENABLE_LEGACY_MODULES === 'true' || env.FSM_ENABLE_LEGACY_MODULES === 'true';
}

const reason = 'This module is not enabled in Fieldwork.';
export const DISABLED_LAUNCH_PREFIXES: readonly DisabledRoute[] = [
  { prefix: '/bookkeeping', module: 'bookkeeping', title: 'Bookkeeping', reason },
  { prefix: '/financial-services', module: 'financialServices', title: 'Financial services', reason },
  { prefix: '/projects', module: 'commercialProjects', title: 'Commercial projects', reason },
  { prefix: '/workforce/business-units', module: 'businessUnits', title: 'Business units', reason },
  { prefix: '/inventory/replenishment', module: 'replenishment', title: 'Replenishment', reason },
  { prefix: '/workforce/dispatch-pro', module: 'dispatchPro', title: 'Dispatch Pro', reason },
  { prefix: '/marketing', module: 'marketingStudio', title: 'Marketing', reason },
  { prefix: '/website', module: 'websiteBuilder', title: 'Website', reason },
  { prefix: '/receptionist', module: 'receptionist', title: 'Receptionist', reason },
  { prefix: '/marketplace', module: 'marketplace', title: 'App Marketplace', reason },
  { prefix: '/developers', module: 'developerApps', title: 'Developer applications', reason },
  { prefix: '/ai', module: 'unmeteredAssistant', title: 'Assistant', reason },
  { prefix: '/settings/field-terminals', module: 'fieldTerminals', title: 'Field terminals', reason },
  { prefix: '/accounts', module: 'multiLocation', title: 'Switch workspace', reason },
];

export function disabledLaunchRoute(pathname: string, env?: LaunchEnv): DisabledRoute | null {
  if (legacyModulesEnabled(env)) return null;
  const path = pathname.split(/[?#]/, 1)[0];
  if (path === '/marketing/retention' || path === '/marketing/retention/') return null;
  return DISABLED_LAUNCH_PREFIXES.find(({ prefix }) => path === prefix || path.startsWith(prefix + '/')) ?? null;
}

export function isLaunchHrefEnabled(href: string, env?: LaunchEnv): boolean {
  return disabledLaunchRoute(href, env) === null;
}
