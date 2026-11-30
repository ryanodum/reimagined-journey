import {GraphQLError} from 'graphql';
import {authorize} from '../../../packages/policy/src/index.ts';
import {getIntakeFormEditor,IntakeError,listIntakeForms} from '../../../packages/domains/src/intake.ts';
import {withStaffContext,type ApiContext} from './staff-context.ts';
export const formEditorSchema=`
  type BookingFormSummary { id:ID!,name:String!,slug:String!,bookingType:String!,version:Int!,token:String!,isDefault:Boolean! }
  extend type Query {
    intakeFormCatalog: [BookingFormSummary!]!
    intakeFormEditor(formId:ID!): Answers!
  }
`;
function read(ctx:ApiContext,input?:{formId:string}) {
  return withStaffContext(ctx,false,async(db,policy)=>{
    const d=authorize(policy,{featureId:'OPS124',surface:'api',operation:'read',
      target:{id:ctx.actor.tenantId,tenantId:ctx.actor.tenantId}});
    if(!d.allowed)throw new GraphQLError('Administrator access is required.',{extensions:{code:'FORBIDDEN'}});
    try{return input?await getIntakeFormEditor(db,ctx.actor,input):await listIntakeForms(db,ctx.actor);}
    catch(error){if(error instanceof IntakeError)throw new GraphQLError(error.message,{extensions:{code:error.code}});throw error;}
  });
}
export const formEditorResolvers={Query:{
 intakeFormCatalog:(_parent:unknown,_args:unknown,ctx:ApiContext)=>read(ctx),
 intakeFormEditor:(_parent:unknown,args:{formId:string},ctx:ApiContext)=>read(ctx,args)
}};
