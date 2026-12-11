import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { GRAPHQL_PATH } from '../../services/api/src/budget.ts';
import { Pool, type PoolClient } from 'pg';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import {
  csvDate,
  csvFile,
  currencyMinor,
  decodeCsv,
  detectSource,
  parseTable
} from '../../packages/domains/src/crm-file-formats.ts';
import { parseQuoteCsv } from '../../packages/domains/src/quote-csv.ts';
import { importClients, requireCrmTransferAdmin } from '../../packages/domains/src/crm-files.ts';

test('Excel bytes, currency precision and calendar days survive normalization', () => {
  assert.equal(decodeCsv(Buffer.from([0xa3, 0xe9, 0x97, 0x93, 0x94])), '£é—“”');
  assert.equal(decodeCsv(Buffer.from('\uFEFFMontréal')), 'Montréal');
  assert.deepEqual(
    ['$75.00', '1,250.50', '(45.00)', '75', '90071992547409.91'].map((v) => currencyMinor(v)),
    ['7500', '125050', '-4500', '7500', '9007199254740991']
  );
  assert.throws(() => currencyMinor('12,50'));
  for (const v of ['2024-02-09', '2/9/2024', '2024/02/09', '2024-02-09T23:59:00-08:00'])
    assert.equal(csvDate(v), '2024-02-09');
  assert.throws(() => csvDate('02/29/2023'));
  assert.equal(detectSource(['Job #', 'Title'], []), 'jobber');
  assert.equal(detectSource(['customer_name', 'item_name'], []), 'housecall_pro');
  const [quote] = parseQuoteCsv(
    'Estimate #,Customer Name,Item Name,Qty,Unit Price,Unit Cost,Issued Date\nQ9,Alder House,Pump,2,$75.00,$10.01,3/9/2020',
    'CAD'
  );
  assert.deepEqual(
    [quote.currency, quote.unitCostMinor, quote.unitPriceMinor, quote.issuedAt],
    ['CAD', '1001', '7500', '2020-03-09']
  );
});

test('Switching exports through the staff API', async (suite) => {
  const {
    command,
    admin,
    db,
    t,
    owner,
    api,
    access,
    client: clientId,
    property: propertyId
  } = await salesFixture(suite);
  const clientFile = (source: string | Buffer, skipInvalid = false) =>
    command(
      'importClients',
      'ImportClientsInput',
      {
        requestId: randomUUID(),
        format: 'csv',
        contentBase64: Buffer.from(source).toString('base64'),
        skipInvalid
      },
      'createdCount updatedCount skippedCount errorReportCsv'
    );
  await suite.test(
    'Jobber billing and service addresses, dual phones, company, lifecycle and tags',
    async () => {
      const result = await clientFile(
        'First Name,Last Name,Company Name,Main Phone,Mobile Phone,Billing Street 1,Billing City,Property Street 1,Property City,Tags\nAda,Lane,Lane HVAC,(518) 555-1234,518-555-4321,17 Oak St,Albany,38 Pine St,Troy,"VIP, HVAC, Annual Plan"'
      );
      assert.equal(result.createdCount, 1);
      const {
        rows: [client]
      } = await admin.query(
        "SELECT id,kind,lifecycle,billing_address,company_name FROM clients WHERE tenant_id=$1 AND display_name='Ada Lane'",
        [t]
      );
      assert.equal(client.lifecycle, 'client');
      assert.equal(client.kind, 'person');
      assert.equal(client.company_name, 'Lane HVAC');
      assert.equal(client.billing_address.addressLine, '17 Oak St');
      assert.deepEqual(
        (
          await admin.query(
            'SELECT address_line,country_code FROM properties WHERE tenant_id=$1 AND client_id=$2',
            [t, client.id]
          )
        ).rows,
        [{ address_line: '38 Pine St', country_code: 'US' }]
      );
      assert.deepEqual(
        (
          await admin.query(
            'SELECT m.normalized_value,m.is_primary FROM contact_methods m JOIN contacts k ON (k.tenant_id,k.id)=(m.tenant_id,m.contact_id) WHERE k.tenant_id=$1 AND k.client_id=$2 ORDER BY m.label',
            [t, client.id]
          )
        ).rows,
        [
          { normalized_value: '+15185551234', is_primary: true },
          { normalized_value: '+15185554321', is_primary: false }
        ]
      );
      assert.deepEqual(
        (await admin.query('SELECT label FROM client_tags WHERE tenant_id=$1 ORDER BY label', [t])).rows.map(
          (r) => r.label
        ),
        ['Annual Plan', 'HVAC', 'VIP']
      );
    }
  );
  await suite.test(
    'Housecall Pro and Windows-1252 rows keep notes, phone numbers, accents and strict rollback',
    async () => {
      const hcp =
        'first_name,last_name,company,email,mobile_number,home_number,work_number,street,city,state,zip,tags,notes\n';
      const good =
        ',,Evergreen Co,staff@evergreen.test,5185551111,5185552222,5185553333,22 Elm St,Troy,NY,12180,Heat;Annual,Gate at back';
      const bad = '\nBad,Email,,broken,,,,,,,,,';
      await assert.rejects(clientFile(hcp + good + bad), /Row 3/);
      const result = await clientFile(hcp + good + bad, true);
      assert.equal(result.createdCount, 1);
      assert.equal(result.skippedCount, 1);
      const [, issue] = parseTable(result.errorReportCsv, ',');
      assert.equal(issue[0], '3');
      assert.equal(issue[1], 'email');
      assert.match(issue[2], /email/i);
      assert.equal(JSON.parse(issue[3])[3], 'broken');
      assert.equal(
        (
          await admin.query("SELECT kind FROM clients WHERE tenant_id=$1 AND display_name='Evergreen Co'", [
            t
          ])
        ).rows[0].kind,
        'company'
      );
      assert.equal(
        (
          await admin.query(
            "SELECT count(*)::int n FROM field_notes WHERE tenant_id=$1 AND body='Gate at back'",
            [t]
          )
        ).rows[0].n,
        1
      );
      await clientFile(
        Buffer.from(
          'Customer Name,Street,City,Status\nJos\xe9 \x97 \x93Ren\xe9\x94,4 Main,Albany,lead',
          'latin1'
        )
      );
      assert.equal(
        (
          await admin.query('SELECT lifecycle FROM clients WHERE tenant_id=$1 AND display_name=$2', [
            t,
            'José — “René”'
          ])
        ).rows[0].lifecycle,
        'lead'
      );
    }
  );
  await suite.test('Tenant key-share permits foreign-key inserts during a transfer', async () => {
    const sessionId = (
      await admin.query('SELECT id FROM access_sessions WHERE tenant_id=$1 AND member_id=$2', [t, owner])
    ).rows[0].id;
    const locked = await db.connect(),
      concurrent = await admin.connect();
    try {
      await locked.query('BEGIN');
      await locked.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
      await requireCrmTransferAdmin(locked, { tenantId: t, memberId: owner, sessionId }, 'import');
      await concurrent.query('BEGIN');
      await concurrent.query("SET LOCAL lock_timeout='500ms'");
      await concurrent.query('SELECT id FROM tenants WHERE id=$1 FOR KEY SHARE', [t]);
      await concurrent.query(
        "INSERT INTO clients(tenant_id,display_name,kind) VALUES($1,'Live client','person')",
        [t]
      );
      await assert.rejects(concurrent.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE NOWAIT', [t]), {
        code: '55P03'
      });
    } finally {
      await concurrent.query('ROLLBACK');
      await locked.query('ROLLBACK');
      concurrent.release();
      locked.release();
    }
  });
  async function graphHttp(query: string, input: object) {
    return fetch(api.listeningOrigin + GRAPHQL_PATH, {
      method: 'POST', headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables: { input } })
    });
  }
  const clientMutation = 'mutation($input:ImportClientsInput!){importClients(input:$input){createdCount}}';
  await suite.test('10,000 clients with an archived row per page commit within 15 seconds', async ctx => {
    const csv = 'First Name,Email,Status\n' + Array.from({ length: 10000 }, (_, i) =>
      ['Archive test ' + i, 'archive' + i + '@example.test', i % 250 === 100 ? 'Archived' : 'Active'].join(',')
    ).join('\n');
    const start = performance.now();
    assert.equal((await clientFile(csv)).createdCount, 10000);
    const elapsed = performance.now() - start;
    ctx.diagnostic('10,000 clients in ' + Math.round(elapsed) + ' ms');
    assert.ok(elapsed < 15000, 'Import took ' + elapsed + ' ms');
    const { rows } = await admin.query("SELECT count(*)::int n FROM clients WHERE tenant_id=$1 AND display_name LIKE 'Archive test %' AND archived_at IS NOT NULL", [t]);
    assert.equal(rows[0].n, 40);
  });
  await suite.test('Mixed client rows preserve identity and CSV order across fast and merge paths', async () => {
    const id = randomUUID();
    const rows = Array.from({ length: 250 }, (_, i) => ['Mixed ' + i, 'mixed' + i + '@example.test', '']);
    rows[120][2] = id;
    rows[121][1] = rows[120][1];
    const result = await clientFile('displayName,email,clientId\n' + rows.map(r => r.join(',')).join('\n'));
    assert.equal(result.createdCount, 249);
    assert.equal((await admin.query('SELECT display_name FROM clients WHERE tenant_id=$1 AND id=$2', [t,id])).rows[0].display_name, 'Mixed 121');
  });
  await suite.test('Oversized raw files and GraphQL envelopes return HTTP 413', async () => {
    for (const bytes of [12_000_001, 13_500_001]) {
      const response = await graphHttp(clientMutation, { requestId: randomUUID(), format: 'csv', contentBase64: Buffer.alloc(bytes).toString('base64') });
      const body = await response.text();
      assert.equal(response.status, 413, body.slice(0, 500));
      assert.match(body, /Upload exceeds the maximum allowed file size/);
    }
  });
  await suite.test('25,000 realistic 16-column Jobber clients commit over HTTP', async (ctx) => {
    const csv = 'First Name,Last Name,Company Name,Email,Main Phone,Mobile Phone,Billing Street 1,Billing City,Billing State,Billing Zip,Property Street 1,Property City,Property State,Property Zip,Tags,Notes\n' +
      Array.from({ length: 25000 }, (_, i) => ['Bulk', i, 'Hudson Service Co', 'bulk' + i + '@example.test',
        5187000000 + i, 5188000000 + i, '24 North Main Street', 'Albany', 'NY', '12207',
        '18 Orchard Avenue', 'Troy', 'NY', '12180', 'HVAC', 'Annual maintenance. Use the side entrance by the driveway.'
      ].join(',')).join('\n');
    assert.ok(Buffer.byteLength(csv) >= 5_100_000);
    const start = Date.now();
    const response = await graphHttp(clientMutation, {requestId: randomUUID(), format: 'csv', contentBase64: Buffer.from(csv).toString('base64')});
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body, { data: { importClients: { createdCount: 25000 } } });
    ctx.diagnostic(Buffer.byteLength(csv) + ' bytes and 25,000 clients in ' + (Date.now() - start) + ' ms');
    const counts = await admin.query(
      `SELECT count(*)::int n FROM clients c JOIN contacts k ON(k.tenant_id,k.client_id)=(c.tenant_id,c.id)
      JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,k.id)
      JOIN properties p ON(p.tenant_id,p.client_id)=(c.tenant_id,c.id)
      JOIN client_tag_assignments a ON(a.tenant_id,a.client_id)=(c.tenant_id,c.id)
      WHERE c.tenant_id=$1 AND c.display_name LIKE 'Bulk %' AND m.kind='email' AND p.country_code='US'`,
      [t]
    );
    assert.equal(counts.rows[0].n, 25000);
  });
  await suite.test('25,000 Housecall Pro clients with notes commit over HTTP', async ctx => {
    const csv = 'first_name,last_name,email,mobile_number,street,city,state,zip,tags,notes\n' +
      Array.from({length: 25000}, (_, i) => ['HCP',i,'hcp' + i + '@example.test',5189000000+i,
        '22 Evergreen Street','Troy','NY','12180','Annual','Schedule maintenance in advance. Call the work phone before arrival.'
      ].join(',')).join('\n');
    assert.ok(Buffer.byteLength(csv) >= 3_200_000);
    const response = await graphHttp(clientMutation, {requestId:randomUUID(), format:'csv', contentBase64:Buffer.from(csv).toString('base64')});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {data:{importClients:{createdCount:25000}}});
    ctx.diagnostic(Buffer.byteLength(csv) + ' Housecall Pro bytes committed');
  });
  // Hold a record referenced only by the final row until the importer reaches it.
  // The second connection then probes the tenant while the full batch is still open.
  async function duringImport<T>(scope: 'jobs_import' | 'pricebook_import', hold: (db: PoolClient) => Promise<unknown>, run: () => Promise<T>) {
    const probe = await admin.connect();
    let pending: Promise<T> | undefined;
    try {
      await probe.query('BEGIN');
      await hold(probe);
      pending = run();
      const deadline = Date.now() + 120000;
      for (;;) {
        const blocked = await probe.query('SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))');
        if (blocked.rowCount) break;
        assert.ok(Date.now() < deadline, 'Import did not reach the final write');
        await Promise.race([pending.then(() => { throw Error('Import finished before the lock probe'); }),
          new Promise(resolve => setTimeout(resolve, 100))]);
      }
      const slot = await probe.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available', [t + '/' + scope]);
      assert.equal(slot.rows[0].available, false);
      await probe.query("SET LOCAL lock_timeout='500ms'");
      const start = performance.now();
      await probe.query('SELECT id FROM tenants WHERE id=$1 FOR KEY SHARE NOWAIT', [t]);
      await probe.query("INSERT INTO clients(tenant_id,display_name,kind) VALUES($1,'Concurrent client','person')", [t]);
      suite.diagnostic(scope + ' concurrent tenant key share and client insert in ' + Math.round(performance.now() - start) + ' ms');
    } finally {
      await probe.query('ROLLBACK');
      probe.release();
      if (pending) await pending;
    }
    return pending!;
  }
  await suite.test(
    'Pricebook imports currency, categories and products, upserts and reports failed rows',
    async () => {
      const run = (csv: string) =>
        command(
          'importCatalogCsv',
          'CatalogImportInput',
          { commandId: randomUUID(), csv },
          'count createdCount updatedCount skippedCount errorReportCsv'
        );
      const jobber = 'Name,SKU,Type,Unit Price,Unit Cost,Category,Taxable,Description\n';
      const first = await run(
        jobber +
          'Furnace,F-11,Product,"1,250.50",$75.00,HVAC,yes,Installed\nInspection,,Service,$75.00,0.00,Services,0,Annual'
      );
      assert.deepEqual([first.createdCount, first.updatedCount, first.skippedCount], [2, 0, 0]);
      const hcp = 'item_name,sku,item_type,price,cost,category,is_taxable,description\n';
      const second = await run(
        hcp +
          'New Furnace,f-11,material,"1,150.25",70,Heating,no,Updated\n inspection ,,service,80,0,Services,true,Tune-up\nInvalid,BAD,service,xx,0,Heat,true,Bad'
      );
      assert.deepEqual(
        [second.count, second.createdCount, second.updatedCount, second.skippedCount],
        [2, 0, 2, 1]
      );
      assert.match(second.errorReportCsv, /Invalid currency/);
      assert.deepEqual(
        (
          await admin.query(
            'SELECT i.kind,i.unit_price_minor price,i.unit_cost_minor cost,i.taxable,c.name category,i.description FROM catalog_items i JOIN catalog_categories c ON(c.tenant_id,c.id)=(i.tenant_id,i.category_id) WHERE i.tenant_id=$1 AND i.sku=$2',
            [t, 'F-11']
          )
        ).rows,
        [
          {
            kind: 'material',
            price: '115025',
            cost: '7000',
            taxable: false,
            category: 'Heating',
            description: 'Updated'
          }
        ]
      );
      const structured = await command(
        'importCatalogCsv',
        'CatalogImportInput',
        {
          commandId: randomUUID(),
          upsert: true,
          rows: [{ kind: 'product', name: 'Furnace', sku: 'F-11', unitPrice: '$51.01', taxable: false }]
        },
        'updatedCount'
      );
      assert.equal(structured.updatedCount, 1);
      for (const sku of ['F-11','f-11']) {
        await assert.rejects(command('importCatalogCsv', 'CatalogImportInput', {
          commandId: randomUUID(), rows: [{ kind:'service', sku, name:'Duplicate', unitPrice:'1' }]
        }, 'count'), /CONFLICT/);
      }
      await assert.rejects(command('savePricebookItem','SavePricebookItemInput', {
        commandId:randomUUID(), kind:'service', name:'Duplicate', sku:'f-11', currency:'USD', unitPriceMinor:'100'
      }, 'id'), /CONFLICT/);
      const items = await admin.query('SELECT sku FROM catalog_items WHERE tenant_id=$1 AND lower(sku)=$2', [t, 'f-11']);
      assert.deepEqual(items.rows, [{sku:'F-11'}]);
      const csv = 'Item Name,SKU,Price\n' + Array.from({length: 4999}, (_, i) => 'Service ' + i + ',,1.00').join('\n') +
        '\nFurnace,f-11,51.02';
      const bulk = await duringImport('pricebook_import', db => db.query('SELECT FROM catalog_items WHERE tenant_id=$1 AND sku=$2 FOR UPDATE', [t,'F-11']), () => run(csv));
      assert.deepEqual([bulk.count,bulk.createdCount,bulk.updatedCount], [5000,4999,1]);
    }
  );
  await suite.test('Completed Jobber and HCP jobs retain historic visits and line values', async () => {
    for (const csv of [
      'Job #,Title,Client Name,Property Street,Property City,Status,Start Date,Completed Date,Total,Line Items\n888,Old repair,Alder House,18 Orchard St,Albany,Closed,1/2/2005,1/3/2005,"1,250.50",Installed pump',
      'job_number,description,customer_name,address,work_status,scheduled_start,completed_at,total_amount\n889,Old service,Alder House,"18 Orchard St, Albany, NY 12201",completed,2005/01/02,2005-01-03T23:59:00Z,$75.00'
    ])
      assert.equal(
        (await command('importJobsCsv', 'JobCsvInput', { requestId: randomUUID(), csv }, 'id count')).count,
        1
      );
    const rows = (
      await admin.query(
        `SELECT j.status,(j.closed_at AT TIME ZONE 'America/New_York')::date::text AS day,s.state,l.unit_price_minor::text amount FROM jobs j JOIN job_lines l ON(l.tenant_id,l.job_id)=(j.tenant_id,j.id) JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE j.tenant_id=$1 ORDER BY j.job_number`,
        [t]
      )
    ).rows;
    assert.deepEqual(
      rows.map((r) => [r.status, r.day, r.state, Number(r.amount)]),
      [
        ['closed', '2005-01-03', 'completed', 125050],
        ['closed', '2005-01-03', 'completed', 7500]
      ]
    );
  });
  await suite.test(
    'Closed recurring history records a completed visit without scheduling future work',
    async () => {
      const csv =
        'title,kind,clientId,propertyId,status,completedOn\n' +
        ['Retired route', 'recurring', clientId, propertyId, 'closed', '2005-01-04'].join(',');
      assert.equal(
        (await command('importJobsCsv', 'JobCsvInput', { requestId: randomUUID(), csv }, 'count')).count,
        1
      );
      const history = await admin.query(
        `SELECT j.status,s.state,v.completed_at IS NOT NULL AS completed FROM jobs j
      JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id)
      JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
      WHERE j.tenant_id=$1 AND j.title='Retired route'`,
        [t]
      );
      assert.deepEqual(history.rows, [{ status: 'closed', state: 'completed', completed: true }]);
    }
  );
  await suite.test('Closing a job without a completion date records the import time', async () => {
    const csv = 'title,kind,clientId,propertyId,status\n' + ['Undated closure','one_off',clientId,propertyId,'closed'].join(',');
    const before = (await admin.query('SELECT clock_timestamp() stamp')).rows[0].stamp;
    assert.equal((await command('importJobsCsv','JobCsvInput',{requestId:randomUUID(), csv},'count')).count, 1);
    assert.equal((await admin.query("SELECT FROM jobs WHERE tenant_id=$1 AND title='Undated closure' AND closed_at BETWEEN $2 AND clock_timestamp()", [t,before])).rowCount, 1);
  });
  await suite.test('Invalid jobs all appear in the CSV report and the valid job rolls back', async () => {
    const csv = 'title,kind,clientId,propertyId,jobNumber\n' + [
      ['Rolled back','one_off',clientId,propertyId,'99881'], ['Duplicate','one_off',clientId,propertyId,'99881'],
      ['Bad kind','bad',clientId,propertyId,''], ['Bad id','one_off','invalid',propertyId,'']
    ].map(r => r.join(',')).join('\n');
    const response = await graphHttp('mutation($input:JobCsvInput!){importJobsCsv(input:$input){count}}', {requestId:randomUUID(),csv});
    const body = await response.json();
    const report = parseTable(body.errors[0].extensions.errorReportCsv, ',');
    assert.deepEqual(report.slice(1).map(r => r[0]), ['3','4','5']);
    assert.equal((await admin.query('SELECT FROM jobs WHERE tenant_id=$1 AND job_number=99881', [t])).rowCount, 0);
  });
  await suite.test('5,000 jobs permit concurrent tenant references after creating a client and property', async () => {
    const finalProperty = (await admin.query(
      "INSERT INTO properties(tenant_id,client_id,address_line,city,country_code) VALUES($1,$2,'Final Street','Troy','US') RETURNING id",
      [t,clientId])).rows[0].id;
    const csv =
      'title,kind,clientId,propertyId,clientName,addressLine,city\n' +
      'New property job,one_off,,,New import client,40 North St,Troy\n' +
      Array.from({ length: 4999 }, (_, i) => ['Bulk job ' + i, 'one_off', clientId, i === 4998 ? finalProperty : propertyId,'','',''].join(',')).join('\n');
    const result = await duringImport('jobs_import', db => db.query('SELECT FROM properties WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t,finalProperty]),
      () => command('importJobsCsv', 'JobCsvInput', {requestId:randomUUID(), csv}, 'count'));
    assert.equal(result.count, 5000);
  });
  await suite.test('Future and contradictory invoice payments report row errors and leave no postings', async () => {
    const header = 'Invoice #,Client Name,Issued Date,Status,Total,Amount Paid,Balance,Paid Date\n';
    for (const [fields,reason] of [
      ['Paid,100,100,0,1/5/2099', /Payment date cannot be in the future/],
      ['Paid,100,,40,', /contradicts remaining balance/], ['Paid,100,60,,', /contradicts remaining balance/],
      ['Unpaid,100,100,,', /contradicts payment amount/], ['Draft,100,,0,', /contradicts payment amount/],
      ['partially_paid,100,0,,', /partial payment/i], ['partial,100,100,,', /partial payment/i]
    ] as const) {
      const commandId = randomUUID();
      const response = await fetch(api.listeningOrigin + '/v1/invoice-imports/' + commandId + '/file', {
        method: 'POST', headers: { authorization: 'Bearer ' + access, 'content-type': 'text/csv' },
        body: header + 'INVALID-PAYMENT,Alder House,1/2/2015,' + fields
      });
      assert.equal(response.status, 400);
      const report = parseTable((await response.json()).errorReportCsv, ',');
      assert.equal(report[1][0], '2');
      assert.match(report[1][2], reason);
      assert.equal((await admin.query('SELECT FROM invoice_imports WHERE tenant_id=$1 AND id=$2', [t,commandId])).rowCount, 0);
    }
    assert.equal((await admin.query("SELECT FROM invoices WHERE tenant_id=$1 AND number='INVALID-PAYMENT'", [t])).rowCount, 0);
    assert.equal((await admin.query('SELECT FROM payment_allocations WHERE tenant_id=$1', [t])).rowCount, 0);
  });
  await suite.test('Explicit unpaid statuses reject payment evidence before any invoice writes', async () => {
    const counts = async () => (await admin.query(`SELECT
      (SELECT count(*) FROM invoice_imports WHERE tenant_id=$1) imports,
      (SELECT count(*) FROM invoices WHERE tenant_id=$1) invoices,
      (SELECT count(*) FROM payment_allocations WHERE tenant_id=$1) payments,
      (SELECT count(*) FROM journal_entries WHERE tenant_id=$1) journals,
      (SELECT count(*) FROM journal_lines WHERE tenant_id=$1) lines`, [t])).rows[0];
    const before = await counts();
    for (const [column, value, reason] of [
      ['Paid Date', '1/5/2015', 'Row status contradicts payment date.'],
      ['Amount Paid', '30', 'Row status contradicts payment amount.'],
      ['Balance', '70', 'Row status contradicts payment amount.']
    ]) {
      const statuses = ['Unpaid','Open','Issued','Draft','Overdue'];
      const body = 'Invoice #,Client Name,Issued Date,Total,Status,' + column + '\n' +
        statuses.map(status => ['BAD-' + status,'Alder House','1/2/2015','100',status,value].join(',')).join('\n');
      const res = await fetch(api.listeningOrigin + '/v1/invoice-imports/' + randomUUID() + '/file', {
        method:'POST', headers:{authorization:'Bearer ' + access,'content-type':'text/csv'}, body
      });
      assert.equal(res.status, 400);
      const errors = parseTable((await res.json()).errorReportCsv, ',').slice(1);
      assert.deepEqual(errors.map(row => row.slice(0,3)), statuses.map((_, i) => [String(i + 2), 'status', reason]));
      assert.deepEqual(await counts(), before);
    }
  });
  await suite.test(
    'Paid and partial invoices settle on historical dates with balanced posted journals',
    async () => {
      const jobber =
        'Invoice #,Client Name,Issued Date,Due Date,Status,Total,Balance,Paid Date,Line Item,Quantity,Unit Price,Taxable\nH-811,Alder House,1/2/2015,1/9/2015,Paid,$149.95,0,1/7/2015,Service,1,$149.95,No';
      const hcp =
        'invoice_number,customer_name,invoice_date,due_date,status,amount,paid_amount,paid_at,item_name,qty,unit_price\nH-812,Alder House,2015/01/02,2015/01/09,paid,"1,200.00",1200,2015-01-08T12:15:00Z,Valve,2,600\nH-813,Alder House,2015/01/02,2015/01/09,partially paid,100,35,1/8/2015,Service,1,100';
      for (const [csv, count] of [
        [jobber, 1],
        [hcp, 2]
      ] as const) {
        const key = randomUUID();
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await fetch(api.listeningOrigin + '/v1/invoice-imports/' + key + '/file', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + access, 'content-type': 'text/csv' },
            body: csv
          });
          assert.equal(res.status, 200, await res.clone().text());
          assert.equal((await res.json()).documentCount, count);
        }
      }
      const balances = (
        await admin.query(
          'SELECT i.number,i.state,i.currency,invoice_unallocated(i.tenant_id,i.id)::text balance,e.effective_on::text paid FROM invoices i JOIN payment_allocations p ON(p.tenant_id,p.invoice_id)=(i.tenant_id,i.id) JOIN journal_entries e ON(e.tenant_id,e.id)=(p.tenant_id,p.entry_id) WHERE i.tenant_id=$1 ORDER BY i.number',
          [t]
        )
      ).rows;
      assert.deepEqual(
        balances.map((r) => [r.state, r.currency, r.balance, r.paid]),
        [
          ['paid', 'USD', '0', '2015-01-07'],
          ['paid', 'USD', '0', '2015-01-08'],
          ['issued', 'USD', '6500', '2015-01-08']
        ]
      );
      const ledger = await admin.query(
        'SELECT entry_id FROM journal_lines WHERE tenant_id=$1 GROUP BY entry_id HAVING sum(debit_minor)<>sum(credit_minor)',
        [t]
      );
      assert.equal(ledger.rowCount, 0);
      assert.equal(
        (
          await admin.query(
            "SELECT sum(l.debit_minor-l.credit_minor)::text balance FROM journal_lines l JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=$1 AND a.control_role='accounts_receivable'",
            [t]
          )
        ).rows[0].balance,
        '6500'
      );
      const failed = await fetch(api.listeningOrigin + '/v1/invoice-imports/' + randomUUID() + '/file', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + access, 'content-type': 'text/csv' },
        body: jobber.replace('H-811', 'H-BAD').replace('$149.95', 'bad')
      });
      assert.equal(failed.status, 400);
      assert.match((await failed.json()).errorReportCsv, /rawRow/);
      const operationId = randomUUID(),
        url = api.listeningOrigin + '/v1/staff-operations/' + operationId;
      const badBytes = Buffer.from(
        jobber.replace('H-811', 'H-814').replace('Service', 'Caf\xe9').replace('$149.95', 'bad'),
        'latin1'
      );
      const accepted = await fetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + access, 'content-type': 'text/csv' },
        body: badBytes
      });
      assert.equal(accepted.status, 202);
      const deadline = Date.now() + 10000;
      for (;;) {
        const receipt = await (await fetch(url, { headers: { authorization: 'Bearer ' + access } })).json();
        if (receipt.state === 'failed') {
          const [, row] = parseTable(receipt.errorReportCsv, ',');
          assert.deepEqual(row.slice(0, 2), ['2', 'total']);
          assert.match(row[3], /Café/);
          break;
        }
        assert.ok(Date.now() < deadline, 'Waiting for the durable invoice error report');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  );
  await suite.test('An unpaid invoice with no payment keeps its full receivable', async () => {
    const response = await fetch(api.listeningOrigin + '/v1/invoice-imports/' + randomUUID() + '/file', {
      method:'POST', headers:{authorization:'Bearer ' + access,'content-type':'text/csv'},
      body:'Invoice #,Client Name,Issued Date,Total,Status\nUNPAID-100,Alder House,1/2/2015,100,Unpaid'
    });
    assert.equal(response.status, 200, await response.clone().text());
    const result = await admin.query(`SELECT state,invoice_unallocated(tenant_id,id)::text balance,
      (SELECT count(*)::int FROM payment_allocations p WHERE p.tenant_id=i.tenant_id AND p.invoice_id=i.id) payments
      FROM invoices i WHERE tenant_id=$1 AND number='UNPAID-100'`, [t]);
    assert.deepEqual(result.rows, [{state:'issued',balance:'10000',payments:0}]);
  });
  await suite.test('The tenant calendar determines whether the payment day has arrived', async () => {
    const day = (await admin.query("SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date::text AS day")).rows[0].day;
    const csv = 'Invoice #,Client Name,Issued Date,Status,Total,Paid Date\nLOCAL-DAY,Alder House,1/2/2015,Paid,100,' + day;
    for (const [timezone, status] of [['Etc/GMT+12',400],['Pacific/Kiritimati',200]] as const) {
      await admin.query('UPDATE tenants SET timezone=$2 WHERE id=$1', [t,timezone]);
      const response = await fetch(api.listeningOrigin + '/v1/invoice-imports/' + randomUUID() + '/file', {
        method:'POST', headers:{authorization:'Bearer ' + access,'content-type':'text/csv'}, body:csv
      });
      assert.equal(response.status, status);
      if (status === 400) assert.match((await response.json()).errorReportCsv, /Payment date cannot be in the future/);
      else assert.equal((await response.json()).documentCount, 1);
    }
  });
});

test('Household imports and re-imports with stale multi-tenant statistics', async ctx => {
  const seed = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  try {
    for (let i = 0; i < 5; i++) {
      const tenant = randomUUID();
      await seed.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Background','US','USD')", [tenant]);
      await seed.query(`WITH clients_added AS (
        INSERT INTO clients(tenant_id,display_name,kind)
        SELECT $1,'Background ' || n,'person' FROM generate_series(1,20000) n RETURNING id,display_name
      ), contacts_added AS (
        INSERT INTO contacts(tenant_id,client_id,display_name)
        SELECT $1,id,display_name FROM clients_added RETURNING id,display_name
      ), properties_added AS (
        INSERT INTO properties(tenant_id,client_id,address_line,city,country_code)
        SELECT $1,id,display_name,'Albany','US' FROM clients_added
      ) INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary)
        SELECT $1,id,'email',id || '@example.test',true FROM contacts_added
        UNION ALL SELECT $1,id,'phone','+1518' || lpad(split_part(display_name,' ',2),7,'0'),true FROM contacts_added`, [tenant]);
      await seed.query("INSERT INTO client_tags(tenant_id,label) SELECT $1,'Tag ' || n FROM generate_series(1,1000) n", [tenant]);
      await seed.query(`INSERT INTO custom_field_definitions(tenant_id,entity_kind,name,field_type)
        SELECT $1,'client','Field ' || n,'text' FROM generate_series(1,200) n`, [tenant]);
    }
    await seed.query('ANALYZE clients, contacts, contact_methods, properties, client_tags, custom_field_definitions');
  } finally {
    await seed.end();
  }

  const { command, admin, db, t, owner } = await salesFixture(ctx);
  const header = 'First Name,Email,Main Phone,Property Street 1,Property City,Tags\n';
  const records = Array.from({ length: 10000 }, (_, i) => {
    const household = i % 50 === 49 ? i - 1 : i;
    return ['Member ' + i, 'member' + i + '@example.test', 5187000000 + household, household + ' Oak St', 'Albany', 'Annual'].join(',');
  });
  async function run(rows: string[], mergedRows: number) {
    const input = { requestId: randomUUID(), format: 'csv', contentBase64: Buffer.from(header + rows.join('\n')).toString('base64') };
    const start = performance.now();
    const receipt = await command('importClients', 'ImportClientsInput', input, 'transferId clientCount createdCount updatedCount');
    const elapsed = performance.now() - start;
    ctx.diagnostic(rows.length + ' household rows committed in ' + elapsed.toFixed(1) + ' ms');
    assert.ok(elapsed < 15000, rows.length + ' rows took ' + elapsed + ' ms');
    const audit = await admin.query(`SELECT count(*)::int n,
      (count(*) FILTER (WHERE committed_revision>1))::int merged FROM data_transfer_rows
      WHERE tenant_id=$1 AND transfer_id=$2`, [t,receipt.transferId]);
    assert.deepEqual(audit.rows[0], {n:rows.length, merged:mergedRows});
    return [receipt.clientCount, receipt.createdCount, receipt.updatedCount];
  }
  assert.deepEqual(await run(records, 200), [9800, 9800, 0]);
  assert.deepEqual(await run(records.slice(0, 2000), 2000), [1960, 0, 1960]);
  const counts = await admin.query(`SELECT
    (SELECT count(*)::int FROM clients WHERE tenant_id=$1) clients,
    (SELECT count(*)::int FROM contacts WHERE tenant_id=$1) contacts,
    (SELECT count(*)::int FROM contact_methods WHERE tenant_id=$1) methods,
    (SELECT count(*)::int FROM properties WHERE tenant_id=$1) properties,
    (SELECT count(*)::int FROM client_tag_assignments WHERE tenant_id=$1) assignments`, [t]);
  // The sales fixture contributes one client, two contacts/emails and one property.
  assert.deepEqual(counts.rows[0], {clients:9801, contacts:9802, methods:19802, properties:9801, assignments:9800});

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE fsm_app_runtime');
    await client.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
    const session = await admin.query('SELECT id FROM access_sessions WHERE tenant_id=$1 AND member_id=$2', [t,owner]);
    const row = await admin.query("SELECT id FROM clients WHERE tenant_id=$1 AND display_name='Member 0'", [t]);
    const content = csvFile([{clientId:row.rows[0].id, displayName:'Member 0', email:'member0@example.test',
      phone:'5187000000', addressLine:'0 Oak St',city:'Albany',tags:'Annual',openingBalanceMinor:'100',
      customFields:JSON.stringify([{name:'Gate',type:'text',value:'North'}])}]).toString('base64');
    const actor = {tenantId:t, memberId:owner, sessionId:session.rows[0].id};
    await importClients(client, actor, {requestId:randomUUID(), format:'csv', contentBase64:content});
    // Explain the actual statements issued for a merge, including their RLS predicates.
    const indexes = new Set<string>();
    let mergeHits = 0;
    const probe = new Proxy(client, { get(target, key) {
      if (key !== 'query') return Reflect.get(target, key);
      return async (sql: string, args?: unknown[]) => {
        const read = /^\s*SELECT/.test(sql) && /FROM (contact_methods|contacts ct|properties|clients WHERE|custom_field_definitions|journal_lines)/.test(sql);
        const tag = sql.includes('FROM client_tags WHERE');
        if (read || tag) {
          if (tag) await target.query('SAVEPOINT explain_tag');
          const { rows } = await target.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, args);
          if (tag) {
            await target.query('ROLLBACK TO SAVEPOINT explain_tag');
            await target.query('RELEASE SAVEPOINT explain_tag');
          }
          const plan = rows[0]['QUERY PLAN'][0].Plan;
          const names = [...JSON.stringify(plan).matchAll(/"Index Name":"([^"]+)"/g)].map(m => m[1]);
          names.forEach(name => indexes.add(name));
          ctx.diagnostic(names.join(', ') + ' used ' + plan['Shared Hit Blocks'] + ' shared hits, ' + plan['Shared Read Blocks'] + ' reads');
          assert.ok(plan['Shared Hit Blocks'] + plan['Shared Read Blocks'] < 50, names.join(', '));
          if (/FROM (contact_methods|contacts ct)/.test(sql)) mergeHits += plan['Shared Hit Blocks'];
        }
        return target.query(sql, args);
      };
    } });
    await importClients(probe, actor, {
      requestId:randomUUID(), format:'csv', contentBase64:content
    });
    for (const index of ['contact_methods_lookup','contacts_pkey','clients_pkey']) assert.ok(indexes.has(index), index);
    ctx.diagnostic('Method directory and contact/client resolution combined: ' + mergeHits + ' shared buffer hits');
    assert.ok(mergeHits < 50);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
