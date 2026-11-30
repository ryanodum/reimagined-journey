'use client';
import { useEffect, useState } from 'react';
import { Notes, Mentions } from './Notes';
import { Checklists, ChecklistBuilder } from './Checklists';
import { Treatments, ChemicalSettings, Measurement } from './Chemicals';
import { graph, Alert, message, Picker, type Choice } from './shared';
import './field-records.css';
export function FieldWorkspace() {
  const tabs = [
    'Work records',
    'My mentions',
    'Checklist templates',
    'Chemical catalog',
    'Treatment report'
  ] as const;
  const [tab, setTab] = useState<(typeof tabs)[number]>('Work records'),
    [record, setRecord] = useState<Choice | null>(null),
    [section, setSection] = useState('Notes');
  const [access, setAccess] = useState({
      mentions: false,
      reports: false,
      templates: false,
      chemicals: false
    }),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    graph<{ fieldWorkspaceAccess: typeof access }>(
      '{fieldWorkspaceAccess{mentions reports templates chemicals}}'
    )
      .then((r) => live && setAccess(r.fieldWorkspaceAccess))
      .catch((e) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, []);
  const offered = tabs.filter(
    (t) =>
      t === 'Work records' ||
      (t === 'My mentions'
        ? access.mentions
        : t === 'Checklist templates'
          ? access.templates
          : t === 'Chemical catalog'
            ? access.chemicals
            : access.reports)
  );
  return (
    <main className="field-records">
      <Alert>{error}</Alert>
      <header className="pagehead">
        <h1>Field records</h1>
      </header>
      <nav aria-label="Field records" className="fr-tabs">
        {offered.map((t) => (
          <button aria-pressed={t === tab} key={t} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      {tab === 'My mentions' ? (
        <Mentions />
      ) : tab === 'Checklist templates' ? (
        <ChecklistBuilder />
      ) : tab === 'Chemical catalog' ? (
        <ChemicalSettings />
      ) : tab === 'Treatment report' ? (
        <Treatments />
      ) : (
        <>
          <div className="fr-panel">
            <Picker
              onSelect={(r) => {
                setRecord(r);
                setSection('Notes');
              }}
            />
          </div>
          {record && (
            <div key={record.id}>
              <nav aria-label="Work record" className="fr-tabs">
                {[
                  'Notes',
                  ...(['visit', 'job', 'assessment'].includes(record.kind) ? ['Checklists'] : []),
                  ...(record.kind === 'job' ? ['Treatments'] : []),
                  ...(record.propertyId ? ['Measurement'] : [])
                ].map((t) => (
                  <button key={t} aria-pressed={t === section} onClick={() => setSection(t)}>
                    {t}
                  </button>
                ))}
              </nav>
              {section === 'Notes' ? (
                <Notes record={record} />
              ) : section === 'Checklists' ? (
                <Checklists parent={record} />
              ) : section === 'Treatments' ? (
                <Treatments job={record} />
              ) : (
                <Measurement propertyId={record.propertyId!} />
              )}
            </div>
          )}
        </>
      )}
    </main>
  );
}
