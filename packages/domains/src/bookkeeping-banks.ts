import { providerSession, sessionTransaction } from './provider-session.ts';
import { randomUUID, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { bookCommand, bookCheck, type BookContext } from './bookkeeping-access.ts';
import { bad, lost, conflict, id, note, day } from './workforce-access.ts';
import { readBank, type BankChange } from '../../connectors/src/book-bank.ts';
import { finalizeBankCategories } from './bookkeeping-cases.ts';
import { bookClassifier, type CategoryOption } from '../../connectors/src/book-classifier.ts';

function key() {
  const k = process.env.FSM_BOOK_BANK_KEY ?? '';
  if (!/^[a-f\d]{64}$/i.test(k))
    return bad('Bookkeeping bank credentials require a configured 256-bit encryption key.');
  return Buffer.from(k, 'hex');
}
function seal(mode: string, tenant: string, item: string, secret: string) {
  if (mode === 'simulator') return Buffer.from(secret);
  const iv = randomBytes(12),
    c = createCipheriv('aes-256-gcm', key(), iv);
  c.setAAD(Buffer.from(tenant + '/' + item));
  return Buffer.concat([iv, c.update(secret, 'utf8'), c.final(), c.getAuthTag()]);
}
function open(mode: string, tenant: string, item: string, bytes: Buffer) {
  if (mode === 'simulator') return bytes.toString();
  const c = createDecipheriv('aes-256-gcm', key(), bytes.subarray(0, 12));
  c.setAAD(Buffer.from(tenant + '/' + item));
  c.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([c.update(bytes.subarray(12, -16)), c.final()]).toString();
}
export async function createBookLink(db: PoolClient, c: BookContext, i: { commandId: string; mode: string }) {
  bookCheck(c, 'BK-02', true);
  if (!c.member) return bad('A subscriber administrator must authorize bank connections.');
  return bookCommand(db, c, 'feed.link', i, async () => {
    const challenge = randomUUID(),
      r = readBank(i.mode, db, c.tenant, challenge),
      link = await r.link(challenge);
    await db.query(
      "INSERT INTO book_link_challenges(tenant_id,id,engagement_id,requested_by,mode,expires_at,encrypted_link) VALUES($1,$2,$3,$4,$5,now()+interval '25 minutes',$6)",
      [c.tenant, challenge, c.engagement, c.member, i.mode, seal(i.mode, c.tenant, challenge, link)]
    );
    return { id: challenge, mode: i.mode, linkToken: link };
  });
}
export async function finishBookLink(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; challengeId: string; publicToken: string; linkSessionId: string }
) {
  bookCheck(c, 'BK-02', true);
  return bookCommand(db, c, 'feed.exchange', i, async () => {
    const ch = (
      await db.query(
        'SELECT id,mode,encrypted_link FROM book_link_challenges WHERE tenant_id=$1 AND id=$2 AND engagement_id=$3 AND requested_by=$4 AND used_at IS NULL AND expires_at>now() FOR UPDATE',
        [c.tenant, id(i.challengeId), c.engagement, c.member]
      )
    ).rows[0];
    if (!ch) return lost('Bank connection request expired.');
    const link = open(ch.mode, c.tenant, ch.id, ch.encrypted_link),
      rail = readBank(ch.mode, db, c.tenant, ch.id),
      out = await rail.exchange(link, note(i.publicToken, 1000), note(i.linkSessionId, 1000));
    await db.query(
      'INSERT INTO book_bank_items(tenant_id,id,engagement_id,mode,external_item,secret_envelope,authorized_by) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [
        c.tenant,
        ch.id,
        c.engagement,
        ch.mode,
        out.external,
        seal(ch.mode, c.tenant, ch.id, out.access),
        c.member,
      ]
    );
    const accounts = await rail.accounts(out.access);
    if (!accounts.length)
      return conflict('The institution did not return a supported USD bank or card account.');
    for (const a of accounts) {
      const chart = (
        await db.query(
          'INSERT INTO chart_accounts(tenant_id,code,name,kind,cash_flow_category) VALUES($1,$2,$3,$4,$5) RETURNING id',
          [
            c.tenant,
            'BANK-' + randomUUID(),
            a.name,
            a.type === 'credit' ? 'liability' : 'asset',
            a.type === 'credit' ? 'financing' : 'cash',
          ]
        )
      ).rows[0];
      await db.query(
        'INSERT INTO bank_feeds(tenant_id,engagement_id,institution,external_account_ref,read_credential_ref,account_id,balance_minor,currency,bank_item_id,feed_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [
          c.tenant,
          c.engagement,
          a.name,
          a.external,
          'bank_item:' + ch.id,
          chart.id,
          a.balanceMinor,
          a.currency,
          ch.id,
          a.type,
        ]
      );
    }
    await db.query(
      'UPDATE book_link_challenges SET used_at=now(),encrypted_link=NULL WHERE tenant_id=$1 AND id=$2',
      [c.tenant, ch.id]
    );
    return { itemId: ch.id, accounts: accounts.length };
  });
}
async function itemFor(db: PoolClient, c: BookContext, itemId: string) {
  return (
    (
      await db.query(
        'SELECT * FROM book_bank_items WHERE tenant_id=$1 AND id=$2 AND engagement_id=$3 AND disconnected_at IS NULL FOR UPDATE',
        [c.tenant, id(itemId), c.engagement]
      )
    ).rows[0] ?? lost('Linked bank feed unavailable.')
  );
}
export async function simulateBookFeed(
  db: PoolClient,
  c: BookContext,
  i: {
    commandId: string;
    itemId: string;
    feedId: string;
    kind: 'added' | 'modified' | 'removed' | 'error' | 'recover';
    ref: string;
    date: string;
    memo: string;
    amountMinor: string;
    category?: string;
  }
) {
  bookCheck(c, 'BK-02', true);
  return bookCommand(db, c, 'feed.simulate', i, async () => {
    const row = await itemFor(db, c, i.itemId);
    if (row.mode !== 'simulator' || process.env.NODE_ENV === 'production')
      return bad('Local institution controls are unavailable.');
    const feed = (
      await db.query(
        'SELECT external_account_ref,currency FROM bank_feeds WHERE tenant_id=$1 AND bank_item_id=$2 AND id=$3 AND disconnected_at IS NULL',
        [c.tenant, row.id, id(i.feedId)]
      )
    ).rows[0];
    if (!feed) return lost('Bank account unavailable.');
    if (i.kind === 'recover') {
      await db.query("DELETE FROM book_sim_changes WHERE tenant_id=$1 AND bank_item_id=$2 AND kind='error'", [
        c.tenant,
        row.id,
      ]);
      return { recovered: true };
    }
    if (!['added', 'modified', 'removed', 'error'].includes(i.kind) || !/^-?\d{1,18}$/.test(i.amountMinor))
      return bad('Invalid bank simulator change.');
    const v: BankChange = {
      ref: note(i.ref, 200),
      account: feed.external_account_ref,
      date: day(i.date),
      memo: note(i.memo, 300),
      amountMinor: i.amountMinor,
      category: note(i.category, 80),
      pending: false,
      currency: feed.currency,
    };
    if (!v.ref) return bad('An institution transaction reference is required.');
    await db.query('INSERT INTO book_sim_changes(tenant_id,bank_item_id,kind,payload) VALUES($1,$2,$3,$4)', [
      c.tenant,
      row.id,
      i.kind,
      JSON.stringify(v),
    ]);
    return { ref: v.ref, kind: i.kind };
  });
}
export async function synchronizeBookItem(caller: PoolClient, t: string, item: string) {
  return providerSession(caller,t,'bank/'+item,db=>syncBankPages(db,t,item));
}
async function syncBankPages(db:PoolClient,t:string,item:string) {
  const authorizedItem = async () => (
    await db.query(
      "SELECT b.* FROM book_bank_items b JOIN bookkeeping_engagements e ON(e.tenant_id,e.id)=(b.tenant_id,b.engagement_id) AND e.setup_state<>'ended' JOIN members m ON(m.tenant_id,m.id)=(b.tenant_id,b.authorized_by) AND m.state='active' AND m.role_key IN('owner','admin') WHERE b.tenant_id=$1 AND b.id=$2 AND b.disconnected_at IS NULL AND EXISTS (SELECT FROM tenants t JOIN subscriptions s ON s.tenant_id=t.id JOIN addon_subscriptions a ON a.tenant_id=t.id WHERE t.id=b.tenant_id AND t.access_state=\'open\' AND t.country=\'US\' AND t.channel=\'direct\' AND s.state=\'paid\' AND s.valid_during @> now() AND a.addon=\'bookkeeping\' AND a.effective_during @> now())",
      [t, id(item)]
    )
  ).rows[0];
  const row=await authorizedItem();
  if (!row) return lost('Bank connection authorization changed.');
  const feeds = (
    await db.query(
      'SELECT id,external_account_ref,currency FROM bank_feeds WHERE tenant_id=$1 AND bank_item_id=$2 AND disconnected_at IS NULL',
      [t, row.id]
    )
  ).rows;
  const rail = readBank(row.mode, db, t, row.id),
    access = open(row.mode, t, row.id, row.secret_envelope);
  const chart = (
    await db.query<CategoryOption>(
      "SELECT id,code,name,kind FROM chart_accounts WHERE tenant_id=$1 AND active AND kind IN('income','expense') ORDER BY code",
      [t]
    )
  ).rows;
  let cursor = row.cursor,
    more = true,
    added = 0,
    updated = 0,
    removed = 0,
    pages = 0;
  while (more && pages++<8) {
    const page = await rail.sync(access, cursor);
    if (page.more && cursor === page.cursor) throw Error('Institution pagination did not advance.');
    const classify:{id:string;change:BankChange}[]=[];
    await sessionTransaction(db,async () => {
      await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE',[t]);
      if ((await authorizedItem())?.cursor!==cursor) return conflict('Bank connection changed during import.');
      for (const v of [...page.added, ...page.modified]) {
        const feed = feeds.find((f) => f.external_account_ref === v.account);
        if (!feed || v.pending) continue;
        const previous = (
          await db.query(
             `SELECT b.state,b.amount_minor::text,b.memo,b.auto_source_category,to_char(coalesce(b.reviewed_bank_date,b.effective_on),'YYYY-MM-DD') reviewed_day,b.id,
                   j.event_type='bank.auto_categorized' AS automatic
               FROM bank_transactions b LEFT JOIN journal_entries j ON (j.tenant_id,j.id)=(b.tenant_id,b.entry_id)
               WHERE b.tenant_id=$1 AND b.feed_id=$2 AND b.external_ref=$3 FOR UPDATE OF b`,
            [t, feed.id, v.ref]
          )
        ).rows[0];
        if (previous && ['posted', 'matched'].includes(previous.state)) {
          const changed =
            BigInt(previous.amount_minor) !== BigInt(v.amountMinor) || previous.reviewed_day !== v.date ||
            ('currency' in v && v.currency !== feed.currency) ||
            (previous.automatic && (previous.memo !== note(v.memo, 1000) ||
              (previous.auto_source_category ?? '') !== (v.category ?? '')));
          await db.query(
            'UPDATE bank_transactions SET needs_amendment=$3,source_snapshot=$4,removed_at=NULL WHERE tenant_id=$1 AND id=$2',
            [t, previous.id, changed, JSON.stringify(v)]
          );
          if (changed)
            await db.query(
              "INSERT INTO book_tasks(tenant_id,engagement_id,transaction_id,audience,description,state) SELECT $1,$2,$3,'bookkeeper','Reconcile a bank correction to a posted transaction.','open' WHERE NOT EXISTS(SELECT FROM book_tasks WHERE tenant_id=$1 AND transaction_id=$3 AND state='open')",
              [t, row.engagement_id, previous.id]
            );
          else
            await db.query(
              "UPDATE book_tasks SET state='resolved',resolved_at=now(),resolution_reason='The latest bank record agrees with the reviewed transaction.' WHERE tenant_id=$1 AND transaction_id=$2 AND audience='bookkeeper' AND state<>'resolved'",
              [t, previous.id]
            );
        } else {
          const inserted=await db.query(
            `INSERT INTO bank_transactions(tenant_id,feed_id,external_ref,effective_on,memo,amount_minor,suggested_category_id,model_version,confidence,state,source_snapshot)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(tenant_id,feed_id,external_ref) DO UPDATE SET effective_on=EXCLUDED.effective_on,memo=EXCLUDED.memo,amount_minor=EXCLUDED.amount_minor,
      suggested_category_id=EXCLUDED.suggested_category_id,confidence=EXCLUDED.confidence,model_version=EXCLUDED.model_version,source_snapshot=EXCLUDED.source_snapshot,removed_at=NULL,
      state=CASE WHEN bank_transactions.state='escalated' AND bank_transactions.removed_at IS NULL THEN 'escalated' ELSE EXCLUDED.state END RETURNING id`,
            [
              t,
              feed.id,
              v.ref,
              day(v.date),
              note(v.memo, 1000),
              v.amountMinor,
              null, null, null, 'imported',
              JSON.stringify(v),
            ]
          );
          classify.push({id:inserted.rows[0].id,change:v});
        }
        if (previous) updated++;
        else added++;
      }
      for (const ref of page.removed) {
        const rows = (
          await db.query(
            `UPDATE bank_transactions x SET removed_at=now(),needs_amendment=state IN('posted','matched') FROM bank_feeds f WHERE(f.tenant_id,f.id)=(x.tenant_id,x.feed_id) AND f.tenant_id=$1 AND f.bank_item_id=$2 AND x.external_ref=$3 RETURNING x.id,x.needs_amendment`,
            [t, row.id, ref]
          )
        ).rows;
        for (const x of rows.filter((x) => x.needs_amendment))
          await db.query(
            "INSERT INTO book_tasks(tenant_id,engagement_id,transaction_id,audience,description,state) SELECT $1,$2,$3,'bookkeeper','Reconcile a removed bank transaction against posted books.','open' WHERE NOT EXISTS(SELECT FROM book_tasks WHERE tenant_id=$1 AND transaction_id=$3 AND state='open')",
            [t, row.engagement_id, x.id]
          );
        const unposted = rows.filter((x) => !x.needs_amendment).map((x) => x.id);
        if (unposted.length)
          await db.query(
            "UPDATE book_tasks SET state='resolved',resolved_at=now(),resolution_reason='The institution removed this unposted transaction.' WHERE tenant_id=$1 AND transaction_id=ANY($2::uuid[]) AND state<>'resolved'",
            [t, unposted]
          );
        removed += rows.length;
      }
      await db.query("UPDATE book_bank_items SET cursor=$3,sync_error=NULL,due_at=now() WHERE tenant_id=$1 AND id=$2",[t,item,page.cursor]);
    });
    const classifier=bookClassifier();
    for (const {id,change} of classify) {
      let suggestion: Awaited<ReturnType<typeof classifier.suggest>> | null = null;
      try {
        suggestion = await classifier.suggest(
          { memo: note(change.memo, 1000), category: note(change.category ?? '', 80), amountMinor: change.amountMinor },
          chart,
        );
      } catch {
        suggestion = null;
      }
      if (!suggestion) continue;
      await db.query(`UPDATE bank_transactions SET suggested_category_id=$3,model_version=$4,confidence=$5,
        state=CASE WHEN state='imported' AND $3::uuid IS NOT NULL AND $5::numeric>=0.85 THEN 'suggested' ELSE state END
        WHERE tenant_id=$1 AND id=$2 AND state IN ('imported','escalated') AND removed_at IS NULL AND source_snapshot=$6::jsonb`,
        [t,id,suggestion.accountId,suggestion.model,suggestion.confidence,JSON.stringify(change)]);
    }
    cursor = page.cursor;
    more = page.more;
  }
  const balances=more ? [] : await rail.accounts(access);
  await sessionTransaction(db,async () => {
    await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE',[t]);
    if ((await authorizedItem())?.cursor!==cursor) return conflict('Bank connection changed during import.');
    await finalizeBankCategories(db,t,item,row.engagement_id);
    for (const acc of balances) await db.query(
      'UPDATE bank_feeds SET balance_minor=$4,last_cursor=$5 WHERE tenant_id=$1 AND bank_item_id=$2 AND external_account_ref=$3',
      [t,item,acc.external,acc.balanceMinor,cursor]);
    await db.query("UPDATE book_bank_items SET due_at=CASE WHEN $3 THEN now() ELSE now()+interval '4 hours' END WHERE tenant_id=$1 AND id=$2",[t,item,more]);
  });
  return { added, updated, removed, cursor };
}
export async function refreshBookFeed(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; itemId: string }
) {
  bookCheck(c, 'BK-02', true);
  await itemFor(db,c,i.itemId);
  return providerSession(db,c.tenant,'bank/'+i.itemId,async session => {
    const receipt = (await session.query('SELECT FROM book_commands WHERE tenant_id=$1 AND id=$2',[c.tenant,id(i.commandId)])).rowCount;
    const result = receipt ? undefined : await syncBankPages(session,c.tenant,i.itemId);
    return sessionTransaction(session,()=>bookCommand(session,c,'feed.refresh',i,async()=>result));
  });
}
export async function disconnectBookFeed(
  db: PoolClient,
  c: BookContext,
  i: { commandId: string; itemId: string }
) {
  bookCheck(c, 'BK-02', true);
  return bookCommand(db, c, 'feed.disconnect', i, async () => {
    const row = await itemFor(db, c, i.itemId);
    await readBank(row.mode, db, c.tenant, row.id).disconnect(
      open(row.mode, c.tenant, row.id, row.secret_envelope)
    );
    await db.query(
      "UPDATE book_bank_items SET disconnected_at=now(),secret_envelope=''::bytea WHERE tenant_id=$1 AND id=$2",
      [c.tenant, row.id]
    );
    await db.query('UPDATE bank_feeds SET disconnected_at=now() WHERE tenant_id=$1 AND bank_item_id=$2', [
      c.tenant,
      row.id,
    ]);
    return { disconnected: true };
  });
}
