const { strict: assert } = require('node:assert');
const { prepareApp, validateApp } = require('zapier-platform-core/src/tools/schema');
const definition = require('./index.cjs');
const errors = validateApp(prepareApp(definition));
assert.deepEqual(errors, [], 'Zapier Platform app definition must be valid');
console.log(
  'Validated ' +
    Object.keys(definition.triggers).length +
    ' triggers, ' +
    Object.keys(definition.creates).length +
    ' writes and ' +
    Object.keys(definition.searches).length +
    ' search against Zapier Platform Core ' +
    definition.platformVersion +
    '.',
);
