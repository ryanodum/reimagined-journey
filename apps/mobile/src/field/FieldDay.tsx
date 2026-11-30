import {Directions,WorkspaceSearch} from './WorkspaceSearch';
import { t, stateLabel } from '../locale';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { useNetworkState } from 'expo-network';
import { randomUUID } from 'expo-crypto';
import type {
  FieldSnapshot,
  DayVisit,
  FieldCommandBody,
} from '../../../../packages/contracts/src/field-offline';
import type { QueueEntry, StoredPhoto } from '../../../../packages/domains/src/field-sync-store';
import { dayAt, currentVisitTimer } from '../../../../packages/domains/src/field-sync-store';
import { fieldStorage } from './local';
import { snapshot, transport, collectible, collect, type CollectibleInvoice } from './field-api';
import { photo } from './photo';
import { ChecklistForm, checklistValues } from './ChecklistForm';
import { JobReceipt } from '../Expenses';
import { VisitRecords } from './VisitRecords';
import { CrewClock } from './CrewClock';
import { VehicleControls } from '../vehicle/VehicleControls';
import { NoticeControls } from './NoticeControls';
import { LocationControls } from './LocationControls';
import { actionWaypoint } from './location-driver';
import { TapPresentation } from '../terminal/TapPresentation';
import { Button, Check, Heading, Input, Loading, Notice, s } from '../ui';
import { describe, type Viewer } from '../transport';
import { money } from '../quotes';

type Cache = Awaited<ReturnType<typeof fieldStorage>>;
const handles = new Map<string, Promise<Cache>>();
function cacheFor(viewer: Viewer) {
  const key = viewer.tenantId + '/' + viewer.memberId;
  let task = handles.get(key);
  if (!task) {
    task = fieldStorage(viewer).catch((e) => {
      handles.delete(key);
      throw e;
    });
    handles.set(key, task);
  }
  return task;
}
export function FieldDay({ viewer, drawing }: { viewer: Viewer; drawing: (v: boolean) => void }) {
  const network = useNetworkState();
  const [browserOnline, setBrowserOnline] = useState(
      Platform.OS === 'web' ? navigator.onLine : true
    ),
    [cache, setCache] = useState<Cache | null>(null),
    [snap, setSnap] = useState<FieldSnapshot | null>(null),
    [ops, setOps] = useState<QueueEntry[]>([]),
    [used, setUsed] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [selected, setSelected] = useState<string | null>(null);
  const online =
    Platform.OS === 'web'
      ? browserOnline
      : network.isConnected !== false && network.isInternetReachable !== false;
  const active = useRef(online);
  active.current = online;
  const [syncRound, setSyncRound] = useState(0);
  const rerun = useRef(false);
  const running = useRef(false),
    liveEvents = useRef(new Map<string, number>());
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const change = () => setBrowserOnline(navigator.onLine);
    window.addEventListener('online', change);
    window.addEventListener('offline', change);
    return () => {
      window.removeEventListener('online', change);
      window.removeEventListener('offline', change);
    };
  }, []);
  useEffect(() => {
    let current = true;
    cacheFor(viewer)
      .then((c) => {
        if (current) setCache(c);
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
      setError('');
      try {
        await reload();
        if (active.current) {
          const fresh = await snapshot(await cache.store.installKey());
          await cache.store.saveSnapshot(fresh);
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
                  void actionWaypoint(fresh.deviceId, cmd.visitId, kind, ack.resourceId).catch(
                    (e) => setNotice(t('Work synced. Location unavailable: ') + describe(e))
                  );
                return ack;
              },
            },
            () => active.current,
            force
          );
          if (active.current)
            await cache.store.saveSnapshot(await snapshot(await cache.store.installKey()));
        }
        await reload();
      } catch (e) {
        setError(describe(e));
      } finally {
        running.current = false;
        setBusy(false);
        if (rerun.current) {
          rerun.current = false;
          setSyncRound((n) => n + 1);
        }
      }
    },
    [cache, reload]
  );
  useEffect(() => {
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
  const visits = (snap?.visits ?? []).filter((v) => v.localDay === dayAt(new Date(), v.timezone));
  const visit = visits.find((v) => v.id === selected) ?? null;
  return (
    <View style={s.section}>
      <View style={s.between}>
        <Heading>{t('Field day')}</Heading>
        <Text style={s.small}>{online ? t('Online') : t('Offline')}</Text>
      </View>
      <Notice text={error} error />
      <Notice text={notice} />
      {busy && <Loading />}
      {!snap && !busy && (
        <Text style={s.p}>{t('Open the assigned schedule online to cache today’s visits.')}</Text>
      )}
      {snap && (
        <Text style={s.small}>
          {snap.localDay} · {snap.timezone}
        </Text>
      )}
      {visit && cache ? (
        <>
          <Button
            onPress={() => {
              setSelected(null);
              setNotice('');
            }}
          >
            {t('Back to assigned visits')}
          </Button>
          <Visit
            key={visit.id}
            v={visit}
            ops={ops.filter((o) => o.visitId === visit.id)}
            deviceId={snap!.deviceId}
            online={online}
            connected={() => active.current}
            cache={cache}
            queue={queue}
            drawing={drawing}
          />
        </>
      ) : (
        <>
          <WorkspaceSearch online={online} today={snap?.localDay??new Date().toISOString().slice(0,10)} cached={visits} openVisit={setSelected}/>
          <Heading small>{t('Assigned visits')}</Heading>
          {snap && !visits.length && (
            <Text style={s.small}>{t('No visits cached for today.')}</Text>
          )}
          {visits.map((v) => (
            <View key={v.id} style={s.panel}>
              <Text style={s.strong}>{v.title}</Text>
              <Text style={s.small}>
                {v.clientName} · {v.address}
              </Text>
              <Button label={t('Open ') + v.title} onPress={() => setSelected(v.id)}>
                {t('Open visit')}
              </Button>
            </View>
          ))}
        </>
      )}
      {snap && !visit && (
        <>
          <LocationControls viewer={viewer} deviceId={snap.deviceId} online={online} />
          <VehicleControls snapshot={snap} online={online} />
        </>
      )}
      {visit && online && <NoticeControls visitId={visit.id} online={online} />}
      <View style={s.between}>
        <Heading small>{t('Sync queue')}</Heading>
        <Button disabled={busy || !online} onPress={() => synchronize(true)}>
          {t('Sync now')}
        </Button>
      </View>
      <Text style={s.small}>
        {ops.filter((o) => !['done', 'superseded'].includes(o.status)).length}
        {t(' pending ·')} {Math.ceil(used / 1000)}
        {t(' KB of 500 MB')}
      </Text>
      {ops
        .slice(-30)
        .reverse()
        .map((o) => (
          <View style={s.line} key={o.id}>
            <Text style={s.strong}>
              {stateLabel(o.kind)} · {o.status === 'done' ? t('Synced') : stateLabel(o.status)}
            </Text>
            {!!o.error && <Text style={s.small}>{t(o.error)}</Text>}
            {o.status === 'conflict' && (
              <Button
                disabled={!online || busy}
                onPress={async () => {
                  if (!cache) return;
                  try {
                    await cache.store.saveSnapshot(await snapshot(await cache.store.installKey()));
                    await cache.store.rebase(o.id);
                    await synchronize(true);
                  } catch (e) {
                    setError(describe(e));
                  }
                }}
              >
                {t('Retry against current visit')}
              </Button>
            )}
          </View>
        ))}
    </View>
  );
}
function Visit({
  v,
  ops,
  deviceId,
  online,
  connected,
  cache,
  queue,
  drawing,
}: {
  v: DayVisit;
  ops: QueueEntry[];
  deviceId: string;
  online: boolean;
  connected: () => boolean;
  cache: Cache;
  queue: (id: string, b: FieldCommandBody, f?: StoredPhoto[]) => Promise<void>;
  drawing: (v: boolean) => void;
}) {
  const [note, setNote] = useState(''),
    [files, setFiles] = useState<StoredPhoto[]>([]),
    [warn, setWarn] = useState(false),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [invoices, setInvoices] = useState<CollectibleInvoice[] | null>(null),
    [paymentNotice, setPaymentNotice] = useState('');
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
    v.completed || ops.some((o) => o.kind === 'complete_visit' && o.status !== 'superseded');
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
            (!(value as { name?: string }).name ||
              !(value as { strokes?: unknown[] }).strokes?.length))
        );
      })
      .map((q) => form.name + ' · ' + q.prompt);
  });
  const timer = currentVisitTimer(v, ops);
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
  async function pick(camera = false) {
    const src = await photo(camera);
    return src ? cache.spool.prepare(src) : null;
  }
  return (
    <View style={s.stack}>
      <Heading small>{v.title}</Heading>
      <Text style={s.p}>{v.clientName}</Text>
      <Text style={s.small}>{v.address}</Text>
      <Directions stop={v}/>
      {!!v.instructions && <Text style={s.p}>{v.instructions}</Text>}
      <Notice text={error} error />
      {online && <VisitRecords visitId={v.id} online={online} />}
      {online && <JobReceipt jobId={v.jobId}/>}
      <CrewClock visitId={v.id} deviceId={deviceId} online={online} />
      {v.allowTimer && (
        <Button
          disabled={busy || completed}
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
            editable={!completed}
            value={note}
            onChangeText={setNote}
          />
          <Text style={s.small}>
            {files.length}
            {t(' photos selected')}
          </Text>
          <View style={s.row}>
            <Button
              disabled={busy || completed}
              onPress={() =>
                run(async () => {
                  const f = await pick();
                  if (f) setFiles((prev) => [...prev.filter((x) => x.hash !== f.hash), f]);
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
                    const f = await pick(true);
                    if (f) setFiles((prev) => [...prev.filter((x) => x.hash !== f.hash), f]);
                  })
                }
              >
                {t('Take photo')}
              </Button>
            )}
          </View>
          <Button
            disabled={busy || completed || (!note.trim() && !files.length)}
            onPress={() =>
              run(async () => {
                await queue(v.id, { kind: 'add_note', body: note, assetIds: [] }, files);
                setNote('');
                setFiles([]);
              })
            }
          >
            {t('Save note')}
          </Button>
        </View>
      )}
      {v.checklists.map((f) => (
        <ChecklistForm
          key={f.id + '-' + f.revision}
          form={f}
          ops={ops}
          pick={pick}
          disabled={completed}
          drawing={drawing}
          save={(answers, photos) =>
            queue(
              v.id,
              { kind: 'save_checklist', instanceId: f.id, expectedRevision: f.revision, answers },
              photos
            )
          }
        />
      ))}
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
          <Button
            variant="primary"
            disabled={busy || !!timer || (unanswered.length > 0 && !warn)}
            onPress={() => run(() => queue(v.id, { kind: 'complete_visit', acceptWarnings: warn }))}
          >
            {t('Complete visit')}
          </Button>
        </>
      )}
      {completed && (
        <Text style={s.strong}>
          {v.completed ? t('Visit completed') : t('Completion saved on this device')}
        </Text>
      )}
      <Button
        disabled={!online || busy}
        onPress={() =>
          run(async () => {
            const r = await collectible(v.id, deviceId, connected);
            setInvoices(r.eligible ? r.invoices : []);
          })
        }
      >
        {t('Collect payment')}
      </Button>
      <Notice text={paymentNotice} />
      {online &&
        invoices &&
        (!invoices.length ? (
          <Text style={s.small}>{t('No eligible outstanding invoices.')}</Text>
        ) : (
          invoices.map((inv) => (
            <Button
              key={inv.id}
              disabled={busy}
              onPress={() =>
                run(async () => {
                  if (paymentKey.current?.id !== inv.id)
                    paymentKey.current = { id: inv.id, key: randomUUID() };
                  const result = await collect(
                    v.id,
                    deviceId,
                    inv.id,
                    paymentKey.current.key,
                    connected
                  );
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
                          : t('Payment processing.')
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
                  : t('Payment declined.')
            );
            if (status === 'succeeded')
              setInvoices((prev) => prev?.filter((i) => i.id !== presentation.invoiceId) ?? []);
            if (status === 'declined') paymentKey.current = null;
            setPresentation(null);
          }}
        />
      )}
    </View>
  );
}
