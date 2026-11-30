import { graph } from '../../lib/staff';
export type Brand = {
  id: string | null;
  revision: number;
  primary: string;
  accent: string;
  logoId: string | null;
  voice: string;
  instructions: string;
  emojiChannels: string[];
};
export type Account = { id: string; name: string; channel: string };
export type Post = {
  id: string;
  accountId: string;
  name: string;
  body: string;
  channel: string;
  status: string;
  revision: number;
  scheduledAt: string | null;
  providerRef: string | null;
  reason: string | null;
};
export type Line = {
  id: string;
  name: string;
  revision: number;
  emailFrequency: string;
  socialFrequency: string;
  priorityIds: string[];
  services: string[];
};
export type Activity = {
  id: string;
  revision: number;
  dueAt: string;
  body: string;
  channel: string;
  status: string;
  line: string;
  postId?: string;
};
export type Actions = { busy: boolean; run: (fn: () => Promise<unknown>, msg: string) => Promise<void> };
export const brandFields = 'id revision logoId primary accent voice instructions emojiChannels';
export const postFields = 'id accountId name channel body status revision scheduledAt providerRef reason';
export const activityFields = 'id revision dueAt body channel status line postId';
export const channelLabel = (x: string) =>
  ({
    email: 'Email',
    google_business: 'Google Business Profile',
    instagram: 'Instagram',
    facebook: 'Facebook',
    website: 'Website'
  })[x] ?? x;
export async function mutate(name: string, type: string, data: object) {
  const r = await graph<Record<string, { id: string; count?: number; revision?: number }>>(
    'mutation($i:' + type + '!){' + name + '(input:$i){id count revision}}',
    { i: { commandId: crypto.randomUUID(), ...data } }
  );
  return r[name];
}
export async function uploadData(file: File) {
  if (file.size > 1048576) throw new Error('Choose a logo up to 1 MiB.');
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(new Error('The selected image could not be read.'));
    r.readAsDataURL(file);
  });
}
export const quarterStart = () => {
  const now = new Date();
  return now.getFullYear() + '-' + String(Math.floor(now.getMonth() / 3) * 3 + 1).padStart(2, '0') + '-01';
};
