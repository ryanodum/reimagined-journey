import { f, FieldIcon, readableDay } from './FieldChrome';
import { useEffect, useRef, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import { Linking, Platform, Pressable, View } from 'react-native';
import type { DayVisit } from '../../../../packages/contracts/src/field-offline';
import { Button, colors, Heading, Input, Notice, s } from '../ui';
import { describe, graph } from '../transport';
import { money } from '../quotes';
import { t, currentLanguage, stateLabel } from '../locale';
type Stop = Pick<
  DayVisit,
  'id' | 'title' | 'address' | 'clientName' | 'latitude' | 'longitude' | 'routePosition' | 'instructions'
>;
type Client = { id: string; displayName: string };
type Job = {
  id: string;
  number: string;
  title: string;
  clientName: string;
  address: string;
  status: string;
};
type CustomerDetail = Client & {
  contacts: { displayName: string; methods: { kind: string; value: string }[] }[];
  properties: { addressLine: string; city: string }[];
};
type JobDetail = Job & {
  instructions: string;
  canPrice: boolean;
  currency: string;
  lines: { description: string; quantity: string; unitPriceMinor: string | null }[];
  visits: { id: string; day: string | null; state: string; instructions: string }[];
};
const stopFields = 'id title address clientName latitude longitude routePosition instructions';
function destination(stop: Pick<Stop, 'address' | 'latitude' | 'longitude'>) {
  const to =
    stop.latitude != null && stop.longitude != null ? stop.latitude + ',' + stop.longitude : stop.address;
  const encoded = encodeURIComponent(to);
  return Platform.OS === 'ios'
    ? 'https://maps.apple.com/?daddr=' + encoded
    : 'https://www.google.com/maps/dir/?api=1&destination=' + encoded;
}
export function Directions({
  stop,
  hero = false,
}: {
  stop: Pick<Stop, 'address' | 'latitude' | 'longitude'>;
  hero?: boolean;
}) {
  const [error, setError] = useState('');
  const go = () => {
    setError('');
    void Linking.openURL(destination(stop)).catch((e) => setError(describe(e)));
  };
  return (
    <>
      {hero ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('Get directions')}
          onPress={go}
          style={{
            minHeight: 48,
            borderWidth: 1,
            borderColor: '#847f73',
            borderRadius: 14,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
          }}
        >
          <FieldIcon name="Directions" />
          <Text style={[s.tool, { color: colors.paper }]}>{t('Directions')}</Text>
        </Pressable>
      ) : (
        <Button variant="text" onPress={go}>
          {t('Get directions')}
        </Button>
      )}
      <Notice text={error} error />
    </>
  );
}
export function WorkspaceSearch({
  online,
  today,
  cached,
  openVisit,
  mode, search, setSearch,
}: {
  search:string; setSearch:(v:string)=>void;
  online: boolean;
  mode: 'search' | 'itinerary';
  today: string;
  cached: DayVisit[];
  openVisit: (id: string) => void;
}) {
  const tab = mode;
  const [issue, setIssue] = useState(''),
    [pending, setPending] = useState(false);
  const [matches, setMatches] = useState<{ clients: Client[]; jobs: Job[] } | null>(null),
    [customer, setCustomer] = useState<CustomerDetail | null>(null),
    [job, setJob] = useState<JobDetail | null>(null);
  const seq = useRef(0);
  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );
  function reset() {
    seq.current++;
    setIssue('');
    setPending(false);
    setMatches(null);
    setCustomer(null);
    setJob(null);
  }
  async function load<T>(read: () => Promise<T>, save: (v: T) => void) {
    const n = ++seq.current;
    setPending(true);
    setIssue('');
    try {
      const d = await read();
      if (seq.current === n) save(d);
    } catch (e) {
      if (seq.current === n) setIssue(describe(e));
    } finally {
      if (seq.current === n) setPending(false);
    }
  }
  return (
    <View style={s.stack}>
      {tab === 'search' && (
        <View style={s.panel}>
          <Heading small>{t('Find clients and jobs')}</Heading>
          <Input
            label={t('Client, job or property')}
            value={search}
            onChangeText={(v) => {
              reset();
              setSearch(v);
            }}
          />
          <Button
            disabled={pending || !search.trim() || !online}
            onPress={() =>
              void load(
                async () =>
                  (
                    await graph<{ fieldWorkspace: { clients: Client[]; jobs: Job[] } }>(
                      'query($s:String!){fieldWorkspace(search:$s){clients{id displayName} jobs{id number title clientName address status}}}',
                      { s: search },
                    )
                  ).fieldWorkspace,
                setMatches,
              )
            }
          >
            {t('Search workspace')}
          </Button>
          {!online && <Text style={s.small}>{t('Search the workspace when online.')}</Text>}
          {matches?.clients.map((c) => (
            <Button
              variant="text"
              key={c.id}
              label={t('View client') + ' ' + c.displayName}
              disabled={pending || !online}
              onPress={() =>
                void load(
                  async () =>
                    (
                      await graph<{ clientDetail: CustomerDetail }>(
                        'query($id:ID!){clientDetail(clientId:$id){id displayName contacts{displayName methods{kind value}} properties{addressLine city}}}',
                        { id: c.id },
                      )
                    ).clientDetail,
                  (x) => {
                    setJob(null);
                    setCustomer(x);
                  },
                )
              }
            >
              {c.displayName}
            </Button>
          ))}
          {matches?.jobs.map((j) => (
            <Button
              variant="text"
              key={j.id}
              label={t('View job') + ' ' + j.title}
              disabled={pending || !online}
              onPress={() =>
                void load(
                  async () =>
                    (
                      await graph<{ job: JobDetail }>(
                        'query($id:ID!){job(id:$id){id title number clientName address status instructions canPrice currency lines{description quantity unitPriceMinor} visits{id day state instructions}}}',
                        { id: j.id },
                      )
                    ).job,
                  (x) => {
                    setCustomer(null);
                    setJob(x);
                  },
                )
              }
            >
              {'#' + j.number + ' · ' + j.title}
            </Button>
          ))}
          {matches && !matches.jobs.length && !matches.clients.length && (
            <Text>{t('No matching accessible records.')}</Text>
          )}
          {customer && (
            <>
              <Heading small>{customer.displayName}</Heading>
              {customer.properties.map((p, i) => (
                <Text key={i}>
                  {p.addressLine}, {p.city}
                </Text>
              ))}
              {customer.contacts.map((c, i) => (
                <View key={i}>
                  <Text style={s.strong}>{c.displayName}</Text>
                  {c.methods.map((m, j) => (
                    <Text key={j}>{m.value}</Text>
                  ))}
                </View>
              ))}
            </>
          )}
          {job && (
            <View style={s.stack}>
              <Heading small>{job.title}</Heading>
              <Text>
                {job.clientName} · {stateLabel(job.status)}
              </Text>
              <Text>{job.address}</Text>
              {!!job.instructions && <Text>{job.instructions}</Text>}
              {job.lines.map((l, i) => (
                <Text key={i}>
                  {l.description}
                  {job.canPrice && l.unitPriceMinor != null
                    ? ' · ' + money(l.unitPriceMinor, job.currency)
                    : ''}
                </Text>
              ))}
              {job.visits.map((v) => (
                <View key={v.id}>
                  <Text>
                    {v.day ?? t('Unscheduled')} · {stateLabel(v.state)}
                  </Text>
                  {cached.some((c) => c.id === v.id) && (
                    <Button onPress={() => openVisit(v.id)}>{t('Open visit')}</Button>
                  )}
                </View>
              ))}
            </View>
          )}
        </View>
      )}
      {mode === 'search' && cached.length > 0 && (
        <View style={f.section}>
          <Heading small>{t('Clients on today’s route')}</Heading>
          <View style={f.list}>
            {cached
              .filter(
                (v) =>
                  !search.trim() ||
                  (v.clientName + ' ' + v.address)
                    .toLocaleLowerCase()
                    .includes(search.trim().toLocaleLowerCase()),
              )
              .map((v, index) => (
                <Pressable
                  key={v.id}
                  accessibilityRole="button"
                  accessibilityLabel={t('Open ') + v.title}
                  onPress={() => openVisit(v.id)}
                  style={[f.listRow, { borderTopWidth: index ? 1 : 0, borderColor: colors.rule }]}
                >
                  <View style={f.details}>
                    <Text style={s.strong}>{v.clientName}</Text>
                    <Text style={s.small}>{v.address}</Text>
                  </View>
                </Pressable>
              ))}
          </View>
        </View>
      )}
      {tab === 'itinerary' && (
        <Itinerary today={today} online={online} cached={cached} openVisit={openVisit} />
      )}
      <Notice text={issue} error />
    </View>
  );
}

function Itinerary({
  today,
  online,
  cached,
  openVisit,
}: {
  today: string;
  online: boolean;
  cached: DayVisit[];
  openVisit: (id: string) => void;
}) {
  const [day, choose] = useState(today),
    [start, setStart] = useState(today),
    [stops, setStops] = useState<Stop[] | null>(null),
    [issue, setIssue] = useState(''),
    [revision, refresh] = useState(0),
    [calendar, setCalendar] = useState(false),
    [dateText, setDateText] = useState(today);
  const dateAt = (from: string, i: number) =>
    new Date(Date.parse(from + 'T12:00:00Z') + i * 86400000).toISOString().slice(0, 10);
  useEffect(() => {
    let live = true;
    setIssue('');
    setStops(null);
    if (online)
      graph<{ mobileItinerary: Stop[] }>('query($d:String!){mobileItinerary(day:$d){' + stopFields + '}}', {
        d: day,
      })
        .then((r) => {
          if (live) setStops(r.mobileItinerary);
        })
        .catch((e) => {
          if (live) setIssue(describe(e));
        });
    return () => {
      live = false;
    };
  }, [day, online, revision]);
  function pick(day: string, moveWindow = false) {
    choose(day);
    setDateText(day);
    if (moveWindow) setStart(day);
  }
  const records = online ? stops : day === today ? cached : null;
  return (
    <View style={s.stack}>
      <View style={{ flexDirection: 'row', gap: 5 }}>
        {Array.from({ length: 5 }, (_, i) => dateAt(start, i)).map((d) => (
          <Pressable
            key={d}
            accessibilityRole="button"
            accessibilityLabel={readableDay(d)}
            accessibilityState={{ selected: day === d, disabled: !online && d !== today }}
            disabled={!online && d !== today}
            onPress={() => pick(d)}
            style={[
              f.list,
              {
                minHeight: 68,
                flex: 1,
                alignItems: 'center',
                justifyContent: 'center',
                gap: 3,
                backgroundColor: day === d ? colors.ink : colors.paper,
                opacity: !online && d !== today ? 0.45 : 1,
              },
            ]}
          >
            <Text style={[s.small, { color: day === d ? colors.paper : colors.muted }]}>
              {new Date(d + 'T12:00:00Z').toLocaleDateString(currentLanguage(), {
                weekday: 'short',
                timeZone: 'UTC',
              })}
            </Text>
            <Text style={[s.h2, { color: day === d ? colors.paper : colors.ink }]}>
              {Number(d.slice(-2))}
            </Text>
          </Pressable>
        ))}
      </View>
      <View style={f.headerRow}>
        <Heading small>{readableDay(day)}</Heading>
        <Button variant="text" onPress={() => setCalendar(!calendar)}>
          {t('Change date')}
        </Button>
      </View>
      {calendar && (
        <View style={s.panel}>
          <Input label={t('Visit date (YYYY-MM-DD)')} value={dateText} onChangeText={setDateText} />
          <Button
            disabled={
              !/^\d{4}-\d{2}-\d{2}$/.test(dateText) ||
              !Number.isFinite(Date.parse(dateText + 'T12:00:00Z')) ||
              (!online && dateText !== today)
            }
            onPress={() => {
              pick(dateText, true);
              setCalendar(false);
            }}
          >
            {t('Show visits')}
          </Button>
        </View>
      )}
      <Notice text={issue} error />
      {records ? (
        <View style={f.list}>
          {records.length ? (
            records.map((stop, index) => (
              <View
                key={stop.id}
                style={[s.stack, { padding: 14, borderTopWidth: index ? 1 : 0, borderColor: colors.rule }]}
              >
                <View style={f.headerRow}>
                  <View style={f.details}>
                    <Text style={s.strong}>{stop.title}</Text>
                    <Text style={s.small}>{stop.clientName}</Text>
                  </View>
                  <Text style={s.small}>{stop.routePosition ?? index + 1}</Text>
                </View>
                <Text style={s.small}>{stop.address}</Text>
                <View style={s.row}>
                  <Directions stop={stop} />
                  {cached.some((v) => v.id === stop.id) && (
                    <Button onPress={() => openVisit(stop.id)}>{t('Open visit')}</Button>
                  )}
                </View>
              </View>
            ))
          ) : (
            <View style={f.listRow}>
              <Text style={s.p}>{t('No assigned visits on this date.')}</Text>
            </View>
          )}
        </View>
      ) : (
        <Text style={s.small}>
          {t(
            online
              ? issue
                ? 'Unable to load this day.'
                : 'Loading…'
              : 'Only today’s visits are saved on this phone.',
          )}
        </Text>
      )}
      {online && (
        <Button disabled={stops === null && !issue} variant="text" onPress={() => refresh((r) => r + 1)}>
          {t('Refresh itinerary')}
        </Button>
      )}
    </View>
  );
}
