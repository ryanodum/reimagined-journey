import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { salesFixture } from './fixtures/sales-lifecycle.ts';
import { processReplenishment } from '../../services/worker/src/replenishment.ts';
import { processMemberships } from '../../services/worker/src/memberships.ts';
import { draftScheduledReplenishment } from '../../packages/domains/src/replenishment.ts';
import { recurringTransaction } from '../../packages/domains/src/recurring-transaction.ts';
import { drainQuoteDelivery } from '../../services/worker/src/quote-delivery.ts';

test('Fix Pack 2 customer and office workflows', async (suite) => {
  const {
    admin,
    worker,
    api,
    t,
    owner,
    client,
    property,
    contact,
    gateway,
    access,
    hub,
    today,
    rest,
    graph,
    command,
    wallet,
  } = await salesFixture(suite);
  const sql = (statement: string, args: unknown[] = []) => admin.query(statement, [t, ...args]);
  const job = id(),
    item = id(),
    service = id();
  await sql(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,1,'one_off','Repair','active','USD')",
    [job, client, property],
  );
  await sql(
    "INSERT INTO catalog_items(tenant_id,id,name,kind,sku,currency,unit_price_minor,unit_cost_minor,taxable) VALUES($1,$2,'Valve','material','V-2','USD',700,200,false)",
    [item],
  );
  const offer = async (code: string, feeMinor = '0') =>
    (
      await command(
        'createMembershipOffer',
        'MembershipOfferInput',
        {
          requestId: id(),
          code,
          name: code,
          renewalPeriod: '1 month',
          benefitPeriod: '1 year',
          currency: 'USD',
          feeMinor,
        },
        'id',
      )
    ).id;
  const renew = () =>
    recurringTransaction(worker, t, (db) => db.query('SELECT fsm.process_membership_renewals()'));
  const manage = (action: string, fields: object) =>
    rest('/hub/memberships/manage', { requestId: id(), action, ...fields }, hub);
  await suite.test(
    'Annual allowance survives monthly billing, resets on the anniversary, and the worker sends the reminder',
    async () => {
      const tune = id();
      await sql(
        "INSERT INTO catalog_items(tenant_id,id,name,kind,currency,unit_cost_minor,unit_price_minor) VALUES($1,$2,'Tune-up','service','USD',0,0)",
        [tune],
      );
      await sql(
        'INSERT INTO services(tenant_id,id,catalog_item_id,slot,duration_minutes) VALUES($1,$2,$3,1,30)',
        [service, tune],
      );
      const plan = await offer('Tune-ups');
      const benefit = await command(
        'upsertMembershipBenefit',
        'MembershipBenefitInput',
        { offerId: plan, serviceId: service, includedQuantity: '2' },
        'id',
      );
      const start = (await admin.query("SELECT ($1::date-interval '13 months')::date::text AS day", [today]))
        .rows[0].day;
      const m = await command(
        'enrollClientMembership',
        'EnrollMembershipInput',
        { requestId: id(), clientId: client, offerId: plan, startsOn: start },
        'id',
      );
      for (let n = 0; n < 13; n++) await renew();
      await processMemberships(worker, t);
      assert.equal(
        (
          await sql(
            'SELECT count(*)::int n FROM membership_renewal_events WHERE tenant_id=$1 AND membership_id=$2',
            [m.id],
          )
        ).rows[0].n,
        13,
      );
      const reminder = (
        await sql(
          'SELECT status,sent_at FROM membership_benefit_reminders WHERE tenant_id=$1 AND membership_id=$2',
          [m.id],
        )
      ).rows[0];
      assert.equal(reminder.status, 'sent');
      assert.ok(reminder.sent_at);
      let slot = 0;
      async function redeem(monthsAfterStart: number) {
        const visit = id(),
          schedule = id();
        await sql(
          "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,duration_minutes,tzid,state) VALUES($1,$2,'visit','Tune-up',$3,30,'UTC','completed')",
          [schedule, property],
        );
        await sql(
          `INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot,completed_by,completed_at)
        VALUES($1,$2,$3,$4,$5,$6,(($7::date+make_interval(months=>$8)+interval '12 hours') AT TIME ZONE 'America/New_York'))`,
          [visit, job, schedule, ++slot, owner, start, monthsAfterStart],
        );
        return command(
          'redeemMembershipBenefit',
          'RedeemMembershipBenefitInput',
          { visitId: visit, benefitId: benefit.id },
          'id',
        );
      }
      await redeem(0);
      await redeem(5);
      await assert.rejects(redeem(11), /included visits/);
      await redeem(12);
      assert.equal(
        (await rest('/hub/memberships', undefined, hub)).find((v: { id: string }) => v.id === m.id)
          .benefits[0].remainingQuantity,
        '1',
      );
    },
  );
  await suite.test(
    'Hub enrollment, dunning, card replacement, renewal preferences, office recovery queue and expiry',
    async () => {
      const plan = await offer('Home care', '1200'),
        card = await wallet('visa');
      const m = await manage('enroll', { offerId: plan, paymentMethodId: card, autoRenew: true });
      await sql(
        "INSERT INTO invoice_sim_outcomes(tenant_id,gateway_id,client_id,outcome) VALUES($1,$2,$3,'decline')",
        [gateway, client],
      );
      await processMemberships(worker, t);
      const overview = (
        await graph(
          '{membershipWorkspaceOverview(state:"past_due"){offers{id} enrollments{id} pastDue{id} mrrMinor arrMinor}}',
        )
      ).membershipWorkspaceOverview;
      assert.ok(overview.offers.some((p: { id: string }) => p.id === plan));
      assert.deepEqual(overview.enrollments, [{ id: m.id }]);
      assert.deepEqual(overview.pastDue, [{ id: m.id }]);
      await sql("UPDATE invoice_sim_outcomes SET outcome='approve' WHERE tenant_id=$1");
      const replacement = await wallet('visa');
      await manage('retry', { membershipId: m.id, paymentMethodId: replacement });
      await processMemberships(worker, t);
      assert.deepEqual(
        (
          await sql('SELECT state,payment_method_id FROM service_memberships WHERE tenant_id=$1 AND id=$2', [
            m.id,
          ])
        ).rows[0],
        { state: 'active', payment_method_id: replacement },
      );
      const metrics = (await graph('{membershipWorkspaceOverview{mrrMinor arrMinor}}'))
        .membershipWorkspaceOverview;
      assert.deepEqual(metrics, { mrrMinor: '1200', arrMinor: '14400' });
      await sql(
        `INSERT INTO automation_definitions(tenant_id,name,version,stable_key,trigger_object,trigger_event,delay_days,enabled,configured_by)
      VALUES($1,'Expired membership',1,$2,'membership','expired',0,true,$3)`,
        [id(), owner],
      );
      await manage('renew', { membershipId: m.id, autoRenew: false });
      await sql(
        "UPDATE service_memberships SET starts_on=($3::date-interval '1 month')::date,renews_on=$3 WHERE tenant_id=$1 AND id=$2",
        [m.id, today],
      );
      await processMemberships(worker, t);
      assert.equal(
        (await sql('SELECT state FROM service_memberships WHERE tenant_id=$1 AND id=$2', [m.id])).rows[0]
          .state,
        'expired',
      );
      assert.equal(
        (
          await sql(
            "SELECT FROM automation_events WHERE tenant_id=$1 AND document_id=$2 AND object_kind='membership' AND event_name='expired'",
            [m.id],
          )
        ).rowCount,
        1,
      );
      for (const subject of [
        'Membership enrollment confirmed',
        'Your membership has renewed',
        'Update your membership payment method',
        'Your included service is due',
      ]) {
        assert.ok(
          (await sql('SELECT FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND subject=$2', [subject]))
            .rowCount,
          subject,
        );
      }
      await sql(
        `UPDATE contacts SET communication_preferences='{"emailAllowed":false,"smsAllowed":true}' WHERE tenant_id=$1`,
      );
      await sql(
        "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'phone','+16175550123',true)",
        [contact],
      );
      const next = await manage('enroll', { offerId: plan, paymentMethodId: replacement, autoRenew: false });
      await processMemberships(worker, t);
      assert.equal(
        (await sql("SELECT FROM transactional_sms_mailbox WHERE tenant_id=$1 AND recipient='+16175550123'"))
          .rowCount,
        1,
      );
      await sql("UPDATE contacts SET communication_preferences='{}' WHERE tenant_id=$1");
      await manage('cancel', { membershipId: next.id });
      assert.equal(
        (await sql('SELECT state FROM service_memberships WHERE tenant_id=$1 AND id=$2', [next.id])).rows[0]
          .state,
        'canceled',
      );
    },
  );
  await suite.test(
    'Billed truck material reaches profit and invoice once. PO dispatch includes PDF and replenishment drafts once',
    async () => {
      const location = async (kind: string, name = kind) =>
        (
          await command(
            'saveInventoryLocation',
            'InventoryLocationInput',
            { commandId: id(), kind, name },
            'id',
          )
        ).id;
      const warehouse = await location('warehouse'),
        truck = await location('truck');
      await command(
        'configureStockLevel',
        'InventoryLevelInput',
        {
          commandId: id(),
          locationId: truck,
          catalogItemId: item,
          initialQuantity: '6',
          reorderPoint: '3',
          reorderQuantity: '8',
        },
        'id',
      );
      const deduction = {
        commandId: id(),
        locationId: truck,
        catalogItemId: item,
        quantity: '3',
        jobId: job,
        billToJob: true,
      };
      for (let n = 0; n < 2; n++) await command('deductJobMaterial', 'JobMaterialInput', deduction, 'id');
      const lines = await sql(
        `SELECT j.catalog_item_id,j.quantity,j.unit_price_minor,j.unit_cost_minor,j.tax_code FROM job_lines j
      JOIN inventory_movements m ON(m.tenant_id,m.id)=(j.tenant_id,j.inventory_movement_id) WHERE j.tenant_id=$1 AND j.job_id=$2`,
        [job],
      );
      assert.equal(lines.rowCount, 1);
      assert.equal(Number(lines.rows[0].quantity), 3);
      assert.equal(lines.rows[0].tax_code, 'exempt');
      const margin = (
        await graph(
          'query($j:ID!,$d:String!){workforceJobMargin(jobId:$j,asOf:$d){materialMinor revenueMinor}}',
          { j: job, d: today },
        )
      ).workforceJobMargin;
      assert.deepEqual(margin, { materialMinor: '600', revenueMinor: '2100' });
      const invoice = (
        await graph('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {
          i: {
            commandId: id(),
            jobId: job,
            clientId: client,
            currency: 'USD',
            issuedOn: today,
            dueOn: today,
          },
        })
      ).issueFinancialInvoice;
      assert.equal(invoice.totalMinor, '2100');

      const recurringJob = id(),
        visits = [id(), id()];
      await sql(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,2,'recurring','Maintenance visits','active','USD')",
        [recurringJob, client, property],
      );
      for (const visit of visits) {
        const schedule = id();
        await sql(
          "INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,duration_minutes,tzid,state) VALUES($1,$2,'visit','Maintenance',$3,30,'UTC','open')",
          [schedule, property],
        );
        await sql('INSERT INTO visits(tenant_id,id,job_id,schedule_item_id) VALUES($1,$2,$3,$4)', [
          visit,
          recurringJob,
          schedule,
        ]);
      }
      await command(
        'deductJobMaterial',
        'JobMaterialInput',
        {
          commandId: id(),
          locationId: truck,
          catalogItemId: item,
          quantity: '1',
          jobId: recurringJob,
          visitId: visits[1],
        },
        'id',
      );
      for (const visitId of visits) {
        await command(
          'completeJobVisit',
          'CompleteJobVisitInput',
          { requestId: id(), visitId, expectedVersion: 1 },
          'visitId',
        );
      }
      const earnings = (
        await sql(
          'SELECT visit_id,revenue_minor,line_cost_minor FROM job_visit_earnings WHERE tenant_id=$1 AND job_id=$2',
          [recurringJob],
        )
      ).rows;
      assert.deepEqual(
        earnings.find((e) => e.visit_id === visits[0]),
        { visit_id: visits[0], revenue_minor: '0', line_cost_minor: '0' },
      );
      assert.deepEqual(
        earnings.find((e) => e.visit_id === visits[1]),
        { visit_id: visits[1], revenue_minor: '700', line_cost_minor: '200' },
      );
      await processReplenishment(worker, t);
      await location('warehouse', 'Second warehouse');
      await recurringTransaction(worker, t, (db) => draftScheduledReplenishment(db, t));
      assert.equal(
        (await sql("SELECT count(*)::int n FROM replenishment_runs WHERE tenant_id=$1 AND status='draft'"))
          .rows[0].n,
        1,
      );
      const vendor = await command(
        'saveVendor',
        'InventoryVendorInput',
        { commandId: id(), name: 'Supply Co', email: 'vendor@example.test' },
        'id',
      );
      const po = await command(
        'createInternalPurchaseOrder',
        'InternalOrderInput',
        {
          commandId: id(),
          vendorId: vendor.id,
          destinationLocationId: warehouse,
          lines: [{ catalogItemId: item, quantity: '8', unitCostMinor: '200' }],
        },
        'id',
      );
      const send = { commandId: id(), orderId: po.id };
      for (let n = 0; n < 2; n++)
        await command('sendInternalPurchaseOrder', 'InternalOrderAction', send, 'id');
      const mail = (
        await sql(
          'SELECT p.sent_at,m.recipient,m.attachments FROM purchase_orders p JOIN fsm_hub_mail.local_mailbox m ON(m.tenant_id,m.id)=(p.tenant_id,p.delivery_ref) WHERE p.tenant_id=$1 AND p.id=$2',
          [po.id],
        )
      ).rows[0];
      assert.ok(mail.sent_at);
      assert.equal(mail.recipient, 'vendor@example.test');
      assert.equal(Buffer.from(mail.attachments[0].content, 'base64').subarray(0, 4).toString(), '%PDF');
      const download = await api.inject({
        url: '/v1/purchase-orders/' + po.id + '/pdf',
        headers: { authorization: 'Bearer ' + access },
      });
      assert.equal(download.statusCode, 200);
      assert.equal(download.body.slice(0, 4), '%PDF');
    },
  );
  await suite.test(
    'Quote expiry, extension and signed PDF images. Change order delivery, direct link and both PDFs',
    async () => {
      const photo = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
      const upload = await api.inject({
        url: '/v1/pricebook/photos/upload',
        method: 'POST',
        headers: { authorization: 'Bearer ' + access, 'content-type': 'image/jpeg' },
        payload: photo,
      });
      assert.equal(upload.statusCode, 201, upload.body);
      const image = upload.json().assetId;
      const part = await command(
        'savePricebookItem',
        'SavePricebookItemInput',
        {
          imageAssetId: image,
          commandId: id(),
          kind: 'material',
          name: 'Photographed part',
          currency: 'USD',
          unitCostMinor: '10',
          unitPriceMinor: '100',
        },
        'id imageAssetId',
      );
      const q = await command(
        'createQuote',
        'CreateQuoteInput',
        {
          requestId: id(),
          clientId: client,
          propertyId: property,
          expiresOn: '2001-01-01',
          lines: [{ catalogItemId: part.id }],
        },
        'id revision lines{imageId}',
      );
      assert.equal(q.lines[0].imageId, image);
      const gallery = await api.inject({
        url: '/v1/quotes/' + q.id + '/media/gallery',
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + access,
          'x-file-name': 'gallery.jpg',
          'idempotency-key': id(),
          'content-type': 'image/jpeg',
        },
        payload: photo,
      });
      assert.equal(gallery.statusCode, 201, gallery.body);
      const draft = (revision: number, patch: object) =>
        command(
          'saveQuoteDraft',
          'SaveQuoteDraftInput',
          { requestId: id(), quoteId: q.id, expectedRevision: revision, ...patch },
          'id revision expiresOn',
        );
      const edited = await draft(q.revision, {
        sections: [{ kind: 'gallery', assetIds: [gallery.json().assetId] }],
      });
      const send = async (revision: number) => {
        await command(
          'sendQuote',
          'SendQuoteInput',
          {
            commandId: id(),
            quoteId: q.id,
            expectedRevision: revision,
            contactId: contact,
            channel: 'email',
            includePdf: true,
            attachmentIds: [],
            reminderDays: [],
            internalReminderDays: [],
          },
          'id',
        );
        await drainQuoteDelivery(worker, t);
      };
      const approval = (revision: number) => ({
        requestId: id(),
        expectedRevision: revision,
        consent: true,
        signature: { method: 'typed', name: 'Customer', consent: true },
      });
      await assert.rejects(
        command(
          'captureOnsiteApproval',
          'ApproveQuoteInput',
          { ...approval(edited.revision), quoteId: q.id },
          'id',
        ),
        /expired on 2001-01-01/,
      );
      await send(edited.revision);
      const url = '/hub/quotes/' + q.id + '/approve';
      assert.match(
        JSON.stringify(await rest(url, approval(edited.revision), hub, 409)),
        /expired on 2001-01-01/,
      );
      const reopened = await command(
        'reopenQuote',
        'ReopenQuoteInput',
        { requestId: id(), quoteId: q.id, expectedRevision: edited.revision },
        'id revision',
      );
      const extended = await draft(reopened.revision, { expiresOn: today });
      await send(extended.revision);
      assert.equal((await rest(url, approval(extended.revision), hub)).status, 'approved');
      const pdf = (
        await sql('SELECT signed_pdf FROM quote_acceptances WHERE tenant_id=$1 AND quote_id=$2', [q.id])
      ).rows[0].signed_pdf;
      assert.ok((pdf.toString('latin1').match(/\/Subtype \/Image/g) ?? []).length >= 2);
      const order = await command(
        'createJobChangeOrder',
        'CreateJobChangeOrderInput',
        {
          requestId: id(),
          jobId: job,
          title: 'Extra valve',
          scopeSummary: 'Replace the second valve',
          lines: [
            {
              action: 'add',
              catalogItemId: item,
              description: 'Valve',
              quantity: '1',
              unitCostMinor: '200',
              unitPriceMinor: '700',
            },
          ],
        },
        'id',
      );
      const sent = await command(
        'sendJobChangeOrder',
        'ChangeOrderActionInput',
        { requestId: id(), jobId: job, changeOrderId: order.id },
        'id notificationSent',
      );
      assert.equal(sent.notificationSent, true);
      assert.equal(
        (
          await sql(
            "SELECT FROM outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND topic='job.change_order.sent'",
            [order.id],
          )
        ).rowCount,
        1,
      );
      assert.match(
        (
          await sql('SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND id=$2', [
            order.id,
          ])
        ).rows[0].body_text,
        new RegExp('#change-order-' + order.id),
      );
      const missingPdf = await api.inject({
        url: '/v1/change-orders/' + id() + '/pdf',
        headers: { authorization: 'Bearer ' + access },
      });
      assert.equal(missingPdf.statusCode, 404);
      for (const [path, token] of [
        ['/hub/change-orders/', hub],
        ['/v1/change-orders/', access],
      ]) {
        const file = await api.inject({
          url: path + order.id + '/pdf',
          headers: { authorization: 'Bearer ' + token },
        });
        assert.equal(file.statusCode, 200);
        assert.equal(file.body.slice(0, 4), '%PDF');
      }
    },
  );
});
