'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { graph, message } from '../lib/staff';
import { Alert } from './ui';

type Equipment = {
  id: string;
  model: string;
  serialNumber: string | null;
  manufacturer: string | null;
  equipmentType: string | null;
  installedOn: string | null;
  warrantyExpiresOn: string | null;
  retiredOn: string | null;
  notes: string | null;
  photos: {
    id: string;
    mediaAssetId: string;
    name: string;
    originKey: string | null;
    caption: string | null;
  }[];
  history: { id: string; performedOn: string; eventKind: string; description: string }[];
};
const query = `query($propertyId:ID!,$includeRetired:Boolean,$warrantyExpiringBefore:String){
  propertyEquipmentEditable(propertyId:$propertyId)
  listPropertyEquipment(propertyId:$propertyId,includeRetired:$includeRetired,warrantyExpiringBefore:$warrantyExpiringBefore){
    id model serialNumber manufacturer equipmentType installedOn warrantyExpiresOn retiredOn notes
    photos{id mediaAssetId name originKey caption} history{id performedOn eventKind description}
  }}`;
export function EquipmentPanel({
  propertyId,
  clientId,
  jobId,
}: {
  propertyId: string;
  clientId: string;
  jobId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [editable, setEditable] = useState(false);
  const [items, setItems] = useState<Equipment[]>([]);
  const [retired, setRetired] = useState(false),
    [before, setBefore] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [loading, setLoading] = useState(false),
    [saving, setSaving] = useState(false);
  const [error, setError] = useState(''),
    [version, reload] = useState(0);
  const command = useRef<{ hash: string; id: string } | null>(null);
  const uploadCommand = useRef<{ file: File; id: string } | null>(null);
  const draft = items.find((item) => item.id === editing);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setItems([]);
    setEditable(false);
    setLoading(true);
    setError('');
    graph<{ listPropertyEquipment: Equipment[]; propertyEquipmentEditable: boolean }>(
      query,
      { propertyId, includeRetired: retired, warrantyExpiringBefore: before || null },
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) {
          setItems(data.listPropertyEquipment);
          setEditable(data.propertyEquipmentEditable);
          setEditing(null);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, propertyId, retired, before, version]);
  async function mutate(action: string, type: string, data: Record<string, unknown>) {
    const hash = JSON.stringify([action, propertyId, data]);
    if (command.current?.hash !== hash) command.current = { hash, id: crypto.randomUUID() };
    await graph('mutation($input:' + type + '!){' + action + '(input:$input){id}}', {
      input: { propertyId, ...data, requestId: command.current.id },
    });
    command.current = null;
    setEditing(null);
    reload((v) => v + 1);
  }
  async function run(fn: () => Promise<void>) {
    setSaving(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setSaving(false);
    }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    void run(() =>
      mutate(
        draft ? 'updatePropertyEquipment' : 'createPropertyEquipment',
        draft ? 'UpdatePropertyEquipmentInput' : 'CreatePropertyEquipmentInput',
        {
          ...data,
          serialNumber: data.serialNumber || null,
          installedOn: data.installedOn || null,
          warrantyExpiresOn: data.warrantyExpiresOn || null,
          equipmentId: draft?.id,
        },
      ),
    );
  }
  function upload(event: FormEvent<HTMLFormElement>, equipmentId: string) {
    event.preventDefault();
    const data = new FormData(event.currentTarget),
      file = data.get('file');
    if (!(file instanceof File) || !file.size) return;
    if (uploadCommand.current?.file !== file) uploadCommand.current = { file, id: crypto.randomUUID() };
    const uploadId = uploadCommand.current.id;
    void run(async () => {
      const response = await fetch(
        '/api/media-library/clients/' + clientId + '/assets?propertyId=' + propertyId,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'x-command-id': uploadId,
            'x-field-filename': encodeURIComponent(file.name),
            'x-field-mime': file.type,
          },
          body: file,
        },
      );
      const result = await response.json();
      if (!response.ok) throw Error(result.error?.message ?? 'Photo upload failed.');
      await mutate('attachEquipmentPhoto', 'AttachEquipmentPhotoInput', {
        equipmentId,
        mediaAssetId: result.id,
        caption: data.get('caption'),
      });
    });
  }
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Equipment</summary>
      {open && (
        <fieldset disabled={saving}>
          <label>
            <input type="checkbox" checked={retired} onChange={(e) => setRetired(e.target.checked)} /> Include
            retired equipment
          </label>
          <label>
            Warranty expires before
            <input type="date" value={before} onChange={(e) => setBefore(e.target.value)} />
          </label>
          <Alert>{error}</Alert>
          {loading ? (
            <p role="status">Loading equipment…</p>
          ) : (
            <>
              {!items.length && !error && <p>No equipment matches these filters.</p>}
              {items.map((item) => (
                <article key={item.id}>
                  <h4>{[item.manufacturer, item.model].filter(Boolean).join(' ')}</h4>
                  <p>
                    {[item.equipmentType, item.serialNumber && 'Serial ' + item.serialNumber]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  {item.installedOn && <p>Installed {item.installedOn}</p>}
                  {item.warrantyExpiresOn && <p>Warranty expires {item.warrantyExpiresOn}</p>}
                  {item.retiredOn && <p>Retired {item.retiredOn}</p>}
                  {item.notes && <p>{item.notes}</p>}
                  {item.photos.map((photo) => (
                    <figure key={photo.id}>
                      {photo.originKey && (
                        <img
                          width={160}
                          loading="lazy"
                          src={
                            '/api/media-library/' +
                            photo.mediaAssetId +
                            '?view=preview&origin=' +
                            encodeURIComponent(photo.originKey)
                          }
                          alt={photo.caption || photo.name}
                        />
                      )}
                      <figcaption>{photo.caption || photo.name}</figcaption>
                      {editable && !item.retiredOn && (
                        <button
                          type="button"
                          onClick={() =>
                            void run(() =>
                              mutate('removeEquipmentPhoto', 'RemoveEquipmentPhotoInput', {
                                equipmentId: item.id,
                                photoId: photo.id,
                              }),
                            )
                          }
                        >
                          Remove photo
                        </button>
                      )}
                    </figure>
                  ))}
                  {!!item.history.length && (
                    <details>
                      <summary>Service history</summary>
                      <ul>
                        {item.history.map((row) => (
                          <li key={row.id}>
                            {row.performedOn} · {row.eventKind} · {row.description}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  {editable && !item.retiredOn && (
                    <>
                      <details>
                        <summary>Record service</summary>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            const fields = Object.fromEntries(new FormData(e.currentTarget));
                            void run(() =>
                              mutate('recordEquipmentService', 'EquipmentServiceInput', {
                                ...fields,
                                equipmentId: item.id,
                                jobId,
                              }),
                            );
                          }}
                        >
                          <label>
                            Service type{' '}
                            <select name="eventKind">
                              {['installed', 'inspection', 'maintenance', 'repair', 'retired'].map((k) => (
                                <option key={k} value={k}>
                                  {k}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            Performed on{' '}
                            <input
                              type="date"
                              name="performedOn"
                              required
                              defaultValue={new Date().toLocaleDateString('en-CA')}
                            />
                          </label>
                          <label>
                            Description <textarea name="description" required maxLength={2000} />
                          </label>
                          <button>Log service</button>
                        </form>
                      </details>
                      <button type="button" onClick={() => setEditing(item.id)}>
                        Edit equipment
                      </button>
                      <details>
                        <summary>Add photo</summary>
                        <form onSubmit={(e) => upload(e, item.id)}>
                          <label>
                            Photo
                            <input name="file" required type="file" accept="image/*" />
                          </label>
                          <label>
                            Caption
                            <input name="caption" maxLength={1000} />
                          </label>
                          <button>Attach photo</button>
                        </form>
                      </details>
                      <details>
                        <summary>Retire equipment</summary>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            const retiredOn = new FormData(e.currentTarget).get('retiredOn');
                            void run(() =>
                              mutate('retirePropertyEquipment', 'RetirePropertyEquipmentInput', {
                                equipmentId: item.id,
                                retiredOn,
                              }),
                            );
                          }}
                        >
                          <label>
                            Retirement date
                            <input
                              type="date"
                              name="retiredOn"
                              required
                              min={item.installedOn ?? undefined}
                            />
                          </label>
                          <button>Retire</button>
                        </form>
                      </details>
                    </>
                  )}
                </article>
              ))}
              {!editable ? null : editing === null ? (
                <button type="button" onClick={() => setEditing('new')}>
                  Add equipment
                </button>
              ) : (
                <form key={editing} className="form" onSubmit={save}>
                  <label>
                    Model
                    <input name="model" required maxLength={200} defaultValue={draft?.model} />
                  </label>
                  <label>
                    Serial number
                    <input name="serialNumber" maxLength={200} defaultValue={draft?.serialNumber ?? ''} />
                  </label>
                  <label>
                    Manufacturer
                    <input name="manufacturer" maxLength={200} defaultValue={draft?.manufacturer ?? ''} />
                  </label>
                  <label>
                    Equipment type
                    <input name="equipmentType" maxLength={200} defaultValue={draft?.equipmentType ?? ''} />
                  </label>
                  <label>
                    Installed on
                    <input name="installedOn" type="date" defaultValue={draft?.installedOn ?? ''} />
                  </label>
                  <label>
                    Warranty expires on
                    <input
                      name="warrantyExpiresOn"
                      type="date"
                      defaultValue={draft?.warrantyExpiresOn ?? ''}
                    />
                  </label>
                  <label>
                    Notes
                    <textarea name="notes" maxLength={10000} defaultValue={draft?.notes ?? ''} />
                  </label>
                  <button>Save equipment</button>{' '}
                  <button type="button" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </form>
              )}
            </>
          )}
        </fieldset>
      )}
    </details>
  );
}

export function WarrantyDirectory() {
  const [before, setBefore] = useState(''),
    [error, setError] = useState('');
  const [rows, setRows] = useState<
    {
      id: string;
      model: string;
      clientId: string;
      clientName: string;
      address: string;
      warrantyExpiresOn: string;
    }[]
  >([]);
  useEffect(() => {
    if (!before) return;
    const controller = new AbortController();
    graph<{ listExpiringEquipmentWarranties: typeof rows }>(
      'query($d:String!){listExpiringEquipmentWarranties(beforeDate:$d){id model clientId clientName address warrantyExpiresOn}}',
      { d: before },
      controller.signal,
    )
      .then((r) => {
        if (!controller.signal.aborted) {
          setRows(r.listExpiringEquipmentWarranties);
          setError('');
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [before]);
  return (
    <details>
      <summary>Expiring equipment warranties</summary>
      <label>
        Warranty expires before{' '}
        <input type="date" value={before} onChange={(e) => setBefore(e.target.value)} />
      </label>
      {error && <p role="alert">{error}</p>}
      {before && (
        <ul>
          {rows.map((r) => (
            <li key={r.id}>
              <a href={'/clients/' + r.clientId}>{r.clientName}</a> · {r.address} · {r.model} ·{' '}
              {r.warrantyExpiresOn}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
