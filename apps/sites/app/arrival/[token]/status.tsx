'use client';
import { useEffect, useState } from 'react';
import { LocationMap } from '@fsm/ui/location-map';
type Point = { latitude: number; longitude: number };
type Brand={displayName:string;logoUrl:string|null;primaryColor:string|null;accentColor:string|null;phone:string|null};
type Arrival = Point & {
  liveEstimate:boolean;
  motion: string;
  observedAt: string;
  etaMinutes: number;
  estimatedArrivalAt: string;
  arrivalWindowMinutes: number | null;
  scheduledStart: string | null;
  destination: Point | null;
  route: Point[];
  technician: { displayName: string; bio: string | null; avatarUrl: string | null };
};
export function ArrivalStatus({ token }: { token: string }) {
  const [arrival, setArrival] = useState<Arrival | null>(null),
    [brand,setBrand]=useState<Brand|null>(null),
    [issue,setIssue]=useState<'connection'|'ended'|'stale'|null>(null),
    [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const r = await fetch('/api/arrival/' + encodeURIComponent(token), {
          cache: 'no-store',
          signal: controller.signal,
        });
        const next = r.ok ? await r.json() : null;
        if (!controller.signal.aborted) {
          setBrand(next?.brand ?? null);
          if(next?.brand) document.title=next.brand.displayName;
          setArrival(next?.status==='awaiting_location'?null:next);
          setIssue(r.status===404?'ended':!r.ok?'connection':next?.status==='awaiting_location'?'stale':null);
        }
      } catch {
        if (!controller.signal.aborted) {setArrival(null);setIssue('connection');}
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          timer = setTimeout(update, 30000);
        }
      }
    }
    void update();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [token]);
  if (loading) return <p role="status">Finding your technician…</p>;
  const identity=brand && <header style={{borderBottom:'3px solid '+(brand.accentColor || '#ddd'),color:brand.primaryColor ?? undefined}}>
    {brand.logoUrl && <img src={brand.logoUrl} height={48} alt=""/>}<strong>{brand.displayName}</strong>
    {brand.phone && <p><a href={'tel:'+brand.phone}>Call {brand.phone}</a> · <a href={'sms:'+brand.phone}>Text us</a></p>}</header>;
  if (!arrival) return <>{identity}<p role="status">{issue==='stale'?'Waiting for a fresh technician GPS update.':
    issue==='connection'?'Connection interrupted. Trying again shortly.':'This arrival link has ended.'}</p></>;
  const start = arrival.scheduledStart ? new Date(arrival.scheduledStart) : null;
  const time = (d: Date) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return (
    <section>{identity}<h1>Your technician’s arrival</h1>
      <header>
        {arrival.technician.avatarUrl && (
          <img
            src={arrival.technician.avatarUrl}
            alt=""
            width={72}
            height={72}
            style={{ borderRadius: '50%', objectFit: 'cover' }}
          />
        )}
        <h2>{arrival.technician.displayName}</h2>
        {arrival.technician.bio && <p>{arrival.technician.bio}</p>}
      </header>
      <p>{arrival.liveEstimate ? 'Arriving around ' : 'Dispatch estimate · '}{time(new Date(arrival.estimatedArrivalAt))}{arrival.liveEstimate && ' (~'+arrival.etaMinutes+' min)'}</p>
      {start && arrival.arrivalWindowMinutes && (
        <p>
          Scheduled arrival · {time(start)}–
          {time(new Date(start.getTime() + arrival.arrivalWindowMinutes * 60000))}
        </p>
      )}
      {arrival.destination && <LocationMap technician={arrival} destination={arrival.destination} route={arrival.route} />}
      <p>
        {arrival.liveEstimate && arrival.etaMinutes<=3 ? 'Arriving nearby' : 'On the way'} · Updated {time(new Date(arrival.observedAt))}
      </p>
      <a
        rel="noreferrer"
        href={
          'https://www.google.com/maps/search/?api=1&query=' +
          encodeURIComponent(arrival.latitude + ',' + arrival.longitude)
        }
      >
        Open vehicle position in Google Maps
      </a>
    </section>
  );
}
