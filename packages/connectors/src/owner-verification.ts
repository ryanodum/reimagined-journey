import type { PoolClient } from 'pg';
export interface OwnerSms {
  tenantId: string;
  challengeId: string;
  number: string;
  code: string;
}
export interface OwnerSmsRail {
  deliver(db: PoolClient, input: OwnerSms): Promise<void>;
}
export const ownerSmsRails: Record<'production' | 'simulator', OwnerSmsRail> = {
  simulator: {
    async deliver(db, i) {
      await db.query('INSERT INTO security_sms_mailbox(tenant_id,id,recipient,body) VALUES($1,$2,$3,$4)', [
        i.tenantId,
        i.challengeId,
        i.number,
        'Fieldwork verification code ' + i.code + '. It expires in five minutes.',
      ]);
    },
  },
  production: {
    async deliver(_db, i) {
      const account = process.env.FSM_OWNER_TWILIO_ACCOUNT_SID,
        credential = process.env.FSM_OWNER_TWILIO_AUTH_TOKEN,
        from = process.env.FSM_SECURITY_SMS_FROM;
      if (
        !account ||
        !/^AC[a-fA-F\d]{32}$/.test(account) ||
        !credential ||
        !from ||
        !/^\+[1-9]\d{7,14}$/.test(from)
      )
        throw new Error('Configure the owner verification SMS sender.');
      const r = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + account + '/Messages.json', {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: 'Basic ' + Buffer.from(account + ':' + credential).toString('base64'),
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          To: i.number,
          From: from,
          Body: 'Fieldwork verification code ' + i.code + '. It expires in five minutes.',
        }),
        signal: AbortSignal.timeout(8000),
      });
      const receipt = await r.json();
      if (!r.ok || !/^SM[a-fA-F\d]{32}$/.test(receipt.sid ?? '') || receipt.account_sid !== account)
        throw new Error('Verification SMS was not accepted.');
    },
  },
};
export function ownerSmsRail() {
  const mode =
    process.env.FSM_SECURITY_SMS_MODE ?? (process.env.NODE_ENV === 'production' ? 'production' : 'simulator');
  if (mode === 'production') return ownerSmsRails.production;
  if (mode !== 'simulator' || process.env.NODE_ENV === 'production')
    throw new Error('Configure owner verification SMS transport.');
  return ownerSmsRails.simulator;
}
