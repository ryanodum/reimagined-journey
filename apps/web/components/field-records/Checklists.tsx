'use client';
import { useEffect, useState, useRef, type FormEvent, type PointerEvent } from 'react';
import { graph, message, command, upload, Alert, Feedback, Share, type Parent, type Asset } from './shared';
import { PhotoMarkup } from './Markup';
type QKind =
  | 'text'
  | 'number'
  | 'date'
  | 'checkbox'
  | 'single_select'
  | 'multi_select'
  | 'signature'
  | 'photo';
const kinds: QKind[] = [
  'text',
  'number',
  'date',
  'checkbox',
  'single_select',
  'multi_select',
  'signature',
  'photo'
];
type Prompt = { section: string; prompt: string; kind: QKind; required: boolean; options: string[] };
type Template = { id: string; name: string; revision: number; autoTargets: string[]; questions: Prompt[] };
type Check = {
  id: string;
  name: string;
  revision: number;
  savedAt: string | null;
  missing: string[];
  questions: (Prompt & { id: string; valueJson: string | null; assets: Asset[] })[];
};
const checklistFields =
  'id name revision savedAt missing questions{id section prompt kind required options valueJson assets{id name byteCount mimeType}}';
const templateQuery =
  '{checklistCatalog{id name revision autoTargets questions{section prompt kind required options}}}';
export function ChecklistBuilder() {
  const empty = (): Prompt => ({
    kind: 'text',
    section: 'Inspection',
    prompt: '',
    required: true,
    options: []
  });
  const [catalog, setCatalog] = useState<Template[]>([]),
    [id, setId] = useState(''),
    [name, setName] = useState(''),
    [auto, setAuto] = useState<string[]>([]),
    [qs, setQs] = useState<Prompt[]>([empty()]),
    [err, setErr] = useState(''),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false);
  const reload = async () => {
    const r = await graph<{ checklistCatalog: Template[] }>(templateQuery);
    setCatalog(r.checklistCatalog);
    return r.checklistCatalog;
  };
  useEffect(() => {
    reload().catch((e) => setErr(message(e)));
  }, []);
  const select = (v: string, rows = catalog) => {
    const t = rows.find((t) => t.id === v);
    setId(v);
    setName(t?.name ?? '');
    setAuto(t?.autoTargets ?? []);
    setQs(t?.questions.map((q) => ({ ...q })) ?? [empty()]);
  };
  const update = (i: number, v: Partial<Prompt>) => setQs(qs.map((q, n) => (i === n ? { ...q, ...v } : q)));
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const r = await graph<{ publishChecklistTemplate: { id: string; revision: number } }>(
        'mutation($i:WorkChecklistInput!){publishChecklistTemplate(input:$i){id revision}}',
        {
          i: {
            commandId: command(),
            templateId: id || undefined,
            expectedRevision: catalog.find((t) => t.id === id)?.revision ?? 0,
            name,
            autoTargets: auto,
            questions: qs.map((q) => ({ ...q, options: q.options.map((x) => x.trim()).filter(Boolean) }))
          }
        }
      );
      select(r.publishChecklistTemplate.id, await reload());
      setStatus('Published revision ' + r.publishChecklistTemplate.revision + '.');
    } catch (x) {
      setErr(message(x));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="form fr-panel" onSubmit={save}>
      <h2>Checklist templates</h2>
      <label>
        Template
        <select value={id} onChange={(e) => select(e.target.value)}>
          <option value="">Create a template</option>
          {catalog.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} · v{t.revision}
            </option>
          ))}
        </select>
      </label>
      <label>
        Template name
        <input required value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <fieldset>
        <legend>Assign automatically to new work</legend>
        {['job', 'assessment'].map((a) => (
          <label key={a} className="check">
            <input
              type="checkbox"
              checked={auto.includes(a)}
              onChange={(e) => setAuto(e.target.checked ? [...auto, a] : auto.filter((x) => x !== a))}
            />
            {a}
          </label>
        ))}
      </fieldset>
      {qs.map((q, i) => (
        <fieldset key={i}>
          <legend>Question {i + 1}</legend>
          <div className="fr-picker">
            <label>
              Section
              <input required value={q.section} onChange={(e) => update(i, { section: e.target.value })} />
            </label>
            <label>
              Response
              <select
                aria-label="Response"
                value={q.kind}
                onChange={(e) => update(i, { kind: e.target.value as QKind, options: [] })}
              >
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {k.replace('_', ' ')}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Question
            <input required value={q.prompt} onChange={(e) => update(i, { prompt: e.target.value })} />
          </label>
          {q.kind.endsWith('select') && (
            <label>
              Choices, one per line
              <textarea
                required
                value={q.options.join('\n')}
                onChange={(e) => update(i, { options: e.target.value.split('\n') })}
              />
            </label>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={q.required}
              onChange={(e) => update(i, { required: e.target.checked })}
            />{' '}
            Required
          </label>
          <button type="button" disabled={qs.length < 2} onClick={() => setQs(qs.filter((_, n) => n !== i))}>
            Remove question
          </button>
        </fieldset>
      ))}
      <div className="actions">
        <button type="button" onClick={() => setQs([...qs, empty()])}>
          Add question
        </button>
        <button disabled={busy}>Publish template</button>
      </div>
      <Alert>{err}</Alert>
      <Feedback>{status}</Feedback>
    </form>
  );
}
type Signature = { name: string; strokes: { x: number; y: number }[][] };
function Sign({ s, change }: { s: Signature; change: (v: Signature) => void }) {
  const pointer = useRef<number | null>(null),
    point = (e: PointerEvent<SVGSVGElement>) => {
      const r = e.currentTarget.getBoundingClientRect(),
        clamp = (n: number) => Math.max(0, Math.min(1, n));
      return { x: clamp((e.clientX - r.x) / r.width), y: clamp((e.clientY - r.y) / r.height) };
    };
  return (
    <div className="fr-sign">
      <label>
        Signer name
        <input value={s.name} onChange={(e) => change({ ...s, name: e.target.value })} />
      </label>
      <svg
        viewBox="0 0 480 100"
        preserveAspectRatio="none"
        aria-label="Draw signature"
        onPointerDown={(e) => {
          if (pointer.current != null) return;
          const p = point(e);
          e.currentTarget.setPointerCapture(e.pointerId);
          pointer.current = e.pointerId;
          change({ ...s, strokes: [...s.strokes, [p, p]] });
        }}
        onPointerMove={(e) => {
          if (pointer.current !== e.pointerId) return;
          const p = point(e),
            strokes = s.strokes.slice(),
            last = strokes.at(-1);
          if (!last) return;
          strokes[strokes.length - 1] = [...last, p];
          change({ ...s, strokes });
        }}
        onPointerUp={() => {
          pointer.current = null;
        }}
        onPointerCancel={() => {
          pointer.current = null;
        }}
      >
        {s.strokes.map((l, i) => (
          <polyline
            key={i}
            stroke="#1c392d"
            strokeWidth="2"
            fill="none"
            points={l.map((p) => [p.x * 480, p.y * 100].join(',')).join(' ')}
          />
        ))}
      </svg>
      <button type="button" onClick={() => change({ name: s.name, strokes: [] })}>
        Clear drawing
      </button>
    </div>
  );
}
function Answers({ c, parent, refresh }: { c: Check; parent: Parent; refresh: () => void }) {
  const [changed, setChanged] = useState<Record<string, unknown>>({}),
    [err, setErr] = useState(''),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState('');
  const write = (q: string, v: unknown) => setChanged((old) => ({ ...old, [q]: v }));
  async function save(e: FormEvent) {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const answers = Object.entries(changed).map(([questionId, v]) => {
        const q = c.questions.find((q) => q.id === questionId)!;
        const field = {
          number: 'number',
          text: 'text',
          date: 'date',
          checkbox: 'checked',
          single_select: 'choice',
          multi_select: 'choices',
          photo: 'photoIds',
          signature: 'signature'
        }[q.kind];
        return v === null || v === '' ? { questionId, clear: true } : { questionId, [field]: v };
      });
      await graph('mutation($i:WorkChecklistSave!){saveChecklistAnswers(input:$i){id revision}}', {
        i: { commandId: command(), instanceId: c.id, expectedRevision: c.revision, answers }
      });
      setChanged({});
      setStatus('Responses saved.');
      refresh();
    } catch (x) {
      setErr(message(x));
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="fr-panel">
      <h3>{c.name}</h3>
      <p>
        {c.missing.length
          ? c.missing.length + ' required responses remaining'
          : 'All required responses complete'}{' '}
        · Revision {c.revision}
      </p>
      <form onSubmit={save} className="form">
        {c.questions.map((q, i) => {
          const v = Object.hasOwn(changed, q.id)
            ? changed[q.id]
            : q.valueJson === null
              ? null
              : JSON.parse(q.valueJson);
          return (
            <div key={q.id}>
              {(!i || c.questions[i - 1].section !== q.section) && <h4>{q.section}</h4>}
              <div className="fr-label">
                {q.prompt}
                {q.required ? ' *' : ''}
              </div>
              {q.kind === 'signature' ? (
                <Sign s={(v as Signature) ?? { name: '', strokes: [] }} change={(v) => write(q.id, v)} />
              ) : q.kind === 'photo' ? (
                <>
                  <input
                    aria-label={q.prompt}
                    type="file"
                    accept=".jpg,.jpeg,.png,.heic,.heif"
                    multiple
                    disabled={busy}
                    onChange={async (e) => {
                      const pics = Array.from(e.target.files ?? []);
                      setBusy(true);
                      try {
                        const ids: string[] = [...((v as string[]) ?? [])];
                        for (const f of pics) ids.push((await upload(parent, 'checklist', f)).id);
                        write(q.id, ids);
                      } catch (x) {
                        setErr(message(x));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  />
                  <small>{((v as string[]) ?? []).length} photos</small>
                  {q.assets.map((a) => (
                    <PhotoMarkup key={a.id} purpose="checklist" asset={a} parent={parent} />
                  ))}
                </>
              ) : q.kind === 'checkbox' ? (
                <select
                  aria-label={q.prompt}
                  value={v == null ? '' : String(v)}
                  onChange={(e) => write(q.id, e.target.value === '' ? null : e.target.value === 'true')}
                >
                  <option value="">Choose response</option>
                  <option value="true">Yes</option>
                  <option value="false">No</option>
                </select>
              ) : q.kind === 'single_select' || q.kind === 'multi_select' ? (
                <select
                  aria-label={q.prompt}
                  multiple={q.kind === 'multi_select'}
                  value={(v as string | string[]) ?? (q.kind === 'multi_select' ? [] : '')}
                  onChange={(e) =>
                    write(
                      q.id,
                      q.kind === 'multi_select'
                        ? Array.from(e.target.selectedOptions, (x) => x.value)
                        : e.target.value
                    )
                  }
                >
                  {q.kind === 'single_select' && <option value="">Choose response</option>}
                  {q.options.map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              ) : (
                <input
                  aria-label={q.prompt}
                  type={q.kind === 'date' ? 'date' : q.kind === 'number' ? 'number' : 'text'}
                  step={q.kind === 'number' ? 'any' : undefined}
                  value={(v as string | number) ?? ''}
                  onChange={(e) =>
                    write(
                      q.id,
                      q.kind === 'number' && e.target.value ? Number(e.target.value) : e.target.value
                    )
                  }
                />
              )}
              {v != null && (
                <button type="button" onClick={() => write(q.id, null)}>
                  Clear response
                </button>
              )}
            </div>
          );
        })}
        <button disabled={busy || Object.keys(changed).length === 0}>Save responses</button>
      </form>
      {c.savedAt && (
        <div className="actions">
          <a href={'/api/field-records/checklists/' + c.id + '/pdf'} download>
            Download PDF
          </a>
          <Share parent={parent} kind="checklist" documentId={c.id} />
        </div>
      )}
      <Alert>{err}</Alert>
      <Feedback>{status}</Feedback>
    </article>
  );
}
export function Checklists({ parent }: { parent: Parent }) {
  const [checks, setChecks] = useState<Check[]>([]),
    [catalog, setCatalog] = useState<{ id: string; name: string }[]>([]),
    [pick, setPick] = useState(''),
    [err, setErr] = useState(''),
    [status, setStatus] = useState(''),
    [epoch, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    graph<{ fieldChecklists: Check[] }>(
      'query($p:WorkParent!){fieldChecklists(parent:$p){' + checklistFields + '}}',
      { p: { id: parent.id, kind: parent.kind } }
    )
      .then((r) => live && setChecks(r.fieldChecklists))
      .catch((e) => live && setErr(message(e)));
    graph<{ assignableFieldChecklists: { id: string; name: string }[] }>(
      'query($p:WorkParent!){assignableFieldChecklists(parent:$p){id name}}',
      { p: { kind: parent.kind, id: parent.id } }
    )
      .then((r) => live && setCatalog(r.assignableFieldChecklists))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [parent.id, parent.kind, epoch]);
  async function assign() {
    try {
      const r = await graph<{ assignChecklist: { added: number } }>(
        'mutation($i:WorkAssignInput!){assignChecklist(input:$i){added}}',
        { i: { commandId: command(), parent: { id: parent.id, kind: parent.kind }, templateId: pick } }
      );
      setStatus(r.assignChecklist.added + ' scheduled record(s) updated.');
      refresh((v) => v + 1);
    } catch (e) {
      setErr(message(e));
    }
  }
  return (
    <section className="fr-stack">
      <h2>Work checklists</h2>
      {catalog.length > 0 && (
        <div className="fr-tools">
          <label>
            Assign template
            <select value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">Choose a template</option>
              {catalog.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <button disabled={!pick} onClick={assign}>
            Assign to {parent.kind}
          </button>
        </div>
      )}
      {!checks.length && (
        <p>
          {parent.kind === 'job'
            ? 'Responses are saved on individual visits.'
            : 'No checklist on this appointment.'}
        </p>
      )}
      {checks.map((c) => (
        <Answers
          key={c.id}
          c={c}
          parent={{ id: parent.id, kind: parent.kind }}
          refresh={() => refresh((v) => v + 1)}
        />
      ))}
      <Alert>{err}</Alert>
      <Feedback>{status}</Feedback>
    </section>
  );
}
