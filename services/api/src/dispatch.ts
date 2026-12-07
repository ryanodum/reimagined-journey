import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import * as d from '../../../packages/domains/src/dispatch.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';

export const dispatchSchema = `
 type DispatchItem{id:ID!,version:Int!,kind:String!,title:String!,state:String!,day:String,startsAt:String,endsAt:String,durationMinutes:Int!,timezone:String!,propertyId:ID,address:String,latitude:Float,longitude:Float,visitId:ID,jobId:ID,arrivalWindowMinutes:Int,memberIds:[ID!]!,directMemberIds:[ID!]!,crewIds:[ID!]!,canEdit:Boolean!,canAssign:Boolean!}
 type DispatchMember {id:ID!,name:String!}
 type DispatchCrew {id:ID!,name:String!,memberIds:[ID!]!}
 type DispatchDepot {address:String!,latitude:Float!,longitude:Float!}
 type DispatchResources {routeDepot:DispatchDepot,timezone:String!,weekStart:Int!,members:[DispatchMember!]!,crews:[DispatchCrew!]!}
 type DispatchGap {startsAt:String!,endsAt:String!,travelSeconds:Int!}
 type DispatchStop {visitId:ID!,itemId:ID!,position:Int!,pin:String,distanceMeters:Int}
 type DispatchRoute {memberId:ID!, day:String!,stops:[DispatchStop!]!}
 type DispatchBacklogRow{item:DispatchItem!,clientName:String,valueMinor:String,currency:String,backlogRank:String!,createdAt:String!}
 type DispatchBacklogPage{items:[DispatchBacklogRow!]!,totalCount:Int!,nextCursor:String,canSortByValue:Boolean!}
 input DispatchBacklogInput{sort:String,limit:Int,after:String,memberId:ID,crewId:ID,visibleMembers:[ID!],workKinds:[String!]}
 input DispatchRankInput{commandId:ID!,itemId:ID!,expectedVersion:Int!,anchorId:ID!,anchorVersion:Int!,placement:String!}
 type DispatchPropertyChoice{propertyId:ID!,address:String!}
 type DispatchMasterStop{propertyId:ID!,position:Int!,address:String!}
 type DispatchMasterRoute{memberId:ID!,revision:String!,stops:[DispatchMasterStop!]!}
 input DispatchMasterInput{commandId:ID!,memberId:ID!,expectedRevision:String!,propertyIds:[ID!]!}
 input DispatchReplanInput{commandId:ID!,memberId:ID!,day:String!}
 type DispatchAccess {schedule:Boolean!,scope:String,edit:Boolean!,assign:Boolean!,crew:Boolean!,optimize:Boolean!,findTime:Boolean!}
 input DispatchMoveInput {commandId:ID!,itemId:ID!,expectedVersion:Int!,day:String,startsAt:String,durationMinutes:Int}
 input DispatchAssignInput {overrideSkillCheck:Boolean,commandId:ID!,itemId:ID!,expectedVersion:Int!,memberIds:[ID!]!}
 input DispatchAssignCrewInput {overrideSkillCheck:Boolean,commandId:ID!,itemId:ID!,expectedVersion:Int!,crewIds:[ID!]!}
 input DispatchChangeInput {overrideSkillCheck:Boolean,itemId:ID!,expectedVersion:Int!,day:String,startsAt:String,durationMinutes:Int,memberIds:[ID!],crewIds:[ID!]}
 input DispatchBulkInput {commandId:ID!,changes:[DispatchChangeInput!]!}
 input DispatchMembershipInput {commandId:ID!,memberId:ID!,crewId:ID}
 input DispatchCrewInput {commandId:ID!,name:String!,crewId:ID}
 input DispatchPinInput {commandId:ID!,memberId:ID!,day:String!,visitId:ID!,pin:String}
 input DispatchPointInput {latitude:Float!,longitude:Float!}
 input DispatchDepotInput {commandId:ID!,address:String!,point:DispatchPointInput!}
 input DispatchOptimizeInput {rebalanceDays:Boolean,startPoint:DispatchPointInput,endPoint:DispatchPointInput,commandId:ID!,memberId:ID,fromDay:String!,days:Int!}
 input DispatchFindInput {date:String!,memberIds:[ID!]!,propertyId:ID!,durationMinutes:Int!,earliest:String,latest:String,excludeItemId:ID}
 input DispatchCreateInput {commandId:ID!,kind:String!,title:String!,day:String,startsAt:String,durationMinutes:Int!,timezone:String!,propertyId:ID,memberIds:[ID!]}
 input DispatchHourWindow {weekday:Int!,start:String!,end:String!}
 input DispatchHoursInput {commandId:ID!,memberId:ID!,timezone:String!,windows:[DispatchHourWindow!]!}
 extend type Query {
   schedule(fromDay:String!,toDay:String!,memberId:ID,crewId:ID):[DispatchItem!]!
   scheduleMap(fromDay:String!,toDay:String!,memberId:ID,crewId:ID):[DispatchItem!]!
   unscheduledBacklog(limit:Int=150):[DispatchItem!]!
   dispatchResources:DispatchResources! dispatchAccess:DispatchAccess!
   dispatchRoutes(fromDay:String!,toDay:String!,memberId:ID):[DispatchRoute!]!
   backlogPage(input:DispatchBacklogInput!):DispatchBacklogPage!
   masterRouteProperties(search:String!,limit:Int=30):[DispatchPropertyChoice!]!
   masterRoute(memberId:ID!):DispatchMasterRoute!
   findTeamTime(input:DispatchFindInput!):[DispatchGap!]!
 }
 extend type Mutation {
   moveScheduleItem(input:DispatchMoveInput!):DispatchItem!
   assignWorkers(input:DispatchAssignInput!):DispatchItem!
   assignCrew(input:DispatchAssignCrewInput!):DispatchItem!
   bulkChangeSchedule(input:DispatchBulkInput!):[DispatchItem!]!
   createCalendarItem(input:DispatchCreateInput!):DispatchItem!
   saveDispatchCrew(input:DispatchCrewInput!):DispatchCrew!
   moveCrewMember(input:DispatchMembershipInput!):DispatchResources!
   pinRouteEndpoint(input:DispatchPinInput!):DispatchRoute!
   setRouteDepot(input:DispatchDepotInput!):Boolean!
   optimizeAnytimeRoutes(input:DispatchOptimizeInput!):[DispatchRoute!]!
   reorderBacklog(input:DispatchRankInput!):DispatchItem!
   saveMasterRoute(input:DispatchMasterInput!):DispatchMasterRoute!
   replanRemainingStops(input:DispatchReplanInput!):DispatchRoute!
   setDispatchHours(input:DispatchHoursInput!):Boolean!
 }`;
async function tx<T>(
  ctx: ApiContext,
  write: boolean,
  work: (db: PoolClient, p: TrustedPolicyContext) => Promise<T> | T
) {
  try {
    return await withStaffContext(ctx, write, async (db, p) => work(db, p));
  } catch (e) {
    if (e instanceof d.DispatchError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    if (['23P01', '23505', '40001', '40P01'].includes((e as { code?: string }).code ?? ''))
      throw new GraphQLError(
        'The schedule changed or the proposed assignment conflicts. Refresh and try again.',
        { extensions: { code: 'CONFLICT' } }
      );
    throw e;
  }
}
function command<I, T>(fn: (db: PoolClient, p: TrustedPolicyContext, i: I) => Promise<T>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) => tx(ctx, true, (db, p) => fn(db, p, input));
}
function change(feature: 'OPS038' | 'OPS043' | 'OPS050') {
  return command(
    async (db, p, input: d.Change & { commandId: string }) =>
      (await d.changeSchedule(db, p, feature, { commandId: input.commandId, changes: [input] }))[0]
  );
}
export const dispatchResolvers = {
  DispatchResources: {
    routeDepot: (_:unknown,_a:unknown,ctx:ApiContext) => tx(ctx,false,(db,p) =>
      d.dispatchAccess(p).optimize ? d.routeDepot(db,p) : null),
  },
  Query: {
    schedule: (_: unknown, args: d.ScheduleRange, ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.schedule(db, p, args)),
    scheduleMap: (_: unknown, args: d.ScheduleRange, ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.scheduleMap(db, p, args)),
    unscheduledBacklog: (_: unknown, { limit }: { limit: number }, ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.unscheduledBacklog(db, p, limit)),
    dispatchResources: (_: unknown, _a: unknown, ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.dispatchResources(db, p)),
    dispatchAccess: (_: unknown, _a: unknown, ctx: ApiContext) =>
      tx(ctx, false, (_db, p) => d.dispatchAccess(p)),
    dispatchRoutes: (_: unknown, args: Parameters<typeof d.dispatchRoutes>[2], ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.dispatchRoutes(db, p, args)),
    backlogPage: (_: unknown, { input }: { input: d.BacklogInput }, ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.backlogPage(db, p, input)),
    masterRouteProperties: (_: unknown, args: { search: string; limit: number }, ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.masterRouteProperties(db, p, args.search, args.limit)),
    masterRoute: (_: unknown, { memberId }: { memberId: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.masterRoute(db, p, memberId)),
    findTeamTime: (_: unknown, { input }: { input: d.FindInput }, ctx: ApiContext) =>
      tx(ctx, false, (db, p) => d.findTeamTime(db, p, input)),
  },
  Mutation: {
    moveScheduleItem: change('OPS038'),
    assignWorkers: change('OPS043'),
    assignCrew: change('OPS050'),
    bulkChangeSchedule: (
      _: unknown,
      { input }: { input: { commandId: string; changes: d.Change[] } },
      ctx: ApiContext,
    ) => {
      if (input.changes.length > 1) ctx.extendCommandTimeout?.();
      return tx(ctx, true, (db, p) => d.changeSchedule(db, p, 'OPS042', input));
    },
    createCalendarItem: command(d.createCalendarItem),
    saveDispatchCrew: command(d.saveDispatchCrew),
    moveCrewMember: command(d.moveCrewMember),
    reorderBacklog: command(d.reorderBacklog),
    saveMasterRoute: command(d.saveMasterRoute),
    replanRemainingStops: command(d.replanRemainingStops),
    pinRouteEndpoint: command(d.pinRouteEndpoint),
    setRouteDepot: command(d.setRouteDepot),
    optimizeAnytimeRoutes: command(d.optimizeAnytimeRoutes),
    setDispatchHours: command(d.setDispatchHours),
  },
};
