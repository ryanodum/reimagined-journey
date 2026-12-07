import { createHash } from 'node:crypto';
import { getOperationAST, Kind, parse } from 'graphql';
import type { SelectionSetNode, ValueNode } from 'graphql';
import type { Pool } from 'pg';
import { maxHomePageSize } from './workspace-home-page.ts';

export const GRAPHQL_PATH = '/api/graphql/2026-11-01';

export interface GraphBody {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string;
}

export class DocumentLimit extends Error {}

export function analyzeDocument(body: GraphBody, surface: 'staff' | 'developer' = 'staff') {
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
  function argumentInt(arg: ValueNode | undefined): number | null {
    let value = arg;
    if (arg?.kind === Kind.VARIABLE) {
      const name = arg.name.value;
      if (Object.hasOwn(body.variables ?? {}, name)) {
        const raw = body.variables?.[name];
        return typeof raw === 'number' && Number.isInteger(raw) ? raw : null;
      }
      value = operation?.variableDefinitions?.find(d => d.variable.name.value === name)?.defaultValue;
    }
    return value?.kind === Kind.INT ? Number(value.value) : null;
  }
  function listLimit(arg: ValueNode | undefined, fallback: number, maximum: number) {
    return Math.max(1, Math.min(maximum, argumentInt(arg) ?? fallback));
  }
  function billingPageSize(input: ValueNode | undefined) {
    if (input?.kind === Kind.VARIABLE) {
      const name = input.name.value;
      if (Object.hasOwn(body.variables ?? {}, name)) {
        const object = body.variables?.[name];
        const first = object && typeof object === 'object' && 'first' in object ? object.first : undefined;
        return typeof first === 'number' && Number.isInteger(first) ? Math.min(100, Math.max(1, first)) : 50;
      }
      input = operation?.variableDefinitions?.find(d => d.variable.name.value === name)?.defaultValue;
    }
    const first = input?.kind === Kind.OBJECT ? input.fields.find(f => f.name.value === 'first')?.value : undefined;
    return listLimit(first, 50, 100);
  }
  const paged = new Set(['teamMembers','clientDirectory','intakeRequests']);
  const boundedLists:Record<string,number> = {profitFlags:5,bookableServices:100,leadSources:100,duplicateCandidates:25,
    properties:20,contacts:20,methods:5,attributions:10,uploads:10,
    staffClientDirectory:25,staffReportOverview:25,staffWorkspaceHome:25};
  type HomeSelection = { parent: 'home' | 'work'; crew: number; money: number };
  function visit(set: SelectionSetNode, depth: number, multiplier: number, path: Set<string>, exportPage = 1, home?: HomeSelection, atRoot = true): void {
    if (depth > 12) throw new DocumentLimit('Maximum query depth exceeded');
    for (const node of set.selections) {
      if (++nodesVisited > 512 || charge > 2500) throw new DocumentLimit('Maximum operation complexity exceeded');
      if (node.kind === Kind.FIELD) {
        const field = node.name.value;
        const limit = node.arguments?.find(a => a.name.value === 'limit')?.value;
        let perItem = 1;
        if (surface === 'developer') {
          if (field === 'search') perItem = listLimit(limit, 20, 50);
          if (field === 'records') perItem = exportPage;
        } else {
          perItem = paged.has(field) ? listLimit(limit, 100, 100) : boundedLists[field] ?? 1;
          if (atRoot && (field === 'financialWorkspace' || field === 'billingBatchWorkspace')) perItem = 64;
          if (atRoot && field === 'financialInvoiceTotals') perItem = 16;
          if (atRoot && (field === 'financialInvoicePage' || field === 'financialChoices')) {
            const input = node.arguments?.find(a => a.name.value === 'input')?.value;
            perItem = 1 + Math.ceil(billingPageSize(input) / 10);
          }
        }
        let childHome: HomeSelection | undefined;
        if (surface === 'staff' && atRoot && field === 'staffWorkspaceHome') {
          const crew = argumentInt(node.arguments?.find(a => a.name.value === 'crewLimit')?.value);
          const money = argumentInt(node.arguments?.find(a => a.name.value === 'moneyLimit')?.value);
          const bounded = (value: number | null): value is number =>
            value !== null && value >= 1 && value <= maxHomePageSize;
          if (bounded(crew) && bounded(money)) {
            // Keep the existing root resolver charge. Only bounded arrays multiply their child selections.
            charge += multiplier * (perItem - 1);
            perItem = 1;
            childHome = { parent: 'home', crew, money };
          } else {
            // Mixed paged/legacy requests retain the legacy estimate, or more for a wider explicit page.
            perItem = Math.max(perItem, bounded(crew) ? crew : 0, bounded(money) ? money : 0);
          }
        } else if (home?.parent === 'home' && field === 'work') childHome = { ...home, parent: 'work' };
        else if (home?.parent === 'work' && field === 'crew') perItem = home.crew;
        else if (home?.parent === 'home' && field === 'money') perItem = home.money;
        charge += multiplier * perItem;
        if (node.selectionSet) {
          const childPage = surface === 'developer' && field === 'exportResult' ? listLimit(limit, 50, 50) : 1;
          visit(node.selectionSet, depth + 1, multiplier * perItem, path, childPage, childHome, false);
        }
      } else if (node.kind === Kind.INLINE_FRAGMENT) {
        visit(node.selectionSet, depth + 1, multiplier, path, exportPage, home, atRoot);
      } else {
        const name = node.name.value;
        const fragment = fragments.get(name);
        if (!fragment || path.has(name)) throw new DocumentLimit('Invalid fragment reference');
        path.add(name);
        visit(fragment, depth + 1, multiplier, path, exportPage, home, atRoot);
        path.delete(name);
      }
    }
  }
  visit(operation.selectionSet,1,1,new Set());
  if (charge > 2500) throw new DocumentLimit('Maximum operation complexity exceeded');
  return { cost: Math.max(1,charge), operation: operation.operation };
}

export function documentCost(body: GraphBody): number {
  return analyzeDocument(body).cost;
}

export type BudgetKind = 'staff_graphql' | 'staff_member' | 'login_account' | 'login_source'
  | 'arrival_source' | 'arrival_share' | 'sms_sender' | 'sms_tenant' | 'booking_source' | 'booking_form' | 'site_visit' | 'hub_mail_source' | 'hub_recipient';
interface Admission { allowed: boolean; remaining: number; cost_remaining: number; wait_seconds: number }
export async function admit(pool: Pick<Pool,'query'>, kind: BudgetKind, subject: string, cost: number): Promise<Admission> {
  const digest = createHash('sha256').update(subject).digest('hex');
  const result = await pool.query<Admission>('SELECT * FROM fsm_api_guard.admit($1,$2,$3)', [kind,digest,cost]);
  return result.rows[0];
}
