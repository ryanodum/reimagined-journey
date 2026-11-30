# Field service authorization

Import `authorize`, `PolicyRequest` and `TrustedPolicyContext` from `@fsm/policy`. The package evaluates the canonical entitlement, authorization and operation catalogs in the repository. It performs no network calls or database queries.

## Server integration

Open a tenant-scoped PostgreSQL transaction. Authenticate the session or service credential and read current account access, term interval, applicable add-on intervals and actor state. Use the transaction's timestamp for `asOf`. For an employee, load `role_capabilities` by role and `member_permissions` by tenant and member. Map capability to `resource` and mark their sources `preset` and `override` respectively. For a non-member, load the principal's catalog grants plus its verified feature, resource and location scope. Source these values from server-controlled state.

Bind the feature and operation to the registered resolver. Populate the target from the current database row, assignment roster and trusted operation schema. Derive `inputFields` from the actual decoded command and `requestedFields` from its scalar output selection. The resolver supplies the operation's allowlisted input names, field classifications and verified domain evidence. A state-changing operation must supply a matching current and expected revision or an equivalent create/transition token. Resolve clock, role, grants, transport, target ownership and evidence independently of the client payload.

```ts
const decision = authorize(context, {
  featureId: 'OPS001',
  surface: 'api',
  operation: 'read',
  target: {
    id: 'client-directory',
    tenantId: context.account.id,
    collection: true,
    fields: {displayName: 'client', email: 'client'}
  },
  requestedFields: ['displayName', 'email']
});

if (decision.allowed) {
  return clients.list(decision.filter, decision.fields);
}
throw new ForbiddenError();
```

The list repository must apply `filter` in SQL before pagination, aggregates and exports. The filter carries the scope class, tenant, subject, crew, customer, explicit target and location bounds. Select only projected scalar field paths. A field accessible on individual owned records may be suppressed on a collection when a single safe projection cannot express that permission. For writes, authorize after reading the target under the transaction's locking or version strategy, then apply only the checked input fields. A denial reason is available for internal audit.

A portal, worker, MCP or support principal must have an explicitly listed feature scope in addition to its resource/action grant. Model-generated arguments never constitute evidence. An external application's authorizer is loaded as an active member, with current grants. During initial QBO, Xero or MCP enrollment, bind the verified, expiring installation consent to the member, target and configuration operation. It cannot authorize a data-sync job.

Workers use `surface: 'worker'` with event lineage and current delivery consent. Recompute each delayed action when dispatched. For delegated operations, create an opaque transaction object, share it between the relevant trusted contexts and use one transaction timestamp. Enumerate the required nested operations and target IDs from the integration contract. Pass live authorization results for each before evaluating the outer request. The evaluator checks that each result was issued by this package, for the same transaction and time, tenant and principal or authorizer. A denied, missing, reconstructed or stale decision fails closed.

UI filtering can use server-projected decisions for the `ui` surface. The API recomputes decisions when executing requests. The supported predicate inputs and exact decision shape are in [types.ts](src/types.ts).

## Verification

Run `pnpm --filter @fsm/policy typecheck` and `pnpm --filter @fsm/policy test`. The package tests exercise real authorization calls for staff, customers, previews, automated workers and scoped MCP quote creation.
