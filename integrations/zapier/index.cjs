const { randomUUID } = require('node:crypto');
const pkg = require('./package.json');
const field = (key, label, required = true) => ({ key, label, required, type: 'string' });
const origin = () => {
  const u = new URL(process.env.FIELDWORK_API_ORIGIN);
  if (u.protocol !== 'https:' || u.username || u.password)
    throw new Error('The integration deployment requires its HTTPS API origin.');
  return u.origin + '/v1/partners/zapier';
};
async function request(z, bundle, method, path, body) {
  const res = await z.request({
    method,
    url: origin() + path,
    headers: {
      Authorization: 'Bearer ' + bundle.authData.key,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body,
  });
  res.throwForStatus();
  return res.json;
}
const sample = {
  id: '4f2597fb-95af-43b7-9e4a-4bf43c41bb93',
  topic: 'client.created',
  recordId: 'f73ea3fc-27e1-42de-9725-1827dc53cfb8',
  recordKind: 'client',
  fields: { name: 'Example customer' },
};
const events = {
  'client.created': 'New Client',
  'client.updated': 'Updated Client',
  'request.created': 'New Request',
  'quote.created': 'New Quote',
  'quote.sent': 'Sent Quote',
  'quote.approved': 'Approved Quote',
  'job.created': 'New Job',
  'job.closed': 'Completed Job',
  'job.updated': 'Updated Job',
  'invoice.created': 'New Invoice',
  'invoice.updated': 'Updated Invoice',
};
const triggers = Object.fromEntries(
  Object.entries(events).map(([topic, noun]) => {
    const key = topic.replace('.', '_');
    return [
      key,
      {
        key,
        noun,
        display: { label: noun, description: 'Triggers when the ' + noun.toLowerCase() + ' event occurs.' },
        operation: {
          type: 'hook',
          performSubscribe: (z, b) => request(z, b, 'POST', '/hooks', { topic, targetUrl: b.targetUrl }),
          performUnsubscribe: (z, b) =>
            request(z, b, 'DELETE', '/hooks/' + encodeURIComponent(b.subscribeData.id)),
          perform: (_z, b) => [b.cleanedRequest],
          performList: (z, b) => request(z, b, 'GET', '/events/' + topic),
          sample: { ...sample, topic },
        },
      },
    ];
  }),
);
const actions = {
  createClient: [
    'Create Client',
    [field('name', 'Name'), field('email', 'Email', false), field('phone', 'Phone', false)],
  ],
  addTags: ['Add Client Tags', [field('clientId', 'Client ID'), { ...field('tags', 'Tags'), list: true }]],
  createRequest: ['Create Request', [field('clientId', 'Client ID'), field('summary', 'Request summary')]],
  requestNote: ['Add Request Note', [field('requestId', 'Request ID'), field('body', 'Internal note')]],
  createQuote: [
    'Create Quote',
    [field('clientId', 'Client ID'), field('summary', 'Customer message', false)],
  ],
  createJob: ['Create Job', [field('clientId', 'Client ID'), field('title', 'Job title')]],
};
const creates = Object.fromEntries(
  Object.entries(actions).map(([key, [name, fields]]) => [
    key,
    {
      key,
      noun: name,
      display: { label: name, description: name + ' in the connected Fieldwork workspace.' },
      operation: {
        inputFields: [field('commandId', 'Unique source command UUID'), ...fields],
        perform: async (z, b) => {
          const { commandId, ...inputs } = b.inputData;
          const data = await request(z, b, 'POST', '/actions/' + key, { commandId, inputs });
          return { id: data.id || commandId, ...data };
        },
        sample: { id: sample.id },
      },
    },
  ]),
);
module.exports = {
  version: pkg.version,
  platformVersion: require('zapier-platform-core').version,
  authentication: {
    type: 'custom',
    fields: [{ key: 'key', type: 'password', label: 'Fieldwork Zapier API key', required: true }],
    test: (z, b) => request(z, b, 'GET', '/me'),
    connectionLabel: 'Fieldwork workspace',
  },
  triggers,
  creates,
  searches: {
    findClient: {
      key: 'findClient',
      noun: 'Client',
      display: { label: 'Find Client', description: 'Finds matching clients in the connected workspace.' },
      operation: {
        inputFields: [field('search', 'Name, email or phone')],
        perform: (z, b) =>
          request(z, b, 'POST', '/actions/findClient', {
            commandId: randomUUID(),
            inputs: { search: b.inputData.search },
          }),
        sample: { id: sample.recordId, displayName: 'Example customer' },
      },
    },
  },
};
