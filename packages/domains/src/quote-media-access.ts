import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/types.ts';
import { CrmError } from './crm.ts';
import { decision, staffQuoteContext } from './quotes-access.ts';
import { MediaError, type QuoteMediaKind } from './quote-media.ts';
export async function authorizeQuoteMedia(
  db: PoolClient,
  policy: TrustedPolicyContext,
  quote: string,
  kind?: QuoteMediaKind,
  lock = false
) {
  const auth = await staffQuoteContext(
    db,
    {
      actor: { tenantId: policy.account.id, memberId: policy.principal.id },
      policy: { ...policy, transaction: db },
    },
    quote,
    lock
  ).catch((error) => {
    if (error instanceof CrmError && error.code === 'NOT_FOUND')
      throw new MediaError(404, 'Quote unavailable.');
    throw error;
  });
  const read = decision(auth, 'FIN-013', 'read');
  if (!read.allowed) throw new MediaError(403, 'Access to this quote is restricted.');
  if (!kind) return { auth, read };
  const result = await db.query<{ status: string }>(
    'SELECT status FROM quotes WHERE tenant_id=$1 AND id=$2',
    [policy.account.id, quote]
  );
  const status = result.rows[0]?.status;
  if (status !== 'draft' && status !== 'changes_requested')
    throw new MediaError(409, 'This quote revision is closed.');
  const evidence = {
    ...auth.policy.evidence,
    transition: { expected: status, current: status, permitted: true },
    requiredChecks: [{ kind: 'parent_media' as const, featureId: 'FIN-013', targetId: quote }],
    nestedChecks: [{ kind: 'parent_media' as const, decision: read }],
  };
  const feature = kind === 'line' ? 'FIN-018' : kind === 'intro' ? 'FIN-022' : 'FIN-023';
  if (!decision({ ...auth, policy: { ...auth.policy, evidence } }, feature).allowed)
    throw new MediaError(403, 'The current plan or permissions do not allow this upload.');
  return { auth, read };
}
