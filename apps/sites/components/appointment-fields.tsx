'use client';
import { useEffect, useRef, useState } from 'react';
import { publicCommand, today } from './model';
import type { Slot } from './model';

function addDays(day: string, count: number): string {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0,10);
}

export function AppointmentFields({
  token,
  zone,
  latitude,
  longitude,
  postalCode,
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
  postalCode: string;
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
  const [searchedThrough,setSearchedThrough] = useState('');
  const [searching,setSearching] = useState(false);
  const [scanError,setScanError] = useState('');
  const scan = useRef<AbortController | null>(null);
  const initialScan=useRef(true);
  const [weekStart,setWeekStart]=useState(day);
  const firstDay = today(zone);
  const dayValid = /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= firstDay;
  async function findNextDay() {
    if (!dayValid) return;
    scan.current?.abort();
    const controller = new AbortController();
    scan.current = controller;
    setSearching(true);
    setScanError('');
    try {
      const fromDay = addDays(searchedThrough || day,1);
      const {slots: next} = await publicCommand<{slots:Slot[]}>(token,'slots',{
        fromDay,days:30,firstAvailableDay:true,latitude,longitude,postalCode,services
      },controller.signal);
      if (controller.signal.aborted) return;
      if (next.length) {const open=today(zone,new Date(next[0].startsAt));setWeekStart(open);onDayChange(open);}
      else setSearchedThrough(addDays(fromDay,29));
    } catch (e) {
      if (!controller.signal.aborted) setScanError(e instanceof Error ? e.message : 'Could not check later dates.');
    } finally {
      if (!controller.signal.aborted) setSearching(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    scan.current?.abort();
    setSearching(false);
    setScanError('');
    setSearchedThrough('');
    setLoadedDay('');
    setError('');
    setSlots([]);
    if (!dayValid) return () => controller.abort();
    publicCommand<{ slots: Slot[] }>(
      token,
      'slots',
      { fromDay: day, days: initialScan.current ? 30 : 1, firstAvailableDay:initialScan.current, latitude, longitude, postalCode, services },
      controller.signal
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        if(initialScan.current){
          initialScan.current=false;
          const open=result.slots[0] && today(zone,new Date(result.slots[0].startsAt));
          if(open && open!==day) {setWeekStart(open);onDayChange(open);}
          if(!open) setSearchedThrough(addDays(day,29));
        }
        setSlots(result.slots);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadedDay(day);
      });
    return () => {controller.abort();scan.current?.abort();};
  }, [token, day, latitude, longitude, postalCode, services, refresh, retry, dayValid]);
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
          min={firstDay}
          required
          value={day}
          onChange={(e)=>{initialScan.current=false;setWeekStart(e.target.value);onDayChange(e.target.value);}}
        />
      </label>
      {dayValid && <div className="week-strip" role="group" aria-label="Choose appointment day">
        {Array.from({length:7},(_,i)=>addDays(weekStart,i)).map(d=><button type="button" key={d} aria-pressed={d===day}
          onClick={()=>{initialScan.current=false;onDayChange(d);}}>{new Intl.DateTimeFormat('en-US',{weekday:'short',month:'short',day:'numeric',timeZone:'UTC'}).format(new Date(d+'T12:00:00Z'))}</button>)}
      </div>}
      <fieldset className="question">
        <legend>Available times</legend>
        {!dayValid ? (
          <p role="status" className="muted">Choose today or a later appointment date to see available times.</p>
        ) : loadedDay !== day ? (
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
          <div>
            <p role="status" className="muted">{searching ? 'Checking the next 30 days…'
              : searchedThrough ? 'There are no openings through ' + searchedThrough + '.'
              : 'There are no openings on this date.'}</p>
            {scanError && <p role="alert">{scanError}</p>}
            <button type="button" className="link" disabled={searching} onClick={findNextDay}>
              {searchedThrough ? 'Search the following 30 days' : 'Find next available day'}
            </button>
          </div>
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
