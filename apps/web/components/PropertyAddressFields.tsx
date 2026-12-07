'use client';
import { useEffect, useRef, useState } from 'react';
import type { Property } from '../lib/models';
import { graph, message } from '../lib/staff';

import { LocationMap } from '@fsm/ui/location-map';
type Suggestion = { placeId: string; label: string; provider: string };
type Address = {
  line: string;
  city: string;
  region: string;
  country: string;
  postalCode: string;
  latitude: string;
  longitude: string;
};
type Match = Omit<Address, 'latitude' | 'longitude'> & { latitude: number; longitude: number };
const suggestionsQuery = `query Addresses($client:ID!,$property:ID,$session:ID!,$text:String!){
  propertyAddressSuggestions(clientId:$client,propertyId:$property,session:$session,text:$text){placeId label provider}}`;
const resolveQuery = `query Resolve($client:ID!,$property:ID,$session:ID!,$place:String!){
  resolvePropertyAddress(clientId:$client,propertyId:$property,session:$session,placeId:$place){line city region country postalCode latitude longitude}}`;

export function PropertyAddressFields({ clientId, property }: { clientId: string; property?: Property }) {
  const [address, setAddress] = useState<Address>(() => ({
    line: property?.addressLine ?? '',
    city: property?.city ?? '',
    region: property?.region ?? '',
    country: property?.countryCode ?? 'US',
    postalCode: property?.postalCode ?? '',
    latitude: property?.latitude?.toString() ?? '',
    longitude: property?.longitude?.toString() ?? '',
  }));
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [status, setStatus] = useState('');
  const generation = useRef(0);
  const token = useRef('');
  useEffect(() => {
    const text = query.trim();
    if (text.length < 2) return;
    token.current ||= crypto.randomUUID();
    const session = token.current,
      version = generation.current;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const result = await graph<{ propertyAddressSuggestions: Suggestion[] }>(suggestionsQuery, {
          client: clientId,
          property: property?.id ?? null,
          session,
          text,
        });
        if (!active || version !== generation.current) return;
        setSuggestions(result.propertyAddressSuggestions);
        setStatus(
          result.propertyAddressSuggestions.length
            ? ''
            : 'No matching address. You can enter the address below.',
        );
      } catch (e) {
        if (active && version === generation.current) setStatus(message(e));
      }
    }, 275);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [clientId, property?.id, query]);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  function search(text: string) {
    generation.current++;
    setQuery(text);
    setSuggestions([]);
    setStatus('');
  }
  async function select(s: Suggestion) {
    const version = ++generation.current;
    const session = token.current;
    setSuggestions([]);
    setStatus('Looking up the selected address…');
    try {
      const { resolvePropertyAddress: found } = await graph<{ resolvePropertyAddress: Match }>(resolveQuery, {
        client: clientId,
        property: property?.id ?? null,
        session,
        place: s.placeId,
      });
      if (version !== generation.current) return;
      setAddress({ ...found, latitude: String(found.latitude), longitude: String(found.longitude) });
      setQuery('');
      setStatus('Address and map pin filled in.');
      token.current = '';
    } catch (e) {
      if (version === generation.current) setStatus(message(e));
    }
  }
  function edit(key: keyof Address, value: string) {
    search('');
    setAddress((previous) => ({ ...previous, [key]: value }));
  }
  return (
    <>
      <label>
        Find a property address
        <input
          value={query}
          onChange={(e) => search(e.target.value)}
          maxLength={200}
          autoComplete="off"
          placeholder="Search by street or city"
        />
      </label>
      {suggestions.length > 0 && (
        <div>
          <ul aria-label="Matching property addresses">
            {suggestions.map((s) => (
              <li key={s.placeId}>
                <button type="button" className="text-button" onClick={() => void select(s)}>
                  {s.label}
                </button>
              </li>
            ))}
          </ul>
          {suggestions[0].provider === 'google' && <small>Google Maps</small>}
        </div>
      )}
      {status && <p role="status">{status}</p>}
      <label>
        Street address
        <input
          required
          name="address"
          autoComplete="street-address"
          value={address.line}
          onChange={(e) => edit('line', e.target.value)}
        />
      </label>
      <div className="cols">
        <label>
          City
          <input
            required
            name="city"
            autoComplete="address-level2"
            value={address.city}
            onChange={(e) => edit('city', e.target.value)}
          />
        </label>
        <label>
          State or region
          <input
            name="region"
            autoComplete="address-level1"
            value={address.region}
            onChange={(e) => edit('region', e.target.value)}
          />
        </label>
      </div>
      <div className="cols">
        <label>
          Postal code
          <input
            name="postal"
            autoComplete="postal-code"
            value={address.postalCode}
            onChange={(e) => edit('postalCode', e.target.value)}
          />
        </label>
        <label>
          Country code
          <input
            required
            name="country"
            pattern="[A-Za-z]{2}"
            title="Two-letter country code"
            value={address.country}
            onChange={(e) => edit('country', e.target.value)}
          />
        </label>
      </div>
      <details>
        <summary>Map pin</summary>
        <LocationMap
          destination={{ latitude: Number(address.latitude) || 0, longitude: Number(address.longitude) || 0 }}
          onPick={(p) =>
            setAddress((a) => ({ ...a, latitude: p.latitude.toFixed(6), longitude: p.longitude.toFixed(6) }))
          }
        />
        <small>Select a point on the map to move the service pin.</small>
        <div className="cols">
          <label>
            Latitude
            <input
              name="lat"
              type="number"
              min="-90"
              max="90"
              step="any"
              value={address.latitude}
              onChange={(e) => edit('latitude', e.target.value)}
            />
          </label>
          <label>
            Longitude
            <input
              name="lon"
              type="number"
              min="-180"
              max="180"
              step="any"
              value={address.longitude}
              onChange={(e) => edit('longitude', e.target.value)}
            />
          </label>
        </div>
      </details>
    </>
  );
}
