import assert from 'node:assert/strict';
import test from 'node:test';
import { isLaunchHrefEnabled } from '../../packages/contracts/src/launch-scope.ts';
import {
  isSupportTopic, listSupportGuides, localizeSupportGuide, supportGuides,
} from '../../packages/domains/src/support-guides.ts';
import { salesFixture } from './fixtures/sales-lifecycle.ts';

const launchEnv = { FSM_ENABLE_LEGACY_MODULES: 'false' };
const spanishCategories = {
  'Getting Started': 'Primeros pasos',
  'Customers & Sales': 'Clientes y ventas',
  'Jobs & Field Mobile': 'Trabajos y móvil en campo',
  'Billing, Comms & Growth': 'Facturación, mensajes y crecimiento',
};

test('All 22 guides retain their launch routes and have complete Spanish editions', () => {
  const entries = Object.entries(supportGuides);
  assert.equal(entries.length, 22);
  for (const [topic, original] of entries) {
    assert.deepEqual(localizeSupportGuide(topic), original);
    assert.deepEqual(localizeSupportGuide(topic, 'en'), original);
    assert.deepEqual(localizeSupportGuide(topic, 'fr-CA'), original);
    const es = localizeSupportGuide(topic, 'es');
    assert.ok(es, topic);
    assert.deepEqual(localizeSupportGuide(topic, 'es-MX'), es);
    assert.equal(es.category, spanishCategories[original.category]);
    assert.equal(es.readMinutes, original.readMinutes);
    assert.equal(es.href, original.href);
    assert.ok(isLaunchHrefEnabled(es.href, launchEnv), es.href);
    for (const key of ['title', 'heading', 'summary', 'page', 'tip'] as const) {
      assert.ok(es[key].trim(), topic + '.' + key);
      assert.notEqual(es[key], original[key], topic + '.' + key);
    }
    assert.equal(es.steps.length, original.steps.length, topic);
    for (const [i, step] of es.steps.entries()) {
      assert.ok(step.trim(), topic + ' step ' + (i + 1));
      assert.notEqual(step, original.steps[i], topic + ' step ' + (i + 1));
    }
  }
});

test('Unknown and inherited topic names never resolve to guide content', () => {
  for (const topic of ['__proto__', 'constructor', 'toString', 'nonexistent']) {
    assert.equal(isSupportTopic(topic), false);
    assert.equal(localizeSupportGuide(topic), null);
    assert.equal(localizeSupportGuide(topic, 'es'), null);
  }
});

test('Authenticated supportAvailability localizes the directory and preserves the original English response', async tc => {
  const { graph } = await salesFixture(tc);
  const { original, english, spanish } = await graph(`{
    original:supportAvailability
    english:supportAvailability(locale:"en")
    spanish:supportAvailability(locale:"es")
  }`);
  const expectedEnglish = Object.entries(supportGuides).map(([topic, guide]) => ({
    topic, category: guide.category, readMinutes: guide.readMinutes, title: guide.title,
    summary: guide.summary, href: '/help/' + topic,
  }));
  assert.deepEqual(original.guides, expectedEnglish);
  assert.deepEqual(english.guides, expectedEnglish);
  assert.deepEqual(listSupportGuides(), expectedEnglish);
  const expectedSpanish = expectedEnglish.map(entry => {
    const guide = localizeSupportGuide(entry.topic, 'es');
    assert.ok(guide);
    return { ...entry, category: guide.category, title: guide.title, summary: guide.summary, page: guide.page };
  });
  assert.deepEqual(spanish.guides, expectedSpanish);
  assert.deepEqual(listSupportGuides('es-US'), expectedSpanish);
  for (const { href } of expectedSpanish) assert.ok(isLaunchHrefEnabled(href, launchEnv), href);
  assert.deepEqual({ ...spanish, guides: original.guides }, original);
});
