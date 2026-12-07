import * as inventory from '../../../packages/domains/src/inventory.ts';
import { staffOperation } from './change-orders.ts';
export const inventorySchema = `
 type InventoryChoice {id:ID!,name:String!}
 type InventoryChoices {items:[InventoryChoice!]!,categories:[InventoryChoice!]!,members:[InventoryChoice!]!}
 type InventoryVendor {id:ID!,name:String!,code:String,contactName:String,email:String,phone:String,accountNumber:String,paymentTerms:String,notes:String,active:Boolean!}
 type InventoryLocation {id:ID!,name:String!,kind:String!,memberId:ID,address:String,active:Boolean!}
 type InventoryLevel {sku:String,id:ID!,locationId:ID!,locationName:String!,catalogItemId:ID!,itemName:String!,quantityOnHand:String!,quantityAllocated:String!,reorderPoint:String!,reorderQuantity:String!}
 type InventoryMovement {id:ID!,locationId:ID!,catalogItemId:ID!,kind:String!,quantityDelta:String!,notes:String,unitCostMinor:String,counterpartyLocationId:ID,jobId:ID,visitId:ID,purchaseOrderId:ID,createdAt:String!}
 type InventoryAlert {id:ID!,locationId:ID!,locationName:String!,catalogItemId:ID!,itemName:String!,quantityOnHand:String!,reorderPoint:String!,status:String!}
 type InternalPurchaseOrder {sentAt:String,deliveryRef:ID,id:ID!,number:String!,status:String!,vendorId:ID!,vendorName:String!,destinationLocationId:ID!,locationName:String!,jobId:ID,notes:String,expectedOn:String,lines:[InternalOrderLine!]!}
 type InternalOrderLine {id:ID!,catalogItemId:ID!,name:String!,quantity:String!,receivedQuantity:String!,unitCostMinor:String!}
 input InventoryFilter {locationId:ID,lowStockOnly:Boolean}
 input InventoryVendorInput {commandId:ID!,id:ID,name:String!,code:String,contactName:String,email:String,phone:String,accountNumber:String,paymentTerms:String,notes:String}
 input InventoryRecordAction {commandId:ID!,id:ID!}
 input InventoryLocationInput {commandId:ID!,id:ID,name:String!,kind:String!,memberId:ID,address:String,active:Boolean}
 input InventoryLevelInput {commandId:ID!,locationId:ID!,catalogItemId:ID!,initialQuantity:String,reorderPoint:String!,reorderQuantity:String!}
 input StockAdjustmentInput {commandId:ID!,locationId:ID!,catalogItemId:ID!,quantity:String!,notes:String}
 input StockTransferInput {commandId:ID!,locationId:ID!,destinationLocationId:ID!,catalogItemId:ID!,quantity:String!,notes:String}
 input JobMaterialInput {commandId:ID!,locationId:ID!,catalogItemId:ID!,quantity:String!,jobId:ID!,visitId:ID,billToJob:Boolean,notes:String}
 input InternalOrderInput {commandId:ID!,vendorId:ID!,destinationLocationId:ID!,jobId:ID,expectedOn:String,notes:String,lines:[InternalOrderLineInput!]!}
 input InternalOrderLineInput {catalogItemId:ID!,quantity:String!,unitCostMinor:String!}
 input InternalOrderAction {commandId:ID!,orderId:ID!}
 input InternalReceiptInput {commandId:ID!,orderId:ID!,lines:[StockReceiptLineInput!]!}
 input StockReceiptLineInput {lineId:ID!,quantity:String!}
 extend type Query {
   inventoryChoices:InventoryChoices!
   listVendors:[InventoryVendor!]!
   listInventoryLocations:[InventoryLocation!]!
   listStockLevels(input:InventoryFilter):[InventoryLevel!]!
   listInventoryMovements(input:InventoryFilter):[InventoryMovement!]!
   listInventoryAlerts(input:InventoryFilter):[InventoryAlert!]!
   listInternalPurchaseOrders:[InternalPurchaseOrder!]!
 }
 extend type Mutation {
   saveVendor(input:InventoryVendorInput!):WaveRecord!
   archiveVendor(input:InventoryRecordAction!):WaveRecord!
   saveInventoryLocation(input:InventoryLocationInput!):WaveRecord!
   configureStockLevel(input:InventoryLevelInput!):WaveRecord!
   adjustStock(input:StockAdjustmentInput!):WaveRecord!
   transferStock(input:StockTransferInput!):WaveRecord!
   allocateJobMaterial(input:JobMaterialInput!):WaveRecord!
   releaseJobMaterial(input:JobMaterialInput!):WaveRecord!
   deductJobMaterial(input:JobMaterialInput!):WaveRecord!
   acknowledgeInventoryAlert(input:InventoryRecordAction!):WaveRecord!
   createInternalPurchaseOrder(input:InternalOrderInput!):WaveRecord!
   sendInternalPurchaseOrder(input:InternalOrderAction!):WaveRecord!
   cancelInternalPurchaseOrder(input:InternalOrderAction!):WaveRecord!
   receiveInternalPurchaseOrder(input:InternalReceiptInput!):WaveRecord!
 }`;
export const inventoryResolvers = {
  Query: {
    inventoryChoices: staffOperation(false, inventory.inventoryChoices),
    listVendors: staffOperation(false, inventory.listVendors),
    listInventoryLocations: staffOperation(false, inventory.listInventoryLocations),
    listStockLevels: staffOperation(false, inventory.listStockLevels),
    listInventoryMovements: staffOperation(false, inventory.listInventoryMovements),
    listInventoryAlerts: staffOperation(false, inventory.listInventoryAlerts),
    listInternalPurchaseOrders: staffOperation(false, inventory.listInternalPurchaseOrders),
  },
  Mutation: {
    saveVendor: staffOperation(true, inventory.saveVendor),
    archiveVendor: staffOperation(true, inventory.archiveVendor),
    saveInventoryLocation: staffOperation(true, inventory.saveInventoryLocation),
    configureStockLevel: staffOperation(true, inventory.configureStockLevel),
    adjustStock: staffOperation(true, inventory.adjustStock),
    transferStock: staffOperation(true, inventory.transferStock),
    allocateJobMaterial: staffOperation(true, inventory.allocateJobMaterial),
    releaseJobMaterial: staffOperation(true, inventory.releaseJobMaterial),
    deductJobMaterial: staffOperation(true, inventory.deductJobMaterial),
    acknowledgeInventoryAlert: staffOperation(true, inventory.acknowledgeInventoryAlert),
    createInternalPurchaseOrder: staffOperation(true, inventory.createInternalPurchaseOrder),
    sendInternalPurchaseOrder: staffOperation(true, inventory.sendInternalPurchaseOrder),
    cancelInternalPurchaseOrder: staffOperation(true, inventory.cancelInternalPurchaseOrder),
    receiveInternalPurchaseOrder: staffOperation(true, inventory.receiveInternalPurchaseOrder),
  },
};
