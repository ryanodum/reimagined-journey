import assert from 'node:assert/strict';
import { randomUUID as id, createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';

test('E2E-12 | Consented franchise units, independent seats and accounts, concurrent pre-tax rules and reconstructible workspace ZIP', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const api = await buildServer({ appPool, identityPool }),
    hq = id(),
    a = id(),
    b = id(),
    outsider = id(),
    shared = id() + '@example.test',
    secret = 'Franchise regression ' + id();
  const pwd = await hashPassword(secret),
    owners = new Map<string, string>(),
    names = new Map([
      [hq, 'Head Office'],
      [a, 'Albany'],
      [b, 'Buffalo'],
      [outsider, 'Other firm'],
    ]);
  const dates = (
    await admin.query(
      'SELECT (current_date-1)::text early,current_date::text today,(current_date+1)::text tomorrow,(current_date+2)::text until',
    )
  ).rows[0];
  const queries = join(await mkdtemp(join(tmpdir(), 'fsm-portability-')), 'records.zip');
  async function post(path: string, data: object, token?: string, expected = 200) {
    const res = await api.inject({
      method: 'POST',
      url: path,
      headers: token ? { authorization: 'Bearer ' + token } : {},
      payload: data,
    });
    assert.equal(res.statusCode, expected, res.body);
    return res.body ? res.json() : null;
  }
  async function graph(token: string, q: string, vars: object = {}, allowError = false) {
    const v = await post(GRAPHQL_PATH, { query: q, variables: vars }, token);
    if (allowError) return v;
    assert(!v.errors, JSON.stringify(v.errors));
    return v.data;
  }
  async function mutation(token: string, name: string, type: string, input: object, fields?: string) {
    return (
      await graph(
        token,
        'mutation($i:' + type + '!){' + name + '(input:$i)' + (fields ? ' {' + fields + '}' : '') + '}',
        { i: input },
      )
    )[name];
  }
  async function mail(t: string, email: string, staff = false) {
    return (
      await admin.query(
        'SELECT body_text FROM fsm_hub_mail.' +
          (staff ? 'local_staff_mailbox' : 'local_central_mailbox') +
          ' WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
        [t, email],
      )
    ).rows[0].body_text as string;
  }
  try {
    for (const [tenant, name] of names) {
      const identity = id(),
        member = id(),
        email = tenant + '@example.test';
      await admin.query(
        "INSERT INTO tenants(id,display_name,country,currency,channel) VALUES($1,$2,'US','USD','franchise')",
        [tenant, name],
      );
      await admin.query(
        "INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent) VALUES($1,'Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),5,49000)",
        [tenant],
      );
      await admin.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
        identity,
        email,
        pwd,
      ]);
      await admin.query(
        "INSERT INTO members(tenant_id,id,identity_id,role_key,state,display_name) VALUES($1,$2,$3,'owner','active','Owner')",
        [tenant, member, identity],
      );
      if (tenant !== outsider)
        await admin.query(
          "INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during) VALUES($1,$2,'linked_accounts',tstzrange(now()-interval '1 day',NULL))",
          [tenant, hq],
        );
      if (tenant === hq)
        await admin.query(
          "INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during) VALUES($1::uuid,$1::uuid::text,'central',tstzrange(now()-interval '1 day',NULL))",
          [tenant],
        );
      owners.set(
        tenant,
        (await post('/v1/session/login', { tenantId: tenant, email, password: secret })).accessToken,
      );
    }
    const group = owners.get(hq)!;
    const adminTokens = new Map<string, string>();
    for (const t of [a, b]) {
      await post(
        '/v1/team/invitations',
        { commandId: id(), role: 'admin', email: shared, name: 'Regional administrator', locale: 'en' },
        owners.get(t),
      );
      const token = (await mail(t, shared, true)).split('#' + t + '.')[1].split(/\s/)[0];
      const accepted = await post('/v1/team/invitations/accept', { tenantId: t, token, password: secret });
      adminTokens.set(t, accepted.accessToken);
    }
    for (const t of [a, b]) {
      const seats = (
        await admin.query("SELECT count(*)::int n FROM members WHERE tenant_id=$1 AND state='active'", [t])
      ).rows[0];
      assert.equal(seats.n, 2);
    }
    const tok = adminTokens.get(a)!,
      list = (await graph(tok, '{linkedBusinessAccounts{id name role}}')).linkedBusinessAccounts;
    assert.deepEqual(list.map((r: { id: string }) => r.id).sort(), [a, b].sort());
    const switched = (
      await graph(tok, 'mutation($t:ID!){switchBusinessAccount(tenantId:$t){tenantId accessToken}}', { t: b })
    ).switchBusinessAccount;
    assert.equal(switched.tenantId, b);
    assert(
      (
        await graph(
          tok,
          'mutation($t:ID!){switchBusinessAccount(tenantId:$t){accessToken}}',
          { t: outsider },
          true,
        )
      ).errors,
    );
    for (const [token, start] of [
      [tok, 'connectQuickBooks'],
      [switched.accessToken, 'connectXero'],
    ]) {
      const begun = (await graph(token, 'mutation{' + start + '(mode:"simulator")}'))[start];
      const grant = (
        await graph(token, 'mutation($s:String!){authorizeAccountingSimulator(state:$s)}', { s: begun.state })
      ).authorizeAccountingSimulator;
      await mutation(token, 'completeAccountingConnection', 'AccountingFinishInput', {
        ...grant,
        syncOn: 'creation',
      });
    }
    const booksA = JSON.stringify((await graph(tok, '{accountingWorkspace}')).accountingWorkspace),
      booksB = JSON.stringify(
        (await graph(switched.accessToken, '{accountingWorkspace}')).accountingWorkspace,
      );
    assert(booksA.includes('"provider":"qbo"') && !booksA.includes('"provider":"xero"'));
    assert(booksB.includes('"provider":"xero"') && !booksB.includes('"provider":"qbo"'));
    const units = new Map<string, { id: string; key: string }>();
    for (const t of [a, b]) {
      const u = await mutation(
        group,
        'inviteOperatingUnit',
        'InviteUnitInput',
        { commandId: id(), locationId: t, name: names.get(t), email: t + '@example.test' },
        'id state',
      );
      const key = (await mail(hq, t + '@example.test')).split('#' + hq + '.' + u.id + '.')[1].split(/\s/)[0];
      units.set(t, { id: u.id, key });
    }
    const active = async (t: string) => {
      const u = units.get(t)!;
      return mutation(
        owners.get(t)!,
        'acceptOperatingUnit',
        'AcceptUnitInput',
        { headId: hq, unitId: u.id, token: u.key },
        'id state',
      );
    };
    await active(a);
    const fin = async () =>
      (
        await graph(
          group,
          'query($i:FinancialScopeInput!){centralFinancialOverview(input:$i){name unitId totals{basis pretaxMinor taxMinor}}}',
          { i: { from: dates.early, until: dates.until } },
        )
      ).centralFinancialOverview;
    assert.deepEqual(
      (await fin()).map((l: { name: string }) => l.name),
      ['Albany'],
    );
    await active(b);
    assert.deepEqual(
      (await fin()).map((l: { name: string }) => l.name),
      ['Albany', 'Buffalo'],
    );
    const location = owners.get(a)!;
    const customer = await mutation(
      location,
      'createClient',
      'CreateClientInput',
      {
        requestId: id(),
        displayName: 'Royalty Client',
        kind: 'person',
        contact: {
          displayName: 'Client',
          billingContact: true,
          hubAccess: true,
          methods: [{ kind: 'email', value: 'royalty-' + a + '@example.test' }],
        },
      },
      'id',
    );
    const property = await mutation(
      location,
      'createProperty',
      'CreatePropertyInput',
      {
        requestId: id(),
        clientId: customer.id,
        addressLine: '123 Main St',
        city: 'Albany',
        countryCode: 'US',
      },
      'id',
    );
    const job = await mutation(
      location,
      'createJob',
      'CreateJobInput',
      {
        requestId: id(),
        clientId: customer.id,
        propertyId: property.id,
        title: 'Maintenance',
        kind: 'one_off',
      },
      'id',
    );
    assert.equal(
      (await graph(switched.accessToken, '{clientDirectory(search:"Royalty Client"){id}}')).clientDirectory
        .length,
      0,
    );
    const issue = async (net: string, date: string) =>
      mutation(location, 'issueFinancialInvoice', 'FinancialIssue', {
        commandId: id(),
        clientId: customer.id,
        jobId: job.id,
        propertyId: property.id,
        issuedOn: date,
        dueOn: dates.until,
        currency: 'USD',
        lines: [
          { description: 'Field work', quantity: '1', unitPriceMinor: net, taxRateBps: 1000, taxable: true },
        ],
      });
    const first = await issue('10000', dates.early);
    assert.equal(first.totalMinor, '11000');
    const pay = () =>
      mutation(location, 'recordFinancialPayment', 'FinancialRecordPayment', {
        commandId: id(),
        invoiceId: first.id,
        amountMinor: '5500',
        method: 'cash',
        receivedOn: dates.today,
      });
    const unitId = units.get(a)!.id;
    await pay();
    const rule = async (name: string, basis: string, rateBps: number, from: string) =>
      mutation(
        group,
        'assignRoyaltyRule',
        'RoyaltyRuleInput',
        { commandId: id(), unitIds: [unitId], name, basis, rateBps, effectiveFrom: from },
        'id',
      );
    for (const basis of ['issued_invoices', 'paid_invoices', 'payments'])
      await rule(basis, basis, 500, dates.early);
    const statement = () =>
      mutation(
        group,
        'calculateRoyaltyStatement',
        'RoyaltyStatementInput',
        { commandId: id(), unitId, from: dates.early, until: dates.until, currency: 'USD' },
        'id royaltyMinor lines{name basis basisMinor royaltyMinor}',
      );
    const initial = await statement();
    assert.equal(initial.royaltyMinor, '750');
    assert.deepEqual(
      initial.lines.map((l: { name: string; basisMinor: string }) => [l.name, l.basisMinor]),
      [
        ['issued_invoices', '10000'],
        ['payments', '5000'],
      ],
    );
    await pay();
    assert.equal((await statement()).royaltyMinor, '1500');
    await rule('New issue fee', 'issued_invoices', 200, dates.tomorrow);
    await issue('20000', dates.tomorrow);
    const final = await statement();
    assert.equal(final.royaltyMinor, '2900');
    assert.deepEqual(
      final.lines
        .filter((l: { name: string }) => l.name === 'New issue fee')
        .map((l: { basisMinor: string }) => l.basisMinor),
      ['20000'],
    );
    const summary = await mutation(
      group,
      'exportLinkedAccounts',
      'FinancialScopeInput',
      { from: dates.early, until: dates.until },
      'contentBase64 filename',
    );
    assert(Buffer.from(summary.contentBase64, 'base64').toString().includes('Albany'));
    const data = Buffer.from('historical invoice attachment');
    const upload = await api.inject({
      method: 'POST',
      url: '/v1/field-records/job/' + job.id + '/assets',
      headers: {
        authorization: 'Bearer ' + location,
        'content-type': 'application/octet-stream',
        'x-command-id': id(),
        'x-field-filename': 'work.txt',
        'x-field-mime': 'text/plain',
      },
      payload: data,
    });
    assert([200, 201].includes(upload.statusCode), upload.body);
    const asset = upload.json().id;
    await admin.query(
      "INSERT INTO invoice_media(tenant_id,invoice_id,asset_id,display_order,purpose) VALUES($1,$2,$3,0,'published_attachment')",
      [a, first.id, asset],
    );
    const command = { commandId: id() },
      exported = await mutation(
        location,
        'requestDataExport',
        'DataExportInput',
        command,
        'id filename digest',
      );
    assert.deepEqual(
      await mutation(location, 'requestDataExport', 'DataExportInput', command, 'id filename digest'),
      exported,
    );
    const download = await api.inject({
      method: 'GET',
      url: '/v1/exports/' + exported.id,
      headers: { authorization: 'Bearer ' + location },
    });
    assert.equal(download.statusCode, 200, download.body.slice(0, 160));
    assert.equal(createHash('sha256').update(download.rawPayload).digest('hex'), exported.digest);
    await writeFile(queries, download.rawPayload);
    execFileSync('python3', [
      '-c',
      `import sys,zipfile,json,hashlib,csv,io,sqlite3
z=zipfile.ZipFile(sys.argv[1]); client,prop,job,inv,outsider=sys.argv[2:]
assert z.testzip() is None
manifest=json.loads(z.read('manifest.json')); paths={f['path'] for f in manifest['files']}; assert all(hashlib.sha256(z.read(f['path'])).hexdigest()==f['sha256'] for f in manifest['files'])
assert any(p.endswith('.vcf') and b'BEGIN:VCARD' in z.read(p) for p in paths)
assert z.read('invoices/'+inv+'.pdf').startswith(b'%PDF-') and z.read('jobs/'+job+'.pdf').startswith(b'%PDF-')
def rows(p):return list(csv.DictReader(io.StringIO(z.read('reports/'+p+'.csv').decode())))
db=sqlite3.connect(':memory:');db.executescript('create table properties(id,client);create table jobs(id,client,prop);create table invoices(id,prop);create table allocations(invoice,payment,amount);create table payments(id,client);')
db.executemany('insert into properties values(?,?)',[(r['id'],r['client_id']) for r in rows('properties')]);db.executemany('insert into jobs values(?,?,?)',[(r['id'],r['client_id'],r['property_id']) for r in rows('jobs')]);db.executemany('insert into invoices values(?,?)',[(r['id'],r['property_id']) for r in rows('invoices')]);db.executemany('insert into allocations values(?,?,?)',[(r['invoice_id'],r['payment_id'],int(r['amount_minor'])) for r in rows('allocations')]);db.executemany('insert into payments values(?,?)',[(r['id'],r['client_id']) for r in rows('payments')])
assert db.execute('select sum(a.amount) from jobs j join properties p on p.id=j.prop join invoices i on i.prop=p.id join allocations a on a.invoice=i.id join payments py on py.id=a.payment and py.client=j.client where j.id=? and j.client=? and i.id=?',(job,client,inv)).fetchone()==(11000,)
assert next(r for r in rows('invoice_sources') if r['invoice_id']==inv)['job_id']==job
assert next(r for r in rows('invoice_lines') if r['invoice_id']==inv)['description']=='Field work'
assert z.read(rows('invoice_attachments')[0]['path'])==b'historical invoice attachment'
assert not any(outsider.encode() in z.read(n) for n in z.namelist())`,
      queries,
      customer.id,
      property.id,
      job.id,
      first.id,
      outsider,
    ]);
    const denied = await api.inject({
      method: 'GET',
      url: '/v1/exports/' + exported.id,
      headers: { authorization: 'Bearer ' + switched.accessToken },
    });
    assert.equal(denied.statusCode, 404);
  } finally {
    await rm(join(queries, '..'), { recursive: true, force: true });
    await api.close();
    await Promise.all([admin.end(), appPool.end(), identityPool.end()]);
  }
});
