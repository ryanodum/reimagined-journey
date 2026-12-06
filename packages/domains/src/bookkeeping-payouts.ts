// The institution dates deposits on arrival, sometimes several days after the processor.
// A matching amount is a suggestion for an assigned bookkeeper; it never establishes identity.
export const payoutLines = `FROM payouts p
 JOIN journal_entries e ON(e.tenant_id,e.id)=(p.tenant_id,p.entry_id) AND e.posted
 JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(e.tenant_id,e.id)
 JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id)
 WHERE f.feed_type='depository' AND p.tenant_id=b.tenant_id AND p.currency=f.currency
 AND p.net_minor=b.amount_minor AND b.amount_minor>0 AND p.state='paid'
 AND p.arrival_on<=b.effective_on
 AND a.control_role='settlement_bank' AND a.active AND l.debit_minor-l.credit_minor=p.net_minor
 AND NOT EXISTS(SELECT FROM journal_entries undo WHERE undo.tenant_id=e.tenant_id AND undo.reversal_of=e.id AND undo.posted)`;

// Keep automatic candidate searches bounded. An explicitly selected journal can be older.
export const recentPayoutLines = payoutLines + ' AND p.arrival_on>=b.effective_on-7';
export const unmatchedPayout = `AND NOT EXISTS(SELECT FROM book_matches m WHERE
 (m.tenant_id,m.entry_id,m.sequence)=(l.tenant_id,l.entry_id,l.sequence) AND m.released_at IS NULL)`;
