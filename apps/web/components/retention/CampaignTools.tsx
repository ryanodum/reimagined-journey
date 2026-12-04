'use client';
import { useEffect, useState } from 'react';
import { graph, message } from '../../lib/staff';
import { Picker, type Choice } from '../field-records/shared';
import { mutate, type Actions } from '../marketing/data';
type Pic = { assetId: string; originKey: string; name: string };
type Presentation = {
  format: string;
  kind: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  senderId: string | null;
  triggerKind: string | null;
  delayDays: number | null;
  photos: Pic[];
};
type Sender = { id: string; name: string; email: string; verified: boolean };
export function CampaignTools({
  id,
  revision,
  state,
  edit,
  busy,
  run
}: { id?: string; revision: number; state: string; edit: (id: string) => Promise<void> } & Actions) {
  const [name, setName] = useState(''),
    [prompt, setPrompt] = useState(''),
    [tone, setTone] = useState('professional'),
    [length, setLength] = useState('standard'),
    [format, setFormat] = useState('paragraphs'),
    [label, setLabel] = useState(''),
    [url, setUrl] = useState(''),
    [referral, setReferral] = useState(false),
    [client, setClient] = useState<Choice | null>(null),
    [available, setAvailable] = useState<Pic[]>([]),
    [chosen, setChosen] = useState<Pic[]>([]),
    [rights, setRights] = useState(false),
    [kind, setKind] = useState('inactive_client'),
    [delay, setDelay] = useState(90),
    [senders, setSenders] = useState<Sender[]>([]),
    [sender, setSender] = useState(''),
    [from, setFrom] = useState(''),
    [senderName, setSenderName] = useState(''),
    [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    graph<{ campaignSenders: Sender[] }>('query{campaignSenders{id email name verified}}')
      .then((r) => {
        if (live) setSenders(r.campaignSenders);
      })
      .catch((e) => {
        if (live) setErr(message(e));
      });
    if (id)
      graph<{ campaignPresentation: Presentation }>(
        'query($id:ID!){campaignPresentation(id:$id){format kind ctaLabel ctaUrl senderId triggerKind delayDays photos{assetId originKey name}}}',
        { id }
      )
        .then(({ campaignPresentation: p }) => {
          if (live) {
            setFormat(p.format);
            setLabel(p.ctaLabel ?? '');
            setUrl(p.ctaUrl ?? '');
            setReferral(p.kind === 'referral');
            setChosen(p.photos);
            setSender(p.senderId ?? '');
            setKind(p.triggerKind ?? 'inactive_client');
            setDelay(p.delayDays ?? 90);
          }
        })
        .catch((e) => {
          if (live) setErr(message(e));
        });
    return () => {
      live = false;
    };
  }, [id, revision]);
  useEffect(() => {
    setAvailable([]);
    if (!client) return;
    let live = true;
    graph<{
      clientMedia: {
        items: { id: string; originKey: string; name: string; mimeType: string; byteCount: number }[];
      };
    }>('query($id:ID!){clientMedia(clientId:$id,limit:100){items{id originKey name mimeType byteCount}}}', {
      id: client.id
    })
      .then((r) => {
        if (live)
          setAvailable(
            r.clientMedia.items
              .filter((p) => p.mimeType.startsWith('image/') && p.byteCount < 5000000)
              .map((p) => ({ ...p, assetId: p.id }))
          );
      })
      .catch((e) => {
        if (live) setErr(message(e));
      });
    return () => {
      live = false;
    };
  }, [client]);
  const action = (n: string, t: string, d: object, m: string, latest = false) =>
    run(async () => {
      const changed = await mutate(n, t, d);
      if (latest) await edit(changed.id);
      else if (id) await edit(id);
    }, m);
  return (
    <details>
      <summary>Campaign content, templates and automation</summary>
      {err && <p role="alert">{err}</p>}
      <fieldset>
        <legend>Create and reuse content</legend>
        <label>
          New campaign or template name
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          AI campaign idea
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        <div className="actions">
          <label>
            Writing tone
            <select value={tone} onChange={(e) => setTone(e.target.value)}>
              {['professional', 'friendly', 'energetic'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label>
            Copy length
            <select value={length} onChange={(e) => setLength(e.target.value)}>
              {['short', 'standard', 'long'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
        </div>
        <button
          disabled={busy || !name || !prompt}
          onClick={() =>
            action(
              'generateCampaign',
              'CampaignGenerationInput',
              { name, prompt, tone, length, ctaUrl: url || null },
              'Generated campaign draft.',
              true
            )
          }
        >
          Generate campaign draft
        </button>
        {id && (
          <div className="actions">
            <button disabled={busy || state !== 'draft'} onClick={() =>
              action('rewriteCampaign', 'CampaignRewriteInput', { id, expectedRevision: revision, tone, length },
                'Campaign rewritten. Review the updated copy before sending.')}>Rewrite this draft</button>
            {[false, true].map((template) => (
              <button
                key={String(template)}
                disabled={busy || !name}
                onClick={() =>
                  action(
                    'duplicateCampaign',
                    'CampaignCopyInput',
                    { id, name, template },
                    template ? 'Campaign template saved.' : 'Campaign duplicated.',
                    true
                  )
                }
              >
                {template ? 'Save copy as template' : 'Duplicate campaign'}
              </button>
            ))}
          </div>
        )}
      </fieldset>
      {id && (
        <>
          <fieldset>
            <legend>Personalization and call to action</legend>
            <p>
              Insert <code>{'{{first_name}}'}</code>, <code>{'{{client_name}}'}</code> or{' '}
              <code>{'{{business_name}}'}</code> in your subject or email text.
            </p>
            <label>
              Body format
              <select value={format} onChange={(e) => setFormat(e.target.value)}>
                <option value="paragraphs">Paragraphs</option>
                <option value="bullets">Bulleted lines</option>
              </select>
            </label>
            <label>
              CTA label
              <input value={label} onChange={(e) => setLabel(e.target.value)} />
            </label>
            <label>
              CTA website URL
              <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} />
            </label>
            <label>
              <input type="checkbox" checked={referral} onChange={(e) => setReferral(e.target.checked)} />
              Include each client's personalized referral link
            </label>
            <details>
              <summary>Campaign images under 5 MB</summary>
              <Picker kinds={['client']} onSelect={setClient} />
              {[...chosen, ...available.filter((a) => !chosen.some((x) => x.assetId === a.assetId))].map(
                (p) => (
                  <label key={p.assetId}>
                    <input
                      type="checkbox"
                      checked={chosen.some((x) => x.assetId === p.assetId)}
                      onChange={(e) =>
                        setChosen((v) =>
                          e.target.checked ? [...v, p] : v.filter((x) => x.assetId !== p.assetId)
                        )
                      }
                    />
                    {p.name}
                  </label>
                )
              )}
              {chosen.length > 0 && (
                <label>
                  <input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} />I
                  have permission to publish these photos
                </label>
              )}
            </details>
            <button
              disabled={busy || state !== 'draft' || (!!chosen.length && !rights)}
              onClick={() =>
                action(
                  'configureCampaignCopy',
                  'CampaignPresentationInput',
                  {
                    id,
                    expectedRevision: revision,
                    format,
                    ctaLabel: label || null,
                    ctaUrl: url || null,
                    photos: chosen.map(({ assetId, originKey }) => ({ assetId, originKey })),
                    confirmRights: rights,
                    referral
                  },
                  'Email presentation saved.'
                )
              }
            >
              Save presentation
            </button>
          </fieldset>
          <fieldset>
            <legend>Future campaign triggers</legend>
            <label>
              Trigger
              <select value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="inactive_client">Inactive after last closed job</option>
                <option value="lost_lead">Lost sales opportunity</option>
                <option value="awaiting_quote">Quote still awaiting response</option>
                <option value="referral">Request a referral after a job closes</option>
              </select>
            </label>
            <label>
              Wait days
              <input
                type="number"
                min={kind === 'inactive_client' ? 1 : 0}
                max={730}
                value={delay}
                onChange={(e) => setDelay(Number(e.target.value))}
              />
            </label>
            <button
              disabled={busy || !['draft', 'paused', 'running'].includes(state)}
              onClick={() =>
                action(
                  'configureCampaignTrigger',
                  'CampaignTriggerInput',
                  { id, expectedRevision: revision, kind, delayDays: delay, enabled: state !== 'running' },
                  state === 'running' ? 'Automatic campaign paused.' : 'Future campaign trigger activated.'
                )
              }
            >
              {state === 'running' ? 'Pause automation' : 'Activate automation'}
            </button>
          </fieldset>
        </>
      )}
      <fieldset>
        <legend>Verify a sender and send a preview</legend>
        <label>
          Sender name
          <input value={senderName} onChange={(e) => setSenderName(e.target.value)} />
        </label>
        <label>
          Company sender email
          <input type="email" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <button
          disabled={busy || !senderName || !from}
          onClick={() =>
            run(async () => {
              await mutate('verifyCampaignSender', 'CampaignSenderInput', { email: from, name: senderName });
              setSenders(
                (await graph<{ campaignSenders: Sender[] }>('query{campaignSenders{id email name verified}}'))
                  .campaignSenders
              );
            }, 'Sender verification email queued.')
          }
        >
          Send verification email
        </button>
        {senders.length > 0 && (
          <label>
            Verified test recipient
            <select value={sender} onChange={(e) => setSender(e.target.value)}>
              <option value="">Choose a verified sender</option>
              {senders.map((s) => (
                <option key={s.id} value={s.id} disabled={!s.verified}>
                  {s.email}
                  {s.verified ? '' : ' · awaiting verification'}
                </option>
              ))}
            </select>
          </label>
        )}
        {id && (
          <button
            disabled={busy || !sender || state !== 'draft'}
            onClick={() =>
              action(
                'previewCampaignEmail',
                'CampaignPreviewInput',
                { campaignId: id, senderId: sender },
                'Preview email queued.'
              )
            }
          >
            Send test email
          </button>
        )}
      </fieldset>
    </details>
  );
}
