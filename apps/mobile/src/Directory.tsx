import { t, stateLabel } from './locale';
import {RequestAiDraft} from './RequestAiDraft';
import {RequestPhotos} from "./field/RequestPhotos";
import { useEffect, useRef, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { View } from 'react-native';
import {
  getAddresses,
  getClients,
  getQuotes,
  createQuote,
  reusableCommand,
  type Client,
  type Place,
  type QuoteSummary,
  type StaffQuote,
} from './quotes';
import { Button, Heading, Input, Loading, Notice, s } from './ui';
import { describe } from './transport';
export function Directory({ open }: { open: (id: string, quote?: StaffQuote) => void }) {
  const [rows, setRows] = useState<QuoteSummary[]>([]),
    [more, setMore] = useState(false),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [newQuote, setNew] = useState(false);
  async function load(offset: number) {
    setBusy(true);
    setError('');
    try {
      const batch = await getQuotes(offset);
      setRows((prev) => (offset ? [...prev, ...batch] : batch));
      setMore(batch.length === 25);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load(0);
  }, []);
  if (newQuote) return <Create done={(q) => open(q.id, q)} cancel={() => setNew(false)} />;
  return (
    <View style={s.section}>
      <View style={s.between}>
        <Heading>{t('Quotes')}</Heading>
        <Button variant="primary" onPress={() => setNew(true)}>
          {t('New quote')}
        </Button>
      </View>
      <RequestAiDraft open={open}/>
      <RequestPhotos/>
      <Notice text={error} error />
      {!rows.length && !busy && !error && <Text style={s.small}>{t('No quotes yet.')}</Text>}
      {rows.map((q) => (
        <View key={q.id} style={[s.line, s.between]}>
          <View>
            <Text style={s.strong}>
              {t('Quote ')}
              {q.number}
            </Text>
            <Text style={s.small}>
              {q.clientName} · {stateLabel(q.status)}
            </Text>
          </View>
          <Button label={t('Open quote ') + q.number} onPress={() => open(q.id)}>
            {t('Open')}
          </Button>
        </View>
      ))}
      {busy ? (
        <Loading />
      ) : error ? (
        <Button onPress={() => load(rows.length)}>{t('Try again')}</Button>
      ) : more ? (
        <Button onPress={() => load(rows.length)}>{t('Load more quotes')}</Button>
      ) : null}
    </View>
  );
}
function Create({ done, cancel }: { done: (q: StaffQuote) => void; cancel: () => void }) {
  const key = useRef(reusableCommand());
  const [search, setSearch] = useState(''),
    [clients, setClients] = useState<Client[]>([]),
    [client, setClient] = useState<Client | null>(null),
    [places, setPlaces] = useState<Place[]>([]),
    [place, setPlace] = useState<string | null>(null),
    [loading, setLoading] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    const timer = setTimeout(() => {
      getClients(search)
        .then((r) => {
          if (current) setClients(r);
        })
        .catch((e) => {
          if (current) setError(describe(e));
        })
        .finally(() => {
          if (current) setLoading(false);
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      current = false;
    };
  }, [search]);
  useEffect(() => {
    let current = true;
    setPlaces([]);
    setPlace(null);
    if (!client) return;
    setLoading(true);
    getAddresses(client.id)
      .then((r) => {
        if (current) {
          setPlaces(r.properties);
          if (r.properties.length === 1) setPlace(r.properties[0].id);
        }
      })
      .catch((e) => {
        if (current) setError(describe(e));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [client]);
  return (
    <View style={s.section}>
      <Heading>{t('New quote')}</Heading>
      <Notice text={error} error />
      {client ? (
        <View style={s.stack}>
          <View style={s.between}>
            <Text style={s.strong}>{client.displayName}</Text>
            <Button onPress={() => setClient(null)}>{t('Change client')}</Button>
          </View>
          <Text style={s.small}>{t('Service property')}</Text>
          {places.map((p) => (
            <Button
              key={p.id}
              variant={p.id === place ? 'primary' : 'secondary'}
              onPress={() => setPlace(p.id)}
            >
              {p.label ?? p.addressLine}
            </Button>
          ))}
          <Button
            variant="primary"
            disabled={busy || loading}
            onPress={async () => {
              setBusy(true);
              setError('');
              try {
                done(await createQuote(client.id, place, key.current([client.id, place])));
              } catch (e) {
                setError(describe(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {t('Create draft')}
          </Button>
        </View>
      ) : (
        <>
          <Input
            label={t('Find a client')}
            value={search}
            onChangeText={setSearch}
            autoCapitalize="words"
          />
          {!loading && !clients.length && <Text style={s.small}>{t('No matching clients.')}</Text>}
          {clients.map((c) => (
            <View key={c.id} style={[s.between, s.line]}>
              <Text style={[s.p, { flex: 1 }]}>{c.displayName}</Text>
              <Button label={t('Select ') + c.displayName} onPress={() => setClient(c)}>
                {t('Select')}
              </Button>
            </View>
          ))}
        </>
      )}
      {loading && <Loading />}
      <Button onPress={cancel} disabled={busy}>
        {t('Cancel')}
      </Button>
    </View>
  );
}
