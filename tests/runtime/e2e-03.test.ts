import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID as uuid } from 'node:crypto';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { drainInvoiceCallback } from '../../services/worker/src/invoice-callbacks.ts';
import { buildServer } from '../../services/api/src/server.ts';

test('E2E-03 | Progress scope revision, isolated deposit credit, customer partial lock and balanced AR', async () => {
  const env = (k: string) => {
    assert(process.env[k]);
    return process.env[k];
  };
  const admin = new Pool({ connectionString: env('FSM_TEST_DATABASE_URL') }),
    app = new Pool({ connectionString: env('FSM_DATABASE_URL') }),
    ident = new Pool({ connectionString: env('FSM_IDENTITY_DATABASE_URL') });
  const worker = new Pool({
    connectionString: env('FSM_TEST_DATABASE_URL'),
    options: '-c role=fsm_worker_runtime',
  });
  const t = uuid(),
    owner = uuid(),
    ownerIdentity = uuid(),
    email = 'owner-' + t + '@example.test',
    pass = uuid() + uuid(),
    job = uuid(),
    gateway = uuid(),
    when = '2026-09-12',
    sql = (q: string, v: unknown[]) => admin.query(q, v);
  const customer = [
    {
      id: uuid(),
      contact: uuid(),
      property: uuid(),
      mail: 'project-' + t + '@example.test',
      name: 'Project customer',
    },
    {
      id: uuid(),
      contact: uuid(),
      property: uuid(),
      mail: 'ordinary-' + t + '@example.test',
      name: 'Ordinary customer',
    },
  ];
  const [project, ordinary] = customer;
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await sql(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Evergreen Construction','US','USD','UTC')",
      [t]
    );
    await sql('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      ownerIdentity,
      email,
      await hashPassword(pass),
    ]);
    await sql(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Operator','owner','active',now())",
      [t, owner, ownerIdentity]
    );
    await sql(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),59900)",
      [t]
    );
    await sql(
      "INSERT INTO portal_settings(tenant_id,public_business_name) VALUES($1,'Evergreen Construction')",
      [t]
    );
    await sql(
      "INSERT INTO payment_gateways(tenant_id,id,provider,country,credential_ref,merchant_ref,enabled) VALUES($1,$2,'stripe_connect','US','simulator:invoice','acct_project',true)",
      [t, gateway]
    );
    for (const c of customer) {
      await sql(
        "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at,created_by) VALUES($1,$2,'person',$3,'client',now(),$4)",
        [t, c.id, c.name, owner]
      );
      await sql(
        "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'10 Main Street','Boston','US')",
        [t, c.property, c.id]
      );
      await sql(
        'INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access,billing_contact) VALUES($1,$2,$3,$4,true,true)',
        [t, c.contact, c.id, c.name]
      );
      await sql(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email',$3,true)",
        [t, c.contact, c.mail]
      );
      await sql(
        "INSERT INTO payment_methods(tenant_id,client_id,gateway_id,type,provider_token,last_four,brand,consented_at) VALUES($1,$2,$3,'card',$4,'4242','visa',now())",
        [t, c.id, gateway, 'pm_' + c.id]
      );
    }
    await sql(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by) VALUES($1,$2,$3,$4,1,'one_off','Deck construction','active','USD',$5)",
      [t, job, project.id, project.property, owner]
    );
    await sql(
      "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,0,'Approved deck construction',1,100000,25000)",
      [t, job]
    );
    server = await buildServer({ appPool: app, identityPool: ident });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const call = (path: string, body?: unknown, token?: string) =>
      fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: 'Bearer ' + token } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const json = async (r: Response, code = 200) => {
      const data = await r.text();
      assert.equal(r.status, code, data);
      return JSON.parse(data);
    };
    const bearer = (await json(await call('/v1/session/login', { email, password: pass, tenantId: t })))
      .accessToken;
    const graph = async (name: string, type: string, input: Record<string, unknown>, error?: RegExp) => {
      const r = await json(
        await call(
          '/api/graphql/2026-11-01',
          {
            query: 'mutation($i:' + type + '!){' + name + '(input:$i)}',
            variables: { i: { commandId: uuid(), ...input } },
          },
          bearer
        )
      );
      if (error) {
        assert.match(JSON.stringify(r.errors ?? []), error);
        return;
      }
      assert.equal(r.errors, undefined, JSON.stringify(r.errors));
      return r.data[name];
    };
    const read = async (q: string, v = {}) => {
      const r = await json(await call('/api/graphql/2026-11-01', { query: q, variables: v }, bearer));
      assert.equal(r.errors, undefined, JSON.stringify(r.errors));
      return r.data;
    };
    async function hub(mail: string) {
      await json(await call('/hub/access/request', { tenantId: t, email: mail }), 202);
      const message = (
        await sql(
          'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
          [t, mail]
        )
      ).rows[0];
      const proof = /#verify=([^\s]+)/.exec(message.body_text)?.[1];
      assert(proof);
      return (await json(await call('/hub/access/exchange', { token: proof }))).sessionToken;
    }
    const credit = await graph('recordFinancialDeposit', 'FinancialDeposit', {
      jobId: job,
      clientId: project.id,
      currency: 'USD',
      amountMinor: '20000',
      receivedOn: when,
      method: 'check',
      reference: 'Deposit receipt 17',
    });
    const plan = await graph('createFinancialProgress', 'FinancialCreatePlan', {
      jobId: job,
      issuedOn: when,
      depositCreditId: credit.creditId,
      stages: [
        { label: 'Framing approved', kind: 'fixed', amountMinor: '30000' },
        { label: 'Inspection passed', kind: 'percentage', basisPoints: 1000 },
        { label: 'Complete construction', kind: 'remainder' },
      ],
    });
    assert.deepEqual(
      plan.stages.map((s: { amountMinor: string }) => s.amountMinor),
      ['20000', '30000', '10000', '40000']
    );
    assert.equal(plan.stages[0].status, 'paid');
    assert.equal(plan.stages[0].outstandingMinor, '0');
    const milestone = await graph('issueFinancialStage', 'FinancialIssueStage', {
      jobId: job,
      stageId: plan.stages[1].id,
      issuedOn: when,
    });
    assert.equal(milestone.totalMinor, '30000');
    const full = await graph('issueFinancialInvoice', 'FinancialIssue', {
      clientId: ordinary.id,
      propertyId: ordinary.property,
      issuedOn: when,
      dueOn: when,
      currency: 'USD',
      allowPartial: true,
      lines: [{ description: 'Service call', quantity: '1', unitPriceMinor: '40000', taxable: false }],
    });
    const projectHub = await hub(project.mail),
      ordinaryHub = await hub(ordinary.mail);
    const options = (inv: string, token: string) =>
      call('/hub/invoices/' + inv + '/payment-options', undefined, token);
    const checkout = (inv: string, token: string, amount: string, k = uuid(), tipMinor = '0') =>
      call('/hub/invoices/' + inv + '/checkout', { commandId: k, amountMinor: amount, tipMinor }, token);
    const simulate = (inv: string, token: string, k: string) =>
      call('/hub/invoices/' + inv + '/simulate', { attemptId: k, choice: 'approve' }, token);
    const ack = (inv: string, token: string, k: string) =>
      call('/hub/invoices/' + inv + '/refresh', { attemptId: k }, token);
    const first = await json(await checkout(milestone.id, projectHub, '30000'));
    assert(first.attemptId);
    await json(await simulate(milestone.id, projectHub, first.attemptId));
    await json(await ack(milestone.id, projectHub, first.attemptId));
    assert.equal((await json(await options(milestone.id, projectHub))).outstandingMinor, '0');
    const intermediate = await graph('reviseFinancialProgress', 'FinancialRevision', {
      jobId: job,
      expectedVersion: 1,
      changeMinor: '10000',
      taxable: false,
      reason: 'Approved larger deck',
      approvedOn: when,
    });
    assert.equal(intermediate.version, 2);
    const order = (
      await read('mutation($i:CreateJobChangeOrderInput!){createJobChangeOrder(input:$i){id}}', {
        i: {
          requestId: uuid(),
          jobId: job,
          title: 'Stairs',
          scopeSummary: 'Add deck steps',
          lines: [{ action: 'add', description: 'Deck steps', quantity: '1', unitPriceMinor: '10000' }],
        },
      })
    ).createJobChangeOrder;
    await read('mutation($i:ChangeOrderActionInput!){sendJobChangeOrder(input:$i){id}}', {
      i: { requestId: uuid(), jobId: job, changeOrderId: order.id },
    });
    await json(
      await call(
        '/hub/change-orders/respond',
        {
          id: order.id,
          action: 'approved',
          name: 'Project owner',
          signature: 'Project owner',
          consent: true,
        },
        projectHub,
      ),
    );
    const revised = (await read('query($j:ID!){financialProgress(jobId:$j)}', { j: job })).financialProgress
      .schedule;
    assert.equal(revised.version, 3);
    assert.deepEqual(
      revised.stages.slice(2).map((stage: { amountMinor: string }) => stage.amountMinor),
      ['12000', '58000'],
    );
    assert.equal(revised.totalMinor, '120000');
    assert.deepEqual(revised.stages.slice(0, 2), [
      plan.stages[0],
      {
        ...plan.stages[1],
        issuedAt: revised.stages[1].issuedAt,
        invoiceId: milestone.id,
        number: milestone.number,
        status: 'paid',
        outstandingMinor: '0',
      },
    ]);
    const inspection = await graph('issueFinancialStage', 'FinancialIssueStage', {
      jobId: job,
      stageId: revised.stages[2].id,
      issuedOn: when,
    });
    assert.equal(inspection.totalMinor, '12000');
    const tail = await graph('issueFinancialStage', 'FinancialIssueStage', {
      jobId: job,
      stageId: revised.stages[3].id,
      issuedOn: when,
    });
    assert.equal(tail.totalMinor, '58000');
    assert.equal(tail.isProgress, true);
    const baseline = (await sql('SELECT count(*)::int n FROM invoice_sim_intents WHERE tenant_id=$1', [t]))
      .rows[0].n;
    const partial = await checkout(tail.id, projectHub, '10000');
    assert(partial.status >= 400 && partial.status < 500, await partial.text());
    assert.equal(
      (await sql('SELECT count(*)::int n FROM invoice_sim_intents WHERE tenant_id=$1', [t])).rows[0].n,
      baseline
    );
    assert.equal((await options(tail.id, ordinaryHub)).status, 404);
    const opts = await json(await options(tail.id, projectHub));
    assert.equal(opts.outstandingMinor, '58000');
    assert.equal(opts.allowPartial, false);
    const opKey = uuid();
    const paid = await json(await checkout(full.id, ordinaryHub, '10000', opKey, '700'));
    const retry = await json(await checkout(full.id, ordinaryHub, '10000', opKey, '700'));
    assert.equal(paid.attemptId, retry.attemptId);
    const financialRows = async () => {
      const home = (await read('{financialWorkspace}')).financialWorkspace;
      return new Map<string, { outstandingMinor: string; reservedMinor: string; availableMinor: string; allowPartial: boolean }>(
        home.invoices.map((row: { id: string }) => [row.id, row]),
      );
    };
    const duringCheckout = await financialRows();
    assert.equal(duringCheckout.get(full.id)?.reservedMinor, '10000');
    assert.equal(duringCheckout.get(full.id)?.availableMinor, '30000');
    assert.equal(duringCheckout.get(milestone.id)?.outstandingMinor, '0');
    assert.equal(duringCheckout.get(tail.id)?.allowPartial, false);
    await json(await simulate(full.id, ordinaryHub, paid.attemptId));
    await json(await ack(full.id, ordinaryHub, paid.attemptId));
    await graph('recordFinancialPayment', 'FinancialRecordPayment', {
      invoiceId: full.id,
      receivedOn: when,
      method: 'cash',
      reference: 'Receipt 18',
      amountMinor: '5000',
    });
    const ordinaryBalance = await json(await options(full.id, ordinaryHub));
    assert.equal(ordinaryBalance.outstandingMinor, '25000');
    const settled = (await financialRows()).get(full.id);
    assert.equal(settled?.outstandingMinor, ordinaryBalance.outstandingMinor);
    assert.equal(settled?.availableMinor, '25000');
    assert.equal(settled?.reservedMinor, '0');
    assert.equal(ordinaryBalance.allowPartial, true);
    const statement = (
      await read('query($c:ID!){financialStatement(clientId:$c,currency:"USD")}', { c: project.id })
    ).financialStatement;
    assert.equal(statement.balanceMinor, '70000');
    assert.equal(statement.lines.filter((l: { event: string }) => l.event === 'deposit.collected').length, 1);
    assert.equal(
      statement.lines.find((l: { event: string }) => l.event === 'deposit.collected').changeMinor,
      '-20000'
    );
    assert.equal(statement.lines.find((l: { event: string }) => l.event === 'credit.applied').changeMinor, '0');
    const totals = (await read('{receivablesTrialBalance}')).receivablesTrialBalance;
    assert.equal(totals.length, 1);
    assert.equal(totals[0].debitsMinor, totals[0].creditsMinor);
    for (let n = 0; n < 3; n++) await drainInvoiceCallback(worker, t, base);
    const callbacks = (
      await sql(
        'SELECT count(*)::int n FROM invoice_sim_intents WHERE tenant_id=$1 AND callback_at IS NOT NULL',
        [t]
      )
    ).rows[0];
    assert.equal(callbacks.n, 2);
    assert.equal(
      (await sql('SELECT count(*)::int n FROM payments WHERE tenant_id=$1 AND attempt_id IS NOT NULL', [t]))
        .rows[0].n,
      2
    );
    const receipts = (
      await sql(
        `SELECT f.receipt_id,f.pdf,f.customer_copy,m.sha256,m.byte_length,p.client_id,p.attempt_id
       FROM financial_receipt_files f JOIN payments p ON(p.tenant_id,p.id)=(f.tenant_id,f.payment_id)
       JOIN media_assets m ON(m.tenant_id,m.id)=(f.tenant_id,f.asset_id) WHERE f.tenant_id=$1`,
        [t]
      )
    ).rows;
    assert.equal(receipts.length, 4);
    for (const item of receipts) {
      const projectReceipt = item.client_id === project.id;
      const path = '/hub/documents/receipt/' + item.receipt_id;
      const ownToken = projectReceipt ? projectHub : ordinaryHub;
      const otherToken = projectReceipt ? ordinaryHub : projectHub;
      assert.equal((await call(path, undefined, otherToken)).status, 404);
      assert.equal((await call(path + '/pdf', undefined, otherToken)).status, 404);
      assert.equal((await call(path, undefined, ownToken)).status, 200);
      const download = await call(path + '/pdf', undefined, ownToken);
      assert.equal(download.status, 200);
      const body = Buffer.from(await download.arrayBuffer());
      assert.equal(body.subarray(0, 5).toString(), '%PDF-');
      assert.deepEqual(body, item.pdf);
      assert.equal(Number(item.byte_length), body.length);
      assert.deepEqual(createHash('sha256').update(body).digest(), item.sha256);
    }
    const tipReceipt = receipts.find((x) => x.attempt_id === paid.attemptId);
    assert(tipReceipt);
    assert.equal(tipReceipt.customer_copy.principalMinor, '10000');
    assert.equal(tipReceipt.customer_copy.tipMinor, '700');
    assert.equal(tipReceipt.customer_copy.totalMinor, '10700');
    assert.equal(tipReceipt.customer_copy.processorFeeMinor, undefined);
    const anotherProperty = uuid(),
      projectReceipt = receipts.find((x) => x.attempt_id === first.attemptId);
    assert(projectReceipt);
    await sql(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'82 Main Street','Boston','US')",
      [t, anotherProperty, project.id]
    );
    await sql(
      'INSERT INTO property_contacts(tenant_id,property_id,contact_id,client_id,billing_contact) VALUES($1,$2,$3,$4,true)',
      [t, anotherProperty, project.contact, project.id]
    );
    assert.equal(
      (await call('/hub/documents/receipt/' + projectReceipt.receipt_id + '/pdf', undefined, projectHub))
        .status,
      404
    );
    await sql('DELETE FROM property_contacts WHERE tenant_id=$1 AND property_id=$2 AND contact_id=$3', [
      t,
      anotherProperty,
      project.contact,
    ]);
    const unbalanced = await sql(
      'SELECT j.id FROM journal_entries j JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 AND j.posted GROUP BY j.id HAVING sum(l.debit_minor-l.credit_minor)<>0',
      [t]
    );
    assert.equal(unbalanced.rowCount, 0);
    await assert.rejects(
      sql('UPDATE invoices SET subtotal_minor=0 WHERE tenant_id=$1 AND id=$2', [t, milestone.id]),
      /immutable/
    );
    await assert.rejects(
      sql("UPDATE invoice_lines SET description='rewrite' WHERE tenant_id=$1 AND invoice_id=$2", [
        t,
        milestone.id,
      ]),
      /cannot change/
    );
    await assert.rejects(
      sql('UPDATE progress_stages SET amount_minor=40000 WHERE tenant_id=$1 AND id=$2', [t, plan.stages[1].id]),
      /issued/i
    );

    // Each tax region chooses how a fixed document discount is allocated; preserve the rounding remainder.
    const profile = uuid(),
      rateId = uuid();
    await sql(
      "INSERT INTO tax_profiles(tenant_id,id,name,region,discount_order) VALUES($1,$2,'Local sales tax','US-MA','exempt_first')",
      [t, profile]
    );
    await sql(
      "INSERT INTO tax_rates(tenant_id,id,name,jurisdiction,rate,effective_on) VALUES($1,$2,'Sales tax','US-MA',0.1,'2025-01-01')",
      [t, rateId]
    );
    await sql('INSERT INTO tax_components(tenant_id,tax_profile_id,tax_rate_id) VALUES($1,$2,$3)', [
      t,
      profile,
      rateId,
    ]);
    const taxableLines = [
      { description: 'Taxable labor', quantity: '1.000001', unitPriceMinor: '10000', taxable: true },
      {
        description: 'Exempt parts',
        quantity: '1',
        unitPriceMinor: '10000',
        taxable: false,
        discountMinor: '2000',
      },
    ];
    const discountDoc = {
      clientId: ordinary.id,
      propertyId: ordinary.property,
      issuedOn: when,
      dueOn: when,
      currency: 'USD',
      discountMinor: '5000',
      taxProfileId: profile,
      lines: taxableLines,
      allowPartial: true,
    };
    const exempt = await graph('issueFinancialInvoice', 'FinancialIssue', discountDoc);
    assert.equal(exempt.totalMinor, '14000');
    await sql("UPDATE tax_profiles SET discount_order='proportional' WHERE tenant_id=$1 AND id=$2", [
      t,
      profile,
    ]);
    const prorated = await graph('issueFinancialInvoice', 'FinancialIssue', discountDoc);
    assert.equal(prorated.totalMinor, '13722');
    const prepayment = await graph('recordFinancialDeposit', 'FinancialDeposit', {
      clientId: ordinary.id,
      amountMinor: '2000',
      currency: 'USD',
      method: 'cash',
      receivedOn: when,
    });
    const appCredit = await graph('applyFinancialCredit', 'FinancialCredit', {
      invoiceId: prorated.id,
      creditId: prepayment.creditId,
      amountMinor: '1000',
      appliedOn: when,
    });
    assert.equal(appCredit.outstandingMinor, '12722');
    const before = (await sql('SELECT count(*) n FROM journal_entries WHERE tenant_id=$1', [t])).rows[0].n;
    await graph(
      'applyFinancialCredit',
      'FinancialCredit',
      { invoiceId: prorated.id, creditId: prepayment.creditId, amountMinor: '2000', appliedOn: when },
      /insufficient available funds/i
    );
    assert.equal(
      (await sql('SELECT count(*) n FROM journal_entries WHERE tenant_id=$1', [t])).rows[0].n,
      before
    );
    // Exact per-stage tax allocation reconciles a non-divisible gross amount and held invoice snapshots.
    // Credits can reduce tax liability even when the customer still owes a positive amount.
    const creditJob=uuid();
    await sql(`INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by)
      VALUES($1,$2,$3,$4,68888,'one_off','Return and replacement','active','USD',$5)`,[t,creditJob,ordinary.id,ordinary.property,owner]);
    await sql(`INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,quote_line_tax_bps)
      VALUES($1,$2,0,'Service',1,10000,0,100),($1,$2,1,'Taxed return',1,-2500,0,1000)`,[t,creditJob]);
    const creditPlan=await graph('createFinancialProgress','FinancialCreatePlan',{jobId:creditJob,issuedOn:when,
      stages:[{label:'First',kind:'percentage',basisPoints:3333},{label:'Last',kind:'remainder'}]});
    assert.equal(creditPlan.totalMinor,'7350');
    for(const stage of creditPlan.stages) await graph('issueFinancialStage','FinancialIssueStage',{jobId:creditJob,stageId:stage.id,issuedOn:when});
    const signedGroups=await sql(`SELECT tx.label,sum(tx.tax_minor)::text amount FROM invoice_tax_lines tx JOIN invoices i ON (i.tenant_id,i.id)=(tx.tenant_id,tx.invoice_id)
      WHERE i.tenant_id=$1 AND i.progress_stage_id=ANY($2::uuid[]) GROUP BY tx.label ORDER BY tx.label`,[t,creditPlan.stages.map((stage:{id:string})=>stage.id)]);
    assert.deepEqual(signedGroups.rows,[{label:'Line tax 1%',amount:'100'},{label:'Line tax 10%',amount:'-250'}]);
    const taxedJob = uuid();
    await sql(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by) VALUES($1,$2,$3,$4,23,'one_off','Taxed project','active','USD',$5)",
      [t, taxedJob, ordinary.id, ordinary.property, owner]
    );
    await sql(
      "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,quote_line_tax_bps) VALUES($1,$2,0,'Signed taxable service',1,101,0,1000)",
      [t, taxedJob]
    );
    const taxPlan = await graph('createFinancialProgress', 'FinancialCreatePlan', {
      jobId: taxedJob,
      issuedOn: when,
      stages: [
        { label: 'Start', kind: 'percentage', basisPoints: 5000 },
        { label: 'Completion', kind: 'remainder' },
      ],
    });
    assert.equal(taxPlan.totalMinor, '111');
    assert.deepEqual(
      taxPlan.stages.map((p: { amountMinor: string }) => p.amountMinor),
      ['56', '55']
    );
    for (const stage of taxPlan.stages)
      await graph('issueFinancialStage', 'FinancialIssueStage', {
        jobId: taxedJob,
        stageId: stage.id,
        issuedOn: when,
      });
    const taxTotals = (
      await sql(
        'SELECT sum(i.subtotal_minor)::text sub,sum(i.tax_minor)::text tax,sum(i.total_minor)::text gross FROM invoices i JOIN invoice_sources s ON(s.tenant_id,s.invoice_id)=(i.tenant_id,i.id) WHERE i.tenant_id=$1 AND s.job_id=$2',
        [t, taxedJob]
      )
    ).rows[0];
    assert.deepEqual(taxTotals, { sub: '101', tax: '10', gross: '111' });
    const batchProp = uuid(),
      batchJobs = [uuid(), uuid(), uuid()];
    await sql(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'45 Franklin Street','Boston','US')",
      [t, batchProp, ordinary.id]
    );
    await sql('INSERT INTO property_tax_settings(tenant_id,property_id,tax_profile_id) VALUES($1,$2,$3)', [
      t,
      batchProp,
      profile,
    ]);
    for (const [idx, j] of batchJobs.entries()) {
      await sql(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by) VALUES($1,$2,$3,$4,$5,'one_off',$6,'requires_invoicing','USD',$7)",
        [t, j, ordinary.id, idx === 1 ? batchProp : ordinary.property, 8 + idx, 'Batch service ' + idx, owner]
      );
      await sql(
        "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,tax_code) VALUES($1,$2,0,'Installation',1,$3,0,'taxable')",
        [t, j, 10000 * (idx + 1)]
      );
    }
    const si = uuid(),
      vs = uuid();
    await sql(
      "INSERT INTO schedule_items(tenant_id,id,kind,title,tzid,duration_minutes,state) VALUES($1,$2,'visit','Finish installation','UTC',60,'open')",
      [t, si]
    );
    await sql('INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1)', [
      t,
      vs,
      batchJobs[0],
      si,
    ]);
    const ready = (await read('{billingBatchWorkspace}')).billingBatchWorkspace;
    const findReminder = (j: string) => ready.reminders.find((r: { jobId: string }) => r.jobId === j);
    assert.equal(findReminder(batchJobs[0]).visits[0].id, vs);
    const req = {
      commandId: uuid(),
      reminderIds: batchJobs.slice(0, 2).map((j) => findReminder(j).id),
      consolidate: true,
      issuedOn: when,
      dueOn: when,
      completeVisits: [{ id: vs, version: findReminder(batchJobs[0]).visits[0].version }],
    };
    await graph('prepareInvoiceBatch', 'InvoiceBatchInput', req, /tax rates differ/i);
    assert.equal(
      (await sql('SELECT completed_at FROM visits WHERE tenant_id=$1 AND id=$2', [t, vs])).rows[0].completed_at,
      null
    );
    await graph('setDocumentTaxes','DocumentTaxInput',{kind:'property',recordId:ordinary.property,profileId:profile});
    // The property change applies to new work. Reprice the existing job explicitly.
    await graph('prepareInvoiceBatch','InvoiceBatchInput',req,/tax rates differ/i);
    const originalVersion=(await sql('SELECT version::int FROM jobs WHERE tenant_id=$1 AND id=$2',[t,batchJobs[0]])).rows[0].version;
    await graph('setDocumentTaxes','DocumentTaxInput',{kind:'job',recordId:batchJobs[0],expectedVersion:originalVersion,profileId:profile});
    const prepared = await graph('prepareInvoiceBatch', 'InvoiceBatchInput', req);
    assert.equal(prepared.invoices.length, 1);
    const merged = prepared.invoices[0];
    assert.equal(merged.state, 'draft');
    assert.equal(merged.totalMinor, '33000');
    assert.deepEqual(await graph('prepareInvoiceBatch', 'InvoiceBatchInput', req), prepared);
    assert.equal(
      (
        await sql('SELECT count(*)::int n FROM invoice_sources WHERE tenant_id=$1 AND invoice_id=$2', [
          t,
          merged.id,
        ])
      ).rows[0].n,
      2
    );
    assert.equal(
      (await sql('SELECT issue_entry_id FROM invoices WHERE tenant_id=$1 AND id=$2', [t, merged.id])).rows[0]
        .issue_entry_id,
      null
    );
    assert(
      (await sql('SELECT completed_at FROM visits WHERE tenant_id=$1 AND id=$2', [t, vs])).rows[0].completed_at
    );
    const single = await graph('prepareInvoiceBatch', 'InvoiceBatchInput', {
      reminderIds: [findReminder(batchJobs[2]).id],
      consolidate: false,
      issuedOn: when,
      dueOn: when,
    });
    const otherInv = single.invoices[0].id;
    const emailKey = uuid(),
      dispatchInput = {
        commandId: emailKey,
        invoiceIds: [merged.id, otherInv, milestone.id],
        includePdf: true,
        message: 'Thank you for choosing us.',
      };
    const canBatchEmail = async () => (await read(
      'query($id:ID!){financialInvoiceDetail(invoiceId:$id,delivery:true)}', { id: merged.id }
    )).financialInvoiceDetail.hasBillingEmail;
    await sql('UPDATE contacts SET billing_contact=false WHERE tenant_id=$1 AND id=$2', [t, ordinary.contact]);
    assert.equal(await canBatchEmail(), false);
    const noRecipient = await graph('emailInvoiceBatch', 'InvoiceEmailInput', {
      invoiceIds: [merged.id], includePdf: true
    });
    assert.deepEqual(noRecipient, [{ invoiceId: merged.id, state: 'no_billing_contact', contacts: 0 }]);
    assert.equal((await sql('SELECT state FROM invoices WHERE tenant_id=$1 AND id=$2', [t, merged.id])).rows[0].state, 'draft');
    await sql('UPDATE contacts SET billing_contact=true WHERE tenant_id=$1 AND id=$2', [t, ordinary.contact]);
    await sql(`UPDATE contacts SET communication_preferences='{"emailAllowed":false}' WHERE tenant_id=$1 AND id=$2`, [t, ordinary.contact]);
    assert.equal(await canBatchEmail(), false);
    await sql("UPDATE contacts SET communication_preferences='{}',hub_access=false WHERE tenant_id=$1 AND id=$2", [t, ordinary.contact]);
    const emailOnly = await read('query($id:ID!){financialInvoiceDetail(invoiceId:$id,delivery:true)}', { id: otherInv });
    assert.equal(emailOnly.financialInvoiceDetail.hasEmailOnlyRecipient, true);
    await graph('emailInvoiceBatch', 'InvoiceEmailInput', {
      invoiceIds: [otherInv], includePdf: true, message: 'Billing copy only'
    });
    const billingCopy = (await sql(
      "SELECT body_text,attachments FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 AND body_text LIKE 'Billing copy only%'",
      [t, ordinary.mail]
    )).rows[0];
    assert.equal(billingCopy.attachments.length, 1);
    assert.match(billingCopy.body_text, /arrange payment/);
    assert.doesNotMatch(billingCopy.body_text, /https?:\/\//);
    await sql("UPDATE contacts SET hub_access=true WHERE tenant_id=$1 AND id=$2", [t, ordinary.contact]);
    assert.equal(await canBatchEmail(), true);
    const sent = await graph('emailInvoiceBatch', 'InvoiceEmailInput', dispatchInput);
    assert.equal(sent.filter((r: { state: string }) => r.state === 'sent').length, 2);
    assert.equal(sent.find((r: { invoiceId: string }) => r.invoiceId === milestone.id).state, 'skipped');
    assert.deepEqual(await graph('emailInvoiceBatch', 'InvoiceEmailInput', dispatchInput), sent);
    assert.equal(
      (
        await sql(
          "SELECT count(*)::int n FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 AND body_text LIKE 'Thank you for choosing us.%' AND jsonb_array_length(attachments)=1",
          [t, ordinary.mail]
        )
      ).rows[0].n,
      2
    );
    const batchEmails = (await sql(
      "SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 AND body_text LIKE 'Thank you for choosing us.%'",
      [t, ordinary.mail]
    )).rows;
    const documents = new Set();
    for (const mail of batchEmails) {
      const link = new URL(mail.body_text.match(/https?:\/\/\S+/)[0]);
      assert.equal(link.searchParams.get('tenant'), t);
      assert.equal(link.searchParams.get('kind'), 'invoice');
      const doc = link.searchParams.get('document');
      assert(doc);
      documents.add(doc);
      assert.equal((await call('/hub/documents/invoice/' + doc, undefined, ordinaryHub)).status, 200);
      assert.equal((await call('/hub/documents/invoice/' + doc, undefined, projectHub)).status, 404);
    }
    assert.deepEqual(documents, new Set([merged.id, otherInv]));
    const printed = await graph('printInvoiceBatch', 'InvoicePrintInput', {
      invoiceIds: [merged.id, otherInv, milestone.id],
      labels: true,
    });
    assert.equal(printed.invoiceIds.length, 2);
    for (const doc of [printed.pdf, printed.labelsPdf])
      assert.equal(Buffer.from(doc, 'base64').subarray(0, 5).toString(), '%PDF-');
    assert.equal(
      (await graph('printInvoiceBatch', 'InvoicePrintInput', { invoiceIds: [milestone.id], labels: false }))
        .invoiceIds[0],
      milestone.id
    );
    const allocKey = uuid(),
      allocInput = {
        commandId: allocKey,
        clientId: ordinary.id,
        currency: 'USD',
        method: 'check',
        receivedOn: when,
        principalMinor: '10100',
        tipMinor: '300',
        allocations: [
          { invoiceId: merged.id, amountMinor: '4000' },
          { invoiceId: otherInv, amountMinor: '5000' },
        ],
      };
    await graph(
      'allocateInvoicePayment',
      'InvoicePaymentBatchInput',
      {
        ...allocInput,
        allocations: [
          { invoiceId: merged.id, amountMinor: '4000' },
          { invoiceId: tail.id, amountMinor: '5000' },
        ],
      },
      /matching invoice/i
    );
    const allocated = await graph('allocateInvoicePayment', 'InvoicePaymentBatchInput', allocInput);
    assert.deepEqual(await graph('allocateInvoicePayment', 'InvoicePaymentBatchInput', allocInput), allocated);
    assert.equal(allocated.creditMinor, '1100');
    assert.equal(
      (
        await sql(
          'SELECT count(*)::int n,sum(amount_minor)::text amount FROM payment_allocations WHERE tenant_id=$1 AND payment_id=$2',
          [t, allocated.paymentId]
        )
      ).rows[0].amount,
      '9000'
    );
    assert.equal(
      (await call('/hub/documents/receipt/' + allocated.receiptId + '/pdf', undefined, ordinaryHub)).status,
      200
    );
    // The customer later delegates only one service address. Neither the combined bill nor its receipt is reachable.
    await sql(
      'INSERT INTO property_contacts(tenant_id,client_id,property_id,contact_id,billing_contact) VALUES($1,$2,$3,$4,true)',
      [t, ordinary.id, ordinary.property, ordinary.contact]
    );
    for (const p of [
      '/hub/documents/invoice/' + merged.id,
      '/hub/documents/receipt/' + allocated.receiptId + '/pdf',
    ])
      assert.equal((await call(p, undefined, ordinaryHub)).status, 404);
    const debt = await graph('changeInvoiceStatus', 'InvoiceStatusInput', {
      invoiceId: full.id,
      expectedRevision: 1,
      action: 'write_off',
      effectiveOn: when,
      reason: 'Customer insolvent',
    });
    assert.equal(debt.state, 'written_off');
    assert.equal(debt.outstandingMinor, '0');
    assert.equal((await call('/hub/documents/invoice/' + full.id, undefined, ordinaryHub)).status, 404);
    const reopen = await graph('changeInvoiceStatus', 'InvoiceStatusInput', {
      invoiceId: full.id,
      expectedRevision: debt.revision,
      action: 'reopen',
      effectiveOn: when,
      reason: 'Payment arrangement confirmed',
    });
    assert.equal(reopen.state, 'issued');
    assert.equal(reopen.outstandingMinor, '25000');
    const undoInput = {
      invoiceId: prorated.id,
      expectedRevision: 1,
      action: 'void',
      effectiveOn: when,
      reason: 'Duplicate scope',
      commandId: uuid(),
    };
    const voided = await graph('changeInvoiceStatus', 'InvoiceStatusInput', undoInput);
    assert.equal(voided.state, 'void');
    assert.equal(voided.availableMinor, '0');
    assert.deepEqual(voided, await graph('changeInvoiceStatus', 'InvoiceStatusInput', undoInput));
    assert(
      (
        await sql('SELECT release_entry_id FROM credit_applications WHERE tenant_id=$1 AND invoice_id=$2', [
          t,
          prorated.id,
        ])
      ).rows[0].release_entry_id
    );
    const debtHistory = (await read('query($id:ID!){invoiceHistory(invoiceId:$id)}', { id: full.id }))
      .invoiceHistory;
    assert.deepEqual(
      debtHistory.map((e: { newState: string }) => e.newState),
      ['issued', 'written_off', 'issued']
    );
    assert.equal(
      (
        await sql(
          "SELECT count(*)::int n FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 AND subject LIKE '%voided'",
          [t, ordinary.mail]
        )
      ).rows[0].n,
      1
    );
    // Named tax groups round each jurisdiction independently, including fractional rates.
    const rateInput={commandId:uuid(),name:'State',jurisdiction:'US-MA',percent:'6.125',effectiveOn:'2025-01-01'};
    const stateTax=await graph('createTaxRate','TaxRateInput',rateInput);
    assert.deepEqual(await graph('createTaxRate','TaxRateInput',rateInput),stateTax);
    const cityTax=await graph('createTaxRate','TaxRateInput',{...rateInput,commandId:uuid(),name:'City',percent:'1.98875'});
    const group=await graph('createTaxGroup','TaxGroupInput',{name:'State and city',region:'US-MA',
      rateIds:[stateTax.rateId,cityTax.rateId],discountOrder:'exempt_first'});
    await graph('setDefaultTax','DefaultTaxInput',{profileId:group.id});
    const rows=(await read('{taxSettings}')).taxSettings.profiles;
    assert.equal(rows.filter((r:{isDefault:boolean})=>r.isDefault).length,1);
    assert.equal(rows.find((r:{id:string})=>r.id===group.id).rates.length,2);
    await graph('setDocumentTaxes','DocumentTaxInput',{kind:'property',recordId:ordinary.property,profileId:group.id});
    const proposal=uuid();
    await sql("INSERT INTO quotes(tenant_id,id,client_id,property_id,quote_number,currency,status,created_by) VALUES($1,$2,$3,$4,'Q-TAX','USD','draft',$5)",[t,proposal,ordinary.id,ordinary.property,owner]);
    await sql("INSERT INTO quote_lines(tenant_id,quote_id,position,name,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,1,'Annual tune-up',1,10000,0)",[t,proposal]);
    const quoteTotal=async()=>(await read('query($id:ID!){quote(id:$id){totalMinor}}',{id:proposal})).quote.totalMinor;
    assert.equal(await quoteTotal(),'10812');
    const pipelineValue=async()=>(await sql('SELECT value_minor::text FROM pipeline_opportunities WHERE tenant_id=$1 AND quote_id=$2',[t,proposal])).rows[0]?.value_minor;
    assert.equal(await pipelineValue(),'10812');
    await graph('setDocumentTaxes','DocumentTaxInput',{kind:'quote',recordId:proposal,expectedVersion:1,profileId:cityTax.profileId});
    assert.equal(await quoteTotal(),'10199');
    assert.equal(await pipelineValue(),'10199');
    const inv=await graph('issueFinancialInvoice','FinancialIssue',{clientId:ordinary.id,propertyId:ordinary.property,
      currency:'USD',issuedOn:when,dueOn:when,lines:[{description:'Install meter',quantity:'1',unitPriceMinor:'10000',taxable:true}]});
    assert.equal(inv.totalMinor,'10812');
    await graph('setDefaultTax','DefaultTaxInput',{profileId:cityTax.profileId});
    await graph('setDocumentTaxes','DocumentTaxInput',{kind:'invoice',recordId:inv.id,expectedVersion:inv.revision,profileId:cityTax.profileId},/draft/);
    const invoiceTax=(await read('query($id:ID!){invoiceTaxDetail(invoiceId:$id)}',{id:inv.id})).invoiceTaxDetail;
    assert.equal(invoiceTax.taxMinor,'812');
    assert.deepEqual(invoiceTax.lines.map((l:{taxMinor:string})=>l.taxMinor).sort(),['199','613']);
    assert.equal(await quoteTotal(),'10199');
    const fixedDraft=uuid();
    await sql(`INSERT INTO invoices(tenant_id,id,number,client_id,property_id,state,currency,issued_on,due_on,subtotal_minor,discount_minor,tax_minor)
      VALUES($1,$2,'LEGACY-FIXED-DRAFT',$3,$4,'draft','USD',$5,$5,20000,0,0)`,[t,fixedDraft,ordinary.id,ordinary.property,when]);
    await sql(`INSERT INTO invoice_lines(tenant_id,invoice_id,sequence,description,quantity,unit_price_minor,taxable,net_minor,fixed_tax_bps)
      VALUES($1,$2,1,'Group-rated',1,10000,true,10000,NULL),($1,$2,2,'Explicit zero',1,10000,true,10000,0)`,[t,fixedDraft]);
    await graph('setDocumentTaxes','DocumentTaxInput',{kind:'invoice',recordId:fixedDraft,profileId:group.id,expectedVersion:1});
    const revisedDraft=(await read('query($id:ID!){invoiceTaxDetail(invoiceId:$id)}',{id:fixedDraft})).invoiceTaxDetail;
    assert.equal(revisedDraft.taxMinor,'812');
    assert.equal(revisedDraft.lines.find((line:{description:string})=>line.description==='Explicit zero').taxMinor,'0');
    await graph('setDocumentTaxes','DocumentTaxInput',{kind:'invoice',recordId:fixedDraft,profileId:group.id,expectedVersion:1},/current draft/i);
    const percentageDraft=uuid();
    await sql(`INSERT INTO invoices(tenant_id,id,number,client_id,property_id,state,currency,issued_on,due_on,subtotal_minor,discount_minor,tax_minor)
      VALUES($1,$2,'PERCENTAGE-DRAFT',$3,$4,'draft','USD',$5,$5,20000,3800,0)`,[t,percentageDraft,ordinary.id,ordinary.property,when]);
    const draftLines=await sql(`INSERT INTO invoice_lines(tenant_id,invoice_id,sequence,description,quantity,unit_price_minor,taxable,net_minor,fixed_tax_bps)
      VALUES($1,$2,1,'Installation',1,10000,true,7200,NULL),($1,$2,2,'Untaxed service',1,10000,true,9000,0) RETURNING id,sequence`,[t,percentageDraft]);
    const firstLine=draftLines.rows.find((r:{sequence:number})=>r.sequence===1)!.id, secondLine=draftLines.rows.find((r:{sequence:number})=>r.sequence===2)!.id;
    await sql(`INSERT INTO invoice_discounts(tenant_id,invoice_id,invoice_line_id,description,basis_points,applied_minor)
      VALUES($1,$2,$3,'Line discount',2000,2000),($1,$2,$3,'Invoice discount allocation',1000,800),($1,$2,$4,'Invoice discount allocation',1000,1000)`,[t,percentageDraft,firstLine,secondLine]);
    await graph('setDocumentTaxes','DocumentTaxInput',{kind:'invoice',recordId:percentageDraft,profileId:group.id,expectedVersion:1});
    assert.deepEqual((await sql(`SELECT basis_points,applied_minor::text amount, fixed_minor FROM invoice_discounts
       WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY applied_minor`,[t,percentageDraft])).rows,[
      {basis_points:1000,amount:'800',fixed_minor:null},{basis_points:1000,amount:'1000',fixed_minor:null},{basis_points:2000,amount:'2000',fixed_minor:null}]);
    const zeroRateCredit=await graph('issueFinancialInvoice','FinancialIssue',{clientId:ordinary.id,propertyId:ordinary.property,taxProfileId:group.id,
      currency:'USD',issuedOn:when,dueOn:when,discountMinor:'1000',lines:[
        {description:'First taxable line',quantity:'1',unitPriceMinor:'10000',taxable:true},
        {description:'Second zero-rate line',quantity:'1',unitPriceMinor:'10000',taxable:true,taxRateBps:0}]});
    assert.equal(zeroRateCredit.totalMinor,'19812');
    const installment = await graph('issueFinancialStage','FinancialIssueStage',{jobId:taxedJob,stageId:taxPlan.stages[0].id,issuedOn:when});
    const approved = await graph('changeInvoiceStatus','InvoiceStatusInput',{invoiceId:installment.id,expectedRevision:installment.revision,action:'void',effectiveOn:when,reason:'Customer requested correction.'});
    const attempted = await graph('issueFinancialStage','FinancialIssueStage',{jobId:taxedJob,stageId:taxPlan.stages[0].id,issuedOn:when});
    const counts=(await sql("SELECT count(*)::int n, sum(total_minor) FILTER (WHERE state IN ('paid','issued'))::text collectible FROM invoices WHERE tenant_id=$1 AND progress_stage_id=ANY($2::uuid[])",[t,taxPlan.stages.map((x:any)=>x.id)])).rows[0];
    assert.equal(approved.state,'void');
    assert.notEqual(attempted.id,approved.id);
    assert.equal(attempted.totalMinor,approved.totalMinor);
    assert.equal(attempted.taxMinor,approved.taxMinor);
    assert.equal(counts.n,3);
    assert.equal(counts.collectible,taxPlan.totalMinor);
    assert.equal((await graph('issueFinancialStage','FinancialIssueStage',{jobId:taxedJob,stageId:taxPlan.stages[0].id,issuedOn:when})).id,attempted.id);
    assert.equal((await sql('SELECT replaces_invoice_id FROM invoices WHERE tenant_id=$1 AND id=$2',[t,attempted.id])).rows[0].replaces_invoice_id,approved.id);
  } finally {
    await server?.close();
    await Promise.all([admin.end(), app.end(), ident.end(), worker.end()]);
  }
});
