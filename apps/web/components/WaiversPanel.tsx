'use client';
import { useState } from 'react';
import { Choices, OperationForm, usePanelQuery } from './enterprise-forms';
import { val } from './workforce/model';
import { useWebLocale } from './WebLocale';
type Template = {
  id: string;
  name: string;
  body_markdown: string;
  active: boolean;
  require_signature: boolean;
};
type Data = {
  waiverWorkspace: {
    templates: Template[];
    contacts: { id: string; name: string }[];
    waivers: {
      id: string;
      title: string;
      body_snapshot: string;
      status: string;
      signer_name: string | null;
    }[];
  };
};
export function WaiversPanel({ jobId }: { jobId?: string }) {
  const { t } = useWebLocale(),
    { data, error, refresh } = usePanelQuery<Data>(
      'query($i:WaiverWorkspaceInput){waiverWorkspace(input:$i)}',
      { i: { jobId } },
    ),
    [selected, setSelected] = useState('');
  const w = data?.waiverWorkspace,
    template = w?.templates.find((x) => x.id === selected);
  return (
    <section className="panel">
      <h2>{t('Service agreements and waivers')}</h2>
      {error && <p role="alert">{error}</p>}
      {w &&
        (jobId ? (
          <>
            <OperationForm
              name="sendServiceWaiver"
              type="SendWaiverInput"
              label={t('Send for signature')}
              after={refresh}
              input={(f) => ({ jobId, templateId: val(f, 'template'), contactId: val(f, 'contact') })}
            >
              <Choices name="template" label={t('Agreement template')} options={w.templates} />
              <Choices name="contact" label={t('Send to')} options={w.contacts} />
            </OperationForm>
            {w.waivers.map((v) => (
              <details key={v.id}>
                <summary>
                  {v.title} · {v.status} {v.signer_name}
                </summary>
                <p style={{ whiteSpace: 'pre-wrap' }}>{v.body_snapshot}</p>
              </details>
            ))}
          </>
        ) : (
          <>
            <label>
              {t('Agreement template')}
              <select value={selected} onChange={(e) => setSelected(e.target.value)}>
                <option value="">{t('New template')}</option>
                {w.templates.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </label>
            <OperationForm
              key={selected}
              name="saveWaiverTemplate"
              type="WaiverTemplateInput"
              label={t('Save template')}
              after={async (id) => {
                await refresh();
                setSelected(id);
              }}
              input={(f) => ({
                id: selected || null,
                name: val(f, 'name'),
                body: val(f, 'body'),
                requireSignature: f.has('signature'),
                active: f.has('active'),
              })}
            >
              <label>
                {t('Title')}
                <input required name="name" defaultValue={template?.name} maxLength={240} />
              </label>
              <label>
                {t('Agreement text')}
                <textarea required name="body" defaultValue={template?.body_markdown} maxLength={64000} />
              </label>
              <label>
                <input
                  name="signature"
                  type="checkbox"
                  defaultChecked={template?.require_signature ?? true}
                />
                {t('Require signature')}
              </label>
              <label>
                <input name="active" type="checkbox" defaultChecked={template?.active ?? true} />
                {t('Active')}
              </label>
            </OperationForm>
          </>
        ))}
    </section>
  );
}
