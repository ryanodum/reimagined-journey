import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { applicationText, formatMinorMoney, systemError } from '../../apps/mobile/src/locale-text.ts';
import mobile from '../../apps/mobile/src/es.json' with { type: 'json' };
import operations from '../../apps/web/lib/es-operations.json' with { type: 'json' };

const root = fileURLToPath(new URL('../../', import.meta.url));
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []
  );
}
const controls = new Set([
  'label',
  'title',
  'placeholder',
  'aria-label',
  'accessibilityLabel',
  'accessibilityHint',
  'alt'
]);
function literalChoices(n: ts.Expression | undefined): string[] {
  if (!n) return [];
  if (ts.isStringLiteralLike(n)) return [n.text.trim()];
  if (ts.isParenthesizedExpression(n)) return literalChoices(n.expression);
  if (ts.isConditionalExpression(n))
    return [...literalChoices(n.whenTrue), ...literalChoices(n.whenFalse)];
  return [];
}
test('Spanish mobile catalog covers literal controls, accessible names and offline field errors', (ctx) => {
  const files = sourceFiles(join(root, 'apps/mobile/src')),
    store = join(root, 'packages/domains/src/field-sync-store.ts');
  const unhandled: string[] = [],
    keys = new Set<string>();
  const fixed = new Set(['USD', '(USD)', 'USD ·', 'Fieldwork.']);
  for (const f of [...files, store]) {
    const sf = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
    function check(text: string, n: ts.Node, direct = false) {
      const key = text.trim();
      if (!/[a-z]/i.test(key) || fixed.has(key)) return;
      const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
      if (direct || !Object.hasOwn(mobile, key))
        unhandled.push(relative(root, f) + ':' + line + ' ' + key);
      else keys.add(key);
    }
    function walk(n: ts.Node) {
      if (ts.isCallExpression(n) && n.expression.getText(sf) === 't')
        for (const s of literalChoices(n.arguments[0])) check(s, n);
      if (f === store && ts.isNewExpression(n)) {
        const name = n.expression.getText(sf);
        if (name === 'Error' || name === 'SyncIssue')
          for (const s of literalChoices(n.arguments?.[name === 'SyncIssue' ? 1 : 0])) check(s, n);
      }
      if (ts.isJsxText(n)) check(n.text, n, true);
      if (
        ts.isJsxAttribute(n) &&
        controls.has(n.name.getText(sf)) &&
        n.initializer &&
        ts.isStringLiteral(n.initializer)
      )
        check(n.initializer.text, n, true);
      ts.forEachChild(n, walk);
    }
    walk(sf);
  }
  assert.deepEqual(unhandled, []);
  ctx.diagnostic(
    keys.size +
      ' catalog keys verified across ' +
      files.length +
      ' mobile modules and the offline queue.'
  );
});
test('Spanish staff job and billing screens resolve each literal system label', (ctx) => {
  const files = [
    'jobs/JobRecord',
    'jobs/Import',
    'jobs/NewJob',
    'jobs/RecurringCollections',
    'jobs/Rounds',
    'billing/Billing',
    'billing/billing-pages',
    'billing/InvoiceBatches',
    'OfficeOperations',
    'billing/ProgressBilling',
    'billing/InvoiceImports',
    'billing/InvoiceHistory',
    'billing/StatementExport'
  ];
  const keys = new Set<string>();
  for (const name of files) {
    const file = join(root, 'apps/web/components/' + name + '.tsx'),
      sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(n: ts.Node) {
      if (ts.isJsxText(n))
        assert(!/[a-z]{2}/i.test(n.text), name + ' contains an untranslated label: ' + n.text.trim());
      if (ts.isCallExpression(n) && n.expression.getText(sf) === 't')
        for (const v of literalChoices(n.arguments[0])) {
          if (/[a-z]/i.test(v)) {
            assert(Object.hasOwn(operations, v), name + ' is missing ' + v);
            keys.add(v);
          }
        }
      ts.forEachChild(n, visit);
    }
    visit(sf);
  }
  ctx.diagnostic(
    keys.size + ' literal labels verified on ' + files.length + ' connected staff workflow components.'
  );
});
test('Spanish currency formatting preserves exact minor units, currency exponents and negative cents', () => {
  for (const [minor, currency, expected] of [
    ['15001', 'USD', '150,01'],
    ['43210', 'BHD', '43,210'],
    ['950000000000010002', 'EUR', '9.500.000.000.000.100,02'],
    ['-1', 'USD', '-0,01'],
    ['12345', 'JPY', '12.345']
  ])
    assert(formatMinorMoney(minor, currency, 'es').includes(expected));
  assert.equal(formatMinorMoney('15001', 'USD', 'en'), '$150.01');
  assert.equal(applicationText(' Site survey ', 'es', mobile), ' Site survey ');
  assert.equal(
    systemError('The record changed. Refresh and try again.', 'CONFLICT', 'es', mobile),
    'El registro ha cambiado. Actualiza los datos y vuelve a intentarlo.'
  );
  assert.equal(
    systemError('Service unavailable', 'FORBIDDEN', 'es', mobile),
    'No tienes permiso para realizar esta acción.'
  );
  assert.equal(systemError('Service unavailable', 'FORBIDDEN', 'en', mobile), 'Service unavailable');
});
