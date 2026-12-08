import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import test from "node:test";
import { clientRows, mapColumns } from "../../apps/web/lib/client-import.ts";
import { parseCsv } from "../../apps/web/lib/import-csv.ts";
import { lookupSavedCharge } from "../../packages/domains/src/saved-invoice.ts";
import { drainQuoteDelivery } from "../../services/worker/src/quote-delivery.ts";
import { salesFixture } from "./fixtures/sales-lifecycle.ts";

const source = (path: string) =>
  readFileSync(new URL("../../" + path, import.meta.url), "utf8");

test("CSV balance grouping preserves EUR minor units and rejects ambiguous rows", () => {
  const table = parseCsv(
    'Name,Balance\nA,"12,34"\nB,"1,2,3"\nC,"1,234.56"\nD,-$12.34\nE,"-1,234"',
  );
  const rows = clientRows(table, mapColumns(table[0], [], "default"), "EUR");
  for (const [index, row] of rows.slice(0, 2).entries()) {
    assert.equal(row.number, index + 2);
    assert.match(row.errors.join(" "), /Invalid opening balance/);
    assert.equal(row.row.openingBalanceMinor, undefined);
  }
  assert.deepEqual(
    rows.slice(2).map((r) => [r.errors, r.row.openingBalanceMinor]),
    [
      [[], "123456"],
      [[], "-1234"],
      [[], "-123400"],
    ],
  );
});

test("office commands, signature evidence and customer balances use the live application", async (suite) => {
  const {
    api,
    admin,
    worker,
    t,
    owner,
    client,
    property,
    contact,
    access,
    hub,
    today,
    graph,
    command,
    rest,
  } = await salesFixture(suite);
  const sql = (query: string, ...params: unknown[]) =>
    admin.query(query, [t, ...params]);
  const json = async (name: string, type: string, input: object) =>
    (
      await graph("mutation($i:" + type + "!){result:" + name + "(input:$i)}", {
        i: input,
      })
    ).result;
  const job = id();
  await sql(
    "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,title,kind,status,currency,created_by) VALUES($1,$2,$3,$4,1,'Repairs','one_off','active','USD',$5)",
    job,
    client,
    property,
    owner,
  );

  await suite.test("domain failures reach the GraphQL caller", async () => {
    await assert.rejects(
      json("previewOfficeInvoice", "FinancialIssue", {
        clientId: "bad",
        commandId: id(),
        issuedOn: today,
        currency: "USD",
      }),
      /valid record ID/,
    );
    await assert.rejects(
      graph("query($id:ID!){workJobCurrency(jobId:$id)}", { id: id() }),
      /Job unavailable/,
    );
    await assert.rejects(
      command(
        "bookOfficeRequest",
        "OfficeBookingInput",
        {
          requestId: id(),
          memberId: owner,
          commandId: id(),
          target: "job",
          startsAt: new Date().toISOString(),
        },
        "requestId",
      ),
      /This request is unavailable/,
    );
    await assert.rejects(
      command(
        "reviewOfficeRoutes",
        "DispatchOptimizeInput",
        { commandId: id(), fromDay: today, days: 8 },
        "order",
      ),
      /one to seven consecutive days/,
    );
    await assert.rejects(
      graph("query($id:ID!){invoiceCatalogChoices(clientId:$id){id}}", {
        id: id(),
      }),
      /unavailable|not found/i,
    );
  });

  await suite.test(
    "stored change order ink appears as a vector path in the delivered PDF",
    async () => {
      const order = await command(
        "createJobChangeOrder",
        "CreateJobChangeOrderInput",
        {
          jobId: job,
          requestId: id(),
          title: "Replace valve",
          scopeSummary: "Add installed valve",
          lines: [
            {
              action: "add",
              description: "Valve",
              quantity: "1",
              unitPriceMinor: "1000",
              taxCode: "exempt",
            },
          ],
        },
        "id",
      );
      await command(
        "sendJobChangeOrder",
        "ChangeOrderActionInput",
        { requestId: id(), jobId: job, changeOrderId: order.id },
        "id",
      );
      const url = "/hub/change-orders/respond",
        payload = {
          id: order.id,
          name: "Customer",
          consent: true,
          action: "approved",
          method: "drawn",
        };
      for (const strokes of [
        [],
        [
          [
            { x: 0, y: 0 },
            { x: 0, y: 0 },
          ],
        ],
        [
          [
            { x: 0, y: 0 },
            { x: 2, y: 0 },
          ],
        ],
      ]) {
        await rest(url, { ...payload, strokes }, hub, 400);
      }
      await rest(
        url,
        {
          ...payload,
          strokes: [
            [
              { x: 0.125, y: 0.25 },
              { x: 0.75, y: 0.875 },
            ],
          ],
        },
        hub,
      );
      assert.deepEqual(
        (
          await sql(
            "SELECT signature_method,signature_svg_path FROM job_change_orders WHERE tenant_id=$1 AND id=$2",
            order.id,
          )
        ).rows[0],
        { signature_method: "drawn", signature_svg_path: "M125 100 L750 350" },
      );
      const pdf = await api.inject({
        url: "/hub/change-orders/" + order.id + "/pdf",
        headers: { authorization: "Bearer " + hub },
      });
      assert.equal(pdf.statusCode, 200);
      const streams = [
        ...pdf.rawPayload
          .toString("latin1")
          .matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g),
      ];
      assert.ok(
        streams.some(([, bytes]) => {
          try {
            return /125 100 m\s+750 350 l/.test(
              inflateSync(Buffer.from(bytes, "latin1")).toString(),
            );
          } catch {
            return false;
          }
        }),
      );
    },
  );

  await suite.test(
    "staff sends one approved deposit link to an eligible Hub contact",
    async () => {
      const quote = await command(
        "createQuote",
        "CreateQuoteInput",
        {
          requestId: id(),
          clientId: client,
          propertyId: property,
          depositMode: "percent",
          depositBps: 1000,
          lines: [
            {
              id: id(),
              name: "Service",
              quantity: "1",
              unitPriceMinor: "1000",
            },
          ],
        },
        "id revision",
      );
      await command(
        "captureOnsiteApproval",
        "ApproveQuoteInput",
        {
          requestId: id(),
          quoteId: quote.id,
          expectedRevision: quote.revision,
          selectedIds: [],
          signature: { name: "Customer", method: "typed", consent: true },
        },
        "id",
      );
      await sql(
        "UPDATE contacts SET hub_access=false WHERE tenant_id=$1 AND id<>$2",
        contact,
      );
      const params = { q: quote.id, c: id() };
      const send = () =>
        graph(
          "mutation($q:ID!,$c:ID!){sendQuoteDepositLink(quoteId:$q,commandId:$c)}",
          params,
        );
      assert.equal((await send()).sendQuoteDepositLink, true);
      assert.equal((await send()).sendQuoteDepositLink, true);
      assert.equal(await drainQuoteDelivery(worker, t), true);
      const messages =
        await sql(`SELECT body, recipient FROM quote_delivery_sim_mailbox
      WHERE tenant_id=$1 AND body LIKE 'Open your approved quote%'`);
      assert.equal(messages.rowCount, 1);
      assert.equal(messages.rows[0].recipient, contact + "@example.test");
      const token = /#verify=([^\s]+)/.exec(messages.rows[0].body)![1];
      const session = await rest("/hub/access/exchange", { token });
      const document = await rest(
        "/hub/documents/quote/" + quote.id,
        undefined,
        session.sessionToken,
      );
      assert.equal(document.status, "approved");
    },
  );

  await suite.test(
    "sent and already-populated quote messages are immutable",
    async () => {
      const q = await command(
        "createQuote",
        "CreateQuoteInput",
        {
          requestId: id(),
          clientId: client,
          propertyId: property,
          lines: [
            {
              id: id(),
              name: "Service",
              quantity: "1",
              unitPriceMinor: "1000",
            },
          ],
        },
        "id revision",
      );
      for (const message of [undefined, "Original"]) {
        const delivery = await command(
          "sendQuote",
          "SendQuoteInput",
          {
            quoteId: q.id,
            expectedRevision: q.revision,
            contactId: contact,
            commandId: id(),
            channel: "email",
            includePdf: false,
            message,
          },
          "id",
        );
        if (!message)
          await sql(
            "UPDATE quote_deliveries SET delivery_state='sent',sent_at=now() WHERE tenant_id=$1 AND id=$2",
            delivery.id,
          );
        await assert.rejects(
          sql(
            "UPDATE quote_deliveries SET customer_message='Edit' WHERE tenant_id=$1 AND id=$2",
            delivery.id,
          ),
          /cannot be changed/,
        );
      }
    },
  );

  await suite.test(
    "Hub subtotal, credits, cash and amount due reconcile",
    async () => {
      const invoice = await json("issueFinancialInvoice", "FinancialIssue", {
        clientId: client,
        commandId: id(),
        issuedOn: today,
        currency: "USD",
        allowPartial: true,
        lines: [
          {
            description: "Repairs",
            quantity: "1",
            unitPriceMinor: "2000",
            taxable: false,
          },
        ],
      });
      await sql(
        "INSERT INTO invoice_deliveries(tenant_id,invoice_id,channel,recipient_ref,document_revision,kind,due_at,state,attempt_key) VALUES($1,$2,'email',$3,1,'delivery',now(),'sent',$4)",
        invoice.id,
        contact,
        id(),
      );
      const credit = await json("recordFinancialDeposit", "FinancialDeposit", {
        commandId: id(),
        clientId: client,
        amountMinor: "400",
        currency: "USD",
        receivedOn: today,
        method: "cash",
      });
      await json("applyFinancialCredit", "FinancialCredit", {
        commandId: id(),
        invoiceId: invoice.id,
        creditId: credit.creditId,
        amountMinor: "400",
        appliedOn: today,
      });
      await json("recordFinancialPayment", "FinancialRecordPayment", {
        commandId: id(),
        invoiceId: invoice.id,
        amountMinor: "300",
        method: "cash",
        receivedOn: today,
      });
      const referred = id(),
        referredProperty = id(),
        referredJob = id(),
        program = id(),
        reward = id();
      await sql(
        "INSERT INTO clients(tenant_id,id,kind,display_name) VALUES($1,$2,'person','Referred customer')",
        referred,
      );
      await sql(
        "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'1 Main','Boston','US')",
        referredProperty,
        referred,
      );
      await sql(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency) VALUES($1,$2,$3,$4,2,'one_off','Referral job','closed','USD')",
        referredJob,
        referred,
        referredProperty,
      );
      await sql(
        "INSERT INTO referral_programs(tenant_id,id,reward_kind,reward_minor,currency,effective_at) VALUES($1,$2,'fixed',100,'USD',now())",
        program,
      );
      await sql(
        "INSERT INTO referral_credits(tenant_id,id,program_id,referrer_id,referred_id,qualifying_job_id,earned_at,currency,reward_minor) VALUES($1,$2,$3,$4,$5,$6,now(),'USD',100)",
        reward,
        program,
        client,
        referred,
        referredJob,
      );
      await command(
        "applyReferralCredit",
        "ApplyReferralInput",
        { commandId: id(), creditId: reward, invoiceId: invoice.id },
        "id",
      );
      const bill = await rest(
        "/hub/documents/invoice/" + invoice.id,
        undefined,
        hub,
      );
      assert.deepEqual(
        [bill.totalMinor, bill.paidMinor, bill.outstandingMinor],
        ["2000", "800", "1200"],
      );
    },
  );

  await suite.test("project division must be active and local", async () => {
    await assert.rejects(
      command(
        "createCommercialProject",
        "CommercialProjectInput",
        {
          commandId: id(),
          projectNumber: "REM-1",
          name: "New job",
          clientId: client,
          currency: "USD",
          contractValueMinor: "1000",
          businessUnitId: id(),
        },
        "id",
      ),
      /Active division unavailable/,
    );
  });

  await suite.test(
    "probe HEAD responses and staff presentation re-verification",
    async () => {
      for (const url of ["/health", "/ready"]) {
        const res = await api.inject({ method: "HEAD", url });
        assert.equal(res.statusCode, 200);
        assert.equal(res.body, "");
      }
      const r = await api.inject({
        method: "POST",
        url: "/v1/security/verify-staff",
        headers: { authorization: "Bearer " + access },
        payload: { password: "wrong" },
      });
      assert.equal(r.statusCode, 403);
    },
  );

  await suite.test(
    "multi-invoice gross-profit commissions scale cost-only warranty stock by invoice share",
    async () => {
      const splitJob = id(),
        part = id(),
        rule = id(),
        inv1 = id(),
        inv2 = id(),
        wh = id();
      await sql(
        "INSERT INTO catalog_items(tenant_id,id,kind,name,sku,taxable,currency,unit_price_minor,unit_cost_minor) VALUES($1,$2,'material','Warranty relay','WR-269',false,'USD',0,1000)",
        part,
      );
      await sql(
        "INSERT INTO inventory_locations(tenant_id,id,name,kind) VALUES($1,$2,'Main truck','warehouse')",
        wh,
      );
      await sql(
        "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,salesperson_id) VALUES($1,$2,$3,$4,269,'one_off','Split warranty job','closed','USD',$5)",
        splitJob,
        client,
        property,
        owner,
      );
      await sql(
        "INSERT INTO job_lines(tenant_id,id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,$3,0,'Install',1,10000,0)",
        id(),
        splitJob,
      );
      await sql(
        "INSERT INTO inventory_movements(tenant_id,id,location_id,catalog_item_id,kind,quantity_delta,unit_cost_minor,job_id,cost_only,created_by) VALUES($1,$2,$3,$4,'deduct',-2,1000,$5,true,$6)",
        id(),
        wh,
        part,
        splitJob,
        owner,
      );
      await sql(
        "INSERT INTO commission_rules(tenant_id,id,name,trigger_event,mode,rate_bps,split_mode,active) VALUES($1,$2,'Invoice GP 10%','invoice_paid','percent_gross_profit',1000,'salesperson',true)",
        rule,
      );
      for (const [n, inv] of [
        ["INV-2691", inv1],
        ["INV-2692", inv2],
      ] as const) {
        await sql(
          "INSERT INTO invoices(tenant_id,id,number,client_id,state,currency,subtotal_minor,discount_minor,tax_minor,salesperson_id,issued_on) VALUES($1,$2,$3,$4,'paid','USD',5000,0,0,$5,$6)",
          inv,
          n,
          client,
          owner,
          today,
        );
        await sql(
          "INSERT INTO invoice_lines(tenant_id,id,invoice_id,sequence,description,quantity,unit_price_minor,unit_cost_minor,taxable,net_minor,job_id) VALUES($1,$2,$3,1,'Stage',1,5000,0,false,5000,$4)",
          id(),
          inv,
          splitJob,
        );
        await sql("SELECT fsm.earn_commissions($1,NULL,$2,$3)", inv, today);
      }
      const rows = (
        await sql(
          "SELECT invoice_id,basis_amount_minor::text AS basis,commission_amount_minor::text AS comm,calculation_detail->>'materialMinor' AS mat FROM commission_entries WHERE tenant_id=$1 AND rule_id=$2 ORDER BY invoice_id",
          rule,
        )
      ).rows;
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.deepEqual(
          [row.mat, row.basis, row.comm],
          ["1000", "4000", "400"],
        );
      }
    },
  );
});

test("incomplete customer-filtered Stripe pages leave the reservation held after ten pages", async (ctx) => {
  const key = "FSM_STRIPE_SECRET_KEY_LOOKUP",
    prior = process.env[key];
  process.env[key] = "fixture";
  ctx.after(() => {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  });
  let calls = 0;
  ctx.mock.method(
    globalThis,
    "fetch",
    async (input: URL, opts: RequestInit) => {
      const url = new URL(input);
      assert.equal(url.searchParams.get("customer"), "cus_test");
      assert.equal(url.searchParams.get("created[gte]"), "1234");
      assert.ok(opts.signal);
      calls++;
      return Response.json({
        object: "list",
        has_more: true,
        data: [{ id: "pi_" + calls, metadata: {}, customer: "cus_test" }],
      });
    },
  );
  type Plan = Extract<
    Parameters<typeof lookupSavedCharge>[0],
    { kind: "stripe" }
  >;
  const order = {
    attemptId: id(),
    merchant: {
      tenantId: id(),
      id: id(),
      provider: "stripe_connect",
      credentialRef: "env:" + key,
      merchantRef: "acct_Test",
    },
  } as Plan["order"];
  await assert.rejects(
    lookupSavedCharge({
      kind: "stripe",
      order,
      customer: "cus_test",
      since: "1234",
    }),
    /reservation is still held/,
  );
  assert.equal(calls, 10);
});

test("weak-signal visit edits stay on the local queue, remote panels still require freshness", () => {
  const field = source("apps/mobile/src/field/FieldDay.tsx");
  assert.match(field, /online=\{online && !checking\}/);
  assert.doesNotMatch(
    field,
    /showTimer && !checking|v\.allowNotes && !checking|!checking && !completed|disabled=\{completed \|\| checking\}/,
  );
  for (const action of [
    "save_checklist",
    "timer_event",
    "truckStock",
    "v.allowNotes",
    "v.allowComplete",
  ])
    assert.ok(field.includes(action));
});

test("commercial and portal display contracts", () => {
  assert.match(
    source("apps/web/components/billing/Billing.tsx"),
    /canAcceptCard = gateway\?\.data\?\.card;/,
  );
  assert.match(
    source("apps/portal/components/InvoiceSummary.tsx"),
    /Payments &amp; credits/,
  );
  assert.match(
    source("packages/domains/src/service-notices.ts"),
    /reviewUrl:r\.score !== null/,
  );
  assert.match(
    source("packages/domains/src/business-units.ts"),
    /m\.cost_only/,
  );
  assert.match(
    source("db/268-wave2-opus-remediation.sql"),
    /SELECT j\.id,m\.catalog_item_id,0,0,round\(-m\.quantity_delta\*m\.unit_cost_minor\)/,
  );
  assert.match(
    source("services/api/src/health.ts"),
    /FSM_READY_CHECK_REDIS === '1'/,
  );
  assert.match(
    source("apps/web/components/MembershipsPanel.tsx"),
    /setBillInitial\(e\.target\.value >=/,
  );
  assert.match(
    source("packages/domains/src/membership-billing.ts"),
    /\[t, id, issuedOn\]/,
  );
  assert.match(
    source("packages/domains/src/saved-invoice.ts"),
    /interval '50 minutes'.*stale_dispatch/s,
  );
  assert.match(
    source("apps/sites/app/v1/hub/brand/logo/route.ts"),
    /\/v1\/hub\/brand\/logo/,
  );
  assert.match(
    source("apps/sites/proxy.ts"),
    /book\/\|refer\/\|v1\//,
  );
  assert.match(
    source("services/api/src/hub-routes.ts"),
    /'site_visit','hub-brand-logo\|'/,
  );
});
