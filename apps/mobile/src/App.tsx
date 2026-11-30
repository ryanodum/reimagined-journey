import { t, stateLabel, useLanguage, bindLanguage } from './locale';
import { LanguageMenu } from './LanguageMenu';
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import {
  AppState,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Approval } from './Approval';
import { Expenses } from './Expenses';
import { Directory } from './Directory';
import {MobileAssistant} from './Assistant';
import { FieldDay } from './field/FieldDay';
import { Draft, type Page } from './Draft';
import {
  convert,
  getAddresses,
  getQuote,
  reusableCommand,
  type Place,
  type StaffQuote,
} from './quotes';
import { request, describe, login, logout, restore, type Viewer } from './transport';
import { Button, Heading, Input, Loading, Notice, colors, s, serif } from './ui';

export default function App() {
  return (
    <SafeAreaProvider>
      <Frame />
    </SafeAreaProvider>
  );
}
function Frame() {
  useLanguage();
  useEffect(() => {
    if (Platform.OS === 'web' && 'serviceWorker' in navigator) {
      void navigator.serviceWorker.register('/field-sw.js').catch(() => {});
    }
  }, []);
  const [workspace, setWorkspace] = useState<'quotes' | 'field' | 'expenses' | 'assistant'>(
    Platform.OS === 'web' && !navigator.onLine ? 'field' : 'quotes'
  );
  const [viewer, setViewer] = useState<Viewer | null>(null),
    [starting, setStarting] = useState(true),
    [quote, setQuote] = useState<StaffQuote | null>(null),
    [opening, setOpening] = useState(false),
    [error, setError] = useState(''),
    [page, setPage] = useState<Page>('Items'),
    [dismiss, setDismiss] = useState(false),
    [dirty, setDirty] = useState(false),
    [ink, setInk] = useState(false),
    [notice, setNotice] = useState(''),
    [epoch, setEpoch] = useState(0),
    [client, setClient] = useState(''),
    [properties, setProperties] = useState<Place[]>([]),
    [property, setProperty] = useState<string | null>(null),
    [converting, setConverting] = useState(false);
  useEffect(() => {
    void bindLanguage(viewer);
  }, [viewer?.tenantId, viewer?.memberId]);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null),
    key = useRef(reusableCommand());
  useEffect(() => {
    let active = true;
    restore()
      .then((v) => {
        if (active) {
          setViewer(v);
          setStarting(false);
        }
      })
      .catch((e) => {
        if (active) {
          setStarting(false);
          setError(describe(e));
        }
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!viewer || Platform.OS === 'web') return;
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active')
        void restore()
          .then((v) => {
            if (!v) {
              setViewer(null);
              setQuote(null);
            }
          })
          .catch((e) => setError(describe(e)));
    });
    return () => listener.remove();
  }, [viewer]);
  const [showExpenses,setShowExpenses]=useState(false);
  useEffect(()=>{let live=true;setShowExpenses(false);if(viewer)request<{available:boolean}>('/v1/expenses/access','GET').then(v=>{if(live)setShowExpenses(v.available)}).catch(()=>{});return ()=>{live=false};},[viewer?.memberId,viewer?.tenantId]);
  const clientId = quote?.clientId,
    propertyId = quote?.propertyId;
  useEffect(() => {
    let current = true;
    setClient('');
    setProperties([]);
    setProperty(propertyId ?? null);
    if (clientId)
      getAddresses(clientId)
        .then((r) => {
          if (current) {
            setClient(r.displayName);
            setProperties(r.properties);
            if (!propertyId && r.properties.length === 1) setProperty(r.properties[0].id);
          }
        })
        .catch((e) => {
          if (current) setError(describe(e));
        });
    return () => {
      current = false;
    };
  }, [clientId, propertyId]);
  function top() {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }
  function accept(q: StaffQuote, text: string) {
    setQuote(q);
    setDirty(false);
    setDismiss(false);
    setError('');
    setNotice(text);
    setEpoch((e) => e + 1);
    top();
  }
  async function open(id: string, loaded?: StaffQuote) {
    setError('');
    setNotice('');
    setOpening(true);
    try {
      accept(loaded ?? (await getQuote(id)), '');
      setPage('Items');
    } catch (e) {
      setError(describe(e));
    } finally {
      setOpening(false);
    }
  }
  function leave() {
    setQuote(null);
    setDirty(false);
    setDismiss(false);
    setError('');
    setNotice('');
    setInk(false);
    top();
  }
  async function signout() {
    setError('');
    try {
      await logout();
    } catch (e) {
      setError(describe(e));
    } finally {
      setViewer(null);
      leave();
    }
  }
  const tabs: Page[] = ['Details', 'Items', 'Proposal', 'Approve'];
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.forest }}>
      <StatusBar barStyle="light-content" />
      <KeyboardAvoidingView
        style={{ flex: 1, backgroundColor: '#f3f5f2' }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={{ backgroundColor: colors.forest }}>
          <View
            style={{
              maxWidth: 650,
              width: '100%',
              alignSelf: 'center',
              height: 61,
              paddingHorizontal: 16,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            {quote ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('Back to quotes')}
                onPress={() => (dirty ? setDismiss(true) : leave())}
                style={{ paddingVertical: 10 }}
              >
                <Text style={{ color: 'white', fontSize: 15 }}>{t('‹ Quotes')}</Text>
              </Pressable>
            ) : (
              <View style={{ width: 50 }} />
            )}
            <Text style={{ fontFamily: serif, fontWeight: 'bold', fontSize: 25, color: 'white' }}>
              Fieldwork.
            </Text>
            {viewer && !quote ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('Sign out')}
                onPress={signout}
              >
                <Text style={{ color: 'white', fontSize: 14 }}>{t('Sign out')}</Text>
              </Pressable>
            ) : (
              <View style={{ width: 50 }} />
            )}
          </View>
        </View>
        <ScrollView
          ref={scroll}
          scrollEnabled={!ink}
          keyboardShouldPersistTaps="handled"
          style={{ width: '100%', maxWidth: 650, alignSelf: 'center', backgroundColor: 'white' }}
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingTop: 14,
            paddingBottom: 45,
            flexGrow: 1,
          }}
        >
          <LanguageMenu />
          <Notice text={error} error />
          <Notice text={notice} />
          {starting || opening ? (
            <Loading />
          ) : !viewer ? (
            <Login signed={setViewer} />
          ) : !quote ? (
            <>
              <View style={s.row}>
                <Button
                  onPress={() => setWorkspace('quotes')}
                  variant={workspace === 'quotes' ? 'primary' : 'text'}
                >
                  {t('Quotes')}
                </Button>
                <Button
                  onPress={() => setWorkspace('field')}
                  variant={workspace === 'field' ? 'primary' : 'text'}
                >
                  {t('Field day')}
                </Button>
                <Button onPress={()=>setWorkspace('assistant')} variant={workspace==='assistant'?'primary':'text'}>{t('Assistant')}</Button>
                {showExpenses&&<Button onPress={()=>setWorkspace('expenses')} variant={workspace==='expenses'?'primary':'text'}>{t('Expenses')}</Button>}
              </View>
              {workspace === 'quotes' ? (
                <Directory open={open} />
              ) : workspace==='assistant'?<MobileAssistant viewer={viewer}/>:workspace==='expenses'?<Expenses/>: (
                <FieldDay viewer={viewer} drawing={setInk} />
              )}
            </>
          ) : (
            <View style={s.stack}>
              <Heading>
                {quote.label || t('Quote')} {quote.number}
              </Heading>
              <View style={s.row}>
                <Text
                  style={{
                    backgroundColor: '#f8ecd7',
                    color: colors.amber,
                    fontWeight: '600',
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    borderRadius: 13,
                  }}
                >
                  {stateLabel(quote.status).replace(/^./, (letter) => letter.toUpperCase())}
                </Text>
                <Text style={s.small}>{client || quote.clientName}</Text>
              </View>
              {dismiss && (
                <View style={s.panel}>
                  <Text style={s.p}>{t('Discard unsaved changes?')}</Text>
                  <View style={s.row}>
                    <Button onPress={() => setDismiss(false)}>{t('Keep editing')}</Button>
                    <Button onPress={leave}>{t('Discard changes')}</Button>
                  </View>
                </View>
              )}
              {quote.status === 'approved' && (
                <View style={s.panel}>
                  <Text style={s.strong}>{t('Approved quote')}</Text>
                  {!quote.propertyId &&
                    properties.map((p) => (
                      <Button
                        key={p.id}
                        variant={property === p.id ? 'primary' : 'secondary'}
                        onPress={() => setProperty(p.id)}
                      >
                        {p.label ?? p.addressLine}
                      </Button>
                    ))}
                  <Button
                    variant="primary"
                    disabled={converting || !property}
                    onPress={async () => {
                      setError('');
                      setConverting(true);
                      try {
                        const r = await convert(
                          quote,
                          property,
                          key.current([quote.id, quote.revision, property])
                        );
                        accept(await getQuote(quote.id), t('Converted to job ') + r.jobId + '.');
                        setPage('Details');
                      } catch (e) {
                        setError(describe(e));
                      } finally {
                        setConverting(false);
                      }
                    }}
                  >
                    {t('Convert to job')}
                  </Button>
                </View>
              )}
              <View
                accessibilityRole="tablist"
                style={{
                  flexDirection: 'row',
                  borderBottomColor: colors.rule,
                  borderBottomWidth: 1,
                }}
              >
                {tabs.map((tab) => (
                  <Pressable
                    key={tab}
                    accessibilityRole="tab"
                    aria-selected={page === tab}
                    accessibilityLabel={t(tab)}
                    accessibilityState={{ selected: page === tab }}
                    style={{
                      flex: 1,
                      alignItems: 'center',
                      paddingVertical: 12,
                      borderBottomWidth: 3,
                      borderBottomColor: page === tab ? '#73a66d' : 'transparent',
                    }}
                    onPress={() => {
                      if (dirty && tab === 'Approve') {
                        setError(t('Save your changes before reviewing the quote for signature.'));
                        return;
                      }
                      setPage(tab);
                      setError('');
                      setNotice('');
                      top();
                    }}
                  >
                    <Text
                      style={{
                        color: page === tab ? colors.forest : colors.muted,
                        fontSize: 15,
                        fontWeight: page === tab ? '700' : '500',
                      }}
                    >
                      {t(tab)}
                    </Text>
                  </Pressable>
                ))}
              </View>
              {page === 'Approve' ? (
                <Approval
                  key={quote.id + '-' + epoch}
                  q={quote}
                  drawing={setInk}
                  reload={async () =>
                    accept(
                      await getQuote(quote.id),
                      t('Latest revision loaded. Review the quote again.')
                    )
                  }
                  approved={async () => {
                    accept(await getQuote(quote.id), t('Approval recorded.'));
                    setPage('Details');
                  }}
                />
              ) : (
                <Draft
                  key={quote.id + '-' + epoch}
                  q={quote}
                  admin={['owner', 'admin'].includes(viewer.roleKey)}
                  page={page}
                  adopt={accept}
                  dirtyChanged={setDirty}
                />
              )}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
function Login({ signed }: { signed: (v: Viewer) => void }) {
  const [workspace, setWorkspace] = useState(''),
    [email, setEmail] = useState(''),
    [password, setPassword] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function submit() {
    setBusy(true);
    setError('');
    try {
      signed(await login(workspace.trim(), email.trim(), password));
      setPassword('');
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={s.section}>
      <Heading>{t('Sign in')}</Heading>
      <Text style={s.p}>{t('Open your field workspace.')}</Text>
      <Notice text={error} error />
      <Input
        label={t('Workspace ID')}
        value={workspace}
        onChangeText={setWorkspace}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <Input
        label={t('Email')}
        value={email}
        onChangeText={setEmail}
        keyboardType="email-address"
        autoComplete="email"
        autoCapitalize="none"
      />
      <Input
        label={t('Password')}
        value={password}
        onChangeText={setPassword}
        secureTextEntry
        autoComplete="current-password"
        onSubmitEditing={submit}
      />
      <Button
        variant="primary"
        disabled={busy || !workspace || !email || !password}
        onPress={submit}
      >
        {busy ? t('Signing in…') : t('Sign in')}
      </Button>
    </View>
  );
}
