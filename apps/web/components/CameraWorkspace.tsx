'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { graph, message } from '../lib/staff';
interface Data {
  projects: {
    id: string;
    address: string;
    city: string;
    remoteId: string | null;
    lastSynced: string | null;
  }[];
  files: {
    id: string;
    capturedAt: string;
    caption: string;
    kind: string;
    parentId: string;
    original: string;
    annotated: string | null;
    latitude: number | null;
    longitude: number | null;
  }[];
}
export function CameraWorkspace({ jobId, simulator = false }: { jobId?: string; simulator?: boolean }) {
  const [view, setView] = useState<Data | null>(null),
    [property, setProperty] = useState(''),
    [err, error] = useState(''),
    [msg, notice] = useState(''),
    [busy, setBusy] = useState(false);
  const fetchView = useCallback(async () => {
    const v = (
      await graph<{ companyCamera: Data }>('query($j:ID){companyCamera(jobId:$j)}', { j: jobId ?? null })
    ).companyCamera;
    setView(v);
    setProperty((p) => (v.projects.some((a) => a.id === p) ? p : (v.projects[0]?.id ?? '')));
  }, [jobId]);
  useEffect(() => {
    void fetchView().catch((e) => error(message(e)));
  }, [fetchView]);
  const chosen = view?.projects.find((p) => p.id === property);
  async function action(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    error('');
    notice('');
    try {
      await fn();
      await fetchView();
      notice(ok);
    } catch (e) {
      error(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel">
      {jobId && <Link href={'/jobs/' + jobId}>← Job</Link>}
      {jobId ? <h1>Job photos</h1> : <h2>Project photos</h2>}
      {err && (
        <p role="alert">
          {err} <Link href="/integrations/companycam">CompanyCam connection</Link>
        </p>
      )}
      {msg && <p role="status">{msg}</p>}
      {view && (
        <>
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              void action(
                () =>
                  graph('mutation($i:CameraSyncInput!){syncCompanyCamPhoto(input:$i)}', {
                    i: { commandId: crypto.randomUUID(), propertyId: property },
                  }),
                'Photo sync queued. Refresh after the worker finishes.',
              );
            }}
          >
            <label>
              Service property
              <select value={property} onChange={(e) => setProperty(e.target.value)} required>
                {view.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.address}, {p.city}
                  </option>
                ))}
              </select>
            </label>
            <button className="primary" disabled={busy || !property}>
              Sync project photos
            </button>
          </form>
          {chosen?.remoteId && (
            <p>
              CompanyCam project {chosen.remoteId}
              {chosen.lastSynced ? ' · Last sync ' + new Date(chosen.lastSynced).toLocaleString() : ''}
            </p>
          )}
          {simulator && chosen?.remoteId && (
            <details>
              <summary>Simulate a project photo</summary>
              <form
                className="form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  void action(
                    () =>
                      graph('mutation($i:PartnerSimInput!){simulatePartnerEvent(input:$i)}', {
                        i: {
                          provider: 'companycam',
                          inputs: {
                            project: chosen.remoteId,
                            photoId: crypto.randomUUID(),
                            caption: String(f.get('caption')),
                            capturedAt: new Date().toISOString(),
                            latitude: Number(f.get('lat')),
                            longitude: Number(f.get('lon')),
                            annotated: f.has('annotation'),
                          },
                        },
                      }),
                    'Signed photo event received. Refresh after import.',
                  );
                }}
              >
                <label>
                  Photo caption
                  <input name="caption" maxLength={1000} required />
                </label>
                <label>
                  Capture latitude
                  <input type="number" name="lat" min="-90" max="90" step="any" required />
                </label>
                <label>
                  Capture longitude
                  <input type="number" name="lon" min="-180" max="180" step="any" required />
                </label>
                <label>
                  <input type="checkbox" name="annotation" />
                  Include an annotated copy
                </label>
                <button disabled={busy}>Deliver photo event</button>
              </form>
            </details>
          )}
          <button disabled={busy} onClick={() => action(fetchView, 'Photo history refreshed.')}>
            Refresh photo history
          </button>
          {view.files.length === 0 && <p>No imported photos on active work yet.</p>}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit,minmax(min(220px,100%),1fr))',
              gap: 16,
            }}
          >
            {view.files.map((f) => {
              const url = '/api/field-records/' + f.kind + '/' + f.parentId + '/assets/';
              return (
                <article key={f.original}>
                  <img
                    alt={f.caption || 'Project inspection'}
                    src={url + (f.annotated ?? f.original) + '/preview'}
                    style={{ width: '100%', maxHeight: 230, objectFit: 'cover', borderRadius: 8 }}
                  />
                  <h3>{f.caption || 'Project inspection'}</h3>
                  <p>
                    {new Date(f.capturedAt).toLocaleString()}
                    {f.latitude == null ? '' : ' · ' + f.latitude + ', ' + f.longitude}
                  </p>
                  <a href={url + f.original}>Original photo</a>
                  {f.annotated && (
                    <>
                      {' '}
                      · <a href={url + f.annotated}>Annotated photo</a>
                    </>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
