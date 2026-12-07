import { pruneCentralExports } from '../../packages/domains/src/central-reports.ts';
import {recordInvoicePayment} from '../../packages/domains/src/financial-payments.ts';
import assert from 'node:assert/strict';
import { randomUUID as id, randomInt, createHash, createHmac } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { drainInvoiceCallback } from '../../services/worker/src/invoice-callbacks.ts';
import { drainSimulatedSettlement } from '../../packages/domains/src/processor-settlement.ts';
import { drainRetention } from '../../services/worker/src/retention.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';

test('E2E-12 | Consented franchise units, independent seats and accounts, concurrent pre-tax rules and reconstructible workspace ZIP', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    appPool = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identityPool = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL }),
    worker = new Pool({
      connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL,
    });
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
      `SELECT (date_trunc('month', current_date)::date - 1)::text early,
              current_date::text today, (current_date + 1)::text tomorrow,
              (current_date + 2)::text until`,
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
      const accepted = await post('/v1/team/invitations/accept', {
        tenantId: t,
        token,
        password: secret,
      });
      adminTokens.set(t, accepted.accessToken);
    }
    for (const t of [a, b]) {
      const seats = (
        await admin.query("SELECT count(*)::int n FROM members WHERE tenant_id=$1 AND state='active'", [
          t,
        ])
      ).rows[0];
      assert.equal(seats.n, 2);
    }
    const tok = adminTokens.get(a)!,
      list = (await graph(tok, '{linkedBusinessAccounts{id name role}}')).linkedBusinessAccounts;
    assert.deepEqual(list.map((r: { id: string }) => r.id).sort(), [a, b].sort());
    const switched = (
      await graph(tok, 'mutation($t:ID!){switchBusinessAccount(tenantId:$t){tenantId accessToken}}', {
        t: b,
      })
    ).switchBusinessAccount;
    assert.equal(switched.tenantId, b);
    const fieldSession = await post('/v1/session/switch-location', { tenantId: b }, tok);
    assert.deepEqual(fieldSession.viewer, {
      tenantId: b,
      roleKey: 'admin',
      memberId: (
        await admin.query("SELECT id FROM members WHERE tenant_id=$1 AND role_key='admin'", [b])
      ).rows[0].id,
    });
    await post('/v1/session/switch-location', { tenantId: outsider }, tok, 403);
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
    const sharedWorker='crew-'+a+'@example.test',workerIds=new Map<string,string>();
    for(const tid of [a,b]){
      await post('/v1/team/invitations',{commandId:id(),role:'field_crew',email:sharedWorker,name:'Network crew',locale:'en'},owners.get(tid));
      const invite=(await mail(tid,sharedWorker,true)).split('#'+tid+'.')[1].split(/\s/)[0];
      await post('/v1/team/invitations/accept',{tenantId:tid,token:invite,password:secret});
      workerIds.set(tid,(await admin.query('SELECT m.id FROM members m JOIN identities i ON m.identity_id=i.id WHERE m.tenant_id=$1 AND i.email=$2',[tid,sharedWorker])).rows[0].id);
    }
    const managed=(await graph(tok,'{originalWorkspaceSeats{originMemberId destinationId destinationMemberId}}')).originalWorkspaceSeats;
    assert.deepEqual(managed,[{originMemberId:workerIds.get(a),destinationId:b,destinationMemberId:workerIds.get(b)}]);
    const grantInput={requestId:id(),memberId:workerIds.get(b),capability:'jobs',action:'read',effect:'deny',scope:null};
    assert((await graph(switched.accessToken,'mutation($input:MemberPermissionInput!){setMemberPermission(input:$input){effect}}',{input:grantInput},true)).errors);
    const grant=(destinationToken:string,requestId:string)=>api.inject({method:'POST',url:'/v1/franchise/member-permission',headers:{authorization:'Bearer '+tok,'x-fsm-destination-session':destinationToken},payload:{originMemberId:workerIds.get(a),destinationId:b,permission:{...grantInput,requestId}}});
    assert.equal((await grant(owners.get(b)!,id())).statusCode,403);
    const granted=await grant(switched.accessToken,grantInput.requestId);assert.equal(granted.statusCode,200,granted.body);assert.equal(granted.json().effect,'deny');
    assert.equal((await admin.query("SELECT tenant_id FROM member_permissions WHERE member_id=ANY($1::uuid[]) AND capability='jobs' AND effect='deny'",[[workerIds.get(a),workerIds.get(b)]])).rows[0].tenant_id,b);
    for(const tid of [a,b])assert.equal((await admin.query("SELECT count(*)::int n FROM members WHERE tenant_id=$1 AND state='active'",[tid])).rows[0].n,3);
    const seatContracts=(await admin.query('SELECT tenant_id,included_seats,extra_seats FROM subscriptions WHERE tenant_id=ANY($1::uuid[]) ORDER BY tenant_id',[[a,b]])).rows;
    await mutation(owners.get(a)!,'deactivateTeamMember','TeamStateInput',{requestId:id(),memberId:workerIds.get(a)},'id state');
    assert.equal((await graph(switched.accessToken,'mutation($input:MemberPermissionInput!){setMemberPermission(input:$input){effect}}',{input:{...grantInput,requestId:id(),effect:'inherit'}})).setMemberPermission.effect,'inherit');
    assert.deepEqual((await admin.query("SELECT safe_diff->>'managementFrom' AS old,safe_diff->>'managementTo' AS next FROM audit_events WHERE tenant_id=$1 AND object_id=$2 AND event_type='member.deactivated'",[a,workerIds.get(a)])).rows,[{old:a,next:b}]);
    assert.deepEqual((await admin.query('SELECT tenant_id,included_seats,extra_seats FROM subscriptions WHERE tenant_id=ANY($1::uuid[]) ORDER BY tenant_id',[[a,b]])).rows,seatContracts);
    await mutation(owners.get(a)!,'reactivateTeamMember','TeamStateInput',{requestId:id(),memberId:workerIds.get(a)},'id state');
    assert.equal((await graph(switched.accessToken,'{originalWorkspaceSeats{destinationId}}')).originalWorkspaceSeats[0].destinationId,a);
    for (const [token, start] of [
      [tok, 'connectQuickBooks'],
      [switched.accessToken, 'connectXero'],
    ]) {
      const begun = (await graph(token, 'mutation{' + start + '(mode:"simulator")}'))[start];
      const grant = (
        await graph(token, 'mutation($s:String!){authorizeAccountingSimulator(state:$s)}', {
          s: begun.state,
        })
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
      const key = (await mail(hq, t + '@example.test'))
        .split('#' + hq + '.' + u.id + '.')[1]
        .split(/\s/)[0];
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
          methods: [{ kind: 'email', primary: true, value: 'royalty-' + a + '@example.test' }],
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
      (await graph(switched.accessToken, '{clientDirectory(search:"Royalty Client"){id}}'))
        .clientDirectory.length,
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
          {
            description: 'Field work',
            quantity: '1',
            unitPriceMinor: net,
            taxRateBps: 1000,
            taxable: true,
          },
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
    const nextInvoice = await issue('20000', dates.tomorrow);
    const final = await statement();
    assert.equal(final.royaltyMinor, '2900');
    assert.deepEqual(
      final.lines
        .filter((l: { name: string }) => l.name === 'New issue fee')
        .map((l: { basisMinor: string }) => l.basisMinor),
      ['20000'],
    );
    await rule('New issue fee', 'issued_invoices', 300, dates.until);
    await mutation(location, 'changeInvoiceStatus', 'InvoiceStatusInput', {
      commandId: id(),
      invoiceId: nextInvoice.id,
      expectedRevision: nextInvoice.revision ?? 1,
      action: 'void',
      effectiveOn: dates.tomorrow,
      reason: 'Service was canceled.',
    });
    const adjusted = await statement();
    assert.equal(adjusted.royaltyMinor, '1500');
    assert.deepEqual(
      adjusted.lines
        .filter((l: { name: string }) => l.name === 'New issue fee')
        .map((l: { royaltyMinor: string }) => l.royaltyMinor)
        .sort(),
      ['-400', '400'],
    );
    assert.equal(
      (
        await admin.query(
          'SELECT sum(royalty_minor)::text total FROM royalty_lines WHERE tenant_id=$1 AND statement_id=$2',
          [hq, final.id],
        )
      ).rows[0].total,
      '2900',
    );
    const reportingScope = { unitIds: [unitId], from: dates.early, until: dates.until };
    async function report(
      name: string,
      fields: string,
      scope: object = reportingScope,
      token: string = group,
    ) {
      return (
        await graph(
          token,
          'query($s:NetworkScope!){' +
            name +
            '(input:$s){from until units{name eligible records{' +
            fields +
            '} summary{' +
            fields +
            '}}}}',
          { s: scope },
        )
      )[name];
    }
    const reportInvoice = await report('networkInvoices', 'id totalMinor taxMinor balanceMinor status');
    assert.deepEqual(
      reportInvoice.units[0].records.map((r: { id: string }) => r.id).sort(),
      [first.id, nextInvoice.id].sort(),
    );
    assert.deepEqual(
      reportInvoice.units[0].summary.map((r: Record<string, string>) => [
        r.totalMinor,
        r.taxMinor,
        r.balanceMinor,
      ]),
      [['33000', '3000', '0']],
    );
    assert.equal(
      (await report('locationPerformance', 'issuedMinor')).units[0].summary[0].issuedMinor,
      '10000',
    );
    assert.equal(
      (await report('centralLeadFunnel', 'leads quoted booked')).units[0].records[0].booked,
      1,
    );
    const funnel = await report('centralLeadFunnel', 'leads', { unitIds: [unitId] });
    assert.equal((Date.parse(funnel.until) - Date.parse(funnel.from)) / 86400000, 90);
    await mutation(
      location,
      'createQuote',
      'CreateQuoteInput',
      {
        requestId: id(),
        clientId: customer.id,
        propertyId: property.id,
        lines: [{ name: 'Seasonal work', quantity: '1', unitPriceMinor: '3200' }],
      },
      'id',
    );
    assert.equal(
      (await report('networkQuotes', 'valueMinor number')).units[0].summary[0].valueMinor,
      '3200',
    );
    const sources = await report(
      'centralLeadAttribution',
      'source leads converted revenueMinor estimatedMinor',
    );
    assert.equal(sources.units[0].summary[0].revenueMinor, '10000');
    for (let n = 1; n <= 6; n++) {
      const source = (
        await mutation(
          location,
          'saveLeadSource',
          'SaveLeadSourceInput',
          { requestId: id(), name: 'Source ' + n },
          'id',
        )
      ).id;
      const lead = (
        await mutation(
          location,
          'createClient',
          'CreateClientInput',
          { requestId: id(), displayName: 'Customer ' + n, kind: 'person', leadSourceId: source },
          'id',
        )
      ).id;
      await mutation(location, 'issueFinancialInvoice', 'FinancialIssue', {
        commandId: id(),
        clientId: lead,
        issuedOn: dates.today,
        dueOn: dates.until,
        currency: 'USD',
        lines: [
          { description: 'Service', quantity: '1', unitPriceMinor: String(n * 100), taxable: false },
        ],
      });
    }
    const trends = await report('centralSourceTrends', 'source month revenueMinor');
    const earlierMonth = dates.early.slice(0, 7) + '-01';
    const currentMonth = dates.today.slice(0, 7) + '-01';
    assert.deepEqual(trends.units[0].records, [
      { source: 'Unspecified', month: earlierMonth, revenueMinor: '10000' },
      { source: 'Source 3', month: currentMonth, revenueMinor: '300' },
      { source: 'Source 4', month: currentMonth, revenueMinor: '400' },
      { source: 'Source 5', month: currentMonth, revenueMinor: '500' },
      { source: 'Source 6', month: currentMonth, revenueMinor: '600' },
      { source: 'Unspecified', month: currentMonth, revenueMinor: '0' },
    ]);
    assert.equal(trends.units[0].summary[0].revenueMinor, '12100');
    const mailCommand = id();
    await mutation(
      group,
      'exportSourceTrends',
      'ExportNetworkReportInput',
      { commandId: mailCommand, scope: reportingScope, email: true, kind: 'trends' },
      'filename',
    );
    const attachment = (
      await admin.query(
        'SELECT recipient,content_base64 FROM fsm_hub_mail.central_report_mailbox WHERE tenant_id=$1 AND id=$2',
        [hq, mailCommand],
      )
    ).rows[0];
    assert.equal(attachment.recipient, hq + '@example.test');
    assert(Buffer.from(attachment.content_base64, 'base64').toString().includes('12100'));
    const consent = (await graph(location, 'mutation{startSocialConsent(driver:"google"){url}}'))
      .startSocialConsent;
    await mutation(
      location,
      'finishSocialConsent',
      'SocialConsentInput',
      { state: new URL(consent.url).searchParams.get('state'), simulate: true },
      'id',
    );
    const listing = (await graph(location, '{merchantProfiles{id}}')).merchantProfiles[0].id;
    await admin.query(
      "INSERT INTO merchant_sim_reviews(tenant_id,profile_id,remote_id,name,rating,body,reviewed_at) VALUES($1,$2,'five','Customer A',5,'Excellent',now()-interval '1 hour'),($1,$2,'three','Customer B',3,'Averaged service',now()-interval '1 day')",
      [a, listing],
    );
    await mutation(
      location,
      'syncMerchantReviews',
      'MerchantSyncInput',
      { commandId: id(), profileId: listing },
      'count',
    );
    const review = (
      await graph(location, 'query($p:ID!){merchantReviews(profileId:$p){id rating}}', { p: listing })
    ).merchantReviews.find((r: { rating: number }) => r.rating === 5);
    await mutation(
      location,
      'respondMerchantReview',
      'MerchantResponseInput',
      { commandId: id(), reviewId: review.id, body: 'Thank you!', publish: true },
      'id',
    );
    const re = (
      await report(
        'networkReviewMetrics',
        'reviews rating responses responseRateBps averageResponseSeconds',
      )
    ).units[0].records[0];
    assert.equal(re.rating, 4);
    assert.equal(re.responseRateBps, 5000);
    assert.equal(re.reviews, 2);
    assert(Math.abs(re.averageResponseSeconds - 3600) < 120);
    const ct = (
      await admin.query(
        'SELECT id FROM contacts WHERE tenant_id=$1 AND client_id=$2 ORDER BY id LIMIT 1',
        [a, customer.id],
      )
    ).rows[0].id;
    await mutation(
      location,
      'saveMarketingContact',
      'MarketingContactInput',
      {
        commandId: id(),
        clientId: customer.id,
        contactId: ct,
        optedIn: true,
        consentSource: 'Signed subscription',
      },
      'id',
    );
    const campaign = (
      await mutation(
        location,
        'saveRetentionCampaign',
        'RetentionCampaignInput',
        {
          commandId: id(),
          expectedRevision: 0,
          name: 'Spring',
          subject: 'Seasonal service',
          body: 'Book a visit.',
          filters: [],
          includeIds: [customer.id],
          excludeIds: [],
        },
        'id',
      )
    ).id;
    const consented = await mutation(
      location,
      'decideRetentionCampaign',
      'RetentionDecisionInput',
      {
        commandId: id(),
        campaignId: campaign,
        expectedRevision: 1,
        approve: true,
        scheduledAt: new Date().toISOString(),
      },
      'count',
    );
    assert.equal(consented.count, 1);
    const origin = await api.listen({ host: '127.0.0.1', port: 0 });
    let step = 0;
    while (step++ < 50 && (await drainRetention(worker, a, { apiOrigin: origin }))) {}
    assert(step < 50);
    const delivery = (
      await admin.query(
        'SELECT id FROM retention_deliveries WHERE tenant_id=$1 AND campaign_recipient_id IS NOT NULL',
        [a],
      )
    ).rows[0].id;
    const simKey = (await admin.query('SELECT secret FROM fsm_hub_mail.quote_link_key WHERE singleton'))
      .rows[0].secret;
    for (const e of ['opened', 'opened', 'clicked']) {
      const path = '/webhooks/retention/simulator/' + a + '/' + delivery + '/' + e;
      assert.equal(
        (
          await api.inject({
            method: 'POST',
            url: path,
            headers: {
              'x-fsm-simulator-signature': createHmac('sha256', simKey)
                .update('retention-callback/' + a + '/' + delivery + '/' + e)
                .digest('hex'),
            },
          })
        ).statusCode,
        204,
      );
    }
    const cam = (await report('networkCampaignMetrics', 'name sent delivered opened clicked converted'))
      .units[0].records[0];
    assert.deepEqual([cam.sent, cam.delivered, cam.opened, cam.clicked, cam.converted], [1, 1, 1, 1, 0]);
    await admin.query("UPDATE subscriptions SET plan='Connect' WHERE tenant_id=$1", [b]);
    for (const name of ['networkReviewMetrics', 'networkCampaignMetrics']) {
      const data = await report(name, name === 'networkReviewMetrics' ? 'reviews' : 'sent', {
        from: dates.early,
        until: dates.until,
      });
      const closed = data.units.find((u: { name: string }) => u.name === 'Buffalo');
      assert.equal(closed.eligible, false);
      assert.equal(closed.records.length, 0);
    }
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
    const exportedIds = {
      property_equipment: id(),
      service_memberships: id(),
      inventory_stock_levels: id(),
      commission_entries: id(),
      voip_calls: id(),
    };
    const offer = id(),
      depot = id(),
      item = id(),
      commission = id(),
      phone = id(),
      officeNumber = '+1' + randomInt(2_000_000_000, 10_000_000_000),
      tech = workerIds.get(a)!;
    const seedRecord = (sql: string, ...args: unknown[]) => admin.query(sql, [a, ...args]);
    await seedRecord(
      "INSERT INTO property_equipment(tenant_id,id,property_id,model,serial_number) VALUES($1,$2,$3,'Franchise pump','SERIAL-A')",
      exportedIds.property_equipment,
      property.id,
    );
    await seedRecord(
      "INSERT INTO membership_offers(tenant_id,id,code,revision,name,renewal_period,currency,fee_minor) VALUES($1,$2,'PLAN',1,'Annual franchise plan','1 year','USD',5000)",
      offer,
    );
    await seedRecord(
      "INSERT INTO service_memberships(tenant_id,id,client_id,offer_id,starts_on,renews_on,state) VALUES($1,$2,$3,$4,current_date,current_date+365,'active')",
      exportedIds.service_memberships,
      customer.id,
      offer,
    );
    await seedRecord(
      "INSERT INTO inventory_locations(tenant_id,id,name,kind) VALUES($1,$2,'Albany depot','warehouse')",
      depot,
    );
    await seedRecord(
      "INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_price_minor,unit_cost_minor) VALUES($1,$2,'Hose','material','USD',500,100)",
      item,
    );
    await seedRecord(
      'INSERT INTO inventory_stock_levels(tenant_id,id,location_id,catalog_item_id,quantity_on_hand) VALUES($1,$2,$3,$4,3)',
      exportedIds.inventory_stock_levels,
      depot,
      item,
    );
    await seedRecord(
      "INSERT INTO commission_rules(tenant_id,id,name,mode,trigger_event,flat_amount_minor) VALUES($1,$2,'Service bonus','flat','job_completed',300)",
      commission,
    );
    await seedRecord(
      "INSERT INTO commission_entries(tenant_id,id,rule_id,member_id,job_id,currency,basis_amount_minor,commission_amount_minor,calculation_detail,earned_on) VALUES($1,$2,$3,$4,$5,'USD',5000,300,'{}',current_date)",
      exportedIds.commission_entries,
      commission,
      tech,
      job.id,
    );
    await seedRecord(
      "INSERT INTO phone_numbers(tenant_id,id,e164,provider,provider_number_id,country,registration_state,provisioned_for,inbound_target) VALUES($1,$2,$3,'simulator',$2::uuid::text,'US','verified','human','disabled')",
      phone,
      officeNumber,
    );
    await seedRecord(
      "INSERT INTO voip_calls(tenant_id,id,phone_number_id,client_id,provider_call_sid,direction,from_e164,to_e164,state) VALUES($1,$2,$3,$4,$2::uuid::text,'inbound','+15185550183',$5,'completed')",
      exportedIds.voip_calls,
      phone,
      customer.id,
      officeNumber,
    );
    for (const [dataset, amount] of [
      ['commissions', '300'],
      ['memberships', '5000'],
    ]) {
      const selection = { dataset, clientId: customer.id, columns: ['label', 'amountMinor'] };
      const report = (
        await graph(location, 'query($i:ReportSelection!){runBuiltInReport(input:$i)}', { i: selection })
      ).runBuiltInReport;
      assert.ok(report.rows.some((row: { amountMinor: string }) => String(row.amountMinor) === amount));
      for (const format of ['csv', 'pdf']) {
        const output = await mutation(location, 'exportReportOrDocument', 'ReportSelection', {
          ...selection,
          format,
        });
        const file = await api.inject({
          method: 'GET',
          url: '/v1/reports/exports/' + output.id,
          headers: { authorization: 'Bearer ' + location },
        });
        assert.equal(file.statusCode, 200);
        if (format === 'csv') assert.ok(file.body.includes(amount));
        else assert.equal(file.rawPayload.subarray(0, 5).toString(), '%PDF-');
      }
    }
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
z=zipfile.ZipFile(sys.argv[1]); client,prop,job,inv,outsider,extracts=sys.argv[2:]
assert z.testzip() is None
manifest=json.loads(z.read('manifest.json')); paths={f['path'] for f in manifest['files']}; assert all(hashlib.sha256(z.read(f['path'])).hexdigest()==f['sha256'] for f in manifest['files'])
assert any(p.endswith('.vcf') and b'BEGIN:VCARD' in z.read(p) for p in paths)
assert z.read('invoices/'+inv+'.pdf').startswith(b'%PDF-') and z.read('jobs/'+job+'.pdf').startswith(b'%PDF-')
def rows(p):return list(csv.DictReader(io.StringIO(z.read('reports/'+p+'.csv').decode())))
for table,expected in json.loads(extracts).items(): assert any(row['id']==expected for row in rows(table)),table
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
      JSON.stringify(exportedIds),
    ]);
    const denied = await api.inject({
      method: 'GET',
      url: '/v1/exports/' + exported.id,
      headers: { authorization: 'Bearer ' + switched.accessToken },
    });
    assert.equal(denied.statusCode, 404);
    // Drive a separate taxable invoice to fully paid and back across the threshold via the processor.
    await admin.query(
      "INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,'stripe_connect','US','simulator:invoice',$2,true)",
      [a, 'acct_' + a],
    );
    const bill = await issue('10000', dates.today),
      email = 'royalty-' + a + '@example.test';
    await post('/hub/access/request', { tenantId: a, email }, undefined, 202);
    const token = /#verify=([^\s]+)/.exec(
      (
        await admin.query(
          'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
          [a, email],
        )
      ).rows[0].body_text,
    )![1];
    const verified = await post('/hub/access/exchange', { token }),
      hub = verified.token ?? verified.sessionToken;
    const checkout = '/hub/invoices/' + bill.id,
      start = await post(
        checkout + '/checkout',
        { commandId: id(), amountMinor: '11000', tipMinor: '1500' },
        hub,
      );
    await post(checkout + '/simulate', { attemptId: start.attemptId, choice: 'approve' }, hub);
    await drainInvoiceCallback(worker, a, origin);
    assert.equal(
      (await post(checkout + '/refresh', { attemptId: start.attemptId }, hub)).status,
      'succeeded',
    );
    const paid = await statement();
    const allocation = (
      await admin.query(
        'SELECT id,payment_id FROM payment_allocations WHERE tenant_id=$1 AND invoice_id=$2',
        [a, bill.id],
      )
    ).rows[0];
    await mutation(location, 'requestRefund', 'RefundRequestInput', {
      commandId: id(),
      paymentId: allocation.payment_id,
      allocationId: allocation.id,
      principalMinor: '5500',
      tipMinor: '1000',
    });
    assert.equal(await drainSimulatedSettlement(worker, a, origin), true);
    const reopened = await statement();
    assert.equal(BigInt(paid.royaltyMinor) - BigInt(reopened.royaltyMinor), 750n);
    assert(
      reopened.lines.some(
        (r: { basis: string; basisMinor: string }) =>
          r.basis === 'paid_invoices' && r.basisMinor === '-10000',
      ),
    );
    assert(
      reopened.lines.some(
        (r: { basis: string; basisMinor: string }) => r.basis === 'payments' && r.basisMinor === '-5000',
      ),
    );
    assert.equal((await statement()).royaltyMinor, reopened.royaltyMinor);
    // Capture beyond the remaining balance when an independently received payment wins the race.
    const split=await issue('12000',dates.today), splitPath='/hub/invoices/'+split.id;
    const reserve=await post(splitPath+'/checkout',{commandId:id(),amountMinor:'13200',tipMinor:'0'},hub);
    const db=await admin.connect();
    try {
      await db.query('BEGIN');await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[a]);
      await recordInvoicePayment(db,{tenantId:a,invoiceId:split.id,amountMinor:'2200',receivedOn:dates.today,method:'cash',memberId: (await db.query("SELECT id FROM members WHERE tenant_id=$1 AND role_key='owner'",[a])).rows[0].id,commandId:id()},true);
      await db.query('COMMIT');
    }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
    await post(splitPath+'/simulate',{attemptId:reserve.attemptId,choice:'approve'},hub);
    await drainInvoiceCallback(worker,a,origin);
    const billed=(await admin.query('SELECT c.id credit,p.id payment,a.id allocation FROM payments p JOIN client_credits c ON(c.tenant_id,c.payment_id)=(p.tenant_id,p.id) JOIN payment_allocations a ON(a.tenant_id,a.payment_id)=(p.tenant_id,p.id) WHERE p.tenant_id=$1 AND p.attempt_id=$2',[a,reserve.attemptId])).rows[0];
    assert.ok(billed);const beforeCredit=await statement(),beforeTotals=await fin();
    await mutation(location,'requestRefund','RefundRequestInput',{commandId:id(),paymentId:billed.payment,creditId:billed.credit,principalMinor:'2200',tipMinor:'0'});
    await drainSimulatedSettlement(worker,a,origin);
    assert.equal((await statement()).royaltyMinor,beforeCredit.royaltyMinor);
    assert.deepEqual(await fin(),beforeTotals);
    assert.equal((await admin.query('SELECT state FROM invoices WHERE tenant_id=$1 AND id=$2',[a,split.id])).rows[0].state,'paid');
    await mutation(location,'requestRefund','RefundRequestInput',{commandId:id(),paymentId:billed.payment,allocationId:billed.allocation,principalMinor:'2200',tipMinor:'0'});
    await drainSimulatedSettlement(worker,a,origin);
    assert(BigInt((await statement()).royaltyMinor)<BigInt(beforeCredit.royaltyMinor));
    assert.equal((await admin.query('SELECT sum(royalty_minor)::text n FROM royalty_lines WHERE tenant_id=$1 AND statement_id=$2',[hq,beforeCredit.id])).rows[0].n,beforeCredit.royaltyMinor);

    const otherLocation=owners.get(b)!,unitB=units.get(b)!.id;
    const neighbor=await mutation(otherLocation,'createClient','CreateClientInput',{requestId:id(),displayName:'Buffalo source',kind:'company'},'id');
    await mutation(otherLocation,'issueFinancialInvoice','FinancialIssue',{commandId:id(),clientId:neighbor.id,currency:'USD',issuedOn:dates.today,lines:[{description:'Review',quantity:'1',unitPriceMinor:'10000',taxable:false}]});
    const common='Location-specific amendment';
    const named=async(ids:string[],bps:number,from:string)=>mutation(group,'assignRoyaltyRule','RoyaltyRuleInput',{commandId:id(),unitIds:ids,name:common,basis:'issued_invoices',rateBps:bps,effectiveFrom:from},'id');
    await named([unitId,unitB],100,dates.early);
    async function royalty(uid:string){return mutation(group,'calculateRoyaltyStatement','RoyaltyStatementInput',{commandId:id(),unitId:uid,from:dates.early,until:dates.until,currency:'USD'},'id from until location lines{id name sourceKey basisMinor royaltyMinor}');}
    const bBefore=await royalty(unitB);
    await named([unitId],200,dates.today);
    const bAfter=await royalty(unitB);
    assert.deepEqual(bAfter.lines.map((l:{royaltyMinor:string})=>l.royaltyMinor),bBefore.lines.map((l:{royaltyMinor:string})=>l.royaltyMinor));
    assert.equal(bAfter.lines.find((l:{name:string})=>l.name===common).royaltyMinor,'100');
    const amended=await royalty(unitId);
    assert.equal(amended.lines.find((l:{name:string;sourceKey:string})=>l.name===common&&l.sourceKey==='issued/'+split.id).royaltyMinor,'240');
    const line=bAfter.lines[0];
    const linked=await graph(group,'query($s:ID!,$l:ID!){royaltySource(statementId:$s,lineId:$l)}',{s:bAfter.id,l:line.id});
    assert.equal(linked.royaltySource.document.totalMinor,'10000');assert.equal(linked.royaltySource.location,'Buffalo');
    for(const zone of ['Pacific/Kiritimati','America/Los_Angeles']){
      await admin.query('UPDATE tenants SET timezone=$2 WHERE id=$1',[hq,zone]);
      const ui=(await graph(group,'{headOfficeWorkspace{defaultFrom defaultUntil}}')).headOfficeWorkspace;
      const expected=(await admin.query("SELECT ((now() AT TIME ZONE $1)::date+1)::text until,((now() AT TIME ZONE $1)::date-89)::text start",[zone])).rows[0];
      assert.deepEqual(ui,{defaultFrom:expected.start,defaultUntil:expected.until});
      const network=(await graph(group,'query{networkInvoices(input:{}){from until}}')).networkInvoices;assert.equal(network.from,ui.defaultFrom);assert.equal(network.until,ui.defaultUntil);
    }
    // Add detail through the ordinary invoice API. SQL fetches full-filter totals independently of the detail cursor.
    for(let n=0;n<54;n++)await mutation(otherLocation,'issueFinancialInvoice','FinancialIssue',{commandId:id(),clientId:neighbor.id,currency:'USD',issuedOn:dates.today,lines:[{description:'Report entry '+n,quantity:'1',unitPriceMinor:'123',taxable:false}]});
    const largeScope={from:dates.early,until:dates.until,unitIds:[unitId,unitB]};
    const seen=new Set<string>();let cursor:string|null=null,pages=0,expectedTotal=0;
    do{
      const val:{nextCursor:string|null;units:{records:{id:string}[];summary:{count:number}[]}[]}=(await graph(group,'query($i:NetworkScope!){networkInvoices(input:$i){nextCursor units{unitId records{id} summary{count totalMinor}}}}',{i:{...largeScope,after:cursor,limit:7}})).networkInvoices;
      const ids=val.units.flatMap((u:{records:{id:string}[]})=>u.records.map(r=>r.id));assert(ids.length<=7);
      for(const key of ids){assert(!seen.has(key));seen.add(key);}
      const totals:number=val.units.reduce((n:number,u:{summary:{count:number}[]})=>n+u.summary.reduce((v,r)=>v+r.count,0),0);
      if(pages)assert.equal(totals,expectedTotal);else expectedTotal=totals;
      cursor=val.nextCursor;pages++;
    }while(cursor);
    assert(pages>7);assert.equal(seen.size,expectedTotal);
    await admin.query("UPDATE central_units SET name='@'||name WHERE tenant_id=$1 AND id=$2",[hq,unitId]);
    const file=await mutation(group,'exportNetworkReport','ExportNetworkReportInput',{commandId:id(),kind:'invoices',scope:largeScope},'filename exportId');
    const csvDownload=await api.inject({method:'GET',url:'/v1/central/exports/'+file.exportId,headers:{authorization:'Bearer '+group}});
    assert.equal(csvDownload.statusCode,200,csvDownload.body);for(const invoiceId of seen)assert(csvDownload.body.includes(invoiceId));
    assert.ok(csvDownload.body.includes('"\'@'+names.get(a)+'"'));
    await admin.query('UPDATE central_units SET name=substr(name,2) WHERE tenant_id=$1 AND id=$2',[hq,unitId]);
    assert.equal(await pruneCentralExports(worker,hq),0);
    await admin.query("UPDATE central_csv_exports SET expires_at=now()-interval '1 day' WHERE tenant_id=$1 AND id=$2",[hq,file.exportId]);
    assert.equal(await pruneCentralExports(worker,b),0);
    assert.equal(await pruneCentralExports(worker,hq),1);
    assert.equal((await admin.query('SELECT FROM central_csv_parts WHERE tenant_id=$1 AND id=$2',[hq,file.exportId])).rowCount,0);
    const analystEmail = 'analyst-' + hq + '@example.test';
    await post(
      '/v1/team/invitations',
      { commandId: id(), role: 'manager', email: analystEmail, name: 'Network analyst', locale: 'en' },
      group,
    );
    const invitation = (await mail(hq, analystEmail, true)).split('#' + hq + '.')[1].split(/\s/)[0];
    const analyst = (
      await post('/v1/team/invitations/accept', { tenantId: hq, token: invitation, password: secret })
    ).accessToken;
    const ident = (
      await admin.query(
        'SELECT m.id FROM members m JOIN identities i ON i.id=m.identity_id WHERE m.tenant_id=$1 AND i.email=$2',
        [hq, analystEmail],
      )
    ).rows[0].id;
    const assign = (active: boolean) =>
      mutation(
        group,
        'changeCentralMemberAccess',
        'CentralMemberInput',
        {
          commandId: id(),
          memberId: ident,
          unitIds: [unitId],
          canManage: false,
          canViewFinances: true,
          active,
        },
        'id',
      );
    const findAnalyst=async () => {
      const page=(await graph(group,'{centralMemberDirectory(search:"network analyst")}')).centralMemberDirectory;
      assert.equal(page.members.length,1);assert.equal(page.members[0].id,ident);assert.equal(page.next,null);
      assert.ok(Number.isFinite(Date.parse(page.members[0].lastLogin)));
      return page.members[0];
    };
    assert.equal((await findAnalyst()).state,'eligible');
    await assign(true);
    const activeMember=await findAnalyst();
    assert.equal(activeMember.state,'active');
    assert.deepEqual(activeMember.unitIds,[unitId]);
    assert.equal(activeMember.canManage,false);
    assert.equal(activeMember.canViewFinances,true);
    const exportFor=async(token:string)=>mutation(token,'exportNetworkReport','ExportNetworkReportInput',{
      commandId:id(),kind:'invoices',scope:{from:dates.early,until:dates.until,unitIds:[unitId]}
    },'exportId');
    const centralDownload=(token:string,file:string)=>api.inject({method:'GET',url:'/v1/central/exports/'+file,headers:{authorization:'Bearer '+token}});
    const analystDownload=(await exportFor(analyst)).exportId;
    const headDownload=(await exportFor(group)).exportId;
    assert.equal((await centralDownload(analyst,analystDownload)).statusCode,200);
    await mutation(group,'changeCentralMemberAccess','CentralMemberInput',{
      commandId:id(),memberId:ident,unitIds:[unitId],canManage:false,canViewFinances:false,active:true
    },'id');
    assert.ok([403,404].includes((await centralDownload(analyst,analystDownload)).statusCode));
    assert.equal((await centralDownload(group,headDownload)).statusCode,200);
    await assign(true);
    assert.ok((await graph(analyst,'{centralMemberDirectory}',{},true)).errors);
    const analystView = await report(
      'networkInvoices',
      'totalMinor',
      { from: dates.early, until: dates.until },
      analyst,
    );
    assert.deepEqual(
      analystView.units.map((u: { name: string }) => u.name),
      ['Albany'],
    );
    assert(
      (
        await graph(
          analyst,
          'query($s:NetworkScope!){networkInvoices(input:$s){units{name}}}',
          { s: { unitIds: [units.get(b)!.id] } },
          true,
        )
      ).errors,
    );
    await assign(false);
    assert.equal((await findAnalyst()).state,'deactivated');
    assert((await graph(analyst, '{headOfficeWorkspace{tenantId}}', {}, true)).errors);
    await assign(true);
    assert.equal((await findAnalyst()).state,'active');
    assert.equal((await graph(analyst,'{headOfficeWorkspace{tenantId}}')).headOfficeWorkspace.tenantId,hq);
    await assign(false);
    await mutation(
      group,
      'disconnectOperatingUnit',
      'DisconnectUnitInput',
      { commandId: id(), unitId },
      'state',
    );
    assert.ok([403,404].includes((await centralDownload(group,headDownload)).statusCode));
    assert(
      (
        await graph(
          group,
          'query($s:NetworkScope!){networkCampaignMetrics(input:$s){units{name}}}',
          { s: reportingScope },
          true,
        )
      ).errors,
    );
    assert(
      (
        await graph(
          group,
          'mutation($i:ExportNetworkReportInput!){exportSourceTrends(input:$i){contentBase64}}',
          { i: { commandId: mailCommand, scope: reportingScope, email: true, kind: 'trends' } },
          true,
        )
      ).errors,
    );
    const replacement = {
      commandId: id(), locationId: a, name: 'Renamed operating unit', email: a + '@example.test',
    };
    const reinvite = () => mutation(group, 'inviteOperatingUnit', 'InviteUnitInput', replacement, 'id state');
    const [left, right] = await Promise.all([reinvite(), reinvite()]);
    assert.deepEqual(left, right);
    assert.equal(left.id, unitId);
    const directory = (await graph(group, '{headOfficeWorkspace{locations{id name state}}}'))
      .headOfficeWorkspace.locations;
    assert.deepEqual(directory.find((location: { id: string }) => location.id === unitId), {
      id: unitId, name: replacement.name, state: 'pending',
    });
  } finally {
    await rm(join(queries, '..'), { recursive: true, force: true });
    await api.close();
    await Promise.all([admin.end(), appPool.end(), identityPool.end(), worker.end()]);
  }
});
