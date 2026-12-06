'use client';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { graph, message } from '../lib/staff';
import { Alert, Feedback, Icon } from './ui';

interface Fact {
  id: string;
  provider: string;
  reference: string;
  homeValueMinor: string | null;
  builtYear: number | null;
  lotAreaSqm: number | null;
  livingAreaSqm: number | null;
  observedAt: string;
}
interface Answer {
  id: string;
  question: string;
  answer: string;
  provider: string;
  model: string;
  source: Fact;
  askedAt: string;
}
interface Report {
  propertyId: string;
  clientId: string;
  address: string;
  facts: Fact | null;
  answers: Answer[];
  canResearch: boolean;
}
const fields = 'id provider reference homeValueMinor builtYear lotAreaSqm livingAreaSqm observedAt';
const answer = 'id question answer provider model askedAt source { ' + fields + ' }';
const date = (value: string) =>
  new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
export function PropertyReport({ id }: { id: string }) {
  const [report, setReport] = useState<Report | null>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [error, setError] = useState(''),
    [version, refresh] = useState(0),
    [q, setQ] = useState('');
  const command = useRef<{ question: string; id: string } | null>(null);
  useEffect(() => {
    let active = true;
    setError('');
    graph<{ propertyEnrichment: Report }>(
      `query Report($id:ID!){propertyEnrichment(propertyId:$id){propertyId clientId address facts{${fields}} answers{${answer}} canResearch}}`,
      { id }
    )
      .then((r) => {
        if (active) setReport(r.propertyEnrichment);
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    return () => {
      active = false;
    };
  }, [id, version]);
  async function lookup() {
    if (!report) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const r = await graph<{ refreshPropertyEnrichment: Fact | null }>(
        `mutation Lookup($id:ID!){refreshPropertyEnrichment(propertyId:$id){${fields}}}`,
        { id }
      );
      if (r.refreshPropertyEnrichment) {
        setReport({ ...report, facts: r.refreshPropertyEnrichment });
        setNotice('Property record is up to date.');
      } else setNotice('The provider has no matched record for this address.');
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const facts = report?.facts;
  return (
    <>
      <Link className="back" href={report ? '/clients/' + report.clientId : '/clients'}>
        <Icon name="back" />
        {report ? 'Client record' : 'Client directory'}
      </Link>
      <header className="pagehead">
        <h1>Property insights</h1>
        <Link href={'/properties/'+id+'/measurements'}>Roof measurements</Link>
        {report && <p className="subtitle">{report.address}</p>}
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {!report &&
        (error ? (
          <button className="secondary" onClick={() => refresh((v) => v + 1)}>
            Retry
          </button>
        ) : (
          <p role="status">Loading property report…</p>
        ))}
      {report && (
        <>
          <section className="record-section">
            <div className="split">
              <h2>Property record</h2><a href={'/settings/taxes?kind=property&id='+id}>Property tax</a>
              <button className="secondary" onClick={lookup} disabled={busy}>
                {busy ? 'Working…' : facts ? 'Refresh record' : 'Retrieve record'}
              </button>
            </div>
            {facts ? (
              <div className="panel">
                <dl className="fact-grid">
                  <div>
                    <dt>Estimated home value</dt>
                    <dd>
                      {facts.homeValueMinor === null
                        ? 'Unavailable'
                        : new Intl.NumberFormat('en-US', {
                            style: 'currency',
                            currency: 'USD',
                            maximumFractionDigits: 0,
                          }).format(Number(facts.homeValueMinor) / 100)}
                    </dd>
                  </div>
                  <div>
                    <dt>Year built</dt>
                    <dd>{facts.builtYear ?? 'Unavailable'}</dd>
                  </div>
                  <div>
                    <dt>Lot area</dt>
                    <dd>
                      {facts.lotAreaSqm === null ? 'Unavailable' : facts.lotAreaSqm.toLocaleString() + ' m²'}
                    </dd>
                  </div>
                  <div>
                    <dt>Living area</dt>
                    <dd>{facts.livingAreaSqm == null ? 'Unavailable' : Math.round(facts.livingAreaSqm / 0.09290304).toLocaleString() + ' sq ft'}</dd>
                  </div>
                </dl>
                <p className="provenance">
                  Source: {facts.provider} · {facts.reference} · Retrieved {date(facts.observedAt)}
                </p>
              </div>
            ) : (
              <p className="panel">Retrieve a record for this address to view available public data.</p>
            )}
          </section>
          {report.canResearch && facts && (
            <section className="record-section">
              <h2>Property research</h2>
              <form
                className="form panel"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  setError('');
                  setNotice('');
                  const question = q.trim();
                  if (command.current?.question !== question)
                    command.current = { question, id: crypto.randomUUID() };
                  try {
                    const r = await graph<{ researchProperty: Answer }>(
                      `mutation Research($id:ID!,$q:String!,$key:ID!){researchProperty(propertyId:$id,question:$q,commandId:$key){${answer}}}`,
                      { id, q: question, key: command.current.id }
                    );
                    setReport({
                      ...report,
                      answers: [
                        r.researchProperty,
                        ...report.answers.filter((a) => a.id !== r.researchProperty.id),
                      ],
                    });
                    setQ('');
                    command.current = null;
                  } catch (e) {
                    setError(message(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <label>
                  Ask about this property
                  <textarea
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    rows={3}
                    required
                    maxLength={1200}
                  />
                </label>
                <div>
                  <button className="primary" disabled={busy || !q.trim()}>
                    Ask a question
                  </button>
                </div>
              </form>
              {report.answers.map((a) => (
                <article className="panel answer" key={a.id}>
                  <h3>{a.question}</h3>
                  <p>{a.answer}</p>
                  <p className="provenance">
                    {a.provider} · {a.model} · {date(a.askedAt)}
                    <br />
                    Source: {a.source.provider} · {a.source.reference} · Retrieved {date(a.source.observedAt)}
                  </p>
                </article>
              ))}
            </section>
          )}
        </>
      )}
    </>
  );
}
