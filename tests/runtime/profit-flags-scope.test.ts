import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { liveProfitFlagQuery } from '../../packages/domains/src/workforce-costs.ts';

test('Today costs only matching visible one-off jobs and honors more specific profit thresholds', async (t) => {
  const pool = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    db = await pool.connect();
  const tenant = randomUUID(),
    client = randomUUID(),
    property = randomUUID(),
    member = randomUUID(),
    identity = randomUUID();
  try {
    await db.query('BEGIN');
    await db.query(
      "INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES($1,'Scope fixture','US','USD','UTC')",
      [tenant]
    );
    await db.query('INSERT INTO identities(id,email) VALUES($1,$2)', [identity, identity + '@example.test']);
    await db.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES($1,$2,$3,'Worker','owner','active')",
      [tenant, member, identity]
    );
    await db.query("INSERT INTO clients(tenant_id,id,display_name,kind) VALUES($1,$2,'Customer','person')", [
      tenant,
      client,
    ]);
    await db.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'17 Oak','Dallas','US')",
      [tenant, property, client]
    );
    const jobs = (
      await db.query<{ id: string; job_number: string }>(
        `INSERT INTO jobs(tenant_id,client_id,property_id,job_number,kind,job_type,title,status,currency,created_by)
      SELECT $1,$2,$3,n,'one_off',CASE WHEN n<=3 THEN 'survey' ELSE 'other' END,'Work '||n,
      CASE WHEN n=3 THEN 'archived' ELSE 'active' END,'USD',CASE WHEN n=1 THEN $4::uuid ELSE NULL END FROM generate_series(1,256) n
      RETURNING id,job_number`,
        [tenant, client, property, member]
      )
    ).rows;
    const first = jobs.find((j) => Number(j.job_number) === 1)!.id,
      second = jobs.find((j) => Number(j.job_number) === 2)!.id;
    await db.query(
      "INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) SELECT tenant_id,id,0,'Work',1,100,95 FROM jobs WHERE tenant_id=$1",
      [tenant]
    );
    await db.query(
      "INSERT INTO profit_thresholds(tenant_id,scope,job_type,margin_basis_points) VALUES($1,'job_type','unrelated',7500)",
      [tenant]
    );
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    // A session-local observer invokes the unchanged real costing function and
    // counts calls independently of PostgreSQL's SQL-function inlining decisions.
    await db.query('CREATE TEMP TABLE priced(job_id uuid) ON COMMIT DROP');
    await db.query(`CREATE FUNCTION pg_temp.observed_profit(t uuid,j uuid,d date)
      RETURNS TABLE(revenue bigint,material bigint,labor bigint,expenses bigint,threshold_id uuid,threshold_bps integer,below boolean)
      LANGUAGE plpgsql VOLATILE AS $$ BEGIN INSERT INTO pg_temp.priced VALUES(j);
      RETURN QUERY SELECT * FROM fsm.one_off_profit(t,j,d); END $$`);
    await db.query('GRANT INSERT,SELECT,TRUNCATE ON pg_temp.priced TO fsm_app_runtime');
    async function read(scope: 'own' | 'all', n: number, job: string | null = null) {
      const liveProfitFlagSql = liveProfitFlagQuery(!!job);
      const observed = liveProfitFlagSql.replace('fsm.one_off_profit(', 'pg_temp.observed_profit(');
      assert.notEqual(observed, liveProfitFlagSql);
      const args = [tenant, '2026-12-01', job, scope, member, []];
      await db.query('SET LOCAL ROLE fsm_app_runtime');
      await db.query('TRUNCATE pg_temp.priced');
      try {
        const rows = (await db.query(observed, args)).rows;
        assert.deepEqual(rows, (await db.query(liveProfitFlagSql, args)).rows);
        assert.equal((await db.query('SELECT count(*)::int n FROM pg_temp.priced')).rows[0].n, n);
        if (n === 0) {
          // VOLATILE probes cannot show PostgreSQL's inlining of the real STABLE
          // function. Inspect the normal statement as well for the empty case.
          const explained = await db.query(
            'EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ' + liveProfitFlagSql,
            args
          );
          type Node = {
            'Relation Name'?: string;
            'Function Name'?: string;
            'Actual Loops': number;
            Plans?: Node[];
          };
          function scans(plan: Node): number {
            const expensive =
              ['job_lines', 'time_entries', 'expenses'].includes(plan['Relation Name'] ?? '') ||
              ['job_pricing_lines', 'one_off_profit'].includes(plan['Function Name'] ?? '');
            return (
              (expensive ? plan['Actual Loops'] : 0) +
              (plan.Plans ?? []).reduce((sum, child) => sum + scans(child), 0)
            );
          }
          assert.equal(scans(explained.rows[0]['QUERY PLAN'][0].Plan), 0);
        }
        return rows;
      } finally {
        await db.query('RESET ROLE');
      }
    }
    await db.query('UPDATE profit_thresholds SET enabled=false WHERE tenant_id=$1', [tenant]);
    assert.deepEqual(await read('all', 0), []);
    await db.query('UPDATE profit_thresholds SET enabled=true WHERE tenant_id=$1', [tenant]);
    assert.deepEqual(await read('all', 0), []);
    await db.query(
      "INSERT INTO profit_thresholds(tenant_id,scope,job_id,margin_basis_points) VALUES($1,'job',$2,100)",
      [tenant, first]
    );
    assert.deepEqual(await read('all', 1), []);
    await db.query(
      "INSERT INTO profit_thresholds(tenant_id,scope,job_type,margin_basis_points) VALUES($1,'job_type','survey',7500)",
      [tenant]
    );
    assert.deepEqual(
      (await read('all', 2)).map((r) => r.id),
      [second]
    );
    assert.deepEqual(await read('own', 1), []);
    assert.deepEqual(await read('all', 1, first), []);
    assert.deepEqual(
      (await read('all', 1, second)).map((r) => [r.id, r.thresholdBps]),
      [[second, 7500]]
    );
    await db.query(
      "INSERT INTO profit_thresholds(tenant_id,scope,margin_basis_points) VALUES($1,'account',1500)",
      [tenant]
    );
    assert.deepEqual(await read('all', 1, first), []);
    assert.deepEqual(
      (await read('all', 1, second)).map((r) => r.thresholdBps),
      [7500]
    );
    t.diagnostic(
      '256 one-offs; cost evaluations: unrelated type 0, one job rule 1, three matching type jobs including one archived 2, own-only 1.'
    );
  } finally {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  }
});
