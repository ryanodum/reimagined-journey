import { DayOverview } from './DayOverview';
import { FieldTimesheet } from './FieldTimesheet';
import { f, FieldBack, FieldDock, FieldIcon, readableDay, SyncBadge, type FieldTab } from './FieldChrome';
import { Directions, WorkspaceSearch } from './WorkspaceSearch';
import { t, stateLabel } from '../locale';
import { useCallback, useEffect, useRef, useState, type ReactNode, type ComponentRef } from 'react';
import { FieldText as Text } from '../FieldText';
import { AppState, Platform, ScrollView, View } from 'react-native';
import { useFieldConnection } from './connection';
import { CachedRecords } from './CachedRecords';
import { randomUUID } from 'expo-crypto';
import { fieldNoteLimitMessage, fieldNoteTooLong } from '../../../../packages/contracts/src/field-offline';
import { QueuedNoteRepair } from './QueuedNoteRepair';
import type {
  FieldSnapshot,
  ValidatedFieldDay,
  DayVisit,
  FieldCommandBody,
} from '../../../../packages/contracts/src/field-offline';
import type { QueueEntry, QueuedNoteReview, StoredPhoto } from '../../../../packages/domains/src/field-sync-store';
import { dayAt, currentVisitTimer } from '../../../../packages/domains/src/field-sync-store';
import { fieldStorage } from './local';
import { snapshot, transport, collectible, collect, type CollectibleInvoice } from './field-api';
import { photo } from './photo';
import { ChecklistForm, checklistValues } from './ChecklistForm';
import { JobReceipt } from '../Expenses';
import { TruckStock } from './TruckStock';
import { VisitServices } from './VisitServices';
import { VisitRecords } from './VisitRecords';
import { CrewClock } from './CrewClock';
import { VehicleControls } from '../vehicle/VehicleControls';
import { NoticeControls } from './NoticeControls';
import { LocationControls } from './LocationControls';
import {onMentionOpened} from "./mention-permission";
import { MentionAlerts } from "./MentionAlerts";
import { actionWaypoint } from './location-driver';
import { TapPresentation } from '../terminal/TapPresentation';
import { Button, Check, Heading, Input, Loading, Notice, colors, s } from '../ui';
import { describe, type Viewer } from '../transport';
import { money } from '../quotes';

type Cache = Awaited<ReturnType<typeof fieldStorage>>;
async function refreshDay(cache: Cache, previous?: ValidatedFieldDay) {
  try {
    const fresh = await snapshot(await cache.store.installKey(), previous);
    await cache.store.saveSnapshot(fresh);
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
  initialTab,
}: {
  viewer: Viewer;
  drawing: (v: boolean) => void;
  tools: ReactNode;
  initialTab?: FieldTab;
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

  const online = useFieldConnection();
  const [cache, setCache] = useState<Cache | null>(null),
    [snap, setSnap] = useState<FieldSnapshot | null>(null),
    [ops, setOps] = useState<QueueEntry[]>([]),
    [used, setUsed] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [discardId, setDiscardId] = useState<string | null>(null),
    [noteReview, setNoteReview] = useState<QueuedNoteReview | null>(null),
    [selected, setSelected] = useState<string | null>(null);
  const [freshness, setFreshness] = useState<'checking' | 'current' | 'stale'>('checking');
  const active = useRef(online);
  active.current = online;
  const [syncRound, setSyncRound] = useState(0);
  const rerun = useRef(false);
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
    const [sn, o, bytes] = await Promise.all([
      cache.store.snapshot(),
      cache.store.queue(),
      cache.store.cacheUsage(),
    ]);
    setSnap(sn);
    setOps(o);
    setUsed(bytes);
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
          const fresh = await refreshDay(cache);
          if (!cached) {
            // The route can render now. Keep visit writes behind reconciliation on cold entry.
            setSnap(await cache.store.snapshot());
          }
          const channel = transport(cache.spool);
          await cache.store.sync(
            {
              ...channel,
              send: async (cmd) => {
                const ack = await channel.send(cmd),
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
            await refreshDay(cache, fresh);
            confirmed = true;
          }
        }
      } catch (e) {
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
    if (!online) setFreshness('checking');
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
  async function queue(visit: string, body: FieldCommandBody, files: StoredPhoto[] = []) {
    if (!cache) throw new Error(t('Open the current-day schedule first.'));
    const id = await cache.store.enqueue(visit, body, files);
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
    else if (!online && v.allowTimer && v.localDay < today) {
      const timerId = currentVisitTimer(v,ops);
      if (timerId) overnight.push({visitId:v.id,title:v.title,timerId});
    }
  }
  const visit = visits.find((v) => v.id === selected) ?? null;
  const reviewedVisit = visits.find((v) => v.id === noteReview?.visitId);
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
  if (visit && freshness !== 'current' && online && !showQueue) {
    return (
      <View style={[f.canvas, f.body]}>
        <FieldBack label={t('Back to assigned visits')} title={t('Today')} onPress={() => setSelected(null)} />
        <Heading>{visit.title}</Heading>
        <Text style={s.p}>{visit.clientName}</Text>
        <Text style={s.small}>{visit.address}</Text>
        {badge}
        <Notice text={error} error />
        {!busy && <Button onPress={() => void synchronize(true)}>{t('Try again')}</Button>}
      </View>
    );
  }
  if (visit && cache && snap && !showQueue)
    return (
      <View style={f.canvas}>
        <Visit
          key={visit.id}
          memberId={viewer.memberId}
          v={visit}
          truckStock={snap.truckStock ?? []}
          ops={ops.filter((o) => o.visitId === visit.id)}
          deviceId={snap.deviceId}
          online={online}
          connected={() => active.current}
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
              {t(' pending ·')} {Math.ceil(used / 1000)}
              {t(' KB of 500 MB')}
            </Text>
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
                        <Text style={s.small}>{visits.find((v) => v.id === o.visitId)?.title}</Text>
                      </View>
                      <Text style={s.small}>
                        {o.status === 'done'
                          ? t('Synced')
                          : o.status === 'superseded'
                            ? t('Discarded')
                            : stateLabel(o.status)}
                      </Text>
                    </View>
                    {!!o.error && <Text style={s.small}>{t(o.error)}</Text>}
                    {o.status === 'conflict' && (
                      <View style={s.stack}>
                        {o.body.kind === 'add_note' && fieldNoteTooLong(o.body.body) ? (
                          visits.some((v) => v.id === o.visitId && v.allowNotes && !v.completed) &&
                          (!online || freshness === 'current') &&
                          <QueuedNoteRepair original={o.body.body} hasPhotos={!!o.photoHashes.length} busy={busy} save={async (value) => {
                            if (!cache) return;
                            try {
                              await cache.store.correctOversizedNote(o.id, value);
                              await reload();
                              if (active.current) void synchronize(true);
                            } catch (e) { setError(describe(e)); }
                          }} />
                        ) : online && freshness === 'current' && !visits.some(v => v.id === o.visitId) ? (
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
                              await cache.store.rebase(o.id);
                              await synchronize(true);
                            } catch (e) {
                              setError(describe(e));
                            }
                          }}
                        >
                          {review?.notes[0].id === o.id ? t('Retry this note only') : t('Retry against current visit')}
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
                            }}>{t('Retry all reviewed notes')}</Button>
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
            cached={visits}
            openVisit={openVisit}
            mode={tab === 'Schedule' ? 'itinerary' : 'search'}
          />
        ) : tab === 'Timesheet' ? (
          <FieldTimesheet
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
  memberId,v,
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
  memberId:string;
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
    const photo = await pick(camera);
    if (!photo) return;
    await cache.store.saveDraft(v.id, text.current, photo);
    setFiles((previous) => [...previous.filter((f) => f.hash !== photo.hash), photo]);
  }
  const paymentKey = useRef<{ id: string; key: string } | null>(null);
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
  async function pick(camera = false, purpose: 'note'|'checklist'='note') {
    const src = await photo(camera,purpose);
    return src ? cache.spool.prepare(src) : null;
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
        key={wrap ? 'wrap' : 'onsite'}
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
        {!wrap && (
          <>
            {!!v.instructions && (
              <View style={f.lightInset}>
                <Text style={s.p}>{v.instructions}</Text>
              </View>
            )}
            {initiallyNotify && !completed && online && <NoticeControls visitId={v.id} online={online} initiallyOpen />}
            <Heading small>{t('The work')}</Heading>
            {v.checklists.map((form) => (
              <ChecklistForm
                key={form.id + '-' + form.revision}
                form={form}
                ops={ops}
                pick={()=>pick(false,'checklist')}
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
            {showTimer && (
              <Button
                disabled={busy}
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
                {files.map(file => (
                  <Input
                    key={file.hash}
                    label={t('Photo annotation') + ' · ' + file.name}
                    value={captions[file.hash] ?? ''}
                    editable={!completed && !busy}
                    maxLength={250}
                    onChangeText={value => setCaptions(previous => ({ ...previous, [file.hash]: value }))}
                  />
                ))}
                {oversizedNote && <Notice text={t(fieldNoteLimitMessage)} error />}
                <Text style={s.small}>
                  {files.length}
                  {t(' photos selected')}
                </Text>
                <View style={s.row}>
                  <Button
                    disabled={!draftReady || busy || completed}
                    onPress={() =>
                      run(async () => {
                        await addPhoto();
                      })
                    }
                  >
                    {t('Add photo')}
                  </Button>
                  {Platform.OS !== 'web' && (
                    <Button
                      disabled={busy || completed}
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
                  disabled={!draftReady || busy || completed || oversizedNote || (!note.trim() && !files.length)}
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
            {!completed && truckStock.length > 0 && <TruckStock levels={truckStock} record={(level, quantity) =>
              queue(v.id, { kind: 'deduct_stock', locationId: level.locationId, catalogItemId: level.catalogItemId, quantity })} />}
            <Directions stop={v} />
            {online && (
              <>
                <VisitServices visit={v} memberId={memberId}/>
                <VisitRecords visitId={v.id} online={online} />
                <JobReceipt jobId={v.jobId} />
                {!initiallyNotify && !completed && <NoticeControls visitId={v.id} online={online} />}
              </>
            )}
            <CrewClock visitId={v.id} deviceId={deviceId} online={online} />
          </>
        )}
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
                  timer ? 'Stop the running timer before completing this visit.' : 'No visit timer running.',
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
            <Heading small>{t('Payment')}</Heading>
            {!online && (
              <Text style={s.small}>
                {t('Connect to check for an issued invoice. The office can review billing after you complete the visit.')}
              </Text>
            )}
          </View>
        )}
        {!wrap && (
          <Button disabled={!online || busy} onPress={() => run(async () => {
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
            invoices.map((inv) => (
              <Button
                key={inv.id}
                disabled={busy}
                onPress={() =>
                  run(async () => {
                    if (paymentKey.current?.id !== inv.id)
                      paymentKey.current = { id: inv.id, key: randomUUID() };
                    const result = await collect(v.id, deviceId, inv.id, paymentKey.current.key, connected);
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
                    if (result.status === 'declined') paymentKey.current = null;
                  })
                }
              >
                {t('Collect ') + money(inv.balanceMinor, inv.currency) + ' · ' + inv.number}
              </Button>
            ))
          ))}
        {online && presentation && (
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
              if (status === 'declined') paymentKey.current = null;
              setPresentation(null);
            }}
          />
        )}
      </ScrollView>
      {v.allowComplete && !completed && (
        <View style={f.bottom}>
          <Button
            variant={wrap ? 'accent' : 'primary'}
            disabled={busy || (wrap && (!!timer || (unanswered.length > 0 && !warn)))}
            onPress={() =>
              wrap
                ? void run(() => queue(v.id, { kind: 'complete_visit', acceptWarnings: warn }))
                : setWrap(true)
            }
          >
            {t(wrap ? 'Complete visit' : 'Finish visit')}
          </Button>
        </View>
      )}
    </>
  );
}
