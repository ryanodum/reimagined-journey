import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { verifyTwilioDelivery } from '../../../packages/connectors/src/quote-messenger.ts';
import { setBillingTerms } from '../../../packages/domains/src/invoice-terms.ts';
import {
  invoiceWorkspace,
  previewTerms,
  deliverInvoice,
  setOverdueRules,
} from '../../../packages/domains/src/invoice-notices.ts';
import { invoiceContentTx, invoiceContentMutation } from './invoice-content.ts';
import type { ApiContext } from './staff-context.ts';
export const invoiceDeliverySchema = `
 input ConfigureBillingTermInput{commandId:ID!,audience:String!,clientId:ID,term:InvoiceTerm}
 input ConfigureOverdueInput{commandId:ID!,firstDays:Int,secondDays:Int,firstMessage:String,secondMessage:String}
 input SendInvoiceInput{commandId:ID!,invoiceId:ID!,expectedRevision:Int!,contactId:ID!,channel:String!,message:String,includePdf:Boolean}
 extend type Query{invoiceDeliveryWorkspace(invoiceId:ID):Answers!,previewInvoiceTerms(clientId:ID!,issuedOn:String!):Answers!}
 extend type Mutation{setBillingTerms(input:ConfigureBillingTermInput!):Answers!,scheduleOverdueReminders(input:ConfigureOverdueInput!):Answers!,deliverInvoice(input:SendInvoiceInput!):Answers!}`;
export const invoiceDeliveryQueries = {
  invoiceDeliveryWorkspace: (_: unknown, a: { invoiceId?: string | null }, ctx: ApiContext) =>
    invoiceContentTx(ctx, false, (db, c) => invoiceWorkspace(db, c, a.invoiceId)),
  previewInvoiceTerms: (_: unknown, a: { clientId: string; issuedOn: string }, ctx: ApiContext) =>
    invoiceContentTx(ctx, false, (db, c) => previewTerms(db, c, a.clientId, a.issuedOn)),
};
export function invoiceDeliveryMutations() {
  return {
    setBillingTerms: invoiceContentMutation(setBillingTerms),
    scheduleOverdueReminders: invoiceContentMutation(setOverdueRules),
    deliverInvoice: invoiceContentMutation(deliverInvoice),
  };
}
export function invoiceCallback(root: FastifyInstance, pool: Pool) {
  root.register(async (app) => {
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_r, body, done) =>
      done(null, String(body))
    );
    app.post<{ Params: { tenant: string; delivery: string }; Body: string }>(
      '/webhooks/invoice-notices/twilio/:tenant/:delivery',
      async (q, r) => {
        const { tenant, delivery } = q.params,
          uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
        if (!uuid.test(tenant) || !uuid.test(delivery)) return r.code(404).send();
        const values = new URLSearchParams(q.body),
          status = values.get('MessageStatus'),
          ref = values.get('MessageSid'),
          to = values.get('To');
        if (
          !verifyTwilioDelivery(
            tenant,
            delivery,
            values,
            String(q.headers['x-twilio-signature'] ?? ''),
            'invoice-notices'
          )
        )
          return r.code(403).send();
        if (!ref || !to || !['delivered', 'sent', 'undelivered', 'failed'].includes(status ?? ''))
          return r.code(204).send();
        const db = await pool.connect();
        try {
          await db.query('BEGIN');
          await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
          const row = (
            await db.query(
              `SELECT d.provider_ref,d.recipient_ref,n.phase FROM invoice_deliveries d JOIN invoice_notice_dispatch n ON(n.tenant_id,n.id)=(d.tenant_id,d.id) WHERE d.tenant_id=$1 AND d.id=$2 AND d.channel='sms' FOR UPDATE OF n,d`,
              [tenant, delivery]
            )
          ).rows[0];
          if (!row || row.recipient_ref !== to || (row.provider_ref && row.provider_ref !== ref)) {
            await db.query('ROLLBACK');
            return r.code(404).send();
          }
          if (['unknown', 'accepted', 'claim'].includes(row.phase)) {
            const failed = status === 'failed' || status === 'undelivered';
            await db.query(
              'UPDATE invoice_deliveries SET state=$3,provider_ref=$4 WHERE tenant_id=$1 AND id=$2',
              [tenant, delivery, failed ? 'failed' : 'sent', ref]
            );
            await db.query(
              'UPDATE invoice_notice_dispatch SET phase=$3,reason=$4 WHERE tenant_id=$1 AND id=$2',
              [tenant, delivery, failed ? 'failed' : 'accepted', status]
            );
          }
          await db.query('COMMIT');
          return r.code(204).send();
        } catch (e) {
          await db.query('ROLLBACK');
          throw e;
        } finally {
          db.release();
        }
      }
    );
  });
}
