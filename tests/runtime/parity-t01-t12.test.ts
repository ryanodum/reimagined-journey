import { describe, test } from 'node:test';
import { verifySalesLifecycle } from './proposal-membership-scenarios.ts';

// Run the actual HTTP/worker scenarios under their parity IDs. The legacy entry points
// use the same assertions, so fixes and regressions are visible from either suite.
describe('T01 Intake, service area, duplicate customers and confirmed property visit', async () => {
  await import('./e2e-01.test.ts');
});
test('T02 Categorized assembly, tier selection, financing, signature, deposit and scope change', (t) =>
  verifySalesLifecycle(t, 'proposal'));
test('T03 Saved-card membership renewal, repair discount and included visits', (t) =>
  verifySalesLifecycle(t, 'membership'));
describe('T04 Issued deposit and milestone, scope revision and checkout lock', async () => {
  await import('./e2e-03.test.ts');
});
describe('T05 Dispatch disruption, crew reassignment and live arrival', async () => {
  await import('./e2e-05.test.ts');
});
describe('T06 Offline schedule, annotated photo, timer, parts and completed visit', async () => {
  await import('./e2e-06.test.ts');
});
describe('T07 Frozen labor, OCR job expenses, profit alerts and paid commissions', async () => {
  await import('./e2e-07.test.ts');
});
describe('T08 Two-way books, conflict resolution and payout reconciliation', async () => {
  await import('./e2e-08.test.ts');
});
describe('T09 Caller ID, voicemail and after-hours voice and SMS booking', async () => {
  await import('./e2e-09.test.ts');
});
describe('T10 Completed work, throttled reviews, segmented drip and referral credit', async () => {
  await import('./e2e-10.test.ts');
});
describe('T11 Staff permissions, restricted assistant, scoped MCP and OAuth revocation', async () => {
  await import('./e2e-11.test.ts');
});
describe('T12 Franchise royalties, commission and membership reports and data export', async () => {
  await import('./e2e-12.test.ts');
});
