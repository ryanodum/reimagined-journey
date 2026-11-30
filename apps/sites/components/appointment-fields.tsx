'use client';
import { useEffect, useState } from 'react';
import { publicCommand, today } from './model';
import type { Slot } from './model';

export function AppointmentFields({
  token,
  zone,
  latitude,
  longitude,
  services,
  day,
  onDayChange,
  slot,
  onSelect,
  refresh
}: {
  token: string;
  zone: string;
  latitude: number;
  longitude: number;
  services: { serviceId: string; quantity: number }[];
  day: string;
  onDayChange: (day: string) => void;
  slot: Slot | null;
  onSelect: (s: Slot | null) => void;
  refresh: number;
}) {
  const [slots, setSlots] = useState<Slot[]>([]),
    [loadedDay, setLoadedDay] = useState(''),
    [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoadedDay('');
    setError('');
    setSlots([]);
    if (!day) return () => controller.abort();
    publicCommand<{ slots: Slot[] }>(
      token,
      'slots',
      { fromDay: day, days: 1, latitude, longitude, services },
      controller.signal
    )
      .then((result) => {
        if (!controller.signal.aborted) setSlots(result.slots);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadedDay(day);
      });
    return () => controller.abort();
  }, [token, day, latitude, longitude, services, refresh, retry]);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short'
  });
  // Customers choose a time. Equal-time staff alternatives stay internal to dispatch.
  const byStart = new Map<string, Slot>();
  for (const s of slots) {
    if (today(zone, new Date(s.startsAt)) === day && !byStart.has(s.startsAt)) byStart.set(s.startsAt, s);
  }
  const choices = [...byStart.values()].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  return (
    <>
      <label>
        Appointment date
        <input
          name="appointmentDate"
          type="date"
          min={today(zone)}
          required
          value={day}
          onInput={(e) => onDayChange(e.currentTarget.value)}
          onChange={(e) => onDayChange(e.target.value)}
        />
      </label>
      <fieldset className="question">
        <legend>Available times</legend>
        {loadedDay !== day ? (
          <p role="status" className="muted">
            Checking availability…
          </p>
        ) : error ? (
          <p role="alert">
            {error}{' '}
            <button className="link" type="button" onClick={() => setRetry(retry + 1)}>
              Try again
            </button>
          </p>
        ) : choices.length === 0 ? (
          <p role="status" className="muted">
            There are no openings on this date. Choose another day.
          </p>
        ) : (
          <div className="slots">
            {choices.map((s) => (
              <label key={s.startsAt} className={slot?.startsAt === s.startsAt ? 'time selected' : 'time'}>
                <input
                  type="radio"
                  name="start"
                  value={s.startsAt}
                  checked={slot?.startsAt === s.startsAt}
                  onChange={() => onSelect(s)}
                />
                {fmt.format(new Date(s.startsAt))}
              </label>
            ))}
          </div>
        )}
      </fieldset>
    </>
  );
}
