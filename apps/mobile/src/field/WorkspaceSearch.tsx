import { useEffect, useRef, useState } from 'react';
import { Linking, Platform, Text, View } from 'react-native';
import type { DayVisit } from '../../../../packages/contracts/src/field-offline';
import { Button, Heading, Input, Notice, s } from '../ui';
import { describe, graph } from '../transport';
import { t, stateLabel } from '../locale';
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
    stop.latitude != null && stop.longitude != null
      ? stop.latitude + ',' + stop.longitude
      : stop.address;
  const encoded = encodeURIComponent(to);
  return Platform.OS === 'ios'
    ? 'https://maps.apple.com/?daddr=' + encoded
    : 'https://www.google.com/maps/dir/?api=1&destination=' + encoded;
}
export function Directions({ stop }: { stop: Pick<Stop, 'address' | 'latitude' | 'longitude'> }) {
  const [error, setError] = useState('');
  return (
    <>
      <Button
        variant="text"
        onPress={() => {
          setError('');
          void Linking.openURL(destination(stop)).catch((e) => setError(describe(e)));
        }}
      >
        {t('Get directions')}
      </Button>
      <Notice text={error} error />
    </>
  );
}
export function WorkspaceSearch({
  online,
  today,
  cached,
  openVisit,
}: {
  online: boolean;
  today: string;
  cached: DayVisit[];
  openVisit: (id: string) => void;
}) {
  const [tab, setTab] = useState<'search' | 'itinerary' | null>(null),
    [search, setSearch] = useState(''),
    [day, setDay] = useState(today),
    [issue, setIssue] = useState(''),
    [pending, setPending] = useState(false);
  const [matches, setMatches] = useState<{ clients: Client[]; jobs: Job[] } | null>(null),
    [customer, setCustomer] = useState<CustomerDetail | null>(null),
    [job, setJob] = useState<JobDetail | null>(null),
    [stops, setStops] = useState<Stop[] | null>(null);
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
    setStops(null);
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
  function openTab(v: typeof tab) {
    reset();
    setTab(tab === v ? null : v);
  }
  return (
    <View style={s.stack}>
      <View style={s.row}>
        <Button variant="text" onPress={() => openTab('search')}>
          {t('Find clients and jobs')}
        </Button>
        <Button variant="text" onPress={() => openTab('itinerary')}>
          {t('Visit itinerary')}
        </Button>
      </View>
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
                    ? ' · ' +
                      new Intl.NumberFormat(undefined, {
                        style: 'currency',
                        currency: job.currency,
                      }).format(Number(l.unitPriceMinor) / 100)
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
      {tab === 'itinerary' && (
        <View style={s.panel}>
          <Heading small>{t('Visit itinerary')}</Heading>
          <Input
            label={t('Visit date (YYYY-MM-DD)')}
            value={day}
            onChangeText={(v) => {
              reset();
              setDay(v);
            }}
          />
          <Button
            disabled={pending || !day || (!online && day !== today)}
            onPress={() => {
              if (!online) {
                setStops(cached);
                return;
              }
              void load(
                async () =>
                  (
                    await graph<{ mobileItinerary: Stop[] }>(
                      'query($day:String!){mobileItinerary(day:$day){' + stopFields + '}}',
                      { day },
                    )
                  ).mobileItinerary,
                setStops,
              );
            }}
          >
            {t('Show visits')}
          </Button>
          {stops?.map((v) => (
            <View key={v.id} style={s.stack}>
              <Heading small>
                {(v.routePosition == null ? '' : v.routePosition + '. ') + v.title}
              </Heading>
              <Text>{v.clientName}</Text>
              <Text>{v.address}</Text>
              {!!v.instructions && <Text>{v.instructions}</Text>}
              <Directions stop={v} />
              {cached.some((c) => c.id === v.id) && (
                <Button onPress={() => openVisit(v.id)}>{t('Open visit')}</Button>
              )}
            </View>
          ))}
          {stops && !stops.length && <Text>{t('No assigned visits on this date.')}</Text>}
        </View>
      )}
      <Notice text={issue} error />
    </View>
  );
}
