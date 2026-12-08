'use client';
import { useRef, useState } from 'react';
import { today } from '../../../packages/i18n/src/local-day';
import type { HubForm, Overview, Question } from './model';
import { errorText, hubApi, stamp } from './model';
type Slot = { startsAt: string; endsAt: string };
function QuestionControl({ q }: { q: Question }) {
  const common = { name: q.id, required: q.required };
  if (q.kind === 'images')
    return (
      <label>
        {q.label}
        <input {...common} type="file" accept="image/jpeg,image/png,image/heic,image/heif" multiple />
      </label>
    );
  if (q.kind === 'single' || q.kind === 'boolean')
    return (
      <label>
        {q.label}
        <select {...common} defaultValue="">
          <option value="">Choose an answer</option>
          {(q.kind === 'boolean' ? ['Yes', 'No'] : (q.choices ?? [])).map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </label>
    );
  if (q.kind === 'multiple')
    return (
      <fieldset>
        <legend>{q.label}</legend>
        {q.choices?.map((x) => (
          <label className="choice" key={x}>
            <input type="checkbox" name={q.id} value={x} />
            {x}
          </label>
        ))}
      </fieldset>
    );
  if (q.kind === 'area')
    return (
      <fieldset>
        <legend>{q.label}</legend>
        <div className="pair">
          <label>
            Area
            <input {...common} type="number" min="0" step="any" />
          </label>
          <label>
            Unit
            <select name={q.id + '-unit'}>
              <option value="sqft">Square feet</option>
              <option value="sqm">Square metres</option>
              <option value="acre">Acres</option>
              <option value="hectare">Hectares</option>
            </select>
          </label>
        </div>
      </fieldset>
    );
  return (
    <label>
      {q.label}
      <input
        {...common}
        type={q.kind === 'number' ? 'number' : q.kind === 'date' ? 'date' : 'text'}
        step={q.kind === 'number' ? 'any' : undefined}
      />
    </label>
  );
}
async function imagePayload(file: File) {
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(Error('Unable to read the selected photo.'));
    r.readAsDataURL(file);
  });
}
type Benefit={id:string;name:string};
function RequestDraft({ hub, form, done, benefit }: { benefit?:Benefit;hub: Overview; form: HubForm; done: () => Promise<void> }) {
  const [property, setProperty] = useState(hub.properties[0]?.id ?? '');
  const [services, setServices] = useState<Record<string, number>>(() => benefit && form.services.some(s=>s.id===benefit.id) ? {[benefit.id]:1} : {});
  const [date, setDate] = useState(() => today(form.timezone ?? 'UTC'));
  const pages = form.pages.filter((page) => page.questions.length > 0);
  const [step, setStep] = useState(0);
  const currentPage = useRef<HTMLFieldSetElement | null>(null);
  const finalStep = step >= pages.length - 1;
  const [slots, setSlots] = useState<Slot[]>([]),
    [slot, setSlot] = useState('');
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  const key = useRef<string | null>(null);
  const chosen = Object.entries(services)
    .filter(([, quantity]) => quantity > 0)
    .map(([serviceId, quantity]) => ({ serviceId, quantity }));
  const booked = form.bookingType !== 'request';
  function clearSlots() {
    setSlots([]);
    setSlot('');
    setMessage('');
  }
  async function find() {
    setBusy(true);
    clearSlots();
    try {
      const data = await hubApi<{ slots: Slot[] }>('slots', {
        propertyId: property,
        formId: form.id,
        services: chosen,
        fromDay: date,
        days: 7
      });
      setSlots(data.slots);
      if (!data.slots.length)
        setMessage('No appointments are available in these seven days. Choose another start date.');
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function advance() {
    const page = currentPage.current;
    if (!page) return;
    for (const input of page.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select')) {
      if (!input.reportValidity()) return;
    }
    const values = new FormData(page.form!);
    const missing = pages[step].questions.find(
      (q) => q.kind === 'multiple' && q.required && !values.getAll(q.id).length
    );
    if (missing) {
      setMessage('Choose an answer for ' + missing.label + '.');
      return;
    }
    setMessage('');
    setStep(step + 1);
  }
  async function send(ev: React.FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    if (!finalStep) {
      advance();
      return;
    }
    if (!ev.currentTarget.reportValidity()) return;
    const data = new FormData(ev.currentTarget);
    setBusy(true);
    setMessage('');
    try {
      const answers: Record<string, unknown> = {},
        photos: { name: string; questionId: string; mimeType: string; base64: string }[] = [];
      for (const page of form.pages)
        for (const q of page.questions) {
          const value = data.get(q.id);
          if (q.kind === 'images') {
            for (const file of data.getAll(q.id)) {
              if (!(file instanceof File) || !file.size) continue;
              if (file.size > 10_000_000 || photos.length >= 10)
                throw Error('Choose up to ten photos of 10 MB each.');
              photos.push({
                name: file.name,
                questionId: q.id,
                mimeType: file.type,
                base64: await imagePayload(file)
              });
            }
          } else if (q.kind === 'multiple') {
            const selected = data.getAll(q.id);
            if (q.required && !selected.length) throw Error('Choose an answer for ' + q.label + '.');
            answers[q.id] = selected;
          } else if (value !== null && value !== '') {
            answers[q.id] =
              q.kind === 'number'
                ? Number(value)
                : q.kind === 'area'
                  ? { value: Number(value), unit: data.get(q.id + '-unit') }
                  : q.kind === 'boolean'
                    ? value === 'Yes'
                    : value;
          }
        }
      const selected = slots.find((s) => s.startsAt === slot);
      if (booked && !selected) throw Error('Choose an available appointment.');
      key.current ??= crypto.randomUUID();
      await hubApi('submit', {
        submissionKey: key.current,
        version: form.version,
        formId: form.id,
        propertyId: property,
        summary: data.get('summary'),
        answers,
        photos,
        services: chosen,
        ...(selected ? { booking: { startsAt: selected.startsAt } } : {})
      });
      await done();
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (!hub.properties.length)
    return <p>Contact your service team to add a service address before requesting work.</p>;
  return (
    <form className="draft" onSubmit={send} noValidate>
      <label>
        Service address
        <select
          value={property}
          onChange={(e) => {
            setProperty(e.target.value);
            clearSlots();
          }}
        >
          {hub.properties.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label} · {p.address}
            </option>
          ))}
        </select>
      </label>
      {!!form.services.length && (
        <fieldset>
          <legend>Services</legend>
          {form.services.map((s) => (
            <div className="service-choice" key={s.id}>
              <label className="choice">
                <input
                  type="checkbox"
                  checked={!!services[s.id]}
                  onChange={(e) => {
                    setServices({ ...services, [s.id]: e.target.checked ? 1 : 0 });
                    clearSlots();
                  }}
                />
                {s.name} · {s.durationMinutes} min
              </label>
              {s.quantityAllowed && !!services[s.id] && (
                <label>
                  Quantity
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={services[s.id]}
                    onChange={(e) => {
                      setServices({ ...services, [s.id]: Number(e.target.value) });
                      clearSlots();
                    }}
                  />
                </label>
              )}
            </div>
          ))}
        </fieldset>
      )}
      {pages.map((p, index) => (
        <fieldset key={index} hidden={step !== index} ref={step === index ? currentPage : undefined}>
          <legend>{p.heading}</legend>
          {p.questions.map((q) => (
            <QuestionControl key={q.id} q={q} />
          ))}
        </fieldset>
      ))}
      {pages.length > 1 && (
        <div className="form-pages">
          <span>
            Page {step + 1} of {pages.length}
          </span>
          {step > 0 && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setStep(step - 1);
                setMessage('');
              }}
            >
              Previous page
            </button>
          )}
          {!finalStep && (
            <button type="button" className="secondary" onClick={advance}>
              Next page
            </button>
          )}
        </div>
      )}
      <div className="request-final" hidden={!finalStep}>
        <label>
          What work do you need?
          <textarea name="summary" defaultValue={benefit ? 'Membership visit: '+benefit.name : ''} required rows={3} maxLength={5000} />
        </label>
        {booked && (
          <fieldset>
            <legend>Choose an appointment</legend>
            <div className="pair">
              <label>
                Week starting
                <input
                  type="date"
                  required
                  value={date}
                  onChange={(e) => {
                    setDate(e.target.value);
                    clearSlots();
                  }}
                />
              </label>
              <button type="button" className="secondary" disabled={busy} onClick={find}>
                Find times
              </button>
            </div>
            {!!slots.length && (
              <label>
                Available times
                <select required value={slot} onChange={(e) => setSlot(e.target.value)}>
                  <option value="">Select a time</option>
                  {slots.map((s) => (
                    <option key={s.startsAt} value={s.startsAt}>
                      {stamp(s.startsAt, form.timezone, { dateStyle: 'medium', timeStyle: 'short' })}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </fieldset>
        )}
      </div>
      {message && (
        <p role="alert" className="feedback">
          {message}
        </p>
      )}
      {finalStep && (
        <button className="primary" disabled={busy}>
          {busy ? 'Working…' : 'Send request'}
        </button>
      )}
    </form>
  );
}
export default function RequestForm({ hub, done, benefit }: { benefit?:Benefit;hub: Overview; done: () => Promise<void> }) {
  const [id, setId] = useState(hub.forms.find(f=>f.services.some(s=>s.id===benefit?.id))?.id ?? hub.forms[0]?.id ?? '');
  const form = hub.forms.find((f) => f.id === id);
  if (!form) return <p>Online requests are currently closed. Contact your service team to schedule work.</p>;
  return (
    <>
      {hub.forms.length > 1 && (
        <label>
          Request type
          <select value={id} onChange={(e) => setId(e.target.value)}>
            {hub.forms.map((f) => (
              <option value={f.id} key={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <RequestDraft benefit={benefit} key={id} form={form} hub={hub} done={done} />
    </>
  );
}
