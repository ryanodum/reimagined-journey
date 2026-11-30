import type { PoolClient } from 'pg';
import {
  configuredQuoteMessenger,
  SandboxQuoteMessenger,
  simulatedMessagingFailure,
  type Envelope,
  type DeliveryResult,
  type QuoteMessenger,
} from './quote-messenger.ts';

class LocalBookMessenger implements QuoteMessenger {
  async send(db: PoolClient, message: Envelope): Promise<DeliveryResult> {
    const failure = await simulatedMessagingFailure(db, message);
    if (failure) return failure;
    await db.query(
      'INSERT INTO book_notice_mailbox(tenant_id,id,channel,recipient,subject,body) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,id) DO NOTHING',
      [message.tenantId, message.id, message.channel, message.recipient, message.subject, message.body]
    );
    return { state: 'sent', providerRef: 'books-local-' + message.id };
  }
}
export function configuredBookMessenger(): QuoteMessenger {
  const messenger = configuredQuoteMessenger();
  return messenger instanceof SandboxQuoteMessenger ? new LocalBookMessenger() : messenger;
}
