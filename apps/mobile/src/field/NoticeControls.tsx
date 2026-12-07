import { useEffect, useState } from 'react';
import { FieldText as Text } from '../FieldText';
import * as Location from 'expo-location';
import { Linking, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { t } from '../locale';
import { Button, Heading, Input, Notice, s } from '../ui';
import { describe, graph } from '../transport';
type Contact = {
  id: string;
  name: string;
  smsAllowed: boolean;
  emailAllowed: boolean;
  phones: string[];
  emails: string[];
};
type Slot = {
  trackingMemberId?: string;
  item: string;
  revision: number;
  lastEta: number | null;
  contacts: Contact[];
};
const kinds = {
  on_my_way: { name: 'On my way', mutation: 'sendOnMyWay' },
  booking: { name: 'Booking confirmation', mutation: 'confirmScheduledBooking' },
  reminder: { name: 'Visit reminder', mutation: 'sendAppointmentReminder' },
  reschedule: { name: 'Reschedule notice', mutation: 'rescheduleVisitNotice' },
};
export function NoticeControls({
  visitId,
  online,
  initiallyOpen = false,
}: {
  visitId: string;
  online: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, toggle] = useState(initiallyOpen),
    [slot, load] = useState<Slot>(),
    [loadError, setLoadError] = useState(''),
    [kind, topic] = useState<keyof typeof kinds>('on_my_way'),
    [medium, setMedium] = useState<'sms' | 'email'>('sms'),
    [contact, select] = useState(''),
    [eta, setEta] = useState('15'),
    [phone, setPhone] = useState(''),
    [body, edit] = useState(''),
    [preview, show] = useState(''),
    [error, say] = useState(''),
    [busy, lock] = useState(false);
  const [trackingUrl, setTrackingUrl] = useState('');
  const [sharing, setSharing] = useState(false);
  useEffect(() => {
    if (!sharing || !online) return;
    let active = true,
      subscription: Location.LocationSubscription | undefined;
    async function start() {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (!permission.granted) throw Error('Location permission is required to share your position.');
      if (!active) return;
      subscription = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.High, distanceInterval: 20, timeInterval: 15000 },
        async (position) => {
          if (!active) return;
          try {
            await graph('mutation($i:TechnicianLocationInput!){reportTechnicianLocation(input:$i)}', {
              i: {
                latitude: position.coords.latitude,
                longitude: position.coords.longitude,
                accuracyMeters: position.coords.accuracy,
                observedAt: new Date(position.timestamp).toISOString(),
              },
            });
          } catch (e) {
            if (active) say(describe(e));
          }
        },
      );
      if (!active) subscription.remove();
    }
    start().catch((e) => {
      if (active) {
        say(describe(e));
        setSharing(false);
      }
    });
    return () => {
      active = false;
      subscription?.remove();
    };
  }, [online, sharing]);
  const channel = kind === 'on_my_way' ? 'sms' : medium;
  useEffect(() => {
    let live = true;
    load(undefined);
    setLoadError('');
    show('');
    say('');
    if (open && online)
      graph<{ serviceNoticeAppointment: Slot }>('query($id:ID!){serviceNoticeAppointment(scheduleId:$id)}', {
        id: visitId,
      })
        .then(({ serviceNoticeAppointment: r }) => {
          if (live) {
            load(r);
            setEta(String(Math.max(5, Math.min(60, r.lastEta ?? 15))));
          }
        })
        .catch((e) => live && setLoadError(describe(e)));
    return () => {
      live = false;
    };
  }, [open, online, visitId]);
  const eligible = (slot?.contacts ?? []).filter((c) =>
    channel === 'sms' ? c.smsAllowed && c.phones.length : c.emailAllowed && c.emails.length,
  );
  const recipient = eligible.find((c) => c.id === contact)?.id ?? eligible[0]?.id;
  useEffect(() => {
    show('');
  }, [eta, recipient, kind, channel, body, slot?.revision]);
  if (!online) return null;
  async function send(action: 'preview' | 'send' | 'skip' | 'phone') {
    if (!slot) return;
    lock(true);
    say('');
    try {
      if (action === 'phone') {
        await graph('mutation($n:String!){setServiceCallbackPhone(number:$n)}', { n: phone });
        setPhone('');
        show('');
        say(t('Callback number saved.'));
      } else {
        const i = {
          commandId: randomUUID(),
          contactId: recipient,
          scheduleId: slot.item,
          expectedRevision: slot.revision,
          channel,
          ...(body ? { body } : {}),
          ...(kind === 'on_my_way'
            ? { etaMinutes: Number(eta), trackingMemberId: slot.trackingMemberId }
            : {}),
        };
        if (action === 'preview') {
          const r = await graph<{ appointmentNoticePreview: { body: string; recipient: string } }>(
            'query($k:String!,$i:NoticeInput!){appointmentNoticePreview(kind:$k,input:$i){body recipient}}',
            { k: kind, i },
          );
          show(r.appointmentNoticePreview.recipient + '\n' + r.appointmentNoticePreview.body);
        } else {
          const result = await graph<Record<string, { trackingUrl?: string }>>(
            'mutation($i:NoticeInput!){' + kinds[kind].mutation + '(input:$i){id state trackingUrl}}',
            {
              i: { ...i, decision: action },
            },
          );
          show('');
          setTrackingUrl(result[kinds[kind].mutation].trackingUrl ?? '');
          say(t(action === 'skip' ? 'Notification skipped.' : 'Message queued for delivery.'));
        }
      }
    } catch (e) {
      say(describe(e));
    } finally {
      lock(false);
    }
  }
  return (
    <View style={s.panel}>
      <Button onPress={() => toggle(!open)}>
        {t(open ? 'Hide appointment messages' : 'Appointment messages')}
      </Button>
      {open &&
        !slot &&
        (loadError ? (
          <>
            <Notice text={loadError} error />
            <Text style={s.small}>
              {t('Ask the office to send an arrival update when appointment messaging is unavailable.')}
            </Text>
          </>
        ) : (
          <Text style={s.small}>{t('Loading appointment messages…')}</Text>
        ))}
      {open && slot && (
        <>
          <Heading small>{t('Appointment messages')}</Heading>
          <View style={s.row}>
            {(Object.keys(kinds) as (keyof typeof kinds)[]).map((k) => (
              <Button key={k} variant={kind === k ? 'primary' : 'secondary'} onPress={() => topic(k)}>
                {t(kinds[k].name)}
              </Button>
            ))}
          </View>
          {kind !== 'on_my_way' && (
            <View style={s.row}>
              {(['email', 'sms'] as const).map((ch) => (
                <Button
                  key={ch}
                  variant={channel === ch ? 'primary' : 'secondary'}
                  onPress={() => setMedium(ch)}
                >
                  {t(ch === 'sms' ? 'SMS' : 'Email')}
                </Button>
              ))}
            </View>
          )}
          {kind === 'on_my_way' && (
            <Button onPress={() => setSharing(!sharing)}>
              {sharing ? 'Stop sharing phone GPS' : 'Share live phone GPS'}
            </Button>
          )}
          {kind === 'on_my_way' && (
            <Text style={s.small}>
              {t(
                'An arrival text shares your ETA with the customer. Record time and completion separately on the visit.',
              )}
            </Text>
          )}
          {!eligible.length && (
            <Text style={s.small}>
              {channel === 'sms'
                ? t('No contact on this visit is available for text messages.')
                : t('No contact on this visit is available for email.')}
            </Text>
          )}
          {eligible.map((c) => (
            <Button
              key={c.id}
              variant={recipient === c.id ? 'primary' : 'secondary'}
              onPress={() => select(c.id)}
            >
              {c.name + ' · ' + (channel === 'sms' ? c.phones[0] : c.emails[0])}
            </Button>
          ))}
          {kind === 'on_my_way' && (
            <Input
              label={t('Fallback arrival in minutes (5–60)')}
              keyboardType="number-pad"
              value={eta}
              onChangeText={setEta}
            />
          )}
          <Input label={t('Custom message (optional)')} value={body} multiline onChangeText={edit} />
          <Button
            disabled={
              busy ||
              !recipient ||
              (kind === 'on_my_way' &&
                (!Number.isInteger(Number(eta)) || Number(eta) < 5 || Number(eta) > 60))
            }
            onPress={() => send('preview')}
          >
            {t('Preview message')}
          </Button>
          {!!preview && (
            <>
              <Text style={s.p}>{preview}</Text>
              <Button disabled={busy} variant="primary" onPress={() => send('send')}>
                {t('Send message')}
              </Button>
            </>
          )}
          {kind === 'reschedule' && (
            <Button onPress={() => send('skip')} disabled={busy || !recipient}>
              {t('Skip notification')}
            </Button>
          )}
          {kind === 'on_my_way' && (
            <>
              <Input
                label={t('My callback number')}
                keyboardType="phone-pad"
                value={phone}
                onChangeText={setPhone}
              />
              <Button disabled={busy || !phone} onPress={() => send('phone')}>
                {t('Save callback number')}
              </Button>
            </>
          )}
          {trackingUrl && (
            <Button onPress={() => Linking.openURL(trackingUrl).catch((e) => say(describe(e)))}>
              Open live arrival tracking
            </Button>
          )}
          {!!error && <Notice text={error} />}
        </>
      )}
    </View>
  );
}
