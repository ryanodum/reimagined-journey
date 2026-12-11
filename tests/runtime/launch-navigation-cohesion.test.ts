import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import * as launchScope from '../../packages/contracts/src/launch-scope.ts';
import translations from '../../apps/web/lib/es-workspace-shell.json' with { type: 'json' };

const web = new URL('../../apps/web/', import.meta.url);
const workspace = new URL('app/(workspace)/', web);
const source = (file: string) => readFileSync(new URL(file, web), 'utf8');
const launchEnv = { FSM_ENABLE_LEGACY_MODULES: 'false' };
const routes = new Set(readdirSync(workspace, { recursive: true, encoding: 'utf8' })
  .map(file => '/' + file.replaceAll('\\', '/'))
  .filter(file => file.endsWith('/page.tsx'))
  .map(file => file.slice(0, -'/page.tsx'.length)));
for (const route of routes) {
  // Optional catch-all pages also handle their parent URL (e.g. /reports).
  if (/\/\[\[\.\.\.[^/]+\]\]$/.test(route)) routes.add(route.slice(0, route.lastIndexOf('/')));
}

const destinations = [
  { href: '/marketing/retention', title: 'Google Reviews', group: 'Your customers' },
  { href: '/settings/email-routing', title: 'Email sending', group: 'Your customers' },
  { href: '/settings/phone/routing', title: 'Text messaging & 10DLC', group: 'Your customers' },
  { href: '/today/setup', title: 'Launch setup', group: 'Running the business' },
  { href: '/clients/tools', title: 'Import customers & history', shellLabel: 'Import data', group: 'Your account' },
  { href: '/settings/imports/invoices', title: 'Invoice imports', group: 'Your account' },
];

// Include permission-dependent tools, both inbox destinations and customer search results.
// The two computed hrefs point to the page and setting objects audited in the same walk.
function targets(expression: ts.Node): string[] {
  if (ts.isJsxExpression(expression) && expression.expression) return targets(expression.expression);
  if (ts.isStringLiteralLike(expression)) return [expression.text];
  if (ts.isConditionalExpression(expression)) return [...targets(expression.whenTrue), ...targets(expression.whenFalse)];
  if (ts.isPropertyAccessExpression(expression) && ['p.href', 'x.href'].includes(expression.getText())) return [];
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      ts.isStringLiteralLike(expression.left) && expression.right.getText() === 'c.id') return [expression.left.text + '[id]'];
  assert.fail('Unaccounted navigation target: ' + expression.getText());
}

test('every shell and settings destination has a workspace page and launch-only links respect launch scope', () => {
  for (const file of ['Shell.tsx', 'SettingsDirectory.tsx']) {
    const text = source('components/' + file);
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function check(node: ts.Node) {
      const tool = ts.isCallExpression(node) && node.expression.getText() === 'tool';
      const href = tool ? node.arguments[1] :
        (ts.isJsxAttribute(node) || ts.isPropertyAssignment(node)) && node.name.getText() === 'href' ? node.initializer : undefined;
      if (href) for (const target of targets(href)) {
        if (target.startsWith('#')) continue;
        assert.ok(routes.has(target.split(/[?#]/, 1)[0]), file + ' has no workspace page for ' + target);
        if (launchScope.isLaunchHrefEnabled(target, launchEnv)) continue;
        if (tool) {
          assert.match(text, /if \(enabled && isLaunchHrefEnabled\(href, launchEnv\)\) more\.push/);
        } else if (file === 'SettingsDirectory.tsx') {
          assert.equal(target, '/settings/field-terminals');
          assert.match(node.parent.getText(), /access:\s*'terminal'/);
          assert.match(text, /legacyModules && terminal/);
          assert.match(text, /isLaunchHrefEnabled\(x\.href, launchEnv\) &&/);
        } else {
          assert.equal(target, '/accounts');
          let parent: ts.Node | undefined = node.parent;
          while (parent && !(ts.isConditionalExpression(parent) && parent.condition.getText() === 'canSwitchWorkspace') &&
            !(ts.isBinaryExpression(parent) && parent.left.getText() === 'canSwitchWorkspace' &&
              parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) parent = parent.parent;
          assert.ok(parent, 'Workspace switch link must respect launch scope');
          assert.match(text, /canSwitchWorkspace = isLaunchHrefEnabled\('\/accounts', launchEnv\)/);
        }
      }
      ts.forEachChild(node, check);
    }
    check(ast);
  }
});

const requireWeb = createRequire(new URL('package.json', web));
const { createElement, createContext } = requireWeb('react');
const { renderToStaticMarkup } = requireWeb('react-dom/server');
function renderNavigation(role: string, es = false) {
  const dictionary: Record<string, string> = translations;
  const modules: Record<string, unknown> = {
    'next/link': ({ href, children }: { href: string; children: unknown }) => createElement('a', { href }, children),
    'next/navigation': { usePathname: () => '/today', useRouter: () => ({}) },
    '../../../packages/contracts/src/launch-scope.ts': launchScope,
    '../lib/staff': { titleCase: (label: string) => label },
    './WebLocale': { useWebLocale: () => ({ t: (key: string) => es ? dictionary[key] ?? key : key }) },
    './WorkspaceContext': { WorkspaceContext: createContext(null), useWorkspace: () => ({ role, legacyModules: false }) },
    './workspace/OfficeContext': { officeContext: createContext(null), useOffice: () => ({ card: null }) },
    './workspace/OfficeIcon': { OfficeIcon: () => null, OfficeBrand: () => null },
    './ui': { Icon: () => null },
    './LiveCommsBanner': { LiveCommsBanner: () => null },
  };
  function render(file: string, name: string): string {
    const code = ts.transpileModule(source('components/' + file), { fileName: file, compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    } }).outputText;
    const exports: Record<string, unknown> = {};
    new Function('require', 'exports', code)((id: string) => modules[id] ?? requireWeb(id), exports);
    return renderToStaticMarkup(createElement(exports[name], { role, portalOrigin: '', legacyModules: false }));
  }
  return { shell: render('Shell.tsx', 'Shell'), directory: render('SettingsDirectory.tsx', 'default') };
}

test('launch owners and admins see each translated destination before optional terminal access loads', () => {
  for (const role of ['owner', 'admin', 'field_crew']) {
    const { shell, directory } = renderNavigation(role);
    const { shell: spanishShell, directory: spanishDirectory } = renderNavigation(role, true);
    const sidebar = shell.match(/<nav class="office-primary"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
    assert.ok(sidebar);
    assert.equal(sidebar.includes('href="/marketing/retention"'), role !== 'field_crew');
    for (const html of [shell, directory]) {
      for (const [, href] of html.matchAll(/<a[^>]* href="(\/[^"]*)"/g)) {
        assert.ok(launchScope.isLaunchHrefEnabled(href, launchEnv), role + ' can reach a deferred route: ' + href);
        assert.ok(routes.has(href.split(/[?#]/, 1)[0]), href);
      }
    }
    for (const { href, title, shellLabel, group } of destinations) {
      const link = 'href="' + href + '"';
      assert.equal(shell.includes(link), role !== 'field_crew', role + ' shell ' + href);
      assert.equal(directory.includes(link), role !== 'field_crew', role + ' directory ' + href);
      if (role === 'field_crew') continue;
      const section = directory.split('>' + group + '</h2>')[1]?.split('</section>')[0];
      assert.ok(section?.includes(link), group + ' is missing ' + href);
      const card = section.split(link)[1].split('</a>')[0];
      const escape = (value: string) => value.replaceAll('&', '&amp;');
      assert.ok(card.includes('<strong>' + escape(title) + '</strong>'), title);
      const detail = card.match(/<\/strong><span>([^<]+)<\/span>/)?.[1];
      assert.ok(detail, title);
      const dictionary: Record<string, string> = translations;
      for (const [key, html] of [[title, spanishDirectory], [detail, spanishDirectory], [shellLabel ?? title, spanishShell]]) {
        assert.ok(dictionary[key]?.trim() && dictionary[key] !== key, key);
        assert.ok(html.includes(escape(dictionary[key])), key);
      }
    }
  }
});

test('the help index redirects to support and the reviews page is titled Google Reviews', () => {
  assert.match(source('app/(workspace)/help/page.tsx'), /import { redirect } from 'next\/navigation';[\s\S]*redirect\('\/support'\)/);
  assert.ok(routes.has('/support'));
  assert.match(source('app/(workspace)/marketing/retention/page.tsx'), /export const metadata = { title: 'Google Reviews' }/);
});
