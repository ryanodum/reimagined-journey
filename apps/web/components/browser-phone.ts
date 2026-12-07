import type { Call, Device } from '@twilio/voice-sdk';
import { graph } from '../lib/staff';
let device: Device | null = null;
let call: Call | null = null;
let requestedAnswer: { id: string; expires: number } | undefined;
const changed = () => window.dispatchEvent(new Event('browser-phone'));
export const browserPhone = () => ({
  ready: device?.state === 'registered',
  call,
  offered: call?.status() === 'pending',
});
export function closePhone() {
  requestedAnswer = undefined;
  device?.destroy();
  device = null;
  call = null;
  changed();
}
export async function prepareAnswer(id: string) {
  if (!(await enablePhone())) return false;
  if (call?.status() === 'pending' && call.customParameters.get('callId') === id) {
    call.accept();
    return true;
  }
  requestedAnswer = { id, expires: Date.now() + 30000 };
  return false;
}
export function cancelRequestedAnswer(id: string) {
  if (requestedAnswer?.id === id) requestedAnswer = undefined;
}
export async function enablePhone() {
  if (device?.state === 'registered') return true;
  const issue = async () =>
    (await graph<{ voipDeviceToken: string | null }>('mutation{voipDeviceToken}')).voipDeviceToken;
  const first = await issue();
  if (!first) return false;
  const { Device } = await import('@twilio/voice-sdk');
  closePhone();
  const session = new Device(first);
  device = session;
  session.on('tokenWillExpire', async () => {
    try {
      const next = await issue();
      if (next && device === session) session.updateToken(next);
    } catch {
      closePhone();
    }
  });
  session.on('incoming', (next: Call) => {
    call = next;
    changed();
    next.on('accept', changed);
    if (
      requestedAnswer &&
      requestedAnswer.expires > Date.now() &&
      next.customParameters.get('callId') === requestedAnswer.id
    ) {
      requestedAnswer = undefined;
      next.accept();
    }
    for (const event of ['disconnect', 'cancel', 'reject', 'error'])
      next.on(event, () => {
        if (call === next) {
          call = null;
          changed();
        }
      });
  });
  session.on('error', () => {
    if (device === session) closePhone();
  });
  await session.register();
  changed();
  return true;
}
