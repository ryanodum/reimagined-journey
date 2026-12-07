'use client';
import { useCallback, useEffect, useState } from 'react';
import { graph, message } from '../lib/staff';
import { useWorkspace } from './WorkspaceContext';
type Choice = { id: string; name: string };
type Choices = {
  currency: string;
  services: Choice[];
  categories: Choice[];
  methods: Choice[];
  equipment: Choice[];
};
type Offer = {
  id: string;
  code: string;
  name: string;
  description: string | null;
  benefitPeriod: string | null;
  renewalPeriod: string;
  currency: string;
  feeMinor: string;
  discountMode: string;
  discountBps: number;
  discountFixedMinor: string;
  discountCategoryId: string | null;
  priorityBooking: boolean;
  active: boolean;
  benefits: { id: string; serviceId: string; includedQuantity: string }[];
};
type Member = {
  id: string;
  name: string;
  state: string;
  renewsOn: string;
  benefits: { id: string; remainingQuantity: string }[];
  equipmentIds: string[];
};
function intervalMonths(period: string) {
  return Number(period.match(/(\d+) years?/)?.[1] ?? 0) * 12 + Number(period.match(/(\d+) mons?/)?.[1] ?? 0);
}
export function MembershipsPanel({ clientId }: { clientId?: string }) {
  const { role } = useWorkspace(),
    [planId, setPlanId] = useState(''),
    [choices, setChoices] = useState<Choices>(),
    [offers, setOffers] = useState<Offer[]>(),
    [members, setMembers] = useState<Member[]>([]),
    [error, setError] = useState('');
  const refresh = useCallback(async () => {
    const r = await graph<{
      membershipChoices: Choices;
      listMembershipOffers: Offer[];
      listClientMemberships: Member[];
    }>(
      `query($c:ID${clientId ? '!' : ''}){
        membershipChoices(clientId:$c){currency services{id name} categories{id name} methods{id name} equipment{id name}}
        listMembershipOffers{id code name description active renewalPeriod benefitPeriod currency feeMinor discountMode discountBps
          discountFixedMinor discountCategoryId priorityBooking benefits{id serviceId includedQuantity}}
        ${clientId ? 'listClientMemberships(clientId:$c){id name state renewsOn equipmentIds benefits{id remainingQuantity}}' : ''}
      }`,
      { c: clientId },
    );
    setChoices(r.membershipChoices);
    setOffers(r.listMembershipOffers);
    setMembers(r.listClientMemberships ?? []);
  }, [clientId]);
  useEffect(() => {
    void refresh().catch((e) => {
      setOffers(undefined);
      setError(message(e));
    });
  }, [refresh]);
  async function save(op: string, type: string, input: object, withRequestId = true) {
    try {
      setError('');
      await graph('mutation($i:' + type + '!){' + op + '(input:$i){id}}', {
        i: { ...(withRequestId ? { requestId: crypto.randomUUID() } : {}), ...input },
      });
      await refresh();
    } catch (e) {
      setError(message(e));
    }
  }
  if (!offers || !choices) return !clientId && error ? <p role="alert">{error}</p> : null;
  const plan = offers.find((o) => o.id === planId && o.active);
  const options = (items: Choice[]) =>
    items.map((c) => (
      <option key={c.id} value={c.id}>
        {c.name}
      </option>
    ));
  return (
    <section className="panel">
      <h2>{clientId ? 'Memberships' : 'Service plan offers'}</h2>
      {clientId && <a href="/memberships">Membership workspace</a>}
      {error && <p role="alert">{error}</p>}
      {members.map((m) => (
        <article key={m.id}>
          <h3>{m.name}</h3>
          <p>
            {m.state} · Renews {m.renewsOn}
          </p>
          {m.benefits.map((b) => (
            <p key={b.id}>{b.remainingQuantity} included visits remaining</p>
          ))}
          {m.state === 'past_due' && choices.methods.length > 0 && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void save(
                  'recoverPastDueMembership',
                  'RecoverMembershipInput',
                  { membershipId: m.id, paymentMethodId: new FormData(e.currentTarget).get('method') },
                  false,
                );
              }}
            >
              <label>
                Retry with<select name="method">{options(choices.methods)}</select>
              </label>
              <button>Retry payment</button>
            </form>
          )}
          {choices.equipment.length > 0 && (
            <details>
              <summary>Covered equipment</summary>
              {choices.equipment.map((asset) => {
                const linked = m.equipmentIds.includes(asset.id);
                return (
                  <label key={asset.id}>
                    <input
                      type="checkbox"
                      checked={linked}
                      onChange={() =>
                        void save(
                          linked ? 'unlinkMembershipEquipment' : 'linkMembershipEquipment',
                          'MembershipEquipmentInput',
                          { membershipId: m.id, equipmentId: asset.id },
                          false,
                        )
                      }
                    />
                    {asset.name}
                  </label>
                );
              })}
            </details>
          )}
          {m.state === 'active' && (
            <button
              onClick={() => void save('pauseMembership', 'MembershipStateInput', { membershipId: m.id })}
            >
              Pause
            </button>
          )}
          {m.state === 'paused' && (
            <button
              onClick={() => void save('resumeMembership', 'MembershipStateInput', { membershipId: m.id })}
            >
              Resume
            </button>
          )}
          {['active', 'past_due', 'paused'].includes(m.state) && (
            <button
              onClick={() => void save('cancelMembership', 'MembershipStateInput', { membershipId: m.id })}
            >
              Cancel membership
            </button>
          )}
        </article>
      ))}
      {clientId && offers.some((o) => o.active) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void save('enrollClientMembership', 'EnrollMembershipInput', {
              clientId,
              offerId: f.get('offer'),
              startsOn: f.get('start'),
              autoRenew: f.has('autoRenew'),
              billInitialTerm: f.has('billInitialTerm'),
              autoCharge: !!f.get('method'),
              paymentMethodId: f.get('method') || null,
              equipmentIds: f.getAll('equipment'),
            });
          }}
        >
          <label>
            Plan
            <select name="offer">
              {offers
                .filter((o) => o.active)
                .map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Renewal payment
            <select name="method">
              <option value="">Invoice the client</option>
              {options(choices.methods)}
            </select>
          </label>
          {choices.equipment.map((e) => (
            <label key={e.id}>
              <input type="checkbox" name="equipment" value={e.id} />
              {e.name}
            </label>
          ))}
          <label>
            Starts on
            <input type="date" name="start" required />
          </label>
          <label>
            <input type="checkbox" name="autoRenew" defaultChecked /> Automatically renew
          </label>
          <label>
            <input type="checkbox" name="billInitialTerm" defaultChecked /> Bill initial term now
          </label>
          <p>Clear this option to begin billing at renewal.</p>
          <button>Enroll client</button>
        </form>
      )}
      {['admin', 'owner'].includes(role) &&
        offers
          .filter((o) => o.active)
          .map((o) => (
            <details key={o.id}>
              <summary>Manage {o.name}</summary>
              {o.benefits.map((b) => (
                <p key={b.id}>
                  {b.includedQuantity} &times;{' '}
                  {choices.services.find((s) => s.id === b.serviceId)?.name ?? 'service'}
                </p>
              ))}
              {choices.services.length > 0 && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    void save(
                      'upsertMembershipBenefit',
                      'MembershipBenefitInput',
                      {
                        offerId: o.id,
                        serviceId: f.get('service'),
                        includedQuantity: f.get('quantity'),
                        discountBps: Math.round(Number(f.get('discount')) * 100),
                      },
                      false,
                    );
                  }}
                >
                  <label>
                    Service<select name="service">{options(choices.services)}</select>
                  </label>
                  <label>
                    Included visits per term
                    <input name="quantity" type="number" min="0" required />
                  </label>
                  <label>
                    Service discount (%)
                    <input name="discount" type="number" min="0" max="100" step=".01" defaultValue="0" />
                  </label>
                  <button>Save benefit</button>
                </form>
              )}
              <button
                onClick={() =>
                  void save('archiveMembershipOffer', 'ArchiveMembershipInput', { offerId: o.id })
                }
              >
                Archive plan
              </button>
            </details>
          ))}
      {['admin', 'owner'].includes(role) && (
        <details>
          <summary>Service plan terms</summary>
          <label>
            Plan to edit
            <select value={plan?.id ?? ''} onChange={(e) => setPlanId(e.target.value)}>
              <option value="">Create a plan</option>
              {options(offers.filter((o) => o.active))}
            </select>
          </label>
          <form
            key={plan?.id ?? 'new'}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget),
                bps = Math.round(Number(f.get('discount')) * 100);
              void save(
                plan ? 'updateMembershipOffer' : 'createMembershipOffer',
                plan ? 'UpdateMembershipOfferInput' : 'MembershipOfferInput',
                {
                  ...(plan && { offerId: plan.id }),
                  code: f.get('code'),
                  name: f.get('name'),
                  description: f.get('description') || null,
                  renewalPeriod: f.get('period') === 'custom' ? f.get('months') + ' months' : f.get('period'),
                  benefitPeriod: f.get('benefitMonths') ? f.get('benefitMonths') + ' months' : null,
                  currency: f.get('currency'),
                  feeMinor: f.get('fee'),
                  discountMode: f.get('mode'),
                  discountBps: f.get('mode') === 'percent' ? bps : 0,
                  discountFixedMinor: f.get('mode') === 'fixed' ? String(f.get('fixed')) : '0',
                  discountCategoryId: f.get('category') || null,
                  priorityBooking: f.has('priority'),
                },
              );
            }}
          >
            <label>
              Plan name
              <input name="name" defaultValue={plan?.name} required />
            </label>
            <label>
              Description
              <textarea name="description" defaultValue={plan?.description ?? ''} />
            </label>
            <label>
              Plan code
              <input name="code" defaultValue={plan?.code} required />
            </label>
            <label>
              Billing interval
              <select
                name="period"
                defaultValue={
                  plan && !['1 mon', '3 mons', '1 year'].includes(plan.renewalPeriod)
                    ? 'custom'
                    : (plan?.renewalPeriod ?? '1 mon')
                }
              >
                <option value="1 mon">Monthly</option>
                <option value="3 mons">Quarterly</option>
                <option value="1 year">Annual</option>
                <option value="custom">Custom months</option>
              </select>
            </label>
            <label>
              Custom billing interval in months
              <input
                name="months"
                type="number"
                min="1"
                defaultValue={plan ? intervalMonths(plan.renewalPeriod) : 1}
              />
            </label>
            <label>
              Benefit reset interval in months (blank uses billing interval)
              <input
                name="benefitMonths"
                type="number"
                min="1"
                defaultValue={plan?.benefitPeriod ? intervalMonths(plan.benefitPeriod) : ''}
              />
            </label>
            <label>
              Currency
              <input
                name="currency"
                pattern="[A-Z]{3}"
                defaultValue={plan?.currency ?? choices.currency}
                required
              />
            </label>
            <label>
              Fee in minor units
              <input name="fee" type="number" min="0" defaultValue={plan?.feeMinor} required />
            </label>
            <label>
              Discount type
              <select name="mode" defaultValue={plan?.discountMode ?? 'none'}>
                <option>none</option>
                <option>percent</option>
                <option>fixed</option>
              </select>
            </label>
            <label>
              Applies to
              <select name="category" defaultValue={plan?.discountCategoryId ?? ''}>
                <option value="">All services</option>
                {options(choices.categories)}
              </select>
            </label>
            <label>
              Fixed savings in minor units
              <input name="fixed" type="number" min="0" defaultValue={plan?.discountFixedMinor ?? '0'} />
            </label>
            <label>
              Member discount (%)
              <input
                type="number"
                min="0"
                max="100"
                step=".01"
                name="discount"
                defaultValue={(plan?.discountBps ?? 0) / 100}
              />
            </label>
            <label>
              <input type="checkbox" name="priority" defaultChecked={plan?.priorityBooking} />
              Priority booking
            </label>
            <button>{plan ? 'Save plan terms' : 'Create plan'}</button>
          </form>
        </details>
      )}
    </section>
  );
}
