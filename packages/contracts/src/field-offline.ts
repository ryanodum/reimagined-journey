import type { FieldChecklist, FieldNote } from './field-records.ts';
// JSON Schema maxLength counts Unicode code points, including a single point for each emoji.
export const fieldAttachmentLimit = 25;
export const fieldNoteLimit = 20000;
export const fieldNoteLimitMessage = 'Shorten the visit note to 20,000 characters or fewer.';
export function fieldNoteTooLong(text: string) {
  if (text.length <= fieldNoteLimit) return false;
  let count = 0;
  for (const _ of text) if (++count > fieldNoteLimit) return true;
  return false;
}
export interface DayVisit {
  id: string;
  jobId: string;
  title: string;
  clientName: string;
  address: string;
  clientId?:string;
  latitude?:number|null;
  longitude?:number|null;
  instructions: string;
  version: number;
  startsAt: string | null;
  endsAt: string | null;
  localDay: string;
  timezone: string;
  routePosition: number | null;
  completed: boolean;
  allowNotes: boolean;
  allowTimer: boolean;
  activeTimerId?: string | null;
  allowComplete: boolean;
  notes?: FieldNote[];
  checklists: FieldChecklist[];
}
export interface TruckStockLevel {
  id: string;
  locationId: string;
  catalogItemId: string;
  itemName: string;
  locationName: string;
  quantityOnHand: string;
}
export interface FieldSnapshot {
  activeShiftTimerId?: string | null;
  truckStock?: TruckStockLevel[];
  tenantId: string;
  memberId: string;
  deviceId: string;
  localDay: string;
  timezone: string;
  asOf: string;
  visits: DayVisit[];
}
// Only requested by clients that can reuse an exact, previously authorized wire snapshot.
export type ValidatedFieldDay = FieldSnapshot & { contentHash?: string };
export interface UnchangedFieldDay {
  unchanged: true;
  contentHash: string;
  asOf: string;
}
export type FieldCommandBody =
  | { kind: 'add_note'; body: string; assetIds: string[]; captions?: { assetId: string; text: string }[] }
  | {
      kind: 'save_checklist';
      instanceId: string;
      expectedRevision: number;
      answers: { questionId: string; value: unknown }[];
    }
  | {
      kind: 'timer_event';
      timerId: string;
      action: 'start' | 'stop';
      instant: string;
      monotonicMs?: number;
      bootId?: string;
    }
  | { kind: 'deduct_stock'; billToJob?: boolean; locationId: string; catalogItemId: string; quantity: string }
  | { kind: 'complete_visit'; acceptWarnings: boolean };
export interface FieldCommand {
  operationId: string;
  deviceId: string;
  visitId: string;
  baseVersion: number;
  body: FieldCommandBody;
}
export interface FieldAck {
  appliedAt?: string;
  operationId: string;
  kind: FieldCommandBody['kind'];
  resourceId: string;
  revision: number | null;
}
