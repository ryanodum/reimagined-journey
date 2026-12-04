import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlaidReadOnlyBank } from '../../connectors/src/book-bank.ts';
import { LocalBookClassifier, OpenAIBookClassifier } from '../../connectors/src/book-classifier.ts';

test('Plaid consent, account polarity and paginated read-only import use the real wire contract', async (t) => {
  const prev = [process.env.PLAID_CLIENT_ID, process.env.PLAID_SECRET, process.env.FSM_PLAID_ENV];
  process.env.PLAID_CLIENT_ID = 'fixture-id';
  process.env.PLAID_SECRET = 'fixture-secret';
  process.env.FSM_PLAID_ENV = 'sandbox';
  try {
    const paths: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
      const path = new URL(url).pathname;
      paths.push(path);
      assert.equal(new URL(url).hostname, 'sandbox.plaid.com');
      assert.equal(opts.method, 'POST');
      const body = JSON.parse(String(opts.body));
      let result = {};
      if (path === '/link/token/create') {
        assert.deepEqual(body.products, ['transactions']);
        result = { link_token: 'link' };
      } else if (path === '/link/token/get')
        result = {
          link_sessions: [
            { link_session_id: 'session', results: { item_add_results: [{ public_token: 'p-token' }] } },
          ],
        };
      else if (path === '/item/public_token/exchange') result = { access_token: 'access', item_id: 'i1' };
      else if (path === '/accounts/get')
        result = {
          accounts: [
            {
              account_id: 'cash',
              type: 'depository',
              name: 'Checking',
              balances: { iso_currency_code: 'USD', current: 1087.05 },
            },
            {
              account_id: 'card',
              type: 'credit',
              name: 'Credit',
              balances: { iso_currency_code: 'USD', current: 31.2 },
            },
          ],
        };
      else if (path === '/transactions/sync') {
        assert.equal(body.cursor, 'old');
        result = {
          added: [
            {
              transaction_id: 'merchant',
              account_id: 'cash',
              date: '2025-01-02',
              name: 'Supplies',
              amount: 10.56,
              pending: false,
              iso_currency_code: 'USD',
            },
          ],
          modified: [],
          removed: [{ transaction_id: 'removed' }],
          has_more: true,
          next_cursor: 'next',
        };
      } else assert.equal(path, '/item/remove');
      return Response.json(result);
    });
    const bank = new PlaidReadOnlyBank();
    assert.equal(await bank.link('tenant/case'), 'link');
    await assert.rejects(bank.exchange('link', 'other', 'session'), /does not match/);
    assert.deepEqual(await bank.exchange('link', 'p-token', 'session'), { access: 'access', external: 'i1' });
    const balances = await bank.accounts('access');
    assert.deepEqual(
      balances.map((acc) => acc.balanceMinor),
      ['108705', '-3120']
    );
    const page = await bank.sync('access', 'old');
    assert.equal(page.added[0].amountMinor, '-1056');
    assert.equal(page.added[0].currency, 'USD');
    assert.equal(page.more, true);
    assert.equal(page.cursor, 'next');
    assert.deepEqual(page.removed, ['removed']);
    await bank.disconnect('access');
    assert.equal(paths.filter((path) => path === '/item/public_token/exchange').length, 1);
  } finally {
    for (const [i, k] of ['PLAID_CLIENT_ID', 'PLAID_SECRET', 'FSM_PLAID_ENV'].entries()) {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    }
  }
});
test('OpenAI suggested categories are validated against this case chart and confidence must be within the model contract', async (t) => {
  const prev = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'local-contract';
  try {
    let accountId = 'forged', confidence = 0.92;
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      const payload = JSON.parse(String(options.body));
      assert.equal(payload.response_format.type, 'json_object');
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ accountId, confidence }) } }],
      });
    });
    const rail = new OpenAIBookClassifier(),
      tx = { memo: 'Rent', category: '', amountMinor: '-1300' },
      accounts = [{ id: 'allowed', kind: 'expense', name: 'Rent', code: 'RENT' }];
    assert.equal((await rail.suggest(tx, accounts)).accountId, null);
    accountId = 'allowed';
    assert.equal((await rail.suggest(tx, accounts)).confidence, 0.92);
    confidence = 92;
    assert.equal((await rail.suggest(tx, accounts)).accountId, null);
  } finally {
    if (prev === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prev;
  }
});

test('Local categorization leaves transfers, reimbursements and unrelated merchant names for review', async () => {
  const rail=new LocalBookClassifier();
  const chart=[{id:'rent',kind:'expense',name:'Rent',code:'BK-RENT'},
    {id:'supplies',kind:'expense',name:'Materials',code:'BK-SUP'}];
  for (const memo of ['Transfer for rent','Parent company','Supply reimbursement']) {
    const suggestion=await rail.suggest({memo,category:'',amountMinor:'-4500'},chart);
    assert.equal(suggestion.accountId,null);
  }
  assert.equal((await rail.suggest({memo:'Hardware supplies',category:'',amountMinor:'-4500'},chart)).accountId,'supplies');
});
