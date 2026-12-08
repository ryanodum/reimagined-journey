'use client';
import { useState } from 'react';
import QuoteSignature, { type SignatureStrokes } from '../../../packages/ui/src/QuoteSignature';
import { cash, type Overview } from './model';
type Order = NonNullable<Overview['changeOrders']>[number];
export function ChangeOrder({
  order: o,
  disabled,
  respond,
}: {
  order: Order;
  disabled: boolean;
  respond: (input: object) => Promise<void>;
}) {
  const [draw, setDraw] = useState(false),
    [strokes, setStrokes] = useState<SignatureStrokes>([]),
    [decline, setDecline] = useState(false);
  const money = (amount: string | null) => (amount === null ? '—' : cash(amount, o.currency));
  const delta = (BigInt(o.totalDeltaMinor) > 0n ? '+' : '') + money(o.totalDeltaMinor);
  return (
    <article className="change-order" id={'change-order-' + o.id}>
      <h3>
        {o.number} · {o.title}
      </h3>
      <p>{o.scopeSummary}</p>
      <table>
        <caption>Scope and pricing</caption>
        <thead>
          <tr>
            <th>Item</th>
            <th>Before</th>
            <th>After</th>
          </tr>
        </thead>
        <tbody>
          {o.lines.map((l, i) => (
            <tr key={i}>
              <th>
                {l.description} ({l.action})
              </th>
              <td>
                {l.action === 'add' ? (
                  'New item'
                ) : l.originalLineTotalMinor === null ? (
                  'Original price unavailable'
                ) : (
                  <>
                    {money(l.originalUnitPriceMinor)} each · {money(l.originalLineTotalMinor)} total
                  </>
                )}
              </td>
              <td>
                {l.action === 'remove' ? (
                  'Removed'
                ) : (
                  <>
                    {money(l.revisedUnitPriceMinor)} each · {money(l.revisedLineTotalMinor)} total
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        <strong>Contract total</strong>{' '}
        {o.originalTotalMinor === null
          ? 'Change ' + delta
          : 'Original ' +
            money(o.originalTotalMinor) +
            ' → New ' +
            money(o.revisedTotalMinor) +
            ' (' +
            delta +
            ')'}
      </p>
      <p>
        {o.status === 'sent' ? 'Awaiting your approval' : o.status} ·{' '}
        <a href={'/api/hub/changeOrderPdf?id=' + o.id} download>
          Download PDF
        </a>
      </p>
      {o.status === 'sent' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            if (decline) {
              void respond({
                action: 'declined',
                reason: String(data.get('reason') ?? '').trim() || undefined,
              });
              return;
            }
            const name = String(data.get('name')).trim();
            void respond({
              action: 'approved',
              name,
              ...(draw ? {method:'drawn',strokes} : {method:'typed',signature:name}),
              consent: true,
            });
          }}
        >
          <fieldset disabled={disabled}>
            {decline ? (
              <>
                <legend>Decline this change order?</legend>
                <label>
                  Reason (optional)
                  <textarea name="reason" maxLength={500} />
                </label>
                <button>Confirm decline</button>
                <button type="button" onClick={() => setDecline(false)}>
                  Go back
                </button>
              </>
            ) : (
              <>
                <legend>Approve the revised scope and price</legend>
                <label>
                  Full name
                  <input name="name" required maxLength={160} />
                </label>
                <label>
                  Signature method
                  <select value={draw ? 'draw' : 'type'} onChange={(e) => setDraw(e.target.value === 'draw')}>
                    <option value="type">Use my typed name</option>
                    <option value="draw">Draw my signature</option>
                  </select>
                </label>
                {draw && <QuoteSignature disabled={disabled} strokes={strokes} onChange={setStrokes} />}
                <label>
                  <input type="checkbox" required /> I agree to the revised scope and price.
                </label>
                <button disabled={draw && !strokes.some((s) => s.length > 1)}>Sign and approve</button>
                <button type="button" onClick={() => setDecline(true)}>
                  Decline
                </button>
              </>
            )}
          </fieldset>
        </form>
      )}
    </article>
  );
}
