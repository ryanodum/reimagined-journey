import { test } from 'node:test';
import { verifySalesLifecycle } from './proposal-membership-scenarios.ts';

test('Wave 1 customer proposals, signed scope changes and membership billing', (context) =>
  verifySalesLifecycle(context));
