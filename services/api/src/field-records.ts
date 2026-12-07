import { GraphQLError } from 'graphql';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type {
  FieldParent,
  FieldChecklist,
  FieldRecordContext
} from '../../../packages/domains/src/field-records.ts';
import * as F from '../../../packages/domains/src/field-records.ts';
import * as C from '../../../packages/domains/src/field-records-chemicals.ts';
import {
  annotateFieldPhoto, withRenderedFieldPhotos, type FieldAnnotation,
  readFieldAnnotation
} from '../../../packages/domains/src/field-records-markup.ts';
import {
  checklistPdf,
  treatmentCsv,
  queueFieldShare,
  fieldRecipients
} from '../../../packages/domains/src/field-records-export.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { registerFieldAssets } from './field-records-upload.ts';
import { fieldPushSettings, setFieldPush } from '../../../packages/domains/src/field-push.ts';
import {readRecordPhoto,annotateRecordPhoto,previewRecordPhoto,type RecordImage} from '../../../packages/domains/src/record-photo-edits.ts';
export const fieldRecordsSchema = `
type WorkRecordOption{id:ID!,name:String!,kind:String!,propertyId:ID}
type WorkRecordPage{items:[WorkRecordOption!]!,hasMore:Boolean!}
input WorkParent{kind:String!,id:ID!}
type FieldAttachment{id:ID!,name:String!,mimeType:String!,byteCount:Int!}
type WorkNote{id:ID!,body:String!,revision:Int!,pinned:Boolean!,authorId:ID!,createdAt:String!,assets:[FieldAttachment!]!}
type ChecklistPrompt{id:ID,section:String!,prompt:String!,kind:String!,required:Boolean!,options:[String!]!,valueJson:String,assets:[FieldAttachment!]}
type WorkChecklist{id:ID!,name:String!,revision:Int!,savedAt:String,missing:[ID!]!,questions:[ChecklistPrompt!]!}
type ChecklistBlueprint{id:ID!,name:String!,revision:Int!,autoTargets:[String!]!,questions:[ChecklistPrompt!]!}
type WorkRecordId{id:ID!,revision:Int,versionId:ID,state:String,pinned:Boolean}
type WorkAssignResult{templateId:ID!,added:Int!}
type FieldPushSettings{available:Boolean!,enabled:Boolean!,mode:String!}
input FieldPushInput{deviceId:ID!,enabled:Boolean!,token:String}
type WorkMentionsResult{delivered:[ID!]!}
type WorkNotice{id:ID!,noteId:ID!,body:String!,kind:String!,parentId:ID!,readAt:String}
type WorkReadReceipt{memberId:ID!,name:String!,readAt:String}
type FieldMailRecipient{id:ID!,name:String!,email:String!}
input WorkNoteInput{commandId:ID!,parent:WorkParent!,noteId:ID,body:String!,assetIds:[ID!],carryForward:Boolean}
input WorkNoteLink{commandId:ID!,parent:WorkParent!,target:WorkParent,noteId:ID!,pin:Boolean}
input WorkMentionInput{commandId:ID!,parent:WorkParent!,noteId:ID!,group:String,memberIds:[ID!]}
input WorkQuestionInput{section:String!,prompt:String!,kind:String!,required:Boolean!,options:[String!]}
input WorkChecklistInput{commandId:ID!,templateId:ID,expectedRevision:Int!,name:String!,autoTargets:[String!],questions:[WorkQuestionInput!]!}
input WorkAssignInput{commandId:ID!,templateId:ID!,parent:WorkParent!}
input WorkPointInput{x:Float!,y:Float!}
type WorkPoint{x:Float!,y:Float!}
input WorkSignatureInput{name:String!,strokes:[[WorkPointInput!]!]!}
input WorkAnswerInput{questionId:ID!,text:String,number:Float,date:String,choice:String,choices:[String!],signature:WorkSignatureInput,photoIds:[ID!],checked:Boolean,clear:Boolean}
input WorkChecklistSave{commandId:ID!,instanceId:ID!,expectedRevision:Int!,answers:[WorkAnswerInput!]!}
input WorkMarkInput{kind:String!,color:String!,width:Float!,points:[WorkPointInput!]!,text:String}
type WorkMark{kind:String!,color:String!,width:Float!,points:[WorkPoint!]!,text:String}
type RecordPhotoMarkup{originalId:ID!,editable:Boolean!,revision:Int!,renderedId:ID,drawing:[WorkMark!]!}
input RecordPhotoInput{kind:String!,recordId:ID!,assetId:ID!,mediaKind:String,commandId:ID!,expectedRevision:Int!,drawing:[WorkMarkInput!]!}
type FieldPhotoMarkup{revision:Int!,renderedId:ID,drawing:[WorkMark!]!}
input FieldPhotoMarkupInput{commandId:ID!,parent:WorkParent!,purpose:String!,assetId:ID!,expectedRevision:Int!,drawing:[WorkMarkInput!]!}
input ChemicalProductInput{commandId:ID!,id:ID,name:String!,registrationNumber:String!,ingredient:String!,concentration:String!,unit:String!}
type ChemicalProduct{id:ID!,name:String!,registrationNumber:String!,ingredient:String!,concentration:String!,unit:String!}
input ApplicatorLicenseInput{commandId:ID!,id:ID,memberId:ID,holder:String!,number:String!,jurisdiction:String!,expiresOn:String!}
type ApplicatorLicense{id:ID!,memberId:ID,holder:String!,number:String!,jurisdiction:String!,expiresOn:String!}
input FieldIngredientInput{productId:ID!,quantity:String!,unit:String!}
type FieldIngredient{productId:ID!,name:String!,registrationNumber:String!,ingredient:String!,concentration:String!,concentrationUnit:String!,quantity:String!,unit:String!}
input ChemicalMixtureInput{commandId:ID!,id:ID,name:String!,volume:String!,unit:String!,ingredients:[FieldIngredientInput!]!}
type ChemicalMixture{id:ID!,name:String!,volume:String!,unit:String!,ingredients:[FieldIngredient!]!}
type FieldChemicalCatalog{products:[ChemicalProduct!]!,licenses:[ApplicatorLicense!]!,mixtures:[ChemicalMixture!]!}
type WorkItemChoice{id:ID!,name:String!}
type TreatmentChoices{members:[WorkItemChoice!]!,licenses:[ApplicatorLicense!]!,mixtures:[WorkItemChoice!]!}
type AppliedTreatment{applicator:String!,license:ApplicatorLicense!,details:String!}
type ChemicalTreatment{id:ID!,jobId:ID!,jobNumber:String!,clientId:ID!,appliedAt:String!,address:String!,treatment:AppliedTreatment!,mixture:ChemicalMixture!,quantity:String!,unit:String!,weather:String!,method:String!}
input ChemicalTreatmentInput{commandId:ID!,jobId:ID!,applicatorId:ID!,licenseId:ID!,mixtureId:ID!,appliedAt:String!,quantity:String!,unit:String!,weather:String!,method:String!,details:String!}
input TreatmentFilter{from:String,through:String,jobId:ID,id:ID,sort:String,limit:Int,offset:Int}
input PropertyMeasurementInput{commandId:ID!,propertyId:ID!,definitionId:ID!,expectedRevision:Int!,kind:String!,quantity:String!,unit:String!}
type MeasurementField{definitionId:ID!,name:String!,fieldType:String!,value:String,unit:String,revision:Int!}
type FieldMeasurements{mapUrl:String!,fields:[MeasurementField!]!}
input FieldShareInput{commandId:ID!,parent:WorkParent!,kind:String!,documentId:ID!,contactId:ID!,message:String!}
type FieldWorkspaceAccess{mentions:Boolean!,reports:Boolean!,templates:Boolean!,chemicals:Boolean!}
extend type Query {recordPhoto(kind:String!,recordId:ID!,assetId:ID!,mediaKind:String):RecordPhotoMarkup!,fieldPushSettings(deviceId:ID!):FieldPushSettings!,fieldWorkspaceAccess:FieldWorkspaceAccess!,fieldMentionTargets(parent:WorkParent!):[WorkItemChoice!]!,assignableFieldChecklists(parent:WorkParent!):[WorkItemChoice!]!,workRecordChoices(kind:String!,search:String="",offset:Int=0):WorkRecordPage!,fieldNotes(parent:WorkParent!):[WorkNote!]!,fieldChecklists(parent:WorkParent!):[WorkChecklist!]!,checklistCatalog:[ChecklistBlueprint!]!,fieldMentions:[WorkNotice!]!,noteReaders(parent:WorkParent!,noteId:ID!):[WorkReadReceipt!]!,fieldAnnotation(parent:WorkParent!,assetId:ID!):FieldPhotoMarkup!,fieldRecipients(parent:WorkParent!):[FieldMailRecipient!]!,chemicalCatalog:FieldChemicalCatalog!,treatmentChoices(jobId:ID!):TreatmentChoices!,chemicalReport(filter:TreatmentFilter!):[ChemicalTreatment!]!,propertyMeasurementFields(propertyId:ID!):FieldMeasurements!}
extend type Mutation {annotateRecordPhoto(input:RecordPhotoInput!):RecordPhotoMarkup!,setFieldPush(input:FieldPushInput!):FieldPushSettings!,appendFieldNote(input:WorkNoteInput!):WorkRecordId!,linkOrPinNote(input:WorkNoteLink!):WorkRecordId!,mentionTeamMembers(input:WorkMentionInput!):WorkMentionsResult!,markMentionRead(id:ID!):WorkRecordId!,publishChecklistTemplate(input:WorkChecklistInput!):WorkRecordId!,assignChecklist(input:WorkAssignInput!):WorkAssignResult!,saveChecklistAnswers(input:WorkChecklistSave!):WorkChecklist!,annotateFieldPhoto(input:FieldPhotoMarkupInput!):FieldPhotoMarkup!,saveChemicalProduct(input:ChemicalProductInput!):WorkRecordId!,saveApplicatorLicense(input:ApplicatorLicenseInput!):WorkRecordId!,saveChemicalMixture(input:ChemicalMixtureInput!):WorkRecordId!,logChemicalApplication(input:ChemicalTreatmentInput!):WorkRecordId!,recordMapMeasurement(input:PropertyMeasurementInput!):WorkRecordId!,queueFieldShare(input:FieldShareInput!):WorkRecordId!}
`;
async function tx<T>(
  ctx: ApiContext,
  write: boolean,
  f: (db: PoolClient, b: FieldRecordContext) => Promise<T>
) {
  return fieldResult(() =>
    withStaffContext(ctx, write, (db, p) => f(db, { actor: ctx.actor, policy: { ...p, transaction: db } }))
  );
}
async function fieldResult<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (e) {
    if (
      e instanceof Error &&
      'code' in e &&
      ['INVALID_INPUT', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT'].includes(String(e.code))
    )
      throw new GraphQLError(e.message, { extensions: { code: e.code } });
    if (e instanceof Error && 'status' in e) {
      const code = (
        {
          403: 'FORBIDDEN',
          404: 'NOT_FOUND',
          409: 'CONFLICT',
          413: 'INVALID_INPUT',
          422: 'INVALID_INPUT'
        } as Record<number, string>
      )[Number(e.status)];
      if (code) throw new GraphQLError(e.message, { extensions: { code } });
    }
    if (['23503', '23505', '23514', '22003'].includes((e as { code: string }).code))
      throw new GraphQLError('The field record contains an invalid or conflicting value.', {
        extensions: { code: 'INVALID_INPUT' }
      });
    throw e;
  }
}
function command<I, O>(fn: (db: PoolClient, b: FieldRecordContext, i: I) => Promise<O>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) => tx(ctx, true, (db, b) => fn(db, b, input));
}
function query<I, O>(fn: (db: PoolClient, b: FieldRecordContext, i: I) => Promise<O>) {
  return (_: unknown, args: I, ctx: ApiContext) => tx(ctx, false, (db, b) => fn(db, b, args));
}
type Target = { parent: FieldParent };
export const fieldRecordsResolvers = {
  ChecklistPrompt: {
    valueJson: (q: FieldChecklist['questions'][number]) => (q.value == null ? null : JSON.stringify(q.value))
  },
  Query: {
    recordPhoto: query(readRecordPhoto),
    fieldPushSettings: query(fieldPushSettings),
    fieldWorkspaceAccess: query(F.fieldWorkspaceAccess),
    fieldMentionTargets: query((db, b, a: Target) => F.fieldMentionTargets(db, b, a.parent)),
    assignableFieldChecklists: query((db, b, a: Target) => F.assignableFieldChecklists(db, b, a.parent)),
    workRecordChoices: query((db, b, a: { kind: FieldParent['kind']; search: string; offset: number }) =>
      F.fieldRecordChoices(db, b, a.kind, a.search, a.offset)
    ),
    fieldNotes: query((db, b, a: Target) => F.listFieldNotes(db, b, a.parent)),
    fieldChecklists: query((db, b, a: Target) => F.listParentChecklists(db, b, a.parent)),
    checklistCatalog: query(F.checklistCatalog),
    fieldMentions: query(F.myFieldMentions),
    noteReaders: query((db, b, a: Target & { noteId: string }) => F.noteReaders(db, b, a.parent, a.noteId)),
    fieldAnnotation: query((db, b, a: Target & { assetId: string }) =>
      readFieldAnnotation(db, b, a.parent, a.assetId)
    ),
    fieldRecipients: query((db, b, a: Target) => fieldRecipients(db, b, a.parent)),
    chemicalCatalog: query(C.chemicalCatalog),
    treatmentChoices: query((db, b, a: { jobId: string }) => C.treatmentChoices(db, b, a.jobId)),
    chemicalReport: query((db, b, a: { filter: Parameters<typeof C.chemicalReport>[2] }) =>
      C.chemicalReport(db, b, a.filter)
    ),
    propertyMeasurementFields: query((db, b, a: { propertyId: string }) =>
      C.propertyMeasurementFields(db, b, a.propertyId)
    )
  },
  Mutation: {
    annotateRecordPhoto: (
      _: unknown,
      { input }: { input: Parameters<typeof annotateRecordPhoto>[2] },
      ctx: ApiContext
    ) =>
      fieldResult(() =>
        annotateRecordPhoto(
          (fn) => tx(ctx, false, fn),
          (fn) => tx(ctx, true, fn),
          input
        )
      ),
    setFieldPush: command(setFieldPush),
    appendFieldNote: command(F.appendFieldNote),
    linkOrPinNote: command(F.linkOrPinNote),
    mentionTeamMembers: command(F.mentionTeamMembers),
    markMentionRead: (_: unknown, { id }: { id: string }, ctx: ApiContext) =>
      tx(ctx, true, (db, b) => F.markMentionRead(db, b, id)),
    publishChecklistTemplate: command(F.publishChecklistTemplate),
    assignChecklist: command(F.assignChecklist),
    saveChecklistAnswers: command(
      (
        db,
        b,
        input: {
          instanceId: string;
          commandId: string;
          expectedRevision: number;
          answers: ({ questionId: string; clear?: boolean } & Record<string, unknown>)[];
        }
      ) => {
        const answers = input.answers.map(({ questionId, clear, ...rest }) => {
          const values = Object.values(rest).filter((x) => x != null);
          if (clear ? values.length > 0 : values.length !== 1)
            throw new CrmError(
              'INVALID_INPUT',
              'Provide one typed response or explicitly clear the question.'
            );
          return { questionId, value: clear ? null : values[0] };
        });
        return F.saveChecklistAnswers(db, b, { ...input, answers });
      }
    ),
    annotateFieldPhoto: (_: unknown, { input }: { input: FieldAnnotation }, ctx: ApiContext) =>
      fieldResult(() =>
        withRenderedFieldPhotos(
          [input],
          (fn) => tx(ctx, false, fn),
          (fn) => tx(ctx, true, fn),
          (files) => tx(ctx, true, (db, b) => annotateFieldPhoto(db, b, input, files))
        )
      ),
    saveChemicalProduct: command(C.saveChemicalProduct),
    saveApplicatorLicense: command(C.saveApplicatorLicense),
    saveChemicalMixture: command(C.saveChemicalMixture),
    logChemicalApplication: command(C.logChemicalApplication),
    recordMapMeasurement: command(C.recordMapMeasurement),
    queueFieldShare: command(queueFieldShare)
  }
};
export function registerFieldRecordRoutes(
  root: FastifyInstance,
  session: (r: FastifyRequest) => Promise<ApiContext>
) {
  root.register(async (app) => {
    app.setErrorHandler((error, _req, reply) => {
      const code =
        error instanceof CrmError
          ? error.code
          : error instanceof GraphQLError
            ? error.extensions.code
            : undefined;
      if (code === 'SESSION_EXPIRED') return reply.code(401).send({error:{code,message:'Your session has expired. Sign in again.'}});
      if (
        typeof code === 'string' &&
        ['INVALID_INPUT', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT'].includes(code)
      ) {
        const status =
          code === 'FORBIDDEN' ? 403 : code === 'NOT_FOUND' ? 404 : code === 'CONFLICT' ? 409 : 400;
        return reply.code(status).send({ error: { code, message: (error as Error).message } });
      }
      throw error;
    });
    registerFieldAssets(app, session);
    app.get<{Params:RecordImage}>('/v1/record-photos/:kind/:recordId/:assetId/preview',async(req,reply)=>{
      const ctx=await session(req);
      const bytes=await previewRecordPhoto(fn=>tx(ctx,false,fn),req.params);
      return reply.type('image/png').header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff').send(bytes);
    });
    app.get<{ Params: { id: string } }>('/v1/field-records/checklists/:id/pdf', async (req, reply) => {
      const ctx = await session(req),
        bytes = await tx(ctx, false, (db, b) => checklistPdf(db, b, req.params.id));
      return reply
        .type('application/pdf')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', 'attachment; filename="Service-checklist.pdf"')
        .send(bytes);
    });
    app.get<{
      Querystring: {
        jobId?: string;
        from?: string;
        through?: string;
        sort?: 'newest' | 'oldest' | 'address';
      };
    }>('/v1/field-records/treatments/csv', async (req, reply) => {
      const ctx = await session(req),
        bytes = await tx(ctx, false, async (db, b) => {
          const rows = [];
          for (let offset = 0; ; offset += 500) {
            const batch = await C.chemicalReport(db, b, { ...req.query, limit: 500, offset });
            rows.push(...batch);
            if (batch.length < 500) break;
          }
          return treatmentCsv(rows);
        });
      return reply
        .type('text/csv')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', 'attachment; filename="Treatment-records.csv"')
        .send(bytes);
    });
  });
}
