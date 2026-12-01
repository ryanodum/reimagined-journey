import { graph } from '../../lib/staff';
export { amount, minor, val } from '../workforce/model';
export interface Invoice {
  id: string;
  number: string;
  clientId: string;
  propertyId: string | null;
  state: string;
  currency: string;
  totalMinor: string;
  outstandingMinor: string;
  availableMinor: string;
  reservedMinor: string;
  recentPaidMinor: string;
  allowPartial: boolean;
  isProgress: boolean;
  canRecord: boolean;
  revision: number;
  dueOn: string;
  pastDue: boolean;
  canVoid: boolean;
  canWriteOff: boolean;
  canCredit: boolean;
}
export interface Home {
  credits: { id: string; clientId: string; kind: string; currency: string; availableMinor: string }[];
  today: string;
  currency: string;
  clients: { id: string; name: string; canCreate: boolean; canStatement: boolean; canDeposit: boolean }[];
  jobs: {
    id: string;
    clientId: string;
    propertyId: string;
    title: string;
    kind: string;
    status: string;
    canCreate: boolean;
    canSchedule: boolean;
    canDeposit: boolean;
  }[];
  invoices: Invoice[];
}
export interface Stage {
  id: string;
  label: string;
  kind: string;
  amountMinor: string;
  basisPoints: number | null;
  dueOn: string | null;
  issuedAt: string | null;
  invoiceId: string | null;
  number: string | null;
  status: string;
  outstandingMinor: string | null;
}
export interface Plan {
  version: number;
  totalMinor: string;
  currency: string;
  stages: Stage[];
  history: { version: number; reason: string; totalMinor: string; approvedAt: string }[];
}
export interface Progress {
  schedule: Plan | null;
  credits: { id: string; amountMinor: string; remainingMinor: string; currency: string }[];
}
export interface Statement {
  balanceMinor: string;
  currency: string;
  lines: { id: string; date: string; event: string; memo: string; changeMinor: string; balanceMinor: string }[];
}
export type Run = (work: () => Promise<unknown>, msg: string) => Promise<void>;
export async function mutate<T>(name: string, type: string, input: Record<string, unknown>): Promise<T> {
  const r = await graph<Record<string, T>>('mutation($i:' + type + '!){' + name + '(input:$i)}', {
    i: { commandId: crypto.randomUUID(), ...input },
  });
  return r[name];
}
