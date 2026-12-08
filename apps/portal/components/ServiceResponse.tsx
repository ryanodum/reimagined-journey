'use client';
import { useEffect, useState } from 'react';
import {BrandHeading,brandStyle,type Brand} from './CustomerBrand';
import {RescheduleForm,type Preferences} from './RescheduleForm';
type Info = {
  business: string;
  brand:Brand;reviewUrl?:string|null;
  title: string;
  confirmed?: boolean; rescheduleRequested?:boolean;
  answered?: boolean;
  day?: string;
  startsAt?: string | null;
  timezone?: string;
};
export function ServiceResponse({ kind, token }: { kind: 'appointment' | 'survey'; token: string }) {
  const url = '/api/service-notices/' + kind + '/' + token,
    [info, load] = useState<Info>(),
    [error, say] = useState(''),
    [score, setScore] = useState<number | null>(null),
    [feedback, edit] = useState(''),
    [busy, lock] = useState(false);
  useEffect(() => {
    let live = true;
    fetch(url, { cache: 'no-store', referrerPolicy: 'no-referrer' })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw Error(j.error || 'Link unavailable.');
        if (live) load(j);
      })
      .catch((e) => live && say(e.message));
    return () => {
      live = false;
    };
  }, [url]);
  async function send(preferences?:Preferences) {
    lock(true);
    say('');
    try {
      const r = await fetch(preferences ? '/api/service-notices/reschedule/'+token : url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(kind === 'survey' ? { score, feedback } : preferences ?? {}),
        referrerPolicy: 'no-referrer',
      });
      const j = await r.json();
      if (!r.ok) throw Error(j.error || 'Please try again.');
      load(j);
    } catch (e) {
      say(e instanceof Error ? e.message : 'Please try again.');
    } finally {
      lock(false);
    }
  }
  return (
    <main style={{ maxWidth: 620, margin: '10vh auto', padding: '0 20px' }}>
      <article className="card" style={brandStyle(info?.brand)}><BrandHeading brand={info?.brand}/>
        {info && (
          <>

            <h1>{kind === 'survey' ? 'Tell us how we did' : 'Your appointment'}</h1>
            <h2>{info.title}</h2>
            {kind === 'appointment' ? (
              <>
                <p>
                  {info.startsAt
                    ? new Intl.DateTimeFormat(undefined, {
                        timeZone: info.timezone,
                        dateStyle: 'full',
                        timeStyle: 'short',
                      }).format(new Date(info.startsAt))
                    : info.day}
                </p>
                {!info.rescheduleRequested && (info.confirmed ? (
                  <p role="status">Your appointment is confirmed.</p>
                ) : (
                  <button onClick={()=>send()} disabled={busy}>
                    Confirm appointment
                  </button>
                ))}
                {info.rescheduleRequested ? <p role="status">The team received your request to reschedule.</p> :
                  <RescheduleForm busy={busy} submit={send}/>}
              </>
            ) : info.answered ? (
              <><p role="status">Thank you. Your feedback has been received.</p>
              {info.reviewUrl && <a href={info.reviewUrl} target="_blank" rel="noopener noreferrer">Love our work? Leave us a Google review</a>}</>
            ) : (
              <>
                <fieldset>
                  <legend>How satisfied were you with the service?</legend>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {Array.from({ length: 11 }, (_, n) => (
                      <label key={n}>
                        <input
                          type="radio"
                          name="score"
                          value={n}
                          checked={n === score}
                          onChange={() => setScore(n)}
                        />
                        {n}
                      </label>
                    ))}
                  </div>
                  <small>0 · Very dissatisfied　10 · Very satisfied</small>
                </fieldset>
                <label>
                  Comments (optional)
                  <textarea value={feedback} maxLength={4000} onChange={(e) => edit(e.target.value)} />
                </label>
                <button onClick={()=>send()} disabled={busy || score === null}>
                  Send feedback
                </button>
              </>
            )}
          </>
        )}
        <p role="alert">{error || (!info ? 'Loading…' : '')}</p>
      </article>
    </main>
  );
}
