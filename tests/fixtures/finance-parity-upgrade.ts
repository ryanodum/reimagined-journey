// Rehearse against a private cb525a1 database previously populated by that release's
// E2E-02 and E2E-04. Run prepare, migrate, verify, migrate again and recheck.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Pool } from "pg";
import { presentSnapshot } from "../../packages/domains/src/quotes-read.ts";
import { financialResolvers } from "../../services/api/src/financial.ts";
import type { ApiContext } from "../../services/api/src/staff-context.ts";
const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
const app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
const file = process.env.FSM_UPGRADE_CHECKPOINT;
assert(
  file && process.env.FSM_TEST_DATABASE_URL && process.env.FSM_DATABASE_URL,
);
const quotes = async () =>
  (
    await admin.query(`SELECT a.id,encode(a.digest,'hex') AS digest,
  encode(digest(a.signed_pdf,'sha256'),'hex') AS pdf,encode(digest(r.render_input::text,'sha256'),'hex') document,
  a.total_minor::text AS total,a.deposit_minor::text AS deposit,a.selected_optional_ids selected,
  a.channel,r.render_input FROM quote_acceptances a JOIN quote_revisions r
   ON (r.tenant_id,r.quote_id,r.revision)=(a.tenant_id,a.quote_id,a.revision)
  JOIN tenants t ON t.id=a.tenant_id WHERE t.display_name='Juniper Grounds' ORDER BY a.id`)
  ).rows;
const seals = (rows: Awaited<ReturnType<typeof quotes>>) =>
  rows.map(({ id, digest, pdf, document, total, deposit }) => ({
    id,
    digest,
    pdf,
    document,
    total,
    deposit,
  }));
type Snapshot = {
  seals: ReturnType<typeof seals>;
  tenant: string;
  owner: string;
  identity: string;
  session: string;
  job: string;
  oldSchedule: string;
  newSchedule: string;
  oldCycle: string;
  oldDay: string;
  oldInvoice: string;
  commandId: string;
};
async function prepare(): Promise<Snapshot> {
  assert.equal(
    (
      await admin.query(
        "SELECT to_regclass('fsm.ready_billing_reminders') name",
      )
    ).rows[0].name,
    null,
  );
  const signed = await quotes();
  assert.deepEqual(
    new Set(signed.map((q) => q.channel)),
    new Set(["portal", "on_site"]),
  );
  assert(
    signed.every(
      (q) =>
        q.render_input.installmentTerms === undefined &&
        q.render_input.depositAllowCard === undefined,
    ),
  );
  const old = (
    await admin.query(`SELECT h.id AS cycle,h.cycle_on::text AS day,h.invoice_id AS invoice,h.job_id AS job,
    h.tenant_id AS tenant,j.client_id,j.property_id,m.id AS owner,m.identity_id AS identity
    FROM recurring_invoice_cycles h JOIN jobs j ON(j.tenant_id,j.id)=(h.tenant_id,h.job_id)
    JOIN tenants t ON t.id=h.tenant_id JOIN members m ON m.tenant_id=h.tenant_id AND m.role_key='owner'
    WHERE t.display_name='Orchard Services' AND h.visit_id IS NULL ORDER BY h.cycle_on DESC LIMIT 1`)
  ).rows[0];
  assert(old);
  const session = randomUUID(),
    newJob = randomUUID(),
    oldSchedule = randomUUID(),
    newSchedule = randomUUID();
  await admin.query(
    `INSERT INTO access_sessions(tenant_id,id,member_id,generation,device_ref,authenticated_at,expires_at,access_digest)
    SELECT $1,$2,$3,session_generation,'upgrade verification',now(),now()+interval '1 day',digest(($2::uuid)::text,'sha256')
    FROM identities WHERE id=$4`,
    [old.tenant, session, old.owner, old.identity],
  );
  await admin.query(
    "UPDATE billing_schedules SET stopped_at=coalesce(stopped_at,now()) WHERE tenant_id=$1 AND job_id=$2",
    [old.tenant, old.job],
  );
  await admin.query(
    "UPDATE jobs SET status='active',ends_on=NULL WHERE tenant_id=$1 AND id=$2",
    [old.tenant, old.job],
  );
  await admin.query(
    `INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,status,currency,created_by)
    SELECT $1,$2,$3,$4,coalesce(max(job_number),0)+1,'recurring','Due on upgrade','active','USD',$5 FROM jobs WHERE tenant_id=$1`,
    [old.tenant, newJob, old.client_id, old.property_id, old.owner],
  );
  await admin.query(
    `INSERT INTO billing_schedules(tenant_id,id,job_id,mode,fixed_amount_minor,rrule,tzid,anchor_date,next_bill_at,autocollect,authorized_by)
    VALUES($1,$2,$3,'periodic',6000,'FREQ=MONTHLY','UTC',$4::date,$4::date,false,$5),
    ($1,$6,$7,'periodic',9250,'FREQ=MONTHLY','UTC',current_date-1,current_date-1,false,$5)`,
    [old.tenant, oldSchedule, old.job, old.day, old.owner, newSchedule, newJob],
  );
  return {
    seals: seals(signed),
    tenant: old.tenant,
    owner: old.owner,
    identity: old.identity,
    session,
    job: newJob,
    oldSchedule,
    newSchedule,
    oldCycle: old.cycle,
    oldDay: old.day,
    oldInvoice: old.invoice,
    commandId: randomUUID(),
  };
}
async function verify(s: Snapshot, repeat: boolean) {
  const signed = await quotes();
  assert.deepEqual(seals(signed), s.seals);
  for (const q of signed) {
    const view = presentSnapshot(q.render_input, q.selected);
    assert.deepEqual(view.installmentTerms, []);
    assert.equal(view.depositAllowCard, true);
    assert.equal(view.depositAllowAch, false);
    assert.equal(view.totalMinor, q.total);
    assert.equal(view.depositMinor, q.deposit);
  }
  const history = await admin.query(
    `SELECT h.invoice_id,h.manual,b.next_bill_at>=$4::date+interval '1 day' advanced,
   NOT EXISTS(SELECT FROM fsm.ready_billing_reminders r WHERE r.tenant_id=$1 AND r.schedule_id=b.id
    AND (r.due_at AT TIME ZONE 'UTC')::date=$4::date) AS original_hidden,
   (SELECT count(*)::int FROM recurring_invoice_cycles all_cycles WHERE all_cycles.tenant_id=h.tenant_id AND
   all_cycles.job_id=h.job_id AND all_cycles.source_key=h.source_key) AS once
   FROM recurring_invoice_cycles h JOIN billing_schedules b ON b.tenant_id=h.tenant_id AND b.id=$3 WHERE h.tenant_id=$1 AND h.id=$2`,
    [s.tenant, s.oldCycle, s.oldSchedule, s.oldDay],
  );
  assert.deepEqual(history.rows, [
    {
      invoice_id: s.oldInvoice,
      manual: false,
      advanced: true,
      original_hidden: true,
      once: 1,
    },
  ]);
  const ctx: ApiContext = {
    actor: {
      tenantId: s.tenant,
      memberId: s.owner,
      identityId: s.identity,
      sessionId: s.session,
      roleKey: "owner",
    },
    appPool: app,
    transport: "authenticated_service",
  };
  const choices = () =>
    financialResolvers.Query.financialChoices(
      undefined,
      { input: { kind: "reminders", search: "Due on upgrade" } },
      ctx,
    );
  const options = await choices();
  if (!repeat) {
    assert.equal(options.items.length, 1);
    assert.equal(options.items[0].jobId, s.job);
    const input = {
      commandId: s.commandId,
      reminderIds: [options.items[0].id],
      consolidate: false,
      issuedOn: new Date().toISOString().slice(0, 10),
    };
    const [result, replay] = await Promise.all(
      [1, 2].map(() =>
        financialResolvers.Mutation.prepareInvoiceBatch(
          undefined,
          { input },
          ctx,
        ),
      ),
    );
    assert.deepEqual(result, replay);
    assert.equal(result!.invoices[0]!.totalMinor, "9250");
  }
  assert.equal((await choices()).items.length, 0);
  assert.equal(
    (
      await admin.query(
        `SELECT count(*)::int n FROM recurring_invoice_cycles h
    JOIN invoices i ON(i.tenant_id,i.id)=(h.tenant_id,h.invoice_id) WHERE h.tenant_id=$1 AND h.schedule_id=$2 AND h.manual
    AND i.state='draft' AND NOT EXISTS(SELECT FROM recurring_charge_dispatch d WHERE d.tenant_id=h.tenant_id AND d.cycle_id=h.id)`,
        [s.tenant, s.newSchedule],
      )
    ).rows[0].n,
    1,
  );
}
try {
  const phase = process.argv[2];
  if (phase === "prepare")
    writeFileSync(file, JSON.stringify(await prepare()), { mode: 0o600 });
  else {
    assert(phase === "verify" || phase === "recheck");
    await verify(JSON.parse(readFileSync(file, "utf8")), phase === "recheck");
  }
  console.log(
    "Historical quote and recurring billing upgrade:",
    phase,
    "passed.",
  );
} finally {
  await Promise.all([admin.end(), app.end()]);
}
