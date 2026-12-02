import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
test('Receptionist renewal uses clipped anniversaries without drifting from the original anchor', async () => {
  const pool = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
  try {
    for (const [anchor, now, first, last] of [
      ['2027-01-31', '2027-02-28T09:59:59Z', '2027-01-31', '2027-02-28'],
      ['2027-01-31', '2027-02-28T10:00:00Z', '2027-02-28', '2027-03-31'],
      ['2028-01-30', '2028-02-29T12:00:00Z', '2028-02-29', '2028-03-30'],
      ['2027-01-29', '2027-03-29T10:00:00Z', '2027-03-29', '2027-04-29']
    ]) {
      const result = await pool.query('SELECT * FROM fsm.receptionist_cycle_bounds($1,$2)', [
        anchor + 'T10:00:00Z',
        now
      ]);
      assert.equal(result.rows[0].starts_at.toISOString(), first + 'T10:00:00.000Z');
      assert.equal(result.rows[0].ends_at.toISOString(), last + 'T10:00:00.000Z');
    }
  } finally {
    await pool.end();
  }
});
