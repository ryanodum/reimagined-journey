'use client';
import { useState, useEffect, useCallback, type FormEvent } from 'react';
import { graph, message } from '../lib/staff';
import { Alert, Feedback } from './ui';
interface Style {
  businessName: string;
  publicContact: string | null;
  logoAssetId: string | null;
  headerColor: string;
  layout: string;
  footer: string | null;
  standardTerms: string | null;
  terminology: string;
  revision: number;
  usePortalLogo: boolean;
}
const fields =
  'businessName publicContact logoAssetId headerColor layout footer standardTerms terminology revision usePortalLogo';
export function DocumentSettings() {
  const [style, setStyle] = useState<Style | null>(null),
    [file, setFile] = useState<File | null>(null),
    [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      setStyle(
        (await graph<{ documentBranding: Style }>('query {documentBranding{' + fields + '}}'))
          .documentBranding
      );
      setFile(null);
      setRemove(false);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  function set<K extends keyof Style>(key: K, value: Style[K]) {
    setStyle((s) => (s ? { ...s, [key]: value } : null));
    setNotice('');
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!style) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { logoAssetId: _, revision, ...rest } = style;
      let logoBase64: string | undefined;
      if (!style.usePortalLogo && file) {
        if (file.size > 1048576) throw new Error('Choose a logo up to 1 MiB.');
        const reader = new FileReader();
        logoBase64 = await new Promise<string>((resolve, reject) => {
          reader.onload = () => resolve(String(reader.result).split(',')[1]);
          reader.onerror = () => reject(new Error('The image could not be read.'));
          reader.readAsDataURL(file);
        });
      }
      const result = await graph<{ updateDocumentBranding: Style }>(
        'mutation Branding($input:DocumentBrandingInput!){updateDocumentBranding(input:$input){' +
          fields +
          '}}',
        {
          input: {
            ...rest,
            expectedRevision: revision,
            logoBase64,
            removeLogo: !style.usePortalLogo && remove
          }
        }
      );
      setStyle(result.updateDocumentBranding);
      setFile(null);
      setRemove(false);
      setNotice('Document settings saved.');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <header className="pagehead">
        <h1>Document settings</h1>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {style ? (
        <form className="form" onSubmit={save} style={{ maxWidth: 720 }}>
          <fieldset disabled={busy}>
            <legend>Document header</legend>
            <label>
              Business name
              <input
                required
                maxLength={160}
                value={style.businessName}
                onChange={(e) => set('businessName', e.target.value)}
              />
            </label>
            <label>
              Contact details
              <textarea
                maxLength={500}
                value={style.publicContact ?? ''}
                onChange={(e) => set('publicContact', e.target.value)}
              />
            </label>
            <label>
              Header color
              <input
                type="color"
                value={style.headerColor}
                onChange={(e) => set('headerColor', e.target.value)}
              />
            </label>
            <label>
              Page layout
              <select value={style.layout} onChange={(e) => set('layout', e.target.value)}>
                <option value="standard">Standard</option>
                <option value="envelope">Window envelope</option>
              </select>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={style.usePortalLogo}
                onChange={(e) => set('usePortalLogo', e.target.checked)}
              />
              Use the Client Hub logo
            </label>
            {!style.usePortalLogo && (
              <>
                <label>
                  Document logo
                  <input
                    type="file"
                    accept="image/png,image/jpeg"
                    key={style.revision}
                    onChange={(e) => {
                      setFile(e.target.files?.[0] ?? null);
                      setRemove(false);
                    }}
                  />
                </label>
                {style.logoAssetId && !file && (
                  <label className="check">
                    <input type="checkbox" checked={remove} onChange={(e) => setRemove(e.target.checked)} />
                    Remove logo
                  </label>
                )}
              </>
            )}
          </fieldset>
          <fieldset disabled={busy}>
            <legend>Customer documents</legend>
            <label>
              Document name
              <select value={style.terminology} onChange={(e) => set('terminology', e.target.value)}>
                <option>Quote</option>
                <option>Estimate</option>
              </select>
            </label>
            <label>
              Default terms
              <textarea
                value={style.standardTerms ?? ''}
                maxLength={20000}
                onChange={(e) => set('standardTerms', e.target.value)}
              />
            </label>
            <label>
              Footer
              <textarea
                value={style.footer ?? ''}
                maxLength={2000}
                onChange={(e) => set('footer', e.target.value)}
              />
            </label>
          </fieldset>
          <div className="actions">
            <button className="primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save settings'}
            </button>
            <button className="secondary" type="button" onClick={load} disabled={busy}>
              Reload
            </button>
          </div>
        </form>
      ) : (
        <button onClick={load} disabled={busy} className="secondary">
          {busy ? 'Loading…' : 'Reload settings'}
        </button>
      )}
    </>
  );
}
