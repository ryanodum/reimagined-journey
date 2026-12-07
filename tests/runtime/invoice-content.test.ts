import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '../../services/api/src/server.ts';
import { hashPassword } from '../../packages/domains/src/identity.ts';
test('Invoice content | published bytes, Hub authorization, signed PDF note and replay', async () => {
  const admin = new Pool({ connectionString: process.env.FSM_TEST_DATABASE_URL }),
    app = new Pool({ connectionString: process.env.FSM_DATABASE_URL }),
    identity = new Pool({ connectionString: process.env.FSM_IDENTITY_DATABASE_URL });
  const server = await buildServer({ appPool: app, identityPool: identity }),
    origin = await server.listen({ host: '127.0.0.1', port: 0 });
  try {
    const t = uuid(),
      who = uuid(),
      member = uuid(),
      client = uuid(),
      property = uuid(),
      pass = uuid() + uuid(),
      mail = who + '@fsm.test',
      date = new Date().toISOString().slice(0, 10);
    const q = (sql: string, args: unknown[]) => admin.query(sql, args);
    await q(
      "INSERT INTO tenants(id,display_name,country,currency,timezone,created_at) VALUES($1,'Silver Pine Service','US','USD','UTC',now()-interval '4 months')",
      [t]
    );
    await q('INSERT INTO identities(id,email,password_hash) VALUES($1,$2,$3)', [
      who,
      mail,
      await hashPassword(pass),
    ]);
    await q(
      "INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES($1,$2,$3,'Owner','owner','active',now())",
      [t, member, who]
    );
    await q(
      "INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES($1,'Plus',5,'paid','month_to_month',tstzrange(now()-interval '4 months',null,'[)'),6900)",
      [t]
    );
    await q(
      "INSERT INTO clients(tenant_id,id,kind,display_name,lifecycle,converted_at,created_by) VALUES($1,$2,'person','J Lee','client',now(),$3)",
      [t, client, member]
    );
    await q(
      "INSERT INTO properties(tenant_id,id,client_id,address_line,city,country_code) VALUES($1,$2,$3,'91 Lake St','Boston','US')",
      [t, property, client]
    );
    const http = (path: string, body: unknown, auth?: string) =>
        fetch(origin + path, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(auth ? { authorization: 'Bearer ' + auth } : {}),
          },
          body: JSON.stringify(body),
        }),
      login = await (await http('/v1/session/login', { tenantId: t, email: mail, password: pass })).json();
    assert(login.accessToken, JSON.stringify(login.error ?? {}));
    const graph = async (operation: string, variables: object = {}, error = false) => {
      const res = await (
        await http('/api/graphql/2026-11-01', { query: operation, variables }, login.accessToken)
      ).json();
      if (error) {
        assert(res.errors, JSON.stringify(res));
        return;
      }
      assert.equal(res.errors, undefined, JSON.stringify(res.errors));
      return Object.values(res.data)[0] as any;
    };
    const mutation = (name: string, type: string, input: object, error = false) =>
      graph(
        'mutation($i:' + type + '!){' + name + '(input:$i)}',
        { i: { commandId: uuid(), ...input } },
        error
      );
    await q("INSERT INTO portal_settings(tenant_id,public_business_name) VALUES($1,'Silver Pine Service')", [
      t,
    ]);
    const contact = uuid(),
      contactMail = contact + '@example.test';
    await q(
      'INSERT INTO contacts(tenant_id,id,client_id,display_name,hub_access,billing_contact) VALUES($1,$2,$3,$4,true,true)',
      [t, contact, client, 'J Lee']
    );
    await q(
      "INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,is_primary,verified_at) VALUES($1,$2,'email',$3,true,now())",
      [t, contact, contactMail]
    );
    assert.equal((await http('/hub/access/request', { tenantId: t, email: contactMail })).status, 202);
    const inbox = (
      await q(
        'SELECT body_text FROM fsm_hub_mail.local_mailbox WHERE tenant_id=$1 AND recipient=$2 ORDER BY delivered_at DESC LIMIT 1',
        [t, contactMail]
      )
    ).rows[0];
    const link = /#verify=([^\s]+)/.exec(inbox.body_text)![1];
    const hub = (await (await http('/hub/access/exchange', { token: link })).json()).sessionToken;
    assert(hub);
    const invoice = await mutation('issueFinancialInvoice', 'FinancialIssue', {
      clientId: client,
      propertyId: property,
      issuedOn: date,
      dueOn: date,
      currency: 'USD',
      lines: [{ description: 'Annual inspection', quantity: '1', unitPriceMinor: '18900', taxable: false }],
    });
    const v = await mutation('openInvoiceMediaEditor', 'InvoiceEditViewInput', { invoiceId: invoice.id });
    assert.equal(v.published.length, 0);
    assert.equal(v.canSuggest, true);
    const content = Buffer.from('Field inspection report for the irrigation controller.');
    const command = uuid(),
      headers = {
        authorization: 'Bearer ' + login.accessToken,
        'content-type': 'application/octet-stream',
        'x-command-id': command,
        'x-field-filename': 'inspection.txt',
        'x-field-mime': 'text/plain',
      };
    const put = () =>
      fetch(origin + '/v1/invoices/' + invoice.id + '/files?caption=Inspection%20report', {
        method: 'POST',
        headers,
        body: content,
      });
    const mediaBytes = Buffer.from('Source note with confirmation of service.');
    const noteAssetResponse = await fetch(origin + '/v1/field-records/client/' + client + '/assets', {
      method: 'POST',
      headers: { ...headers, 'x-command-id': uuid(), 'x-field-filename': 'service-proof.txt' },
      body: mediaBytes,
    });
    assert.equal(noteAssetResponse.status, 201, await noteAssetResponse.clone().text());
    const noteAsset = await noteAssetResponse.json();
    await graph('mutation($i:WorkNoteInput!){appendFieldNote(input:$i){id}}', {
      i: {
        commandId: uuid(),
        parent: { kind: 'client', id: client },
        assetIds: [noteAsset.id],
        body: 'Inspector site note',
      },
    });
    const mediaQuery =
      'query($id:ID!,$q:String,$kind:String){invoiceAttachmentChoices(invoiceId:$id,search:$q,kind:$kind)}';
    for (const plan of ['Core', 'Connect', 'Grow', 'Plus']) {
      await q('UPDATE subscriptions SET plan=$2,included_seats=$3 WHERE tenant_id=$1', [
        t,
        plan,
        plan === 'Plus' ? 5 : 1,
      ]);
      for (const marketing of [false, true]) {
        await q("DELETE FROM addon_subscriptions WHERE tenant_id=$1 AND addon='marketing_suite'", [t]);
        if (marketing)
          await q(
            "INSERT INTO addon_subscriptions(tenant_id,addon,effective_during,monthly_amount) VALUES($1,'marketing_suite',tstzrange(now()-interval '1 day',NULL),9900)",
            [t]
          );
        const entitled = marketing || plan === 'Grow' || plan === 'Plus';
        const editor = await mutation(
          'openInvoiceMediaEditor',
          'InvoiceEditViewInput',
          { invoiceId: invoice.id },
          !entitled
        );
        if (entitled) {
          const choices = await graph(mediaQuery, { id: invoice.id, q: 'service-proof', kind: 'document' });
          const proof = choices.items.find((r: { id: string }) => r.id === noteAsset.id);
          assert.ok(proof, plan + ' with marketing=' + marketing);
          assert.deepEqual(
            (await graph(mediaQuery, { id: invoice.id, q: 'service-proof', kind: 'image' })).items,
            []
          );
          if (plan === 'Grow' && !marketing)
            await graph('query($c:ID!){clientMedia(clientId:$c){items{id}}}', { c: client }, true);
          if ((plan === 'Grow' && !marketing) || (plan === 'Core' && marketing)) {
            const copied = await mutation('publishInvoiceAttachment', 'InvoicePublishFileInput', {
              invoiceId: invoice.id,
              assetId: proof.id,
              originKey: proof.originKey,
              caption: 'Library ' + plan,
            });
            const file = await fetch(origin + '/hub/invoices/' + invoice.id + '/files/' + copied.id, {
              headers: { authorization: 'Bearer ' + hub },
            });
            assert.deepEqual(Buffer.from(await file.arrayBuffer()), mediaBytes);
          }
          assert.equal(editor.canSuggest, plan === 'Plus', plan + ' with marketing=' + marketing);
          if (plan !== 'Plus') assert.deepEqual(editor.suggestions, []);
        }
        const testWrite = await fetch(
          origin + '/v1/invoices/' + invoice.id + '/files?caption=' + plan + '-' + marketing,
          {
            method: 'POST',
            headers: { ...headers, 'x-command-id': uuid() },
            body: content,
          }
        );
        assert.equal(
          testWrite.status,
          entitled ? 201 : 403,
          plan + ' with marketing=' + marketing + ': ' + (await testWrite.clone().text())
        );
        if (!entitled)
          await graph(mediaQuery, { id: invoice.id, q: 'service-proof', kind: 'document' }, true);
        if (entitled && plan !== 'Plus') {
          await mutation(
            'publishInvoiceAttachment',
            'InvoicePublishFileInput',
            { invoiceId: invoice.id, assetId: uuid(), originKey: 'invoice:' + uuid() },
            true
          );
        }
      }
    }
    const neighboringClient = uuid();
    await q(
      "INSERT INTO clients(tenant_id,id,kind,display_name,created_by) VALUES($1,$2,'person','Other customer',$3)",
      [t, neighboringClient, member]
    );
    const otherAssetResponse = await fetch(
      origin + '/v1/field-records/client/' + neighboringClient + '/assets',
      {
        method: 'POST',
        headers: { ...headers, 'x-command-id': uuid(), 'x-field-filename': 'other-customer.txt' },
        body: mediaBytes,
      }
    );
    assert.equal(otherAssetResponse.status, 201);
    const otherAsset = (await otherAssetResponse.json()).id;
    await graph('mutation($i:WorkNoteInput!){appendFieldNote(input:$i){id}}', {
      i: {
        commandId: uuid(),
        parent: { kind: 'client', id: neighboringClient },
        assetIds: [otherAsset],
        body: 'Other property warranty',
      },
    });
    const originKey = (
      await q('SELECT origin_key FROM fsm.library_origins WHERE tenant_id=$1 AND asset_id=$2', [
        t,
        otherAsset,
      ])
    ).rows[0].origin_key;
    assert.deepEqual((await graph(mediaQuery, { id: invoice.id, q: 'other-customer' })).items, []);
    await mutation(
      'publishInvoiceAttachment',
      'InvoicePublishFileInput',
      { invoiceId: invoice.id, assetId: otherAsset, originKey },
      true
    );
    const first = await put();
    assert.equal(first.status, 201, await first.clone().text());
    const file = await first.json();
    assert.equal((await (await put()).json()).id, file.id);
    const hubGet = (path: string) => fetch(origin + path, { headers: { authorization: 'Bearer ' + hub } });
    const list = await hubGet('/hub/invoices/' + invoice.id + '/files');
    assert.equal(list.status, 200);
    assert.deepEqual(
      (await list.json()).map((row: { caption: string }) => row.caption).sort(),
      [
        'Core-true',
        'Connect-true',
        'Grow-false',
        'Grow-true',
        'Plus-false',
        'Plus-true',
        'Inspection report',
        'Library Grow',
        'Library Core',
      ].sort()
    );
    const download = await hubGet('/hub/invoices/' + invoice.id + '/files/' + file.id);
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), content);
    assert.equal((await hubGet('/hub/invoices/' + uuid() + '/files/' + file.id)).status, 404);
    const signature = {
      commandId: uuid(),
      invoiceId: invoice.id,
      expectedRevision: invoice.revision,
      signer: 'J Lee',
      strokes: [
        [
          { x: 0.2, y: 0.2 },
          { x: 0.3, y: 0.5 },
          { x: 0.8, y: 0.3 },
        ],
      ],
      consented: true,
    };
    await q("UPDATE subscriptions SET plan='Core',included_seats=1 WHERE tenant_id=$1", [t]);
    await q("DELETE FROM addon_subscriptions WHERE tenant_id=$1 AND addon='marketing_suite'", [t]);
    await mutation('signInvoiceOnDevice', 'InvoiceSignInput', { ...signature, consented: false }, true);
    await mutation(
      'signInvoiceOnDevice',
      'InvoiceSignInput',
      {
        ...signature,
        strokes: [
          [
            { x: 0.5, y: 0.5 },
            { x: 0.5, y: 0.5 },
          ],
        ],
      },
      true
    );
    await mutation(
      'signInvoiceOnDevice',
      'InvoiceSignInput',
      { ...signature, expectedRevision: invoice.revision + 1 },
      true
    );
    const signed = await mutation('signInvoiceOnDevice', 'InvoiceSignInput', signature);
    assert.equal(
      (await mutation('signInvoiceOnDevice', 'InvoiceSignInput', signature)).noteId,
      signed.noteId
    );
    const bytes = Buffer.concat(
      (
        await q(
          'SELECT content FROM field_asset_chunks WHERE tenant_id=$1 AND asset_id=$2 ORDER BY position',
          [t, signed.assetId]
        )
      ).rows.map((r) => r.content)
    );
    assert(bytes.subarray(0, 5).equals(Buffer.from('%PDF-')));
    const signedDownload=await hubGet('/hub/documents/invoice/'+invoice.id+'/pdf');
    assert.equal(signedDownload.status,200);
    assert.deepEqual(Buffer.from(await signedDownload.arrayBuffer()),bytes);
    assert(bytes.includes(Buffer.from('/invoice/' + invoice.id + '/file/' + file.id)));
    assert.equal(
      (
        await q(
          "SELECT count(*)::int n FROM note_links WHERE tenant_id=$1 AND record_kind='invoice' AND record_id=$2 AND note_id=$3",
          [t, invoice.id, signed.noteId]
        )
      ).rows[0].n,
      1
    );
  } finally {
    await server.close();
    await Promise.all([admin.end(), app.end(), identity.end()]);
  }
});
