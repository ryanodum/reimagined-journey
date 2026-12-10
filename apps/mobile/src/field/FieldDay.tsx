import { registerBackgroundSync } from './background-sync';
import { DayOverview } from './DayOverview';
import { FieldTimesheet } from './FieldTimesheet';
import { f, FieldBack, FieldDock, FieldIcon, readableDay, SyncBadge, type FieldTab } from './FieldChrome';
import { Directions, WorkspaceSearch } from './WorkspaceSearch';
import { t } from '../locale';
import { useCallback, useEffect, useRef, useState, type ReactNode, type ComponentRef } from 'react';
import { FieldText as Text } from '../FieldText';
import { AppState, Image, Platform, ScrollView, View } from 'react-native';
import { useFieldConnection } from './connection';
import { CachedRecords } from './CachedRecords';
import { randomUUID } from 'expo-crypto';
import { requireOptionalNativeModule } from 'expo';
import {
  fieldAttachmentLimit,
  fieldNoteLimitMessage,
  fieldNoteTooLong,
} from '../../../../packages/contracts/src/field-offline';
import { QueuedNoteRepair } from './QueuedNoteRepair';
import type {
  FieldSnapshot,
  ValidatedFieldDay,
  DayVisit,
  FieldCommandBody,
} from '../../../../packages/contracts/src/field-offline';
import type { QueueEntry, QueuedNoteReview, StoredPhoto } from '../../../../packages/domains/src/field-sync-store';
import { dayAt, currentVisitTimer, withinOfflineWindow } from '../../../../packages/domains/src/field-sync-store';
import { fieldStorage } from './local';
import { snapshot, transport, collectible, collect, type CollectibleInvoice } from './field-api';
import { pickPhotos } from './photo';
import type { DeviceSpool } from './spool.types';
import { ChecklistForm, checklistValues } from './ChecklistForm';
import { JobReceipt } from '../Expenses';
import { TruckStock } from './TruckStock';
import { SignInvoice } from '../SignInvoice';
import { VisitService, VisitServices } from './VisitServices';
import { VisitRecords } from './VisitRecords';
import { CrewClock } from './CrewClock';
import { VehicleControls } from '../vehicle/VehicleControls';
import { NoticeControls } from './NoticeControls';
import { LocationControls } from './LocationControls';
import {onMentionOpened} from "./mention-permission";
import { MentionAlerts } from "./MentionAlerts";
import { actionWaypoint, reconcileConsentedLocation, stopVisitArrival } from './location-driver';
import { TapPresentation } from '../terminal/TapPresentation';
import { Button, Check, Heading, Input, Loading, Notice, colors, s } from '../ui';
import { describe, request, type Viewer } from '../transport';
import { money } from '../quotes';

function clockEvidence() {
  const native =
    Platform.OS !== 'web' &&
    requireOptionalNativeModule<{ clockEvidence?: () => { bootId: string; monotonicMs: number } | null }>(
      'FieldVehicle',
    );
  const evidence = native && native.clockEvidence?.();
  return evidence || {};
}
type Cache = Awaited<ReturnType<typeof fieldStorage>>;
async function refreshDay(cache: Cache, previous?: ValidatedFieldDay) {
  try {
    const fresh = await snapshot(
      await cache.store.installKey(),
      previous,
      await cache.store.recoveryVisitIds(),
    );
    await cache.store.saveSnapshot(fresh);
    void reconcileConsentedLocation({
      deviceId: fresh.deviceId,
      memberId: fresh.memberId,
      tenantId: fresh.tenantId,
    }).catch(() => {});
    return fresh;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : null;
    if (code === 'FORBIDDEN' || code === '403')
      await cache.store.revokeReadCache();
    throw error;
  }
}

export function FieldDay({
  viewer,
  drawing,
  tools,
  initialTab,manualSync=0,newQuote,offlineAuthPending=false,
}: {
  viewer: Viewer;
  drawing: (v: boolean) => void;
  tools: ReactNode;
  newQuote: (client:string,property:string|null)=>Promise<void>;
  initialTab?: FieldTab;
  manualSync?:number;
  offlineAuthPending?:boolean;
}) {
  // Browser reload can interrupt a pending SQLite write. Keep just navigation in
  // this tab's synchronous session storage, using the same tenant/member partition.
  const navKey = 'field-nav:' + viewer.tenantId + ':' + viewer.memberId + ':';
  function quickRead(key: string) {
    try {
      return Platform.OS === 'web' ? window.sessionStorage.getItem(navKey + key) : null;
    } catch {
      return null;
    }
  }
  function quickWrite(key: string, value: string) {
    try {
      if (Platform.OS === 'web') window.sessionStorage.setItem(navKey + key, value);
    } catch {
      // SQLite still holds the navigation state if the browser disables session storage.
    }
  }
  const validTab = (value: string | null): value is FieldTab =>
    !!value && ['Today', 'Schedule', 'Clients', 'Timesheet', 'More'].includes(value);
  const [tab, setTab] = useState<FieldTab>(() => {
    const saved = quickRead('tab');
    return initialTab ?? (validTab(saved) ? saved : 'Today');
  }),
    [showQueue, setQueue] = useState(false),
    [notify, setNotify] = useState(false),
    [inking, setInking] = useState(false);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const choseTab = useRef<FieldTab | null>(null), typedSearch = useRef<string | null>(null);
  const [search, setSearch] = useState(() => quickRead('search') ?? '');
  const choose = (v: FieldTab) => {
    setNoteReview(null);
    choseTab.current = v;
    quickWrite('tab', v);
    void cache?.store.setPreference('tab', v).catch((e) => setError(describe(e)));
    setTab(v);
    setQueue(false);
    setSelected(null);
    setNotice('');
    scroll.current?.scrollTo({ y: 0, animated: false });
  };
  const [mentionOpen,setMentionOpen]=useState(0);
  useEffect(()=>onMentionOpened(()=>{
    choose('More');
    setMentionOpen(n=>n+1);
  }),[viewer.tenantId,viewer.memberId]);
  const openVisit = (id: string, notice = false) => {
    setSelected(id);
    setNotify(notice);
    setQueue(false);
    setNotice('');
  };
  const queuePage = () => {
    setQueue(true);
    setSelected(null);
    scroll.current?.scrollTo({ y: 0, animated: false });
  };

  const online = useFieldConnection() && !offlineAuthPending;
  useEffect(() => {
    let closed = false, dispose: (() => void) | undefined;
    void registerBackgroundSync().then(remove => {
      if (closed) remove(); else dispose=remove;
    }).catch(e=>{if (!closed) setError(describe(e));});
    return () => {closed=true; dispose?.();};
  },[viewer.tenantId,viewer.memberId]);
  const [cache, setCache] = useState<Cache | null>(null),
    [snap, setSnap] = useState<FieldSnapshot | null>(null),
    [ops, setOps] = useState<QueueEntry[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [discardId, setDiscardId] = useState<string | null>(null),
    [noteReview, setNoteReview] = useState<QueuedNoteReview | null>(null),
    [selected, setSelected] = useState<string | null>(null);
  const [freshness, setFreshness] = useState<'checking' | 'current' | 'stale'>('checking');
  const active = useRef(online);
  active.current = online;
  const writeReady = useRef(false);
  writeReady.current = online && freshness === 'current';
  useEffect(() => {
    writeReady.current = online && freshness === 'current';
    return () => { writeReady.current = false; };
  }, [online, freshness]);
  const [syncRound, setSyncRound] = useState(0);
  const rerun = useRef(false);
  const lastWire = useRef<ValidatedFieldDay | undefined>(undefined);
  const [earlier, setEarlier] = useState<Record<string, string[]>>({});
  const [stockQuantity, setStockQuantity] = useState<Record<string, string>>({});
  const running = useRef(false),
    liveEvents = useRef(new Map<string, number>());
  useEffect(() => {
    let current = true;
    fieldStorage(viewer)
      .then(async (c) => {
        const [savedTab, query] = await Promise.all([c.store.preference('tab'), c.store.preference('search')]);
        if (!current) return;
        const which = choseTab.current ?? initialTab ?? quickRead('tab') ?? savedTab;
        if (validTab(which)) {
          setTab(which);
          quickWrite('tab', which);
          void c.store.setPreference('tab', which).catch((e) => setError(describe(e)));
        }
        const term = typedSearch.current ?? quickRead('search') ?? query;
        setSearch(term);
        quickWrite('search', term);
        void c.store.setPreference('search', term).catch((e) => setError(describe(e)));
        setCache(c);
      })
      .catch((e) => {
        if (current) setError(describe(e));
      });
    return () => {
      current = false;
    };
  }, [viewer.tenantId, viewer.memberId]);
  const reload = useCallback(async () => {
    if (!cache) return;
    const [sn, o] = await Promise.all([
      cache.store.snapshot(),
      cache.store.queue(),
    ]);
    const reviews: Record<string, string[]> = {};
    for (const v of sn?.visits ?? [])
      if (v.localDay < dayAt(new Date(), v.timezone)) reviews[v.id] = await cache.store.earlierWork(v.id);
    setEarlier(reviews);
    setSnap(sn);
    setOps(o);
    return sn;
  }, [cache]);
  const synchronize = useCallback(
    async (force = false) => {
      if (!cache) return;
      if (running.current) {
        rerun.current = true;
        return;
      }
      running.current = true;
      setBusy(true);
      let confirmed = false;
      setError('');
      try {
        const cached = await reload();
        if (active.current) {
          const previouslyConfirmed = lastWire.current;
          const fresh = await refreshDay(cache, previouslyConfirmed);
          lastWire.current = fresh;
          if (!cached) {
            // The route can render now. Keep visit writes behind reconciliation on cold entry.
            setSnap(await cache.store.snapshot());
          }
          if (previouslyConfirmed && !force && !(await cache.store.queue(true)).length) {
            confirmed = true;
            return;
          }
          const channel = transport(cache.spool);
          await cache.store.sync(
            {
              ...channel,
              send: async (cmd, signal) => {
                const ack = await channel.send(cmd, signal),
                  created = liveEvents.current.get(cmd.operationId);
                liveEvents.current.delete(cmd.operationId);
                const kind =
                  cmd.body.kind === 'timer_event'
                    ? cmd.body.action === 'start'
                      ? 'clock_in'
                      : 'clock_out'
                    : cmd.body.kind === 'complete_visit'
                      ? 'visit_complete'
                      : null;
                if (kind && created && Date.now() - created < 60000 && active.current)
                  void actionWaypoint(fresh.deviceId, cmd.visitId, kind, ack.resourceId).catch((e) =>
                    setNotice(t('Work synced. Location unavailable: ') + describe(e)),
                  );
                return ack;
              },
            },
            () => active.current,
            force,
          );
          if (active.current) {
            lastWire.current = await refreshDay(cache, fresh);
            confirmed = true;
          }
        }
      } catch (e) {
        if (['FORBIDDEN','403'].includes(String((e as {code?:unknown}).code))) lastWire.current=undefined;
        if (active.current) setFreshness('stale');
        setError(describe(e));
      } finally {
        try {
          await reload();
        } catch (e) {
          setError(describe(e));
        }
        running.current = false;
        if (confirmed && active.current) setFreshness('current');
        setBusy(false);
        if (rerun.current) {
          rerun.current = false;
          setSyncRound((n) => n + 1);
        }
      }
    },
    [cache, reload],
  );
  useEffect(() => {
    if (!online) {
      cache?.store.cancelSync();
      setFreshness('checking');
    }
    void synchronize();
  }, [cache, online, synchronize, syncRound]);
  useEffect(() => {
    if (!online) return;
    const retry = ops
      .filter((o) => o.status === 'retry')
      .map((o) => o.nextAttempt)
      .sort((a, b) => a - b)[0];
    if (!retry) return;
    const h = setTimeout(() => void synchronize(), Math.max(1000, retry - Date.now()));
    return () => clearTimeout(h);
  }, [online, ops, synchronize]);
  useEffect(() => {
    if (!online || !cache) return;
    const refresh = () => {
      if (AppState.currentState === 'active') void synchronize();
    };
    const wake = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        setFreshness('checking');
        void synchronize();
      }
    });
    const interval = setInterval(refresh, 150000);
    return () => {
      wake.remove();
      clearInterval(interval);
      cache.store.cancelSync();
    };
  }, [online, cache, synchronize]);
  useEffect(() => {
    if (manualSync && cache) void synchronize(true);
  }, [manualSync, cache, synchronize]);
  async function queue(visit: string, body: FieldCommandBody, files: StoredPhoto[] = []) {
    if (!cache) throw new Error(t('Open the current-day schedule first.'));
    if (body.kind === 'timer_event') body = { ...body, ...clockEvidence() };
    const id = await cache.store.enqueue(visit, body, files);
    if (body.kind === 'complete_visit' || (body.kind === 'timer_event' && body.action === 'start'))
      void stopVisitArrival(visit).catch((e) => setError(describe(e)));
    if (active.current && (body.kind === 'timer_event' || body.kind === 'complete_visit'))
      liveEvents.current.set(id, Date.now());
    await reload();
    setNotice(t('Saved on this device.'));
    if (active.current) void synchronize();
  }
  const [, setDayRevision] = useState(0);
  useEffect(() => {
    if (!snap) return;
    const zones = [...new Set([snap.timezone,...snap.visits.map(v => v.timezone)])];
    const dates = () => zones.map(zone => dayAt(new Date(),zone)).join(',');
    let previous = dates(), timer: ReturnType<typeof setTimeout>;
    const update = () => {
      const current = dates();
      if (current === previous) return;
      previous = current;
      setDayRevision(n => n+1);
      if (active.current) void synchronize();
    };
    const tick = () => {
      update();
      timer = setTimeout(tick, 60000 - (Date.now() % 60000));
    };
    tick();
    const wake = AppState.addEventListener('change', state => {if (state === 'active') update();});
    return () => {clearTimeout(timer); wake.remove();};
  }, [snap, synchronize]);
  const now = new Date(), localDays = new Map<string,string>();
  const visits: DayVisit[] = [];
  const overnight: {visitId:string;title:string;timerId:string}[] = [];
  for (const v of snap?.visits ?? []) {
    const today = localDays.get(v.timezone) ?? dayAt(now,v.timezone);
    localDays.set(v.timezone,today);
    if (v.localDay === today) visits.push(v);
    else if (v.allowTimer && v.localDay < today) {
      const timerId = currentVisitTimer(v, ops);
      if (timerId) overnight.push({ visitId: v.id, title: v.title, timerId });
    }
  }
  const available = (snap?.visits ?? []).filter(v => withinOfflineWindow(v.localDay,localDays.get(v.timezone)!));
  const visit = available.find((v) => v.id === selected) ?? null;
  const reviewedVisit = available.find((v) => v.id === noteReview?.visitId);
  const review = reviewedVisit?.allowNotes && !reviewedVisit.completed && reviewedVisit.version === noteReview?.version ? noteReview : null;
  const completed = new Set(
    visits
      .filter(
        (v) =>
          v.completed ||
          ops.some(
            (o) =>
              o.visitId === v.id &&
              o.kind === 'complete_visit' &&
              !['superseded', 'conflict'].includes(o.status),
          ),
      )
      .map((v) => v.id),
  );
  const pending = ops.filter((o) => !['done', 'superseded'].includes(o.status)).length;
  const visibleOps = showQueue
    ? [
        ...ops.filter((o) => !['done', 'superseded'].includes(o.status)),
        ...ops
          .filter((o) => ['done', 'superseded'].includes(o.status))
          .slice(-30)
          .reverse(),
      ]
    : [];
  const next = visits.find((v) => !completed.has(v.id));
  const day = dayAt(now,snap?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const badge = <SyncBadge online={online} pending={pending} busy={busy} freshness={freshness} onPress={queuePage} />;
  const checking = online && freshness !== 'current';
  if (visit && cache && snap && !showQueue) {
    return (
      <View style={f.canvas}>
        <Visit
          key={visit.id}
          viewer={viewer} newQuote={newQuote}
          checking={checking} retrySync={()=>void synchronize(true)} syncBusy={busy}
          pendingParts={ops.some(
            (o) =>
              o.body.kind === 'deduct_stock' &&
              o.body.billToJob !== false &&
              !['done', 'superseded'].includes(o.status) &&
              (!o.jobId || o.jobId === visit.jobId),
          )}
          shiftTimer={!!snap.activeShiftTimerId}
          v={visit}
          truckStock={snap.truckStock ?? []}
          ops={ops.filter((o) => o.visitId === visit.id)}
          deviceId={snap.deviceId}
          online={online && !checking}
          connected={() => writeReady.current}
          cache={cache}
          queue={queue}
          drawing={(v) => {
            setInking(v);
            drawing(v);
          }}
          inking={inking}
          back={() => {
            setSelected(null);
            setNotice('');
          }}
          badge={badge}
          initiallyNotify={notify}
          outerNotice={notice || error}
        />
      </View>
    );
  }
  const header = showQueue ? t('Waiting to send') : t(tab === 'Today' ? 'Your day' : tab);
  return (
    <View style={f.canvas}>
      <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={f.body}>
        {showQueue && (
          <FieldBack label={t('Back to more')} title={t('More')} onPress={() => choose('More')} />
        )}
        <View style={f.headerRow}>
          <View style={f.details}>
            {!showQueue && tab !== 'More' && <Text style={s.small}>{readableDay(day)}</Text>}
            <Heading>{header}</Heading>
          </View>
          {!showQueue && tab === 'Today' && badge}
        </View>
        {snap && !showQueue && tab==='Today' && <LocationControls viewer={viewer} deviceId={snap.deviceId} online={online} indicator/>}
        <Notice text={error} error />
        {online && freshness === 'stale' && !showQueue && tab === 'Today' &&
          <Button disabled={busy} onPress={() => void synchronize(true)}>{t('Try again')}</Button>}
        <Notice text={notice} />
        {!showQueue && (tab === 'Today' || tab === 'Timesheet') && overnight.map(clock => (
          <View style={s.panel} key={clock.timerId}>
            <Heading small>{t('Running timer from an earlier day')}</Heading>
            <Text style={s.p}>{clock.title}</Text>
            <Button disabled={busy} onPress={() => void queue(clock.visitId, {
              kind:'timer_event',action:'stop',timerId:clock.timerId,instant:new Date().toISOString(),
            }).catch(e => setError(describe(e)))}>{t('Stop timer')}</Button>
          </View>
        ))}
        {!showQueue && !selected && tab==='Today' && available.filter(v => v.localDay < localDays.get(v.timezone)!).map(v => (
          <Button key={v.id} onPress={()=>openVisit(v.id)}>{v.title + ' · ' + readableDay(v.localDay)}</Button>
        ))}
        {!showQueue && tab==='Today' && Object.values(earlier).some(lines=>lines.length>0) && <Button onPress={queuePage}>{t('Review earlier work')}</Button>}
        {busy && !snap && <Loading />}
        {!snap && !busy && tab === 'Today' && (
          <Text style={s.p}>{t('Open the assigned schedule online to cache today’s visits.')}</Text>
        )}
        {showQueue ? (
          <View style={s.stack}>
            {!online && (
              <View style={f.lightInset}>
                <FieldIcon name="Offline" />
                <Text style={[s.p, { flexShrink: 1 }]}>
                  {t('No signal. Your work is safe on this phone.')}
                </Text>
              </View>
            )}
            <Text style={s.p}>{t('Saved changes send when your connection returns.')}</Text>
            <Text style={s.small}>
              {pending}
              {t(' pending')}
            </Text>
            {Object.entries(earlier).filter(([,details])=>details.length).map(([id,details])=>
              <View key={id} style={s.panel}><Heading small>{snap?.visits.find(v=>v.id===id)?.title}</Heading>
                {!available.some(v => v.id === id) && <Notice text={t('Earlier visit. Review this work with your supervisor before retrying.')} />}
                {details.map((line,i)=><Text key={i} selectable>{line}</Text>)}
              </View>)}
            <View style={f.list}>
              {ops.length ? (
                visibleOps.map((o) => (
                  <View key={o.id} style={s.line}>
                    <View style={f.listRow}>
                      <FieldIcon name={o.body.kind === 'deduct_stock' ? 'Done' : o.body.kind} />
                      <View style={f.details}>
                        <Text style={s.strong}>
                          {t(
                            o.body.kind === 'timer_event'
                              ? o.body.action === 'start'
                                ? 'Timer started'
                                : 'Timer stopped'
                              : o.kind === 'complete_visit'
                                ? 'Visit completion'
                                : o.kind === 'save_checklist'
                                  ? 'Checklist saved'
                                  : o.kind === 'deduct_stock' ? 'Truck stock used' : 'Visit note saved',
                          )}
                        </Text>
                        <Text style={s.small}>{snap?.visits.find((v) => v.id === o.visitId)?.title}</Text>
                      </View>
                      <Text style={s.small}>
                        {o.status === 'done'
                          ? t('Synced')
                          : o.status === 'superseded'
                            ? t('Discarded')
                            : t(o.status==='conflict'?'Needs review':o.status==='retry'?'Waiting for connection':'Waiting to send')}
                      </Text>
                    </View>
                    {!!o.error && <Text style={s.small}>{t(o.error)}</Text>}
                    {o.status === 'conflict' && (
                      <View style={s.stack}>
                        {o.body.kind==='deduct_stock' && <Input label={t('Quantity')} keyboardType="decimal-pad"
                          value={stockQuantity[o.id] ?? o.body.quantity} onChangeText={value=>setStockQuantity(p=>({...p,[o.id]:value}))}/>}
                        {o.body.kind==='add_note' && o.photoHashes.length+o.body.assetIds.length>fieldAttachmentLimit ?
                          <Button disabled={busy} onPress={async()=>{
                            try {await cache?.store.splitNote(o.id);await reload();}catch(e){setError(describe(e));}
                          }}>{t('Split into notes of 25 attachments')}</Button>
                        : o.body.kind === 'add_note' && fieldNoteTooLong(o.body.body) ? (
                          available.some((v) => v.id === o.visitId && v.allowNotes && !v.completed) &&
                          (!online || freshness === 'current') &&
                          <QueuedNoteRepair original={o.body.body} hasPhotos={!!o.photoHashes.length} busy={busy} save={async (value) => {
                            if (!cache) return;
                            try {
                              await cache.store.correctOversizedNote(o.id, value);
                              await reload();
                              if (active.current) void synchronize(true);
                            } catch (e) { setError(describe(e)); }
                          }} />
                        ) : online && freshness === 'current' && !available.some(v => v.id === o.visitId) ? (
                          <Text style={s.small}>{t('This visit is absent from your current schedule. Review the change before discarding it.')}</Text>
                        ) : <Button
                          disabled={!online || busy}
                          onPress={async () => {
                            try {
                              if (!cache) return;
                              await refreshDay(cache);
                              if (o.kind === 'add_note' && review?.notes[0].id !== o.id) {
                                const notes = await cache.store.reviewQueuedNotes(o.id);
                                if (notes) {
                                  setNoteReview(notes);
                                  await reload();
                                  return;
                                }
                              }
                              setNoteReview(null);
                              await cache.store.rebase(o.id, stockQuantity[o.id]);
                              await synchronize(true);
                            } catch (e) {
                              setError(describe(e));
                            }
                          }}
                        >
                          {review?.notes[0].id === o.id ? t('Send this note') : t('Apply to updated visit')}
                        </Button>}
                        {review?.notes[0].id === o.id && (
                          <View style={s.stack}>
                            <Text style={s.strong}>{t('Review queued notes for this visit')}</Text>
                            {review.notes.map((note) => (
                              <View key={note.id}>
                                {!!note.body && <Text style={s.p}>{note.body}</Text>}
                                {!!note.files.length && <Text style={s.small}>{note.files.map((file) => file.name).join(', ')}</Text>}
                              </View>
                            ))}
                            <Button disabled={!online || busy} onPress={async () => {
                              try {
                                if (!cache) return;
                                await refreshDay(cache);
                                await cache.store.retryReviewedNotes(review);
                                setNoteReview(null);
                                await synchronize(true);
                              } catch (e) {
                                setNoteReview(null);
                                await reload();
                                setError(describe(e));
                              }
                            }}>{t('Send reviewed notes')}</Button>
                            <Button onPress={() => setNoteReview(null)}>{t('Cancel')}</Button>
                          </View>
                        )}
                        {discardId === o.id ? (
                          <>
                            <Text style={s.small}>
                              {t('Discard this unsent change and its unshared files?')}
                            </Text>
                            <Button
                              disabled={busy}
                              onPress={async () => {
                                try {
                                  if (!cache) return;
                                  await cache.store.discardConflict(o.id);
                                  setDiscardId(null);
                                  await reload();
                                  if (online) void synchronize();
                                } catch (e) {
                                  setError(describe(e));
                                }
                              }}
                            >
                              {t('Confirm discard')}
                            </Button>
                            <Button onPress={() => setDiscardId(null)}>{t('Keep change')}</Button>
                          </>
                        ) : (
                          <Button disabled={busy} onPress={() => setDiscardId(o.id)}>
                            {t('Discard unsent change')}
                          </Button>
                        )}
                      </View>
                    )}
                  </View>
                ))
              ) : (
                <View style={f.listRow}>
                  <Text style={s.p}>{t('No changes waiting to send.')}</Text>
                </View>
              )}
            </View>
            <Button disabled={busy || !online} onPress={() => synchronize(true)}>
              {t('Sync now')}
            </Button>
            {!online && (
              <View style={[s.panel, { borderStyle: 'dashed', backgroundColor: colors.canvas }]}>
                <Heading small>{t('These need signal')}</Heading>
                <Text style={s.p}>{t('Taking a card payment')}</Text>
                <Text style={s.p}>{t('Sending a customer an arrival message')}</Text>
                <Text style={s.p}>{t('Searching beyond today’s saved route')}</Text>
              </View>
            )}
          </View>
        ) : tab === 'Today' ? (
          <DayOverview
            key={[snap?.activeShiftTimerId,...(snap?.visits??[]).map(v=>currentVisitTimer(v,ops))].join()}
            member={viewer.memberId}
            day={day}
            visits={visits}
            online={online}
            open={openVisit}
            nextId={next?.id}
            completed={completed}
            openTimes={() => choose('Timesheet')}
          />
        ) : tab === 'Schedule' || tab === 'Clients' ? (
          <WorkspaceSearch
            search={search}
            setSearch={(q) => {
              typedSearch.current = q;
              quickWrite('search', q);
              setSearch(q);
              void cache?.store.setPreference('search', q).catch((e) => setError(describe(e)));
            }}
            key={tab}
            online={online}
            today={day}
            cached={tab === 'Clients' ? available : visits}
            openVisit={openVisit}
            mode={tab === 'Schedule' ? 'itinerary' : 'search'}
          />
        ) : tab === 'Timesheet' ? (
          <FieldTimesheet
            onTimerChange={async shift=>{
              if (shift!==undefined && cache) {await cache.store.recordShiftTimer(shift);await reload();}
              void synchronize(true);
            }}
            member={viewer.memberId}
            day={day}
            timezone={snap?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
            online={online}
            visits={visits}
          />
        ) : (
          <View style={s.stack}>
            {tools}
            <Heading small>{t('Settings')}</Heading>
            <View style={s.panel}>
              <Button onPress={queuePage}>{t('Sync and offline')}</Button>
              {snap && (
                <>
                  <LocationControls viewer={viewer} deviceId={snap.deviceId} online={online} />
                  <MentionAlerts deviceId={snap.deviceId} online={online} openSignal={mentionOpen}/>
                  <VehicleControls snapshot={snap} online={online} />
                </>
              )}
            </View>
          </View>
        )}
      </ScrollView>
      <FieldDock selected={tab} choose={choose} />
    </View>
  );
}

function Visit({
  viewer,v,shiftTimer,pendingParts,checking,retrySync,syncBusy,newQuote,
  truckStock,
  ops,
  deviceId,
  online,
  connected,
  cache,
  queue,
  drawing,
  inking,
  back,
  badge,
  initiallyNotify,
  outerNotice,
}: {
  inking: boolean;
  back: () => void;
  badge: ReactNode;
  initiallyNotify: boolean;
  outerNotice: string;
  viewer:Viewer;
  newQuote:(client:string,property:string|null)=>Promise<void>;
  checking:boolean; retrySync:()=>void; syncBusy:boolean;
  shiftTimer:boolean;
  pendingParts:boolean;
  v: DayVisit;
  truckStock: NonNullable<FieldSnapshot['truckStock']>;
  ops: QueueEntry[];
  deviceId: string;
  online: boolean;
  connected: () => boolean;
  cache: Cache;
  queue: (id: string, b: FieldCommandBody, f?: StoredPhoto[]) => Promise<void>;
  drawing: (v: boolean) => void;
}) {
  const memberId=viewer.memberId;
  const [issuedId,setIssuedId]=useState<string>(),[paymentInvoiceId,setPaymentInvoiceId]=useState<string>();
  const [wrap, setWrap] = useState(false);
  const [note, setNote] = useState(''),
    [files, setFiles] = useState<StoredPhoto[]>([]),
    [captions, setCaptions] = useState<Record<string, string>>({}),
    [warn, setWarn] = useState(false),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [invoices, setInvoices] = useState<CollectibleInvoice[] | null>(null),
    [paymentNotice, setPaymentNotice] = useState('');
  const [paymentEligible, setPaymentEligible] = useState(false);
  const [invoiceLookupError, setInvoiceLookupError] = useState('');
  const [invoiceLookupRound, setInvoiceLookupRound] = useState(0);
  useEffect(() => {
    let current = true;
    setInvoices(null);
    setInvoiceLookupError('');
    if (wrap && online) {
      void collectible(v.id, deviceId, () => current && online)
        .then((available) => {
          if (!current) return;
          setPaymentEligible(available.eligible);
          setInvoices(available.invoices);
        }).catch((e) => { if (current) setInvoiceLookupError(describe(e)); });
    }
    return () => { current = false; };
  }, [v.id, deviceId, wrap, online, invoiceLookupRound]);
  const [draftReady, setDraftReady] = useState(false);
  const text = useRef('');
  useEffect(() => {
    let live = true;
    void cache.store.draft(v.id).then((draft) => {
      if (!live) return;
      text.current = draft.body;
      setNote(draft.body);
      setFiles(draft.files);
      setCaptions(draft.captions ?? {});
      setDraftReady(true);
    }).catch((e) => {
      if (live) setError(describe(e));
    });
    return () => { live = false; };
  }, [cache, v.id]);
  const oversizedNote = fieldNoteTooLong(note);
  const updateNote = (value: string) => {
    text.current = value;
    setNote(value);
    void cache.store.saveDraft(v.id, value).catch((e) => setError(describe(e)));
  };
  async function addPhoto(camera = false) {
    if (files.length >= fieldAttachmentLimit) throw new Error(t('A note can include up to 25 attachments.'));
    for (const source of await pickPhotos(camera,'note',fieldAttachmentLimit-files.length)) {
      const file=await cache.spool.prepare(source);
      await cache.store.saveDraft(v.id,text.current,file);
      setFiles(previous=>[...previous.filter(f=>f.hash!==file.hash),file]);
    }
  }
  const [draftWarning, setDraftWarning] = useState(false);
  const dirtyForms = useRef(new Set<string>());
  const [draftEpoch, setDraftEpoch] = useState(0);
  async function checkBilling() {
    if (!connected()) throw new Error(t('This action requires an internet connection.'));
    if (await cache.store.pendingParts(v.jobId)) throw new Error(t('Sync queued parts first'));
  }
  const [attempt, setAttempt] = useState<{
    invoiceId: string;
    commandId: string;
    collectionId: string;
  } | null>(null);
  useEffect(() => {
    let live = true;
    cache.store
      .pendingTerminal(v.id)
      .then((saved) => {
        if (live) setAttempt(saved);
      })
      .catch((e) => live && setError(describe(e)));
    return () => {
      live = false;
    };
  }, [cache, v.id]);
  const [presentation, setPresentation] = useState<{
    collectionId: string;
    invoiceId: string;
    clientSecret: string;
    locationRef: string;
  } | null>(null);
  useEffect(() => {
    if (!online) setPresentation(null);
  }, [online]);
  const completed =
    v.completed ||
    ops.some((o) => o.kind === 'complete_visit' && o.status !== 'superseded' && o.status !== 'conflict');
  const unanswered = v.checklists.flatMap((form) => {
    const values = checklistValues(form, ops);
    return form.questions
      .filter((q) => {
        if (!q.required) return false;
        const value = values[q.id];
        return (
          value == null ||
          (typeof value === 'string' && !value.trim()) ||
          (Array.isArray(value) && !value.length) ||
          (q.kind === 'signature' &&
            (!(value as { name?: string }).name || !(value as { strokes?: unknown[] }).strokes?.length))
        );
      })
      .map((q) => form.name + ' · ' + q.prompt);
  });
  const timer = currentVisitTimer(v, ops);
  const showTimer = v.allowTimer && (!completed || (v.completed && timer != null && timer === v.activeTimerId));
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  const readableStatus = completed
    ? v.completed
      ? t('Visit completed')
      : t('Completion saved on this device')
    : timer
      ? t('On site')
      : t('Scheduled visit');
  return (
    <>
      <ScrollView
        scrollEnabled={!inking}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={f.body}
      >
        <View style={f.headerRow}>
          <FieldBack
            label={t(wrap ? 'Back to visit' : 'Back to assigned visits')}
            title={t(wrap ? 'Back to visit' : 'Today')}
            onPress={wrap ? () => setWrap(false) : back}
          />
          {badge}
        </View>
        <View style={s.stack}>
          <Text style={f.status}>{readableStatus}</Text>
          <Heading>{wrap ? t('Wrap up') : v.title}</Heading>
          <Text style={s.p}>{wrap ? v.title : v.clientName}</Text>
          <Text style={s.small}>{v.address}</Text>
          {!wrap && !completed && !timer && v.allowComplete && <Text style={s.small}>{v.allowTimer
            ? t('Start the visit timer when work begins. Choose Finish visit when the work is complete.')
            : t('Choose Finish visit when the work is complete. A visit timer is unavailable for your current access.')
          }</Text>}
        </View>
        <Notice text={error} error />
        <Notice text={outerNotice} />
        {checking && <View style={f.lightInset}><Text>{t(syncBusy?'Showing saved copy · syncing…':'Showing saved copy · waiting for connection')}</Text>
          {!syncBusy && <Button onPress={retrySync}>{t('Try again')}</Button>}
        </View>}
        <View style={wrap ? {display:'none'} : s.stack}>
            {!!v.instructions && (
              <View style={f.lightInset}>
                <Text style={s.p}>{v.instructions}</Text>
              </View>
            )}
            {initiallyNotify && !completed && online && <NoticeControls visitId={v.id} online={online} initiallyOpen />}
            <Heading small>{t('The work')}</Heading>
            {v.checklists.map((form) => (
              <ChecklistForm
                key={form.id+'-'+draftEpoch}
                markDirty={dirty=>{if(dirty) dirtyForms.current.add(form.id);else dirtyForms.current.delete(form.id);}}
                store={cache.store} visitId={v.id}
                form={form}
                ops={ops}
                pick={async(camera,limit)=>Promise.all((await pickPhotos(camera,'checklist',limit)).map(p=>cache.spool.prepare(p)))}
                disabled={completed}
                drawing={drawing}
                save={(answers, photos) =>
                  queue(
                    v.id,
                    { kind: 'save_checklist', instanceId: form.id, expectedRevision: form.revision, answers },
                    photos,
                  )
                }
              />
            ))}
            {shiftTimer && !timer && <Notice text={t('End your shift timer in Timesheet before starting a visit timer.')} />}
            {showTimer && (
              <Button
                disabled={busy || (!timer && shiftTimer)}
                onPress={() =>
                  run(async () => {
                    const stop = Boolean(timer);
                    await queue(v.id, {
                      kind: 'timer_event',
                      timerId: timer ?? randomUUID(),
                      action: stop ? 'stop' : 'start',
                      instant: new Date().toISOString(),
                    });
                  })
                }
              >
                {timer ? t('Stop timer') : t('Start timer')}
              </Button>
            )}
            {v.allowNotes && (
              <View style={s.panel}>
                <Input
                  label={t('Visit note')}
                  multiline
                  editable={!completed && draftReady && !busy}
                  value={note}
                  onChangeText={updateNote}
                />
                <View style={s.row}>{files.map(file => (
                  <View key={file.hash} style={{width:'47%',gap:4}}>
                  <SavedThumbnail spool={cache.spool} file={file}/>
                  {file.mimeType === 'image/webp' ? <Text>{file.name}</Text> : <Input
                    label={t('Caption') + ' · ' + file.name}
                    value={captions[file.hash] ?? ''}
                    editable={!completed && !busy}
                    maxLength={250}
                    onChangeText={value => {
                      setCaptions(previous => ({ ...previous, [file.hash]: value }));
                      void cache.store.saveCaption(v.id,file.hash,value).catch(e=>setError(describe(e)));
                    }}
                  />}
                  </View>
                ))}</View>
                {oversizedNote && <Notice text={t(fieldNoteLimitMessage)} error />}
                <Text style={s.small}>
                  {files.length}
                  {t(' photos selected')}
                </Text>
                <View style={s.row}>
                  <Button
                    disabled={!draftReady || busy || completed || files.length >= fieldAttachmentLimit}
                    onPress={() =>
                      run(async () => {
                        await addPhoto();
                      })
                    }
                  >
                    {t('Add photo')}
                  </Button>
                  {(
                    <Button variant="primary"
                      disabled={!draftReady || busy || completed || files.length >= fieldAttachmentLimit}
                      onPress={() =>
                        run(async () => {
                          await addPhoto(true);
                        })
                      }
                    >
                      {t('Take photo')}
                    </Button>
                  )}
                </View>
                <Button
                  disabled={!draftReady || busy || completed || oversizedNote || files.length > fieldAttachmentLimit || (!note.trim() && !files.length)}
                  onPress={() =>
                    run(async () => {
                      const marks = files
                        .filter((file) => captions[file.hash]?.trim())
                        .map((file) => ({
                          assetId: 'local:' + file.hash,
                          text: captions[file.hash].trim(),
                        }));
                      await queue(
                        v.id,
                        {
                          kind: 'add_note',
                          body: note,
                          assetIds: [],
                          ...(marks.length > 0 && { captions: marks }),
                        },
                        files,
                      );
                      setCaptions({});
                      text.current='';setNote('');
                      setFiles([]);
                    })
                  }
                >
                  {t('Save note')}
                </Button>
              </View>
            )}
            <CachedRecords visit={v} online={online} store={cache.store}/>
            {!completed && truckStock.length > 0 && <TruckStock levels={truckStock} record={(level, quantity, billToJob) =>
              queue(v.id, { kind: 'deduct_stock', locationId: level.locationId, catalogItemId: level.catalogItemId, quantity, billToJob })} />}
            <Directions stop={v} />
            {online && (
              <>
                <VisitServices visit={v} viewer={viewer} newQuote={newQuote} pendingParts={pendingParts} checkBilling={checkBilling}/>
                <VisitRecords visitId={v.id} online={online} />
                <JobReceipt jobId={v.jobId} />
                {!initiallyNotify && !completed && <NoticeControls visitId={v.id} online={online} />}
              </>
            )}
            <CrewClock visitId={v.id} deviceId={deviceId} online={online} />
        </View>
        {wrap && (
          <>
            <View style={s.panel}>
              <Heading small>{t('What got done')}</Heading>
              {v.checklists.map((form) => (
                <Text key={form.id} style={s.p}>
                  {form.name} ·{' '}
                  {
                    Object.values(checklistValues(form, ops)).filter(
                      (answer) =>
                        answer !== null &&
                        answer !== undefined &&
                        answer !== '' &&
                        (!Array.isArray(answer) || answer.length > 0),
                    ).length
                  }{' '}
                  / {form.questions.length}
                </Text>
              ))}
              {!v.checklists.length && <Text style={s.small}>{t('No checklist assigned.')}</Text>}
              {ops
                .filter((o) => o.kind === 'add_note' && o.status !== 'superseded')
                .map((o) => (
                  <Text style={s.p} key={o.id}>
                    {o.body.kind === 'add_note' && o.body.body}
                    {o.photoHashes.length ? ' · ' + o.photoHashes.length + t(' photos') : ''}
                  </Text>
                ))}
              <Text style={s.small}>
                {t(
                  timer ? 'Your timer will stop when you complete this visit.' : 'No visit timer running.',
                )}
              </Text>
            </View>
            {v.allowComplete && !completed && (
              <>
                {unanswered.length > 0 && (
                  <>
                    <Text style={s.small}>
                      {t('Required answers still missing: ') + unanswered.join(', ')}
                    </Text>
                    <Check disabled={busy} checked={warn} onPress={() => setWarn(!warn)}>
                      {t('Acknowledge unanswered required fields')}
                    </Check>
                  </>
                )}
              </>
            )}
          </>
        )}
        {wrap && (
          <View style={s.stack}>
            <Heading small>{t('Review & Invoice')}</Heading>
            {online && <>
              {!issuedId && <VisitService tab="Job billing" visit={v} viewer={viewer} pendingParts={pendingParts} checkBilling={checkBilling}
                onIssued={id=>{setIssuedId(id);setInvoiceLookupRound(n=>n+1);}}/>}
              {!pendingParts && <SignInvoice key={issuedId ?? v.jobId} jobId={v.jobId} viewer={viewer} issuedId={issuedId}
                drawingChanged={drawing} onPaymentStep={id=>{setPaymentInvoiceId(id);setInvoiceLookupRound(n=>n+1);}}/>}
            </>}
            {!online && (
              <Text style={s.small}>
                {t('Connect to check for an issued invoice. The office can review billing after you complete the visit.')}
              </Text>
            )}
          </View>
        )}
        {pendingParts && <Notice text={t('Sync queued parts first')} />}
        {!wrap && (completed || !v.allowComplete) && <Button disabled={!online} onPress={()=>setWrap(true)}>{t('Review & Invoice')}</Button>}
        {!wrap && (
          <Button disabled={!online || busy || pendingParts} onPress={() => run(async () => {
            const available = await collectible(v.id, deviceId, connected);
            setPaymentEligible(available.eligible);
            setInvoices(available.invoices);
          })}>{t('Collect payment')}</Button>
        )}
        {wrap && online && invoices === null && (
          invoiceLookupError ? <>
            <Notice text={invoiceLookupError} error />
            <Button onPress={() => setInvoiceLookupRound((n) => n + 1)}>{t('Check invoices again')}</Button>
          </> : <Text style={s.small}>{t('Checking outstanding invoices…')}</Text>
        )}
        <Notice text={paymentNotice} />
        {online &&
          invoices &&
          (!invoices.length ? (
            <Text style={s.small}>{paymentEligible
              ? t('No payable invoice for this visit. The office can issue an invoice if billing is due.')
              : t('Payment collection is unavailable on this device or for your role. The office can review billing.')
            }</Text>
          ) : (
            invoices.filter(inv=>!wrap || inv.id===paymentInvoiceId).map((inv) => (
              <Button
                key={inv.id}
                disabled={busy || pendingParts}
                onPress={() =>
                  run(async () => {
                    await checkBilling();
                    const slot = `terminal:${inv.id}` as const;
                    const commandId=await cache.store.reserveTerminal(v.id,inv.id,inv.commandId);
                    const result = await collect(v.id, deviceId, inv.id, commandId, connected);
                    const pending={visitId:v.id,invoiceId:inv.id,commandId,collectionId:result.id};
                    const finished=['succeeded','declined'].includes(result.status);
                    await cache.store.setPreference(slot,finished?'':JSON.stringify(pending));
                    setAttempt(finished?null:pending);
                    if (
                      result.status === 'requires_presentation' &&
                      result.clientSecret &&
                      result.locationRef
                    )
                      setPresentation({
                        collectionId: result.id,
                        invoiceId: inv.id,
                        clientSecret: result.clientSecret,
                        locationRef: result.locationRef,
                      });
                    setPaymentNotice(
                      result.status === 'succeeded'
                        ? t('Payment collected.')
                        : result.status === 'requires_presentation'
                          ? t('Present the card on the connected payment terminal.')
                          : result.status === 'declined'
                            ? t('Payment declined.')
                            : t('Payment processing.'),
                    );
                    if (result.status === 'succeeded')
                      setInvoices((prev) => prev?.filter((i) => i.id !== inv.id) ?? []);

                  })
                }
              >
                {t(inv.collectionId ? 'Resume terminal attempt' : 'Tap to Pay / Card') + ' ' + money(inv.balanceMinor, inv.currency) + ' · ' + inv.number}
              </Button>
            ))
          ))}
        {online && attempt && <Button disabled={busy} onPress={()=>run(async()=>{
          const result=await request<{status:string}>('/v1/field/visits/'+v.id+'/card-present/'+attempt.collectionId+'/cancel','POST',{deviceId});
          if (result.status==='succeeded' || result.status==='declined') {
            await cache.store.setPreference(`terminal:${attempt.invoiceId}`,'');
            setAttempt(null);setPresentation(null);setInvoiceLookupRound(n=>n+1);
          }
          setPaymentNotice(t(result.status==='succeeded'?'Payment collected.':result.status==='declined'?'Payment attempt closed.':'Payment processing.'));
        })}>{t('Cancel terminal attempt')}</Button>}
        {online && !pendingParts && presentation && (
          <TapPresentation
            visitId={v.id}
            collectionId={presentation.collectionId}
            clientSecret={presentation.clientSecret}
            locationRef={presentation.locationRef}
            onResult={(status) => {
              setPaymentNotice(
                status === 'succeeded'
                  ? t('Payment collected.')
                  : status === 'processing'
                    ? t('Payment processing.')
                    : t('Payment declined.'),
              );
              if (status === 'succeeded')
                setInvoices((prev) => prev?.filter((i) => i.id !== presentation.invoiceId) ?? []);
              if (status !== 'processing') {
                void cache.store
                  .setPreference(`terminal:${presentation.invoiceId}`, '')
                  .catch((e) => setError(describe(e)));
                setAttempt(null);
              }
              setPresentation(null);
            }}
          />
        )}
      </ScrollView>
      {draftWarning && wrap && <View style={s.panel}>
        <Notice text={t('Review and save or discard your drafts before completing this visit.')} />
        <Button onPress={()=>{setDraftWarning(false);setWrap(false);}}>{t('Review and save drafts')}</Button>
        <Button disabled={busy} onPress={()=>run(async()=>{
          await cache.store.discardDrafts(v.id);dirtyForms.current.clear();setDraftEpoch(n=>n+1);setNote('');text.current='';setFiles([]);setCaptions({});setDraftWarning(false);
        })}>{t('Discard unsaved drafts')}</Button>
      </View>}
      {v.allowComplete && !completed && (
        <View style={f.bottom}>
          <Button
            variant={wrap ? 'accent' : 'primary'}
            disabled={busy || (wrap && ((!!timer && !v.allowTimer) || (unanswered.length > 0 && !warn)))}
            onPress={() =>
              wrap
                ? void run(async () => {
                    if (note.trim() || files.length || dirtyForms.current.size) {setDraftWarning(true);return;}
                    if (timer) await queue(v.id,{kind:'timer_event',action:'stop',timerId:timer,instant:new Date().toISOString()});
                    try { await queue(v.id,{kind:'complete_visit',acceptWarnings:warn}); }
                    catch(e){if ((e as {code?:string}).code==='UNSAVED_DRAFTS') setDraftWarning(true);else throw e;}
                  })
                : setWrap(true)
            }
          >
            {t(wrap ? timer ? 'Stop timer & complete' : 'Complete visit' : 'Finish visit')}
          </Button>
        </View>
      )}
    </>
  );
}

function SavedThumbnail({spool,file}:{spool:DeviceSpool;file:StoredPhoto}) {
  const [uri,setUri]=useState('');
  useEffect(()=>{
    let mounted=true,release:(()=>void)|undefined;
    spool.preview(file.hash).then(preview=>{
      if (mounted) {release=preview.release;setUri(preview.uri);} else preview.release();
    }).catch(()=>{});
    return ()=>{mounted=false;release?.();};
  },[spool,file.hash]);
  return uri ? <Image source={{uri}} accessibilityLabel={file.name} style={{width:'100%',height:100,borderRadius:6}}/> : null;
}
