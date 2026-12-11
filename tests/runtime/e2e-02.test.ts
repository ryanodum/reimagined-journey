import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { drainDeveloperHook } from '../../packages/domains/src/developer-events.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
import type { PublicQuote, QuoteActionResult } from '../../packages/contracts/src/quote-proposal.ts';
import { buildServer } from '../../services/api/src/server.ts';
import { verifyQuoteDeposit } from './fixtures/quote-deposit.ts';
import { drainQuoteDelivery } from '../../services/worker/src/quote-delivery.ts';

type Entity = { id: string };
type Quote = Entity & { number: string; status: string; revision: number };
type Json = Record<string, unknown>;
const uuid = randomUUID;
const baseFields = 'id number status revision';
function env(key: string) {
  const value = process.env[key];
  assert(value, key);
  return value;
}

// JSONB normalizes object storage order. Verify the external audit format independently of the signer.
function canonicalHash(value: unknown) {
  const json = JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]])
        )
      : v
  );
  return createHash('sha256').update(json).digest();
}

test('E2E-02 | Reusable proposal, option pricing, scoped review and media, signatures and converted job', async () => {
  const db = new Pool({ connectionString: env('FSM_TEST_DATABASE_URL') });
  const worker = new Pool({
    connectionString: env('FSM_TEST_DATABASE_URL'),
    options: '-c role=fsm_worker_runtime'
  });
  const app = new Pool({ connectionString: env('FSM_DATABASE_URL') });
  const identity = new Pool({ connectionString: env('FSM_IDENTITY_DATABASE_URL') });
  const tenant = uuid(),
    ownerId = uuid(),
    managerId = uuid(),
    ownerIdentity = uuid(),
    managerIdentity = uuid();
  const adminEmail = 'estimator-' + tenant + '@example.test',
    managerEmail = 'manager-' + tenant + '@example.test',
    password = uuid() + uuid();
  const clientEmail = 'recipient-' + tenant + '@example.test',
    reviewId = uuid();
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await db.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Juniper Grounds','US','USD')",
      [tenant]
    );
    await db.query('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$5),($3,$4,$5)', [
      ownerIdentity,
      adminEmail,
      managerIdentity,
      managerEmail,
      await hashPassword(password)
    ]);
    await db.query(
      `INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
      VALUES($1,$2,$3,'Administrator','admin','active',now()),($1,$4,$5,'Field crew','field_crew','active',now())`,
      [tenant, ownerId, ownerIdentity, managerId, managerIdentity]
    );
    await db.query(
      `INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
      VALUES($1,'Grow',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),39900)`,
      [tenant]
    );
    await db.query(
      `INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
      VALUES($1,$2,'quotes','read','all','allow',$3),($1,$2,'clients','read','all','allow',$3),
      ($1,$2,'pricing','read',NULL,'deny',$3)`,
      [tenant, managerId, ownerId]
    );
    await db.query(
      `INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled)
      VALUES($1,'stripe_connect','US','simulator:wallet','acct_testE2E',true)`,
      [tenant]
    );
    const social = uuid(),
      profile = uuid();
    await db.query(
      `INSERT INTO social_accounts(tenant_id,id,channel,provider_object_id,credential_vault_ref,verified_at)
      VALUES($1,$2,'google_business','test-location','sim://test',now())`,
      [tenant, social]
    );
    await db.query(
      `INSERT INTO business_profiles(tenant_id,id,social_account_id,provider_location_id,verification_state,display_name)
      VALUES($1,$2,$3,'test-location','verified','Juniper Grounds')`,
      [tenant, profile, social]
    );
    await db.query(
      `INSERT INTO google_reviews(tenant_id,id,profile_id,provider_review_id,author_display,rating,body,reviewed_at)
      VALUES($1,$2,$3,'provider-1','Jordan',5,'Careful work in the garden.',now())`,
      [tenant, reviewId, profile]
    );
    server = await buildServer({ appPool: app, identityPool: identity });
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    function request(path: string, body?: unknown, token?: string) {
      return fetch(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: 'Bearer ' + token } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    }
    async function json<T>(res: Response, status = 200): Promise<T> {
      const body = await res.text();
      assert.equal(res.status, status, body.slice(0, 1600));
      return JSON.parse(body);
    }
    const login = async (email: string) =>
      (
        await json<{ accessToken: string }>(
          await request('/v1/session/login', { email, password, tenantId: tenant })
        )
      ).accessToken;
    const owner = await login(adminEmail),
      manager = await login(managerEmail);
    async function graph<T>(
      query: string,
      variables: Json = {},
      token = owner,
      expectedError = false
    ): Promise<T> {
      const result = await json<{ data: T; errors?: { message: string; extensions?: { code: string } }[] }>(
        await request('/api/graphql/2026-11-01', { query, variables }, token)
      );
      if (expectedError) assert(result.errors?.length, 'operation should be forbidden');
      else assert.equal(result.errors, undefined, JSON.stringify(result.errors));
      return result.data;
    }
    async function mutate<T>(name: string, type: string, input: Json, fields: string): Promise<T> {
      const result = await graph<Record<string, T>>(
        'mutation($input:' + type + '!){' + name + '(input:$input){' + fields + '}}',
        { input }
      );
      return result[name];
    }
    const client = await mutate<Entity>(
      'createClient',
      'CreateClientInput',
      {
        requestId: uuid(),
        displayName: 'Robin Gardener',
        kind: 'person',
        contact: {
          displayName: 'Robin Gardener',
          billingContact: true,
          hubAccess: true,
          emailAllowed: true,
          methods: [{ kind: 'email', value: clientEmail, primary: true }]
        }
      },
      'id'
    );
    const property = await mutate<Entity>(
      'createProperty',
      'CreatePropertyInput',
      {
        requestId: uuid(),
        clientId: client.id,
        label: 'Garden',
        addressLine: '14 Garden Road',
        city: 'Boston',
        countryCode: 'US',
        latitude: 42.35,
        longitude: -71.05
      },
      'id'
    );
    await mutate<Entity>(
      'createClientContact',
      'CreateClientContactInput',
      {
        requestId: uuid(),
        clientId: client.id,
        displayName: 'Other recipient',
        hubAccess: true,
        methods: [{ kind: 'email', value: 'other-' + clientEmail, primary: true }]
      },
      'id'
    );
    const { clientDetail } = await graph<{
      clientDetail: { contacts: { id: string; displayName: string }[] };
    }>('query($id:ID!){clientDetail(clientId:$id){contacts{id displayName}}}', { id: client.id });
    const contact = clientDetail.contacts.find((c) => c.displayName === 'Robin Gardener')!;
    assert(contact);
    const getContactSession = async (email: string) => {
      await json(await request('/hub/access/request', { tenantId: tenant, email }), 202);
      const mail = await db.query(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
        [tenant, email]
      );
      const proof = /#verify=([^\s]+)/.exec(mail.rows[0].body_text)?.[1];
      assert(proof);
      return (await json<{ sessionToken: string }>(await request('/hub/access/exchange', { token: proof })))
        .sessionToken;
    };
    const otherSession = await getContactSession('other-' + clientEmail);
    const preview = await mutate<{ sessionToken: string }>(
      'startHubPreview',
      'HubContactInput',
      { clientId: client.id, contactId: contact.id },
      'sessionToken'
    );
    const wood = await mutate<Entity>(
      'savePricebookItem',
      'SavePricebookItemInput',
      {
        commandId: uuid(),
        kind: 'material',
        currency: 'USD',
        name: 'Cedar timber',
        unitCostMinor: '2000',
        unitPriceMinor: '3500'
      },
      'id'
    );
    const labor = await mutate<Entity>(
      'savePricebookItem',
      'SavePricebookItemInput',
      {
        commandId: uuid(),
        kind: 'labor',
        currency: 'USD',
        name: 'Installation labor',
        unitCostMinor: '2000',
        unitPriceMinor: '5000'
      },
      'id'
    );
    const assembly = await mutate<Entity>(
      'savePricebookItem',
      'SavePricebookItemInput',
      {
        commandId: uuid(),
        kind: 'assembly',
        currency: 'USD',
        name: 'Raised bed',
        markupBps: 2000,
        components: [
          { itemId: wood.id, quantity: '2', markupBps: 10000 },
          { itemId: labor.id, quantity: '1', markupBps: 0 }
        ]
      },
      'id'
    );
    const lines = [
      { name: 'Raised bed', catalogItemId: assembly.id, quantity: '1', unitPriceMinor: '10000', unitCostMinor: '6000' },
      {
        name: 'Compost',
        quantity: '1',
        unitPriceMinor: '5000',
        unitCostMinor: '1500',
        optional: true,
        preselected: true
      },
      {
        name: 'Mulch',
        quantity: '2',
        unitPriceMinor: '1500',
        unitCostMinor: '500',
        optional: true,
        preselected: false
      }
    ];
    const templateQuote = await mutate<Quote>(
      'createQuote',
      'CreateQuoteInput',
      {
        requestId: uuid(),
        clientId: client.id,
        propertyId: property.id,
        signatureRequired: true,
        depositMode: 'percent',
        depositBps: 2000,
        lines
      },
      baseFields
    );
    const template = await mutate<Entity>(
      'saveQuoteTemplate',
      'SaveQuoteTemplateInput',
      {
        requestId: uuid(),
        quoteId: templateQuote.id,
        expectedRevision: templateQuote.revision,
        name: 'Raised-bed installation'
      },
      'id'
    );
    const fresh = await mutate<Quote>(
      'createQuote',
      'CreateQuoteInput',
      { requestId: uuid(), clientId: client.id, propertyId: property.id },
      baseFields
    );
    let quote = await mutate<Quote>(
      'applyQuoteTemplate',
      'ApplyQuoteTemplateInput',
      { requestId: uuid(), quoteId: fresh.id, expectedRevision: fresh.revision, templateId: template.id },
      baseFields
    );
    const loadStaff = async () =>
      (
        await graph<{
          quote: Quote & {
            marginMinor: string;
            marginBps: number;
            canEditCosts: boolean;
            lines: { id: string; name: string; unitPriceMinor: string; unitCostMinor: string }[];
          };
        }>(
          'query($id:ID!){quote(id:$id){' +
            baseFields +
            ' marginMinor marginBps canEditCosts lines{id name unitPriceMinor unitCostMinor}}}',
          { id: quote.id }
        )
      ).quote;
    const quoted = await loadStaff();
    assert.equal(quoted.lines.length, 3);
    assert.equal(quoted.lines.find(l => l.name === 'Raised bed')?.unitPriceMinor, '10000', 'saved assembly retains component-derived price across draft and template writes');
    // Older drafts could store the catalog default markup alongside the component-derived price.
    const originalAssembly = quoted.lines.find(l => l.name === 'Raised bed')!;
    await db.query('UPDATE quote_lines SET markup_rate=0.20 WHERE tenant_id=$1 AND id=$2', [tenant, originalAssembly.id]);
    quote = await mutate<Quote>('saveQuoteDraft','SaveQuoteDraftInput',{
      requestId: uuid(),quoteId:quote.id,expectedRevision:quote.revision,clientMessage:'Installation proposal',lines:quoted.lines.map(l =>
        l.id===originalAssembly.id ? {id:l.id,unitCostMinor:l.unitCostMinor,unitPriceMinor:l.unitPriceMinor,markupRate:'0.20'} : {id:l.id})
    },baseFields);
    assert.equal((await loadStaff()).lines.find(l=>l.id===originalAssembly.id)?.unitPriceMinor,'10000');
    assert(quoted.canEditCosts);
    assert.equal(quoted.marginMinor, '7500');
    assert.equal(quoted.marginBps, 5000);
    const scoped = await graph<{
      quote: {
        marginMinor: string | null;
        lines: { unitCostMinor: string | null; unitPriceMinor: string | null }[];
      };
    }>(
      'query($id:ID!){quote(id:$id){marginMinor lines{unitCostMinor unitPriceMinor}}}',
      { id: quote.id },
      manager
    );
    assert.equal(scoped.quote.marginMinor, null);
    assert(scoped.quote.lines.every((l) => l.unitCostMinor === null && l.unitPriceMinor === null));
    const photo = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
    function uploadResponse(kind: string, commandId = uuid(), body: Buffer = photo, mime = 'image/jpeg') {
      return fetch(origin + '/v1/quotes/' + quote.id + '/media/' + kind, {
        method: 'POST',
        body: new Uint8Array(body),
        headers: {
          authorization: 'Bearer ' + owner,
          'content-type': mime,
          'x-file-name': 'garden.jpg',
          'idempotency-key': commandId
        }
      });
    }
    async function upload(kind: string, commandId = uuid()) {
      return (await json<{ assetId: string }>(await uploadResponse(kind, commandId), 201)).assetId;
    }
    const duplicateKey = uuid();
    const [image, repeatedImage] = await Promise.all([
      upload('line', duplicateKey),
      upload('line', duplicateKey)
    ]);
    assert.equal(image, repeatedImage);
    assert.equal((await uploadResponse('line', uuid(), Buffer.from('invalid image'))).status, 422);
    assert.equal((await uploadResponse('line', uuid(), photo, 'image/png')).status, 422);
    const gallery = await upload('gallery'),
      secondGallery = await upload('gallery'),
      header = await upload('intro'),
      hidden = await upload('gallery');
    assert.equal(
      (await request('/v1/quotes/' + templateQuote.id + '/media/' + image, undefined, owner)).status,
      404
    );
    const saveInput = {
      requestId: uuid(),
      quoteId: quote.id,
      expectedRevision: quote.revision,
      reviewIds: [reviewId]
    };
    await graph(
      'mutation($input:SaveQuoteDraftInput!){saveQuoteDraft(input:$input){id}}',
      { input: saveInput },
      owner,
      true
    );
    await db.query(
      "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now()-interval '1 minute',NULL,'[)'),9900)",
      [tenant]
    );
    const itemSection = uuid();
    quote = await mutate<Quote>(
      'saveQuoteDraft',
      'SaveQuoteDraftInput',
      {
        ...saveInput,
        requestId: uuid(),
        reviewIds: [reviewId],
        clientMessage: 'A cedar bed for the south garden.',
        terms: 'Payment due on completion.',
        sections: [
          {
            kind: 'intro',
            title: 'A garden for Robin',
            body: 'A cedar bed for spring planting.',
            headerImageId: header
          },
          { id: itemSection, kind: 'items', title: 'Installation' },
          { kind: 'text', title: 'Access', body: 'Use the side gate.' },
          { kind: 'gallery', title: 'Project photos', assetIds: [gallery, secondGallery] },
          { kind: 'reviews', title: 'Client reviews' }
        ],
        lines: quoted.lines.map((l, i) => ({
          ...lines[i],
          id: l.id,
          sectionId: itemSection,
          ...(i === 0 ? { imageId: image } : {})
        }))
      },
      baseFields
    );
    const fullTemplate = await mutate<Entity>(
      'saveQuoteTemplate',
      'SaveQuoteTemplateInput',
      {
        requestId: uuid(),
        quoteId: quote.id,
        expectedRevision: quote.revision,
        name: 'Complete garden proposal'
      },
      'id'
    );
    const onsiteDraft = await mutate<Quote>(
      'createQuote',
      'CreateQuoteInput',
      { requestId: uuid(), clientId: client.id, propertyId: property.id },
      baseFields
    );
    const onsiteQuote = await mutate<Quote>(
      'applyQuoteTemplate',
      'ApplyQuoteTemplateInput',
      {
        requestId: uuid(),
        quoteId: onsiteDraft.id,
        expectedRevision: onsiteDraft.revision,
        templateId: fullTemplate.id
      },
      baseFields
    );
    const duplicate = await graph<{ previewQuote: PublicQuote }>(
      'query($id:ID!){previewQuote(id:$id){totalMinor depositMinor sections{kind body headerImageId assetIds} lines{name imageId} reviews{text}}}',
      { id: onsiteQuote.id }
    );
    assert.deepEqual(duplicate.previewQuote.sections.find((s) => s.kind === 'gallery')!.assetIds, [
      gallery,
      secondGallery
    ]);
    assert.equal(duplicate.previewQuote.sections.find((s) => s.kind === 'intro')!.headerImageId, header);
    assert.equal(duplicate.previewQuote.sections.find((s) => s.kind === 'text')!.body, 'Use the side gate.');
    const proposal = await graph<{ previewQuote: PublicQuote }>(
      'query($id:ID!){previewQuote(id:$id){id revision totalMinor depositMinor lines{id name optional preselected selected imageId} sections{kind body assetIds} reviews{text}}}',
      { id: quote.id }
    );
    assert.equal(proposal.previewQuote.reviews[0].text, 'Careful work in the garden.');
    assert(proposal.previewQuote.lines.find((l) => l.imageId === image));
    const prefix = '/hub/quotes/' + quote.id;
    assert.equal((await request(prefix, undefined, otherSession)).status, 404);
    const send = async () =>
      mutate<{ id: string; revision: number }>(
        'sendQuote',
        'SendQuoteInput',
        {
          commandId: uuid(),
          quoteId: quote.id,
          expectedRevision: quote.revision,
          contactId: contact.id,
          channel: 'email',
          includePdf: true,
          attachmentIds: [],
          reminderDays: [],
          internalReminderDays: []
        },
        'id revision'
      );
    async function deliverySession(deliveryId: string) {
      await drainQuoteDelivery(worker, tenant);
      const sent = await db.query(
        'SELECT m.body FROM quote_message_queue q JOIN quote_delivery_sim_mailbox m USING(tenant_id,id) WHERE q.tenant_id=$1 AND q.delivery_id=$2 AND q.reminder_id IS NULL',
        [tenant, deliveryId]
      );
      assert(
        sent.rowCount,
        JSON.stringify(
          (
            await db.query(
              'SELECT state,failure_code,attempts FROM quote_message_queue WHERE tenant_id=$1 AND delivery_id=$2',
              [tenant, deliveryId]
            )
          ).rows
        )
      );
      const proof = /#verify=([^\s]+)/.exec(sent.rows[0].body)?.[1];
      assert(proof);
      return (await json<{ sessionToken: string }>(await request('/hub/access/exchange', { token: proof })))
        .sessionToken;
    }
    let session = await deliverySession((await send()).id);
    const delivered = await json<PublicQuote>(await request(prefix, undefined, session));
    assert.equal(delivered.revision, quote.revision);
    assert.equal(delivered.status, 'awaiting_response');
    assert.deepEqual(
      delivered.reviews.map((r) => r.text),
      ['Careful work in the garden.']
    );
    assert(!/unitCostMinor|marginMinor|markupRate|profitMinor/.test(JSON.stringify(delivered)));
    assert.equal((await request(prefix, undefined, otherSession)).status, 404);
    assert.equal((await request(prefix + '/media/' + hidden, undefined, session)).status, 404);
    const visibleImage = await request(prefix + '/media/' + image, undefined, session);
    assert.equal(visibleImage.status, 200);
    assert.match(visibleImage.headers.get('content-type') ?? '', /^image\//);
    const mulch = delivered.lines.find((l) => l.name === 'Mulch')!,
      compost = delivered.lines.find((l) => l.name === 'Compost')!;
    assert(compost.preselected && compost.selected && !mulch.selected);
    await db.query("UPDATE subscriptions SET plan='Connect' WHERE tenant_id=$1", [tenant]);
    const downgraded = await json<PublicQuote & { canSelectOptions: boolean }>(
      await request(prefix, undefined, session)
    );
    assert.equal(downgraded.totalMinor, '15000');
    assert.equal(downgraded.canSelectOptions, false);
    assert.equal(
      (await request(prefix + '/selection', { expectedRevision: quote.revision, selectedIds: [] }, session))
        .status,
      403
    );
    assert.equal(
      (
        await request(
          prefix + '/approve',
          {
            requestId: uuid(),
            expectedRevision: quote.revision,
            selectedIds: [],
            consent: true,
            signature: { method: 'typed', name: 'Not persisted', consent: true }
          },
          session
        )
      ).status,
      403
    );
    await db.query("UPDATE subscriptions SET plan='Grow' WHERE tenant_id=$1", [tenant]);
    assert.equal(
      (
        await request(
          prefix + '/selection',
          { expectedRevision: quote.revision, selectedIds: [uuid()] },
          session
        )
      ).status,
      400
    );
    const selected = await json<PublicQuote>(
      await request(prefix + '/selection', { expectedRevision: quote.revision, selectedIds: [] }, session)
    );
    assert.deepEqual([selected.totalMinor, selected.depositMinor], ['10000', '2000']);
    const restored = await json<PublicQuote>(
      await request(
        prefix + '/selection',
        { expectedRevision: quote.revision, selectedIds: [compost.id] },
        session
      )
    );
    assert.deepEqual([restored.totalMinor, restored.depositMinor], ['15000', '3000']);
    const partner = async (name:string, type:string, input:Json) =>
      (await graph<Record<string,{id:string;grantId:string;appId:string}>>(
        'mutation($i:'+type+'!){'+name+'(input:$i)}',{i:input}))[name]!;
    const redirect='http://127.0.0.1:8932/quote-callback';
    const scopes=['hooks:manage','search_quotes'];
    const application=await partner('registerDeveloperApp','DeveloperAppInput',{
      name:'Quote notifications',slug:'quote-'+tenant,redirectUris:[redirect],scopes,confidential:false});
    const consent=await partner('authorizePartner','AppConsentInput',{clientId:application.appId,redirectUri:redirect,
      scopes,state:uuid(),codeChallenge:createHash('sha256').update(randomBytes(48)).digest('base64url')});
    await partner('subscribeWebhook','DeveloperHookInput',{grantId:consent.grantId,topic:'quote.change_requested',mode:'simulator'});
    await partner('subscribeWebhook','DeveloperHookInput',{grantId:consent.grantId,topic:'quote.archived',mode:'simulator'});
    const change = {
      requestId: uuid(),
      expectedRevision: quote.revision,
      details: 'Please allow access after 10 AM.'
    };
    assert.equal((await request(prefix + '/changes', change, preview.sessionToken)).status, 403);
    const changed = await json<QuoteActionResult>(await request(prefix + '/changes', change, session));
    assert.equal(changed.status, 'changes_requested');
    await json<QuoteActionResult>(await request(prefix + '/changes', change, session));
    const emitted = await db.query(
      "SELECT aggregate_id,payload FROM outbox_events WHERE tenant_id=$1 AND topic='quote.change_requested' AND payload->>'quoteId'=$2",
      [tenant, quote.id]);
    assert.equal(emitted.rowCount, 1);
    assert.equal(emitted.rows[0].payload.revision, changed.revision);
    assert.equal(emitted.rows[0].aggregate_id, emitted.rows[0].payload.changeId);
    const archiveCandidate=await mutate<Quote>('createQuote','CreateQuoteInput',{requestId:uuid(),clientId:client.id,propertyId:property.id,lines:[{name:'Inspection',quantity:'1',unitPriceMinor:'1000'}]},baseFields);
    const archiving={requestId:uuid(),quoteId:archiveCandidate.id,expectedRevision:archiveCandidate.revision,reason:'Customer withdrew'};
    await mutate('archiveQuote','ArchiveQuoteInput',archiving,baseFields.replace('number ',''));
    await mutate('archiveQuote','ArchiveQuoteInput',archiving,baseFields.replace('number ',''));
    while(await drainDeveloperHook(worker,tenant,origin)) {}
    const hookReceipts=await db.query(
      "SELECT body->>'topic' topic, body->>'recordId' record, body->>'revision' revision,attempts FROM developer_sim_hook_receipts WHERE tenant_id=$1 ORDER BY topic",
      [tenant]);
    assert.deepEqual(hookReceipts.rows,[
      {topic:'quote.archived',record:archiveCandidate.id,revision:String(archiveCandidate.revision),attempts:1},
      {topic:'quote.change_requested',record:quote.id,revision:String(changed.revision),attempts:1}]);
    const oldRevision = quote.revision;
    quote = await mutate<Quote>(
      'saveQuoteDraft',
      'SaveQuoteDraftInput',
      {
        requestId: uuid(),
        quoteId: quote.id,
        expectedRevision: quote.revision,
        clientMessage: 'Access after 10 AM.',
        depositAllowCard:false,depositAllowAch:true,
        installmentTerms:[{label:'Materials',kind:'percentage',basisPoints:3000},{label:'Completion',kind:'remainder'}]
      },
      baseFields
    );
    const prior = await json<PublicQuote>(await request(prefix, undefined, session));
    assert.equal(prior.revision, oldRevision);
    assert.equal(prior.clientMessage, 'A cedar bed for the south garden.');
    session = await deliverySession((await send()).id);
    const signature = {
      method: 'drawn',
      name: 'Robin Gardener',
      consent: true,
      strokes: [
        [
          { x: 0.1, y: 0.2 },
          { x: 0.4, y: 0.8 },
          { x: 0.9, y: 0.3 }
        ]
      ]
    };
    const approval = {
      requestId: uuid(),
      expectedRevision: quote.revision,
      selectedIds: [compost.id],
      signature,
      consent: true
    };
    assert.equal(
      (await request(prefix + '/approve', { ...approval, expectedRevision: oldRevision }, session)).status,
      409
    );
    assert.equal((await request(prefix + '/approve', approval, preview.sessionToken)).status, 403);
    const signed = await json<QuoteActionResult>(await request(prefix + '/approve', approval, session));
    assert.equal(signed.status, 'approved');
    const terms = await json<PublicQuote>(await request(prefix,undefined,session));
    assert.deepEqual(terms.installmentTerms,[{label:'Materials',kind:'percentage',basisPoints:3000},{label:'Completion',kind:'remainder'}]);
    assert.equal(terms.depositAllowCard,false);
    assert.equal(terms.depositAllowAch,true);
    await verifyQuoteDeposit({fixture:db,worker,origin,tenant,quote:quote.id,contact:contact.id,session,
      foreignSession:otherSession,preview:preview.sessionToken,deposit:signed.depositMinor!,channel:'ach'});
    assert.equal(signed.totalMinor, restored.totalMinor);
    assert.deepEqual(await json(await request(prefix + '/approve', approval, session)), signed);
    const file = await request('/hub/documents/quote/' + quote.id + '/pdf', undefined, session);
    const pdf = Buffer.from(await file.arrayBuffer());
    assert.equal(file.status, 200);
    assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
    const evidence = await db.query(
      'SELECT a.selected_optional_ids,a.signed_pdf,s.method FROM quote_acceptances a JOIN quote_signatures s USING(tenant_id,quote_id,revision) WHERE a.tenant_id=$1 AND a.quote_id=$2',
      [tenant, quote.id]
    );
    assert.equal(evidence.rowCount, 1);
    assert.equal(evidence.rows[0].method, 'drawn');
    assert.deepEqual(evidence.rows[0].selected_optional_ids, [compost.id]);
    assert.deepEqual(evidence.rows[0].signed_pdf, pdf);
    async function verifyAttestation(
      quoteId: string,
      channel: 'portal' | 'on_site',
      method: 'drawn' | 'typed'
    ) {
      const signed = await db.query(
        `SELECT a.payload,a.digest,a.signed_pdf,a.revision,a.selected_optional_ids,a.total_minor::text,
        a.deposit_minor::text,s.evidence_digest,s.method,s.channel,media.sha256,r.render_input,
        (SELECT count(*)::int FROM outbox_events e WHERE e.tenant_id=a.tenant_id AND e.aggregate_id=a.quote_id
         AND e.aggregate_version=a.revision AND e.topic='quote.approved') AS approvals,
        (SELECT count(*)::int FROM note_links n WHERE n.tenant_id=a.tenant_id AND n.note_id=a.note_id AND n.record_kind='quote' AND n.record_id=a.quote_id) AS notes
        FROM quote_acceptances a JOIN quote_signatures s USING(tenant_id,quote_id,revision)
        JOIN quote_revisions r USING(tenant_id,quote_id,revision) JOIN media_assets media ON(media.tenant_id,media.id)=(a.tenant_id,a.pdf_asset_id)
        WHERE a.tenant_id=$1 AND a.quote_id=$2`,
        [tenant, quoteId]
      );
      assert.equal(signed.rowCount, 1);
      const row = signed.rows[0];
      assert.deepEqual([row.channel, row.method, row.approvals, row.notes], [channel, method, 1, 1]);
      assert.equal(row.payload.evidenceVersion, 1);
      assert.equal(row.payload.documentDigest, canonicalHash(row.render_input).toString('hex'));
      assert.deepEqual(row.digest, canonicalHash(row.payload));
      assert.deepEqual(row.evidence_digest, row.digest);
      assert.deepEqual(row.sha256, createHash('sha256').update(row.signed_pdf).digest());
      assert.equal(row.payload.signedPdfSha256, row.sha256.toString('hex'));
      assert.equal(row.payload.revision, row.revision);
      assert.deepEqual(row.payload.selectedOptionalIds, row.selected_optional_ids);
      assert.deepEqual(
        [row.payload.totalMinor, row.payload.depositMinor, row.total_minor, row.deposit_minor],
        ['15000', '3000', '15000', '3000']
      );
      const notifications = await graph<{ quoteNotices: { quoteId: string; kind: string }[] }>(
        '{quoteNotices{quoteId kind}}'
      );
      assert.equal(
        notifications.quoteNotices.filter((n) => n.quoteId === quoteId && n.kind === 'approved').length,
        1
      );
    }
    await verifyAttestation(quote.id, 'portal', 'drawn');
    // A mutable projection can be stale during an upgrade. Conversion must consume the sealed agreement.
    await db.query("UPDATE quotes SET installment_terms='[]' WHERE tenant_id=$1 AND id=$2",[tenant,quote.id]);
    const converted = await mutate<{ jobId: string }>(
      'convertQuoteToJob',
      'ConvertQuoteInput',
      { requestId: uuid(), quoteId: quote.id, expectedRevision: quote.revision },
      'jobId'
    );
    const followed = (await db.query(`SELECT s.label,s.amount_minor::text amount FROM progress_stages s JOIN progress_contracts c ON (c.tenant_id,c.id)=(s.tenant_id,s.contract_id)
      WHERE c.tenant_id=$1 AND c.job_id=$2 AND c.quote_id=$3 ORDER BY s.sequence`,[tenant,converted.jobId,quote.id])).rows;
    assert.deepEqual(followed,[{label:'Upfront deposit',amount:'3000'},{label:'Materials',amount:'4500'},{label:'Completion',amount:'7500'}]);
    const stage=(await db.query(`SELECT s.id FROM progress_stages s JOIN progress_contracts c ON (c.tenant_id,c.id)=(s.tenant_id,s.contract_id)
      WHERE c.tenant_id=$1 AND c.job_id=$2 ORDER BY s.sequence LIMIT 1`,[tenant,converted.jobId])).rows[0];
    const billed=(await graph<{issueFinancialStage:{id:string;outstandingMinor:string}}>(
      'mutation($i:FinancialIssueStage!){issueFinancialStage(input:$i)}',
      {i:{commandId:uuid(),jobId:converted.jobId,stageId:stage.id,issuedOn:new Date().toISOString().slice(0,10)}})).issueFinancialStage;
    const credit=(await db.query("SELECT id,original_minor::text amount FROM client_credits WHERE tenant_id=$1 AND quote_id=$2 AND kind='deposit'",[tenant,quote.id])).rows[0];
    const applied=(await graph<{applyFinancialCredit:{outstandingMinor:string}}>('mutation($i:FinancialCredit!){applyFinancialCredit(input:$i)}',
      {i:{commandId:uuid(),invoiceId:billed.id,creditId:credit.id,amountMinor:credit.amount,appliedOn:new Date().toISOString().slice(0,10)}})).applyFinancialCredit;
    assert.equal(BigInt(applied.outstandingMinor),BigInt(billed.outstandingMinor)-BigInt(credit.amount));
    const jobLines = await db.query(
      'SELECT id,description AS name FROM job_lines WHERE tenant_id=$1 AND job_id=$2 ORDER BY position',
      [tenant, converted.jobId]
    );
    assert(jobLines.rows.some((l) => l.name === 'Raised bed'));
    assert(jobLines.rows.some((l) => l.name === 'Compost'));
    assert(!jobLines.rows.some((l) => l.name === 'Mulch'));
    assert.equal((await uploadResponse('gallery')).status, 409);
    const path = '/v1/jobs/' + converted.jobId + '/lines/';
    const copied = await request(
      path + jobLines.rows.find((l) => l.name === 'Raised bed')!.id + '/image',
      undefined,
      owner
    );
    assert.equal(copied.status, 200);
    assert.match(copied.headers.get('content-type') ?? '', /^image\//);
    assert.equal((await request(path + uuid() + '/image', undefined, owner)).status, 404);
    assert.equal((await request(path + jobLines.rows[0].id + '/image')).status, 401);
    await graph(
      'mutation ($input:ApproveQuoteInput!){captureOnsiteApproval(input:$input){status}}',
      {input:{requestId:uuid(),quoteId:onsiteQuote.id,expectedRevision:onsiteQuote.revision,
        consent:false,signature:{method:'typed',name:'Robin Gardener',consent:true}}},
      owner, true
    );
    assert.equal((await db.query('SELECT count(*)::int n FROM quote_acceptances WHERE tenant_id=$1 AND quote_id=$2',
      [tenant,onsiteQuote.id])).rows[0].n, 0, 'refusing the quote must not persist a signed acceptance');
    const onsite = await mutate<QuoteActionResult>(
      'captureOnsiteApproval',
      'ApproveQuoteInput',
      {
        requestId: uuid(),
        quoteId: onsiteQuote.id,
        expectedRevision: onsiteQuote.revision,
        consent: true,
        signature: { method: 'typed', name: 'Robin Gardener', consent: true }
      },
      'id status revision totalMinor depositMinor'
    );
    assert.equal(onsite.status, 'approved');
    const onsiteRecord = await db.query(
      'SELECT channel,method FROM quote_signatures WHERE tenant_id=$1 AND quote_id=$2',
      [tenant, onsiteQuote.id]
    );
    assert.deepEqual(onsiteRecord.rows, [{ channel: 'on_site', method: 'typed' }]);
    await verifyAttestation(onsiteQuote.id, 'on_site', 'typed');
    const secondJob = await mutate<{ jobId: string }>(
      'convertQuoteToJob',
      'ConvertQuoteInput',
      { requestId: uuid(), quoteId: onsiteQuote.id, expectedRevision: onsiteQuote.revision },
      'jobId'
    );
    // Exercise both discount forms, multiple negative lines, conversion and a later job reprice.
    const discounted=await mutate<Quote & {totalMinor:string}>('createQuote','CreateQuoteInput',{
      requestId:uuid(),clientId:client.id,propertyId:property.id,globalDiscountFixedMinor:'400',signatureRequired:false,
      lines:[
        {name:'Repair',quantity:'1',unitPriceMinor:'10000',taxBps:1000,discountFixedMinor:'600'},
        {name:'Travel',quantity:'1',unitPriceMinor:'2000',taxBps:0,useDocumentTax:false,discountBps:2000},
        {name:'Warranty allowance',quantity:'1',unitPriceMinor:'-300',useDocumentTax:false},
        {name:'Courtesy credit',quantity:'1',unitPriceMinor:'-100',useDocumentTax:false}
      ]},baseFields+' totalMinor');
    // The fixed discount splits 342/58 across repair and travel, leaving 906 in tax.
    const fixedDiscountTotal = '11106';
    assert.equal(discounted.totalMinor,fixedDiscountTotal);
    await mutate('captureOnsiteApproval','ApproveQuoteInput',{requestId:uuid(),quoteId:discounted.id,expectedRevision:discounted.revision,consent:true},'status');
    const dl=await mutate<{jobId:string}>('convertQuoteToJob','ConvertQuoteInput',{requestId:uuid(),quoteId:discounted.id,expectedRevision:discounted.revision},'jobId');
    const date=new Date().toISOString().slice(0,10);
    const billJob=async()=> (await graph<{issueFinancialInvoice:{id:string;totalMinor:string}}>('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',
      {i:{commandId:uuid(),jobId:dl.jobId,clientId:client.id,propertyId:property.id,currency:'USD',issuedOn:date}})).issueFinancialInvoice;
    const firstBill=await billJob();
    assert.equal(firstBill.totalMinor,fixedDiscountTotal);
    const jr=(await graph<{serviceJob:{version:number;lines:{id:string;description:string;quantity:string;discountFixedMinor:string;discountBps:number}[]}}>(
      'query($j:ID!){serviceJob:job(id:$j){version lines{id description quantity discountFixedMinor discountBps}}}',{j:dl.jobId})).serviceJob;
    await mutate('reviseJob','ReviseJobInput',{requestId:uuid(),jobId:dl.jobId,expectedVersion:jr.version,globalDiscountBps:1000,lines:jr.lines.map(l=>({
      id:l.id,description:l.description,quantity:l.quantity,discountFixedMinor:l.discountFixedMinor,discountBps:l.discountBps
    }))},'id');
    assert.equal((await billJob()).totalMinor,'10346');
    const posted=await db.query('SELECT total_minor::text total FROM invoices WHERE tenant_id=$1 AND id=$2',[tenant,firstBill.id]);
    assert.equal(posted.rows[0].total,fixedDiscountTotal);
    const copiedLines = await db.query(
      'SELECT description FROM job_lines WHERE tenant_id=$1 AND job_id=$2 ORDER BY position',
      [tenant, secondJob.jobId]
    );
    assert.deepEqual(
      copiedLines.rows.map((l) => l.description),
      jobLines.rows.map((l) => l.name)
    );
    const cardDraft=await mutate<Quote>('createQuote','CreateQuoteInput',
      {requestId:uuid(),clientId:client.id,propertyId:property.id},baseFields);
    quote=await mutate<Quote>('applyQuoteTemplate','ApplyQuoteTemplateInput',
      {requestId:uuid(),quoteId:cardDraft.id,expectedRevision:cardDraft.revision,templateId:template.id},baseFields);
    quote=await mutate<Quote>('saveQuoteDraft','SaveQuoteDraftInput',{requestId:uuid(),quoteId:quote.id,
      expectedRevision:quote.revision,depositMode:'fixed',depositAmountMinor:'500',depositAllowCard:true,depositAllowAch:false},baseFields);
    const cardSession=await deliverySession((await send()).id);
    assert.equal((await request('/hub/quotes/'+quote.id+'/deposit-options',undefined,cardSession)).status,404);
    const cardSigned=await json<QuoteActionResult>(await request('/hub/quotes/'+quote.id+'/approve',
      {...approval,requestId:uuid(),expectedRevision:quote.revision,selectedIds:[]},cardSession));
    assert.equal(cardSigned.depositMinor,'500');
    await verifyQuoteDeposit({fixture:db,worker,origin,tenant,quote:quote.id,contact:contact.id,session:cardSession,
      foreignSession:otherSession,preview:preview.sessionToken,deposit:cardSigned.depositMinor!,channel:'card'});
    // Both clients saw the same offer before clicking. Hold the tenant write lock so the
    // two independently authenticated requests actually overlap, in each arrival order.
    await db.query(`INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
      VALUES($1,$2,'quotes','sign','all','allow',$3)`,[tenant,managerId,ownerId]);
    for (const winner of ['portal','on_site'] as const) {
      const offer = await mutate<Quote>('createQuote','CreateQuoteInput',{
        requestId:uuid(),clientId:client.id,propertyId:property.id,signatureRequired:true,depositMode:'percent',depositBps:2000,
        lines:[{name:'Inspection',quantity:'1',unitPriceMinor:'10000'},
               {name:'Treatment',quantity:'1',unitPriceMinor:'5000',optional:true}]
      },baseFields);
      const invitation=await mutate<Entity>('sendQuote','SendQuoteInput',{commandId:uuid(),quoteId:offer.id,
        expectedRevision:offer.revision,contactId:contact.id,channel:'email',includePdf:true,attachmentIds:[],
        reminderDays:[],internalReminderDays:[]},'id');
      const customerSession=await deliverySession(invitation.id), path='/hub/quotes/'+offer.id;
      const published=await json<PublicQuote>(await request(path,undefined,customerSession));
      const option=published.lines.find(line=>line.name==='Treatment')!;
      const makeCommand=(name:string,selectedIds:string[])=>({requestId:uuid(),expectedRevision:published.revision,
        selectedIds,consent:true,signature:{method:'typed',name,consent:true}});
      const webCommand=makeCommand('Robin in Client Hub',[option.id]), fieldCommand=makeCommand('Robin on site',[]);
      async function submit(channel:'portal'|'on_site') {
        if(channel==='portal') {
          const response=await request(path+'/approve',webCommand,customerSession);
          const body=await response.json(); return {ok:response.ok,status:body.status,code:body.error?.code};
        }
        const response=await request('/api/graphql/2026-11-01',{
          query:'mutation($i:ApproveQuoteInput!){captureOnsiteApproval(input:$i){status}}',
          variables:{i:{...fieldCommand,quoteId:offer.id}}
        },manager);
        const body=await response.json();
        return {ok:!body.errors,status:body.data?.captureOnsiteApproval?.status,code:body.errors?.[0].extensions.code};
      }
      const gate=await db.connect();
      let first:ReturnType<typeof submit>,second:ReturnType<typeof submit>;
      try {
        await gate.query('BEGIN');
        const blocker=(await gate.query('SELECT pg_backend_pid() AS pid FROM tenants WHERE id=$1 FOR UPDATE',[tenant])).rows[0].pid;
        const waitForWriters=async(count:number)=>{
          const until=Date.now()+10_000;
          do {
            const result=await db.query(`WITH RECURSIVE waiting(pid) AS (
                SELECT $1::int UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid=ANY(pg_blocking_pids(a.pid))
              ) SELECT count(*)::int-1 AS blocked FROM waiting`,[blocker]);
            if(result.rows[0].blocked>=count) return;
            await new Promise(resolve=>setTimeout(resolve,20));
          } while(Date.now()<until);
          assert.fail('Expected '+count+' approval requests waiting on the fixture lock');
        };
        first=submit(winner);await waitForWriters(1);
        second=submit(winner==='portal'?'on_site':'portal');await waitForWriters(2);
      } finally { await gate.query('ROLLBACK');gate.release(); }
      const [won,lost]=await Promise.all([first!,second!]);
      assert.deepEqual(won,{ok:true,status:'approved',code:undefined});
      assert.equal(lost.ok,false);assert.equal(lost.code,'CONFLICT');
      assert.deepEqual(await submit(winner),won);
      const evidence=await db.query(`SELECT a.channel,a.staff_member_id,a.contact_id,a.total_minor::text,a.deposit_minor::text,a.selected_optional_ids,
        a.payload,a.signed_pdf,s.evidence_digest,a.digest,
        (SELECT count(*)::int FROM outbox_events WHERE tenant_id=a.tenant_id AND aggregate_id=a.quote_id AND topic='quote.approved') events
        FROM quote_acceptances a JOIN quote_signatures s USING(tenant_id,quote_id,revision)
        WHERE a.tenant_id=$1 AND a.quote_id=$2`,[tenant,offer.id]);
      assert.equal(evidence.rowCount,1);
      const record=evidence.rows[0],online=winner==='portal';
      assert.deepEqual([record.channel,record.total_minor,record.deposit_minor,record.selected_optional_ids,record.events],
        [winner,online?'15000':'10000',online?'3000':'2000',online?[option.id]:[],1]);
      assert.deepEqual([record.contact_id,record.staff_member_id],online?[contact.id,null]:[null,managerId]);
      assert.deepEqual(record.digest,record.evidence_digest);
      assert.equal(record.payload.signedPdfSha256,createHash('sha256').update(record.signed_pdf).digest('hex'));
      const conversion=await mutate<{jobId:string}>('convertQuoteToJob','ConvertQuoteInput',{
        requestId:uuid(),quoteId:offer.id,expectedRevision:published.revision},'jobId');
      const lines=await db.query('SELECT description FROM job_lines WHERE tenant_id=$1 AND job_id=$2 ORDER BY position',[tenant,conversion.jobId]);
      assert.deepEqual(lines.rows.map(line=>line.description),online?['Inspection','Treatment']:['Inspection']);
    }
  } finally {
    await server?.close();
    await Promise.all([db.end(), worker.end(), app.end(), identity.end()]);
  }
});
