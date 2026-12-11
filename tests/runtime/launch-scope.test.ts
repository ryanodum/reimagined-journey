import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { spanish } from '../../apps/web/lib/es.ts';
import {
  DISABLED_LAUNCH_PREFIXES,
  disabledLaunchRoute,
  isLaunchHrefEnabled,
  legacyModulesEnabled,
  type DisabledLaunchModule,
} from '../../packages/contracts/src/launch-scope.ts';

const deferred: Record<DisabledLaunchModule, string> = {
  bookkeeping: '/bookkeeping',
  financialServices: '/financial-services',
  commercialProjects: '/projects',
  businessUnits: '/workforce/business-units',
  replenishment: '/inventory/replenishment',
  dispatchPro: '/workforce/dispatch-pro',
  marketingStudio: '/marketing',
  websiteBuilder: '/website',
  receptionist: '/receptionist',
  marketplace: '/marketplace',
  developerApps: '/developers',
  unmeteredAssistant: '/ai',
  fieldTerminals: '/settings/field-terminals',
  multiLocation: '/accounts',
};

test('launch mode gates each deferred route and its descendants with a customer-facing explanation', () => {
  assert.equal(legacyModulesEnabled({}), false);
  for (const [module, prefix] of Object.entries(deferred)) {
    for (const path of [prefix, prefix + '/', prefix + '/detail/history']) {
      const gate = disabledLaunchRoute(path, {});
      assert.ok(gate, path);
      assert.equal(gate.module, module);
      assert.equal(gate.prefix, prefix);
      assert.ok(gate.title.trim());
      assert.ok(gate.reason.trim());
      assert.doesNotMatch(gate.title + ' ' + gate.reason, /jobber|benchmark|legacy/i);
      assert.equal(isLaunchHrefEnabled(path, {}), false, path);
    }
    assert.equal(disabledLaunchRoute(prefix + '-other', {}), null);
  }
});

test('every deferred module has a Spanish guard title', () => {
  for (const { title } of DISABLED_LAUNCH_PREFIXES) {
    assert.ok(spanish[title]?.trim(), title);
  }
});

test('the launch review workspace opens directly and keeps other marketing routes gated', () => {
  for (const path of ['/marketing/retention', '/marketing/retention/', '/marketing/retention?tab=reviews'])
    assert.equal(isLaunchHrefEnabled(path, {}), true, path);
  for (const path of ['/marketing', '/marketing/connect', '/marketing/retention/drafts', '/marketing/retention-old'])
    assert.equal(disabledLaunchRoute(path, {})?.module, 'marketingStudio', path);
});

test('the core loop, secondary tools, and settings remain in launch scope', () => {
  const core = [
    '/today', '/schedule', '/clients', '/requests', '/quotes', '/jobs', '/billing', '/workforce',
    '/reports', '/reports/schedules', '/settings', '/pricebook', '/pipeline', '/memberships',
    '/expenses', '/field-records', '/inventory', '/workforce/commissions', '/automations',
    '/messages', '/communications', '/forms', '/settings/team', '/settings/custom-fields',
    '/settings/exports', '/settings/client-hub', '/settings/security', '/settings/imports/invoices',
    '/settings/accounting', '/settings/documents', '/settings/language', '/activity', '/support',
  ];
  for (const path of core) {
    assert.equal(isLaunchHrefEnabled(path, {}), true, path);
    assert.equal(disabledLaunchRoute(path, {}), null, path);
  }
});

test('either legacy flag re-enables every deferred route only for an exact true value', () => {
  for (const flag of ['NEXT_PUBLIC_FSM_ENABLE_LEGACY_MODULES', 'FSM_ENABLE_LEGACY_MODULES']) {
    for (const value of ['false', 'TRUE', '1', '']) {
      assert.equal(legacyModulesEnabled({ [flag]: value }), false);
    }
    const env = { [flag]: 'true' };
    assert.equal(legacyModulesEnabled(env), true);
    for (const prefix of Object.values(deferred)) {
      for (const path of [prefix, prefix + '/details']) {
        assert.equal(disabledLaunchRoute(path, env), null, path);
        assert.equal(isLaunchHrefEnabled(path, env), true, path);
      }
    }
  }
});

test('the workspace applies launch scope to tool links and direct visits', () => {
  const shell = readFileSync(new URL('../../apps/web/components/Shell.tsx', import.meta.url), 'utf8');
  assert.match(shell, /isLaunchHrefEnabled\(href, launchEnv\)\) more\.push/);
  assert.match(shell, /disabledLaunchRoute\(path, launchEnv\)/);
  assert.match(shell, /role="status">\{t\(disabled\.reason\)\}/);
  assert.match(shell, /href="\/today">\{t\('Back to Today'\)\}/);
  const schedules = shell.split('\n').find(line => line.includes("'/reports/schedules':"));
  assert.ok(schedules);
  assert.doesNotMatch(schedules, /App Marketplace/i);
  assert.match(schedules, /reporting schedule permissions/);
});
