import { formatMinor } from './quote-pdf.ts';

export function lienWaiverTerms(
  kind: string,
  project: string,
  through: string,
  amount: string,
  currency: string,
) {
  const payment = formatMinor(amount, currency);
  const covered = kind.endsWith('_final') ? 'the final payment' : 'this progress payment';
  const condition = kind.startsWith('conditional_')
    ? 'This release takes effect only when the payment of ' + payment + ' has cleared.'
    : 'I acknowledge receipt of ' + payment + ' and release these rights upon signing.';
  return (
    'For ' +
    project +
    ', I waive lien rights for labor, services and materials furnished through ' +
    through +
    ' to the extent covered by ' +
    covered +
    ' of ' +
    payment +
    '. ' +
    condition +
    ' This release excludes unpaid retainage and disputed or unpaid additional work.'
  );
}
