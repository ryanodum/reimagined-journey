'use client';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Script from 'next/script';
import { brandColor } from './brand-color';
import type { CSSProperties, FormEvent } from 'react';
import { loadProgress, restorePhotos, saveProgress, storePhotos, type BookingProgress} from './booking-progress';
import { AddressFields } from './address-fields';
import { AppointmentFields } from './appointment-fields';
import { QuestionField } from './question-fields';
import { encodeFile, publicCommand, PublicCommandError, today, formatMoney, timezoneLabel } from './model';
import type { Address, Answer, PublishedForm, Receipt, Slot } from './model';

type Turnstile = {
  render(element:HTMLElement, options:{sitekey:string;callback:(token:string)=>void;'expired-callback':()=>void;'error-callback':()=>void}):string;
  remove(id:string):void;
};
function BookingChallenge({sitekey,onToken}:{sitekey:string;onToken:(v:string)=>void}) {
  const element=useRef<HTMLDivElement>(null);
  const [ready,setReady]=useState(false),[failed,setFailed]=useState(false);
  useEffect(()=>{
    const widget=(window as Window & {turnstile?:Turnstile}).turnstile;
    if (!ready || !widget || !element.current) return;
    const id=widget.render(element.current,{sitekey,callback:onToken,'expired-callback':()=>onToken(''),
      'error-callback':()=>{onToken('');setFailed(true);}});
    return ()=>{widget.remove(id);onToken('');};
  },[ready,sitekey,onToken]);
  return <><Script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
    onReady={()=>setReady(true)} onError={()=>setFailed(true)}/><div ref={element}/>
    {failed && <p role="alert">Verification could not load. Refresh the page to try again.</p>}</>;
}
const blank: Address = {
  line: '',
  city: '',
  region: '',
  postalCode: '',
  country: 'US',
  latitude: '',
  longitude: ''
};
type Stage = 'service' | 'property' | 'questions' | 'appointment' | 'review';
interface Step {
  kind: Stage;
  label: string;
  page?: PublishedForm['pages'][number];
}
export function BookingForm({
  token,
  definition: form,
  utm,
  referralCode, embedded=false, submitRequest
}: {
  token: string;
  definition: PublishedForm;
  utm: Record<string, string>;
  referralCode?: string;
  embedded?:boolean;
  submitRequest?: (data:unknown)=>Promise<Receipt>;
}) {
  const [page, setPage] = useState(0),
    [name, setName] = useState(''),
    [email, setEmail] = useState(''),
    [phone, setPhone] = useState(''),
    [summary, setSummary] = useState('');
  const [address, setAddress] = useState<Address>({...blank,country:form.country ?? blank.country}),
    [selected, setSelected] = useState<Record<string, number>>({}),
    [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [photos, setPhotos] = useState<Record<string, File[]>>({}),
    [slot, setSlot] = useState<Slot | null>(null),
    [refresh, setRefresh] = useState(0);
  const [receipt, setReceipt] = useState<Receipt | null>(null),
    [busy, setBusy] = useState(false),
    [resolvingAddress, setResolvingAddress] = useState(false),
    [error, setError] = useState('');
  const [mapFallback,setMapFallback]=useState<{center?:{latitude:number;longitude:number}}|null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const receiptNotice = useRef<HTMLParagraphElement>(null);
  const errorSummary = useRef<HTMLParagraphElement>(null);
  const errorId = useId();
  const focusNextHeading = useRef(false);
  useEffect(() => {
    if (error) errorSummary.current?.focus();
  }, [error]);
  useEffect(() => {
    if (focusNextHeading.current) {
      focusNextHeading.current = false;
      (receipt ? receiptNotice.current : heading.current)?.focus();
    }
  }, [page, receipt]);

  const [day, setDay] = useState(() => today(form.timezone));
  const attempt = useRef({ fingerprint: '', key: '' });
  const choices = useMemo(
    () =>
      form.services
        .filter((s) => selected[s.id] > 0)
        .map((s) => ({ serviceId: s.id, quantity: selected[s.id] })),
    [form.services, selected]
  );
  const steps: Step[] = [
    ...(form.services.length ? [{ kind: 'service' as const, label: 'Service' }] : []),
    { kind: 'property', label: 'Property' },
    ...form.pages
      .filter((p) => p.questions.length)
      .map((p) => ({ kind: 'questions' as const, label: p.heading, page: p })),
    ...(form.bookingType === 'request'
      ? [{ kind: 'review' as const, label: 'Review' }]
      : [{ kind: 'appointment' as const, label: 'Appointment' }])
  ];
  const storageKey = submitRequest ? '' : 'fieldwork.booking.' + token + '.' +
    JSON.stringify([referralCode ?? '', ...Object.entries(utm).sort()]);
  const [ready, setReady] = useState(false);
  const photoKey = useRef<string | undefined>(undefined);
  const [receiptContext, setReceiptContext] = useState<{booked: boolean; timezone: string} | null>(null);
  useEffect(() => {
    let active = true;
    const saved = storageKey ? loadProgress(storageKey) : null;
    async function restore() {
      if (saved && (saved.receipt || saved.version === form.version)) {
        setName(saved.name); setEmail(saved.email); setPhone(saved.phone); setSummary(saved.summary);
        setAddress(saved.address); setAnswers(saved.answers); setSelected(saved.selected);
        setDay(saved.day); setSlot(saved.slot); setReceipt(saved.receipt);
        if (saved.receipt) setReceiptContext({booked:saved.booked,timezone:saved.timezone});
        let step = Math.max(0, Math.min(saved.page, steps.length-1));
        attempt.current = saved.attempt;
        photoKey.current = saved.photoKey;
        if (saved.photoPages.length) {
          let files: Record<string,File[]> = {};
          if (saved.photoKey) try { files = await restorePhotos(saved.photoKey); } catch {}
          if (!active) return;
          setPhotos(files);
          const missing = steps.findIndex(s => s.page?.questions.some(q => saved.photoPages.includes(q.id) && !files[q.id]?.length));
          if (missing >= 0) {
            step = missing;
            setError('Your other answers have been restored. Reattach the photos for this question to continue.');
          }
        }
        setPage(step);
      }
      if (active) setReady(true);
    }
    void restore();
    return () => { active = false; };
  }, [storageKey, form.version]);
  const stage = steps[page];
  const selectedNames = choices
    .map(
      (c) =>
        form.services.find((s) => s.id === c.serviceId)!.name + (c.quantity > 1 ? ' × ' + c.quantity : '')
    )
    .join(', ');
  const final = page === steps.length - 1;
  const sitekey=process.env.NEXT_PUBLIC_FSM_TURNSTILE_SITE_KEY;
  const challengeNeeded=Boolean(sitekey && (final || (stage.kind==='property' && (!address.latitude || !address.longitude))));
  const [captcha,setCaptcha]=useState(''),[challengeVersion,setChallengeVersion]=useState(0);
  function verification() {
    if (!sitekey) return {};
    if (!captcha) throw Error('Complete the verification to continue.');
    setCaptcha('');setChallengeVersion(v=>v+1);
    return {turnstileToken:captcha};
  }
  const serviceRequired = form.bookingType === 'service';
  const booked = receiptContext?.booked ?? (form.bookingType === 'service' || (form.bookingType === 'assessment' && !form.approvalRequired));
  const receiptZone = receiptContext?.timezone ?? form.timezone;
  function progress(): BookingProgress {
    return {version:form.version,page,name,email,phone,summary,address,selected,answers,day,slot,attempt:attempt.current,
      photoPages:Object.keys(photos).filter(id => photos[id].length),photoKey:photoKey.current,receipt,booked,timezone:receiptZone};
  }
  useEffect(() => {
    if (!ready || !storageKey || receipt) return;
    saveProgress(storageKey, progress());
  }, [ready,storageKey,receipt,page,name,email,phone,summary,address,selected,answers,day,slot,photos]);

  function move(next: number) {
    setError('');
    focusNextHeading.current = true;
    setPage(next);
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || resolvingAddress) return;
    setError('');
    if (stage.kind === 'service' && serviceRequired && !choices.length) {
      setError('Select a service to continue.');
      errorSummary.current?.focus();
      return;
    }
    if (
      stage.kind === 'property' &&
      (!address.line.trim() || !address.city.trim())
    ) {
      setError('Choose a service address and confirm its location.');
      return;
    }
    if (stage.kind === 'questions') {
      for (const q of stage.page!.questions) {
        const a = answers[q.id];
        if (
          q.required &&
          (q.kind === 'images'
            ? !photos[q.id]?.length
            : a === undefined || a === '' || (Array.isArray(a) && !a.length))
        ) {
          setError('Please answer “' + q.label + '” to continue.');
          return;
        }
      }
    }
    if (stage.kind === 'property') {
      setBusy(true);
      try {
        let point={latitude:Number(address.latitude),longitude:Number(address.longitude)};
        if (!address.latitude || !address.longitude) {
          const {line,city,region,postalCode,country}=address;
          const resolved=await publicCommand<{point:typeof point}>(token,'addresses/geocode',{line,city,region,postalCode,country,...verification()});
          point=resolved.point;
          setAddress({...address,latitude:String(point.latitude),longitude:String(point.longitude)});
        }
        const result=await publicCommand<{eligible:boolean}>(token,'eligibility',{...point,postalCode:address.postalCode});
        if (!result.eligible) {
          setError(
            'This address is outside our service area. Check the service address or adjust the location pin.'
          );
          return;
        }
      } catch (e) {
        if(e instanceof PublicCommandError && e.code==='ADDRESS_UNRESOLVED') setMapFallback({center:e.mapCenter});
        setError(e instanceof Error ? e.message : 'Could not check the service area.');
        return;
      } finally {
        setBusy(false);
      }
    }
    if (!final) {
      move(page + 1);
      return;
    }
    if (
      stage.kind === 'appointment' &&
      (!slot ||
        today(form.timezone, new Date(slot.startsAt)) !== day ||
        new FormData(e.currentTarget).get('appointmentDate') !== day)
    ) {
      setError('Choose an available appointment time.');
      return;
    }
    setBusy(true);
    try {
      const payload = {
        version: form.version,
        name: name.trim(),
        email: email.trim(),
        ...(phone.trim() ? { phone: phone.trim() } : {}),
        summary: summary.trim() || selectedNames || form.name,
        address: { ...address, latitude: Number(address.latitude), longitude: Number(address.longitude) },
        answers,
        services: choices,
        utm,
        ...(referralCode ? { referralCode } : {}),
        ...(slot ? { booking: { startsAt: slot.startsAt } } : {})
      };
      if (submitRequest) {
        const metadata=Object.entries(photos).flatMap(([questionId,files])=>files.map(f=>({questionId,name:f.name,mimeType:f.type,base64:''})));
        const overhead=new TextEncoder().encode(JSON.stringify({...payload,photos:metadata,submissionKey:crypto.randomUUID()})).length;
        const encoded=Object.values(photos).flat().reduce((bytes,f)=>bytes+4*Math.ceil(f.size/3),overhead);
        if (encoded>16*1024*1024) throw Error('The combined answers and photos exceed the 16 MB chat request limit.');
      }
      const images = await Promise.all(
        Object.entries(photos).flatMap(([questionId, files]) =>
          files.map(async (file) => ({
            questionId,
            name: file.name,
            mimeType: file.type,
            base64: await encodeFile(file)
          }))
        )
      );
      const data = { ...payload, photos: images };
      // Preserve the command identity across a lost reply. Editing any input starts a new submission.
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(data)));
      const fingerprint = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
      if (attempt.current.fingerprint !== fingerprint)
        attempt.current = { fingerprint, key: crypto.randomUUID() };
      if (storageKey) saveProgress(storageKey, progress());
      const submission={...data,submissionKey:attempt.current.key,...verification()};
      const saved=submitRequest?await submitRequest(submission):await publicCommand<Receipt>(token,'requests',submission);
      if (storageKey) {
        saveProgress(storageKey, {...progress(),receipt:saved,name:'',email:'',phone:'',answers:{},summary:'',photoPages:[],photoKey:undefined,
          attempt:{fingerprint:'',key:''}});
      }
      focusNextHeading.current = true;
      setReceipt(saved);
      if(saved.receiptToken){
        const detail={type:'fieldwork-booking-receipt',formToken:token,requestId:saved.requestId,receiptToken:saved.receiptToken};
        if(window.parent!==window)window.parent.postMessage(detail,window.location.origin);
        else window.dispatchEvent(new CustomEvent('fieldwork-booking-receipt',{detail}));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send this request. Please try again.');
      if (e instanceof PublicCommandError && e.code === 'NO_AVAILABILITY') {
        setSlot(null);
        setRefresh((r) => r + 1);
      }
    } finally {
      setBusy(false);
    }
  }
  function choosePhotos(question: string, files: File[]) {
    if (
      files.some(
        (f) =>
          !['image/png', 'image/jpeg', 'image/heic', 'image/heif'].includes(f.type) ||
          f.size === 0 ||
          f.size > 10_000_000
      )
    ) {
      setError('Use JPG, PNG or HEIC photos up to 10 MB each.');
      return false;
    }
    if (
      Object.entries(photos)
        .filter(([key]) => key !== question)
        .reduce((n, [, f]) => n + f.length, files.length) > 10
    ) {
      setError('A request can include up to 10 photos.');
      return false;
    }
    setError('');
    const next = { ...photos, [question]: files };
    if (submitRequest && Object.values(next).flat().reduce((bytes,file)=>bytes+4*Math.ceil(file.size/3),0)>=16*1024*1024) {
      setError('The combined photos exceed the 16 MB chat request limit. Choose smaller photos.');
      return false;
    }
    if (storageKey) {
      // Duplicating a tab copies sessionStorage, so previous snapshots can still
      // belong to another active draft. Retire those only through expiration.
      photoKey.current = Object.values(next).some(list => list.length) ? crypto.randomUUID() : undefined;
      if (photoKey.current) void storePhotos(photoKey.current, next).catch(() => {});
    }
    setPhotos(next);
    return true;
  }
  const title = receipt
    ? booked
      ? 'Appointment booked'
      : 'Request received'
    : stage.kind === 'service'
      ? 'Choose your service'
      : stage.kind === 'property'
        ? 'Your property and contact details'
        : stage.kind === 'questions'
          ? stage.label
          : stage.kind === 'appointment'
            ? 'Choose an appointment'
            : 'Review your request';
  const Content = submitRequest ? 'section' : 'main';
  const business = form.businessName || form.name;
  const start = receipt?.booking?.startsAt ?? slot?.startsAt;
  const appointment =
    start &&
    new Intl.DateTimeFormat('en-US', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: receiptZone
    }).format(new Date(start));
  const receiptLines = receipt?.services ?? [];
  const estimate = new Map<string,bigint>();
  const selectedLines=form.services.filter(s=>selected[s.id]>0).map(s=>({...s,quantity:selected[s.id]}));
  for (const line of receipt ? receiptLines : selectedLines) {
    estimate.set(line.currency,(estimate.get(line.currency) ?? 0n)+BigInt(line.unitPriceMinor)*BigInt(line.quantity));
  }
  const estimatedTotal = [...estimate].map(([currency,total])=>formatMoney(total.toString(),currency)).join(' + ');
  const duration = receipt?.booking?.startsAt && receipt.booking.endsAt
    ? Math.round((Date.parse(receipt.booking.endsAt)-Date.parse(receipt.booking.startsAt))/60000)
    : receiptLines.reduce((minutes,line)=>minutes+line.unitDurationMinutes*line.quantity,0);

  if (serviceRequired && !form.services.length && !receipt) return (
    <Content className="unavailable">
      <h1>Online booking is currently unavailable</h1>
      <p>{business} has no services available on this form. Contact the business to arrange service.</p>
    </Content>
  );
  return (
    <div
      className="site"
      style={brandColor(form.accentColor) as CSSProperties}
    >
      {!embedded && !submitRequest && <header className="mast">
        <div className="brand">
          {form.logoAssetId ? (
            <img className="brand-logo" alt="" src={'/api/book/' + encodeURIComponent(token) + '/logo'} />
          ) : (
            <span className="mark" aria-hidden="true">
              {business.slice(0, 1).toUpperCase()}
            </span>
          )}
          <span>{business}</span>
        </div>
        <span className="mast-label">Online booking</span>
      </header>}
      <div className="workspace">
        <aside className="side">
          <h2>{form.name}</h2>
          <p className="compact-progress">
            {receipt ? 'Complete' : `Step ${page + 1} of ${steps.length} · ${stage.label}`}
          </p>
          <ol aria-label="Booking progress">
            {steps.map((s, i) => (
              <li
                key={i}
                className={receipt || i < page ? 'complete' : i === page ? 'active' : ''}
                aria-current={!receipt && i === page ? 'step' : undefined}
              >
                <span className="dot" aria-hidden="true">
                  {receipt || i < page ? '✓' : i + 1}
                </span>
                {s.label}
              </li>
            ))}
          </ol>
        </aside>
        <Content className="content">
          <h1 className="fw-title" ref={heading} tabIndex={-1}>
            {title}
          </h1>
          {receipt ? (
            <>
              <p className="intro" role="status" tabIndex={-1} ref={receiptNotice}>
                {booked
                  ? 'Your appointment has been scheduled.'
                  : form.bookingType !== 'request' && form.approvalRequired
                    ? 'The team will review your requested appointment.'
                    : 'The team will review your service request.'}
              </p>
              <dl className="review">
                <dt>Service address</dt>
                <dd>
                  {address.line}, {address.city}
                </dd>
                {appointment && (
                  <>
                    <dt>{booked ? 'Appointment' : 'Requested time'}</dt>
                    <dd>
                      {appointment} ({timezoneLabel(receiptZone)})
                    </dd>
                  </>
                )}
                {receiptLines.length > 0 && <>
                  <dt>Selected services</dt>
                  <dd><ul aria-label="Selected services">{receiptLines.map((line,i) => <li key={i}>
                    {line.name} × {line.quantity} · {formatMoney((BigInt(line.unitPriceMinor)*BigInt(line.quantity)).toString(),line.currency)}
                  </li>)}</ul></dd>
                  <dt>Estimated service total</dt>
                  <dd>{estimatedTotal}</dd>
                </>}
                {duration > 0 && <><dt>{appointment ? 'Appointment duration' : 'Estimated service duration'}</dt><dd>{duration} minutes</dd></>}
                <dt>Confirmation reference</dt>
                <dd>REQ-{receipt.requestId.replaceAll('-','').slice(0,10).toUpperCase()}</dd>
                {form.contact && <><dt>Contact {business}</dt><dd>{form.contact}</dd></>}
              </dl>
              {storageKey && <button type="button" className="link" onClick={() => {
                try { sessionStorage.removeItem(storageKey); } catch {}
                window.location.reload();
              }}>{booked ? 'Book another service' : 'Start another request'}</button>}
            </>
          ) : (
            <form onSubmit={submit}>
              {error && <p className="error" role="alert" id={errorId} tabIndex={-1} ref={errorSummary}>{error}</p>}
              {stage.kind === 'service' && (
                <>
                  <p className="intro">
                    Select{' '}
                    {serviceRequired
                      ? 'the services you would like to book.'
                      : 'any services you are interested in.'}
                  </p>
                  <div className="service-list" role="group" aria-label="Available services" aria-describedby={error ? errorId : undefined}>
                    {form.services.map((s) => (
                      <div key={s.id} className={'service' + (selected[s.id] ? ' chosen' : '')}>
                        <label className="service-select">
                          <input
                            type="checkbox"
                            checked={!!selected[s.id]}
                            aria-describedby={error ? errorId : undefined}
                            onChange={(e) => {
                              if (e.target.checked) setError('');
                              setSelected({ ...selected, [s.id]: e.target.checked ? 1 : 0 });
                              setSlot(null);
                            }}
                          />
                          <span>
                            <strong>{s.name}</strong>
                            {s.description && <small>{s.description}</small>}
                            <small className="service-price">
                              {BigInt(s.unitPriceMinor)===0n ? 'Free estimate' : formatMoney(s.unitPriceMinor, s.currency)}
                            </small>
                          </span>
                          <span className="duration">
                            <small>Duration</small>
                            {s.durationMinutes} min
                          </span>
                        </label>
                        {selected[s.id] > 0 && s.quantityAllowed && (
                          <label className="qty">
                            Quantity
                            <input
                              type="number"
                              min="1"
                              max={Math.floor(720 / s.durationMinutes)}
                              value={selected[s.id]}
                              onChange={(e) => {
                                setSelected({ ...selected, [s.id]: Math.max(1, Number(e.target.value)) });
                                setSlot(null);
                              }}
                            />
                          </label>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
              {stage.kind === 'property' && (
                <>
                  <p className="intro">Where will the work take place, and how can we reach you?</p>
                  <AddressFields
                    token={token}
                    address={address}
                    fallback={mapFallback}
                    selecting={resolvingAddress}
                    checkingArea={busy}
                    setSelecting={setResolvingAddress}
                    onChange={(a) => {
                      setMapFallback(null);
                      setAddress(a);
                      setSlot(null);
                    }}
                  />
                  <fieldset className="contact">
                    <legend>Contact details</legend>
                    <div className="form-grid">
                      <label className="span-2">
                        Full name
                        <input
                          required
                          maxLength={180}
                          autoComplete="name"
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                        />
                      </label>
                      <label>
                        Email
                        <input
                          required
                          type="email"
                          autoComplete="email"
                          maxLength={254}
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                        />
                      </label>
                      <label>
                        Phone (optional)
                        <input
                          type="tel"
                          autoComplete="tel"
                          maxLength={40}
                          value={phone}
                          onChange={(e) => setPhone(e.target.value)}
                        />
                      </label>
                      <label className="span-2">
                        What would you like us to know? (optional)
                        <textarea
                          maxLength={1500}
                          value={summary}
                          onChange={(e) => setSummary(e.target.value)}
                          rows={2}
                        />
                      </label>
                    </div>
                  </fieldset>
                </>
              )}
              {stage.kind === 'questions' && (
                <div className="questions">
                  {stage.page!.questions.map((q) => (
                    <QuestionField
                      key={q.id}
                      q={q}
                      value={answers[q.id]}
                      files={photos[q.id]}
                      onValue={(v) => {
                        setAnswers((prev) => {
                          const next = { ...prev };
                          if (v === undefined) delete next[q.id];
                          else next[q.id] = v;
                          return next;
                        });
                      }}
                      onPhotos={(files) => choosePhotos(q.id, files)}
                    />
                  ))}
                </div>
              )}
              {stage.kind === 'appointment' && (
                <>
                  <p className="intro">
                    Choose an opening for {address.line}. Times are shown in {timezoneLabel(form.timezone)}.
                  </p>
                  <AppointmentFields
                    token={token}
                    zone={form.timezone}
                    latitude={Number(address.latitude)}
                    longitude={Number(address.longitude)}
                    postalCode={address.postalCode}
                    services={choices}
                    day={day}
                    onDayChange={(value) => {
                      setDay(value);
                      setSlot(null);
                    }}
                    slot={slot}
                    onSelect={setSlot}
                    refresh={refresh}
                  />
                </>
              )}
              {stage.kind === 'review' && (
                <dl className="review">
                  <dt>Contact</dt>
                  <dd>
                    {name} · {email}
                  </dd>
                  <dt>Service address</dt>
                  <dd>
                    {address.line}, {address.city}
                  </dd>
                  {selectedNames && (
                    <>
                      <dt>Services</dt>
                      <dd>{selectedNames}</dd>
                    </>
                  )}
                  {summary && (
                    <>
                      <dt>Details</dt>
                      <dd>{summary}</dd>
                    </>
                  )}
                </dl>
              )}
              {estimatedTotal && <p>Estimated service total <strong>{[...estimate.values()].every(v=>v===0n) ? 'Free estimate' : estimatedTotal}</strong></p>}
              {challengeNeeded && sitekey && <BookingChallenge key={page+'-'+challengeVersion} sitekey={sitekey} onToken={setCaptcha}/>}
              <div className="actions">
                {page > 0 && (
                  <button className="back fw-button fw-button--secondary" disabled={busy || resolvingAddress} type="button" onClick={() => move(page - 1)}>
                    ← Back
                  </button>
                )}
                <button className="primary fw-button fw-button--brand" disabled={!ready || busy || resolvingAddress || (challengeNeeded && !captcha)} type="submit">
                  {busy
                    ? 'Please wait…'
                    : final
                      ? booked
                        ? 'Book appointment'
                        : 'Send request'
                      : 'Continue'}{' '}
                  {!busy && <span aria-hidden="true">→</span>}
                </button>
              </div>
            </form>
          )}
        </Content>
      </div>
    </div>
  );
}
