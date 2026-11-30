'use client';
import { useState, useEffect, type FormEvent } from 'react';
import { graph, message } from '../../lib/staff';
import { mutate, type Actions } from './data';

const fields = [
  ['displayName', 'Business name'],
  ['category', 'Primary Google category'],
  ['phone', 'Phone in international format'],
  ['street', 'Street address'],
  ['city', 'City'],
  ['region', 'Region or state'],
  ['postalCode', 'Postal code'],
  ['country', 'Two-letter country code']
] as const;

export function NewListing({ busy, run }: Actions) {
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(e.currentTarget));
    await run(
      () => mutate('createMerchantProfile', 'NewMerchantInput', values),
      'Business listing submitted for verification.'
    );
  }
  return (
    <details>
      <summary>Create a business listing</summary>
      <form onSubmit={create}>
        {fields.map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              name={key}
              required
              placeholder={key === 'category' ? 'categories/gcid:landscaper' : undefined}
              maxLength={key === 'country' ? 2 : 160}
            />
          </label>
        ))}
        <button disabled={busy}>Submit listing</button>
      </form>
    </details>
  );
}
type Candidate = {
  jobId: string;
  title: string;
  assetId: string;
  originKey: string;
  name: string;
  reason: string;
};
export function MerchantPhotos({ id, rev, run, busy }: Actions & { id: string; rev: number }) {
  const [rows, setRows] = useState<Candidate[]>([]),
    [confirmed, setConfirmed] = useState<Record<string, boolean>>({}),
    [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    graph<{ profilePhotoOptions: Candidate[] }>(
      'query($id:ID!){profilePhotoOptions(id:$id){jobId title assetId originKey name reason}}',
      { id }
    )
      .then((r) => {
        if (active) {
          setRows(r.profilePhotoOptions);
          setError('');
        }
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    return () => {
      active = false;
    };
  }, [id, rev]);
  function decide(x: Candidate, approve: boolean) {
    return run(
      () =>
        mutate('decideProfilePhoto', 'MerchantPhotoDecision', {
          profileId: id,
          jobId: x.jobId,
          assetId: x.assetId,
          originKey: x.originKey,
          approve,
          confirmRights: Boolean(confirmed[x.assetId])
        }),
      approve ? 'Photo queued for the listing.' : 'Photo suggestion declined.'
    );
  }
  return (
    <fieldset>
      <legend>Completed-job photo suggestions</legend>
      {error && <p role="alert">{error}</p>}
      {rows.length === 0 ? (
        <p>No photos awaiting a decision.</p>
      ) : (
        rows.map((r) => (
          <div key={r.assetId}>
            <strong>{r.title}</strong>
            <p>
              {r.name} · {r.reason}
            </p>
            <label>
              <input
                type="checkbox"
                checked={!!confirmed[r.assetId]}
                onChange={(e) => setConfirmed((v) => ({ ...v, [r.assetId]: e.target.checked }))}
              />
              I have permission to publish this photo.
            </label>
            <button disabled={busy || !confirmed[r.assetId]} onClick={() => decide(r, true)}>
              Publish photo
            </button>{' '}
            <button disabled={busy} onClick={() => decide(r, false)}>
              Decline
            </button>
          </div>
        ))
      )}
    </fieldset>
  );
}
