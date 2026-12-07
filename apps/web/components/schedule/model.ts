import { graph } from '../../lib/staff';

export type CalendarLayout = 'day' | 'week' | 'month' | 'map';
export type ItemKind = 'visit' | 'assessment' | 'task' | 'event' | 'reminder';
export const kinds: ItemKind[] = ['visit', 'assessment', 'task', 'event', 'reminder'];
export const kindNames: Record<ItemKind, string> = {
  visit: 'Visit',
  assessment: 'Assessment',
  task: 'Task',
  event: 'Event',
  reminder: 'Reminder'
};
export const palette: Record<ItemKind, string> = {
  visit: '#38664d',
  assessment: '#2d668b',
  task: '#80572f',
  event: '#815887',
  reminder: '#785e21'
};

export interface Item {
  id: string;
  version: number;
  kind: ItemKind;
  title: string;
  state: string;
  day: string | null;
  startsAt: string | null;
  endsAt: string | null;
  durationMinutes: number;
  timezone: string;
  propertyId: string | null;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  visitId: string | null;
  jobId: string | null;
  arrivalWindowMinutes: number | null;
  memberIds: string[];
  directMemberIds: string[];
  crewIds: string[];
  canEdit: boolean;
  canAssign: boolean;
}
export interface Resource {
  id: string;
  name: string;
}
export interface Crew extends Resource {
  memberIds: string[];
}
export interface Resources {
  routeDepot?: {address:string;latitude:number;longitude:number} | null;
  members: Resource[];
  crews: Crew[];
}
export interface Access {
  schedule: boolean;
  edit: boolean;
  assign: boolean;
  crew: boolean;
  optimize: boolean;
  findTime: boolean;
  scope: string | null;
}
export interface Route {
  memberId: string;
  day: string;
  stops: {
    visitId: string;
    itemId: string;
    position: number;
    pin: string | null;
    distanceMeters: number | null;
  }[];
}
export interface Gap {
  startsAt: string;
  endsAt: string;
  travelSeconds: number;
}
export type ScheduleChange = {
  overrideSkillCheck?: boolean;
  itemId: string;
  expectedVersion: number;
  day?: string | null;
  startsAt?: string | null;
  durationMinutes?: number;
  memberIds?: string[];
  crewIds?: string[];
};
export const itemFields =
  'id version kind title state day startsAt endsAt durationMinutes timezone propertyId address latitude longitude visitId jobId arrivalWindowMinutes memberIds directMemberIds crewIds canEdit canAssign';
const routeFields = 'memberId day stops{visitId itemId position pin distanceMeters}';
export async function fetchSchedule(
  from: string,
  to: string,
  memberId: string | null,
  crewId: string | null,
  map: boolean
) {
  const field = map ? 'scheduleMap' : 'schedule';
  const data = await graph<Record<string, Item[]>>(
    'query($from:String!,$to:String!,$member:ID,$crew:ID){' +
      field +
      '(fromDay:$from,toDay:$to,memberId:$member,crewId:$crew){' +
      itemFields +
      '}}',
    { from, to, member: memberId, crew: crewId }
  );
  return data[field];
}
export async function fetchRoutes(from: string, to: string, member: string | null) {
  return (
    await graph<{ dispatchRoutes: Route[] }>(
      'query($from:String!,$to:String!,$member:ID){dispatchRoutes(fromDay:$from,toDay:$to,memberId:$member){' +
        routeFields +
        '}}',
      { from, to, member }
    )
  ).dispatchRoutes;
}
export async function bootstrap() {
  return graph<{
    dispatchAccess: Access;
    dispatchResources: Resources & { timezone: string; weekStart: number };
  }>(
    '{dispatchAccess{schedule edit assign crew optimize findTime scope} dispatchResources{routeDepot{address latitude longitude} timezone weekStart members{id name} crews{id name memberIds}}}'
  );
}
export function editSchedule(changes: ScheduleChange[], commandId: string) {
  return graph<{ bulkChangeSchedule: Item[] }>(
    'mutation($input:DispatchBulkInput!){bulkChangeSchedule(input:$input){' + itemFields + '}}',
    { input: { changes, commandId } }
  );
}
export async function dispatchCommand<T>(
  name: string,
  inputType: string,
  input: Record<string, unknown>,
  fields: string
) {
  const data = await graph<Record<string, T>>(
    'mutation($input:' + inputType + '!){' + name + '(input:$input){' + fields + '}}',
    { input }
  );
  return data[name];
}
export async function gaps(input: Record<string, unknown>) {
  return (
    await graph<{ findTeamTime: Gap[] }>(
      'query($input:DispatchFindInput!){findTeamTime(input:$input){startsAt endsAt travelSeconds}}',
      { input }
    )
  ).findTeamTime;
}
const partsCache = new Map<string, Intl.DateTimeFormat>();
function localParts(instant: Date, zone: string) {
  let format = partsCache.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    });
    partsCache.set(zone, format);
  }
  const v = Object.fromEntries(format.formatToParts(instant).map((p) => [p.type, p.value]));
  return { day: v.year + '-' + v.month + '-' + v.day, minutes: Number(v.hour) * 60 + Number(v.minute) };
}
export function todayIn(zone: string) {
  return localParts(new Date(), zone).day;
}
export function minutesOf(instant: string, zone: string) {
  return localParts(new Date(instant), zone).minutes;
}
export function clock(minutes: number) {
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
}
export function timeText(instant: string, zone: string, locale = 'en-US') {
  return new Intl.DateTimeFormat(locale, { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(
    new Date(instant)
  );
}
export function dayLabel(day: string, options: Intl.DateTimeFormatOptions, locale = 'en-US') {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(
    new Date(day + 'T12:00:00Z')
  );
}
export function addDays(day: string, count: number) {
  const d = new Date(day + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + count);
  return d.toISOString().slice(0, 10);
}
export function dates(day: string, view: CalendarLayout, firstWeekday = 1) {
  if (view === 'map' || view === 'day') return [day];
  const base = view === 'month' ? day.slice(0, 7) + '-01' : day;
  const leadingDays = (new Date(base + 'T12:00Z').getUTCDay() + 7 - firstWeekday) % 7;
  const weekStart = addDays(base, -leadingDays);
  const n =
    view === 'week'
      ? 7
      : Math.ceil(
          (leadingDays +
            new Date(Number(base.slice(0, 4)), Number(base.slice(5, 7)), 0).getDate()) /
            7
        ) * 7;
  return Array.from({ length: n }, (_, i) => addDays(weekStart, i));
}
export function advance(day: string, view: CalendarLayout, direction: 1 | -1) {
  if (view !== 'month') return addDays(day, (view === 'week' ? 7 : 1) * direction);
  const d = new Date(day.slice(0, 7) + '-01T12:00Z');
  d.setUTCMonth(d.getUTCMonth() + direction);
  return d.toISOString().slice(0, 10);
}
export function instantAt(day: string, time: string, zone: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw new Error('Choose a valid day and time.');
  const wall = Date.parse(day + 'T' + time + ':00Z'),
    minutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  // Evaluate the offsets on both sides of a possible DST change. The earlier of two repeated instants wins.
  const offsets = new Set<number>();
  for (const shift of [-36, 0, 36]) {
    const sample = wall + shift * 3600000,
      local = localParts(new Date(sample), zone);
    offsets.add(Date.parse(local.day + 'T' + clock(local.minutes) + ':00Z') - sample);
  }
  for (const utc of [...offsets].map((offset) => wall - offset).sort((a, b) => a - b)) {
    const actual = localParts(new Date(utc), zone);
    if (actual.day === day && actual.minutes === minutes) return new Date(utc).toISOString();
  }
  throw new Error('That local time is skipped by daylight saving time. Choose another time.');
}
