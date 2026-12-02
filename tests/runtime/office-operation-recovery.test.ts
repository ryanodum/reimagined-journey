import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import { executeOfficeClaim } from '../../services/api/src/office-operations.ts';

async function waitFor(check: () => Promise<boolean>, label: string, timeout = 20000) {
  const deadline = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + label);
}

async function availablePort() {
  if (process.env.FSM_OFFICE_RECOVERY_PORT) return Number(process.env.FSM_OFFICE_RECOVERY_PORT);
  const listener = createServer();
  await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return address.port;
}

function namedDatabaseUrl(url: string | undefined, name: string) {
  assert.ok(url);
  const u = new URL(url);
  u.searchParams.set('application_name', name);
  return u.toString();
}

async function startApi(port: number, name: string) {
  const child = spawn(process.execPath, ['services/api/src/main.ts'], {
    env: {
      ...process.env, PORT: String(port), FSM_HOST: '127.0.0.1', NODE_ENV: 'test',
      FSM_DATABASE_URL: namedDatabaseUrl(process.env.FSM_DATABASE_URL, name),
      FSM_IDENTITY_DATABASE_URL: namedDatabaseUrl(process.env.FSM_IDENTITY_DATABASE_URL, name),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + String(chunk)).slice(-8000); });
  child.stderr.resume();
  try {
    await waitFor(async () => {
      assert.equal(child.exitCode, null, 'API exited before becoming ready');
      assert.equal(child.signalCode, null, 'API stopped before becoming ready');
      return output.includes('Field service API listening at http://127.0.0.1:' + port);
    }, 'child API to listen');
  } catch (error) {
    await stopApi(child, 'SIGKILL');
    throw error;
  }
  return child;
}

async function stopApi(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.kill(signal);
  await exit;
}

const csvHeader = 'invoiceNumber,clientName,issuedOn,dueOn,currency,description,quantity,lineTotalMinor';
function csv(...items: [string, number][]) {
  return [csvHeader, ...items.map(([n, amount]) =>
    [n, 'Avery', '2026-06-01', '2026-06-02', 'USD', 'Repair', '1', amount].join(','))].join('\n');
}

// Run this process-death proof in isolation. Another server pointed at the same
// database is *supposed* to acquire an abandoned claim, including in test runs.
test('SIGKILL between ledger posting and command commit rolls back and restarts exactly once under live tenant and member authority',
  { timeout: 90000 }, async t => {
    const fx = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    const application = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    const identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
    const hold = await fx.connect();
    const fixturePid = (await hold.query('SELECT pg_backend_pid() pid')).rows[0].pid;
    const port = await availablePort(), origin = 'http://127.0.0.1:' + port;
    const tenantA = randomUUID(), tenantB = randomUUID(), key = randomUUID();
    const fixtureName = 'recovery_' + key.replaceAll('-', '');
    const lockId = randomInt(1, 0x7fffffff);
    const password = randomUUID(), hashed = await hashPassword(password);
    let api: ChildProcess | undefined;

    async function account(tenant: string) {
      await fx.query("INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Recovery fixture','US','USD')", [tenant]);
      await fx.query(`INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
        VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),100)`, [tenant]);
      await fx.query("INSERT INTO clients(tenant_id,display_name,kind) VALUES($1,'Avery','person')", [tenant]);
    }
    async function member(tenant: string, role: 'owner' | 'admin') {
      const identityId = randomUUID(), email = identityId + '@example.test';
      await fx.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [identityId, email, hashed]);
      const memberId = (await fx.query(`INSERT INTO members(tenant_id,identity_id,display_name,role_key,state)
        VALUES($1,$2,'Staff',$3,'active') RETURNING id`, [tenant, identityId, role])).rows[0].id as string;
      const res = await fetch(origin + '/v1/session/login', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: tenant, email, password }) });
      assert.equal(res.status, 200);
      return { id: memberId, token: (await res.json()).accessToken as string };
    }
    async function post(token: string, operation: string, input: string) {
      return fetch(origin + '/v1/staff-operations/' + operation, { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'text/csv', 'x-invoice-filename': 'Recovery.csv' }, body: input });
    }
    async function get(token: string, operation: string) {
      return fetch(origin + '/v1/staff-operations/' + operation, { headers: { authorization: 'Bearer ' + token } });
    }
    async function receipt(tenant: string, operation = key) {
      return (await fx.query(`SELECT state,claim_id,payload IS NOT NULL has_payload,error_code,affected,
        available_at<=clock_timestamp() expired FROM fsm_office.operations WHERE tenant_id=$1 AND id=$2`, [tenant, operation])).rows[0];
    }
    async function effects(tenant: string) {
      return (await fx.query(`SELECT
        (SELECT count(*)::int FROM invoice_imports WHERE tenant_id=$1) batches,
        (SELECT count(*)::int FROM invoices WHERE tenant_id=$1) invoices,
        (SELECT count(*)::int FROM journal_entries WHERE tenant_id=$1 AND posted AND event_type='invoice.issued') entries,
        (SELECT count(*)::int FROM journal_lines WHERE tenant_id=$1) lines,
        (SELECT coalesce(sum(debit_minor),0)::int FROM journal_lines WHERE tenant_id=$1) debit,
        (SELECT coalesce(sum(credit_minor),0)::int FROM journal_lines WHERE tenant_id=$1) credit`, [tenant])).rows[0];
    }
    async function waitAtCommit(applicationName: string) {
      await waitFor(async () => (await fx.query(`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE
        datname=current_database() AND application_name=$1 AND $2=ANY(pg_blocking_pids(pid))
        AND wait_event='advisory' AND query LIKE 'UPDATE fsm_office.operations SET state=%') waiting`,
        [applicationName, fixturePid])).rows[0].waiting, 'the named API to stage its ledger and block at the terminal receipt');
    }
    const zero = { batches: 0, invoices: 0, entries: 0, lines: 0, debit: 0, credit: 0 };
    const completeA = { batches: 1, invoices: 2, entries: 2, lines: 4, debit: 2000, credit: 2000 };
    const completeB = { batches: 1, invoices: 1, entries: 1, lines: 2, debit: 950, credit: 950 };

    try {
      const privileges = (await fx.query(`SELECT
        has_function_privilege('fsm_identity_runtime','fsm_office.claim()','EXECUTE') identity_can_claim,
        has_function_privilege('fsm_app_runtime','fsm_office.claim()','EXECUTE') app_can_claim,
        has_column_privilege('fsm_identity_runtime','fsm_office.operations','payload','SELECT') identity_reads_files,
        has_column_privilege('fsm_office_claimer','fsm_office.operations','payload','SELECT') claim_reads_files,
        has_column_privilege('fsm_office_claimer','fsm_office.operations','session_id','SELECT') claim_reads_session,
        (SELECT rolcanlogin OR rolbypassrls OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication
          FROM pg_roles WHERE rolname='fsm_office_claimer') privileged_claimer`)).rows[0];
      assert.deepEqual(privileges, { identity_can_claim: true, app_can_claim: false, identity_reads_files: false,
        claim_reads_files: false, claim_reads_session: false, privileged_claimer: false });
      await account(tenantA);
      await account(tenantB);

      // This fixture hook runs only for one command in one synthetic tenant. It
      // inspects the executor's own uncommitted postings, then holds its final
      // UPDATE. Neither the application nor the queue has a test-only code path.
      await fx.query(`CREATE FUNCTION fsm_office.${fixtureName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.affected<>2 OR
            (SELECT count(*) FROM public.journal_entries WHERE tenant_id=NEW.tenant_id AND posted AND event_type='invoice.issued')<>2 OR
            (SELECT sum(debit_minor) FROM public.journal_lines WHERE tenant_id=NEW.tenant_id) IS DISTINCT FROM 2000::numeric OR
            (SELECT sum(credit_minor) FROM public.journal_lines WHERE tenant_id=NEW.tenant_id) IS DISTINCT FROM 2000::numeric THEN
              RAISE EXCEPTION 'Recovery fixture expected two posted, balanced invoices before terminal commit';
          END IF;
          PERFORM pg_advisory_xact_lock(21423071,${lockId});
          RETURN NEW;
        END $$;
        REVOKE ALL ON FUNCTION fsm_office.${fixtureName}() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION fsm_office.${fixtureName}() TO fsm_app_runtime;
        CREATE TRIGGER ${fixtureName} BEFORE UPDATE OF state ON fsm_office.operations
        FOR EACH ROW WHEN (NEW.tenant_id='${tenantA}'::uuid AND NEW.id='${key}'::uuid AND NEW.state='completed')
        EXECUTE FUNCTION fsm_office.${fixtureName}()`);
      await hold.query('SELECT pg_advisory_lock(21423071,$1)', [lockId]);
      const firstName = fixtureName + '_first';
      api = await startApi(port, firstName);
      const a = await member(tenantA, 'owner'), peer = await member(tenantA, 'admin'), b = await member(tenantB, 'owner');
      const aInput = csv(['REC-A1', 1250], ['REC-A2', 750]), bInput = csv(['REC-B', 950]);
      assert.equal((await post(a.token, key, aInput)).status, 202);
      await waitAtCommit(firstName);
      assert.deepEqual(await effects(tenantA), zero);
      assert.equal((await get(peer.token, key)).status, 404);
      assert.equal((await get(b.token, key)).status, 404);
      assert.equal((await post(b.token, key, bInput)).status, 202);
      await waitFor(async () => (await receipt(tenantB)).state === 'completed', 'independent tenant with the same command UUID');
      assert.deepEqual(await effects(tenantB), completeB);

      const appConnection = await application.connect();
      try {
        await appConnection.query('BEGIN');
        await appConnection.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantA]);
        assert.deepEqual((await appConnection.query('SELECT tenant_id FROM fsm_office.operations WHERE id=$1', [key])).rows,
          [{ tenant_id: tenantA }]);
      } finally { await appConnection.query('ROLLBACK'); appConnection.release(); }

      await waitFor(async () => (await receipt(tenantA)).expired, 'the full live claim lease to elapse');
      const originalClaim = (await receipt(tenantA)).claim_id;
      assert.ok(originalClaim);
      const leaseCheck = await identity.connect();
      try {
        await leaseCheck.query('BEGIN');
        const observed = await leaseCheck.query('SELECT * FROM fsm_office.claim()');
        assert.ok(!observed.rows.some(r => r.tenant_id === tenantA && r.id === key), 'An expired, still-locked operation cannot be leased again');
      } finally { await leaseCheck.query('ROLLBACK'); leaseCheck.release(); }
      assert.equal((await receipt(tenantA)).claim_id, originalClaim);
      await stopApi(api, 'SIGKILL');
      assert.equal(api.signalCode, 'SIGKILL');
      await hold.query('SELECT pg_advisory_unlock(21423071,$1)', [lockId]);
      await waitFor(async () => (await fx.query('SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1', [firstName])).rows[0].n === 0,
        'PostgreSQL to discard the killed executor transaction');
      assert.deepEqual(await effects(tenantA), zero);
      assert.deepEqual(await effects(tenantB), completeB);
      const abandoned = await receipt(tenantA);
      assert.equal(abandoned.state, 'running');
      assert.ok(abandoned.has_payload && abandoned.expired);
      assert.equal(abandoned.claim_id, originalClaim);
      t.diagnostic('Killed a verified API executor after two balanced invoices posted inside its transaction. PostgreSQL retained the pending claim and rolled back all four journal lines.');

      await hold.query('SELECT pg_advisory_lock(21423071,$1)', [lockId]);
      const restartedName = fixtureName + '_restarted';
      api = await startApi(port, restartedName);
      await waitAtCommit(restartedName);
      const replacement = (await receipt(tenantA)).claim_id;
      assert.ok(replacement && replacement !== originalClaim);
      await executeOfficeClaim(application, { tenant_id: tenantA, id: key, claim_id: originalClaim });
      await executeOfficeClaim(application, { tenant_id: tenantB, id: key, claim_id: replacement });
      assert.deepEqual(await effects(tenantA), zero);
      assert.deepEqual(await effects(tenantB), completeB);
      await hold.query('SELECT pg_advisory_unlock(21423071,$1)', [lockId]);
      await waitFor(async () => (await receipt(tenantA)).state === 'completed', 'restarted process to commit its replacement claim');
      assert.deepEqual(await effects(tenantA), completeA);
      assert.equal((await get(a.token, key).then(r => r.json())).affected, 2);
      assert.equal((await get(b.token, key).then(r => r.json())).affected, 1);
      assert.equal((await post(a.token, key, aInput)).status, 200);
      assert.equal((await post(b.token, key, bInput)).status, 200);
      assert.deepEqual(await effects(tenantA), completeA);
      assert.deepEqual(await effects(tenantB), completeB);
      assert.equal((await receipt(tenantA)).has_payload, false);
      assert.equal((await receipt(tenantA)).claim_id, null);

      const cancelled = randomUUID();
      await hold.query('BEGIN');
      await hold.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantA]);
      assert.equal((await post(peer.token, cancelled, csv(['REC-INACTIVE', 300]))).status, 202);
      await waitFor(async () => (await receipt(tenantA, cancelled)).state === 'running', 'accepted command to acquire a lease');
      await hold.query("UPDATE members SET state='deactivated',deactivated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [tenantA, peer.id]);
      await hold.query('COMMIT');
      await waitFor(async () => (await receipt(tenantA, cancelled)).state === 'failed', 'executor to recheck a deactivated member');
      const failed = await receipt(tenantA, cancelled);
      assert.equal(failed.error_code, 'FORBIDDEN');
      assert.equal(failed.has_payload, false);
      assert.equal((await get(peer.token, cancelled)).status, 401);
      assert.deepEqual(await effects(tenantA), completeA);
      t.diagnostic('The restarted API issued two invoices once. A second tenant committed one independent invoice under the same key. Expired live locks, superseded claims and deactivated sponsors produced zero extra postings.');
    } finally {
      await hold.query('ROLLBACK');
      await hold.query('SELECT pg_advisory_unlock_all()');
      hold.release();
      if (api) await stopApi(api, 'SIGKILL');
      await fx.query(`DROP TRIGGER IF EXISTS ${fixtureName} ON fsm_office.operations; DROP FUNCTION IF EXISTS fsm_office.${fixtureName}()`);
      await Promise.all([fx.end(), application.end(), identity.end()]);
    }
  });
