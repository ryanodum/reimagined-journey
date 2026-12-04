export const checklistPhotoMimeTypes: string[] = ['image/jpeg', 'image/png', 'image/heic', 'image/heif'];
export type FieldParentKind = 'client' | 'request' | 'quote' | 'job' | 'visit' | 'invoice' | 'assessment';
export interface FieldParent {
  kind: FieldParentKind;
  id: string;
}
export interface FieldAsset {
  id: string;
  name: string;
  mimeType: string;
  byteCount: number;
}
export interface FieldNote {
  id: string;
  body: string;
  revision: number;
  pinned: boolean;
  authorId: string;
  createdAt: string;
  assets: FieldAsset[];
}
export type QuestionKind =
  | 'text'
  | 'number'
  | 'date'
  | 'single_select'
  | 'multi_select'
  | 'signature'
  | 'photo'
  | 'checkbox';
export interface FieldQuestion {
  id: string;
  section: string;
  prompt: string;
  kind: QuestionKind;
  required: boolean;
  options: string[];
  value: unknown;
  assets: FieldAsset[];
}
export interface FieldChecklist {
  id: string;
  name: string;
  revision: number;
  savedAt: string | null;
  missing: string[];
  questions: FieldQuestion[];
}
export interface FieldRecords {
  notes: FieldNote[];
  checklists: FieldChecklist[];
}
export interface ChecklistDefinition {
  name: string;
  templateId?: string;
  expectedRevision: number;
  commandId: string;
  autoTargets?: ('job' | 'assessment')[];
  questions: {
    section: string;
    prompt: string;
    kind: QuestionKind;
    required: boolean;
    options?: string[];
  }[];
}
export type ChecklistSave = {
  commandId: string;
  instanceId: string;
  expectedRevision: number;
  answers: { questionId: string; value: unknown }[];
  offline?: boolean;
};
