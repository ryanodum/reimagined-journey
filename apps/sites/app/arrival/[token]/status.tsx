'use client';
import { useEffect, useState } from 'react';
import { LocationMap } from '@fsm/ui/location-map';
type Point = { latitude: number; longitude: number };
type Arrival = Point & {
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
        if (!controller.signal.aborted) setArrival(next);
      } catch {
        if (!controller.signal.aborted) setArrival(null);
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
  if (!arrival) return <p role="status">Live tracking is unavailable or the appointment has ended.</p>;
  const start = arrival.scheduledStart ? new Date(arrival.scheduledStart) : null;
  const time = (d: Date) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return (
    <section>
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
      <p>Estimated arrival · {time(new Date(arrival.estimatedArrivalAt))}</p>
      {start && arrival.arrivalWindowMinutes && (
        <p>
          Scheduled arrival · {time(start)}–
          {time(new Date(start.getTime() + arrival.arrivalWindowMinutes * 60000))}
        </p>
      )}
      {arrival.destination && <LocationMap technician={arrival} destination={arrival.destination} route={arrival.route} />}
      <p>
        Technician {arrival.motion} · Updated {time(new Date(arrival.observedAt))}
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
