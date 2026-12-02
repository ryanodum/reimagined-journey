import assert from 'node:assert/strict';
import { before, after, it, describe } from 'node:test';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { withStaffContext, type ApiContext } from '../../services/api/src/staff-context.ts';
import * as F from '../../packages/domains/src/field-records.ts';
import * as C from '../../packages/domains/src/field-records-chemicals.ts';
import { getFieldAsset } from '../../packages/domains/src/field-records-media.ts';
import { annotateFieldPhoto, readFieldAnnotation } from '../../packages/domains/src/field-records-markup.ts';
import {
  checklistPdf,
  queueFieldShare,
  treatmentCsv
} from '../../packages/domains/src/field-records-export.ts';
import { drainFieldPush } from '../../services/worker/src/field-push.ts';
import { expenseWorkspace, reviewReceipt } from '../../packages/domains/src/expense-review.ts';
import { setFieldPush } from '../../packages/domains/src/field-push.ts';
import { drainFieldShare } from '../../services/worker/src/field-share.ts';

import { defineCustomField, recordCustomFields } from '../../packages/domains/src/custom-fields.ts';
const id = randomUUID,
  t = id(),
  client = id(),
  contact = id(),
  prop = id(),
  job = id(),
  visit = id(),
  item = id(),
  visitParent = { kind: 'visit' as const, id: visit };
describe('Scoped field records and document delivery', () => {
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
    crew = await actor('field_crew', 'Assignee');
    other = await actor('field_crew', 'Unassigned');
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
    await fixture.query(
      'INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',
      [t, item, crew.actor.memberId]
    );
  });
  after(async () => {
    await app.end();
    await fixture.end();
    await auth.end();
  });
  it('edits request, quote and receipt photos through the staff API with scoped originals, replay and version conflicts',async()=>{
    const server=await buildServer({appPool:app,identityPool:auth});
    const authorization='Bearer '+bearer.get(owner.actor.memberId);
    const jpeg=await readFile(new URL('./fixtures/inspection-flower.jpg',import.meta.url));
    const q=id(),r=id(),requestAsset=id(),batch=id(),receipt=id(),expenseAsset=id(), requestKey=id();
    await fixture.query("INSERT INTO quotes(tenant_id,id,client_id,property_id,created_by,quote_number,currency,status) VALUES($1,$2,$3,$4,$5,'Q-markup','USD','draft')",[t,q,client,prop,owner.actor.memberId]);
    const upload=await server.inject({method:'POST',url:'/v1/quotes/'+q+'/media/line',headers:{authorization,'content-type':'image/jpeg','x-file-name':'Survey.jpg','idempotency-key':id()},payload:jpeg});
    assert.equal(upload.statusCode,201,upload.body);
    const qa=upload.json().assetId;

    await fixture.query("INSERT INTO requests(tenant_id,id,client_id,property_id,origin,status,summary,submission_key,recorded_by) VALUES($1,$2,$3,$4,'staff','new','Survey',$5,$6)",[t,r,client,prop,requestKey,owner.actor.memberId]);
    for(const a of [requestAsset,expenseAsset])await fixture.query("INSERT INTO media_assets(tenant_id,id,created_by,storage_key,byte_length,mime_type,display_name,sha256,scan_state) VALUES($1,$2,$3,$4,$5,'image/jpeg','Survey.jpg',$6,'ready')",[t,a,owner.actor.memberId,'test/'+a,jpeg.length,createHash('sha256').update(jpeg).digest()]);
    await fixture.query("INSERT INTO request_uploads(tenant_id,request_id,asset_id,slot,mime_type,byte_count) VALUES($1,$2,$3,1,'image/jpeg',$4)",[t,r,requestAsset,jpeg.length]);
    await fixture.query("INSERT INTO intake_image_content(tenant_id,id,content) VALUES($1,$2,$3)",[t,requestAsset,jpeg]);
    await fixture.query("INSERT INTO ocr_submissions(tenant_id,id,member_id,channel,source_key,requested_mode) VALUES($1,$2,$3,'mobile',$4,'manual')",[t,batch,owner.actor.memberId,batch]);
    await fixture.query("INSERT INTO ocr_documents(tenant_id,id,submission_id,asset_id,ordinal,state) VALUES($1,$2,$3,$4,1,'needs_manual')",[t,receipt,batch,expenseAsset]);
    await fixture.query("INSERT INTO expense_file_slots(tenant_id,batch_id,ordinal,name,mime,expected_bytes,asset_id) VALUES($1,$2,1,'Survey.jpg','image/jpeg',$3,$4)",[t,batch,jpeg.length,expenseAsset]);
    await fixture.query("INSERT INTO expense_file_chunks(tenant_id,asset_id,seq,content) VALUES($1,$2,0,$3)",[t,expenseAsset,jpeg]);
    const graph=async(query:string,variables:object,member=owner)=>{const res=await server.inject({method:'POST',url:'/api/graphql/2026-11-01',headers:{authorization:'Bearer '+bearer.get(member.actor.memberId)},payload:{query,variables}});return res.json();};
    const get='query($k:String!,$r:ID!,$a:ID!){recordPhoto(kind:$k,recordId:$r,assetId:$a){originalId revision editable renderedId}}';
    const save='mutation($i:RecordPhotoInput!){annotateRecordPhoto(input:$i){revision originalId renderedId}}';
    try{
      for(const [kind,recordId,assetId] of [['quote',q,qa],['request',r,requestAsset],['receipt',receipt,expenseAsset]]){
        const v={k:kind,r:recordId,a:assetId};
        const meta=await graph(get,v);
        assert.deepEqual(meta.data?.recordPhoto,{originalId:assetId,revision:0,editable:true,renderedId:null},JSON.stringify(meta.errors));
        const commandId=id(), i={kind,recordId,assetId,commandId,...(kind==='quote'?{mediaKind:'line'}:{}),expectedRevision:0,drawing:[{kind:'rectangle',color:'#B44422',width:0.02,points:[{x:0.1,y:0.2},{x:0.5,y:0.6}]}]};
        const changed=await graph(save,{i}),saved=changed.data?.annotateRecordPhoto;
        assert.equal(saved?.revision,1,JSON.stringify(changed.errors));
        assert.deepEqual((await graph(save,{i})).data.annotateRecordPhoto,saved);
        assert.equal((await graph(save,{i:{...i,commandId:id()}})).errors[0].extensions.code,'CONFLICT');
        const url='/v1/record-photos/'+kind+'/'+recordId+'/';
        const output=await server.inject({method:'GET',url:url+saved.renderedId+'/preview',headers:{authorization}});
        assert.equal(output.statusCode,200,output.body.slice(0,250));
        assert.equal(output.rawPayload.subarray(1,4).toString(),'PNG');
        assert.equal((await graph(get,{...v,a:saved.renderedId})).data.recordPhoto.originalId,assetId);
        assert((await graph(get,{...v,r:id()})).errors?.length);
        if(kind==='quote'){
          assert.equal((await server.inject({method:'GET',url:'/v1/quotes/'+q+'/media/'+saved.renderedId,headers:{authorization}})).statusCode,200);
    await fixture.query("INSERT INTO quote_asset_links(tenant_id,quote_id,asset_id,kind,member_id,command_id) VALUES($1,$2,$3,'gallery',$4,$5)",[t,q,saved.renderedId,owner.actor.memberId,id()]);
          const gallery=await graph(save,{i:{...i,commandId:id(),expectedRevision:1,mediaKind:'gallery'}});
          const galleryId=gallery.data?.annotateRecordPhoto.renderedId;
          assert.ok(galleryId,JSON.stringify(gallery.errors));
          assert.deepEqual((await fixture.query('SELECT kind FROM quote_asset_links WHERE tenant_id=$1 AND quote_id=$2 AND asset_id=$3 ORDER BY kind',[t,q,saved.renderedId])).rows,[{kind:'gallery'},{kind:'line'}]);
          assert.deepEqual((await fixture.query('SELECT kind FROM quote_asset_links WHERE tenant_id=$1 AND quote_id=$2 AND asset_id=$3',[t,q,galleryId])).rows,[{kind:'gallery'}]);
        }
      }
      const draft=(await run(owner,false,(db,c)=>expenseWorkspace(db,c))).drafts.find(d=>d.id===receipt)!;
      const category=(await run(owner,false,(db,c)=>expenseWorkspace(db,c))).categories[0].id;
      const posted=await run(owner,true,(db,c)=>reviewReceipt(db,c,receipt,{commandId:id(),action:'approve',revision:draft.revision,date:'2026-09-01',amountMinor:'1250',title:'Field supplies',categoryId:category}));
      assert.ok(posted.expenseId);
      const inherited=(await graph(get,{k:'expense',r:posted.expenseId,a:expenseAsset})).data.recordPhoto;
      assert.equal(inherited.revision,1);
      assert.equal((await server.inject({method:'GET',url:'/v1/record-photos/expense/'+posted.expenseId+'/'+inherited.renderedId+'/preview',headers:{authorization}})).statusCode,200);
      const second=await graph(save,{i:{kind:'expense',recordId:posted.expenseId,assetId:inherited.renderedId,expectedRevision:1,commandId:id(),drawing:[{kind:'text',text:'Verified',color:'#333333',width:.02,points:[{x:.5,y:.5}]}]}});
      assert.equal(second.data?.annotateRecordPhoto.revision,2,JSON.stringify(second.errors));
      assert.equal((await graph(get,{k:'receipt',r:receipt,a:expenseAsset})).data.recordPhoto.revision,1);
      assert.deepEqual((await fixture.query('SELECT content FROM intake_image_content WHERE tenant_id=$1 AND id=$2',[t,requestAsset])).rows[0].content,jpeg);
      assert.deepEqual((await fixture.query('SELECT content FROM expense_file_chunks WHERE tenant_id=$1 AND asset_id=$2 AND seq=0',[t,expenseAsset])).rows[0].content,jpeg);
      assert((await graph(get,{k:'receipt',r:receipt,a:expenseAsset},other)).errors?.length);
    }finally{await server.close();}
  });
  it('stores streamed photo evidence, replays a command, pins linked notes, limits mentions to authorized fields, and rechecks access at email delivery', async () => {
    const server = await buildServer({ appPool: app, identityPool: auth }),
      authorization = 'Bearer ' + bearer.get(owner.actor.memberId);
    const photo = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url)),
      key = id(),
      url = '/v1/field-records/visit/' + visit + '/assets';
    const response = await server.inject({
      method: 'POST',
      url,
      headers: {
        authorization,
        'content-type': 'application/octet-stream',
        'x-command-id': key,
        'x-field-filename': 'Arrival.jpg',
        'x-field-mime': 'image/jpeg'
      },
      payload: photo
    });
    assert.equal(response.statusCode, 201, response.body);
    const asset = response.json() as F.FieldAsset;
    assert.deepEqual(
      (await server.inject({ method: 'GET', headers: { authorization }, url: url + '/' + asset.id }))
        .rawPayload,
      photo
    );
    const forbidden = await server.inject({
      method: 'GET',
      headers: { authorization: 'Bearer ' + bearer.get(other.actor.memberId) },
      url: url + '/' + asset.id
    });
    assert.equal(forbidden.statusCode, 403);
    const missing = await server.inject({ method: 'GET', headers: { authorization }, url: url + '/' + id() });
    assert.equal(missing.statusCode, 404);
    await server.close();
    const input = { commandId: id(), parent: visitParent, assetIds: [asset.id], body: 'Arrival reading' };
    const note = await run(owner, true, (db, c) => F.appendFieldNote(db, c, input));
    assert.deepEqual(await run(owner, true, (db, c) => F.appendFieldNote(db, c, input)), note);
    await assert.rejects(() => run(crew, true, (db, c) => F.appendFieldNote(db, c, input)), /already used/);
    await assert.rejects(
      () => run(other, false, (db, c) => getFieldAsset(db, c, visitParent, asset.id)),
      /outside your access/
    );
    const jobParent = { kind: 'job' as const, id: job };
    await run(owner, true, (db, c) =>
      F.linkOrPinNote(db, c, {
        commandId: id(),
        parent: visitParent,
        target: jobParent,
        noteId: note.id,
        pin: true
      })
    );
    assert.equal((await run(owner, false, (db, c) => F.listFieldNotes(db, c, jobParent)))[0].pinned, true);
    const markup = await run(owner, true, (db, c) =>
      annotateFieldPhoto(db, c, {
        commandId: id(),
        parent: visitParent,
        purpose: 'note',
        assetId: asset.id,
        expectedRevision: 0,
        drawing: [
          {
            kind: 'text',
            color: '#991111',
            width: 0.02,
            points: [{ x: 0.3, y: 0.5 }],
            text: 'Inspection <A>'
          }
        ]
      })
    );
    assert.ok(markup.renderedId);
    assert.equal(
      (await run(owner, false, (db, c) => readFieldAnnotation(db, c, visitParent, asset.id))).revision,
      1
    );
    const device = id(), revoked = id();
    for(const d of [device,revoked]){
      await fixture.query("INSERT INTO field_devices(tenant_id,id,member_id,install_key,platform,locale) VALUES($1,$2,$3,$4,'ios','es')",[t,d,crew.actor.memberId,id()]);
      assert.equal((await run(crew,true,(db,c)=>setFieldPush(db,c,{deviceId:d,enabled:true}))).enabled,true);
    }
    await assert.rejects(run(other,true,(db,c)=>setFieldPush(db,c,{deviceId:device,enabled:true})),/unavailable/);
    const mentions = await run(owner, true, (db, c) =>
      F.mentionTeamMembers(db, c, {
        commandId: id(),
        parent: visitParent,
        noteId: note.id,
        memberIds: [crew.actor.memberId, other.actor.memberId]
      })
    );
    assert.deepEqual(mentions.delivered, [crew.actor.memberId]);
    await fixture.query("UPDATE field_devices SET revoked_at=now() WHERE tenant_id=$1 AND id=$2",[t,revoked]);
    assert.equal(await drainFieldPush(fixture,t),true);
    assert.equal(await drainFieldPush(fixture,t),true);
    assert.equal(await drainFieldPush(fixture,t),false);
    const pushed=(await fixture.query('SELECT device_id,payload FROM field_push_mailbox WHERE tenant_id=$1',[t])).rows;
    assert.deepEqual(pushed,[{device_id:device,payload:{title:'Fieldwork',body:'Te mencionaron en una nota de trabajo.',channelId:'field-mentions',data:{type:'field_mention'}}}]);
    const pendingNote=await run(owner,true,(db,c)=>F.appendFieldNote(db,c,{commandId:id(),parent:visitParent,body:'Scope changed after mention'}));
    await run(owner,true,(db,c)=>F.mentionTeamMembers(db,c,{commandId:id(),parent:visitParent,noteId:pendingNote.id,memberIds:[crew.actor.memberId]}));
    await fixture.query('DELETE FROM schedule_assignments WHERE tenant_id=$1 AND schedule_item_id=$2 AND member_id=$3',[t,item,crew.actor.memberId]);
    for(let n=0;n<2;n++)await drainFieldPush(fixture,t);
    assert.equal((await fixture.query('SELECT count(*)::int n FROM field_push_mailbox WHERE tenant_id=$1',[t])).rows[0].n,1);
    await fixture.query('INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES($1,$2,$3)',[t,item,crew.actor.memberId]);
    const feed = await run(crew, false, F.myFieldMentions);
    const originalMention=feed.find(m=>m.noteId===note.id)!;
    assert.ok(originalMention);
    await run(crew, true, (db, c) => F.markMentionRead(db, c, originalMention.id));
    assert.ok((await run(owner, false, (db, c) => F.noteReaders(db, c, visitParent, note.id)))[0].readAt);
    const share = await run(owner, true, (db, c) =>
      queueFieldShare(db, c, {
        commandId: id(),
        kind: 'note',
        parent: visitParent,
        documentId: note.id,
        contactId: contact,
        message: 'Arrival record'
      })
    );
    await fixture.query(
      "INSERT INTO quote_delivery_sim_rules(tenant_id,channel,recipient,remaining,outcome) VALUES($1,'email','river@example.test',1,'retryable')",
      [t]
    );
    assert.equal(await drainFieldShare(fixture, t), true);
    assert.deepEqual(
      (
        await fixture.query(
          'SELECT state,attempts FROM field_share_deliveries WHERE tenant_id=$1 AND id=$2',
          [t, share.id]
        )
      ).rows[0],
      { state: 'pending', attempts: 1 }
    );
    await fixture.query(
      "UPDATE field_share_deliveries SET next_attempt=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
      [t, share.id]
    );
    assert.equal(await drainFieldShare(fixture, t), true);
    const mail = (
      await fixture.query(
        'SELECT recipient,body,attachments FROM fsm_hub_mail.field_mailbox WHERE tenant_id=$1 AND id=$2',
        [t, share.id]
      )
    ).rows[0];
    assert.equal(mail.recipient, 'river@example.test');
    assert.equal(mail.body, 'Arrival record');
    assert.equal(mail.attachments[0].mime, 'image/png');
    const changed = await run(owner, true, (db, c) =>
      queueFieldShare(db, c, {
        commandId: id(),
        kind: 'note',
        parent: visitParent,
        documentId: note.id,
        contactId: contact,
        message: 'Copy'
      })
    );
    await fixture.query(
      'UPDATE contacts SET communication_preferences=\'{"emailAllowed":false}\' WHERE tenant_id=$1 AND id=$2',
      [t, contact]
    );
    await drainFieldShare(fixture, t);
    assert.equal(
      (
        await fixture.query('SELECT state FROM field_share_deliveries WHERE tenant_id=$1 AND id=$2', [
          t,
          changed.id
        ])
      ).rows[0].state,
      'cancelled'
    );
    await fixture.query("UPDATE contacts SET communication_preferences='{}' WHERE tenant_id=$1 AND id=$2", [
      t,
      contact
    ]);
  });
  it('pins a version to future visits, captures typed offline evidence, warns before completion, and exports a saved signature', async () => {
    const definition: F.ChecklistDefinition = {
      commandId: id(),
      name: 'Arrival inspection',
      expectedRevision: 0,
      autoTargets: ['job'],
      questions: [
        { kind: 'number', prompt: 'Gauge', section: 'Arrival', required: true },
        { kind: 'photo', prompt: 'Inspection photo', section: 'Arrival', required: true },
        { kind: 'signature', prompt: 'Customer signoff', section: 'Acceptance', required: true },
        {
          kind: 'multi_select',
          prompt: 'Surfaces',
          section: 'Arrival',
          required: false,
          options: ['Wall', 'Floor']
        }
      ]
    };
    await assert.rejects(
      () => run(crew, true, (db, c) => F.publishChecklistTemplate(db, c, definition)),
      /unavailable/
    );
    const template = await run(owner, true, (db, c) => F.publishChecklistTemplate(db, c, definition));
    assert.equal(
      (
        await run(owner, true, (db, c) =>
          F.assignChecklist(db, c, {
            commandId: id(),
            templateId: template.id,
            parent: { kind: 'job', id: job }
          })
        )
      ).added,
      1
    );
    const c = (await run(crew, false, (db, b) => F.listVisitChecklists(db, b, visit)))[0];
    assert.equal(c.name, definition.name);
    assert.equal(c.missing.length, 3);
    await assert.rejects(() => run(owner, false, (db, b) => checklistPdf(db, b, c.id)), /Save responses/);
    await run(owner, true, (db, b) =>
      F.publishChecklistTemplate(db, b, {
        ...definition,
        commandId: id(),
        templateId: template.id,
        expectedRevision: 1,
        name: 'Inspection v2'
      })
    );
    assert.deepEqual(
      (await run(crew, true, (db, b) => F.checklistCompletionWarnings(db, b, visit, false)))[0].missing,
      c.missing
    );
    await run(crew, true, (db, b) => F.checklistCompletionWarnings(db, b, visit, true));
    await run(crew, true, (db, b) => F.checklistCompletionWarnings(db, b, visit, true));
    assert.equal(
      (
        await fixture.query(
          "SELECT count(*)::int n FROM audit_events WHERE tenant_id=$1 AND event_type='checklist.incomplete_acknowledged'",
          [t]
        )
      ).rows[0].n,
      1
    );
    const bytes = await readFile(new URL('./fixtures/inspection-flower.jpg', import.meta.url)),
      p = await run(crew, true, (db, b) =>
        F.stageFieldAsset(db, b, {
          commandId: id(),
          parent: visitParent,
          name: 'Inspection.jpg',
          mimeType: 'image/jpeg',
          bytes,
          purpose: 'checklist'
        })
      );
    const input = {
      commandId: id(),
      instanceId: c.id,
      expectedRevision: c.revision,
      offline: true,
      answers: [
        { questionId: c.questions[0].id, value: 23.5 },
        { questionId: c.questions[1].id, value: [p.id] },
        {
          questionId: c.questions[2].id,
          value: {
            name: 'River',
            strokes: [
              [
                { x: 0, y: 0 },
                { x: 0.8, y: 0.1 }
              ]
            ]
          }
        },
        { questionId: c.questions[3].id, value: ['Floor'] }
      ]
    };
    const saved = await run(crew, true, (db, b) => F.saveChecklistAnswers(db, b, input));
    assert.deepEqual(saved.missing, []);
    assert.equal(saved.name, definition.name);
    assert.deepEqual(await run(crew, true, (db, b) => F.saveChecklistAnswers(db, b, input)), saved);
    await assert.rejects(
      () => run(crew, true, (db, b) => F.saveChecklistAnswers(db, b, { ...input, commandId: id() })),
      /changed/
    );
    assert.ok(
      (await run(owner, false, (db, b) => checklistPdf(db, b, c.id)))
        .subarray(0, 5)
        .equals(Buffer.from('%PDF-'))
    );
    const queued = await run(owner, true, (db, b) =>
      queueFieldShare(db, b, {
        commandId: id(),
        parent: visitParent,
        kind: 'checklist',
        documentId: c.id,
        contactId: contact,
        message: 'Saved inspection'
      })
    );
    assert.equal(await drainFieldShare(fixture, t), true);
    const sent = (
      await fixture.query('SELECT attachments FROM fsm_hub_mail.field_mailbox WHERE tenant_id=$1 AND id=$2', [
        t,
        queued.id
      ])
    ).rows[0].attachments;
    assert.equal(sent[0].mime, 'application/pdf');
    assert.ok(Buffer.from(sent[0].base64, 'base64').subarray(0, 5).equals(Buffer.from('%PDF-')));
  });
  it('retains linked notes through quote to job to visit and respects the attachment envelope and feed limits', async () => {
    const req = id(),
      quote = id(),
      nextJob = id(),
      nextVisit = id(),
      nextItem = id();
    await fixture.query(
      "INSERT INTO requests(tenant_id,id,client_id,property_id,origin,status,summary,submission_key) VALUES($1,$2,$3,$4,'staff','new','Request A',$5)",
      [t, req, client, prop, id()]
    );
    const parent = { kind: 'request' as const, id: req },
      n = await run(owner, true, (db, b) =>
        F.appendFieldNote(db, b, {
          commandId: id(),
          parent,
          body: 'Retain inspection history',
          carryForward: true
        })
      );
    await fixture.query(
      "INSERT INTO quotes(tenant_id,id,client_id,property_id,request_id,quote_number,currency,status) VALUES($1,$2,$3,$4,$5,'Q-attach','USD','draft')",
      [t, quote, client, prop, req]
    );
    await fixture.query(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,currency,status,quote_id) VALUES($1,$2,$3,$4,9,'one_off','Operation','USD','active',$5)",
      [t, nextJob, client, prop, quote]
    );
    await fixture.query(
      "INSERT INTO schedule_items(tenant_id,id,kind,title,duration_minutes,state,local_day,tzid) VALUES($1,$2,'visit','Next',30,'open',current_date+4,'UTC')",
      [t, nextItem]
    );
    await fixture.query(
      'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1)',
      [t, nextVisit, nextJob, nextItem]
    );
    assert.equal(
      (await run(owner, false, (db, b) => F.listFieldNotes(db, b, { kind: 'visit', id: nextVisit })))[0].id,
      n.id
    );
    assert.equal(
      (await run(owner, false, (db, b) => F.listVisitChecklists(db, b, nextVisit)))[0].name,
      'Inspection v2'
    );
    const file = await run(owner, true, (db, b) =>
      F.stageFieldAsset(db, b, {
        parent,
        commandId: id(),
        bytes: Buffer.alloc(10000001, 65),
        name: 'Inspection appendix.txt',
        mimeType: 'text/plain'
      })
    );
    const big = await run(owner, true, (db, b) =>
      F.appendFieldNote(db, b, { commandId: id(), parent, body: 'Appendix', assetIds: [file.id] })
    );
    await assert.rejects(
      () =>
        run(owner, true, (db, b) =>
          queueFieldShare(db, b, {
            commandId: id(),
            parent,
            documentId: big.id,
            kind: 'note',
            contactId: contact,
            message: 'Copy'
          })
        ),
      /10 MB/
    );
    await run(owner, true, (db, b) =>
      F.linkOrPinNote(db, b, { commandId: id(), noteId: n.id, parent, pin: true })
    );
    await fixture.query(
      `WITH inserted AS(INSERT INTO field_notes(tenant_id,author_id,body,created_at) SELECT $1,$2,'Record '||i,now()+interval '2 days'+i*interval '1 second' FROM generate_series(1,100) i RETURNING id) INSERT INTO note_links(tenant_id,note_id,record_kind,record_id) SELECT $1,id,'request',$3 FROM inserted`,
      [t, owner.actor.memberId, req]
    );
    const visible = await run(owner, false, (db, b) => F.listFieldNotes(db, b, parent));
    assert.equal(visible.length, 100);
    assert.equal(
      visible.some((r) => r.id === n.id),
      false
    );
  });
  it('records externally measured property values in a typed custom field and blocks a stale revision', async () => {
    const def = await run(owner, true, (db, b) =>
      defineCustomField(db, b, {
        entityKind: 'property',
        fieldType: 'area',
        name: 'Measured service area',
        transferable: false,
        reportVisible: true,
        clientVisible: false,
        expectedRevision: 0,
        requestId: id()
      })
    );
    const options = await run(owner, false, (db, b) => C.propertyMeasurementFields(db, b, prop));
    assert.ok(options.mapUrl.includes('google.com/maps'));
    assert.ok(options.fields.some((f) => f.definitionId === def.id));
    const input = {
      commandId: id(),
      propertyId: prop,
      definitionId: def.id,
      expectedRevision: 0,
      kind: 'area' as const,
      quantity: '32.5',
      unit: 'm²'
    };
    const saved = await run(owner, true, (db, b) => C.recordMapMeasurement(db, b, input));
    assert.deepEqual(await run(owner, true, (db, b) => C.recordMapMeasurement(db, b, input)), saved);
    await assert.rejects(
      () => run(owner, true, (db, b) => C.recordMapMeasurement(db, b, { ...input, commandId: id() })),
      /changed/
    );
    const field = (
      await run(owner, false, (db, b) =>
        recordCustomFields(db, b, { entityKind: 'property', entityId: prop })
      )
    ).find((f) => f.definitionId === def.id);
    assert.equal(Number(field?.value), 32.5);
    assert.equal(field?.unit, 'm²');
  });
  it('retains application-time registration, license, property and mixture, filters report output, and emails a selected treatment', async () => {
    const product = {
      commandId: id(),
      name: 'Registered product',
      registrationNumber: 'REG-2028',
      ingredient: 'Label ingredient',
      concentration: '1.0000',
      unit: 'percent'
    };
    const p = await run(owner, true, (db, b) => C.saveChemicalProduct(db, b, product));
    const l = await run(owner, true, (db, b) =>
      C.saveApplicatorLicense(db, b, {
        commandId: id(),
        holder: 'River Field Services',
        number: 'MA-10',
        jurisdiction: 'MA',
        expiresOn: '2035-01-01'
      })
    );
    const m = await run(owner, true, (db, b) =>
      C.saveChemicalMixture(db, b, {
        commandId: id(),
        name: 'Site log 16',
        unit: 'L',
        volume: '12',
        ingredients: [{ productId: p.id, quantity: '1', unit: 'L' }]
      })
    );
    const treatment = await run(owner, true, (db, b) =>
      C.logChemicalApplication(db, b, {
        commandId: id(),
        jobId: job,
        applicatorId: crew.actor.memberId,
        licenseId: l.id,
        mixtureId: m.id,
        appliedAt: '2028-04-30T13:10:00Z',
        quantity: '3',
        unit: 'L',
        weather: 'Dry',
        method: 'Recorded field method',
        details: 'Documented work'
      })
    );
    await run(owner, true, (db, b) =>
      C.saveChemicalProduct(db, b, { ...product, id: p.id, commandId: id(), registrationNumber: 'CHANGED' })
    );
    const logs = await run(owner, false, (db, b) =>
      C.chemicalReport(db, b, { from: '2028-04-30', through: '2028-04-30', jobId: job })
    );
    assert.equal(logs.length, 1);
    assert.equal(logs[0].mixture.ingredients[0].registrationNumber, 'REG-2028');
    assert.ok(treatmentCsv(logs).includes('10 Fourth St'));
    assert.deepEqual(
      await run(owner, false, (db, b) => C.chemicalReport(db, b, { from: '2028-05-01', jobId: job })),
      []
    );
    const share = await run(owner, true, (db, b) =>
      queueFieldShare(db, b, {
        commandId: id(),
        documentId: treatment.id,
        kind: 'treatment',
        parent: { kind: 'job', id: job },
        contactId: contact,
        message: 'Treatment report'
      })
    );
    await drainFieldShare(fixture, t);
    assert.equal(
      (
        await fixture.query('SELECT state FROM field_share_deliveries WHERE tenant_id=$1 AND id=$2', [
          t,
          share.id
        ])
      ).rows[0].state,
      'delivered'
    );
  });
  it('serializes the last template slot and rejects excess photo entries before committing responses', async () => {
    const old = await run(owner, false, (db, b) => F.listVisitChecklists(db, b, visit));
    const c = old[0],
      photo = c.questions.find((q) => q.kind === 'photo')!;
    await assert.rejects(
      () =>
        run(crew, true, (db, b) =>
          F.saveChecklistAnswers(db, b, {
            instanceId: c.id,
            commandId: id(),
            expectedRevision: c.revision,
            answers: [{ questionId: photo.id, value: Array.from({ length: 11 }, () => id()) }]
          })
        ),
      /ten distinct photos/
    );
    assert.equal(
      (await run(owner, false, (db, b) => F.listVisitChecklists(db, b, visit)))[0].revision,
      c.revision
    );
    await fixture.query(
      "INSERT INTO checklist_templates(tenant_id,name,template_slot) SELECT $1,'Inspection '||n,n FROM generate_series(1,99) n WHERE NOT EXISTS(SELECT FROM checklist_templates WHERE tenant_id=$1 AND template_slot=n)",
      [t]
    );
    const base: F.ChecklistDefinition = {
      commandId: id(),
      expectedRevision: 0,
      name: 'Last space',
      questions: [{ section: 'Arrival', kind: 'text', prompt: 'Work', required: true }]
    };
    const results = await Promise.allSettled(
      [base, { ...base, commandId: id(), name: 'Concurrent space' }].map((i) =>
        run(owner, true, (db, b) => F.publishChecklistTemplate(db, b, i))
      )
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(String(results.find((r) => r.status === 'rejected')?.reason), /100 checklist slots/);
  });
  it('disables automatic checklist assignments after a downgrade while preserving core visit completion', async () => {
    await fixture.query(
      "UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=$1 AND id=$2",
      [t, other.actor.memberId]
    );
    await fixture.query(
      "UPDATE subscriptions SET plan='Core',included_seats=1,extra_seats=1 WHERE tenant_id=$1",
      [t]
    );
    const j = id(),
      si = id(),
      v = id();
    await fixture.query(
      "INSERT INTO jobs(tenant_id,id,client_id,property_id,job_number,kind,title,currency,status) VALUES($1,$2,$3,$4,12,'one_off','Core work','USD','active')",
      [t, j, client, prop]
    );
    await fixture.query(
      "INSERT INTO schedule_items(tenant_id,id,kind,title,state,duration_minutes,local_day,tzid) VALUES($1,$2,'visit','Work','open',30,current_date+1,'UTC')",
      [t, si]
    );
    await fixture.query(
      'INSERT INTO visits(tenant_id,id,job_id,schedule_item_id,one_off_slot) VALUES($1,$2,$3,$4,1)',
      [t, v, j, si]
    );
    assert.equal(
      (await fixture.query('SELECT FROM job_checklist_defaults WHERE tenant_id=$1 AND job_id=$2', [t, j]))
        .rowCount,
      0
    );
    assert.deepEqual(await run(owner, false, (db, b) => F.listVisitChecklists(db, b, visit)), []);
    assert.deepEqual(
      await run(owner, true, (db, b) => F.checklistCompletionWarnings(db, b, visit, false)),
      []
    );
  });
});
