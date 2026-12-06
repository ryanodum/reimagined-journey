'use client';
import { useEffect, useState } from 'react';
type Point = { latitude: number; longitude: number };
type Arrival = Point & {
  motion: string;
  observedAt: string;
  etaMinutes: number;
  estimatedArrivalAt: string;
  arrivalWindowMinutes: number | null;
  scheduledStart: string | null;
  destination: Point | null;
  technician: { displayName: string; bio: string | null; avatarUrl: string | null };
};
function ArrivalMap({ vehicle, property }: { vehicle: Point; property: Point }) {
  const dx =
    (((vehicle.longitude - property.longitude + 540) % 360) - 180) *
    Math.cos((property.latitude * Math.PI) / 180);
  const dy = vehicle.latitude - property.latitude,
    scale = Math.min(204 / Math.max(Math.abs(dx), 0.001), 92 / Math.max(Math.abs(dy), 0.001));
  const x = 160 + (dx * scale) / 2,
    y = 80 - (dy * scale) / 2;
  return (
    <figure>
      <svg
        role="img"
        aria-label="Relative positions of your technician and service address, north up"
        viewBox="0 0 320 160"
        style={{ width: '100%', maxWidth: 480, background: '#edf4f1', borderRadius: 12 }}
      >
        <path d={`M ${320 - x} ${160 - y} L ${x} ${y}`} stroke="#697e78" strokeDasharray="4 5" />
        <rect x={320 - x - 8} y={160 - y - 8} width="16" height="16" fill="#774b26" />
        <circle cx={x} cy={y} r="6" fill="#006f68" stroke="white" strokeWidth="2" />
      </svg>
      <figcaption>● Technician &nbsp; ■ Service address</figcaption>
    </figure>
  );
}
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
      {arrival.destination && <ArrivalMap vehicle={arrival} property={arrival.destination} />}
      <p>
        Vehicle {arrival.motion} · Updated {time(new Date(arrival.observedAt))}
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
