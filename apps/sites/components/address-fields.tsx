'use client';
import { useEffect, useId, useRef, useState } from 'react';
import {LocationMap} from '@fsm/ui/location-map';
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
const regionNames=new Intl.DisplayNames(['en'],{type:'region'});
const countries='AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ').sort((a,b)=>regionNames.of(a)!.localeCompare(regionNames.of(b)!));
export function AddressFields({
  token,
  address,
  selecting, fallback,
  setSelecting,
  checkingArea,
  onChange
}: {
  token: string;
  address: Address;
  selecting: boolean;
  fallback:{center?:{latitude:number;longitude:number}}|null;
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
  const lastPoint=useRef<{latitude:number;longitude:number}|null>(null);
  useEffect(()=>{
    if (!fallback) return;
    if (fallback.center) lastPoint.current=fallback.center;
    setEditPin(true);
  },[fallback]);
  const needsPin = !!address.line && (!address.latitude || !address.longitude);
  function set(key: keyof Address, value: string) {
    ++addressRevision.current;
    const next = { ...address, [key]: value };
    const street = (line:string) => line.trim().toLowerCase().replace(/(?:,?\s+(?:apt\.?|apartment|suite|ste\.?|unit)\s*#?\s*[a-z0-9-]+|,?\s+#[a-z0-9-]+)$/i,'').trim();
    const unitOnly = key==='line' && street(value)===street(address.line);
    if (!unitOnly && key !== 'latitude' && key !== 'longitude' &&
        value.trim().toLowerCase() !== address[key].trim().toLowerCase()) {
      if(address.latitude && address.longitude) lastPoint.current={latitude:Number(address.latitude),longitude:Number(address.longitude)};
      next.latitude = '';
      next.longitude = '';
      setManual(true);
      setIssue('Continue to look up this address, or adjust the pin yourself.');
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
              setEditPin(false);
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
              Country
              <select autoComplete="country" required value={address.country} onChange={e=>set('country',e.target.value)}>
                {countries.map(code=><option key={code} value={code}>{regionNames.of(code)}</option>)}
              </select>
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
                  country: address.country,
                  latitude: '',
                  longitude: ''
                });
              }}
            >
              Search again
            </button>
          </div>
          {editPin && <>
            <p>Move the pin to the service entrance.</p>
            <LocationMap destination={!needsPin && address.latitude && address.longitude ? {latitude:Number(address.latitude),longitude:Number(address.longitude)} :
              lastPoint.current ?? {latitude:39.8283,longitude:-98.5795}}
              onPick={p=>{++addressRevision.current;onChange({...address,latitude:String(p.latitude),longitude:String(p.longitude)});setIssue('');}}/>
          </>}
          <div><details><summary>Having trouble? Enter coordinates manually</summary><div className="form-grid">
              <label>
                Latitude
                <input
                  type="number"
                  step="any"
                  min="-90"
                  max="90"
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
                  value={address.longitude}
                  onChange={(e) => set('longitude', e.target.value)}
                />
              </label>
              </div></details><button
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
                    () => setIssue('Choose the location on the map or enter coordinates manually.')
                  );
                }}
              >
                Use my current location
              </button>
            </div>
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
