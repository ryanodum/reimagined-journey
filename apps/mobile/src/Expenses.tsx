import { useState, useEffect, useRef } from 'react';
import { FieldText as Text } from './FieldText';
import { Platform, View } from 'react-native';
import { File as NativeFile } from 'expo-file-system';
import { fetch as nativeFetch } from 'expo/fetch';
import {
  type ExpenseWorkspace,
  type ExpenseView,
  type ExpenseDraft,
} from '../../../packages/contracts/src/expense-intake';
import { t } from './locale';
import { photo } from './field/photo';
import type { PhotoSource } from './field/spool.types';
import { request, url, fieldUploadHeaders, describe, sessionGeneration, checkResponseSession } from './transport';
import { commandId } from './upload';
import { Button, Heading, Input, Notice, Check, s } from './ui';
function money(minor: string | null) {
  if (!minor) return '';
  const n = BigInt(minor),
    abs = n < 0n ? -n : n;
  return (n < 0n ? '-' : '') + abs / 100n + '.' + (abs % 100n).toString().padStart(2, '0');
}
function cents(value: string) {
  const m = /^(-?)(\d{1,16})(?:\.(\d{1,2}))?$/.exec(value);
  if (!m) throw Error(t('Enter a monetary amount.'));
  return ((m[1] ? -1n : 1n) * (BigInt(m[2]) * 100n + BigInt((m[3] ?? '').padEnd(2, '0')))).toString();
}
import {RecordPhotoControl} from './field/PhotoMarkup';
export function JobReceipt({ jobId }: { jobId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={s.panel}>
      <Button onPress={() => setOpen(!open)}>{t(open ? 'Close job expenses' : 'Job expenses')}</Button>
      {open && <Expenses jobId={jobId} />}
    </View>
  );
}
export function Expenses({ jobId }: { jobId?: string }) {
  const [data, setData] = useState<ExpenseWorkspace | null>(null),
    [q, setQ] = useState(''),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [images, setImages] = useState<PhotoSource[]>([]),
    [editing, setEditing] = useState<ExpenseDraft | ExpenseView | 'manual' | null>(null);
  const receiptKey = useRef(commandId());
  const [amount, setAmount] = useState(''),
    [date, setDate] = useState(''),
    [title, setTitle] = useState(''),
    [supplier, setSupplier] = useState(''),
    [ref, setRef] = useState(''),
    [job, setJob] = useState<string | null>(jobId ?? null),
    [category, setCategory] = useState(''),
    [reimb, setReimb] = useState(false);
  const refresh = async () => {
    const value = await request<ExpenseWorkspace>(
      '/v1/expenses/workspace?' + new URLSearchParams({ ...(q ? { q } : {}), ...(jobId ? { jobId } : {}) }),
      'GET',
    );
    setData(value);
  };
  useEffect(() => {
    void refresh().catch((e) => setError(describe(e)));
  }, [jobId]);
  async function run(call: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await call();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  async function add(camera: boolean) {
    if (images.length >= 5) throw Error(t('A receipt can contain up to five photos.'));
    const selected = await photo(camera,'receipt');
    if (selected) {
      if (!['image/jpeg', 'image/png', 'image/heic', 'image/heif'].includes(selected.mimeType))
        throw Error(t('Choose a JPEG, PNG or HEIC receipt photo.'));
      receiptKey.current = commandId();
      setImages((a) => [...a, selected]);
    }
  }
  async function upload() {
    if (!images.length) return;
    const version = sessionGeneration();
    const files = images.map((f) => ({
      name: f.name,
      mime: f.mimeType,
      size: Platform.OS === 'web' ? f.file!.size : new NativeFile(f.uri).size,
    }));
    const { batchId } = await request<{ batchId: string }>('/v1/expenses/uploads', 'POST', {
      commandId: receiptKey.current,
      channel: jobId ? 'job' : 'mobile',
      mode: data?.canScan ? 'auto' : 'manual',
      jobId,
      files,
    });
    for (const [index, f] of images.entries()) {
      const path = url('/v1/expenses/uploads/' + batchId + '/files/' + (index + 1)),
        headers = { 'content-type': 'application/octet-stream', ...fieldUploadHeaders() };
      const res =
        Platform.OS === 'web'
          ? await fetch(path, { method: 'POST', headers, body: f.file, credentials: 'same-origin' })
          : await nativeFetch(path, { method: 'POST', headers, body: new NativeFile(f.uri) });
      await checkResponseSession(version, res.status);
      if (!res.ok) throw Error((await res.json()).error?.message ?? t('Receipt upload failed.'));
    }
    await request('/v1/expenses/uploads/' + batchId + '/submit', 'POST', {});
    receiptKey.current = commandId();
    setImages([]);
    setNotice(t('Receipt submitted for review.'));
    await refresh();
  }
  function edit(row: typeof editing) {
    if (!row || !data) return;
    const value = row === 'manual' ? null : row,
      d = value && 'batchId' in value ? value : null,
      e = value && 'workerId' in value ? value : null;
    setAmount(money(value?.amountMinor ?? null));
    setDate(value?.date ?? data.today);
    setTitle(e?.title ?? d?.supplier ?? '');
    setSupplier(value?.supplier ?? '');
    setRef(e?.receiptReference ?? d?.invoiceReference ?? '');
    setJob(e?.jobId ?? d?.proposedJobId ?? jobId ?? null);
    setCategory(e?.categoryId ?? data.categories[0]?.id ?? '');
    setReimb(e?.reimbursable ?? false);
    setEditing(row);
  }
  async function save(action: 'approve' | 'reject' | 'save') {
    if (!editing) return;
    const draft = editing !== 'manual' && 'batchId' in editing ? editing : null;
    if (draft && action === 'reject') {
      await request('/v1/expenses/drafts/' + draft.id, 'POST', {
        commandId: commandId(),
        revision: draft.revision,
        action,
      });
    } else {
      const body = {
        commandId: commandId(),
        title,
        supplier,
        jobId: job,
        categoryId: category,
        amountMinor: cents(amount),
        reimbursable: reimb,
      };
      if (draft)
        await request('/v1/expenses/drafts/' + draft.id, 'POST', {
          ...body,
          date,
          reference: ref,
          action,
          revision: draft.revision,
        });
      else if (editing !== 'manual' && 'workerId' in editing)
        await request('/v1/expenses/records/' + editing.id, 'PATCH', {
          ...body,
          workerId: editing.workerId,
          receiptReference: ref,
          expenseOn: date,
          revision: editing.revision,
        });
      else await request('/v1/expenses/records', 'POST', { ...body, receiptReference: ref, expenseOn: date });
    }
    setEditing(null);
    setNotice(t('Expense details saved.'));
    await refresh();
  }
  const draft = editing && editing !== 'manual' && 'batchId' in editing ? editing : null;
  return (
    <View style={s.stack}>
      <Heading>{t('Expenses')}</Heading>
      <Notice text={error} error />
      <Notice text={notice} />
      {data && (
        <>
          <View style={s.panel}>
            <Heading small>{t('Receipt photos')}</Heading>
            <Text style={s.small}>{t('Attach up to five photos of one receipt.')}</Text>
            {images.map((x, i) => (
              <Button
                key={i}
                variant="text"
                onPress={() => {
                  setImages(images.filter((_, n) => n !== i));
                  receiptKey.current = commandId();
                }}
              >
                {t('Remove') + ' ' + x.name}
              </Button>
            ))}
            <View style={s.row}>
              <Button disabled={busy || images.length === 5} onPress={() => void run(() => add(false))}>
                {t('Choose receipt photo')}
              </Button>
              {Platform.OS !== 'web' && (
                <Button disabled={busy || images.length === 5} onPress={() => void run(() => add(true))}>
                  {t('Take receipt photo')}
                </Button>
              )}
            </View>
            <Button disabled={busy || !images.length} onPress={() => void run(upload)}>
              {t(data.canScan ? 'Scan receipt' : 'Attach receipt for manual review')}
            </Button>
          </View>
          <Input label={t('Search supplier or title')} value={q} onChangeText={setQ} />
          <View style={s.row}>
            <Button onPress={() => void run(refresh)}>{t('Search expenses')}</Button>
            <Button onPress={() => edit('manual')}>{t('New expense')}</Button>
          </View>
          {editing && (
            <View style={s.panel}>
              <Heading small>{t(draft ? 'Review receipt' : 'Expense details')}</Heading>
              {draft?.matchReason && <Text style={s.small}>{t(draft.matchReason)}</Text>}
              {draft?.reviewNote && <Text style={s.small}>{t(draft.reviewNote)}</Text>}
              {draft?.files.filter(file=>file.mime.startsWith('image/')).map(file=><RecordPhotoControl key={file.id} record="receipt" parentId={draft.id} assetId={file.id} name={file.name}/>)}
              {editing!=='manual'&&'workerId' in editing&&editing.receiptAssetId&&<RecordPhotoControl record="expense" parentId={editing.id} assetId={editing.receiptAssetId} name={t('Receipt photo')}/>}
              <Input label={t('Expense title')} value={title} onChangeText={setTitle} />
              <Input label={t('Supplier')} value={supplier} onChangeText={setSupplier} />
              <Input label={t('Receipt reference')} value={ref} onChangeText={setRef} />
              <Input label={t('Expense date')} value={date} onChangeText={setDate} />
              <Input
                label={t('Amount') + ' (' + data.currency + ')'}
                value={amount}
                keyboardType="decimal-pad"
                onChangeText={setAmount}
              />
              <Text style={s.strong}>{t('Category')}</Text>
              {data.categories.map((x) => (
                <Check key={x.id} checked={category === x.id} onPress={() => setCategory(x.id)}>
                  {x.name === 'General expenses' ? t('General expenses') : x.name}
                </Check>
              ))}
              <Text style={s.strong}>{t('Job')}</Text>
              <Check checked={job === null} onPress={() => setJob(null)}>
                {t('General expense')}
              </Check>
              {data.jobs.map((j) => (
                <Check key={j.id} checked={job === j.id} onPress={() => setJob(j.id)}>
                  {'#' + j.number + ' ' + j.title}
                </Check>
              ))}
              <Check
                checked={reimb}
                disabled={editing !== 'manual' && 'workerId' in editing}
                onPress={() => setReimb(!reimb)}
              >
                {t('Reimbursable')}
              </Check>
              <Button disabled={busy} variant="primary" onPress={() => void run(() => save('approve'))}>
                {t(draft ? 'Approve and post expense' : 'Save expense')}
              </Button>
              {draft && (
                <>
                  <Button disabled={busy} onPress={() => void run(() => save('save'))}>
                    {t('Save receipt draft')}
                  </Button>
                  <Button disabled={busy} onPress={() => void run(() => save('reject'))}>
                    {t('Reject receipt')}
                  </Button>
                </>
              )}
              <Button variant="text" onPress={() => setEditing(null)}>
                {t('Cancel')}
              </Button>
            </View>
          )}
          <Heading small>{t('Receipt review')}</Heading>
          <Button onPress={() => void run(refresh)}>{t('Refresh receipts')}</Button>
          {data.drafts.map((d) => (
            <View key={d.id} style={s.panel}>
              <Text style={s.strong}>{d.supplier ?? d.name}</Text>
              <Text style={s.small}>
                {d.state === 'queued'
                  ? t('Reading document')
                  : money(d.amountMinor) + ' ' + (d.currency ?? data.currency)}
              </Text>
              <Button disabled={d.state === 'queued'} onPress={() => edit(d)}>
                {t('Review receipt')}
              </Button>
            </View>
          ))}
          <Heading small>{t('Posted expenses')}</Heading>
          {data.expenses.map((e) => (
            <View key={e.id} style={s.panel}>
              <Text style={s.strong}>{e.title}</Text>
              <Text style={s.small}>
                {e.supplier} · {e.date} · {money(e.amountMinor)} {e.currency}
              </Text>
              <Button disabled={e.paid} onPress={() => edit(e)}>
                {t('Edit expense')}
              </Button>
            </View>
          ))}
        </>
      )}
    </View>
  );
}
