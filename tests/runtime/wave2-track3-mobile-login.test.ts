import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { Pool } from 'pg';
import ts from 'typescript';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { seedFieldDay } from '../../apps/mobile/tests/seed-field-day.ts';

const source = (file: string) => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');

test('email-first sessions, recovery and field billing under restricted roles', async (t) => {
  const db = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
  const identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool: app, identityPool: identity });
  t.after(async () => {
    await api.close();
    await Promise.all([app.end(), identity.end(), db.end()]);
  });
  const account = randomUUID(),
    other = randomUUID(),
    closed = randomUUID(),
    user = randomUUID(),
    password = randomUUID();
  const email = user + '@example.test',
    credentials = { email, password };
  await db.query(
    "INSERT INTO tenants(id,display_name,country,currency,access_state) VALUES($1,'North','US','USD','open'),($2,'South','US','USD','open'),($3,'Closed','US','USD','closed')",
    [account, other, closed],
  );
  await db.query(
    "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',15,'paid','month_to_month',tstzrange(now()-interval '1 day',null),9900)",
    [account],
  );
  await db.query('INSERT INTO identities(id,email,password_hash) VALUES ($1,$2,$3)', [
    user,
    email,
    await hashPassword(password),
  ]);
  await db.query(
    "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$3,$3,'Sam','owner','active'),($2,$4,$3,'Sam','admin','active')",
    [account, closed, user, randomUUID()],
  );
  const post = (url: string, payload: object) =>
    api.inject({ method: 'POST', url, payload, remoteAddress: '127.99.21.3' });
  const login = (input: object) => post('/v1/session/login', input);
  const single = await login(credentials);
  assert.equal(single.statusCode, 200, single.body);
  const headers = { authorization: 'Bearer ' + single.json().accessToken };
  const graph = async (query: string, i: object) => {
    const r = await api.inject({
      method: 'POST',
      url: '/api/graphql/2026-11-01',
      headers,
      payload: { query, variables: { i } },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().errors, undefined, r.body);
    return r.json().data;
  };
  await t.test(
    'one active open tenant signs in directly and a supplied tenant remains supported',
    async () => {
      const me = await api.inject({ method: 'GET', url: '/v1/me', headers });
      assert.equal(me.json().tenantId, account);
      assert.equal((await login({ ...credentials, tenantId: account })).statusCode, 200);
      assert.equal((await login({ ...credentials, tenantId: closed })).statusCode, 401);
    },
  );
  await t.test('an authenticator challenge withholds the session credential', async () => {
    await db.query(
      "INSERT INTO member_totp_factors(tenant_id,member_id,totp_secret_encrypted,totp_enabled_at) VALUES($1,$2,'unit-test',now())",
      [account, user],
    );
    try {
      const r = await login(credentials);
      assert.equal(r.statusCode, 202, r.body);
      assert.equal(r.json().factor, 'totp');
      assert.ok(r.json().handle);
      assert.equal(r.json().accessToken, undefined);
    } finally {
      await db.query('DELETE FROM member_totp_factors WHERE tenant_id=$1', [account]);
    }
  });
  await t.test(
    'two active companies are named only after password verification; selection creates no session',
    async () => {
      await db.query(
        "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Sam','admin','active')",
        [other, randomUUID(), user],
      );
      const count = async () =>
        (
          await db.query('SELECT count(*) FROM access_sessions WHERE tenant_id=ANY($1::uuid[])', [
            [account, other],
          ])
        ).rows[0].count;
      const before = await count(),
        r = await login(credentials);
      assert.equal(r.statusCode, 202);
      const workspaces = [
        { id: account, displayName: 'North' },
        { id: other, displayName: 'South' },
      ];
      assert.deepEqual(r.json(), { requiresWorkspaceSelection: true, workspaces });
      assert.deepEqual((await post('/v1/session/workspaces', credentials)).json(), { workspaces });
      assert.equal(await count(), before);
      const selected = await login({ ...credentials, tenantId: other });
      assert.equal(selected.statusCode, 200, selected.body);
      assert.equal(selected.json().accessToken.split('.')[1], other);
    },
  );
  await t.test('unknown identities and wrong passwords have the same response', async () => {
    for (const path of ['/v1/session/login', '/v1/session/workspaces']) {
      const known = await post(path, { email, password: 'Wrong password' }),
        unknown = await post(path, { email: randomUUID() + '@example.test', password });
      assert.equal(known.statusCode, 401, known.body);
      assert.equal(unknown.statusCode, known.statusCode);
      assert.deepEqual(unknown.json(), known.json());
    }
  });
  await t.test(
    'email-only recovery queues one delivery and gives identical public acknowledgements',
    async () => {
      const known = await post('/v1/credential/recover', { email });
      const unknown = await post('/v1/credential/recover', { email: randomUUID() + '@example.test' });
      assert.equal(known.statusCode, 202, known.body);
      assert.equal(unknown.statusCode, 202);
      assert.deepEqual(known.json(), { accepted: true });
      assert.deepEqual(known.json(), unknown.json());
      assert.equal(
        (await db.query('SELECT FROM security_recovery_requests WHERE email=$1', [email])).rowCount,
        1,
      );
    },
  );
  const field = await seedFieldDay(db, account);
  await t.test(
    'customer quote totals follow the saved visibility setting for a single proposal',
    async () => {
      const { createQuote: quote } = await graph(
        'mutation($i:CreateQuoteInput!){createQuote(input:$i){id revision}}',
        {
          requestId: randomUUID(),
          clientId: field.client,
          propertyId: field.property,
          lines: [
            { name: 'Repair', quantity: '2', unitPriceMinor: '500', unitCostMinor: '100', taxBps: 1000 },
          ],
        },
      );
      const fields = 'subtotalMinor discountMinor taxMinor totalMinor';
      const price = async () => {
        const r = await api.inject({
          method: 'POST',
          url: '/api/graphql/2026-11-01',
          headers,
          payload: {
            query: 'query($id:ID!){previewQuote(id:$id){' + fields + '}}',
            variables: { id: quote.id },
          },
        });
        assert.equal(r.json().errors, undefined, r.body);
        return r.json().data.previewQuote;
      };
      assert.deepEqual(await price(), {
        subtotalMinor: '1000',
        discountMinor: '0',
        taxMinor: '100',
        totalMinor: '1100',
      });
      await graph('mutation($i:SaveQuoteDraftInput!){saveQuoteDraft(input:$i){revision}}', {
        requestId: randomUUID(),
        quoteId: quote.id,
        expectedRevision: quote.revision,
        showTotal: false,
      });
      assert.deepEqual(await price(), {
        subtotalMinor: null,
        discountMinor: null,
        taxMinor: null,
        totalMinor: null,
      });
    },
  );
  await t.test('equipment discovered on the visit is returned by the property equipment query', async () => {
    const equipment = {
      requestId: randomUUID(),
      propertyId: field.property,
      equipmentType: 'Furnace',
      manufacturer: 'Acme',
      model: 'F12',
      serialNumber: 'A723',
      installedOn: '2021-01-01',
      warrantyExpiresOn: '2031-06-15',
    };
    const saved = await graph(
      'mutation($i:CreatePropertyEquipmentInput!){createPropertyEquipment(input:$i){id}}',
      equipment,
    );
    const r = await api.inject({
      method: 'POST',
      url: '/api/graphql/2026-11-01',
      headers,
      payload: {
        query:
          'query($p:ID!){listPropertyEquipment(propertyId:$p){id equipmentType manufacturer model serialNumber installedOn warrantyExpiresOn}}',
        variables: { p: field.property },
      },
    });
    const { requestId, propertyId, ...facts } = equipment;
    assert.deepEqual(
      r
        .json()
        .data.listPropertyEquipment.find(
          (row: { id: string }) => row.id === saved.createPropertyEquipment.id,
        ),
      { id: saved.createPropertyEquipment.id, ...facts },
    );
  });
  await t.test(
    'wrap-up quote of invoice totals agrees with posted lines, tax and signing balance',
    async () => {
      await db.query(
        "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,quote_line_tax_bps) VALUES($1,$2,0,'Service call',2,1250,400,1000)",
        [account, field.job],
      );
      const day = new Date().toISOString().slice(0, 10);
      const preview = await api.inject({
        method: 'GET',
        url: '/v1/field/jobs/' + field.job + '/invoice-preview?day=' + day,
        headers,
      });
      assert.equal(preview.statusCode, 200, preview.body);
      assert.equal(preview.json().subtotalMinor, '2500');
      assert.equal(preview.json().taxMinor, '250');
      assert.equal(preview.json().totalMinor, '2750');
      const { issueFinancialInvoice: invoice } = await graph(
        'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',
        {
          commandId: randomUUID(),
          jobId: field.job,
          clientId: field.client,
          currency: 'USD',
          issuedOn: day,
          requireUnbilledJob: true,
        },
      );
      const review = await api.inject({
        method: 'GET',
        url: '/v1/field/invoices/' + invoice.id + '/signature-review',
        headers,
      });
      assert.equal(review.statusCode, 200, review.body);
      assert.equal(review.json().invoice.availableMinor, preview.json().totalMinor);
      assert.deepEqual(
        review
          .json()
          .lines.map((l: { description: string; netMinor: string }) => [l.description, l.netMinor]),
        [['Service call', '2500']],
      );
    },
  );
});

test('saved visits remain mounted during revalidation and remote writes require freshness', () => {
  const day = source('apps/mobile/src/field/FieldDay.tsx');
  const render = day.slice(day.indexOf('const checking = online'), day.indexOf('const header = showQueue'));
  assert.match(render, /if \(visit && cache && snap && !showQueue\) \{/);
  assert.doesNotMatch(render, /if \(visit && checking|<Loading/);
  assert.match(render, /online=\{online && !checking\}/);
  assert.match(day, /Showing saved copy · syncing…/);
  assert.doesNotMatch(day, /showTimer && !checking|v\.allowNotes && !checking|disabled=\{completed \|\| checking\}/);
  assert.match(day, /if \(timer\) await queue\(v.id,\{kind:'timer_event',action:'stop'/);
});

test('presentation returns a dedicated screen with an intentional exit, and no staff controls', () => {
  const src = source('apps/mobile/src/App.tsx');
  // Inspect the JSX subtree returned by the presentation branch, including descendants.
  const ast = ts.createSourceFile('App.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const branches: string[] = [];
  function walk(node: ts.Node) {
    if (ts.isIfStatement(node) && node.expression.getText(ast).includes('&& presenting'))
      branches.push(node.thenStatement.getText(ast));
    ts.forEachChild(node, walk);
  }
  walk(ast);
  assert.equal(branches.length, 1);
  assert.match(branches[0]!, /<Approval/);
  assert.match(branches[0]!, /Confirm exit/);
  assert.match(branches[0]!, /Stay in presentation/);
  assert.doesNotMatch(branches[0]!, /<Draft|FieldDock|tablist|unitCostMinor|markupRate|marginMinor/);
  const approval = source('apps/mobile/src/Approval.tsx');
  for (const marker of [
    'brand.businessName',
    'brand.logoAssetId',
    'Most popular',
    'SignaturePad',
    'Email my deposit link',
    'subtotalMinor',
    'taxMinor',
  ])
    assert.ok(approval.includes(marker), marker);
  assert.doesNotMatch(approval, /unitCostMinor|markupRate|marginMinor/);
});

test('visit pay options preserve the invoice balance, check reference and eligible delivery channels', () => {
  const field = source('apps/mobile/src/field/FieldDay.tsx'),
    pay = source('apps/mobile/src/RecordedPayment.tsx'),
    sign = source('apps/mobile/src/SignInvoice.tsx');
  assert.match(field, /Tap to Pay \/ Card/);
  assert.match(field, /<SignInvoice /);
  for (const text of [
    "['cash','check']",
    'Check #',
    'decimal-pad',
    'minorText(invoice.availableMinor,invoice.currency)',
  ])
    assert.ok(pay.includes(text), text);
  for (const text of ['deliverInvoice', 'Send pay link', "'SMS':'Email'", 'review.lines.map'])
    assert.ok(sign.includes(text), text);
});

test('mobile Spanish dictionary covers all static copy and field service picklists', () => {
  const messages = JSON.parse(source('apps/mobile/src/es.json'));
  const keys = new Set([
    'Job billing',
    'Equipment',
    'Memberships',
    'Treatments',
    'maintenance',
    'inspection',
    'repair',
    'Good',
    'Better',
    'Best',
    'off',
    'remind',
    'automatic',
    'Location sharing ON',
    'geofence',
  ]);
  const root = new URL('../../apps/mobile/src/', import.meta.url);
  for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(path)) continue;
    const file = readFileSync(new URL(path.replaceAll('\\', '/'), root), 'utf8');
    const ast = ts.createSourceFile(
      path,
      file,
      ts.ScriptTarget.Latest,
      true,
      path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    function walk(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't') {
        const first = node.arguments[0];
        if (first && ts.isStringLiteral(first)) keys.add(first.text.trim());
      }
      ts.forEachChild(node, walk);
    }
    walk(ast);
  }
  const missing = [...keys].filter((k) => typeof messages[k] !== 'string' || !messages[k].trim());
  assert.deepEqual(missing, []);
});

test('photo library enables multiple selections while camera and file limits stay enforced', async () => {
  let camera = false;
  let libraryOptions: { allowsMultipleSelection?: boolean; selectionLimit?: number } = {};
  const assets = [
    { uri: 'file://1', fileName: 'one.jpg', mimeType: 'image/jpeg' },
    { uri: 'file://2', fileName: 'two.png', mimeType: 'image/png' },
  ];
  const picker = {
    requestCameraPermissionsAsync: async () => ({ granted: true }),
    launchCameraAsync: async () => {
      camera = true;
      return { assets: assets.slice(0, 1) };
    },
    launchImageLibraryAsync: async (options: typeof libraryOptions) => {
      libraryOptions = options;
      return { assets };
    },
  };
  const modules: Record<string, unknown> = {
    'react-native': { Platform: { OS: 'ios' } },
    'expo-image-picker': picker,
    '../locale': { t: (s: string) => s },
    '../../../../packages/contracts/src/field-records': {
      checklistPhotoMimeTypes: ['image/jpeg', 'image/png'],
    },
  };
  const compiled = ts.transpileModule(source('apps/mobile/src/field/photo.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, Function> = {};
  new Function('require', 'exports', compiled)((name: string) => modules[name], exports);
  assert.deepEqual(
    (await exports.pickPhotos(false, 'checklist', 3)).map((p: { name: string }) => p.name),
    ['one.jpg', 'two.png'],
  );
  assert.equal(libraryOptions.allowsMultipleSelection, true);
  assert.equal(libraryOptions.selectionLimit, 3);
  await assert.rejects(exports.pickPhotos(false, 'checklist', 1), /fewer photos/);
  assert.equal((await exports.pickPhotos(true, 'note', 1))[0].name, 'one.jpg');
  assert.equal(camera, true);
  assets[0].mimeType = 'text/html';
  await assert.rejects(exports.pickPhotos(false, 'checklist', 2), /supported photo format/);
});
