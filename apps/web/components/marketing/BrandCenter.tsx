'use client';
import { useState } from 'react';
import { graph } from '../../lib/staff';
import { channelLabel, mutate, uploadData, type Brand, type Actions } from './data';
export function BrandCenter({ brand, busy, run }: Actions & { brand: Brand }) {
  const [primary, setPrimary] = useState(brand.primary),
    [accent, setAccent] = useState(brand.accent),
    [style, setStyle] = useState(brand.voice),
    [instructions, setInstructions] = useState(brand.instructions),
    [emojis, setEmojis] = useState(brand.emojiChannels),
    [file, setFile] = useState<File>(),
    [remove, setRemove] = useState(false),
    [refresh, setRefresh] = useState(false),
    [idea, setIdea] = useState('Schedule a seasonal inspection'),
    [channel, setChannel] = useState('email'),
    [samples, setSamples] = useState<{ voice: string; body: string }[]>([]);
  const channels = ['email', 'facebook', 'instagram', 'google_business', 'website'];
  return (
    <section className="studio-panel">
      <h2>Brand Center</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(
            async () =>
              mutate('saveMarketingBrand', 'MarketingBrandInput', {
                expectedRevision: brand.revision,
                primary,
                accent,
                voice: style,
                instructions,
                emojiChannels: emojis,
                refreshDrafts: refresh,
                removeLogo: remove,
                logoBase64: file ? await uploadData(file) : null
              }),
            'Brand settings saved.'
          );
        }}
      >
        <fieldset>
          <legend>Business identity</legend>
          <div className="studio-row">
            <label>
              Primary color
              <input type="color" value={primary} onChange={(e) => setPrimary(e.target.value)} />
            </label>
            <label>
              Accent color
              <input type="color" value={accent} onChange={(e) => setAccent(e.target.value)} />
            </label>
            <label>
              Business logo
              <input
                type="file"
                accept="image/png,image/jpeg"
                onChange={(e) => {
                  setFile(e.target.files?.[0]);
                  setRemove(false);
                }}
              />
            </label>
          </div>
          {brand.logoId && (
            <label className="check">
              <input type="checkbox" checked={remove} onChange={(e) => setRemove(e.target.checked)} />
              Remove current logo
            </label>
          )}
        </fieldset>
        <fieldset>
          <legend>Writing voice</legend>
          <label>
            Style
            <select aria-label="Style" value={style} onChange={(e) => setStyle(e.target.value)}>
              {['professional', 'friendly', 'energetic'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label>
            Brand instructions
            <textarea
              maxLength={1200}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
          </label>
          <p>Allow emojis on these channels</p>
          <div className="studio-row">
            {channels.map((x) => (
              <label className="check" key={x}>
                <input
                  type="checkbox"
                  checked={emojis.includes(x)}
                  onChange={(e) =>
                    setEmojis((v) => (e.target.checked ? [...v, x] : v.filter((k) => k !== x)))
                  }
                />
                {channelLabel(x)}
              </label>
            ))}
          </div>
          <label className="check">
            <input type="checkbox" checked={refresh} onChange={(e) => setRefresh(e.target.checked)} />
            Refresh AI suggestions and unscheduled drafts
          </label>
        </fieldset>
        <button className="primary" disabled={busy}>
          Save brand settings
        </button>
      </form>
      <h3>Preview the three styles</h3>
      <label>
        Preview idea
        <input value={idea} onChange={(e) => setIdea(e.target.value)} />
      </label>
      <label>
        Preview channel
        <select value={channel} onChange={(e) => setChannel(e.target.value)}>
          {channels.map((x) => (
            <option value={x} key={x}>
              {channelLabel(x)}
            </option>
          ))}
        </select>
      </label>
      <button
        disabled={busy || !idea.trim()}
        className="secondary"
        onClick={() =>
          run(
            async () =>
              setSamples(
                (
                  await graph<{ marketingVoices: { voice: string; body: string }[] }>(
                    'query($ch:String!,$idea:String!){marketingVoices(channel:$ch,idea:$idea){voice body}}',
                    { ch: channel, idea }
                  )
                ).marketingVoices
              ),
            'Voice previews ready.'
          )
        }
      >
        Preview styles
      </button>
      {samples.map((v) => (
        <article key={v.voice}>
          <strong>{v.voice}</strong>
          <p>{v.body}</p>
        </article>
      ))}
    </section>
  );
}
