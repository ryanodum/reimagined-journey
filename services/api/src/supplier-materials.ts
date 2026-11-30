import type { PoolClient } from 'pg';
import type { ApiContext } from './staff-context.ts';
import type { WorkContext } from '../../../packages/domains/src/workforce-access.ts';
import type { QuoteContext } from '../../../packages/domains/src/quotes-types.ts';
import * as supply from '../../../packages/domains/src/supplier-materials.ts';
export const materialSchema = `
input SupplyCatalogInput {provider:String!,search:String,quoteId:ID,jobId:ID}
input BuyingLocationInput {address:String!,latitude:Float!,longitude:Float!}
input AddMaterialInput {commandId:ID!,offerId:ID!,quoteId:ID!,revision:Int!,quantity:String!,unitPriceMinor:String!}
input ReserveMaterialsInput {commandId:ID!,jobId:ID!,offerId:ID!,quantity:String!}
input CloseReservationInput {commandId:ID!,jobId:ID!,reservationId:ID!,action:String!}
input StockOrderLineInput {offerId:ID!,quantity:String!}
input StockOrderInput {commandId:ID!,jobId:ID,lines:[StockOrderLineInput!]!}
input IssueStockOrderInput {commandId:ID!,orderId:ID!}
input ReceiveStockInput {commandId:ID!,orderId:ID!,lineId:ID!,quantity:String!}
extend type Query {homeDepotProducts(search:String,quoteId:ID):Answers! plyProducts(search:String,quoteId:ID,jobId:ID):Answers! jobMaterialReservations(jobId:ID!):Answers! inventoryPurchaseOrders:Answers!}
extend type Mutation {setBuyingLocation(input:BuyingLocationInput!):Answers! refreshSupplierCatalog(input:SupplyCatalogInput!):Answers! addHomeDepotMaterial(input:AddMaterialInput!):Answers! addPlyMaterial(input:AddMaterialInput!):Answers! reservePlyMaterials(input:ReserveMaterialsInput!):Answers! closePlyReservation(input:CloseReservationInput!):Answers! createStockOrder(input:StockOrderInput!):Answers! issueStockOrder(input:IssueStockOrderInput!):Answers! receiveStockOrder(input:ReceiveStockInput!):Answers!}
`;
type Wrapper = <T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, c: WorkContext) => Promise<T>,
) => Promise<T>;
export function materialResolvers(staff: Wrapper) {
  const write =
    <I, R>(fun: (db: PoolClient, c: QuoteContext, i: I) => Promise<R>) =>
    (_: unknown, a: { input: I }, ctx: ApiContext) =>
      staff(ctx, true, (db, c) => fun(db, { actor: ctx.actor, policy: c.policy }, a.input));
  const search =
    (provider: string) =>
    (_: unknown, a: { search?: string; quoteId?: string; jobId?: string }, ctx: ApiContext) =>
      staff(ctx, false, (db, c) =>
        supply.materials(db, { actor: ctx.actor, policy: c.policy }, { provider, ...a }),
      );
  const add = (provider: string) =>
    write((db, c, i: Omit<Parameters<typeof supply.addMaterial>[2], 'provider'>) =>
      supply.addMaterial(db, c, { provider, ...i }),
    );
  return {
    Query: {
      homeDepotProducts: search('home_depot'),
      plyProducts: search('ply'),
      jobMaterialReservations: (_: unknown, { jobId }: { jobId: string }, ctx: ApiContext) =>
        staff(ctx, false, (db, c) => supply.jobMaterials(db, { actor: ctx.actor, policy: c.policy }, jobId)),
      inventoryPurchaseOrders: (_: unknown, _a: unknown, ctx: ApiContext) =>
        staff(ctx, false, (db, c) => supply.materialOrders(db, { actor: ctx.actor, policy: c.policy })),
    },
    Mutation: {
      setBuyingLocation: write(supply.setBuyingLocation),
      refreshSupplierCatalog: write(supply.refreshMaterials),
      addHomeDepotMaterial: add('home_depot'),
      addPlyMaterial: add('ply'),
      reservePlyMaterials: write(supply.reserveStock),
      closePlyReservation: write(supply.closeReservation),
      createStockOrder: write(supply.orderStock),
      issueStockOrder: write(supply.issueOrder),
      receiveStockOrder: write(supply.receiveOrder),
    },
  };
}
