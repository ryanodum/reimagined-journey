import type {ApiContext} from './staff-context.ts';
import {withStaffContext} from './staff-context.ts';
import {activityFeed,activityPreferences,setActivityPreference} from '../../../packages/domains/src/team-activity.ts';
import {DeveloperError} from '../../../packages/domains/src/developer-oauth.ts';
import {GraphQLError} from 'graphql';
export const teamActivitySchema=`
 type ChangeValue {field:String!,from:String,to:String}
 type TeamActivity {id:ID!,eventType:String!,objectType:String!,objectId:ID!,label:String!,actor:String!,at:String!,changes:[ChangeValue!]!}
 type FeedPreference {type:String!,visible:Boolean!}
 extend type Query {activityFeed(type:String):[TeamActivity!]!,recordHistory(type:String!,id:ID!,after:ID):[TeamActivity!]!,activityPreferences:[FeedPreference!]!,exportActivity(type:String):String!}
 extend type Mutation {setActivityPreference(type:String!,visible:Boolean!):FeedPreference!}
`;
const mapped=(e:unknown):never=>{if(e instanceof DeveloperError)throw new GraphQLError(e.message,{extensions:{code:e.code.toUpperCase()}});throw e;};
const csv=(s:string)=>'"'+(/^[=+@-]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
export const teamActivityResolvers={
 Query:{
  activityFeed:(_:unknown,i:{type?:string},c:ApiContext)=>withStaffContext(c,false,(db,p)=>activityFeed(db,p,i)).catch(mapped),
  recordHistory:(_:unknown,i:{type:string;id:string;after?:string},c:ApiContext)=>withStaffContext(c,false,(db,p)=>activityFeed(db,p,{type:i.type,recordId:i.id,after:i.after})).catch(mapped),
  activityPreferences:(_:unknown,_i:unknown,c:ApiContext)=>withStaffContext(c,false,activityPreferences).catch(mapped),
  exportActivity:(_:unknown,i:{type?:string},c:ApiContext)=>withStaffContext(c,false,async(db,p)=>{
    const rows=await activityFeed(db,p,i);
    return [['Timestamp','Actor','Event','Object','ID','Label'],...rows.map(r=>[r.at,r.actor,r.eventType,r.objectType,r.objectId,r.label])].map(r=>r.map(csv).join(',')).join('\r\n')+'\r\n';}).catch(mapped)
 },
 Mutation:{setActivityPreference:(_:unknown,i:{type:string;visible:boolean},c:ApiContext)=>withStaffContext(c,true,(db,p)=>setActivityPreference(db,p,i.type,i.visible)).catch(mapped)}
};
