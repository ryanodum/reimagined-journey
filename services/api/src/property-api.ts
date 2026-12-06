import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import { authorize } from '../../../packages/policy/src/index.ts';
import type { Target, TrustedPolicyContext } from '../../../packages/policy/src/types.ts';
import { clientPolicyTarget } from '../../../packages/domains/src/crm.ts';
import {
  propertyAdapters,
  ProviderIssue,
  type ParcelAddress,
  type ParcelFacts,
} from '../../../packages/connectors/src/property.ts';
import { currentPolicy, withStaffContext, type ApiContext } from './staff-context.ts';

export const propertySchema = `
  type PublicParcelFacts { id:ID!,provider:String!,reference:String!,homeValueMinor:String,builtYear:Int,lotAreaSqm:Float,livingAreaSqm:Float,observedAt:String! }
  type ParcelResearchAnswer { id:ID!,question:String!,answer:String!,provider:String!,model:String!,reference:String!,source:PublicParcelFacts!,askedAt:String! }
  type PropertyReport { propertyId:ID!,clientId:ID!,address:String!,facts:PublicParcelFacts,answers:[ParcelResearchAnswer!]!,canResearch:Boolean! }
  extend type Query {
    propertyIntelligenceLinks(clientId:ID!):[ID!]!
    propertyEnrichment(propertyId:ID!):PropertyReport!
  }
  extend type Mutation {
    refreshPropertyEnrichment(propertyId:ID!):PublicParcelFacts
    researchProperty(propertyId:ID!,question:String!,commandId:ID!):ParcelResearchAnswer!
  }
`;
type Row = ParcelAddress & { id: string; clientId: string; revision: string };
type Fact = ParcelFacts & { id: string };
type Research = {
  id: string;
  question: string;
  answer: string;
  provider: string;
  model: string;
  reference: string;
  source: Fact;
  askedAt: string;
};
const businessError = (code: string, message: string) => new GraphQLError(message, { extensions: { code } });
function validateId(id: string) {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))
    throw businessError('INVALID_INPUT', 'Invalid record identifier.');
}
const factFields = `i.id,i.provider,i.external_key AS reference,i.home_value_minor AS "homeValueMinor",i.built_year AS "builtYear",
    i.lot_area_sqm::float8 AS "lotAreaSqm",i.living_area_sqm::float8 AS "livingAreaSqm",to_char(i.as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "observedAt"`;
const parcelFields = `id,client_id AS "clientId",revision::text,address_line AS "addressLine",city,region,postal_code AS "postalCode",country_code AS "countryCode"`;
async function decisionContext(
  db: PoolClient,
  ctx: ApiContext,
  policy: TrustedPolicyContext,
  clientId: string
) {
  const target = await clientPolicyTarget(db, ctx.actor, clientId);
  const crews = await db.query<{ crew_id: string }>(
    'SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
    [ctx.actor.tenantId, ctx.actor.memberId]
  );
  return {
    target,
    policy: { ...policy, principal: { ...policy.principal, crewIds: crews.rows.map((c) => c.crew_id) } },
  };
}
function canAccess(active: Awaited<ReturnType<typeof decisionContext>>, parcel: Row, research: boolean) {
  const target: Target = { id: parcel.id, tenantId: active.policy.account.id, ...active.target };
  const revision = String(parcel.revision);
  const policy = {
    ...active.policy,
    evidence: {
      ...active.policy.evidence,
      propertyCountry: parcel.countryCode,
      transition: { expected: revision, current: revision, permitted: true },
    },
  };
  return authorize(policy, {
    featureId: research ? 'OPS021' : 'OPS020',
    surface: 'api',
    operation: research ? 'write' : 'read',
    target,
  }).allowed;
}
async function accessible(db: PoolClient, ctx: ApiContext, policy: TrustedPolicyContext, propertyId: string) {
  validateId(propertyId);
  const p = (
    await db.query<Row>(
      `SELECT ${parcelFields} FROM properties WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL`,
      [ctx.actor.tenantId, propertyId]
    )
  ).rows[0];
  if (!p) throw businessError('NOT_FOUND', 'Property is unavailable.');
  const active = await decisionContext(db, ctx, policy, p.clientId);
  if (!canAccess(active, p, false))
    throw businessError('FORBIDDEN', 'Property intelligence is unavailable for this property or membership.');
  return { parcel: p, canResearch: canAccess(active, p, true) };
}
async function latest(db: PoolClient, t: string, p: Row, provider?: string) {
  return (
    (
      await db.query<Fact>(
        `SELECT ${factFields} FROM property_insights i WHERE tenant_id=$1 AND property_id=$2
    AND property_revision=$3 AND ($4::text IS NULL OR provider=$4) ORDER BY as_of DESC,id DESC LIMIT 1`,
        [t, p.id, p.revision, provider ?? null]
      )
    ).rows[0] ?? null
  );
}
async function history(db: PoolClient, t: string, p: Row, commandId?: string) {
  return (
    await db.query<Research>(
      `SELECT a.id,a.question,a.answer,a.provider,a.model,a.provider_reference AS reference,
    to_char(a.asked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "askedAt",
    (SELECT row_to_json(s) FROM (SELECT ${factFields}) s) AS source
    FROM property_research a JOIN property_insights i ON(i.tenant_id,i.id)=(a.tenant_id,a.insight_id)
    WHERE a.tenant_id=$1 AND a.property_id=$2 AND i.property_revision=$3 AND ($4::uuid IS NULL OR a.command_id=$4)
    ORDER BY a.asked_at DESC,a.id DESC LIMIT 20`,
      [t, p.id, p.revision, commandId ?? null]
    )
  ).rows;
}
async function lease(db: PoolClient, t: string, id: string) {
  const row = await db.query<{ acquired: boolean }>(
    'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired',
    [t + '/property-intelligence/' + id]
  );
  if (!row.rows[0]?.acquired)
    throw businessError('CONFLICT', 'Another lookup for this property is running. Try again shortly.');
}
async function verifyPublication(db: PoolClient, ctx: ApiContext, parcel: Row, research: boolean) {
  // Validate under the account's command lock only after remote I/O has finished.
  const policy = await currentPolicy(db, ctx, true);
  const { parcel: live, canResearch } = await accessible(db, ctx, policy, parcel.id);
  if (research && !canResearch)
    throw businessError('FORBIDDEN', 'Property research is unavailable for your role.');
  const check = await db.query(
    'SELECT 1 FROM properties WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND merged_into IS NULL FOR SHARE',
    [ctx.actor.tenantId, parcel.id, parcel.revision]
  );
  if (!check.rowCount || live.revision !== parcel.revision)
    throw businessError('CONFLICT', 'The property changed. Refresh its address first.');
}
async function remote<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (e) {
    if (e instanceof ProviderIssue) throw businessError('PROVIDER_UNAVAILABLE', e.message);
    throw e;
  }
}
export const propertyResolvers = {
  Query: {
    propertyIntelligenceLinks: (_: unknown, args: { clientId: string }, ctx: ApiContext) =>
      withStaffContext(ctx, false, async (db, policy) => {
        validateId(args.clientId);
        const active = await decisionContext(db, ctx, policy, args.clientId);
        const props = await db.query<Row>(
          `SELECT ${parcelFields} FROM properties WHERE tenant_id=$1 AND client_id=$2 AND merged_into IS NULL AND country_code='US'`,
          [ctx.actor.tenantId, args.clientId]
        );
        return props.rows.filter((p) => canAccess(active, p, false)).map((p) => p.id);
      }),
    propertyEnrichment: (_: unknown, args: { propertyId: string }, ctx: ApiContext) =>
      withStaffContext(ctx, false, async (db, policy) => {
        const { parcel, canResearch } = await accessible(db, ctx, policy, args.propertyId);
        return {
          propertyId: parcel.id,
          clientId: parcel.clientId,
          address: [parcel.addressLine, parcel.city, parcel.region, parcel.postalCode]
            .filter(Boolean)
            .join(', '),
          facts: await latest(db, ctx.actor.tenantId, parcel),
          answers: canResearch ? await history(db, ctx.actor.tenantId, parcel) : [],
          canResearch,
        };
      }),
  },
  Mutation: {
    refreshPropertyEnrichment: (_: unknown, args: { propertyId: string }, ctx: ApiContext) =>
      withStaffContext(ctx, false, async (db, policy) => {
        const { parcel } = await accessible(db, ctx, policy, args.propertyId);
        await lease(db, ctx.actor.tenantId, parcel.id);
        return remote(async () => {
          const provider = propertyAdapters().data;
          const saved = await latest(db, ctx.actor.tenantId, parcel, provider.provider);
          const now = new Date();
          if (saved && now.getTime() - Date.parse(saved.observedAt) < 86400000) return saved;
          const result = await provider.lookup(parcel, now);
          if (!result) return null;
          await verifyPublication(db, ctx, parcel, false);
          const insert = await db.query<{ id: string }>(
            `INSERT INTO property_insights(tenant_id,property_id,property_revision,provider,external_key,home_value_minor,currency,built_year,lot_area_sqm,living_area_sqm,as_of)
          VALUES($1,$2,$3,$4,$5,$6,'USD',$7,$8,$9,$10) RETURNING id`,
            [
              ctx.actor.tenantId,
              parcel.id,
              parcel.revision,
              result.provider,
              result.reference,
              result.homeValueMinor,
              result.builtYear,
              result.lotAreaSqm,
              result.livingAreaSqm,
              result.observedAt,
            ]
          );
          return { id: insert.rows[0].id, ...result };
        });
      }),
    researchProperty: (
      _: unknown,
      args: { propertyId: string; question: string; commandId: string },
      ctx: ApiContext
    ) =>
      withStaffContext(ctx, false, async (db, policy) => {
        validateId(args.commandId);
        const q = args.question.trim();
        if (!q || q.length > 1200)
          throw businessError('INVALID_INPUT', 'Enter a question of at most 1,200 characters.');
        const { parcel, canResearch } = await accessible(db, ctx, policy, args.propertyId);
        if (!canResearch) throw businessError('FORBIDDEN', 'Property research is unavailable for your role.');
        const t = ctx.actor.tenantId;
        await lease(db, t, parcel.id);
        const seen = await db.query<{ asked_by: string; question: string; property_id: string }>(
          'SELECT asked_by,question,property_id FROM property_research WHERE tenant_id=$1 AND command_id=$2',
          [t, args.commandId]
        );
        if (seen.rowCount) {
          const prior = seen.rows[0],
            existing = (await history(db, t, parcel, args.commandId))[0];
          if (
            prior.asked_by !== ctx.actor.memberId ||
            prior.question !== q ||
            prior.property_id !== parcel.id ||
            !existing
          )
            throw businessError('CONFLICT', 'This command was already used for a different request.');
          return existing;
        }
        const source = await latest(db, t, parcel);
        if (!source) throw businessError('CONFLICT', 'Retrieve a property record before asking a question.');
        return remote(async () => {
          const provider = propertyAdapters().research;
          const result = await provider.answer(q, source);
          await verifyPublication(db, ctx, parcel, true);
          await db.query(
            `INSERT INTO property_research(tenant_id,property_id,insight_id,asked_by,command_id,question,answer,provider,model,provider_reference)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              t,
              parcel.id,
              source.id,
              ctx.actor.memberId,
              args.commandId,
              q,
              result.text,
              provider.provider,
              result.model,
              result.reference,
            ]
          );
          return (await history(db, t, parcel, args.commandId))[0];
        });
      }),
  },
};
