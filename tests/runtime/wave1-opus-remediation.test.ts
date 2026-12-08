import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { PassThrough, type Readable } from 'node:stream';
import test from 'node:test';
import ts from 'typescript';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import { parseImport, vcardFile } from '../../packages/domains/src/crm-file-formats.ts';
import { payrollTips } from '../../packages/domains/src/partner-work.ts';
import {
  setUploadTenant,
  streamedUploadLimit,
  UploadCapacityError,
} from '../../services/api/src/upload-limit.ts';
import { processMemberships } from '../../services/worker/src/memberships.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';
import { formatMinor } from '../../apps/central/components/money.ts';
import type { FieldSnapshot } from '../../packages/contracts/src/field-offline.ts';

const src = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const web = (path: string) => src('apps/web/components/' + path);
function component(path: string, modules: Record<string, unknown>, Form = FormData) {
  const js = ts.transpileModule(web(path), {
    fileName: path,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exports: Record<string, Function> = {};
  new Function('require', 'exports', 'FormData', js)((name: string) => modules[name] ?? {}, exports, Form);
  return exports;
}

test('progress billing submits and displays JPY on a USD tenant', async () => {
  const money = component('workforce/model.ts', {});
  const seen: { op: string; input: Record<string, any> }[] = [];
  const forms: Function[] = [];
  const pickerCurrencies: string[] = [];
  const labels: string[] = [];
  const jsx = (type: unknown, props: Record<string, any>) => {
    if (type === 'form') forms.push(props.onSubmit);
    if (props.currency) pickerCurrencies.push(props.currency);
    if (type === 'label')
      labels.push(
        [props.children]
          .flat()
          .filter((v) => typeof v === 'string')
          .join(''),
      );
    return null;
  };
  const state = [
    { credits: [], schedule: null },
    '',
    [{ label: 'Work', kind: 'fixed', value: '500', due: '' }],
    false,
  ];
  const form = new FormData();
  form.set('amount', '500');
  const panel = component(
    'billing/ProgressBilling.tsx',
    {
      'react/jsx-runtime': { jsx, jsxs: jsx },
      react: { useState: () => [state.shift(), () => {}], useEffect: () => {} },
      '../WebLocale': { useWebLocale: () => ({ t: (s: string) => s }) },
      './model': money,
      './commands': {
        useBillingMutation: () => (op: string, _type: string, input: Record<string, any>) =>
          seen.push({ op, input }),
      },
      './billing-pages': {
        useBillingChoice: () => ({
          id: 'job',
          page: {},
          selected: { clientId: 'client', currency: 'JPY', canDeposit: true, canSchedule: true },
        }),
      },
    },
    class {
      constructor() {
        return form;
      }
    } as typeof FormData,
  );
  const pending: Promise<unknown>[] = [];
  panel.default({
    h: { currency: 'USD', today: '2026-12-07' },
    revision: 0,
    run: (fn: Function) => pending.push(Promise.resolve(fn())),
  });
  for (const submit of forms) submit({ preventDefault() {}, currentTarget: { reset() {} } });
  await Promise.all(pending);
  assert.deepEqual(
    seen.map(({ op }) => op),
    ['recordFinancialDeposit', 'createFinancialProgress'],
  );
  assert.equal(seen[0].input.amountMinor, '500');
  assert.equal(seen[0].input.currency, 'JPY');
  assert.equal(seen[1].input.stages[0].amountMinor, '500');
  assert.deepEqual(pickerCurrencies, ['JPY']);
  assert.ok(labels.some((label) => label.includes('JPY')));
});

test('upload reservations respect tenant and global limits and return capacity on finish', async () => {
  const hook = streamedUploadLimit(1, 1, 10000, 2);
  async function reserve(tenant: string) {
    const raw = Object.assign(new EventEmitter(), { socket: { remoteAddress: '127.0.0.1' } });
    const req = { raw, headers: {}, url: '/test', method: 'POST' } as Parameters<typeof hook>[0];
    const reply = { raw: new EventEmitter() } as Parameters<typeof hook>[1];
    const body = new PassThrough();
    setUploadTenant(req, tenant);
    let out!: Readable;
    hook(req, reply, body, (_, stream) => {
      out = stream!;
    });
    const result = once(out, 'data');
    body.end(Buffer.alloc(2));
    await result;
    return () => reply.raw.emit('finish');
  }
  const first = await reserve('a');
  await assert.rejects(reserve('a'), UploadCapacityError);
  const second = await reserve('b');
  await assert.rejects(reserve('c'), UploadCapacityError);
  first();
  (await reserve('c'))();
  second();
  assert.match(src('services/api/src/public-forms.ts'), /setUploadTenant\(req, await checkForm/);
});

test('edited vCard addresses keep metadata only for unambiguous value matches', () => {
  const properties = ['First', 'Second', 'Third'].map((addressLine, i) => ({
    id: id(),
    addressLine,
    city: 'Austin',
    latitude: i,
    customFields: [i],
  }));
  const text = vcardFile([
    {
      clientId: id(),
      displayName: 'Client',
      contacts: '[]',
      tags: '[]',
      properties: JSON.stringify(properties),
    },
  ]).toString();
  const addresses = text.match(/^ADR:[^\r\n]*/gm)!;
  const edited = text.replace(
    addresses.join('\r\n'),
    [addresses[2].replace('Third', ' THIRD '), addresses[1], addresses[0].replace('First', 'Fourth')].join(
      '\r\n',
    ),
  );
  const read = (card: string) => JSON.parse(parseImport(Buffer.from(card), 'vcard')[0].properties);
  const rows = read(edited);
  assert.deepEqual(
    rows.map((p: { id?: string }) => p.id),
    [properties[2].id, properties[1].id, undefined],
  );
  assert.deepEqual(rows[0].customFields, [2]);
  assert.equal(rows[2].latitude, undefined);
  assert.equal(read(text.replace(addresses[0] + '\r\n', ''))[0].id, properties[1].id);
});

test('payroll exports signed net tips including a refund-only period', () => {
  const rows = [
    { kind: 'invoice_tip', amount: '500' },
    { kind: 'tip_adjustment', amount: '-175' },
    { kind: 'commission', amount: '800' },
  ];
  assert.equal(payrollTips(rows), '3.25');
  assert.equal(payrollTips([rows[1]]), '-1.75');
  assert.equal(payrollTips([{ kind: 'tip_adjustment', amount: '-1' }]), '-0.01');
  assert.match(web('workforce/PayrollPanel.tsx'), /tip_adjustment' \? t\('Tip adjustment'\)/);
  assert.equal(formatMinor('10.01', 'USD'), '—');
});

test('session expiry follows the issuing server across foreground and cached restoration', async (ctx) => {
  const vault = new Map<string, string>();
  Object.assign(globalThis, { __DEV__: true, remediationVault: vault });
  const modules: Record<string, string> = {
    'react-native': "export const Platform={OS:'ios'}",
    'expo-secure-store':
      'export const getItemAsync=k=>remediationVault.get(k),setItemAsync=(k,v)=>remediationVault.set(k,v),deleteItemAsync=k=>remediationVault.delete(k)',
    './locale': 'export const t=x=>x,translateError=x=>x',
    './upload': 'export const pickAndSend=()=>{}',
    '../../../packages/domains/src/field-sync-store': 'export class SyncIssue extends Error{}',
  };
  const hooks = registerHooks({
    resolve(name, ctx, next) {
      if (ctx.parentURL?.includes('/apps/mobile/src/') && name in modules)
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(modules[name]) };
      return next(name, ctx);
    },
  });
  ctx.after(() => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, 'remediationVault');
  });
  const file = '../../apps/mobile/src/transport.ts';
  const mobile = await import(file);
  const server = Date.parse('2026-12-07T12:00:00Z');
  let local = server + 86400000;
  ctx.mock.method(Date, 'now', () => local);
  ctx.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      {
        accessToken: id(),
        viewer: { tenantId: 'tenant', memberId: 'member' },
        expiresAt: new Date(server + 3600000).toISOString(),
      },
      { headers: { date: new Date(server).toUTCString() } },
    ),
  );
  await mobile.login('tenant', 'worker', 'password');
  assert.equal(mobile.enforceSessionExpiry(), false);
  assert.equal((await mobile.backgroundViewer()).state, 'active');
  const restarted = await import(file + '?restored');
  local += 3600001;
  assert.equal((await restarted.backgroundViewer()).state, 'expired');
  await mobile.expireSession();
});

test('office forms, signed waivers, field clocks and legacy billing recovery', async (suite) => {
  const { admin, worker, t, owner, client, contact, access, command, rest, graph, wallet, today } =
    await salesFixture(suite);
  const query = (sql: string, ...args: unknown[]) => admin.query(sql, [t, ...args]);
  await suite.test('business-unit create and edit serialize only GraphQL input fields', async () => {
    const money = component('quotes/model.ts', {});
    const form = new FormData();
    for (const [k, v] of Object.entries({
      code: 'WEST',
      name: 'West',
      currency: 'USD',
      goal: '125.25',
      divisionKind: 'service',
    }))
      form.set(k, v);
    const { businessUnitInput } = component('BusinessUnitsPanel.tsx', {
      './quotes/model': money,
      './workforce/model': { val: (f: FormData, k: string) => String(f.get(k) ?? '') },
    });
    const create = businessUnitInput(form);
    assert.equal(create.monthlyRevenueGoalMinor, '12525');
    assert.ok(!('goal' in create));
    const unit = await command('saveBusinessUnit', 'BusinessUnitInput', { ...create, commandId: id() }, 'id');
    form.set('goal', '77');
    await command(
      'saveBusinessUnit',
      'BusinessUnitInput',
      { ...businessUnitInput(form, unit), commandId: id() },
      'id',
    );
    assert.equal(
      (
        await query(
          'SELECT monthly_revenue_goal_minor FROM business_units WHERE tenant_id=$1 AND id=$2',
          unit.id,
        )
      ).rows[0].monthly_revenue_goal_minor,
      '7700',
    );
  });
  await suite.test(
    'officer execution precedes delivery; both signed snapshots resist edits and deletion',
    async () => {
      const project = await command(
        'createCommercialProject',
        'CommercialProjectInput',
        {
          commandId: id(),
          projectNumber: 'WEST',
          name: 'Site',
          contractValueMinor: '1000',
          currency: 'USD',
          clientId: client,
        },
        'id',
      );
      const input = {
        commandId: id(),
        projectId: project.id,
        waiverKind: 'conditional_final',
        throughDate: today,
        amountMinor: '1000',
      };
      const lien = await command('createProjectLienWaiver', 'ProjectWaiverInput', input, 'id');
      await command(
        'signProjectLienWaiver',
        'ProjectWaiverSignature',
        { commandId: id(), waiverId: lien.id, signedByName: 'Officer', signatureData: 'Officer' },
        'id',
      );
      await command(
        'sendLienWaiver',
        'SendLienInput',
        { commandId: id(), waiverId: lien.id, contactId: contact },
        'id',
      );
      const {
        listProjectLienWaivers: [record],
      } = await graph(
        'query($i:CommercialProjectKey!){listProjectLienWaivers(input:$i){status signedByMemberId deliveries{contactId deliveredAt}}}',
        { i: { projectId: project.id } },
      );
      assert.equal(record.status, 'signed');
      assert.equal(record.signedByMemberId, owner);
      assert.equal(record.deliveries[0].contactId, contact);
      assert.ok(Date.parse(record.deliveries[0].deliveredAt));
      const template = await command(
        'saveWaiverTemplate',
        'WaiverTemplateInput',
        { commandId: id(), name: 'Access', body: 'Terms', requireSignature: true, active: true },
        'id',
      );
      const service = (
        await query(
          "INSERT INTO signed_service_waivers(tenant_id,template_id,client_id,title,body_snapshot,require_signature,status,signer_name,signature_data,signed_at) VALUES($1,$2,$3,'Access','Terms',true,'signed','Jo','Jo',now()) RETURNING id",
          template.id,
          client,
        )
      ).rows[0];
      for (const [table, key] of [
        ['signed_service_waivers', service.id],
        ['project_lien_waivers', lien.id],
      ]) {
        await assert.rejects(
          query('UPDATE ' + table + " SET terms_snapshot='replacement' WHERE tenant_id=$1 AND id=$2", key),
          /immutable|append-only/,
        );
        await assert.rejects(
          query('DELETE FROM ' + table + ' WHERE tenant_id=$1 AND id=$2', key),
          /immutable|append-only/,
        );
      }
      assert.match(
        web('ProjectsPanel.tsx'),
        /w\.status === 'signed' && w\.signedByMemberId && \([\s\S]*?name="sendLienWaiver"/,
      );
    },
  );
  await suite.test(
    'sleep-truncated evidence cannot shorten shifts or put a clock-out in the future',
    async () => {
      const field = await seedFieldDay(admin, t);
      await rest(
        '/v1/field/snapshot',
        {
          installKey: id(),
          locale: 'en',
          platform: 'ios',
          recoveryVisitIds: Array.from({ length: 201 }, () => id()),
        },
        access,
        400,
      );
      const snap: FieldSnapshot = await rest(
        '/v1/field/snapshot',
        { installKey: id(), locale: 'en', platform: 'ios' },
        access,
      );
      const visit = snap.visits.find((v) => v.id === field.today.id)!;
      const bootId = id();
      const start = Date.now() - 3600000;
      async function tick(timerId: string, action: string, wall: number, elapsed: number, status = 200) {
        return rest(
          '/v1/field/sync',
          {
            deviceId: snap.deviceId,
            visitId: visit.id,
            baseVersion: visit.version,
            operationId: id(),
            body: {
              kind: 'timer_event',
              action,
              timerId,
              bootId,
              instant: new Date(wall).toISOString(),
              monotonicMs: elapsed,
            },
          },
          access,
          status,
        );
      }
      const timer = id();
      await tick(timer, 'start', start, 1000);
      const first = await query(
        'SELECT start_monotonic_ms,start_boot_id FROM time_entries WHERE tenant_id=$1 AND id=$2',
        timer,
      );
      assert.deepEqual(first.rows[0], { start_monotonic_ms: '1000', start_boot_id: bootId });
      assert.equal(
        (
          await query(
            "SELECT FROM audit_events WHERE tenant_id=$1 AND object_id=$2 AND object_type='timesheet'",
            timer,
          )
        ).rowCount,
        1,
      );
      await tick(timer, 'stop', start + 3000000, 31000);
      assert.equal(
        (
          await query(
            'SELECT extract(epoch FROM ended_at-started_at)::int AS seconds FROM time_entries WHERE tenant_id=$1 AND id=$2',
            timer,
          )
        ).rows[0].seconds,
        3000,
      );
      const next = id(),
        now = Date.now() - 1000;
      await tick(next, 'start', now, 1000);
      await tick(next, 'stop', now - 1000, 901000, 409);
      assert.equal(
        (await query('SELECT ended_at FROM time_entries WHERE tenant_id=$1 AND id=$2', next)).rows[0]
          .ended_at,
        null,
      );
      assert.doesNotMatch(src('apps/mobile/src/field/FieldDay.tsx'), /performance\.now/);
    },
  );
  await suite.test('a tablet push token changes owner across tenant boundaries', async () => {
    const token = 'ExpoPushToken[' + id() + ']';
    const other = await salesFixture(suite);
    for (const [tenant, member, pool] of [
      [t, owner, admin],
      [other.t, other.owner, other.admin],
    ] as const) {
      const device = id();
      await pool.query(
        "INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform) VALUES($1,$2,$3,$2,'ios')",
        [tenant, device, member],
      );
      const session = (
        await pool.query('SELECT id FROM access_sessions WHERE tenant_id=$1 AND member_id=$2', [
          tenant,
          member,
        ])
      ).rows[0];
      const connection = await (tenant === t ? admin : other.db).connect();
      try {
        await connection.query('BEGIN');
        await connection.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
        await connection.query(
          "INSERT INTO field_push_subscriptions(tenant_id,device_id,member_id,session_id,mode,token,enabled) VALUES($1,$2,$3,$4,'expo',$5,true)",
          [tenant, device, member, session.id, token],
        );
        await connection.query('COMMIT');
      } finally {
        await connection.query('ROLLBACK');
        connection.release();
      }
    }
    const { rows } = await admin.query(
      'SELECT tenant_id,enabled,revision FROM field_push_subscriptions WHERE token=$1 ORDER BY enabled',
      [token],
    );
    assert.deepEqual(rows, [
      { tenant_id: t, enabled: false, revision: '2' },
      { tenant_id: other.t, enabled: true, revision: '1' },
    ]);
  });
  await suite.test('custom site paths redirect using the proxy protocol and reject a different host', () => {
    const { proxy } = component('../../sites/proxy.ts', {
      'next/server': {
        NextResponse: class extends Response {
          static redirect(url: URL, status: number) {
            return Response.redirect(url, status);
          }
        },
      },
    });
    const response = (pathname: string) =>
      proxy({
        url: 'http://localhost' + pathname + '?page=1',
        nextUrl: { pathname },
        headers: new Headers({ host: 'site.example', 'x-forwarded-proto': 'https' }),
      });
    assert.equal(response('/site/other.example/faq').status, 404);
    const redirect = response('/site/site.example/faq');
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), 'https://site.example/faq?page=1');
  });
  await suite.test(
    'migration quarantines unknown submissions while new unsubmitted reservations release',
    async () => {
      const card = await wallet('visa');
      const offer = await command(
        'createMembershipOffer',
        'MembershipOfferInput',
        {
          requestId: id(),
          code: 'MONTH',
          name: 'Monthly',
          renewalPeriod: '1 month',
          currency: 'USD',
          feeMinor: '1500',
        },
        'id',
      );
      async function startCycle() {
        const membership = await command(
          'enrollClientMembership',
          'EnrollMembershipInput',
          {
            requestId: id(),
            clientId: client,
            offerId: offer.id,
            startsOn: today,
            billInitialTerm: true,
            autoRenew: true,
            autoCharge: true,
            paymentMethodId: card,
          },
          'id',
        );
        return (
          await query(
            'SELECT id,attempt_id FROM membership_billing_cycles WHERE tenant_id=$1 AND membership_id=$2',
            membership.id,
          )
        ).rows[0];
      }
      const legacy = await startCycle();
      const migration = src('db/263-wave1-opus-remediation.sql');
      await admin.query(migration.slice(0, migration.indexOf(';') + 1));
      const fresh = await startCycle();
      await query(
        "UPDATE payment_attempts SET created_at=now()-interval '23 hours' WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
        [legacy.attempt_id, fresh.attempt_id],
      );
      await processMemberships(worker, t);
      await processMemberships(worker, t);
      const records = await query(
        'SELECT b.id,b.status,a.state FROM membership_billing_cycles b JOIN payment_attempts a ON (a.tenant_id,a.id)=(b.tenant_id,b.attempt_id) WHERE b.tenant_id=$1 AND b.id=ANY($2::uuid[])',
        [legacy.id, fresh.id],
      );
      assert.deepEqual(
        records.rows.find((r) => r.id === legacy.id),
        { id: legacy.id, status: 'needs_review', state: 'created' },
      );
      assert.deepEqual(
        records.rows.find((r) => r.id === fresh.id),
        { id: fresh.id, status: 'past_due', state: 'failed' },
      );
    },
  );
  await suite.test(
    'sequential workspace exports with distinct command IDs reuse pooled connections cleanly',
    async () => {
      const firstId = id(),
        secondId = id();
      const first = await command(
        'requestDataExport',
        'DataExportInput',
        { commandId: firstId },
        'id digest filename',
      );
      const second = await command(
        'requestDataExport',
        'DataExportInput',
        { commandId: secondId },
        'id digest filename',
      );
      assert.equal(first.id, firstId);
      assert.equal(second.id, secondId);
      assert.match(first.digest, /^[a-f0-9]{64}$/);
      assert.match(second.digest, /^[a-f0-9]{64}$/);
    },
  );
});
