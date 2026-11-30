import { createHash } from 'node:crypto';
import { GraphQLError } from 'graphql';
import { googlePlaces, localPlaces } from '../../../packages/connectors/src/places.ts';
import type { Result } from '@fsm/contracts/provider-ports';
import { clientPolicyTarget, CrmError } from '../../../packages/domains/src/crm.ts';
import { authorizeNamed } from '../../../packages/policy/src/index.ts';
import { withStaffContext } from './staff-context.ts';
import type { ApiContext } from './staff-context.ts';

export const propertyAddressesSchema = `
  type AddressSuggestion {placeId: String!, label: String!, provider: String!}
  type PropertyAddressMatch {line: String!, city: String!, region: String!, country: String!, postalCode: String!, latitude: Float!, longitude: Float!}
  extend type Query {
    propertyAddressSuggestions(clientId: ID!, propertyId: ID, session: ID!, text: String!): [AddressSuggestion!]!
    resolvePropertyAddress(clientId: ID!, propertyId: ID, session: ID!, placeId: String!): PropertyAddressMatch!
  }
`;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
type AddressArguments = { clientId: string; propertyId?: string | null; session: string };
function failure(code: string, message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code } });
}
function verifiedValue<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  if (result.code === 'invalid_input') throw failure('INVALID_INPUT', 'This address was unavailable.');
  throw failure(
    'UNAVAILABLE',
    'Address lookup is temporarily unavailable. You can enter the address manually.',
  );
}
function provider() {
  const mode =
    process.env.FSM_PLACES_MODE ?? (process.env.NODE_ENV === 'production' ? 'production' : 'simulator');
  if (mode === 'simulator') return { port: localPlaces(), label: 'simulator' };
  if (mode !== 'production') throw new Error('Invalid FSM_PLACES_MODE');
  return { port: googlePlaces(process.env.GOOGLE_PLACES_API_KEY ?? ''), label: 'google' };
}
async function lookupContext(ctx: ApiContext, args: AddressArguments) {
  const { clientId, propertyId, session } = args;
  if (!uuid.test(clientId) || !uuid.test(session) || (propertyId != null && !uuid.test(propertyId)))
    throw failure('INVALID_INPUT', 'Select a customer and a valid address search session.');
  try {
    await withStaffContext(ctx, false, async (db, policy) => {
      const scope = await clientPolicyTarget(db, ctx.actor, clientId);
      const crews = await db.query<{ crew_id: string }>(
        'SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
        [ctx.actor.tenantId, ctx.actor.memberId],
      );
      const decision = authorizeNamed(
        { ...policy, principal: { ...policy.principal, crewIds: crews.rows.map((c) => c.crew_id) } },
        propertyId ? 'editPropertyAddressLookup' : 'createPropertyAddressLookup',
        {
          featureId: propertyId ? 'OPS008' : 'OPS006',
          operation: 'read',
          surface: 'api',
          target: { tenantId: ctx.actor.tenantId, id: clientId, customerId: clientId, ...scope },
        },
      );
      if (!decision.allowed) throw failure('FORBIDDEN', 'You cannot look up addresses for this customer.');
      if (propertyId) {
        const found = await db.query(
          'SELECT 1 FROM properties WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND merged_into IS NULL',
          [ctx.actor.tenantId, clientId, propertyId],
        );
        if (!found.rowCount) throw failure('NOT_FOUND', 'Select a property belonging to this customer.');
      }
    });
  } catch (e) {
    if (e instanceof CrmError) throw failure(e.code, e.message);
    throw e;
  }
  // Provider billing sessions must stay separate across tenants and staff members.
  const digest = createHash('sha256')
    .update([ctx.actor.tenantId, ctx.actor.memberId, clientId, propertyId ?? '', session].join(':'))
    .digest();
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.toString('hex');
  const scoped = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
  return {
    session: scoped,
    provider: provider(),
    context: {
      tenantId: ctx.actor.tenantId,
      actorGrantId: ctx.actor.memberId,
      connectionId: 'staff-places',
      idempotencyKey: scoped,
      correlationId: scoped,
      deadline: new Date(Date.now() + 8000).toISOString(),
    },
  };
}
export const propertyAddressesResolvers = {
  Query: {
    async propertyAddressSuggestions(_: unknown, args: AddressArguments & { text: string }, ctx: ApiContext) {
      const text = args.text.trim();
      if (text.length < 2 || text.length > 200)
        throw failure('INVALID_INPUT', 'Enter between 2 and 200 characters.');
      const { context, session, provider } = await lookupContext(ctx, args);
      return verifiedValue(
        await provider.port.autocomplete(context, { input: text, session, countries: [] }),
      ).suggestions.map((s) => ({ ...s, provider: provider.label }));
    },
    async resolvePropertyAddress(_: unknown, args: AddressArguments & { placeId: string }, ctx: ApiContext) {
      if (!args.placeId.trim() || args.placeId.length > 255)
        throw failure('INVALID_INPUT', 'Select a valid address suggestion.');
      const { context, session, provider } = await lookupContext(ctx, args);
      const value = verifiedValue(await provider.port.place(context, { placeId: args.placeId, session }));
      return { ...value, latitude: value.point.latitude, longitude: value.point.longitude };
    },
  },
};
