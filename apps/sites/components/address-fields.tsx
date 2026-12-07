'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { publicCommand } from './model';
import type { Address } from './model';
type Suggestion = { placeId: string; label: string };
type Place = {
  line: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  point: { latitude: number; longitude: number };
};
export function AddressFields({
  token,
  address,
  selecting,
  setSelecting,
  checkingArea,
  onChange
}: {
  token: string;
  address: Address;
  selecting: boolean;
  setSelecting: (pending: boolean) => void;
  checkingArea: boolean;
  onChange: (a: Address) => void;
}) {
  const [query, setQuery] = useState(''),
    [choices, setChoices] = useState<Suggestion[]>([]),
    [manual, setManual] = useState(false);
  const [issue, setIssue] = useState('');
  const session = useRef(''),
    listId = useId();
  useEffect(() => {
    if (manual || selecting || query.trim().length < 2) {
      setChoices([]);
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        session.current ||= crypto.randomUUID();
        const result = await publicCommand<{ suggestions: Suggestion[] }>(
          token,
          'addresses/search',
          { input: query, session: session.current },
          ctrl.signal
        );
        setChoices(result.suggestions);
        setIssue(
          result.suggestions.length ? '' : 'No matching addresses. You can enter the location manually.'
        );
      } catch (e) {
        if (!ctrl.signal.aborted) setIssue(e instanceof Error ? e.message : 'Address lookup unavailable.');
      }
    }, 220);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, manual, selecting, token]);
  async function choose(s: Suggestion) {
    setSelecting(true);
    setIssue('');
    try {
      const p = await publicCommand<Place>(token, 'addresses/resolve', {
        placeId: s.placeId,
        session: session.current
      });
      onChange({
        line: p.line,
        city: p.city,
        region: p.region,
        postalCode: p.postalCode,
        country: p.country,
        latitude: String(p.point.latitude),
        longitude: String(p.point.longitude)
      });
      setChoices([]);
      setQuery('');
      setManual(true);
      session.current = '';
    } catch (e) {
      setIssue(e instanceof Error ? e.message : 'Could not resolve that address.');
    } finally {
      setSelecting(false);
    }
  }
  const [editPin, setEditPin] = useState(false);
  const addressRevision = useRef(0);
  const needsPin = !!address.line && (!address.latitude || !address.longitude);
  function set(key: keyof Address, value: string) {
    ++addressRevision.current;
    const next = { ...address, [key]: value };
    const street = (line:string) => line.trim().toLowerCase().replace(/(?:,?\s+(?:apt\.?|apartment|suite|ste\.?|unit)\s*#?\s*[a-z0-9-]+|,?\s+#[a-z0-9-]+)$/i,'').trim();
    const unitOnly = key==='line' && street(value)===street(address.line);
    if (!unitOnly && key !== 'latitude' && key !== 'longitude' &&
        value.trim().toLowerCase() !== address[key].trim().toLowerCase()) {
      next.latitude = '';
      next.longitude = '';
      setManual(true);
      setEditPin(true);
      setIssue('Confirm the location for this address. Search again or enter the property coordinates.');
    } else if ((key === 'latitude' || key === 'longitude') && next.latitude && next.longitude) {
      setIssue('');
    }
    onChange(next);
  }
  return (
    <fieldset className="address" disabled={checkingArea}>
      <legend>Service address</legend>
      {!(manual || address.line || address.city) ? (
        <div>
          <label>
            Search for your address
            <input
              autoComplete="street-address"
              value={query}
              aria-controls={listId}
              onChange={(e) => {
                setQuery(e.target.value);
                setIssue('');
              }}
              placeholder="Street address or city"
            />
          </label>
          {choices.length > 0 && (
            <ul id={listId} className="suggestions">
              {choices.map((s) => (
                <li key={s.placeId}>
                  <button type="button" disabled={selecting} onClick={() => void choose(s)}>
                    {s.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p role="status" className="muted">
            {issue}
          </p>
          <button
            type="button"
            className="link"
            onClick={() => {
              setManual(true);
              setEditPin(true);
              setIssue('');
            }}
          >
            Enter address manually
          </button>
        </div>
      ) : (
        <>
          <div className="form-grid">
            <label className="span-2">
              Street address
              <input
                value={address.line}
                autoComplete="address-line1"
                required
                maxLength={255}
                onChange={(e) => set('line', e.target.value)}
              />
            </label>
            <label>
              City
              <input
                autoComplete="address-level2"
                value={address.city}
                required
                onChange={(e) => set('city', e.target.value)}
              />
            </label>
            <label>
              State or region
              <input
                autoComplete="address-level1"
                value={address.region}
                onChange={(e) => set('region', e.target.value)}
              />
            </label>
            <label>
              Postal code
              <input
                autoComplete="postal-code"
                value={address.postalCode}
                onChange={(e) => set('postalCode', e.target.value)}
              />
            </label>
            <label>
              Country code
              <input
                autoComplete="country"
                value={address.country}
                maxLength={2}
                pattern="[A-Z]{2}"
                required
                onChange={(e) => set('country', e.target.value.toUpperCase())}
              />
            </label>
          </div>
          <div className="pin-actions">
            <button type="button" className="link" onClick={() => setEditPin(!editPin)}>
              Adjust location pin
            </button>
            <button
              type="button"
              className="link"
              onClick={() => {
                ++addressRevision.current;
                setIssue('');
                setManual(false);
                setEditPin(false);
                onChange({
                  line: '',
                  city: '',
                  region: '',
                  postalCode: '',
                  country: 'US',
                  latitude: '',
                  longitude: ''
                });
              }}
            >
              Search again
            </button>
          </div>
          {(editPin || needsPin) && (
            <div className="form-grid">
              <label>
                Latitude
                <input
                  type="number"
                  step="any"
                  min="-90"
                  max="90"
                  required
                  value={address.latitude}
                  onChange={(e) => set('latitude', e.target.value)}
                />
              </label>
              <label>
                Longitude
                <input
                  type="number"
                  step="any"
                  min="-180"
                  max="180"
                  required
                  value={address.longitude}
                  onChange={(e) => set('longitude', e.target.value)}
                />
              </label>
              <button
                type="button"
                className="link"
                onClick={() => {
                  if (!navigator.geolocation) {
                    setIssue('Enter the property coordinates.');
                    return;
                  }
                  const revision = ++addressRevision.current;
                  navigator.geolocation.getCurrentPosition(
                    (p) => {
                      if (revision !== addressRevision.current) return;
                      onChange({
                        ...address,
                        latitude: String(p.coords.latitude),
                        longitude: String(p.coords.longitude)
                      });
                      setIssue('');
                    },
                    () => setIssue('Enter the property coordinates to continue.')
                  );
                }}
              >
                Use my current location
              </button>
            </div>
          )}
          {issue && (
            <p role="status" className="muted">
              {issue}
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}
