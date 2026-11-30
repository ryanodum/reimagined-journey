import type { Workflow } from '../../../packages/domains/src/pipeline.ts';
import { PipelineError } from '../../../packages/domains/src/pipeline.ts';
import { convertIntakeRequest, reviewIntakeRequest } from '../../../packages/domains/src/intake.ts';
import { archiveQuote, captureOnsiteApproval } from '../../../packages/domains/src/quotes.ts';
import { sendQuote } from '../../../packages/domains/src/quote-delivery.ts';

const invalid = (message: string) => new PipelineError('INVALID_INPUT', message);
export const pipelineWorkflow: Workflow = async (db, ctx, card, to, input) => {
  if (to === 'draft' && card.requestId && !card.quoteId) {
    await convertIntakeRequest(db, ctx.actor, {
      requestId: card.requestId,
      commandId: input.commandId,
      target: 'quote',
    });
    return;
  }
  if (to === 'lost' && !card.quoteId && card.requestId) {
    if (!input.lossReason?.trim() || input.lossReason.trim().length > 250)
      throw invalid('Enter a loss reason of up to 250 characters.');
    await reviewIntakeRequest(db, ctx.actor, { requestId: card.requestId, action: 'decline' });
    await db.query('UPDATE pipeline_opportunities SET loss_reason=$3 WHERE tenant_id=$1 AND id=$2', [
      ctx.actor.tenantId,
      card.id,
      input.lossReason.trim(),
    ]);
    return;
  }
  if (!card.quoteId) throw invalid('Convert the request to a draft quote before this stage.');
  if (input.quoteRevision == null || card.quoteRevision !== input.quoteRevision)
    throw new PipelineError('CONFLICT', 'The quote revision changed. Reopen the opportunity.');
  const key = { requestId: input.commandId, quoteId: card.quoteId, expectedRevision: input.quoteRevision };
  if (to === 'sent') {
    if (!input.contactId || !['email', 'sms'].includes(input.channel ?? ''))
      throw invalid('Choose a recipient and delivery channel.');
    await sendQuote(db, ctx.policy, {
      ...key,
      commandId: input.commandId,
      contactId: input.contactId,
      channel: input.channel!,
      includePdf: input.channel === 'email',
    });
  } else if (to === 'won') {
    if (!input.customerApprovalConfirmed)
      throw invalid('Confirm the customer has approved the current quote before recording approval.');
    await captureOnsiteApproval(db, ctx, { ...key, consent: true });
  } else if (to === 'lost') {
    if (!input.lossReason?.trim() || input.lossReason.trim().length > 250)
      throw invalid('Enter a loss reason of up to 250 characters.');
    await archiveQuote(db, ctx, { ...key, reason: input.lossReason.trim() });
  } else throw invalid('This move would require a backward workflow transition.');
};
