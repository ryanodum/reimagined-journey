import { contactPaymentMethod } from './wallet.ts';
import { changeOrderPdf, type ChangeOrderResponse } from './change-orders.ts';
import { lienWaiverPdf } from './commercial-projects.ts';
import { uploadDriver } from './media-storage.ts';
import { CrmError } from './crm.ts';
import { estimateFinancingOptions, financingEnabled } from './money-services.ts';
import { readChangeOrders, transitionChangeOrder } from './change-orders.ts';
import { retryMembershipPayment } from './membership-billing.ts';
import { enrollMembership, membershipDetails, membershipOffers, updateMembershipState } from './memberships.ts';
import {customerBrand,NoticeError,saveReschedule,type ReschedulePreferences} from './service-notices.ts';
import { readBrandLogo } from './brand-logo.ts';
import { renderHubDocument } from './client-hub-pdf.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { authorize, authorizeNamed } from '../../policy/src/index.ts';
import type { AccountState, Grant, TrustedPolicyContext, PolicyRequest } from '../../policy/src/types.ts';
import { clientDetail, clientPolicyTarget } from './crm.ts';
import { customerDocumentCustomFields } from './custom-fields.ts';
import { prepareSubmission } from './intake.ts';
import { bookingAreaEligibility, customerBookingSlots, submitBooking, visibleFormServiceSnapshot, lockSelectedFormServices } from './booking.ts';
import { sendHubMail } from './client-hub-mail.ts';
import { digest, uuid } from './intake-validation.ts';
import type { IntakePage, SubmissionInput } from './intake-validation.ts';
import type { ServiceChoice } from './booking.ts';

export class HubError extends Error {
  code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'INVALID_INPUT' | 'NOT_FOUND' | 'CONFLICT' | 'REVERIFY';
  constructor(code: HubError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
type Staff = { tenantId: string; memberId: string; sessionId: string };
type Invite = { clientId: string; contactId: string };
type Contact = {
  contactId: string;
  clientId: string;
  contactName: string;
  clientName: string;
  email: string;
  hub_access: boolean;
};
type Principal = Contact & {
  tenantId: string;
  sessionId: string;
  expiresAt: string;
  preview: boolean;
  grantId: string | null;
  delegateId: string | null;
  delegateSession: string | null;
  quoteScope: string | null;
};
const sha = (v: string) => createHash('sha256').update(v).digest();
const refused = () => new HubError('UNAUTHORIZED', 'This sign-in link or session is unavailable');
function makeToken(prefix: string, tenant: string, id: string) {
  return [prefix, tenant, id, randomBytes(32).toString('base64url')].join('.');
}
function parts(prefix: string, value: string) {
  const bits = typeof value === 'string' ? value.split('.') : [];
  if (
    bits.length !== 4 ||
    bits[0] !== prefix ||
    !bits.slice(1, 3).every((x) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x)) ||
    !/^[A-Za-z0-9_-]{43}$/.test(bits[3])
  )
    throw refused();
  return { tenant: bits[1], id: bits[2] };
}
async function tx<T>(pool: Pool, tenant: string, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    db.release(discard);
  }
}
export function readPublicBrandLogo(pool: Pool,tenant:string,version:string) {
  return tx(pool,tenant,async db=>(await db.query<{png:Buffer}>(`SELECT b.png FROM tenants t
    JOIN portal_settings p ON p.tenant_id=t.id JOIN media_assets m ON (m.tenant_id,m.id)=(p.tenant_id,p.logo_asset_id)
    JOIN brand_image_content b ON (b.tenant_id,b.id)=(m.tenant_id,m.id)
    WHERE t.id=$1 AND t.access_state='open' AND m.scan_state='ready' AND m.sha256=decode($2,'hex')`,[tenant,version])).rows[0]?.png);
}
export function readPublicHubBrand(pool:Pool,tenant:string) {
  return tx(pool,tenant,db=>customerBrand(db,tenant,true));
}
const activeAccount = `t.access_state='open' AND EXISTS(SELECT FROM subscriptions s WHERE s.tenant_id=t.id
 AND s.state IN ('trial','paid') AND s.valid_during @> statement_timestamp())`;
const emailAddress = `(SELECT m.normalized_value FROM contact_methods m WHERE m.tenant_id=c.tenant_id AND m.contact_id=c.id
  AND m.kind='email' ORDER BY m.is_primary DESC,m.id LIMIT 1)`;
async function contact(
  db: PoolClient,
  t: string,
  clientId: string,
  contactId: string
): Promise<Contact | undefined> {
  return (
    await db.query<Contact>(
      `SELECT c.id AS "contactId",cl.id AS "clientId",c.display_name AS "contactName",cl.display_name AS "clientName",
    c.hub_access,coalesce(${emailAddress},'') AS email FROM contacts c JOIN clients cl ON (cl.tenant_id,cl.id)=(c.tenant_id,c.client_id)
    JOIN tenants t ON t.id=c.tenant_id WHERE cl.merged_into IS NULL AND c.tenant_id=$1 AND c.client_id=$2 AND c.id=$3 AND ${activeAccount}`,
      [t, clientId, contactId]
    )
  ).rows[0];
}
async function staffScope(db: PoolClient, actor: Staff, clientId: string, resource: string, action: string) {
  await clientDetail(db, actor, { clientId });
  const grant = (
    await db.query<{ scope: string; effect: string | null }>(
      `SELECT coalesce(mp.scope,r.scope) AS scope,mp.effect
    FROM members m JOIN role_capabilities r ON r.role_key=m.role_key AND r.capability=$4 AND r.action=$5
    JOIN access_sessions s ON (s.tenant_id,s.member_id)=(m.tenant_id,m.id)
    LEFT JOIN member_permissions mp ON (mp.tenant_id,mp.member_id,mp.capability,mp.action)=(m.tenant_id,m.id,r.capability,r.action)
    WHERE m.tenant_id=$1 AND m.id=$2 AND s.id=$3 AND m.state='active' AND s.revoked_at IS NULL AND s.expires_at>now()`,
      [actor.tenantId, actor.memberId, actor.sessionId, resource, action]
    )
  ).rows[0];
  if (grant && grant.effect !== 'deny') {
    if (grant.scope === 'all') return;
    const target = await clientPolicyTarget(db, actor, clientId);
    if (
      (grant.scope === 'own' && target.ownerId === actor.memberId) ||
      (grant.scope === 'assigned' && target.memberIds.includes(actor.memberId))
    )
      return;
    if (
      grant.scope === 'crew' &&
      target.crewIds.length &&
      (
        await db.query(
          'SELECT 1 FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2 AND crew_id=ANY($3::uuid[])',
          [actor.tenantId, actor.memberId, target.crewIds]
        )
      ).rowCount
    )
      return;
  }
  throw new HubError('FORBIDDEN', 'Portal administration is unavailable for this client');
}
async function challenge(db: PoolClient, t: string, c: Contact, requestedInvoiceId?: string, browserNonce?: string) {
  if (!c.email || !c.hub_access)
    throw new HubError('INVALID_INPUT', 'The selected contact needs an email address and portal access');
  const returnInvoiceId = requestedInvoiceId && (await documents(
    db, {...c, tenantId: t, quoteScope: null}, 'invoice', uuid(requestedInvoiceId)
  ))[0]?.id;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/hub-mail/' + c.contactId]);
  const recent = await db.query(
    `SELECT 1 FROM portal_grants WHERE tenant_id=$1 AND contact_id=$2 AND address_digest=$3
    AND document_id IS NULL AND return_invoice_id IS NOT DISTINCT FROM $4::uuid AND issued_at>now()-interval '60 seconds' AND redeemed_at IS NULL AND revoked_at IS NULL`,
    [t, c.contactId, sha(c.email), returnInvoiceId ?? null]
  );
  if (recent.rowCount) return;
  const grant = randomUUID(),
    token = makeToken('hi1', t, grant);
  await db.query(
    `INSERT INTO portal_grants(tenant_id,id,client_id,contact_id,token_digest,address_digest,return_invoice_id,requester_digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [t, grant, c.clientId, c.contactId, sha(token), sha(c.email), returnInvoiceId ?? null, browserNonce ? sha(browserNonce) : null]
  );
  await sendHubMail(db, t, c.contactId, c.email, token, returnInvoiceId);
}
export async function issueHubInvitation(db: PoolClient, actor: Staff, input: Invite) {
  await staffScope(db, actor, uuid(input.clientId), 'clients', 'edit');
  const c = await contact(db, actor.tenantId, input.clientId, uuid(input.contactId));
  if (!c?.email) throw new HubError('INVALID_INPUT', 'A contact with an email address is required');
  if (!c.hub_access) {
    await db.query('UPDATE contacts SET hub_access=true WHERE tenant_id=$1 AND id=$2', [
      actor.tenantId,
      c.contactId
    ]);
    c.hub_access = true;
  }
  await challenge(db, actor.tenantId, c);
  return { accepted: true };
}
export async function requestHubLogin(pool: Pool, input: { tenantId: string; email: string; returnInvoiceId?: string; browserNonce?: string }) {
  if (typeof input.email !== 'string' || input.email.length > 254) return { accepted: true };
  const normalized = input.email.trim().toLowerCase();
  return tx(pool, uuid(input.tenantId), async (db) => {
    const found = await db.query<{ client_id: string; id: string }>(
      `SELECT c.client_id,c.id FROM contacts c
      JOIN contact_methods m ON (m.tenant_id,m.contact_id)=(c.tenant_id,c.id)
      JOIN clients cl ON (cl.tenant_id,cl.id)=(c.tenant_id,c.client_id)
      WHERE c.tenant_id=$1 AND c.hub_access AND cl.merged_into IS NULL
        AND m.kind='email' AND m.normalized_value=$2 AND ${emailAddress}=$2 LIMIT 2`,
      [input.tenantId, normalized]
    );
    if (found.rowCount === 1) {
      const row = found.rows[0],
        c = await contact(db, input.tenantId, row.client_id, row.id);
      if (c?.email === normalized) await challenge(db, input.tenantId, c, input.returnInvoiceId, input.browserNonce);
    }
    return { accepted: true };
  });
}
async function newSession(db: PoolClient, t: string, c: Contact, grant: string | null, actor?: Staff) {
  const sid = randomUUID(),
    token = makeToken('hs1', t, sid);
  const result = await db.query<{ expires_at: Date }>(
    `INSERT INTO portal_sessions(tenant_id,id,client_id,contact_id,grant_id,delegate_member_id,
    delegate_session_id,session_digest,verified_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),now()+$9::interval) RETURNING expires_at`,
    [
      t,
      sid,
      c.clientId,
      c.contactId,
      grant,
      actor?.memberId ?? null,
      actor?.sessionId ?? null,
      sha(token),
      actor ? '15 minutes' : '336 hours'
    ]
  );
  return { sessionToken: token, expiresAt: result.rows[0].expires_at.toISOString(), preview: !!actor };
}
export async function startHubPreview(db: PoolClient, actor: Staff, input: Invite) {
  await staffScope(db, actor, uuid(input.clientId), 'portal', 'preview');
  const c = await contact(db, actor.tenantId, input.clientId, uuid(input.contactId));
  if (!c) throw new HubError('NOT_FOUND', 'Contact unavailable');
  return newSession(db, actor.tenantId, c, null, actor);
}
export async function exchangeHubLink(pool: Pool, token: string) {
  const result = await exchangeBrowserHubLink(pool,token);
  if ('confirmationRequired' in result) throw new HubError('FORBIDDEN','Confirm the account in the Client Hub.');
  return result;
}
export async function exchangeBrowserHubLink(pool: Pool, token: string, options: {browserNonce?: string; confirmDifferentBrowser?: boolean; portalExchange?: boolean} = {}) {
  const p = parts('hi1', token);
  return tx(pool, p.tenant, async (db) => {
    const grant = (
      await db.query<{
        client_id: string;
        contact_id: string;
        address_digest: Buffer;
        challenge_expires_at: Date;
        challenge_channel: string;
        requester_digest: Buffer | null;
        document_id: string | null;
      }>(
        `SELECT client_id,contact_id,address_digest,challenge_expires_at,challenge_channel,document_id,requester_digest
      FROM portal_grants WHERE tenant_id=$1 AND id=$2 AND token_digest=$3 AND redeemed_at IS NULL AND revoked_at IS NULL
      AND challenge_expires_at>clock_timestamp() AND (document_id IS NULL OR document_kind='quote') FOR UPDATE`,
        [p.tenant, p.id, sha(token)]
      )
    ).rows[0];
    if (!grant) throw refused();
    const c = await contact(db, p.tenant, grant.client_id, grant.contact_id);
    if (!c) throw refused();
    if (grant.document_id) {
      if (
        !(await validQuoteGrant(
          db,
          p.tenant,
          c,
          grant.document_id,
          grant.challenge_channel,
          grant.address_digest
        ))
      )
        throw refused();
    } else if (!c.email || !c.hub_access || !grant.address_digest?.equals(sha(c.email))) throw refused();
    const live = await livePolicy(db, p.tenant, 'portal_challenge'),
      expiresAt = grant.challenge_expires_at.toISOString();
    const context: TrustedPolicyContext = {
      asOf: live.asOf.toISOString(),
      account: live.account,
      grants: live.grants,
      transport: 'authenticated_service',
      principal: {
        id: p.id,
        tenantId: p.tenant,
        kind: 'portal_challenge',
        active: true,
        expiresAt,
        featureScopes: ['CC-002']
      },
      evidence: {
        challenge: {
          principalId: p.id,
          targetId: c.clientId,
          purpose: 'portal',
          expiresAt,
          consumed: false,
          attemptsRemaining: 1
        },
        transition: { expected: 'issued', current: 'issued', permitted: true }
      }
    };
    if (
      !authorize(context, {
        surface: 'api',
        featureId: 'CC-002',
        operation: 'write',
        target: { id: c.clientId, tenantId: p.tenant }
      }).allowed
    )
      throw refused();
    const needsConfirmation = grant.requester_digest
      ? !grant.requester_digest.equals(sha(options.browserNonce ?? ''))
      : options.portalExchange && !grant.document_id;
    if (needsConfirmation && options.confirmDifferentBrowser !== true) {
      const [local,domain] = (c.email ?? '').split('@');
      return {confirmationRequired:true as const,account:domain ? local.slice(0,1)+'***@'+domain : c.clientName};
    }
    await db.query('UPDATE portal_grants SET redeemed_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [
      p.tenant,
      p.id
    ]);
    if (grant.challenge_channel === 'email')
      await db.query(
        "UPDATE contact_methods SET verified_at=clock_timestamp() WHERE tenant_id=$1 AND contact_id=$2 AND kind='email' AND normalized_value=$3",
        [p.tenant, c.contactId, c.email]
      );
    if (!grant.document_id)
      await db.query(
        'INSERT INTO hub_referral_links(tenant_id,client_id,opaque_code) VALUES($1,$2,$3) ON CONFLICT(tenant_id,client_id) DO NOTHING',
        [p.tenant, c.clientId, randomBytes(24).toString('base64url')]
      );
    return newSession(db, p.tenant, c, p.id);
  });
}
async function validQuoteGrant(
  db: PoolClient,
  t: string,
  c: Contact,
  id: string,
  channel: string,
  hash: Buffer
) {
  const delivery = (
    await db.query<{ recipient: string }>(
      `SELECT m.normalized_value AS recipient FROM quote_deliveries d
  JOIN contact_methods m ON (m.tenant_id,m.contact_id)=(d.tenant_id,d.contact_id) JOIN quotes q ON(q.tenant_id,q.id)=(d.tenant_id,d.quote_id)
  WHERE d.tenant_id=$1 AND d.quote_id=$2 AND d.contact_id=$3 AND d.client_id=$4 AND d.channel=$5 AND d.sent_at IS NOT NULL
   AND q.status NOT IN('draft','archived') AND m.kind=CASE WHEN d.channel='sms' THEN 'phone' ELSE 'email' END
   AND m.normalized_value=(SELECT recipient FROM quote_message_queue z WHERE z.tenant_id=d.tenant_id AND z.delivery_id=d.id AND z.reminder_id IS NULL AND z.reverification_session_id IS NULL)
  ORDER BY d.revision DESC,d.sent_at DESC,d.id DESC LIMIT 1`,
      [t, id, c.contactId, c.clientId, channel]
    )
  ).rows[0];
  return !!delivery && hash.equals(sha(delivery.recipient));
}
async function principal(db: PoolClient, token: string, allowExpired = false): Promise<Principal> {
  const p = parts('hs1', token);
  const session = (
    await db.query<{
      client_id: string;
      contact_id: string;
      grant_id: string | null;
      delegate_member_id: string | null;
      delegate_session_id: string | null;
      expires_at: Date;
      expired: boolean;
      address_digest: Buffer | null;
      challenge_channel: string;
      document_id: string | null;
    }>(
      `SELECT s.client_id,s.contact_id,s.grant_id,s.delegate_member_id,s.delegate_session_id,
    s.expires_at,s.expires_at<=clock_timestamp() AS expired,g.address_digest,g.challenge_channel,g.document_id FROM portal_sessions s
    LEFT JOIN portal_grants g ON (g.tenant_id,g.id,g.client_id,g.contact_id)=(s.tenant_id,s.grant_id,s.client_id,s.contact_id)
    WHERE s.tenant_id=$1 AND s.id=$2 AND s.session_digest=$3 AND s.revoked_at IS NULL AND
      ((s.grant_id IS NOT NULL AND g.redeemed_at IS NOT NULL AND g.revoked_at IS NULL AND (g.document_id IS NULL OR g.document_kind='quote'))
        OR (s.delegate_member_id IS NOT NULL AND s.delegate_session_id IS NOT NULL)) FOR SHARE OF s`,
      [p.tenant, p.id, sha(token)]
    )
  ).rows[0];
  if (!session || !session.contact_id) throw refused();
  const c = await contact(db, p.tenant, session.client_id, session.contact_id);
  if (!c) throw refused();
  if (session.document_id) {
    if (
      !session.address_digest ||
      !(await validQuoteGrant(
        db,
        p.tenant,
        c,
        session.document_id,
        session.challenge_channel,
        session.address_digest
      ))
    )
      throw refused();
  } else if (session.grant_id && (!c.email || !c.hub_access || !session.address_digest?.equals(sha(c.email))))
    throw refused();
  if (session.delegate_member_id) {
    if (session.expired) throw refused();
    await staffScope(
      db,
      { tenantId: p.tenant, memberId: session.delegate_member_id, sessionId: session.delegate_session_id! },
      c.clientId,
      'portal',
      'preview'
    );
  }
  if (session.expired && !allowExpired) throw new HubError('REVERIFY', 'Verify your sign-in link again to continue');
  return {
    ...c,
    tenantId: p.tenant,
    sessionId: p.id,
    expiresAt: session.expires_at.toISOString(),
    preview: !!session.delegate_member_id,
    quoteScope: session.document_id,
    grantId: session.grant_id,
    delegateId: session.delegate_member_id,
    delegateSession: session.delegate_session_id
  };
}
export async function requestHubReverification(pool: Pool, token: string, returnInvoiceId?: string, browserNonce?: string,
  admitRecipient?: (db:PoolClient,tenant:string,email:string)=>Promise<boolean>) {
  try {
    const p = parts('hs1', token);
    return await tx(pool, p.tenant, async (db) => {
      const c = await principal(db, token, true);
      if (c.preview) throw new HubError('FORBIDDEN', 'A preview cannot request a customer sign-in link');

      if (c.quoteScope) {
        const destination = (await db.query<{channel:'email'|'sms';recipient:string}>(`SELECT d.channel,z.recipient
          FROM quote_message_queue z JOIN quote_deliveries d ON(d.tenant_id,d.id)=(z.tenant_id,z.delivery_id)
          WHERE z.tenant_id=$1 AND z.id=$2 AND d.contact_id=$3`,[c.tenantId,c.grantId,c.contactId])).rows[0];
        if (!destination) throw refused();
        const response = {accepted:true,channel:destination.channel};
        if (admitRecipient && !(await admitRecipient(db,c.tenantId,destination.recipient))) return response;
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          c.tenantId + '/quote-reverify/' + c.contactId
        ]);
        await db.query(
          `INSERT INTO quote_message_queue(tenant_id,delivery_id,recipient,reverification_session_id,requester_digest)
        SELECT g.tenant_id,d.id,z.recipient,$3,$4 FROM portal_grants g JOIN quote_message_queue old ON (old.tenant_id,old.id)=(g.tenant_id,g.id)
        JOIN quote_deliveries d ON (d.tenant_id,d.id)=(old.tenant_id,old.delivery_id) JOIN quote_message_queue z ON(z.tenant_id,z.delivery_id)=(d.tenant_id,d.id)
        WHERE g.tenant_id=$1 AND g.id=$2 AND z.reminder_id IS NULL AND z.reverification_session_id IS NULL AND d.sent_at IS NOT NULL
        AND NOT EXISTS(SELECT FROM quote_message_queue q WHERE q.tenant_id=$1 AND q.reverification_session_id=$3
           AND coalesce(q.sent_at,q.due_at)>now()-interval '60 seconds')`,
          [c.tenantId, c.grantId, c.sessionId,browserNonce ? sha(browserNonce) : null]
        );
        return response;
      }
      if (c.email && (!admitRecipient || await admitRecipient(db,c.tenantId,c.email)))
        await challenge(db, c.tenantId, c, returnInvoiceId, browserNonce);
      return { accepted: true, channel:'email' as const };
    });
  } catch (error) {
    if (error instanceof HubError && error.code === 'UNAUTHORIZED') return { accepted: true };
    throw error;
  }
}
export async function revokeHubSession(pool: Pool, token: string) {
  const p = parts('hs1', token);
  await tx(pool, p.tenant, (db) =>
    db.query(
      'UPDATE portal_sessions SET revoked_at=now() WHERE tenant_id=$1 AND id=$2 AND session_digest=$3 AND revoked_at IS NULL',
      [p.tenant, p.id, sha(token)]
    )
  );
  return { revoked: true };
}
async function livePolicy(
  db: PoolClient,
  tenant: string,
  kind: 'portal_customer' | 'portal_challenge' | 'portal_preview'
) {
  const live = (
    await db.query<{ account: AccountState; grants: Grant[]; asOf: Date }>(
      `SELECT statement_timestamp() AS "asOf",
    jsonb_build_object('id',t.id,'access',t.access_state,'country',t.country,'channel',t.channel,'addons','[]'::jsonb,'subscription',
     jsonb_build_object('plan',s.plan,'status',s.state,'startsAt',lower(s.valid_during),'endsAt',upper(s.valid_during),
      'customAgreement',CASE WHEN s.plan='Custom' THEN jsonb_build_object('signed',s.signed_contract_ref IS NOT NULL,'seats',s.included_seats,'basePlan',s.custom_base_plan) END)) AS account,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('resource',capability,'action',action,'effect','allow','scope','all')),'[]'::jsonb)
      FROM principal_capabilities WHERE principal=$2) AS grants FROM tenants t JOIN subscriptions s ON s.tenant_id=t.id
      WHERE t.id=$1 AND s.valid_during @> statement_timestamp() AND s.state IN ('paid','trial')`,
      [tenant, kind]
    )
  ).rows[0];
  if (!live) throw refused();
  return live;
}
type Feature =
  | 'FIN-075'
  | 'FIN-076'
  | 'FIN-053' | 'FIN-057' | 'FIN-058'
  | 'FIN-056'
  | 'FIN-051'
  | 'FIN-060'
  | 'FIN-016'
  | 'FIN-009'
  | 'FIN-010'
  | 'CC-003'
  | 'CC-006'
  | 'CC-001'
  | 'CC-004'
  | 'CC-005'
  | 'CC-019'
  | 'OPS024'
  | 'OPS028'
  | 'OPS030';
async function checkPolicy(
  db: PoolClient,
  c: Principal,
  feature: Feature,
  write: boolean,
  transition?: { expected: string; current: string; permitted: boolean },
  targetId = c.clientId,
  invoice?: {progress:boolean;partialEnabled:boolean}, paymentGatewayId?: string
) {
  if (c.quoteScope && !['CC-001', 'CC-003', 'FIN-009', 'FIN-010', 'FIN-016'].includes(feature) &&
      !(c.quoteScope === targetId && ['FIN-051','FIN-056'].includes(feature)))
    throw new HubError('FORBIDDEN', 'This link is limited to the shared quote');
  if (write && c.preview) throw new HubError('FORBIDDEN', 'Staff preview is read-only');
  const kind = c.preview ? 'portal_preview' : 'portal_customer';
  const live = await livePolicy(db, c.tenantId, kind);
  const context: TrustedPolicyContext = {
    asOf: live.asOf.toISOString(),
    account: live.account,
    grants: live.grants,
    transport: 'authenticated_service',
    evidence: {
      providerApprovals: ['FIN-075','FIN-076'].includes(feature) && (await db.query("SELECT FROM financial_service_agreements WHERE tenant_id=$1 AND product='wisetack' AND effective_at<=now() AND (expires_at IS NULL OR expires_at>now())",[c.tenantId])).rowCount ? ['wisetack'] : [],
      processor:
        ['CC-006','FIN-053','FIN-051','FIN-060'].includes(feature)
          ? { active: ['CC-006','FIN-053'].includes(feature) ? !!(await eligibleWalletMerchant(db,c.tenantId)) : !!(await db.query("SELECT FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id WHERE g.tenant_id=$1 AND g.country=t.country AND enabled AND provider IN('stripe_connect','stripe','square','authorize_net','paypal_express')",[c.tenantId])).rowCount, capabilities:['online'] }
          : ['FIN-056','FIN-057','FIN-058'].includes(feature) ? {active: !!(await db.query(
              "SELECT FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id WHERE g.tenant_id=$1 AND g.enabled AND g.country='US' AND t.country='US' AND g.ach_transaction_limit_minor IS NOT NULL AND ($2::uuid IS NULL OR g.id=$2)",[c.tenantId,paymentGatewayId??null])).rowCount, capabilities:['ach',...((feature==='FIN-058' && (await db.query("SELECT FROM check_scan_enrollments e JOIN payment_gateways g ON(g.tenant_id,g.id)=(e.tenant_id,e.gateway_id) WHERE e.tenant_id=$1 AND g.enabled AND ($2::uuid IS NULL OR g.id=$2) AND e.approved_at<=now() AND(e.expires_at IS NULL OR e.expires_at>now())",[c.tenantId,paymentGatewayId??null])).rowCount)?(['scan_enabled'] as const):[])]} : undefined,
      invoice,
      payment: transition && ['FIN-051','FIN-053','FIN-056','FIN-057','FIN-058','FIN-060','FIN-075','FIN-076'].includes(feature) ? {transitionAllowed:transition.permitted,postedImmutable:true}:undefined,
      transition,
      sharedForm: feature === 'CC-019' ? true : undefined
    },
    principal: {
      id: c.sessionId,
      tenantId: c.tenantId,
      kind,
      active: true,
      customerId: c.clientId,
      expiresAt: c.expiresAt,
      featureScopes: c.preview
        ? ['CC-001', 'CC-003', 'CC-005', 'CC-019']
        : [
            'CC-001',
            'CC-003',
            'CC-004',
            'CC-005',
            'CC-006',
            'CC-019',
            'OPS024',
            'OPS028',
            'OPS030',
            'FIN-075','FIN-076',
            'FIN-051','FIN-053','FIN-056','FIN-057','FIN-058',
            'FIN-060',
            'FIN-009',
            'FIN-010',
            'FIN-016'
          ]
    }
  };
  const request: PolicyRequest = {
    featureId: feature,
    surface: 'api',
    operation: write ? 'write' : 'read',
    target: {
      tenantId: c.tenantId,
      id: targetId,
      customerId: c.clientId,
      clientVisible: true,
      allowedInputs: [],
      fields: {}
    },
    requestedFields: [],
    inputFields: []
  };
  const decision =
    feature === 'CC-001' && write ? authorizeNamed(context,'manageHubMembership',request) :
    feature === 'CC-006' && !write
      ? authorizeNamed(context, 'listHubWallet', request)
      : feature === 'FIN-075' && !write ? authorizeNamed(context,'readHubConsumerFinancing',request) : authorize(context,request);
  if (!decision.allowed) throw new HubError('FORBIDDEN', 'Client Hub action is unavailable');
}
async function withHub<T>(
  pool: Pool,
  token: string,
  feature: Feature,
  write: boolean,
  fn: (db: PoolClient, c: Principal) => Promise<T>,
  lockQuoteTenant = false
) {
  const p = parts('hs1', token);
  return tx(pool, p.tenant, async (db) => {
    if (lockQuoteTenant) {
      // Match the staff command lock order before locking the session or quote.
      await db.query(
        `SELECT id FROM tenants WHERE id=$1 AND EXISTS (
        SELECT FROM portal_sessions WHERE tenant_id=$1 AND id=$2 AND session_digest=$3
          AND revoked_at IS NULL AND expires_at>statement_timestamp()) FOR UPDATE`,
        [p.tenant, p.id, sha(token)]
      );
    }
    const c = await principal(db, token);
    await checkPolicy(db, c, feature, write, feature === 'CC-001' && write ?
      {expected:c.sessionId,current:c.sessionId,permitted:!c.quoteScope && !c.preview} : undefined);
    return fn(db, c);
  });
}

export async function listHubMemberships(pool:Pool,token:string) {
  return withHub(pool,token,'CC-001',false,(db,c)=>c.quoteScope ? Promise.resolve([]):membershipDetails(db,c.tenantId,c.clientId,c.contactId));
}
async function hubPlanChoices(db: PoolClient,c: Principal) {
  if (c.quoteScope || c.preview) return {offers:[],methods:[],canManage:false};
  const billing=(await db.query('SELECT billing_contact FROM contacts WHERE tenant_id=$1 AND id=$2',
    [c.tenantId,c.contactId])).rows[0]?.billing_contact;
  const merchant=billing && await eligibleWalletMerchant(db,c.tenantId);
  const methods=merchant ? (await db.query(`SELECT p.id,concat(initcap(replace(coalesce(p.brand,'Card'),'_',' ')), ' •••• ',p.last_four) name FROM payment_methods p
    JOIN payment_gateways g ON(g.tenant_id,g.id)=(p.tenant_id,p.gateway_id)
    WHERE p.tenant_id=$1 AND p.client_id=$2 AND g.enabled AND g.id=$3 AND p.type='card'
      AND p.mandate_ref IS NOT NULL AND p.consented_at IS NOT NULL AND p.disabled_at IS NULL AND ${contactPaymentMethod('$4')}
      ORDER BY p.id`,[c.tenantId,c.clientId,merchant.id,c.contactId])).rows : [];
  const offers=(await membershipOffers(db,c.tenantId,true)).map(o=>({...o,
    renewalLabel:membershipPeriodLabel(o.renewalPeriod),benefitLabel:membershipPeriodLabel(o.benefitPeriod ?? o.renewalPeriod)}));
  return {offers,methods,canManage:!!billing};
}
export function membershipPeriodLabel(interval:string) {
  const years=Number(/(\d+) years?/.exec(interval)?.[1] ?? 0);
  const months=years*12+Number(/(\d+) mon(?:th)?s?/.exec(interval)?.[1] ?? 0);
  if (months===1) return 'Monthly';
  if (months===3) return 'Quarterly';
  if (months===12) return 'Annual';
  return months ? 'Every '+months+' months' : 'Custom period';
}
export function manageHubMembership(pool:Pool,token:string,i:{action:'enroll'|'retry'|'renew'|'cancel'|'change_card';
  expectedFeeMinor?:string;expectedCurrency?:string;expectedPeriod?:string;
  membershipId?:string;offerId?:string;paymentMethodId?:string;autoRenew?:boolean;requestId:string}) {
  return withHub(pool,token,'CC-001',true,async(db,c)=>{
    await db.query('SELECT id FROM clients WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[c.tenantId,c.clientId]);
    const choices=await hubPlanChoices(db,c);
    if (!choices.canManage) throw new HubError('FORBIDDEN','A billing contact must manage the membership.');
    if (['enroll','retry','change_card'].includes(i.action)) {
      if (!choices.methods.some(p=>p.id===i.paymentMethodId))
        throw new HubError('INVALID_INPUT','Select an authorized saved card.');
      await checkPolicy(db,c,'FIN-053',true,{expected:c.sessionId,current:c.sessionId,permitted:true});
    }
    if (i.action==='enroll') {
      const today=(await db.query('SELECT (now() AT TIME ZONE timezone)::date::text AS day FROM tenants WHERE id=$1',[c.tenantId])).rows[0].day;
      const prior=(await db.query(`SELECT id,offer_id,payment_method_id FROM service_memberships WHERE tenant_id=$1 AND client_id=$2
        AND (id=$3 OR offer_id=$4 AND state IN ('active','paused','past_due')) LIMIT 1`,
        [c.tenantId,c.clientId,i.requestId,uuid(i.offerId)])).rows[0];
      if (prior?.id===i.requestId && prior.offer_id===i.offerId && prior.payment_method_id===i.paymentMethodId) return {id:prior.id};
      if (prior) throw new HubError('CONFLICT','This client is already enrolled in this plan.');
      if (i.expectedFeeMinor!==undefined) {
        const offer=(await db.query('SELECT fee_minor::text fee,currency,renewal_period::text period FROM membership_offers WHERE tenant_id=$1 AND id=$2 AND active FOR SHARE',
          [c.tenantId,i.offerId])).rows[0];
        if(!offer || offer.fee!==i.expectedFeeMinor || offer.currency!==i.expectedCurrency || offer.period!==i.expectedPeriod)
          throw new HubError('CONFLICT','This plan has changed. Refresh and review the new price before enrolling.');
      }
      return enrollMembership(db,c.tenantId,{requestId:i.requestId,clientId:c.clientId,offerId:uuid(i.offerId),
        startsOn:today,autoRenew:i.autoRenew ?? true,autoCharge:true,paymentMethodId:i.paymentMethodId},i.requestId);
    }
    const membershipId=uuid(i.membershipId);
    if (!(await membershipDetails(db,c.tenantId,c.clientId,c.contactId)).some(m=>m.id===membershipId))
      throw new HubError('NOT_FOUND','Membership unavailable.');
    if (i.action==='retry') return retryMembershipPayment(db,c.tenantId,{membershipId,paymentMethodId:uuid(i.paymentMethodId)});
    if (i.action==='renew' && typeof i.autoRenew!=='boolean') throw new HubError('INVALID_INPUT','Select auto-renew on or off.');
    const request = uuid(i.requestId);
    const event = {cancel:'membership.canceled', renew:'membership.auto_renew_changed', change_card:'membership.card_changed'}[i.action];
    const diff = { contactId: c.contactId, ...(i.action === 'renew' ? { autoRenew: i.autoRenew } : {}),
      ...(i.action === 'change_card' ? {paymentMethodId:i.paymentMethodId} : {}) };
    const prior = (await db.query(
      `SELECT object_id=$3 AND event_type=$4 AND safe_diff=$5::jsonb AS matches FROM audit_events
       WHERE tenant_id=$1 AND request_id=$2 AND object_type='service_membership' AND actor_type='portal'`,
      [c.tenantId, request, membershipId, event, diff],
    )).rows[0];
    if (prior?.matches) return { id: membershipId };
    if (prior) throw new HubError('CONFLICT', 'This request ID was already used.');
    if (i.action==='change_card') {
      const changed = await db.query(`UPDATE service_memberships SET payment_method_id=$4,updated_at=now()
        WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state='active' AND auto_charge RETURNING id,state`,
        [c.tenantId,c.clientId,membershipId,uuid(i.paymentMethodId)]);
      if (!changed.rowCount) throw new HubError('CONFLICT','This membership has no active automatic payments.');
    } else if (i.action === 'cancel') await updateMembershipState(db,c.tenantId,membershipId,'canceled');
    else {
      const result = await db.query(
        `UPDATE service_memberships SET auto_renew=$4,updated_at=now()
         WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND state IN ('active','past_due','paused')`,
        [c.tenantId,c.clientId,membershipId,i.autoRenew],
      );
      if (!result.rowCount) throw new HubError('CONFLICT','This membership has ended.');
    }
    await db.query(
      `INSERT INTO audit_events(tenant_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
       VALUES($1,'portal',$2,'service_membership',$3,$4,$5)`,
      [c.tenantId,event,membershipId,diff,request],
    );
    return {id:membershipId};
  },true).catch(error=>{
    if (error instanceof CrmError) throw new HubError(error.code,error.message);
    throw error;
  });
}
async function customerOrders(db:PoolClient,c:Principal) {
  if(c.quoteScope) return [];
  const jobs=(await db.query(`SELECT DISTINCT j.id FROM jobs j JOIN job_change_orders o ON(o.tenant_id,o.job_id)=(j.tenant_id,j.id)
    WHERE j.tenant_id=$1 AND j.client_id=$2 AND ${propertyScope('j.property_id')} AND o.status IN ('sent','approved','declined')`,identity(c))).rows;
  const orders=[];
  for(const j of jobs) orders.push(...await readChangeOrders(db,c.tenantId,j.id,true));
  return orders;
}
export function hubChangeOrderPdf(pool:Pool,token:string,id:string) {
  return withHub(pool,token,'CC-003',false,async(db,c)=>{
    const order=(await customerOrders(db,c)).find(o=>o.id===id);
    if (!order) throw new HubError('NOT_FOUND','Change order unavailable.');
    return changeOrderPdf(db,c.tenantId,order);
  });
}
export function hubChangeOrders(pool:Pool,token:string) {
  return withHub(pool,token,'CC-003',false,customerOrders);
}
export function answerHubChangeOrder(pool:Pool,token:string,i:ChangeOrderResponse & {id:string;action:'approved'|'declined'}) {
  return withHub(pool,token,'CC-003',false,async(db,c)=>{
    if(c.preview || c.quoteScope) throw new HubError('FORBIDDEN','Use your customer session to respond.');
    const job=(await db.query(`SELECT j.id FROM jobs j JOIN job_change_orders o ON(o.tenant_id,o.job_id)=(j.tenant_id,j.id)
      WHERE j.tenant_id=$1 AND j.client_id=$2 AND ${propertyScope('j.property_id')} AND o.id=$4 AND o.status='sent'`,
      [...identity(c),uuid(i.id)])).rows[0];
    if(!job) throw new HubError('NOT_FOUND','Sent change order unavailable.');
    await checkPolicy(db,c,i.action==='approved'?'FIN-009':'FIN-010',true,{expected:i.id,current:i.id,permitted:true},i.id);
    try { return await transitionChangeOrder(db,c.tenantId,job.id,i.id,i.action,'portal',i); }
    catch(error) { if(error instanceof CrmError) throw new HubError(error.code,error.message); throw error; }
  },true);
}
async function customerWaivers(db: PoolClient, c: Principal) {
  if (c.quoteScope) return [];
  return (
    await db.query(
      `SELECT w.id,'service' kind,NULL::text waiver_kind,NULL::text invoice_number,NULL::text through_date,NULL::text amount_minor,
      NULL::text currency,w.title,coalesce(w.terms_snapshot,w.body_snapshot) body,w.status,w.require_signature,w.signer_name,w.signed_at
    FROM signed_service_waivers w JOIN jobs j ON(j.tenant_id,j.id)=(w.tenant_id,w.job_id)
    WHERE w.tenant_id=$1 AND w.client_id=$2 AND j.client_id=$2 AND (w.signer_contact_id IS NULL OR w.signer_contact_id=$3)
      AND w.status IN ('sent','signed') AND ${propertyScope('j.property_id')}
    UNION ALL SELECT w.id,'lien',w.waiver_kind,w.invoice_number_snapshot,w.through_date::text,w.amount_minor::text,w.currency,
      w.project_name_snapshot||' — '||replace(w.waiver_kind,'_',' '),w.terms_snapshot,w.status,false,w.signed_by_name,w.signed_at
    FROM project_lien_waivers w JOIN commercial_projects p ON(p.tenant_id,p.id)=(w.tenant_id,w.project_id)
    JOIN project_lien_waiver_deliveries d ON(d.tenant_id,d.waiver_id)=(w.tenant_id,w.id) AND d.contact_id=$3
    WHERE w.tenant_id=$1 AND p.client_id=$2 AND w.status='signed' AND ${propertyScope('p.property_id')}`,
      identity(c),
    )
  ).rows;
}
export function hubLienWaiverPdf(pool:Pool,token:string,id:string) {
  return withHub(pool,token,'CC-003',false,async(db,c)=>{
    const waiver=(await customerWaivers(db,c)).find(w=>w.id===uuid(id) && w.kind==='lien');
    if (!waiver) throw new HubError('NOT_FOUND','Waiver unavailable.');
    return lienWaiverPdf(waiver.waiver_kind,waiver.body,waiver.invoice_number,waiver.signer_name,waiver.signed_at);
  });
}
export function signHubWaiver(
  pool: Pool,
  token: string,
  i: { id: string; kind: string; name: string; consent: boolean },
) {
  return withHub(
    pool,
    token,
    'CC-003',
    false,
    async (db, c) => {
      if (c.preview || c.quoteScope || !i.consent || !i.name?.trim())
        throw new HubError('FORBIDDEN', 'Customer consent and a name are required.');
      const doc = (await customerWaivers(db, c)).find(
        (w) => w.id === uuid(i.id) && w.kind === i.kind && w.status === 'sent',
      );
      if (!doc) throw new HubError('NOT_FOUND', 'Waiver unavailable.');
      await checkPolicy(db, c, 'FIN-009', true, { current: i.id, expected: i.id, permitted: true }, i.id);
      if (i.kind !== 'service') throw new HubError('FORBIDDEN','Only service waivers accept a customer signature.');
      const r = await db.query(`UPDATE signed_service_waivers SET status='signed',signer_name=$3,signature_data=$3,
        signed_at=now(),channel='portal',signed_by_contact_id=$4,terms_snapshot=coalesce(terms_snapshot,body_snapshot)
        WHERE tenant_id=$1 AND id=$2 AND status='sent' AND (signer_contact_id IS NULL OR signer_contact_id=$4)
        RETURNING id,status`,[c.tenantId,i.id,i.name.trim(),c.contactId]);
      if (!r.rowCount) throw new HubError('CONFLICT', 'Waiver already processed.');
      return r.rows[0];
    },
    true,
  );
}
function propertyScope(expr: string) {
  return `(NOT EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=$1 AND pc.contact_id=$3::uuid)
 OR EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=$1 AND pc.contact_id=$3::uuid AND pc.property_id=${expr}))`;
}
const identity = (c: Pick<Principal, 'tenantId' | 'clientId' | 'contactId'>) => [c.tenantId, c.clientId, c.contactId];
interface HubProperty {
  id: string;
  label: string;
  address: string;
  line: string;
  postalCode: string | null;
  city: string;
  country: string;
  latitude: number | null;
  longitude: number | null;
}
async function properties(db: PoolClient, c: Principal): Promise<HubProperty[]> {
  return (
    await db.query<HubProperty>(
      `SELECT p.id,coalesce(p.label,p.address_line) AS label,
   concat_ws(', ',p.address_line,p.city,p.region,p.postal_code) AS address,p.address_line AS line,p.postal_code AS "postalCode",p.city,p.country_code AS country,
   ST_Y(p.location::geometry) AS latitude,ST_X(p.location::geometry) AS longitude FROM properties p
   WHERE p.tenant_id=$1 AND p.client_id=$2 AND p.merged_into IS NULL AND p.archived_at IS NULL AND ${propertyScope('p.id')} ORDER BY label,p.id`,
      identity(c),
    )
  ).rows;
}
async function customerEquipment(db: PoolClient, c: Principal) {
  if (c.quoteScope || c.preview) return [];
  return (
    await db.query(
      `SELECT e.id,e.property_id AS "propertyId",e.model,e.manufacturer,e.equipment_type AS "equipmentType",
    e.serial_number AS "serialNumber",e.installed_on::text AS "installedOn",e.warranty_expires_on::text AS "warrantyExpiresOn",
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',h.id,'day',h.performed_on,'kind',h.event_kind,
      'description',h.description) ORDER BY h.performed_on DESC,h.id) FROM equipment_history h
      WHERE (h.tenant_id,h.equipment_id)=(e.tenant_id,e.id) AND (h.job_id IS NULL OR EXISTS(
        SELECT FROM jobs j WHERE (j.tenant_id,j.id)=(h.tenant_id,h.job_id) AND j.client_id=p.client_id AND j.property_id=p.id))), '[]') AS history
    FROM property_equipment e JOIN properties p ON (p.tenant_id,p.id)=(e.tenant_id,e.property_id)
    WHERE p.tenant_id=$1 AND p.client_id=$2 AND p.merged_into IS NULL AND e.retired_on IS NULL AND ${propertyScope('p.id')}
    ORDER BY p.address_line,e.model,e.serial_number,e.id`,
      identity(c),
    )
  ).rows;
}
export function listHubEquipment(pool: Pool, token: string) {
  return withHub(pool, token, 'CC-001', false, (db, c) => customerEquipment(db, c));
}
interface HubForm {
  id: string;
  name: string;
  version: number;
  bookingType: string;
  timezone: string;
  pages: IntakePage[];
  services: {
    id: string;
    name: string;
    description?: string;
    durationMinutes: number;
    quantityAllowed: boolean;
    unitPriceMinor: string | number;
    currency: string;
  }[];
}
async function forms(db: PoolClient, t: string) {
  return (
    await db.query<HubForm>(
      `SELECT f.id,f.name,f.version,f.timezone,f.booking_type AS "bookingType",coalesce(v.definition->'pages','[]') AS pages,
 ${visibleFormServiceSnapshot} AS services FROM booking_forms f JOIN booking_form_versions v ON (v.tenant_id,v.form_id,v.version)=(f.tenant_id,f.id,f.version)
 WHERE f.tenant_id=$1 AND f.status='published' AND f.visible_in_hub ORDER BY f.is_default DESC,f.name,f.id`,
      [t]
    )
  ).rows;
}
interface Appointment {
  id: string;
  revision: number;
  kind: string;
  localDay: string;
  service: string;
  startsAt: string | null;
  endsAt: string | null;
  timezone: string;
  property: string;
  staff: string[];
  portraits: { assetId: string; firstName: string }[];
  rescheduleRequested:boolean;
  confirmed: boolean;
  arrivalWindowMinutes: number | null;
}
function dateColumn(column: string) {
  return `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}
function appointmentsSql(filter: string) {
  return `WITH owned AS (
 SELECT i.id,i.version::int AS revision,i.kind,i.local_day,i.starts_at,i.ends_at,i.tzid,i.property_id,fsm.visit_arrival_window(j.tenant_id,j.id) AS arrival_window_minutes, i.state, j.title AS service
 FROM schedule_items i JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(i.tenant_id,i.id)
 JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) WHERE i.tenant_id=$1 AND j.client_id=$2
 UNION ALL
 SELECT i.id,i.version::int,i.kind,i.local_day,i.starts_at,i.ends_at,i.tzid,i.property_id,NULL,i.state,r.summary AS service
 FROM schedule_items i JOIN assessments a ON(a.tenant_id,a.schedule_item_id)=(i.tenant_id,i.id)
 JOIN requests r ON(r.tenant_id,r.id)=(a.tenant_id,a.request_id) WHERE i.tenant_id=$1 AND r.client_id=$2 AND a.status IN('accepted','scheduled','complete'))
 SELECT o.id,o.revision,o.kind,o.service,to_char(o.local_day,'YYYY-MM-DD') AS "localDay",o.tzid AS timezone,
 CASE WHEN coalesce(ps.show_visit_times,true) THEN ${dateColumn('o.starts_at')} END AS "startsAt",
 CASE WHEN coalesce(ps.show_visit_times,true) THEN ${dateColumn('o.ends_at')} END AS "endsAt",
 CASE WHEN coalesce(ps.show_visit_times,true) THEN o.arrival_window_minutes END AS "arrivalWindowMinutes",
 coalesce(p.label,p.address_line,'') AS property,
 CASE WHEN coalesce(ps.show_assigned_staff,true) THEN ARRAY(SELECT DISTINCT split_part(trim(m.display_name),' ',1) FROM schedule_assignments a JOIN members m
   ON(m.tenant_id,m.id)=(a.tenant_id,a.member_id) WHERE a.tenant_id=$1 AND a.schedule_item_id=o.id ORDER BY 1) ELSE ARRAY[]::text[] END AS staff,
 CASE WHEN coalesce(ps.show_assigned_staff,true) THEN coalesce((SELECT jsonb_agg(jsonb_build_object('assetId',a.asset_id,'firstName',a.first_name) ORDER BY a.first_name,a.asset_id)
 FROM (SELECT DISTINCT portrait.asset_id,split_part(trim(m.display_name),' ',1) first_name FROM schedule_assignments sa JOIN portal_staff_portraits portrait
  ON (portrait.tenant_id,portrait.member_id)=(sa.tenant_id,sa.member_id) JOIN members m ON (m.tenant_id,m.id)=(sa.tenant_id,sa.member_id)
  WHERE sa.tenant_id=$1 AND sa.schedule_item_id=o.id AND portrait.asset_id IS NOT NULL) a),'[]'::jsonb) ELSE '[]'::jsonb END AS portraits,
 EXISTS(SELECT FROM appointment_confirmations ac WHERE ac.tenant_id=$1 AND ac.schedule_item_id=o.id AND ac.schedule_revision=o.revision) AS confirmed,
 EXISTS(SELECT FROM requests r WHERE r.tenant_id=$1 AND r.client_id=$2
   AND r.submission_key='reschedule/'||o.id||'/'||o.revision||'/'||$3::uuid::text) AS "rescheduleRequested"
 FROM owned o LEFT JOIN properties p ON p.tenant_id=$1 AND p.id=o.property_id LEFT JOIN portal_settings ps ON ps.tenant_id=$1
 WHERE o.state<>'cancelled' AND o.local_day IS NOT NULL AND ${propertyScope('o.property_id')} AND ${filter}`;
}
const future = `o.state='open' AND (CASE WHEN o.starts_at IS NULL THEN o.local_day>=(now() AT TIME ZONE o.tzid)::date ELSE o.starts_at>=now() END)`;
async function documents(
  db: PoolClient,
  c: Pick<Principal,'tenantId'|'clientId'|'contactId'|'email'|'quoteScope'>,
  kind: 'quote' | 'invoice' | 'receipt',
  docId?: string
) {
  if (c.quoteScope && (kind !== 'quote' || (docId && docId !== c.quoteScope))) return [];
  if (c.quoteScope) docId = c.quoteScope;
  const sql = {
    quote: `SELECT q.id,q.quote_number AS number,q.status,q.currency,CASE WHEN coalesce((rev.render_input->>'showTotal')::boolean,q.show_total) THEN coalesce(acc.total_minor,rev.grand_total_minor)::text END AS "totalMinor"
    FROM quotes q JOIN LATERAL(SELECT d.revision FROM quote_deliveries d WHERE (d.tenant_id,d.quote_id,d.client_id)=(q.tenant_id,q.id,q.client_id)
      AND d.contact_id=$3 AND d.sent_at IS NOT NULL ORDER BY d.revision DESC,d.sent_at DESC,d.id DESC LIMIT 1) last_send ON true
    JOIN quote_revisions rev ON(rev.tenant_id,rev.quote_id,rev.revision)=(q.tenant_id,q.id,last_send.revision)
    LEFT JOIN quote_acceptances acc ON(acc.tenant_id,acc.quote_id,acc.revision)=(rev.tenant_id,rev.quote_id,rev.revision)
    WHERE q.tenant_id=$1 AND q.client_id=$2 AND q.status NOT IN ('draft','archived') AND ${propertyScope('q.property_id')} ORDER BY q.issued_at DESC NULLS LAST,q.id`,
    invoice: `SELECT i.id,last_send.customer_copy->>'number' AS number,i.state AS status,last_send.customer_copy->>'currency' AS currency,
    last_send.customer_copy->>'totalMinor' AS "totalMinor",last_send.customer_copy->>'dueOn' AS "dueOn",
    last_send.customer_copy->>'issuedOn' AS "issuedOn",
    CASE WHEN last_send.revision=i.revision THEN invoice_unallocated(i.tenant_id,i.id)::text
      WHEN i.state='paid' AND invoice_unallocated(i.tenant_id,i.id)=0 THEN '0' END AS "outstandingMinor",
    last_send.revision AS "deliveredRevision",(last_send.revision=i.revision) AS "currentRevision",
    (i.state='issued' AND last_send.revision=i.revision AND last_send.customer_copy->>'dueOn' < to_char(now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id=i.tenant_id),'YYYY-MM-DD')) AS "pastDue"
    ${docId ? `,last_send.customer_copy->>'subtotalMinor' AS "subtotalMinor",
    CASE WHEN last_send.revision=i.revision THEN (i.total_minor-invoice_unallocated(i.tenant_id,i.id))::text
      WHEN i.state='paid' AND invoice_unallocated(i.tenant_id,i.id)=0 THEN last_send.customer_copy->>'totalMinor' END AS "paidMinor",
    last_send.customer_copy->>'discountMinor' AS "discountMinor",last_send.customer_copy->>'taxMinor' AS "taxMinor",
    (SELECT coalesce(jsonb_agg(jsonb_build_object('description',l->>'description','quantity',l->>'quantity','totalMinor',l->>'totalMinor') ORDER BY seq),'[]')
     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(last_send.customer_copy->'lines')='array' THEN last_send.customer_copy->'lines' ELSE '[]'::jsonb END)
     WITH ORDINALITY lines(l,seq) WHERE jsonb_typeof(l->'description')='string' AND coalesce(l->>'internal','false') <> 'true' AND coalesce(l->>'clientVisible','true') <> 'false' AND l->>'totalMinor' ~ '^-?[0-9]+$') AS lines` : ''}
    FROM invoices i
    JOIN LATERAL(SELECT v.customer_copy,v.revision FROM invoice_deliveries d JOIN portal_invoice_presentations v ON
     (v.tenant_id,v.invoice_id,v.revision)=(d.tenant_id,d.invoice_id,d.document_revision)
     WHERE (d.tenant_id,d.invoice_id)=(i.tenant_id,i.id) AND d.state='sent'
       AND (d.recipient_ref=$3::text OR lower(d.recipient_ref)=$4)
     ORDER BY d.document_revision DESC,d.due_at DESC LIMIT 1) last_send ON true
    WHERE i.tenant_id=$1 AND i.client_id=$2 AND i.state IN('issued','paid') AND fsm.invoice_property_scope(i.tenant_id,i.id,$3::uuid) ORDER BY i.issued_on DESC NULLS LAST,i.id`,
    receipt: `SELECT r.id,coalesce(copy.customer_copy->>'receiptNumber',r.id::text) AS number,CASE WHEN r.refund_id IS NULL THEN 'received' ELSE 'refunded' END AS status,
    p.currency,CASE WHEN r.refund_id IS NULL THEN (p.principal_minor+p.tip_minor)::text ELSE (f.principal_minor+f.tip_minor)::text END AS "totalMinor"
    FROM payment_receipts r JOIN payments p ON(p.tenant_id,p.id)=(r.tenant_id,r.payment_id)
    LEFT JOIN financial_receipt_files copy ON(copy.tenant_id,copy.receipt_id)=(r.tenant_id,r.id)
    LEFT JOIN refunds f ON(f.tenant_id,f.payment_id,f.id)=(r.tenant_id,r.payment_id,r.refund_id)
    WHERE (r.refund_id IS NULL OR f.state='settled') AND r.tenant_id=$1 AND p.client_id=$2 AND ((r.sent_at IS NOT NULL AND lower(r.email_to)=$3) OR EXISTS(SELECT FROM financial_receipt_recipients d WHERE(d.tenant_id,d.receipt_id,d.contact_id)=(r.tenant_id,r.id,$4)))
    AND (NOT EXISTS(SELECT FROM financial_receipt_files fr WHERE(fr.tenant_id,fr.receipt_id)=(r.tenant_id,r.id)) OR fsm.receipt_contact_scope(r.tenant_id,r.payment_id,$4))
 ORDER BY r.sent_at DESC NULLS LAST,r.id`
  }[kind];
  const params =
    kind === 'receipt'
      ? [c.tenantId, c.clientId, c.email, c.contactId]
      : kind === 'invoice'
        ? [...identity(c), c.email]
        : identity(c);
  const select = docId ? `SELECT * FROM (${sql}) visible WHERE visible.id=$${params.length + 1}` : sql;
  return (
    await db.query<{
      id: string;
      number: string;
      status: string;
      currency: string;
      totalMinor: string | null; outstandingMinor?:string|null; deliveredRevision?:number; currentRevision?:boolean;
    }>(select, docId ? [...params, uuid(docId)] : params)
  ).rows;
}
export function withHubConsumerLoan<T>(pool:Pool,token:string,key:string,operation:'read'|'apply'|'confirm',fn:(db:PoolClient,actor:Principal,loan:{id:string;provider_ref:string;state:string;offer_minor:string;job_id:string;application_href:string|null;completion_due_on:Date|null})=>Promise<T>){
 return withHub(pool,token,'CC-003',false,async(db,c)=>{
  if(c.preview||c.quoteScope)throw new HubError('FORBIDDEN','A verified customer session is required for financing.');
  const row=(await db.query(`SELECT f.id,f.provider_ref,f.state,f.offer_minor::text,f.job_id,f.application_href,f.completion_due_on FROM consumer_financing f JOIN jobs j ON(j.tenant_id,j.id)=(f.tenant_id,f.job_id) WHERE f.tenant_id=$1 AND f.client_id=$2 AND f.id=$4 AND ${propertyScope('j.property_id')}`,[c.tenantId,c.clientId,c.contactId,uuid(key)])).rows[0];
  if(!row)throw new HubError('NOT_FOUND','Customer financing application unavailable.');
  await checkPolicy(db,c,operation==='confirm'?'FIN-076':'FIN-075',operation!=='read',{expected:row.state,current:row.state,permitted:operation==='read'||(operation==='apply'?['offered','applied']:['approved','confirmed','funded']).includes(row.state)},row.id);
  return fn(db,c,row);
 },operation!=='read');
}
export function withHubVisibleInvoice<T>(pool:Pool,token:string,key:string,work:(db:PoolClient,tenantId:string)=>Promise<T>){
 return withHub(pool,token,'CC-003',false,async(db,actor)=>{
  if(!(await documents(db,actor,'invoice',uuid(key)))[0])throw new HubError('NOT_FOUND','Invoice unavailable.');
  return work(db,actor.tenantId);
 });
}
export function withHubInvoice<T>(pool:Pool,token:string,invoiceId:string,write:boolean,
 work:(db:PoolClient,actor:Principal,checkCollection:(partial:boolean,evidence:{progress:boolean;partialEnabled:boolean},channel?:'card'|'ach')=>Promise<void>)=>Promise<T>, expectedRevision?:number){
 return withHub(pool,token,'CC-003',false,async(db,actor)=>{
  if(actor.preview||actor.quoteScope)throw new HubError('FORBIDDEN','A verified customer session is required for payment.');
  const id=uuid(invoiceId);
  await db.query('SELECT FROM invoices WHERE tenant_id=$1 AND id=$2 AND client_id=$3 '+(write?'FOR UPDATE':'FOR SHARE'),
    [actor.tenantId,id,actor.clientId]);
  const row=(await documents(db,actor,'invoice',id))[0];
  if(!row)throw new HubError('NOT_FOUND','Invoice unavailable.');
  if ((!row.currentRevision && !(row.status==='paid' && row.outstandingMinor==='0')) ||
      (expectedRevision !== undefined && row.deliveredRevision !== expectedRevision))
    throw new HubError('CONFLICT','This invoice changed. Ask for the updated invoice before making a payment.');
  return work(db,actor,async (partial,evidence,channel)=>{
   if(channel==='ach')await checkPolicy(db,actor,'FIN-056',true,{expected:id,current:id,permitted:row.status==='issued'},id,evidence);
   await checkPolicy(db,actor,partial?'FIN-060':'FIN-051',true,{expected:id,current:id,permitted:row.status==='issued'},id,evidence);
  });
 },write);
}
export function withHubQuoteDeposit<T>(
  pool: Pool,
  token: string,
  quote: string,
  write: boolean,
  work: (
    db: PoolClient,
    c: Principal,
    revision: number,
    authorizeRail: (channel: string, gateway: string) => Promise<void>
  ) => Promise<T>
) {
  return withHub(
    pool,
    token,
    'CC-003',
    false,
    async (db, c) => {
      const target = uuid(quote);
      if (c.preview) throw new HubError('FORBIDDEN', 'A verified billing contact is required.');
      const visible = (await documents(db, c, 'quote', target))[0];
      const delivered =
        visible &&
        (
          await db.query<{ revision: number }>(
            `SELECT d.revision FROM quote_deliveries d
        JOIN contacts p ON (p.tenant_id,p.id,p.client_id)=(d.tenant_id,d.contact_id,d.client_id)
        WHERE d.tenant_id=$1 AND d.quote_id=$2 AND d.contact_id=$3 AND d.client_id=$4
          AND d.sent_at IS NOT NULL AND p.hub_access AND p.billing_contact
        ORDER BY d.revision DESC,d.sent_at DESC,d.id DESC LIMIT 1`,
            [c.tenantId, target, c.contactId, c.clientId]
          )
        ).rows[0];
      if (!delivered) throw new HubError('NOT_FOUND', 'Quote deposit unavailable.');
      return work(db, c, delivered.revision, async (channel, gateway) => {
        const transition = {
          expected: visible.status,
          current: visible.status,
          permitted: ['approved', 'converted'].includes(visible.status),
        };
        await checkPolicy(
          db,
          c,
          channel === 'ach' ? 'FIN-056' : 'FIN-051',
          true,
          transition,
          target,
          undefined,
          gateway
        );
      });
    },
    write
  );
}
export async function withHubQuote<T>(
  pool: Pool,
  token: string,
  quoteId: string,
  action: false | 'FIN-009' | 'FIN-010',
  work: (
    db: PoolClient,
    c: Principal,
    doc: {
      id: string;
      number: string;
      status: string;
      currency: string;
      totalMinor: string | null;
      revision: number; actionabilityReason:string|null;
    },
    canSelectOptions: () => Promise<boolean>
  ) => Promise<T>
) {
  return withHub(
    pool,
    token,
    'CC-003',
    false,
    async (db, c) => {
      const id = uuid(quoteId);
      if (action) {
        if (c.preview) throw new HubError('FORBIDDEN', 'Staff preview is read-only');
        await db.query('SELECT id FROM quotes WHERE tenant_id=$1 AND client_id=$2 AND id=$3 FOR UPDATE', [
          c.tenantId,
          c.clientId,
          id
        ]);
      }
      const visible = (await documents(db, c, 'quote', id))[0];
      if (!visible) throw new HubError('NOT_FOUND', 'Quote unavailable');
      const row = (
        await db.query<{ revision: number; reason:string|null }>(
          `SELECT d.revision,CASE WHEN q.revision<>d.revision THEN 'This version has been superseded. Ask for the updated quote.'
            WHEN q.expires_on<(now() AT TIME ZONE t.timezone)::date THEN 'This quote has expired. Ask for a new quote.' END reason
          FROM quote_deliveries d JOIN quotes q ON(q.tenant_id,q.id)=(d.tenant_id,d.quote_id) JOIN tenants t ON t.id=q.tenant_id
          WHERE d.tenant_id=$1 AND d.quote_id=$2 AND d.contact_id=$3 AND d.sent_at IS NOT NULL ORDER BY d.revision DESC,d.sent_at DESC,d.id DESC LIMIT 1`,
          [c.tenantId, id, c.contactId]
        )
      ).rows[0];
      if (action)
        await checkPolicy(
          db,
          c,
          action,
          true,
          { expected: String(row.revision), current: String(row.revision), permitted: true },
          id
        );
      const canSelectOptions = async () => {
        if (c.preview) return false;
        try {
          await checkPolicy(
            db,
            c,
            'FIN-016',
            true,
            { expected: String(row.revision), current: String(row.revision), permitted: true },
            id
          );
          return true;
        } catch (e) {
          if (e instanceof HubError && e.code === 'FORBIDDEN') return false;
          throw e;
        }
      };
      return work(db, c, { ...visible, revision: row.revision, actionabilityReason:row.reason }, canSelectOptions);
    },
    Boolean(action)
  );
}
async function trackInvoiceView(db: PoolClient, customer: Principal, kind: string, id: string) {
  if (kind === 'invoice' && !customer.preview) {
    await db.query('INSERT INTO invoice_hub_views(tenant_id,invoice_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [customer.tenantId, id]);
  }
}
export async function hubDocument(
  pool: Pool,
  token: string,
  kind: 'quote' | 'invoice' | 'receipt',
  doc: string
) {
  return withHub(pool, token, 'CC-003', false, async (db, c) => {
    if (!['quote', 'invoice', 'receipt'].includes(kind))
      throw new HubError('NOT_FOUND', 'Document unavailable');
    const item = (await documents(db, c, kind, doc))[0];
    if (!item) throw new HubError('NOT_FOUND', 'Document unavailable');
    await trackInvoiceView(db, c, kind, item.id);
    const customFields =
      kind === 'receipt'
        ? []
        : await customerDocumentCustomFields(db, c.tenantId, c.clientId, kind, item.id, c.contactId, c.email);
    if(kind==='invoice' && item.outstandingMinor != null) return {...item,customFields,
      financingPreview:estimateFinancingOptions(item.outstandingMinor,item.currency,await financingEnabled(db,c.tenantId,c.clientId))};
    return { ...item, customFields };
  });
}
export function readSessionBrand(pool:Pool,token:string) {
  return withHub(pool,token,'CC-001',false,(db,c)=>customerBrand(db,c.tenantId));
}
export async function readHubLogo(pool: Pool, token: string) {
  return withHub(pool, token, 'CC-001', false, async (db, c) => {
    const row = (
      await db.query('SELECT logo_asset_id id FROM portal_settings WHERE tenant_id=$1', [c.tenantId])
    ).rows[0];
    const image = row?.id ? await readBrandLogo(db, c.tenantId, row.id) : null;
    if (!image) throw new HubError('NOT_FOUND', 'Logo unavailable');
    return image;
  });
}
export async function readHubQuoteLogo(pool: Pool, token: string, quote: string) {
  return withHubQuote(pool, token, quote, false, async (db, c, doc) => {
    const row = (
      await db.query<{ id: string | null }>(
        "SELECT render_input#>>'{brand,logoAssetId}' AS id FROM quote_revisions WHERE tenant_id=$1 AND quote_id=$2 AND revision=$3",
        [c.tenantId, doc.id, doc.revision]
      )
    ).rows[0];
    const img = row?.id ? await readBrandLogo(db, c.tenantId, row.id) : null;
    if (!img) throw new HubError('NOT_FOUND', 'Document logo unavailable');
    return img;
  });
}
export async function readHubPortrait(pool: Pool, token: string, appointment: string, asset: string) {
  return withHub(pool, token, 'CC-001', false, async (db, c) => {
    if (c.quoteScope) throw new HubError('NOT_FOUND', 'Team photo unavailable');
    const row = (await db.query<Appointment>(appointmentsSql('o.id=$4'), [...identity(c), uuid(appointment)]))
      .rows[0];
    if (!row?.portraits.some((p) => p.assetId === uuid(asset)))
      throw new HubError('NOT_FOUND', 'Team photo unavailable');
    const data = await readBrandLogo(db, c.tenantId, asset);
    if (!data) throw new HubError('NOT_FOUND', 'Team photo unavailable');
    return data;
  });
}
export async function readHubPdf(
  pool: Pool,
  token: string,
  kind: 'quote' | 'invoice' | 'receipt',
  id: string
) {
  return withHub(pool, token, 'CC-003', false, async (db, c) => {
    const visible = (await documents(db, c, kind, id))[0];
    if (!visible) throw new HubError('NOT_FOUND', 'Document unavailable');
    await trackInvoiceView(db, c, kind, visible.id);
    if(kind==='receipt'){
      const file=(await db.query<{pdf:Buffer}>('SELECT pdf FROM financial_receipt_files WHERE tenant_id=$1 AND receipt_id=$2',[c.tenantId,id])).rows[0];
      if(file)return file.pdf;
    }
    const fields =
      kind === 'receipt'
        ? []
        : await customerDocumentCustomFields(db, c.tenantId, c.clientId, kind, id, c.contactId, c.email);
    return renderHubDocument(
      db,
      c.tenantId,
      c.clientId,
      c.contactId,
      c.email,
      c.clientName,
      kind,
      visible,
      fields
    );
  });
}
export async function hubOverview(pool: Pool, token: string, input: { pastOffset?: number; upcomingOffset?:number } = {}) {
  const offset = input.pastOffset ?? 0;
  const upcomingOffset = input.upcomingOffset ?? 0;
  if (!Number.isSafeInteger(upcomingOffset) || upcomingOffset < 0 || upcomingOffset > 2147483647)
    throw new HubError('INVALID_INPUT','Invalid upcoming offset');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483647)
    throw new HubError('INVALID_INPUT', 'Invalid history offset');
  return withHub(pool, token, 'CC-001', false, async (db, c) => {
    const settings = (
      await db.query(
        `SELECT coalesce(s.public_business_name,t.display_name) AS name,s.public_contact AS contact,s.logo_asset_id AS "logoId",s.brand_primary AS "brandPrimary",s.brand_accent AS "brandAccent",coalesce((SELECT quote_term FROM document_styles b WHERE b.tenant_id=t.id),'Quote') AS "quoteLabel",
   coalesce(s.show_quotes,true) AS show_quotes,coalesce(s.show_invoices,true) AS show_invoices,coalesce(s.show_referrals,false) AS show_referrals,s.referral_message
   FROM tenants t LEFT JOIN portal_settings s ON s.tenant_id=t.id WHERE t.id=$1`,
        [c.tenantId]
      )
    ).rows[0];
    if (c.quoteScope)
      return {
        business: {
          name: String(settings.name),
          contact: settings.contact as string | null,
          logoId: settings.logoId as string | null,
          brandPrimary: settings.brandPrimary as string | null,
          brandAccent: settings.brandAccent as string | null,
          quoteLabel: settings.quoteLabel as string
        },
        client: { id: c.clientId, name: c.clientName },
        contact: { id: c.contactId, name: c.contactName },
        preview: false,
        sharedQuoteId: c.quoteScope,
        walletAvailable: false,
        expiresAt: c.expiresAt,
        equipment: [],
        properties: [],
        forms: [],
        requests: [],
        upcoming: [],
        past: [],
        hasMorePast: false,
        referral: null,
        quotes: settings.show_quotes ? await documents(db, c, 'quote', c.quoteScope) : [],
        invoices: [],
        receipts: []
      };
    const upcoming = (
      await db.query<Appointment>(
        appointmentsSql(
          future +
            ` AND o.local_day<=((now() AT TIME ZONE o.tzid)::date+interval '5 years')::date
    ORDER BY o.local_day,o.starts_at NULLS LAST,o.id LIMIT 6 OFFSET $4`
        ),
        [...identity(c),upcomingOffset]
      )
    ).rows;
    const past = (
      await db.query<Appointment>(
        appointmentsSql(
          'NOT (' + future + ') ORDER BY o.local_day DESC,o.starts_at DESC NULLS LAST,o.id LIMIT 6 OFFSET $4'
        ),
        [...identity(c), offset]
      )
    ).rows;
    await checkPolicy(db, c, 'CC-005', false);
    const requests = (
      await db.query<{ id: string; summary: string; status: string; createdAt: string }>(
        `SELECT r.id,r.summary,r.status,${dateColumn('r.created_at')} AS "createdAt"
    FROM requests r WHERE r.tenant_id=$1 AND r.client_id=$2 AND r.submitted_contact_id=$3 AND r.origin IN('public_form','portal')
     AND ${propertyScope('r.property_id')} ORDER BY r.created_at DESC,r.id`,
        identity(c)
      )
    ).rows;
    let referral: { tenantId: string; code: string; formToken: string; message: string | null } | null = null;
    if (settings.show_referrals) {
      const link = (
        await db.query<{ code: string; formToken: string }>(
          `SELECT r.opaque_code AS code,l.public_token AS "formToken" FROM hub_referral_links r
    JOIN booking_forms f ON f.tenant_id=r.tenant_id AND f.is_default AND f.status='published'
    JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) WHERE r.tenant_id=$1 AND r.client_id=$2`,
          [c.tenantId, c.clientId]
        )
      ).rows[0];
      if (link) {
        await checkPolicy(db, c, 'CC-019', false);
        referral = { ...link, tenantId: c.tenantId, message: settings.referral_message };
      }
    }
    return {
      business: {
        name: settings.name as string,
        contact: settings.contact as string | null,
        logoId: settings.logoId as string | null,
        brandPrimary: settings.brandPrimary as string | null,
          brandAccent: settings.brandAccent as string | null,
          quoteLabel: settings.quoteLabel as string
      },
      client: { id: c.clientId, name: c.clientName },
      contact: { id: c.contactId, name: c.contactName },
      preview: c.preview,
      membershipChoices:await hubPlanChoices(db,c),
      memberships:c.quoteScope?[]:await membershipDetails(db,c.tenantId,c.clientId,c.contactId),
      changeOrders:await customerOrders(db,c),
      waivers:await customerWaivers(db,c),
      consumerFinancing: c.preview ? [] : (await db.query(`SELECT f.id,j.title,f.state,f.offer_minor::text AS "amountMinor"
        FROM consumer_financing f JOIN jobs j ON(j.tenant_id,j.id)=(f.tenant_id,f.job_id)
        JOIN financial_service_agreements a ON a.tenant_id=f.tenant_id AND a.product='wisetack' AND a.effective_at<=now() AND (a.expires_at IS NULL OR a.expires_at>now())
        WHERE f.tenant_id=$1 AND f.client_id=$2 AND ${propertyScope('j.property_id')} ORDER BY f.offered_on DESC`,identity(c))).rows,
      walletAvailable: !c.preview && !!(await eligibleWalletMerchant(db, c.tenantId)),
      expiresAt: c.expiresAt,
      equipment: await customerEquipment(db,c),
      properties: (await properties(db, c)).map(({ id, label, address }) => ({ id, label, address })),
      forms: await forms(db, c.tenantId),
      requests,
      upcoming: upcoming.slice(0,5), hasMoreUpcoming:upcoming.length>5,
      past: past.slice(0, 5),
      hasMorePast: past.length > 5,
      referral,
      quotes: settings.show_quotes ? await documents(db, c, 'quote') : [],
      invoices: settings.show_invoices ? await documents(db, c, 'invoice') : [],
      receipts: await documents(db, c, 'receipt')
    };
  });
}
export async function confirmHubAppointment(
  pool: Pool,
  token: string,
  input: { id: string; revision: number; preferences?:ReschedulePreferences }
) {
  return withHub(pool, token, 'CC-001', false, async (db, c) => {
    if (c.preview || c.quoteScope) throw new HubError('FORBIDDEN', 'Appointment confirmation unavailable');
    if (!Number.isSafeInteger(input.revision) || input.revision < 1)
      throw new HubError('INVALID_INPUT', 'Invalid appointment revision');
    const slot = (
      await db.query<Appointment>(appointmentsSql(future + ' AND o.id=$4'), [...identity(c), uuid(input.id)])
    ).rows[0];
    if (!slot) throw new HubError('NOT_FOUND', 'Appointment unavailable');
    if (input.revision !== slot.revision) throw new HubError('CONFLICT', 'Appointment has changed');
    await checkPolicy(db, c, 'CC-004', true, {
      expected: String(input.revision),
      current: String(slot.revision),
      permitted: true
    });
    if (input.preferences) {
      const {property_id}=(await db.query('SELECT property_id FROM schedule_items WHERE tenant_id=$1 AND id=$2 AND version=$3 FOR SHARE',
        [c.tenantId,slot.id,slot.revision])).rows[0] ?? {};
      if (property_id===undefined) throw new HubError('CONFLICT','Appointment has changed');
      try {
        await saveReschedule(db,c.tenantId,c.clientId,property_id,slot.id,slot.revision,c.contactId,slot.service,slot.localDay,input.preferences);
      } catch(error) {
        if(error instanceof NoticeError) throw new HubError(error.code==='CONFLICT'?'CONFLICT':'INVALID_INPUT',error.message);
        throw error;
      }
      return {rescheduleRequested:true};
    }
    if(slot.rescheduleRequested) throw new HubError('CONFLICT','A reschedule has already been requested.');
    try {
      await db.query(
        `INSERT INTO appointment_confirmations(tenant_id,client_id,schedule_item_id,schedule_revision,item_kind,confirmed_by)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,schedule_item_id,schedule_revision) DO NOTHING`,
        [c.tenantId, c.clientId, slot.id, slot.revision, slot.kind, c.contactId]
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23514')
        throw new HubError('CONFLICT', 'Appointment has changed');
      throw err;
    }
    return { confirmed: true };
  });
}
export async function hubBookingSlots(
  pool: Pool,
  token: string,
  input: { formId: string; propertyId: string; fromDay: string; days: number; services: ServiceChoice[] }
) {
  return withHub(pool, token, 'OPS030', false, async (db, c) => {
    const form = (await forms(db, c.tenantId)).find((x) => x.id === uuid(input.formId));
    const prop = (await properties(db, c)).find((x) => x.id === uuid(input.propertyId));
    if (!form || !prop) throw new HubError('NOT_FOUND', 'Form or property unavailable');
    if (prop.latitude === null || prop.longitude === null)
      throw new HubError('INVALID_INPUT', 'This address needs a map pin for online scheduling');
    const slots=await customerBookingSlots(db,c.tenantId,{...input,postalCode:prop.postalCode,latitude:prop.latitude,longitude:prop.longitude});
    const priority=(await db.query(`SELECT FROM service_memberships m JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
      JOIN tenants n ON n.id=m.tenant_id WHERE m.tenant_id=$1 AND m.client_id=$2 AND m.state='active' AND o.priority_booking
      AND (now() AT TIME ZONE n.timezone)::date BETWEEN m.starts_on AND m.renews_on-1 LIMIT 1`,[c.tenantId,c.clientId])).rowCount;
    return priority ? slots.map(s=>({...s,priorityBooking:true})) : slots;
  });
}
export async function authorizeHubSubmission(pool: Pool, token: string) {
  return withHub(pool, token, 'CC-001', false, async (db, c) => {
    if (c.preview) throw new HubError('FORBIDDEN', 'Staff preview is read-only');
    // Admission runs before reading upload bytes. Submission checks its published form revision again.
    await checkPolicy(db, c, 'OPS024', true, {
      expected: c.sessionId,
      current: c.sessionId,
      permitted: !!c.grantId
    });
    return c.tenantId;
  });
}
export interface HubSubmission {
  formId: string;
  propertyId: string;
  submissionKey: string;
  version: number;
  summary: string;
  answers: Record<string, unknown>;
  photos?: SubmissionInput['photos'];
  services?: ServiceChoice[];
  booking?: SubmissionInput['booking'];
}
async function hubSubmissionContext(
  db: PoolClient,
  c: Principal,
  input: HubSubmission,
  key: string,
  hash: Buffer
) {
  if (c.preview) throw new HubError('FORBIDDEN', 'Staff preview is read-only');
  const prior = (
    await db.query<{ contact_id: string; input_digest: Buffer; request_id: string; status: string }>(
      `SELECT hc.contact_id,hc.input_digest,hc.request_id,r.status
    FROM hub_request_commands hc JOIN requests r ON(r.tenant_id,r.id)=(hc.tenant_id,hc.request_id) WHERE hc.tenant_id=$1 AND hc.id=$2`,
      [c.tenantId, key]
    )
  ).rows[0];
  if (prior) {
    if (prior.contact_id !== c.contactId || !hash.equals(prior.input_digest))
      throw new HubError('CONFLICT', 'Submission ID already used');
    return { prior: { requestId: prior.request_id, status: prior.status } } as const;
  }
  // Serialize with form publication before validating the current immutable form snapshot.
  await db.query(
    "SELECT id FROM booking_forms WHERE tenant_id=$1 AND id=$2 AND status='published' AND visible_in_hub FOR SHARE",
    [c.tenantId, uuid(input.formId)]
  );
  const form = (await forms(db, c.tenantId)).find((x) => x.id === input.formId),
    prop = (await properties(db, c)).find((x) => x.id === uuid(input.propertyId));
  if (!form || !prop) throw new HubError('NOT_FOUND', 'Form or property unavailable');
  if (form.version !== input.version) throw new HubError('CONFLICT', 'The form has changed');
  await checkPolicy(db, c, input.booking ? 'OPS028' : 'OPS024', true, {
    expected: String(input.version),
    current: String(form.version),
    permitted: true
  });
  if (prop.latitude === null || prop.longitude === null)
    throw new HubError('INVALID_INPUT', 'The property needs a map pin');
  if (
    !(await bookingAreaEligibility(db, c.tenantId, {
      formId: form.id,
      postalCode: prop.postalCode,
      longitude: prop.longitude,
      latitude: prop.latitude
    }))
  )
    throw new HubError('INVALID_INPUT', 'This property is outside the service area');
  return {
    form,
    prop,
    submission: {
      ...input,
      name: c.contactName,
      email: c.email,
      address: {
        ...prop,
        postalCode: prop.postalCode ?? undefined,
        latitude: prop.latitude,
        longitude: prop.longitude
      }
    }
  } as const;
}
export async function submitHubRequest(pool: Pool, token: string, input: HubSubmission) {
  const key = uuid(input.submissionKey),
    hash = digest(input);
  const snapshot = await withHub(pool, token, 'CC-001', false, (db, c) =>
    hubSubmissionContext(db, c, input, key, hash)
  );
  if (snapshot.prior) return snapshot.prior;
  const photos = await prepareSubmission(snapshot.submission, snapshot.form.pages);
  return withHub(pool, token, 'CC-001', false, async (db, c) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      c.tenantId + '/hub-submit/' + key
    ]);
    const live = await hubSubmissionContext(db, c, input, key, hash);
    if (live.prior) return live.prior;
    const { form, prop } = live;
    const choices = input.services ?? [];
    if (
      !Array.isArray(choices) ||
      choices.length > 100 ||
      new Set(choices.map((x) => x.serviceId)).size !== choices.length
    )
      throw new HubError('INVALID_INPUT', 'Invalid service choices');
    if ((form.bookingType === 'request') === !!input.booking)
      throw new HubError(
        'INVALID_INPUT',
        form.bookingType === 'request' ? 'This form accepts a request only' : 'Choose an appointment time'
      );
    if (form.bookingType === 'service' && !choices.length)
      throw new HubError('INVALID_INPUT', 'Choose a service');
    const selected = choices.map((choice) => {
      const svc = form.services.find((x) => x.id === uuid(choice.serviceId));
      if (
        !svc ||
        !Number.isSafeInteger(choice.quantity) ||
        choice.quantity < 1 ||
        choice.quantity > 2147483647 ||
        (!svc.quantityAllowed && choice.quantity !== 1)
      )
        throw new HubError('INVALID_INPUT', 'Invalid selected service');
      return { svc, quantity: choice.quantity };
    });
    if (!input.booking)
      await lockSelectedFormServices(
        db,
        c.tenantId,
        form.id,
        selected.map(({ svc }) => svc.id)
      );
    const requestId = randomUUID();
    await db.query(
      `INSERT INTO requests(tenant_id,id,client_id,property_id,form_id,form_version,submitted_contact_id,origin,status,summary,answers,submission_key)
      VALUES($1,$2,$3,$4,$5,$6,$7,'portal','new',$8,$9,$10)`,
      [
        c.tenantId,
        requestId,
        c.clientId,
        prop.id,
        form.id,
        form.version,
        c.contactId,
        input.summary.trim(),
        input.answers,
        'hub:' + key
      ]
    );
    for (const { svc, quantity } of selected)
      await db.query(
        `INSERT INTO requested_services(tenant_id,request_id,service_id,quantity,unit_duration_minutes,unit_price_minor,currency,service_name,service_description)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          c.tenantId,
          requestId,
          svc.id,
          quantity,
          svc.durationMinutes,
          svc.unitPriceMinor,
          svc.currency,
          svc.name,
          svc.description ?? null
        ]
      );
    for (const [index, photo] of photos.entries()) {
      const asset = randomUUID();
      await db.query(
        `INSERT INTO media_assets(tenant_id,id,storage_key,byte_length,mime_type,display_name,sha256,scan_state,storage_driver)
       VALUES($1,$2,$3,$4,$5,$6,$7,'ready',$8)`,
        [c.tenantId, asset, 'intake/' + asset, photo.bytes.length, photo.mimeType, photo.name, photo.sha256, await uploadDriver(db)]
      );
      await db.query('INSERT INTO intake_image_content(tenant_id,id,content) VALUES($1,$2,$3)', [
        c.tenantId,
        asset,
        photo.bytes
      ]);
      await db.query(
        `INSERT INTO request_uploads(tenant_id,request_id,asset_id,slot,mime_type,byte_count,question_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [c.tenantId, requestId, asset, index + 1, photo.mimeType, photo.bytes.length, photo.questionId]
      );
    }
    await db.query(
      `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
    VALUES($1,'request.submitted','request',$2,1,$3,$4)`,
      [c.tenantId, requestId, { requestId, propertyId: prop.id, formRevision: form.version }, key]
    );
    const booking = input.booking
      ? await submitBooking(db, c.tenantId, {
          requestId,
          startsAt: input.booking.startsAt,
          commandId: key
        })
      : null;
    await db.query(
      'INSERT INTO hub_request_commands(tenant_id,id,contact_id,input_digest,request_id) VALUES($1,$2,$3,$4,$5)',
      [c.tenantId, key, c.contactId, hash, requestId]
    );
    return { requestId, status: booking?.status ?? 'new' };
  });
}

async function eligibleWalletMerchant(db: PoolClient, tenantId: string) {
  return (
    await db.query<{ id: string }>(
      `SELECT g.id FROM payment_gateways g JOIN tenants t ON t.id=g.tenant_id
    WHERE g.tenant_id=$1 AND g.enabled AND g.provider IN ('stripe','stripe_connect')
      AND g.country=t.country AND g.country IN ('US','CA','GB') ORDER BY (g.provider='stripe_connect') DESC,g.id`,
      [tenantId]
    )
  ).rows[0];
}
export async function withWalletSession<T>(
  pool: Pool,
  token: string,
  write: boolean,
  work: (db: PoolClient, c: Principal, merchantId: string) => Promise<T>
) {
  const session = parts('hs1', token);
  return tx(pool, session.tenant, async (db) => {
    if(write) await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE',[session.tenant]);
    const c = await principal(db, token);
    if (c.preview) throw new HubError('FORBIDDEN', 'Wallet management is unavailable in preview.');
    const merchant = await eligibleWalletMerchant(db, c.tenantId);
    if (!merchant) throw new HubError('FORBIDDEN', 'No eligible payment provider is active.');
    await checkPolicy(db, c, 'CC-006', write, {
      expected: c.sessionId,
      current: c.sessionId,
      permitted: true
    });
    if(write)await checkPolicy(db,c,'FIN-053',true,{expected:c.sessionId,current:c.sessionId,permitted:true});
    return work(db, c, merchant.id);
  });
}

export function verifyBankAccess(db:PoolClient,c:Principal,feature:'FIN-053'|'FIN-057'|'FIN-058',gatewayId?:string){
 return checkPolicy(db,c,feature,true,{expected:c.sessionId,current:c.sessionId,permitted:true},c.clientId,undefined,gatewayId);
}
