import { useRef, useState, useEffect } from 'react';
import { FieldText as Text } from './FieldText';
import { TextInput, View } from 'react-native';
import * as Speech from 'expo-speech';
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from 'expo-speech-recognition';
import { Button, Heading, Notice, s } from './ui';
import { fromMoney } from './quotes';
import { graph, describe, type Viewer } from './transport';
import { fieldStorage } from './field/local';
import { snapshot } from './field/field-api';
import { t, currentLanguage } from './locale';

type Property = {
  id: string;
  revision: number;
  addressLine: string;
  city: string;
  region: string | null;
  postalCode: string | null;
  countryCode: string;
  latitude: number | null;
  longitude: number | null;
};
type Detail = { id: string; displayName: string; revision: number; kind: string; properties: Property[] };
type Preview = { previewId: string; operation: string; arguments: Record<string, unknown> };
const operations = [
  ['recordInquiry', 'Create request'],
  ['createClient', 'Create client'],
  ['createProperty', 'Add property'],
  ['createQuote', 'Create quote'],
  ['editClient', 'Edit client'],
  ['updateProperty', 'Edit property'],
  ['sendStaffText', 'Send customer text'],
] as const;
export function MobileAssistant({ viewer }: { viewer: Viewer }) {
  const admin = ['owner', 'admin'].includes(viewer.roleKey),
    [mode, choose] = useState(admin ? 'work' : 'support'),
    [op, setOp] = useState<string>('recordInquiry');
  const [device, setDevice] = useState(''),
    [text, setText] = useState(''),
    [price, setPrice] = useState(''),
    [city, setCity] = useState(''),
    [country, setCountry] = useState('US'),
    [client, setClient] = useState(''),
    [term, setTerm] = useState(''),
    [businessFilter, setBusinessFilter] = useState(''),
    [kind, setKind] = useState('clients'),
    [sessionId, setSessionId] = useState<string | null>(null),
    [detail, setDetail] = useState<Detail | null>(null),
    [recordRefresh, refreshRecord] = useState(0),
    [property, setProperty] = useState<Property | null>(null),
    [threads, setThreads] = useState<{ id: string; remote: string; name: string | null }[]>([]),
    [thread, setThread] = useState(''),
    [matches, setMatches] = useState<{ id: string; displayName: string }[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null),
    [listening, listen] = useState(false),
    [spoken, setSpoken] = useState(false),
    [busy, lock] = useState(false),
    [error, report] = useState(''),
    [result, reply] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let active = true;
    void (async () => {
      const { store } = await fieldStorage(viewer);
      const snap = await snapshot(await store.installKey());
      if (active) setDevice(snap.deviceId);
    })().catch((e) => {
      if (active) report(describe(e));
    });
    return () => {
      active = false;
      mounted.current = false;
      ExpoSpeechRecognitionModule.abort();
      void Speech.stop().catch(() => {});
    };
  }, [viewer.tenantId, viewer.memberId]);
  useEffect(() => {
    let live = true;
    setDetail(null);
    if (client && (op === 'editClient' || op === 'updateProperty')) {
      graph<{ clientDetail: Detail }>(
        'query($id:ID!){clientDetail(clientId:$id){id displayName kind revision properties{id revision addressLine city region postalCode countryCode latitude longitude}}}',
        { id: client }
      )
        .then((r) => {
          if (live) {
            setDetail(r.clientDetail);
            setProperty((previous) => r.clientDetail.properties.find((item) => item.id === previous?.id) ?? null);
          }
        })
        .catch((e) => {
          if (live) report(describe(e));
        });
    }
    return () => {
      live = false;
    };
  }, [client, op, recordRefresh]);
  useSpeechRecognitionEvent('start', () => listen(true));
  useSpeechRecognitionEvent('end', () => listen(false));
  useSpeechRecognitionEvent('result', (event) => {
    if (event.results[0]?.transcript) {
      setText(event.results[0].transcript);
      setSpoken(true);
      setPreview(null);
    }
  });
  useSpeechRecognitionEvent('error', (e) => {
    listen(false);
    report(e.message);
  });
  const run = async (f: () => Promise<void>) => {
    lock(true);
    report('');
    try {
      await f();
    } catch (e) {
      report(describe(e));
    } finally {
      lock(false);
    }
  };
  const input = (label: string, v: string, set: (v: string) => void) => (
    <View>
      <Text style={s.p}>{t(label)}</Text>
      <TextInput
        accessibilityLabel={t(label)}
        keyboardType={label === 'Unit price' ? 'decimal-pad' : 'default'}
        value={v}
        onChangeText={(x) => {
          set(x);
          setPreview(null);
        }}
        style={{ borderWidth: 1, borderRadius: 6, padding: 10 }}
      />
    </View>
  );
  return (
    <View style={s.stack}>
      <Heading>{t('Assistant')}</Heading>
      {admin && (
        <View style={s.row}>
          <Button
            onPress={() => {
              choose('work');
              setPreview(null);
              reply('');
            }}
          >
            {t('Business command')}
          </Button>
          <Button
            onPress={() => {
              choose('business');
              setPreview(null);
              reply('');
            }}
          >
            {t('Business assistant')}
          </Button>
          <Button
            onPress={() => {
              choose('support');
              setPreview(null);
              reply('');
            }}
          >
            {t('Product support')}
          </Button>
        </View>
      )}
      {mode === 'work' && (
        <>
          <Heading small>{t('Action')}</Heading>
          <View style={s.row}>
            {operations.map(([key, label]) => (
              <Button
                key={key}
                variant={op === key ? 'primary' : 'text'}
                onPress={() => {
                  setOp(key);
                  setPreview(null);
                }}
              >
                {t(label)}
              </Button>
            ))}
          </View>
          {op === 'sendStaffText' && (
            <>
              {input('Find conversation', term, setTerm)}
              <Button
                onPress={() =>
                  void run(async () => {
                    const r = await graph<{
                      searchMessageThreads: { id: string; remote: string; name: string | null }[];
                    }>('query($q:String!){searchMessageThreads(search:$q,limit:30){id remote name}}', {
                      q: term,
                    });
                    setThreads(r.searchMessageThreads);
                  })
                }
              >
                {t('Find conversation')}
              </Button>
              {threads.map((th) => (
                <Button
                  key={th.id}
                  variant={thread === th.id ? 'primary' : 'text'}
                  onPress={() => {
                    setThread(th.id);
                    setPreview(null);
                  }}
                >
                  {th.name ? th.name + ' · ' + th.remote : th.remote}
                </Button>
              ))}
            </>
          )}
          {!['createClient', 'sendStaffText'].includes(op) && (
            <>
              {input('Find customer', term, setTerm)}
              <Button
                onPress={() =>
                  void run(async () => {
                    const r = await graph<{ clientDirectory: { id: string; displayName: string }[] }>(
                      'query($q:String!){clientDirectory(search:$q,limit:12){id displayName}}',
                      { q: term }
                    );
                    setMatches(r.clientDirectory);
                  })
                }
              >
                {t('Find customer')}
              </Button>
              {matches.map((m) => (
                <Button
                  key={m.id}
                  variant={client === m.id ? 'primary' : 'text'}
                  onPress={() => {
                    setProperty(null);
                    setClient(m.id);
                    setPreview(null);
                  }}
                >
                  {m.displayName}
                </Button>
              ))}
            </>
          )}
          {op === 'updateProperty' &&
            detail?.properties.map((item) => (
              <Button
                key={item.id}
                variant={property?.id === item.id ? 'primary' : 'text'}
                onPress={() => {
                  setProperty(item);
                  setCity(item.city);
                  setCountry(item.countryCode);
                  setText(item.addressLine);
                  setSpoken(false);
                  setPreview(null);
                }}
              >
                {item.addressLine}
              </Button>
            ))}
          {op === 'createQuote' && input('Unit price', price, setPrice)}
          {['createProperty', 'updateProperty'].includes(op) && (
            <>
              {input('City', city, setCity)}
              {input('Country code', country, setCountry)}
            </>
          )}
        </>
      )}
      {mode === 'business' && (
        <>
          <Heading small>{t('Records')}</Heading>
          <View style={s.row}>
            {['clients', 'properties', 'requests', 'quotes', 'jobs', 'invoices', 'employees'].map((k) => (
              <Button
                key={k}
                variant={kind === k ? 'primary' : 'text'}
                onPress={() => {
                  if (k !== kind) setBusinessFilter('');
                  setKind(k);
                  setSessionId(null);
                  reply('');
                }}
              >
                {t(k)}
              </Button>
            ))}
          </View>
          {input('Filter records', businessFilter, setBusinessFilter)}
        </>
      )}
      {input(
        mode === 'support'
          ? 'Support question'
          : mode === 'business'
            ? 'Business question'
            : op === 'sendStaffText'
              ? 'Customer message'
              : ['createClient', 'editClient'].includes(op)
                ? 'Customer name'
                : ['createProperty', 'updateProperty'].includes(op)
                  ? 'Street address'
                  : op === 'createQuote'
                    ? 'Quote item'
                    : 'Request summary',
        text,
        (x) => {
          setText(x);
          setSpoken(false);
        }
      )}
      <Button
        onPress={() =>
          void run(async () => {
            if (listening) {
              ExpoSpeechRecognitionModule.stop();
              return;
            }
            if (!ExpoSpeechRecognitionModule.isRecognitionAvailable())
              throw new Error(t('Speech recognition is unavailable on this device.'));
            const r = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
            if (!r.granted) throw new Error(t('Microphone permission is required.'));
            ExpoSpeechRecognitionModule.start({
              lang: currentLanguage() === 'es' ? 'es-US' : 'en-US',
              interimResults: true,
              continuous: false,
            });
          })
        }
      >
        {t(listening ? 'Stop listening' : 'Dictate')}
      </Button>
      <Button
        disabled={
          busy ||
          !text.trim() ||
          (mode === 'support' && spoken && !device) ||
          (mode === 'work' &&
            (!device ||
              (op === 'sendStaffText' ? !thread : op !== 'createClient' && !client) ||
              (op === 'editClient' && !detail) ||
              (op === 'updateProperty' && !property)))
        }
        onPress={() =>
          void run(async () => {
            if (mode === 'business') {
              const r = await graph<{ askBusinessAssistant: { text: string; sessionId: string } }>(
                'mutation($i:AssistantQuestion!){askBusinessAssistant(input:$i)}',
                { i: { kind, prompt: text, search: businessFilter, sessionId } }
              );
              if (mounted.current) {
                setSessionId(r.askBusinessAssistant.sessionId);
                reply(r.askBusinessAssistant.text);
              }
              return;
            }
            if (mode === 'support') {
              const name = spoken ? 'openSupportVoice' : 'askProductSupport',
                type = spoken ? 'SupportSpeechInput' : 'AssistantQuestion';
              const value = await graph<Record<string, { text: string }>>(
                'mutation($i:' + type + '!){' + name + '(input:$i)}',
                { i: { prompt: text, ...(spoken ? { deviceId: device } : {}) } }
              );
              if (!mounted.current) return;
              reply(value[name].text);
              if (spoken) {
                await Speech.stop();
                if (mounted.current) {
                  const max = Math.min(3000, Speech.maxSpeechInputLength || 3000);
                  for (let offset = 0; offset < value[name].text.length; offset += max)
                    Speech.speak(value[name].text.slice(offset, offset + max), {
                      language: currentLanguage(),
                    });
                }
              }
              return;
            }
            const args =
              op === 'sendStaffText'
                ? { threadId: thread, body: text }
                : op === 'editClient' && detail
                  ? {
                      clientId: client,
                      expectedRevision: detail.revision,
                      kind: detail.kind,
                      displayName: text,
                    }
                  : op === 'updateProperty' && property
                    ? {
                        clientId: client,
                        propertyId: property.id,
                        expectedRevision: property.revision,
                        addressLine: text,
                        city,
                        countryCode: country,
                        region: property.region,
                        postalCode: property.postalCode,
                        latitude: property.latitude,
                        longitude: property.longitude,
                      }
                    : op === 'createClient'
                      ? { displayName: text, kind: 'person' }
                      : op === 'createProperty'
                        ? { clientId: client, addressLine: text, city, countryCode: country }
                        : op === 'createQuote'
                          ? {
                              clientId: client,
                              lines: [{ name: text, quantity: '1', unitPriceMinor: fromMoney(price) }],
                            }
                          : { clientId: client, summary: text };
            const answer = await graph<{ previewMobileVoiceCommand: Preview }>(
              'mutation($i:VoiceProposal!){previewMobileVoiceCommand(input:$i)}',
              { i: { operation: op, deviceId: device, arguments: args } }
            );
            setPreview(answer.previewMobileVoiceCommand);
            reply('');
          })
        }
      >
        {t(mode === 'work' ? 'Review command' : 'Send question')}
      </Button>
      {!!preview && (
        <View style={s.section}>
          <Heading small>{t('Review command')}</Heading>
          <Text style={s.p}>
            {t(operations.find((o) => o[0] === preview.operation)?.[1] ?? preview.operation)} · {text}
          </Text>
          <Button
            disabled={busy}
            onPress={() =>
              void run(async () => {
                await graph<{ executeMobileVoiceCommand: { id: string } }>(
                  'mutation($i:VoiceConfirmation!){executeMobileVoiceCommand(input:$i)}',
                  { i: { deviceId: device, previewId: preview.previewId, confirm: true } }
                );
                reply(t('Changes saved.'));
                if (op === 'editClient' || op === 'updateProperty') refreshRecord((n) => n + 1);
                setPreview(null);
              })
            }
          >
            {t('Confirm command')}
          </Button>
        </View>
      )}
      <Notice text={error} error />
      <Notice text={result} />
      {result && spoken && mode === 'support' ? (
        <Button onPress={() => void Speech.stop().catch((e) => report(describe(e)))}>
          {t('Stop reading aloud')}
        </Button>
      ) : null}
    </View>
  );
}
