'use client';
import { cash, hubApi, type Overview } from './model';
export function HubMemberships({
  hub,
  run,
  refresh,
}: {
  hub: Overview;
  run: (fn: () => Promise<void>) => Promise<void>;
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
            {cash(offer.feeMinor, offer.currency)} every {offer.renewalPeriod} · Benefits reset every{' '}
            {offer.benefitPeriod ?? offer.renewalPeriod}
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
                  void run(async () => {
                    await hubApi('manageMembership', {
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
                <button>Enroll and charge saved card</button>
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
            {m.state} &middot; {m.autoRenew && m.state !== 'canceled' ? 'Renews' : 'Ends'} {m.renewsOn}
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
          {m.reminders?.filter(r => ['pending', 'sent', 'failed'].includes(r.status)).map(r => (
            <p key={r.id}>Service benefit due {r.dueOn}</p>
          ))}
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
