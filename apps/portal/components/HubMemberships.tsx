'use client';
import { calendarDay, cash, hubApi, type Overview } from './model';
export function HubMemberships({
  hub,
  run,
  refresh, bookVisit,
}: {
  hub: Overview;
  run: (fn: () => Promise<void>) => Promise<void>;
  bookVisit:(service:{id:string;name:string})=>void;
  refresh: () => Promise<unknown>;
}) {
  if (!hub.memberships?.length && !hub.membershipChoices?.offers.length) return null;
  return (
    <section className="panel" id="memberships">
      <h2>Service memberships</h2>
      {hub.membershipChoices?.offers.map((offer) => (
        <article key={offer.id}>
          <h3>{offer.name}</h3>
          <p>{offer.description}</p>
          <p>
            {cash(offer.feeMinor, offer.currency)} · {offer.renewalLabel} · Benefit reset schedule · {offer.benefitLabel}
          </p>
          {offer.benefits.map((b) => (
            <p key={b.id}>
              {b.includedQuantity} × {b.serviceName}
            </p>
          ))}
          {hub.membershipChoices?.canManage &&
            (hub.membershipChoices.methods.length ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  if (!window.confirm('Charge '+cash(offer.feeMinor,offer.currency)+' to your selected card for '+offer.name+'? '+
                    (f.has('renew') ? 'Automatic renewal: '+offer.renewalLabel.toLowerCase()+'.' : 'Automatic renewal is off.'))) return;
                  void run(async () => {
                    await hubApi('manageMembership', {
                      expectedFeeMinor:offer.feeMinor,expectedCurrency:offer.currency,expectedPeriod:offer.renewalPeriod,
                      action: 'enroll',
                      requestId: crypto.randomUUID(),
                      offerId: offer.id,
                      paymentMethodId: f.get('method'),
                      autoRenew: f.has('renew'),
                    });
                    await refresh();
                  });
                }}
              >
                <label>
                  Pay with{' '}
                  <select name="method">
                    {hub.membershipChoices.methods.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <input type="checkbox" name="renew" defaultChecked /> Automatically renew
                </label>
                <button>Enroll &amp; charge {cash(offer.feeMinor,offer.currency)} · {offer.renewalLabel}</button>
              </form>
            ) : (
              <p>Add a saved card in your wallet to enroll.</p>
            ))}
        </article>
      ))}
      {hub.memberships?.map((m) => (
        <article key={m.id}>
          <h3>{m.name}</h3>
          <p>
            {m.state==='past_due' ? 'Payment past due' : m.state[0].toUpperCase()+m.state.slice(1)} &middot; {m.autoRenew && m.state !== 'canceled' ? 'Renews' : 'Ends'} {calendarDay(m.renewsOn)}
          </p>
          {m.discountMode === 'percent' && (
            <p>
              Member discount {m.discountBps / 100}%
              {m.discountCategoryName && ' on ' + m.discountCategoryName}
            </p>
          )}
          {m.discountMode === 'fixed' && (
            <p>
              Fixed savings of {cash(m.discountFixedMinor, m.currency)}
              {m.discountCategoryName && ' on ' + m.discountCategoryName}
            </p>
          )}
          {m.priorityBooking && m.state === 'active' && <p>Priority booking included</p>}
          {m.benefits.map((b) => (
            <p key={b.id}>
              {b.serviceName} &middot; {b.remainingQuantity} of {b.includedQuantity} included visits remaining
            </p>
          ))}
          {m.reminders?.filter(r => ['pending', 'sent', 'failed'].includes(r.status)).map(r => {
            const benefit=m.benefits.find(b=>b.id===r.benefitId);
            return <p key={r.id}>{benefit?.serviceName ?? 'Service benefit'} due {calendarDay(r.dueOn)}{' '}
              {hub.forms.length>0 && !hub.preview && benefit && <button onClick={()=>bookVisit({id:benefit.serviceId,name:benefit.serviceName})}>Book this visit</button>}</p>;
          })}
          {m.equipmentIds.map((id) => (
            <p key={id}>{hub.equipment?.find((e) => e.id === id)?.model}</p>
          ))}
          {hub.membershipChoices?.canManage && ['active', 'paused', 'past_due'].includes(m.state) && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={m.autoRenew}
                  onChange={(e) => {
                    const autoRenew = e.target.checked;
                    if (!window.confirm((autoRenew ? 'Turn on' : 'Turn off')+' automatic renewal for '+m.name+'?')) return;
                    void run(async () => {
                      await hubApi('manageMembership', {
                        requestId: crypto.randomUUID(),
                        action: 'renew',
                        membershipId: m.id,
                        autoRenew,
                      });
                      await refresh();
                    });
                  }}
                />{' '}
                Auto-renew
              </label>
              {m.autoCharge && ['active','past_due'].includes(m.state) && !!hub.membershipChoices.methods.length && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const method = new FormData(e.currentTarget).get('method');
                    void run(async () => {
                      await hubApi('manageMembership', {
                        requestId: crypto.randomUUID(),
                        action: m.state === 'active' ? 'change_card' : 'retry',
                        membershipId: m.id,
                        paymentMethodId: method,
                      });
                      await refresh();
                    });
                  }}
                >
                  <label>
                    Payment card{' '}
                    <select name="method" required>
                      {hub.membershipChoices.methods.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button>{m.state === 'active' ? 'Update payment card' : 'Retry payment'}</button>
                </form>
              )}
              <button
                onClick={() =>
                  void run(async () => {
                    const remaining=m.benefits.filter(b=>Number(b.remainingQuantity)>0)
                      .map(b=>b.remainingQuantity+' × '+b.serviceName).join(', ');
                    if(!window.confirm('Cancel '+m.name+'? '+(remaining ? 'You will lose these remaining visits: '+remaining+'.' : 'Your membership benefits will end.'))) return;
                    await hubApi('manageMembership', {
                      requestId: crypto.randomUUID(),
                      action: 'cancel',
                      membershipId: m.id,
                    });
                    await refresh();
                  })
                }
              >
                Cancel membership
              </button>
            </>
          )}
        </article>
      ))}
    </section>
  );
}
