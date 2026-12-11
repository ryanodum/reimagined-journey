import type { PoolClient } from 'pg';
import { configuredQuoteMessenger, ProductionQuoteMessenger } from '../../connectors/src/quote-messenger.ts';
import { nextSmsWindow, reserveSmsBody } from './comms-provisioning.ts';
import { sendHubNotification } from './client-hub-mail.ts';
import { requireHubOrigin } from './hub-origin.ts';
import { eligibleRecipient } from './service-notices.ts';

export function hubLink(tenant: string, anchor: string) {
  const link = requireHubOrigin({
    production: process.env.FSM_HUB_MAIL_MODE === 'production',
  });
  link.searchParams.set('tenant', tenant);
  link.hash = anchor;
  return link.toString();
}

export async function sendCustomerNotice(
  db: PoolClient,
  tenant: string,
  client: string,
  key: string,
  subject: string,
  body: string,
  purpose: 'general' | 'reminder' | 'invoice_followup',
  property?: string,
) {
  const contacts = (
    await db.query(
      `SELECT c.id FROM contacts c WHERE c.tenant_id=$1 AND c.client_id=$2
    AND (c.billing_contact OR c.hub_access) AND ($4<>'invoice_followup' OR c.billing_contact)
    AND ($3::uuid IS NULL OR c.hub_access) AND ($3::uuid IS NULL OR NOT EXISTS(
      SELECT FROM property_contacts pc WHERE pc.tenant_id=$1 AND pc.contact_id=c.id)
      OR EXISTS(SELECT FROM property_contacts pc WHERE pc.tenant_id=$1 AND pc.contact_id=c.id AND pc.property_id=$3))
    ORDER BY c.billing_contact DESC,c.hub_access DESC,c.id`,
      [tenant, client, property ?? null, purpose],
    )
  ).rows;
  let reason = 'no_eligible_contact';
  for (const channel of ['email', 'sms'] as const) {
    for (const contact of contacts) {
      const target = await eligibleRecipient(db, tenant, client, contact.id, channel, purpose);
      if (!target?.allowed || target.optout) continue;
      if (channel === 'email') {
        await sendHubNotification(db, tenant, contact.id, { recipient: target.address, subject, body }, key);
      } else {
        if (!target.consent.verifiedSender) {
          reason = 'sender_unavailable';
          continue;
        }
        // The property-scoped change-order notice is requested by staff. Membership
        // notifications are automated and retain their existing queue entry until due.
        if (!property) {
          const deferredUntil = await nextSmsWindow(db, tenant);
          if (deferredUntil) return { delivered: false, reason: 'quiet_hours', deferredUntil } as const;
        }
        const rail = configuredQuoteMessenger();
        // Production send commits its own reservation before HTTP. The simulator
        // shares the caller's transaction with its local mailbox.
        if (!(rail instanceof ProductionQuoteMessenger) && !await reserveSmsBody(db, tenant, key, body))
          return { delivered: false, reason: 'sms_quota_exceeded' } as const;
        const result = await rail.send(db, {
          tenantId: tenant,
          id: key,
          recipient: target.address,
          callbackKind: 'transactional',
          channel,
          subject,
          body,
          files: [],
        });
        if (result.state !== 'sent') return { delivered: false, reason: result.state === 'rejected' ? result.code : result.state };
      }
      return { delivered: true } as const;
    }
  }
  return { delivered: false, reason };
}
