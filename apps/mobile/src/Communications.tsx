import { useEffect, useState, useRef } from 'react';
import { Image, View, Linking } from 'react-native';
import { FieldText as Text } from './FieldText';
import { Heading, Button, Input, Notice, s } from './ui';
import { t } from './locale';
import { describe, graph, url, fieldUploadHeaders } from './transport';
import { commandId, pickAndSend } from './upload';
type Thread = { id: string; name: string | null; remote: string; unread: boolean };
type Msg = {
  at: string;
  delivery: string | null;
  openCount: number;
  bouncedAt: string | null;
  work: { kind: 'job' | 'quote' | 'invoice'; href: string | null }[];
  id: string;
  author: string | null;
  direction: string;
  body: string;
  images: string[];
};
type Access = { human: boolean; history: boolean; manageCustomer: boolean };
type Person = { id: string; displayName: string };
export function MobileCommunications() {
  const [access, setAccess] = useState<Access | null>(null),
    [err, error] = useState(''),
    [search, setSearch] = useState('');
  const [threads, setThreads] = useState<Thread[]>([]),
    [more, setMore] = useState(false),
    [unread, setUnread] = useState(false),
    [archived, setArchived] = useState(false);
  const [thread, select] = useState<Thread | null>(null),
    [msgs, show] = useState<Msg[]>([]),
    [older, setOlder] = useState(false),
    [body, setBody] = useState(''),
    [assets, setAssets] = useState<string[]>([]);
  const [pick, setPick] = useState<'assign' | 'start' | null>(null),
    [people, setPeople] = useState<Person[]>([]),
    [client, setClient] = useState<Person | null>(null),
    [cs, setCs] = useState('');
  const [removing, confirmRemoval] = useState(false);
  const [busy, setBusy] = useState(false),
    messageKey = useRef(commandId()),
    epoch = useRef(0),
    threadEpoch = useRef(0);
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    error('');
    void action()
      .catch((e) => error(describe(e)))
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    let alive = true;
    graph<{ communicationAccess: Access }>('{communicationAccess{human history manageCustomer}}')
      .then((d) => {
        if (alive) setAccess(d.communicationAccess);
      })
      .catch((e) => {
        if (alive) error(describe(e));
      });
    return () => {
      alive = false;
    };
  }, []);
  const list = async (after?: string) => {
    if (!access || (!access.history && !access.human)) return;
    const ver = ++epoch.current;
    const field = access.human ? 'searchMessageThreads' : 'communicationInbox';
    const query = access.human
      ? 'query($s:String,$a:ID,$u:Boolean,$archive:Boolean){searchMessageThreads(search:$s,after:$a,unread:$u,archived:$archive,limit:40){id name remote unread}}'
      : 'query($s:String,$a:ID){communicationInbox(search:$s,after:$a,limit:40){id name remote unread}}';
    const r = (
      await graph<Record<string, Thread[]>>(query, {
        s: search || null,
        a: after ?? null,
        u: unread || null,
        archive: archived
      })
    )[field];
    if (ver !== epoch.current) return;
    setThreads((old) => (after ? [...old, ...r.filter((x) => !old.some((item) => item.id === x.id))] : r));
    setMore(r.length === 40);
  };
  useEffect(() => {
    void list().catch((e) => error(describe(e)));
  }, [access, unread, archived]);
  const read = async (id: string, before?: string) => {
    const ver = ++threadEpoch.current;
    const result = (
      await graph<{ visibleThreadMessages: Msg[] }>(
        'query($id:ID!,$h:Boolean!,$before:ID){visibleThreadMessages(id:$id,human:$h,before:$before,limit:40){id author direction body images at delivery openCount bouncedAt work{kind href}}}',
        { id, h: access?.human ?? false, before }
      )
    ).visibleThreadMessages;
    if (ver !== threadEpoch.current) return;
    show((prev) => (before ? [...result, ...prev] : result));
    setOlder(result.length === 40);
  };
  function open(row: Thread | null) {
    ++threadEpoch.current;
    select(row);
    confirmRemoval(false);
    show([]);
    setOlder(false);
    setAssets([]);
    setBody('');
    setPick(null);
    messageKey.current = commandId();
    if (row) run(() => read(row.id));
  }
  async function modify(data: { u?: boolean; a?: boolean; c?: string }) {
    if (!thread) return;
    await graph(
      'mutation($id:ID!,$u:Boolean,$a:Boolean,$c:ID){updateThreadIdentity(id:$id,unread:$u,archived:$a,clientId:$c)}',
      { id: thread.id, ...data }
    );
    open(null);
    await list();
  }
  function chooser(kind: 'assign' | 'start') {
    setPick(kind);
    setPeople([]);
    setCs('');
    setClient(null);
  }
  return (
    <View style={s.stack}>
      <Heading>{t('Customer messages')}</Heading>
      <Notice text={err} error />
      {!access ? (
        <Text>{t('Loading…')}</Text>
      ) : !access.human && !access.history ? (
        <Text>{t('Messaging is unavailable for this account.')}</Text>
      ) : pick ? (
        <>
          <Input label={t('Find a customer')} value={cs} onChangeText={setCs} />
          <Button
            disabled={busy}
            onPress={() =>
              run(async () => {
                const clients = await graph<{ clientDirectory: Person[] }>(
                  'query($q:String){clientDirectory(search:$q,archived:false,limit:50){id displayName}}',
                  { q: cs }
                );
                setPeople(clients.clientDirectory);
                setClient(null);
              })
            }
          >
            {t('Find customer')}
          </Button>
          {people.map((x) => (
            <Button
              key={x.id}
              disabled={busy}
              onPress={() =>
                run(async () => {
                  if (pick === 'assign') {
                    await modify({ c: x.id });
                    return;
                  }
                  if (!client) {
                    setClient(x);
                    const r = await graph<{ clientDetail: { contacts: Person[] } }>(
                      'query($id:ID!){clientDetail(clientId:$id){contacts{id displayName}}}',
                      { id: x.id }
                    );
                    setPeople(r.clientDetail.contacts);
                    return;
                  }
                  const r = await graph<{ startCustomerThread: string }>(
                    'mutation($c:ID!,$p:ID!){startCustomerThread(clientId:$c,contactId:$p)}',
                    { c: client.id, p: x.id }
                  );
                  setPick(null);
                  await list();
                  open({ id: r.startCustomerThread, name: client.displayName, remote: '', unread: false });
                })
              }
            >
              {x.displayName}
            </Button>
          ))}
          <Button onPress={() => setPick(null)}>{t('Back')}</Button>
        </>
      ) : thread ? (
        <>
          <Button onPress={() => open(null)}>{t('Back to conversations')}</Button>
          <Heading small>{thread.name ?? thread.remote}</Heading>
          {older && (
            <Button disabled={busy} onPress={() => run(() => read(thread.id, msgs[0]?.id))}>
              {t('Earlier messages')}
            </Button>
          )}
          {msgs.map((m) => (
            <View key={m.id} style={s.line}>
              <Text style={s.strong}>
                {m.author ?? (m.direction === 'inbound' ? t('Customer') : t('Office'))}
              </Text>
              <Text>{m.body}</Text>
              <Text style={s.small}>
                {new Date(m.at).toLocaleString()}
                {m.delivery ? ' · ' + t(m.delivery) : ''}
                {m.openCount ? ' · ' + t('Opens') + ': ' + m.openCount : ''}
                {m.bouncedAt ? ' · ' + t('Bounced') + ' ' + new Date(m.bouncedAt).toLocaleString() : ''}
              </Text>
              {m.work
                .filter((link) => link.href)
                .map((link) => (
                  <Button
                    key={link.href!}
                    onPress={() => void Linking.openURL(link.href!).catch((e) => error(describe(e)))}
                  >
                    {link.kind === 'job'
                      ? t('Open job')
                      : link.kind === 'quote'
                        ? t('Open quote')
                        : t('Open invoice')}
                  </Button>
                ))}
              {m.images.map((id) => (
                <Image
                  key={id}
                  accessibilityLabel={t('Message photo')}
                  style={{ width: 180, height: 140 }}
                  resizeMode="contain"
                  source={{
                    uri: url(
                      '/v1/messages/' + thread.id + '/media/' + id + (access.human ? '' : '?history=1')
                    ),
                    headers: fieldUploadHeaders()
                  }}
                />
              ))}
            </View>
          ))}
          {access.human && (
            <>
              <Input
                label={t('Reply')}
                value={body}
                maxLength={1600}
                onChangeText={(v) => {
                  setBody(v);
                  messageKey.current = commandId();
                }}
                multiline
              />
              <Button
                disabled={busy || assets.length >= 10}
                onPress={() =>
                  run(async () => {
                    const id = await pickAndSend(
                      url('/v1/messages/' + thread.id + '/uploads/' + commandId()),
                      'message',
                      fieldUploadHeaders().authorization
                    );
                    if (id) {
                      setAssets((old) => [...old, id]);
                      messageKey.current = commandId();
                    }
                  })
                }
              >
                {t('Attach photo') + ' (' + assets.length + '/10)'}
              </Button>
              <Button
                disabled={busy || (!body.trim() && !assets.length)}
                onPress={() =>
                  run(async () => {
                    await graph('mutation($i:StaffTextInput!){sendStaffText(input:$i){id}}', {
                      i: { threadId: thread.id, commandId: messageKey.current, body, mediaIds: assets }
                    });
                    setBody('');
                    setAssets([]);
                    messageKey.current = commandId();
                    await read(thread.id);
                  })
                }
              >
                {t('Send reply')}
              </Button>
              <Button disabled={busy} onPress={() => run(() => modify({ u: !thread.unread }))}>
                {thread.unread ? t('Mark read') : t('Mark unread')}
              </Button>
              <Button disabled={busy} onPress={() => run(() => modify({ a: !archived }))}>
                {archived ? t('Restore conversation') : t('Archive conversation')}
              </Button>
              {removing ? (
                <>
                  <Text>{t('Remove this conversation from the customer inbox?')}</Text>
                  <Button
                    disabled={busy}
                    onPress={() =>
                      run(async () => {
                        await graph('mutation($id:ID!){removeCustomerThread(id:$id)}', { id: thread.id });
                        open(null);
                        await list();
                      })
                    }
                  >
                    {t('Confirm removal')}
                  </Button>
                  <Button onPress={() => confirmRemoval(false)}>{t('Keep conversation')}</Button>
                </>
              ) : (
                <Button onPress={() => confirmRemoval(true)}>{t('Remove conversation')}</Button>
              )}
              {access.manageCustomer && (
                <Button onPress={() => chooser('assign')}>{t('Assign customer')}</Button>
              )}
            </>
          )}
        </>
      ) : (
        <>
          <Input label={t('Search conversations')} value={search} onChangeText={setSearch} />
          <Button disabled={busy} onPress={() => run(() => list())}>
            {t('Search')}
          </Button>
          {access.human && (
            <>
              <Button onPress={() => setUnread(!unread)}>
                {unread ? t('Show all conversations') : t('Show unread conversations')}
              </Button>
              <Button onPress={() => setArchived(!archived)}>
                {archived ? t('Show active conversations') : t('Show archived conversations')}
              </Button>
              <Button onPress={() => chooser('start')}>{t('New conversation')}</Button>
            </>
          )}
          {threads.map((r) => (
            <Button key={r.id} onPress={() => open(r)}>
              {(r.name ?? r.remote) + (r.unread ? ' · ' + t('Unread') : '')}
            </Button>
          ))}
          {!threads.length && <Text>{t('No matching conversations.')}</Text>}
          {more && (
            <Button disabled={busy} onPress={() => run(() => list(threads.at(-1)?.id))}>
              {t('More conversations')}
            </Button>
          )}
        </>
      )}
    </View>
  );
}
