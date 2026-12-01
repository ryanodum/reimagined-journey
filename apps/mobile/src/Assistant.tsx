import {useRef, useState, useEffect } from 'react';
import { FieldText as Text } from './FieldText';
import { TextInput, View } from 'react-native';
import * as Speech from 'expo-speech';
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from 'expo-speech-recognition';
import { Button, Heading, Notice, s } from './ui';
import { graph, type Viewer } from './transport';
import { fieldStorage } from './field/local';
import { snapshot } from './field/field-api';
import { t, currentLanguage } from './locale';

type Preview = { previewId: string; operation: string; arguments: Record<string, unknown> };
const operations = [
  ['recordInquiry', 'Create request'],
  ['createClient', 'Create client'],
  ['createProperty', 'Add property'],
  ['createQuote', 'Create quote'],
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
    [matches, setMatches] = useState<{ id: string; displayName: string }[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null),
    [listening, listen] = useState(false),
    [spoken, setSpoken] = useState(false),
    [busy, lock] = useState(false),
    [error, report] = useState(''),
    [result, reply] = useState('');
  const mounted=useRef(false);
  useEffect(() => {
    mounted.current=true;
    let active = true;
    void (async () => {
      const { store } = await fieldStorage(viewer);
      const snap = await snapshot(await store.installKey());
      if (active) setDevice(snap.deviceId);
    })().catch((e) => {
      if (active) report(String(e.message));
    });
    return () => {
      active = false;mounted.current=false;
      ExpoSpeechRecognitionModule.abort();
      void Speech.stop().catch(()=>{});
    };
  }, [viewer.tenantId, viewer.memberId]);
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
      report(e instanceof Error ? e.message : String(e));
    } finally {
      lock(false);
    }
  };
  const input = (label: string, v: string, set: (v: string) => void) => (
    <View>
      <Text style={s.p}>{t(label)}</Text>
      <TextInput
        accessibilityLabel={t(label)}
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
          {op !== 'createClient' && (
            <>
              {input('Find customer', term, setTerm)}
              <Button
                onPress={() =>
                  void run(async () => {
                    const r = await graph<{ clientDirectory: { id: string; displayName: string }[] }>(
                      'query($q:String!){clientDirectory(search:$q,limit:12){id displayName}}',
                      { q: term },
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
                    setClient(m.id);
                    setPreview(null);
                  }}
                >
                  {m.displayName}
                </Button>
              ))}
            </>
          )}
          {op === 'createQuote' && input('Unit price in minor units', price, setPrice)}
          {op === 'createProperty' && (
            <>
              {input('City', city, setCity)}
              {input('Country code', country, setCountry)}
            </>
          )}
        </>
      )}
      {input(
        mode === 'support'
          ? 'Support question'
          : op === 'createClient'
            ? 'Customer name'
            : op === 'createProperty'
              ? 'Street address'
              : op === 'createQuote'
                ? 'Quote item'
                : 'Request summary',
        text,
        (x) => {
          setText(x);
          setSpoken(false);
        },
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
        disabled={busy || !text.trim() || !device || (mode === 'work' && op !== 'createClient' && !client)}
        onPress={() =>
          void run(async () => {
            if (mode === 'support') {
              const name = spoken ? 'openSupportVoice' : 'askProductSupport',
                type = spoken ? 'SupportSpeechInput' : 'AssistantQuestion';
              const value = await graph<Record<string, { text: string }>>(
                'mutation($i:' + type + '!){' + name + '(input:$i)}',
                { i: { prompt: text, ...(spoken ? { deviceId: device } : {}) } },
              );
              if(!mounted.current)return;
              reply(value[name].text);
              if(spoken){
                await Speech.stop();
                if(mounted.current){
                  const max=Math.min(3000,Speech.maxSpeechInputLength || 3000);
                  for(let offset=0;offset<value[name].text.length;offset+=max)Speech.speak(value[name].text.slice(offset,offset+max),{language:currentLanguage()});
                }
              }
              return;
            }
            const args =
              op === 'createClient'
                ? { displayName: text, kind: 'person' }
                : op === 'createProperty'
                  ? { clientId: client, addressLine: text, city, countryCode: country }
                  : op === 'createQuote'
                    ? { clientId: client, lines: [{ name: text, quantity: '1', unitPriceMinor: price }] }
                    : { clientId: client, summary: text };
            const answer = await graph<{ previewMobileVoiceCommand: Preview }>(
              'mutation($i:VoiceProposal!){previewMobileVoiceCommand(input:$i)}',
              { i: { operation: op, deviceId: device, arguments: args } },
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
                const value = await graph<{ executeMobileVoiceCommand: { id: string } }>(
                  'mutation($i:VoiceConfirmation!){executeMobileVoiceCommand(input:$i)}',
                  { i: { deviceId: device, previewId: preview.previewId, confirm: true } },
                );
                reply(t('Saved record') + ' ' + value.executeMobileVoiceCommand.id);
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
      {result&&spoken&&mode==='support' ? <Button onPress={()=>void Speech.stop().catch(e=>report(String(e.message)))}>{t('Stop reading aloud')}</Button> : null}
    </View>
  );
}
