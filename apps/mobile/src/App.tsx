import { useFonts } from 'expo-font';
import { fieldworkFonts } from '@fsm/ui/native-fonts';
import { ToolTile, type FieldTab } from './field/FieldChrome';
import { t, stateLabel, useLanguage, bindLanguage } from './locale';
import { LanguageMenu } from './LanguageMenu';
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { FieldText as Text } from './FieldText';
import {
  AppState,
  BackHandler,
  Linking,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Approval } from './Approval';
import { LocationSwitcher } from './LocationSwitcher';
import { SignInvoice } from './SignInvoice';
import { MoneyScreen } from './Money';
import { Expenses } from './Expenses';
import { Directory } from './Directory';
import { TeamHistory } from './TeamHistory';
import { MobileSupport } from './Support';
import { MobileCommunications } from './Communications';
import { MobileAssistant } from './Assistant';
import {useFieldConnection} from './field/connection';
import { MyCommissions } from './field/VisitServices';
import { FieldDay } from './field/FieldDay';
import { Draft, type Page } from './Draft';
import { createQuote, convert, getAddresses, getQuote, reusableCommand, type Place, type StaffQuote } from './quotes';
import {
  request,
  graph,
  describe,
  login,
  logout,
  onBrowserSignout,
  onSessionExpired,
  onOwnerHandoff,
  enforceSessionExpiry, onOfflineAuthPending, setSessionOnline,
  UnsyncedWork,
  restore,
  SmsSignIn,
  confirmSmsLogin, ChooseWorkspace, lastWorkspace, rememberWorkspace, savePresentation, savedPresentation, type WorkspaceChoice,
  type Viewer,
} from './transport';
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
  const [fonts, fontError] = useFonts(fieldworkFonts);
  const [fieldStart, setFieldStart] = useState<FieldTab>();
  const online = useFieldConnection();
  const [offlineAuthPending,setOfflineAuthPending] = useState(false);
  useEffect(()=>onOfflineAuthPending(setOfflineAuthPending),[]);
  useEffect(()=>setSessionOnline(online),[online]);
  useEffect(() => {
    if (Platform.OS === 'web' && 'serviceWorker' in navigator) {
      void navigator.serviceWorker.register('/field-sw.js').catch(() => {});
    }
  }, []);
  const [workspace, setWorkspace] = useState<
    'commissions' | 'messages' | 'quotes' | 'field' | 'expenses' | 'assistant' | 'money' | 'invoices' | 'support' | 'activity'
  >('field');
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
  useEffect(
    () =>
      onOwnerHandoff(async () => {
        const message = t(
          'Another worker has pending work. Cancel and sign back in to sync, or discard it and switch workers.',
        );
        if (Platform.OS === 'web') return window.confirm(message);
        return new Promise<boolean>((resolve) =>
          Alert.alert(
            t('Switch worker?'),
            message,
            [
              { text: t('Cancel'), style: 'cancel', onPress: () => resolve(false) },
              { text: t('Discard and switch'), style: 'destructive', onPress: () => resolve(true) },
            ],
            { cancelable: false },
          ),
        );
      }),
    [],
  );
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null),
    key = useRef(reusableCommand());
  useEffect(() => {
    let active = true;
    restore()
      .then(async (v) => {
        const quoteId = v && await savedPresentation(v);
        if (active) {
          setPresenting(quoteId);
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
    if (!viewer) return;
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active' && !enforceSessionExpiry() && Platform.OS !== 'web')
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
  const [presenting, setPresenting] = useState<string | null>(null);
  const [presentationAttempt, retryPresentation] = useState(0);
  useEffect(() => {
    if (!viewer || !presenting || presenting === quote?.id) return;
    let active = true;
    setError('');
    getQuote(presenting)
      .then(q => { if (active) setQuote(q); })
      .catch(() => { if (active) setError(t('Reconnect to open the customer presentation.')); });
    return () => { active = false; };
  }, [viewer, presenting, quote?.id, presentationAttempt]);
  const [exitPassword,setExitPassword] = useState('');
  const [confirmExit, setConfirmExit] = useState(false);
  useEffect(()=>{
    if (!presenting || Platform.OS!=='android') return;
    const sub=BackHandler.addEventListener('hardwareBackPress',()=>{setConfirmExit(true);return true;});
    return ()=>sub.remove();
  },[presenting]);
  const [showMoney, setShowMoney] = useState(false);
  useEffect(() => {
    let current = true;
    setShowMoney(false);
    if (viewer?.roleKey === 'owner')
      graph<{ moneyServicesWorkspace: { treasury: { id: string }[] } }>('{moneyServicesWorkspace}')
        .then((r) => {
          if (current) setShowMoney(!!r.moneyServicesWorkspace.treasury.length);
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [viewer?.tenantId, viewer?.memberId]);
  const [showExpenses, setShowExpenses] = useState(false);
  useEffect(() => {
    let live = true;
    setShowExpenses(false);
    if (viewer)
      request<{ available: boolean }>('/v1/expenses/access', 'GET')
        .then((v) => {
          if (live) setShowExpenses(v.available);
        })
        .catch(() => {});
    return () => {
      live = false;
    };
  }, [viewer?.memberId, viewer?.tenantId]);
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
    if (viewer) void savePresentation(viewer,null).catch(e=>setError(describe(e)));
    setExitPassword('');
    setPresenting(null); setConfirmExit(false);
    setQuote(null);
    setDirty(false);
    setDismiss(false);
    setError('');
    setNotice('');
    setInk(false);
    top();
  }
  useEffect(()=>onBrowserSignout(hideCustomerData,e=>setError(describe(e))),[]);
  function hideCustomerData() {
    setViewer(null);
    setWorkspace('field');
    setFieldStart('Today');
    leave();
  }
  const [unsynced, setUnsynced] = useState(0);
  useEffect(() => onSessionExpired(() => {
    hideCustomerData();
    setUnsynced(0);
    setNotice(t('Session expired. Sign in again to resume syncing your field work.'));
  }), []);
  async function signout(confirmDiscardUnsynced = false) {
    try {
      await logout(confirmDiscardUnsynced);
      setUnsynced(0);
      hideCustomerData();
    } catch (e) {
      if (e instanceof UnsyncedWork) setUnsynced(e.count);
      else setError(describe(e));
    }
  }
  const signOutWarning = unsynced > 0 && <View style={s.panel}>
    <Text style={s.strong}>{t('Unsynced actions and drafts') + ' (' + unsynced + ')'}</Text>
    <Text>{t('Signing out permanently discards this work on this device.')}</Text>
    <Button onPress={() => setUnsynced(0)}>{t('Keep working')}</Button>
    <Button onPress={() => void signout(true)}>{t('Discard work and sign out')}</Button>
  </View>;
  const tabs: Page[] = ['Details', 'Items', 'Proposal', 'Approve'];
  const [manualSync, setManualSync] = useState(0);
  const locationControl = viewer && (
    <LocationSwitcher
      syncNow={() => {
        setWorkspace('field');
        setManualSync((n) => n + 1);
      }}
      key={viewer.tenantId}
      viewer={viewer}
      changed={(v) => {
        leave();
        setFieldStart('Today');
        setWorkspace('field');
        setProperties([]);
        setClient('');
        setViewer(v);
        setEpoch((x) => x + 1);
      }}
    />
  );
  function fieldMore() {
    setFieldStart('More');
    setWorkspace('field');
  }
  if (!fonts && !fontError) return <Loading />;
  if (viewer && presenting) return (
    <SafeAreaView style={{flex:1,backgroundColor:colors.paper}}>
      <ScrollView scrollEnabled={!ink} contentContainerStyle={[s.section,{padding:24,maxWidth:850,width:'100%',alignSelf:'center'}]}>
        <Notice text={error} error />
        {quote?.id === presenting ? <Approval key={quote.id + '-' + epoch} q={quote} presentation tenantId={viewer.tenantId} drawing={setInk}
          reload={async()=>accept(await getQuote(quote.id),'')}
          approved={async()=>accept(await getQuote(quote.id),'')} />
          : error ? <Button onPress={()=>retryPresentation(n=>n+1)}>{t('Try again')}</Button> : <Loading />}
        {confirmExit ? <View style={s.panel}><Text>{t('Return this device to your technician before leaving the presentation.')}</Text>
          <Input label={t('Staff password')} secureTextEntry value={exitPassword} onChangeText={setExitPassword}/>
          <Button onPress={()=>{setExitPassword('');setConfirmExit(false);}}>{t('Stay in presentation')}</Button>
          <Button onPress={async()=>{
            try {
              await request('/v1/security/verify-staff','POST',{password:exitPassword});
              await savePresentation(viewer, null);
              setConfirmExit(false); setPresenting(null); setInk(false); setError(''); setExitPassword('');
            } catch { setError(t('Unable to leave the presentation. Try again.')); }
          }}>{t('Confirm exit')}</Button>
        </View> : <Button variant="text" onPress={()=>setConfirmExit(true)}>{t('Exit presentation')}</Button>}
      </ScrollView>
    </SafeAreaView>
  );
  if (viewer && !quote && workspace === 'field')
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }}>
        <StatusBar barStyle="dark-content" />
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          {(offlineAuthPending || !online) && <Notice text={t('Offline — syncing when reconnected')} />}
          <FieldDay
            key={viewer.tenantId + viewer.memberId}
            viewer={viewer}
            offlineAuthPending={offlineAuthPending}
            drawing={setInk}
            newQuote={async (clientId,propertyId)=>{
              const q=await createQuote(clientId,propertyId,key.current([clientId,propertyId]));
              key.current=reusableCommand();
              setWorkspace('quotes');await open(q.id,q);
            }}
            initialTab={fieldStart}
            manualSync={manualSync}
            tools={
              <>
                <View style={s.panel}>
                  <Text style={s.strong}>{t('Field workspace')}</Text>
                  <Text style={s.small}>{stateLabel(viewer.roleKey)}</Text>
                </View>
                {!online && <Text style={s.small}>{t('These tools need an internet connection. Assigned visits and field notes are available offline.')}</Text>}
                <View style={s.row}>
                  <ToolTile
                    title={t('Quotes')}
                    description={t('Prepare a proposal')}
                    icon="Pricing"
                    onPress={() => setWorkspace('quotes')}
                  />
                  <ToolTile
                    title={t('Invoices')}
                    description={t('Review balances and payments')}
                    icon="Expense"
                    onPress={() => setWorkspace('invoices')}
                  />
                  {showExpenses && (
                    <ToolTile
                      title={t('Expenses')}
                      description={t('Capture receipts')}
                      icon="Photo"
                      onPress={() => setWorkspace('expenses')}
                    />
                  )}
                  <ToolTile
                    title={t('Assistant')}
                    description={t('Ask a question')}
                    icon="Message"
                    onPress={() => setWorkspace('assistant')}
                  />
                </View>
                <View style={s.panel}>
                  {showMoney && (
                    <Button variant="text" onPress={() => setWorkspace('money')}>
                      {t('Money')}
                    </Button>
                  )}
                  <Button variant="text" onPress={() => setWorkspace('messages')}>{t('Customer messages')}</Button>
                  <Button variant="text" onPress={() => setWorkspace('activity')}>
                    {t('Activity')}
                  </Button>
                  <Button variant="text" onPress={() => setWorkspace('support')}>
                    {t('Support')}
                  </Button>
                  {signOutWarning}
                  <Notice text={error} error />
                  {locationControl}
                  <Button variant="text" onPress={()=>setWorkspace('commissions')}>{t('My commissions')}</Button>
                  <LanguageMenu />
                  <Button variant="text" onPress={() => void signout()}>
                    {t('Sign out')}
                  </Button>
                </View>
              </>
            }
          />
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }}>
      <StatusBar barStyle="dark-content" />
      <KeyboardAvoidingView
        style={{ flex: 1, backgroundColor: colors.canvas }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={{ backgroundColor: colors.paper, borderBottomWidth: 1, borderColor: colors.rule }}>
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
                <Text style={{ color: colors.blue, fontSize: 15 }}>{t('‹ Quotes')}</Text>
              </Pressable>
            ) : viewer ? (
              <Button variant="text" onPress={fieldMore}>
                {t('More')}
              </Button>
            ) : (
              <View style={{ width: 50 }} />
            )}
            <Text style={{ fontFamily: serif, fontSize: 25, color: colors.ink }}>Fieldwork.</Text>
            {viewer && !quote ? (
              <Pressable accessibilityRole="button" accessibilityLabel={t('Sign out')} style={{minHeight:44,justifyContent:'center'}} onPress={() => void signout()}>
                <Text style={{ color: colors.ink, fontSize: 14 }}>{t('Sign out')}</Text>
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
          style={{ width: '100%', maxWidth: 650, alignSelf: 'center', backgroundColor: colors.canvas }}
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingTop: 14,
            paddingBottom: 45,
            flexGrow: 1,
          }}
        >
          <LanguageMenu />
          {viewer && signOutWarning}
          {viewer && !quote && locationControl}
          <Notice text={error} error />
          <Notice text={notice} />
          {starting || opening ? (
            <Loading />
          ) : !viewer ? (
            <Login signed={(v) => { setNotice(''); setError(''); setViewer(v); }} />
          ) : !online && !quote && workspace !== 'invoices' ? (
            <View style={s.panel}><Heading>{t('Connection required')}</Heading>
              <Text style={s.p}>{t('Reconnect to use this tool. You can still work on downloaded visits.')}</Text>
              <Button onPress={()=>{setFieldStart('Today');setWorkspace('field');}}>{t('Return to assigned visits')}</Button></View>
          ) : !quote ? (
            <>
              {workspace === 'quotes' ? (
                <Directory open={open} />
              ) : workspace === 'invoices' ? (
                <>
                  <SignInvoice viewer={viewer} />
                  {!online && <Button onPress={() => {setFieldStart('Today');setWorkspace('field');}}>
                    {t('Return to assigned visits')}
                  </Button>}
                </>
              ) : workspace === 'commissions' ? (<MyCommissions memberId={viewer.memberId}/>
              ) : workspace === 'messages' ? (
                <MobileCommunications />
              ) : workspace === 'activity' ? (
                <TeamHistory />
              ) : workspace === 'support' ? (
                <MobileSupport />
              ) : workspace === 'money' ? (
                <MoneyScreen />
              ) : workspace === 'assistant' ? (
                <MobileAssistant viewer={viewer} />
              ) : workspace === 'expenses' ? (
                <Expenses />
              ) : null}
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
              {!online && <Notice text={t('Reconnect to continue editing this quote. Your changes remain on this screen.')} />}
              <View style={online ? s.stack : {display:'none'}}>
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
                          key.current([quote.id, quote.revision, property]),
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
                      borderBottomColor: page === tab ? colors.accent : 'transparent',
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
                    accept(await getQuote(quote.id), t('Latest revision loaded. Review the quote again.'))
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
                  present={async()=>{
                    try {
                      await savePresentation(viewer, quote.id);
                      setConfirmExit(false); setPresenting(quote.id); setError('');
                    } catch { setError(t('Unable to start the presentation. Try again.')); }
                  }}
                  admin={['owner', 'admin'].includes(viewer.roleKey)}
                  page={page}
                  adopt={accept}
                  dirtyChanged={setDirty}
                />
              )}
              </View>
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
  const [step, challenge] = useState<SmsSignIn | null>(null),
    [digits, setDigits] = useState(''),
    [remember, setRemember] = useState(false),
    [recovery, recover] = useState(false),
    [requested, setRequested] = useState(false);
  const [choices, setChoices] = useState<WorkspaceChoice[]>([]);
  const [company, setCompany] = useState(false);
  useEffect(()=>{
    let active=true, linked=false;
    const apply=(raw?:string|null)=>{
      if (!active || !raw) return;
      let link: URL;
      try { link = new URL(raw); } catch { return; }
      if (link.protocol==='fieldwork:' ? link.hostname!=='login' : Platform.OS!=='web') return;
      const code=link.searchParams.get('workspace');
      if (code) {linked=true;setWorkspace(code);setCompany(true);setChoices([]);}
    };
    void lastWorkspace().then(code=>{if (active && !linked && code) setWorkspace(code);}).catch(()=>{});
    if (Platform.OS==='web') apply(window.location.href);
    else void Linking.getInitialURL().then(apply).catch(()=>{});
    const sub=Linking.addEventListener('url',e=>apply(e.url));
    return ()=>{active=false;sub.remove();};
  },[]);
  async function submit(choice?: string) {
    setBusy(true);
    setError('');
    try {
      const tenantId=choice || (company ? workspace.trim() || undefined : undefined);
      if (tenantId && !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(tenantId))
        throw Error(t('Check the company code in your invitation.'));
      if (recovery) {
        await request('/v1/credential/recover', 'POST', { tenantId, email: email.trim() });
        setRequested(true);
        return;
      }
      const viewer=step ? await confirmSmsLogin(step.handle,digits,remember) : await login(tenantId,email.trim(),password);
      await rememberWorkspace(viewer.tenantId).catch(()=>{});
      signed(viewer);
      setPassword('');
    } catch (e) {
      if (e instanceof ChooseWorkspace) setChoices(e.choices);
      else if (e instanceof SmsSignIn) {
        challenge(e);
        setPassword('');
      } else setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={s.section}>
      <Heading>{t(recovery ? 'Recover account' : step ? 'Verify your sign-in' : 'Sign in')}</Heading>
      <Notice text={error} error />
      {step && (
        <>
          <Input
            label={step.masked ? t('Verification code') + ' ' + step.masked : t('Authenticator code')}
            value={digits}
            onChangeText={setDigits}
            keyboardType="number-pad"
            autoComplete="one-time-code"
          />
          {!!step.masked && <Button onPress={() => setRemember(!remember)}>
            {t(remember ? 'Remembered for 30 days' : 'Remember this device')}
          </Button>}
        </>
      )}
      {requested && <Text>{t('If the account exists, you will receive a recovery email.')}</Text>}
      {!step && (
        <>
          <Text style={s.p}>{t('Open your field workspace.')}</Text>
          <Button variant="text" onPress={()=>setCompany(!company)}>{t('Company code')}</Button>
          {company && <Input
            label={t('Company code')}
            value={workspace}
            onChangeText={setWorkspace}
            autoCapitalize="none"
            autoCorrect={false}
          />}
          <Input
            label={t('Email')}
            value={email}
            onChangeText={v=>{setEmail(v);setChoices([]);}}
            keyboardType="email-address"
            autoComplete="email"
            autoCapitalize="none"
          />
          {!recovery && (
            <Input
              label={t('Password')}
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              autoComplete="current-password"
              onSubmitEditing={()=>void submit()}
            />
          )}
        </>
      )}
      {!step && !recovery && choices.length>0 ? <View style={s.stack}><Heading small>{t('Choose your company')}</Heading>
        {choices.map(w=><Button key={w.id} disabled={busy} onPress={()=>void submit(w.id)}>{w.displayName}</Button>)}
      </View> : <Button
        variant="primary"
        disabled={
          busy ||
          (!step && (!email || (!recovery && !password))) ||
          (step !== null && digits.length !== 6)
        }
        onPress={()=>void submit()}
      >
        {busy ? t('Signing in…') : t(recovery ? 'Request recovery link' : step ? 'Verify code' : 'Sign in')}
      </Button>}
      {step && <Button disabled={busy} onPress={()=>{challenge(null);setChoices([]);setDigits('');setRemember(false);setError('');}}>{t('Start over')}</Button>}
      {!step && (
        <Button
          onPress={() => {
            recover(!recovery);setChoices([]);
            setRequested(false);
            setError('');
          }}
        >
          {t(recovery ? 'Back to sign in' : 'Forgot password?')}
        </Button>
      )}
    </View>
  );
}
