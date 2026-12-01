import { createHash } from 'node:crypto';
import { getOperationAST, Kind, parse } from 'graphql';
import type { SelectionSetNode, ValueNode } from 'graphql';
import type { Pool } from 'pg';

export const GRAPHQL_PATH = '/api/graphql/2026-11-01';

export interface GraphBody {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string;
}

export class DocumentLimit extends Error {}

export function documentCost(body: GraphBody): number {
  let document;
  try {
    document = parse(body.query, { maxTokens: 3000 });
  } catch {
    throw new DocumentLimit('Malformed or oversized GraphQL document');
  }
  const operation = getOperationAST(document, body.operationName);
  if (!operation) throw new DocumentLimit('Specify one operation to execute');
  const fragments = new Map(document.definitions.flatMap(d =>
    d.kind === Kind.FRAGMENT_DEFINITION ? [[d.name.value, d.selectionSet] as const] : []));
  let charge = 0;
  let nodesVisited = 0;
  function listLimit(arg?: ValueNode): number {
    const raw = arg?.kind === Kind.VARIABLE ? body.variables?.[arg.name.value]
      : arg?.kind === Kind.INT ? Number(arg.value) : undefined;
    // The maximum validated domain page size is the bound for unspecified or omitted variables.
    return typeof raw === 'number' && Number.isInteger(raw) ? Math.max(1,Math.min(100,raw)) : 100;
  }
  const paged = new Set(['teamMembers','clientDirectory','intakeRequests']);
  const boundedLists:Record<string,number> = {bookableServices:100,leadSources:100,duplicateCandidates:25,
    properties:20,contacts:20,methods:5,attributions:10,uploads:10,
    staffClientDirectory:25,staffReportOverview:25,staffWorkspaceHome:25};
  function visit(set: SelectionSetNode, depth: number, multiplier: number, path: Set<string>): void {
    if (depth > 12) throw new DocumentLimit('Maximum query depth exceeded');
    for (const node of set.selections) {
      if (++nodesVisited > 512 || charge > 2500) throw new DocumentLimit('Maximum operation complexity exceeded');
      if (node.kind === Kind.FIELD) {
        const perItem = paged.has(node.name.value) ? listLimit(node.arguments?.find(a => a.name.value === 'limit')?.value) : boundedLists[node.name.value] ?? 1;
        charge += multiplier * perItem;
        if (node.selectionSet) visit(node.selectionSet, depth + 1, multiplier * perItem, path);
      } else if (node.kind === Kind.INLINE_FRAGMENT) {
        visit(node.selectionSet, depth + 1, multiplier, path);
      } else {
        const name = node.name.value;
        const fragment = fragments.get(name);
        if (!fragment || path.has(name)) throw new DocumentLimit('Invalid fragment reference');
        path.add(name);
        visit(fragment, depth + 1, multiplier, path);
        path.delete(name);
      }
    }
  }
  visit(operation.selectionSet,1,1,new Set());
  if (charge > 2500) throw new DocumentLimit('Maximum operation complexity exceeded');
  return Math.max(1,charge);
}

type BudgetKind = 'staff_graphql' | 'login_account' | 'login_source';
interface Admission { allowed: boolean; remaining: number; cost_remaining: number; wait_seconds: number }
export async function admit(pool: Pool, kind: BudgetKind, subject: string, cost: number): Promise<Admission> {
  const digest = createHash('sha256').update(subject).digest('hex');
  const result = await pool.query<Admission>('SELECT * FROM fsm_api_guard.admit($1,$2,$3)', [kind,digest,cost]);
  return result.rows[0];
}
