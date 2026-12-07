import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import { requireHubOrigin } from '../../packages/domains/src/hub-origin.ts';
import { hubLink } from '../../packages/domains/src/customer-plan-notices.ts';
import { invoiceHubLink } from '../../packages/domains/src/invoice-notices.ts';
import { customerInvoiceLinks } from '../../packages/domains/src/invoice-pdf-content.ts';

const source = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('Opus final review follow-up fixes', async (suite) => {
  const { admin, t, owner, client, property, command } = await salesFixture(suite);
  const sql = (q: string, args: unknown[] = []) => admin.query(q, [t, ...args]);

  await suite.test(
    'N1 balanceDays decrements remaining capacity per moved visit, respects existing loads and split windows',
    async () => {
      const jobId = uuid();
      await sql(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,10,'one_off','Route cap','active','USD')",
        [jobId, client, property],
      );
      await sql(
        "UPDATE properties SET location=ST_SetSRID(ST_MakePoint(-73.0,44.0),4326) WHERE tenant_id=$1 AND id=$2",
        [property],
      );
      // Monday 2027-02-01 (weekday 1): full 8h day. Tuesday 2027-02-02 (weekday 2): 90m window only.
      await sql(
        "INSERT INTO dispatch_worker_hours(tenant_id,member_id,weekday,local_start,local_end,timezone) VALUES($1,$2,1,'09:00','17:00','America/New_York'),($1,$2,2,'09:00','10:30','America/New_York')",
        [owner],
      );
      const createVisit = async (day: string, minutes: number, idx: number) => {
        const itemId = uuid(),
          visitId = uuid(),
          prop = uuid();
        await sql(
          "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code,location) VALUES($1,$2,$3,$4,'Burlington','US',ST_SetSRID(ST_MakePoint($5,44.0),4326))",
          [prop, client, 'Stop ' + idx, -73 + idx * 0.05],
        );
        await sql(
          "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,tzid,duration_minutes,state) VALUES($1,$2,'visit',$3,$4,$5,'America/New_York',$6,'open')",
          [itemId, 'Visit ' + idx, prop, day, minutes],
        );
        await sql(
          'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,$5)',
          [visitId, jobId, itemId, idx],
        );
        await sql(
          'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
          [itemId, owner],
        );
        return { itemId, visitId };
      };

      const day1 = '2027-02-01',
        day2 = '2027-02-02';
      const visits = [];
      for (let i = 0; i < 4; i++) visits.push(await createVisit(day1, 60, i + 1));

      const optimize = () =>
        command(
          'optimizeAnytimeRoutes',
          'DispatchOptimizeInput',
          {
            commandId: uuid(),
            memberId: owner,
            fromDay: day1,
            days: 2,
            rebalanceDays: true,
          },
          'day stops{visitId}',
        ) as Promise<{ day: string; stops: { visitId: string }[] }[]>;

      // Without decrementing capacity, 2 of the 4 60m visits (120m) would have been moved into the 90m Tuesday shift.
      const first = await optimize();
      const byDay = (routes: { day: string; stops: { visitId: string }[] }[]) =>
        Object.fromEntries(routes.map((r) => [r.day, r.stops.length]));
      assert.deepEqual(byDay(first), { [day1]: 3, [day2]: 1 });

      // Now widen Tuesday to 09:00-13:00 with a fixed 10:30-11:30 appointment (leaving two 90m windows: [90, 90]).
      // Tuesday already holds 1x 60m anytime visit (leaving [30, 90]). Add one more 60m visit on Monday (total 4 on Monday, 1 on Tuesday).
      // Only ONE more 60m visit fits on Tuesday (consuming the second 90m window -> [30, 30]); a 3rd 60m visit must NOT be squeezed into [30, 30].
      await sql(
        "UPDATE dispatch_worker_hours SET local_end='13:00' WHERE tenant_id=$1 AND member_id=$2 AND weekday=2",
        [owner],
      );
      const blocker = uuid();
      await sql(
        `INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,starts_at,ends_at,tzid,duration_minutes,state)
         VALUES($1,$2,'event','Fixed block','2027-02-02','2027-02-02 10:30 America/New_York','2027-02-02 11:30 America/New_York','America/New_York',60,'open')`,
        [blocker],
      );
      await sql('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)', [
        blocker,
        owner,
      ]);
      await createVisit(day1, 60, 5);
      await createVisit(day1, 60, 6);
      // Monday now has 5x 60m, Tuesday has 1x 60m and two 90m free windows.
      const second = await optimize();
      assert.deepEqual(byDay(second), { [day1]: 4, [day2]: 2 });
    },
  );

  await suite.test(
    'N2 multi-invoice job does not re-earn voided job_completed commission until all live invoices are paid',
    async () => {
      const commissionJob = uuid(),
        rule = uuid(),
        invA = uuid(),
        invB = uuid(),
        invC = uuid(),
        invD = uuid();
      await sql(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,11,'one_off','Multi-bill install','active','USD')",
        [commissionJob, client, property],
      );
      await sql('INSERT INTO job_team_members(tenant_id,job_id,member_id) VALUES($1,$2,$3)', [
        commissionJob,
        owner,
      ]);
      await sql(
        "INSERT INTO commission_rules(tenant_id,id,name,trigger_event,mode,flat_amount_minor) VALUES($1,$2,'Multi-bill completion','job_completed','flat',250)",
        [rule],
      );
      await sql("UPDATE jobs SET status='requires_invoicing' WHERE tenant_id=$1 AND id=$2", [commissionJob]);

      const activeCount = async () =>
        (
          await sql("SELECT FROM commission_entries WHERE tenant_id=$1 AND rule_id=$2 AND status<>'void'", [
            rule,
          ])
        ).rowCount;
      assert.equal(await activeCount(), 1);

      // Invoice A (via invoice_sources) and Invoice B (via invoice_lines) both bill commissionJob.
      await sql(
        "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,issued_on) VALUES($1,$2,'MB-A',$3,'paid','USD',current_date),($1,$4,'MB-B',$3,'draft','USD',current_date)",
        [invA, client, invB],
      );
      await sql(
        "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'mb-a')",
        [invA, commissionJob],
      );
      await sql(
        "INSERT INTO invoice_lines(tenant_id,invoice_id,job_id,sequence,description,quantity,unit_price_minor,taxable,net_minor) VALUES($1,$2,$3,1,'Milestone 2',1,500,false,500)",
        [invB, commissionJob],
      );

      // Reopen Invoice A -> voids the job_completed commission.
      await sql("UPDATE invoices SET state='issued' WHERE tenant_id=$1 AND id=$2", [invA]);
      assert.equal(await activeCount(), 0);

      // Paying Invoice B while Invoice A is still 'issued' must NOT re-earn job_completed commission early.
      await sql("UPDATE invoices SET state='paid' WHERE tenant_id=$1 AND id=$2", [invB]);
      assert.equal(await activeCount(), 0);

      // Moving Invoice A to 'written_off' and paying another invoice C still must NOT re-earn commission.
      await sql("UPDATE invoices SET state='written_off' WHERE tenant_id=$1 AND id=$2", [invA]);
      await sql(
        "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,issued_on) VALUES($1,$2,'MB-C',$3,'draft','USD',current_date)",
        [invC, client],
      );
      await sql(
        "INSERT INTO invoice_lines(tenant_id,invoice_id,job_id,sequence,description,quantity,unit_price_minor,taxable,net_minor) VALUES($1,$2,$3,1,'Milestone 3',1,200,false,200)",
        [invC, commissionJob],
      );
      await sql("UPDATE invoices SET state='paid' WHERE tenant_id=$1 AND id=$2", [invC]);
      assert.equal(await activeCount(), 0);

      // Once Invoice A is also paid, all live invoices for commissionJob are paid -> commission re-earns cleanly.
      await sql("UPDATE invoices SET state='paid' WHERE tenant_id=$1 AND id=$2", [invA]);
      assert.equal(await activeCount(), 1);

      // Reopen Invoice B -> void again; voiding B (superseded) and paying replacement Invoice D re-earns cleanly.
      await sql("UPDATE invoices SET state='issued' WHERE tenant_id=$1 AND id=$2", [invB]);
      assert.equal(await activeCount(), 0);
      await sql("UPDATE invoices SET state='void' WHERE tenant_id=$1 AND id=$2", [invB]);
      await sql(
        "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,issued_on) VALUES($1,$2,'MB-D',$3,'draft','USD',current_date)",
        [invD, client],
      );
      await sql(
        "INSERT INTO invoice_sources(tenant_id,invoice_id,job_id,tax_fingerprint) VALUES($1,$2,$3,'mb-d')",
        [invD, commissionJob],
      );
      await sql("UPDATE invoices SET state='paid' WHERE tenant_id=$1 AND id=$2", [invD]);
      assert.equal(await activeCount(), 1);
    },
  );

  await suite.test(
    'N3 customer-facing Hub links fail closed in production when FSM_HUB_ORIGIN is unset or insecure',
    async () => {
      const invId = uuid(),
        assetId = uuid(),
        mediaId = uuid(),
        pubId = uuid();
      await sql(
        "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,issued_on) VALUES($1,$2,'HUB-1',$3,'issued','USD',current_date)",
        [invId, client],
      );
      await sql(
        "INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,'inv/hub-1.pdf',10,'application/pdf','warranty.pdf',decode(repeat('aa',32),'hex'),'ready')",
        [assetId, owner],
      );
      await sql(
        "INSERT INTO invoice_media(tenant_id,id,invoice_id,asset_id,display_order,caption,purpose) VALUES($1,$2,$3,$4,1,'Warranty PDF','published_attachment')",
        [mediaId, invId, assetId],
      );
      await sql(
        "INSERT INTO invoice_publications(tenant_id,id,invoice_id,media_id,asset_id,published_by,filename,mime_type,byte_length,digest) VALUES($1,$2,$3,$4,$5,$6,'warranty.pdf','application/pdf',10,decode(repeat('aa',32),'hex'))",
        [pubId, invId, mediaId, assetId, owner],
      );

      // Production with unset origin must throw everywhere.
      await withEnv(
        {
          NODE_ENV: 'production',
          FSM_HUB_ORIGIN: undefined,
          FSM_PORTAL_ORIGIN: undefined,
        },
        async () => {
          assert.throws(() => requireHubOrigin(), /FSM_HUB_ORIGIN|HTTPS/i);
          assert.throws(() => hubLink(t, 'memberships'), /FSM_HUB_ORIGIN|HTTPS/i);
          assert.throws(() => invoiceHubLink(invId, t), /secure Hub origin/i);
          const db = await admin.connect();
          try {
            await assert.rejects(() => customerInvoiceLinks(db, t, invId), /verified Client Hub origin/i);
          } finally {
            db.release();
          }
        },
      );

      // Production with insecure http://localhost:3102 must also throw.
      await withEnv(
        {
          NODE_ENV: 'production',
          FSM_HUB_ORIGIN: 'http://localhost:3102',
          FSM_PORTAL_ORIGIN: undefined,
        },
        async () => {
          assert.throws(() => hubLink(t, 'change-order-1'), /FSM_HUB_ORIGIN|HTTPS/i);
          assert.throws(() => invoiceHubLink(invId, t), /secure Hub origin/i);
          const db = await admin.connect();
          try {
            await assert.rejects(() => customerInvoiceLinks(db, t, invId), /verified Client Hub origin/i);
          } finally {
            db.release();
          }
        },
      );

      // Production mail mode fails closed even outside NODE_ENV=production.
      await withEnv(
        {
          NODE_ENV: 'test',
          FSM_HUB_MAIL_MODE: 'production',
          FSM_HUB_ORIGIN: undefined,
          FSM_PORTAL_ORIGIN: undefined,
        },
        () => {
          assert.throws(() => hubLink(t, 'memberships'), /FSM_HUB_ORIGIN|HTTPS/i);
          assert.throws(() => invoiceHubLink(invId, t), /secure Hub origin/i);
        },
      );

      // Production with valid HTTPS origin succeeds and preserves clean origin.
      await withEnv(
        {
          NODE_ENV: 'production',
          FSM_HUB_ORIGIN: 'https://hub.example.test',
          FSM_PORTAL_ORIGIN: undefined,
        },
        async () => {
          assert.equal(hubLink(t, 'memberships'), `https://hub.example.test/?tenant=${t}#memberships`);
          assert.equal(
            invoiceHubLink(invId, t),
            `https://hub.example.test/?tenant=${t}&kind=invoice&document=${invId}`,
          );
          const db = await admin.connect();
          try {
            const links = await customerInvoiceLinks(db, t, invId);
            assert.equal(links.length, 1);
            assert.equal(
              links[0].href,
              `https://hub.example.test/invoice/${invId}/file/${pubId}?tenant=${t}`,
            );
          } finally {
            db.release();
          }
        },
      );

      // Every customer-facing link builder delegates to requireHubOrigin with no raw localhost:3102 fallback.
      for (const path of [
        'packages/domains/src/customer-plan-notices.ts',
        'packages/domains/src/invoice-notices.ts',
        'packages/domains/src/invoice-pdf-content.ts',
        'packages/domains/src/client-hub-mail.ts',
        'packages/domains/src/recurring-billing.ts',
        'packages/domains/src/service-notices.ts',
        'packages/domains/src/invoice-checkout.ts',
        'packages/domains/src/saved-invoice.ts',
        'services/worker/src/quote-delivery.ts',
        'services/worker/src/automations.ts',
      ]) {
        const text = source(path);
        assert.match(text, /requireHubOrigin/, path + ' must use requireHubOrigin');
        assert.doesNotMatch(text, /3102/, path + ' must not hardcode a localhost:3102 fallback');
      }
    },
  );
});
