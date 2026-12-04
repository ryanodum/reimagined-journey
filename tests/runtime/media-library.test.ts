import assert from 'node:assert/strict';
import { before, after, it, describe } from 'node:test';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { inspectQuoteUpload, storeQuoteAsset } from '../../packages/domains/src/quote-media.ts';
import type { PoolClient } from 'pg';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import * as F from '../../packages/domains/src/field-records.ts';
import * as M from '../../packages/domains/src/media-library.ts';
import { stageFieldAsset } from '../../packages/domains/src/field-records-media.ts';
import { drainMediaIndex } from '../../services/worker/src/media-index.ts';
import { drainFieldShare } from '../../services/worker/src/field-share.ts';
import {
  LocalMediaEmbeddings,
  GeminiMediaEmbeddings
} from '../../packages/connectors/src/media-embeddings.ts';
const id = randomUUID,
  t = id(),
  client = id(),
  contact = id(),
  prop = id(),
  job = id(),
  visit = id(),
  item = id(),
  visitParent = { kind: 'visit' as const, id: visit };
describe('Client Files & Media Library', () => {
  let app: Pool, fixture: Pool, auth: Pool, owner: ApiContext, crew: ApiContext, other: ApiContext;
  const bearer = new Map<string, string>();
  async function actor(role: 'owner' | 'field_crew', name: string) {
    const memberId = id(),
      identityId = id(),
      sessionId = id();
    await fixture.query('INSERT INTO identities(id,email) VALUES($1,$2)', [
      identityId,
      identityId + '@example.test'
    ]);
    await fixture.query(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,state,role_key) VALUES($1,$2,$3,$4,'active',$5)",
      [t, memberId, identityId, name, role]
    );
    const token = 'fs1.' + t + '.' + randomBytes(32).toString('base64url');
    bearer.set(memberId, token);
    await fixture.query(
      "INSERT INTO access_sessions(tenant_id,id,member_id,refresh_digest,access_digest,device_ref,generation,authenticated_at,expires_at) VALUES($1,$2,$3,gen_random_bytes(32),$4,'test',1,now(),now()+interval '1 day')",
      [t, sessionId, memberId, createHash('sha256').update(token).digest()]
    );
    return {
      appPool: app,
      transport: 'authenticated_service' as const,
      actor: { tenantId: t, memberId, identityId, sessionId, roleKey: role }
    };
  }
  function run<R>(
    ctx: ApiContext,
    write: boolean,
    work: (db: PoolClient, c: F.FieldRecordContext) => Promise<R>
  ) {
    return withStaffContext(ctx, write, (db, p) =>
      work(db, { actor: ctx.actor, policy: { ...p, transaction: db } })
    );
  }
  before(async () => {
    auth = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL });
    fixture = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL });
    await fixture.query(
      "INSERT INTO tenants(id,display_name,country,currency) VALUES($1,'Field Service','US','USD')",
      [t]
    );
    await fixture.query(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',NULL,'[)'),5000)",
      [t]
    );
    owner = await actor('owner', 'Owner');
    await fixture.query(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person','River',$3)",
      [t, client, owner.actor.memberId]
    );
    await fixture.query(
      "INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES($1,$2,$3,'River')",
      [t, contact, client]
    );
    await fixture.query(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary) VALUES($1,$2,'email','river@example.test',true)",
      [t, contact]
    );
    await fixture.query(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'10 Fourth St','Boston','US')",
      [t, prop, client]
    );
    await fixture.query(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,currency,status,created_by) VALUES($1,$2,$3,$4,3,'one_off','Inspection','USD','active',$5)",
      [t, job, client, prop, owner.actor.memberId]
    );
    await fixture.query(
      "INSERT INTO schedule_items(tenant_id,id,kind,title,duration_minutes,state,local_day,tzid) VALUES($1,$2,'visit','Inspect',60,'open',current_date+1,'UTC')",
      [t, item]
    );
    await fixture.query(
      'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1)',
      [t, visit, job, item]
    );
  });
  after(async () => {
    await app.end();
    await fixture.end();
    await auth.end();
  });
  it('unlocks Core by purchasing Marketing Suite, produces a local image embedding, searches by depicted content and verifies scope on every original download', async () => {
    const server = await buildServer({ appPool: app, identityPool: auth }),
      authorization = 'Bearer ' + bearer.get(owner.actor.memberId);
    try {
      const photo = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url));
      const input = {
        clientId: client,
        commandId: id(),
        propertyId: prop,
        name: 'Inspection-A.jpg',
        mimeType: 'image/jpeg'
      };
      await fixture.query("UPDATE subscriptions SET plan='Core',included_seats=1 WHERE tenant_id=$1", [t]);
      await assert.rejects(
        () => run(owner, true, (db, c) => M.uploadLibraryBytes(db, c, input, photo)),
        /subscription/
      );
      await fixture.query(
        "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now()-interval '1 minute',NULL,'[)'),9900)",
        [t]
      );
      const result = await server.inject({
        method: 'POST',
        url: '/v1/media-library/clients/' + client + '/assets?propertyId=' + prop,
        headers: {
          authorization,
          'content-type': 'application/octet-stream',
          'x-command-id': input.commandId,
          'x-field-filename': input.name,
          'x-field-mime': input.mimeType
        },
        payload: photo
      });
      assert.equal(result.statusCode, 201, result.body);
      const item = result.json() as M.LibraryItem;
      const worker = new Pool({
        connectionString: process.env.FSM_WORKER_DATABASE_URL ?? process.env.FSM_TEST_DATABASE_URL
      });
      try {
        assert.equal(await drainMediaIndex(worker, t), true);
        const job = (
          await fixture.query(
            'SELECT state,last_error FROM media_index_jobs WHERE tenant_id=$1 AND asset_id=$2',
            [t, item.id]
          )
        ).rows[0];
        assert.equal(job.state, 'ready', JSON.stringify(job));
        assert.equal(
          (
            await fixture.query(
              'SELECT vector_dims(embedding) n FROM media_embeddings WHERE tenant_id=$1 AND asset_id=$2',
              [t, item.id]
            )
          ).rows[0].n,
          768
        );
        for (const query of ['green plant', 'orange', 'Inspection-A', 'Owner']) {
          const result = await run(owner, false, (db, c) =>
            M.clientMedia(db, c, {
              clientId: client,
              query,
              filter: { propertyId: prop, source: 'upload', mime: 'image' }
            })
          );
          assert.equal(result.items[0]?.id, item.id, query);
        }
        assert.equal(
          (
            await run(owner, false, (db, c) =>
              M.clientMedia(db, c, { clientId: client, query: 'Inspection-A', filter: { mime: 'document' } })
            )
          ).items.length,
          0
        );
        const original = '/v1/media-library/' + item.id + '?origin=' + encodeURIComponent(item.originKey);
        const downloaded = await server.inject({ method: 'GET', url: original, headers: { authorization } });
        assert.equal(downloaded.statusCode, 200, downloaded.body.slice(0, 200));
        assert.deepEqual(downloaded.rawPayload, photo);
        const preview = await server.inject({
          method: 'GET',
          url: original + '&view=preview',
          headers: { authorization }
        });
        assert.equal(preview.headers['content-type'], 'image/jpeg');
        const indexInput = await run(owner, false, db => M.libraryPhotoInput(db, t, item));
        assert.deepEqual(preview.rawPayload, indexInput.jpeg);
        assert.equal(indexInput.rgb227.length, 227 * 227 * 3);
        await fixture.query('DELETE FROM addon_subscriptions WHERE tenant_id=$1', [t]);
        assert.equal(
          (await server.inject({ method: 'GET', url: original, headers: { authorization } })).statusCode,
          403
        );
      } finally {
        await worker.end();
      }
    } finally {
      await fixture.query('DELETE FROM addon_subscriptions WHERE tenant_id=$1', [t]);
      await fixture.query("UPDATE subscriptions SET plan='Plus',included_seats=5 WHERE tenant_id=$1", [t]);
      await server.close();
    }
  });
  it('preserves the source ACL and author when reusing an original on a second record; checks mail consent again at delivery', async () => {
    crew = await actor('field_crew', 'Assignee');
    other = await actor('field_crew', 'Unassigned');
    await fixture.query(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      [t, item, crew.actor.memberId]
    );
    const parent = { kind: 'client' as const, id: client },
      data = Buffer.from('technician reading'),
      original = await run(owner, true, (db, c) =>
        stageFieldAsset(db, c, {
          commandId: id(),
          parent: visitParent,
          purpose: 'note',
          name: 'reading.txt',
          mimeType: 'text/plain',
          bytes: data
        })
      );
    await run(owner, true, (db, c) =>
      F.appendFieldNote(db, c, {
        parent: visitParent,
        commandId: id(),
        body: 'Internal field reading',
        assetIds: [original.id]
      })
    );
    const dest = await run(owner, true, (db, c) =>
      F.appendFieldNote(db, c, { parent, commandId: id(), body: 'Follow up' })
    );
    const { items } = await run(owner, false, (db, c) =>
      M.clientMedia(db, c, {
        clientId: client,
        query: 'Inspection',
        filter: { source: 'note', parentKind: 'visit' }
      })
    );
    assert.equal(items.length, 1);
    const r = items[0];
    assert.equal(r.id, original.id);
    assert.equal(r.sourceAuthorName, 'Owner');
    assert.equal(r.title, 'Inspection');
    assert.equal(r.propertyId, prop);
    const req = { commandId: id(), assetId: r.id, originKey: r.originKey, parent, noteId: dest.id };
    const linked = await run(owner, true, (db, c) => M.reuseExistingAsset(db, c, req));
    assert.deepEqual(await run(owner, true, (db, c) => M.reuseExistingAsset(db, c, req)), linked);
    assert.equal((await run(owner, false, (db, c) => M.reusedNoteFiles(db, c, parent, dest.id)))[0].id, r.id);
    assert.equal(
      (
        await fixture.query(
          'SELECT count(*)::int n FROM field_asset_chunks WHERE tenant_id=$1 AND asset_id=$2',
          [t, r.id]
        )
      ).rows[0].n,
      1
    );
    await fixture.query(
      "INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by) VALUES($1,$2,'clients','read','all','allow',$3),($1,$2,'media','read','all','allow',$3),($1,$2,'notes','read','all','allow',$3) ON CONFLICT DO NOTHING",
      [t, other.actor.memberId, owner.actor.memberId]
    );
    const hidden = await run(other, false, (db, c) => M.clientMedia(db, c, { clientId: client }));
    assert.ok(hidden.items.every((x) => x.originKey !== r.originKey));
    assert.deepEqual(await run(other, false, (db, c) => M.reusedNoteFiles(db, c, parent, dest.id)), []);
    await assert.rejects(
      () =>
        run(other, false, (db, c) => M.clientFileDetails(db, c, { assetId: r.id, originKey: r.originKey })),
      /access/
    );
    const share = (message: string) =>
      run(owner, true, (db, c) =>
        M.shareLibraryFile(db, c, {
          commandId: id(),
          assetId: r.id,
          originKey: r.originKey,
          contactId: contact,
          message
        })
      );
    const sent = await share('Service reading attached');
    assert.ok(await drainFieldShare(fixture, t));
    const delivery = (
      await fixture.query(
        'SELECT body,attachments FROM fsm_hub_mail.field_mailbox WHERE tenant_id=$1 AND id=$2',
        [t, sent.id]
      )
    ).rows[0];
    assert.equal(delivery.body, 'Service reading attached');
    assert.equal(delivery.attachments[0].base64, data.toString('base64'));
    const cancel = await share('Second copy');
    await fixture.query(
      "UPDATE contacts SET communication_preferences=jsonb_build_object('emailAllowed',false) WHERE tenant_id=$1 AND id=$2",
      [t, contact]
    );
    await drainFieldShare(fixture, t);
    assert.equal(
      (
        await fixture.query('SELECT state FROM field_share_deliveries WHERE tenant_id=$1 AND id=$2', [
          t,
          cancel.id
        ])
      ).rows[0].state,
      'cancelled'
    );
  });
  it('recovers lost index leases and retries provider failures without indexing a source revoked before the final write', async () => {
    const pdf = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url)),
      adapter = new LocalMediaEmbeddings();
    const row = await run(owner, true, (db, c) =>
      M.uploadLibraryBytes(
        db,
        c,
        { clientId: client, commandId: id(), name: 'B.jpg', mimeType: 'image/jpeg' },
        pdf
      )
    );
    const attempted = {
      revision: adapter.revision,
      embedQuery: adapter.embedQuery.bind(adapter),
      embedPhoto: async () => {
        throw new Error('provider offline');
      }
    };
    assert.ok(await drainMediaIndex(fixture, t, attempted));
    const get = async () =>
      (
        await fixture.query(
          'SELECT state,attempts,last_error FROM media_index_jobs WHERE tenant_id=$1 AND asset_id=$2',
          [t, row.id]
        )
      ).rows[0];
    assert.equal((await get()).state, 'queued');
    await fixture.query(
      "UPDATE media_index_jobs SET state='leased',lease_id=gen_random_uuid(),leased_until=now()-interval '10 seconds' WHERE tenant_id=$1 AND asset_id=$2",
      [t, row.id]
    );
    const expire = {
      ...attempted,
      embedPhoto: async () => {
        await fixture.query("UPDATE subscriptions SET plan='Grow',included_seats=5 WHERE tenant_id=$1", [t]);
        return Array<number>(768).fill(1);
      }
    };
    try {
      assert.ok(await drainMediaIndex(fixture, t, expire));
      assert.deepEqual(await get(), { state: 'failed', attempts: 2, last_error: 'source_unavailable' });
      assert.equal(
        (await fixture.query('SELECT FROM media_embeddings WHERE tenant_id=$1 AND asset_id=$2', [t, row.id]))
          .rowCount,
        0
      );
    } finally {
      await fixture.query("UPDATE subscriptions SET plan='Plus',included_seats=5 WHERE tenant_id=$1", [t]);
    }
    await run(owner, false, (db, c) => M.clientMedia(db, c, { clientId: client }));
    assert.equal((await get()).state, 'queued');
  });
  it('consolidates checklist captures and native quote originals, excludes invoice titles from search, and pages ordered sources once', async () => {
    const photoPath = fileURLToPath(new URL('./fixtures/inspection-flower.jpg', import.meta.url)),
      photo = await readFile(photoPath);
    const template = await run(owner, true, (db, c) =>
      F.publishChecklistTemplate(db, c, {
        commandId: id(),
        name: 'Inspection report',
        expectedRevision: 0,
        autoTargets: [],
        questions: [{ kind: 'photo', prompt: 'Overview', section: 'On site', required: true }]
      })
    );
    await run(owner, true, (db, c) =>
      F.assignChecklist(db, c, { commandId: id(), templateId: template.id, parent: visitParent })
    );
    const check = (await run(owner, false, (db, c) => F.listVisitChecklists(db, c, visit))).find(
      (c) => c.name === 'Inspection report'
    )!;
    const captured = await run(owner, true, (db, c) =>
      F.stageFieldAsset(db, c, {
        parent: visitParent,
        commandId: id(),
        purpose: 'checklist',
        name: 'Survey capture.jpg',
        mimeType: 'image/jpeg',
        bytes: photo
      })
    );
    await run(owner, true, (db, c) =>
      F.saveChecklistAnswers(db, c, {
        instanceId: check.id,
        commandId: id(),
        expectedRevision: check.revision,
        answers: [{ questionId: check.questions[0].id, value: [captured.id] }]
      })
    );
    const sources = await run(owner, false, (db, c) =>
      M.clientMedia(db, c, {
        clientId: client,
        filter: { source: 'checklist', parentKind: 'visit', propertyId: prop }
      })
    );
    assert.equal(sources.items[0]?.id, captured.id);
    assert.equal(sources.items[0]?.documentId, check.id);
    const quote = id(),
      invoice = id();
    await fixture.query(
      "INSERT INTO quotes(tenant_id,id,client_id,property_id,created_by,quote_number,currency,status) VALUES($1,$2,$3,$4,$5,'Q-429','USD','draft')",
      [t, quote, client, prop, owner.actor.memberId]
    );
    await fixture.query(
      "INSERT INTO quote_sections(tenant_id,quote_id,position,kind,title) VALUES($1,$2,0,'intro','Pergola renovation')",
      [t, quote]
    );
    const inspection = await inspectQuoteUpload(photoPath, 'image/jpeg', 'line'),
      quoteAsset = await run(owner, true, (db) =>
        storeQuoteAsset(db, {
          tenant: t,
          member: owner.actor.memberId,
          quote,
          command: id(),
          name: 'Illustration.jpg',
          type: 'image/jpeg',
          kind: 'line',
          path: photoPath,
          hash: createHash('sha256').update(photo).digest(),
          inspection
        })
      );
    const quoteFiles = await run(owner, false, (db, c) =>
      M.clientMedia(db, c, { clientId: client, query: 'Pergola renovation', filter: { source: 'quote' } })
    );
    assert.equal(quoteFiles.items.length, 1);
    assert.equal(quoteFiles.items[0].id, quoteAsset.assetId);
    assert.deepEqual(
      await run(owner, false, (db, c) => M.libraryChunk(db, t, quoteFiles.items[0], 0)),
      photo
    );
    await fixture.query(
      "INSERT INTO invoices(tenant_id,id,client_id,property_id,number,currency,state) VALUES($1,$2,$3,$4,'EXCLUDED-7219','USD','draft')",
      [t, invoice, client, prop]
    );
    const invoiceParent = { kind: 'invoice' as const, id: invoice },
      asset = await run(owner, true, (db, c) =>
        F.stageFieldAsset(db, c, {
          parent: invoiceParent,
          commandId: id(),
          name: 'Reading.txt',
          mimeType: 'text/plain',
          bytes: Buffer.from('Reading')
        })
      );
    await run(owner, true, (db, c) =>
      F.appendFieldNote(db, c, {
        parent: invoiceParent,
        commandId: id(),
        body: 'Billing review',
        assetIds: [asset.id]
      })
    );
    assert.equal(
      (
        await run(owner, false, (db, c) =>
          M.clientMedia(db, c, {
            clientId: client,
            query: 'EXCLUDED-7219',
            filter: { parentKind: 'invoice' }
          })
        )
      ).items.length,
      0
    );
    const paged: string[] = [];
    let after: string | undefined;
    do {
      const page = await run(owner, false, (db, c) =>
        M.clientMedia(db, c, { clientId: client, limit: 1, after })
      );
      paged.push(...page.items.map((x) => x.originKey));
      after = page.nextCursor ?? undefined;
    } while (after);
    assert.equal(new Set(paged).size, paged.length);
    assert.ok(paged.length >= 5);
  });
  it('sends normalized image bytes and text to the configured Gemini embedding endpoint', async (ctx) => {
    const original = process.env.FSM_MEDIA_EMBEDDING_KEYS,
      adapter = new GeminiMediaEmbeddings();
    process.env.FSM_MEDIA_EMBEDDING_KEYS = JSON.stringify({ [t]: 'test-token' });
    const bodies: Record<string, any>[] = [];
    ctx.mock.method(globalThis, 'fetch', async (url: string, req: RequestInit) => {
      assert.equal(
        url,
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent'
      );
      assert.equal(new Headers(req.headers).get('x-goog-api-key'), 'test-token');
      bodies.push(JSON.parse(String(req.body)));
      return Response.json({ embedding: { values: Array<number>(768).fill(1) } });
    });
    try {
      const result = await adapter.embedQuery(t, 'blooms');
      assert.equal(result.length, 768);
      await adapter.embedPhoto(t, { jpeg: Buffer.from('example'), rgb227: new Uint8Array(0) });
      assert.equal(bodies[0].content.parts[0].text, 'task: search result | query: blooms');
      assert.equal(bodies[1].content.parts[0].inlineData.data, Buffer.from('example').toString('base64'));
      assert.equal(bodies[1].outputDimensionality, 768);
    } finally {
      if (original === undefined) delete process.env.FSM_MEDIA_EMBEDDING_KEYS;
      else process.env.FSM_MEDIA_EMBEDDING_KEYS = original;
    }
  });
});
