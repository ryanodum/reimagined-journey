import type {Pool,PoolClient} from 'pg';
import {GraphQLError} from 'graphql';
import type {FastifyInstance} from 'fastify';
import {withStaffContext,type ApiContext} from './staff-context.ts';
import {CrmError} from '../../../packages/domains/src/crm.ts';
import {uuid,type FieldRecordContext} from '../../../packages/domains/src/field-records-access.ts';
import {currentBrand,saveMarketingBrand,previewBrand,type ContentChannel} from '../../../packages/domains/src/marketing-brand.ts';
import {startSocialConsent,finishSocialConsent,disconnectSocial,socialAccounts,socialPosts,publishingPhotos,generateSocialPosts,saveSocialPost,scheduleSocial} from '../../../packages/domains/src/marketing-social.ts';
import {focusLines,focusServices,saveFocus,generateQuarter,changeActivity,activities} from '../../../packages/domains/src/marketing-calendar.ts';
import {suggestShowcases,createShowcase,showcases,decideShowcase,publicShowcase,withdrawShowcase} from '../../../packages/domains/src/marketing-showcases.ts';
import {merchantProfiles,merchantForms,saveMerchantDetails,linkMerchantForm,reviewsInbox,syncMerchantReviews,merchantReviewResponse,compareMerchant,merchantBenchmarks,benchmarkInsight} from '../../../packages/domains/src/marketing-merchant.ts';
import {retentionGuard} from '../../../packages/domains/src/retention-core.ts';
import {socialHash,type SocialDriver} from '../../../packages/connectors/src/social-publishing.ts';
export const marketingSchema=`
 type ShowcaseSuggestion{id:ID!,title:String!,reason:String!,photos:[PublishingPhoto!]!}
 type MarketingShowcase{id:ID!,revision:Int!,title:String!,summary:String!,status:String!,jobId:ID,reviewId:ID,authorId:ID!,author:String!,websitePath:String,campaignId:ID}
 input ShowcaseDraftInput{commandId:ID!,jobId:ID,reviewId:ID,title:String!,summary:String,photos:[SocialDraftPhoto!]!}
 input ShowcaseApprovalInput{commandId:ID!,id:ID!,expectedRevision:Int!,approve:Boolean!,title:String!,summary:String!,website:Boolean!,email:Boolean!,accountIds:[ID!]!,dueAt:String,confirmRights:Boolean!}
 input ShowcaseWithdrawInput{commandId:ID!,id:ID!,expectedRevision:Int!}
 extend type Query{showcaseSuggestions(offset:Int):[ShowcaseSuggestion!]!,marketingShowcases(status:String,channel:String,authorId:ID,offset:Int):[MarketingShowcase!]!}
 extend type Mutation{createMarketingShowcase(input:ShowcaseDraftInput!):RetentionChange!,decideMarketingShowcase(input:ShowcaseApprovalInput!):RetentionChange!,withdrawMarketingShowcase(input:ShowcaseWithdrawInput!):RetentionChange!}
 type MerchantListing{id:ID!,name:String!,description:String,categories:[String!]!,services:[String!]!,revision:Int!,state:String!,bookingFormId:ID}
 type MerchantReview{id:ID!,author:String!,rating:Int!,body:String!,draft:String,reply:String}
 type MerchantBenchmark{id:ID!,name:String!,placeId:String!,rating:Float!,reviews:Int!}
 input MerchantDetailsInput{commandId:ID!,profileId:ID!,expectedRevision:Int!,title:String!,description:String!,category:String!,services:[String!]!}
 input MerchantBookingInput{commandId:ID!,profileId:ID!,formId:ID!}
 input MerchantSyncInput{commandId:ID!,profileId:ID!}
 input MerchantResponseInput{commandId:ID!,reviewId:ID!,body:String,tone:String,publish:Boolean!}
 input MerchantCompareInput{commandId:ID!,profileId:ID!,placeId:String!}
 extend type Query{marketingAvailable:Boolean!,merchantProfiles:[MerchantListing!]!,merchantForms:[MarketingServiceOption!]!,merchantReviews(profileId:ID!):[MerchantReview!]!,merchantBenchmarks(profileId:ID!):[MerchantBenchmark!]!,merchantInsights(profileId:ID!):String!}
 extend type Mutation{startMerchantConsent:PublishingConsent!,saveMerchantDetails(input:MerchantDetailsInput!):RetentionChange!,linkMerchantForm(input:MerchantBookingInput!):RetentionChange!,syncMerchantReviews(input:MerchantSyncInput!):RetentionChange!,respondMerchantReview(input:MerchantResponseInput!):RetentionChange!,compareMerchant(input:MerchantCompareInput!):RetentionChange!}
 type MarketingBrand{id:ID,revision:Int!,primary:String!,accent:String!,logoId:ID,voice:String!,instructions:String!,emojiChannels:[String!]!}
 type MarketingVoice{voice:String!,body:String!}
 input MarketingBrandInput{commandId:ID!,expectedRevision:Int!,primary:String!,accent:String!,voice:String!,instructions:String!,emojiChannels:[String!]!,refreshDrafts:Boolean!,logoBase64:String,removeLogo:Boolean}
 type PublishingConsent{url:String!}
 input SocialConsentInput{state:String!,code:String,simulate:Boolean}
 type PublishingPhoto{assetId:ID!,originKey:String!,name:String!}
 type PublishingAccount{id:ID!,name:String!,channel:String!}
 input SocialDraftPhoto{assetId:ID!,originKey:String!}
 input SocialDraftInput{commandId:ID!,id:ID,expectedRevision:Int!,accountId:ID!,body:String!,photos:[SocialDraftPhoto!]!,approvePhotoUsage:Boolean!}
 input SocialGenerateInput{commandId:ID!,accountIds:[ID!]!,prompt:String!,email:Boolean!}
 input ScheduleSocialInput{commandId:ID!,id:ID!,expectedRevision:Int!,scheduledAt:String,cancel:Boolean!}
 type PublishingPost{id:ID!,accountId:ID!,name:String!,channel:String!,body:String!,revision:Int!,status:String!,scheduledAt:String,providerRef:String,reason:String,generationPrompt:String}
 type MarketingLine{id:ID!,name:String!,revision:Int!,emailFrequency:String!,socialFrequency:String!,priorityIds:[ID!]!,services:[String!]!}
 type MarketingServiceOption{id:ID!,name:String!}
 input MarketingFocusInput{commandId:ID!,id:ID,expectedRevision:Int!,name:String!,emailFrequency:String!,socialFrequency:String!,priorityIds:[ID!]!}
 input MarketingQuarterInput{commandId:ID!,lineId:ID!,quarter:String!,idea:String}
 type MarketingActivity{id:ID!,planId:ID!,lineId:ID!,line:String!,channel:String!,body:String!,revision:Int!,status:String!,dueAt:String!,postId:ID,campaignId:ID}
 input MarketingActivityInput{commandId:ID!,id:ID!,expectedRevision:Int!,action:String!,body:String,dueAt:String,accountId:ID,photos:[SocialDraftPhoto!],approvePhotoUsage:Boolean}
 extend type Query{marketingBrand:MarketingBrand!,marketingVoices(channel:String!,idea:String!):[MarketingVoice!]!,publishingAccounts:[PublishingAccount!]!,publishingPhotos(id:ID!):[PublishingPhoto!]!,publishingPosts(state:String,search:String,limit:Int,offset:Int):[PublishingPost!]!,marketingLines:[MarketingLine!]!,marketingServices:[MarketingServiceOption!]!,marketingCalendar(quarter:String!):[MarketingActivity!]!}
 extend type Mutation{saveMarketingBrand(input:MarketingBrandInput!):RetentionChange!,startSocialConsent(driver:String!):PublishingConsent!,finishSocialConsent(input:SocialConsentInput!):RetentionChange!,disconnectSocial(id:ID!):RetentionChange!,generateSocialPosts(input:SocialGenerateInput!):RetentionChange!,saveSocialPost(input:SocialDraftInput!):RetentionChange!,scheduleSocialPost(input:ScheduleSocialInput!):RetentionChange!,saveMarketingLine(input:MarketingFocusInput!):RetentionChange!,generateMarketingCalendar(input:MarketingQuarterInput!):RetentionChange!,changeMarketingActivity(input:MarketingActivityInput!):RetentionChange!}
`;
async function tx<R>(ctx:ApiContext,write:boolean,f:(db:PoolClient,c:FieldRecordContext)=>Promise<R>){try{return await withStaffContext(ctx,write,(db,p)=>f(db,{actor:ctx.actor,policy:{...p,transaction:db}}));}catch(e){if(e instanceof CrmError)throw new GraphQLError(e.message,{extensions:{code:e.code}});throw e;}}
function cmd<I,R>(f:(db:PoolClient,c:FieldRecordContext,i:I)=>Promise<R>){return (_:unknown,{input}:{input:I},ctx:ApiContext)=>tx(ctx,true,(db,c)=>f(db,c,input));}
function listing<R>(f:(db:PoolClient,c:FieldRecordContext)=>Promise<R>){return (_:unknown,_i:unknown,ctx:ApiContext)=>tx(ctx,false,f);}
export const marketingResolvers={
 Query:{showcaseSuggestions:(_:unknown,i:{offset?:number},ctx:ApiContext)=>tx(ctx,false,(db,c)=>suggestShowcases(db,c,i.offset)),marketingShowcases:(_:unknown,i:Parameters<typeof showcases>[2],ctx:ApiContext)=>tx(ctx,false,(db,c)=>showcases(db,c,i)),marketingAvailable:listing(async(_db,c)=>{try{retentionGuard(c,'AP-050','read');return true;}catch(e){if(e instanceof CrmError&&e.code==='FORBIDDEN')return false;throw e;}}),merchantProfiles:listing(merchantProfiles),merchantForms:listing(merchantForms),merchantReviews:(_:unknown,i:{profileId:string},ctx:ApiContext)=>tx(ctx,false,(db,c)=>reviewsInbox(db,c,i.profileId)),merchantBenchmarks:(_:unknown,i:{profileId:string},ctx:ApiContext)=>tx(ctx,false,(db,c)=>merchantBenchmarks(db,c,i.profileId)),merchantInsights:(_:unknown,i:{profileId:string},ctx:ApiContext)=>tx(ctx,false,(db,c)=>benchmarkInsight(db,c,i.profileId)),marketingBrand:listing(async(db,c)=>{retentionGuard(c,'AP-047','read');return currentBrand(db,c.actor.tenantId);}),marketingVoices:(_:unknown,i:{channel:ContentChannel;idea:string},ctx:ApiContext)=>tx(ctx,false,(db,c)=>previewBrand(db,c,i.channel,i.idea)),publishingAccounts:listing(socialAccounts),publishingPhotos:(_:unknown,i:{id:string},ctx:ApiContext)=>tx(ctx,false,(db,c)=>publishingPhotos(db,c,i.id)),publishingPosts:(_:unknown,i:Parameters<typeof socialPosts>[2],ctx:ApiContext)=>tx(ctx,false,(db,c)=>socialPosts(db,c,i)),marketingLines:listing(focusLines),marketingServices:listing(focusServices),marketingCalendar:(_:unknown,i:{quarter:string},ctx:ApiContext)=>tx(ctx,false,(db,c)=>activities(db,c,i.quarter))},
 Mutation:{createMarketingShowcase:cmd(createShowcase),decideMarketingShowcase:cmd(decideShowcase),withdrawMarketingShowcase:cmd(withdrawShowcase),startMerchantConsent:(_:unknown,_i:unknown,ctx:ApiContext)=>tx(ctx,true,(db,c)=>startSocialConsent(db,c,'google','AP-050')),saveMerchantDetails:cmd(saveMerchantDetails),linkMerchantForm:cmd(linkMerchantForm),syncMerchantReviews:cmd(syncMerchantReviews),respondMerchantReview:cmd(merchantReviewResponse),compareMerchant:cmd(compareMerchant),saveMarketingBrand:cmd(saveMarketingBrand),startSocialConsent:(_:unknown,i:{driver:SocialDriver},ctx:ApiContext)=>tx(ctx,true,(db,c)=>startSocialConsent(db,c,i.driver)),finishSocialConsent:cmd(finishSocialConsent),disconnectSocial:(_:unknown,i:{id:string},ctx:ApiContext)=>tx(ctx,true,(db,c)=>disconnectSocial(db,c,i.id)),generateSocialPosts:cmd(generateSocialPosts),saveSocialPost:cmd(saveSocialPost),scheduleSocialPost:cmd(scheduleSocial),saveMarketingLine:cmd(saveFocus),generateMarketingCalendar:cmd(generateQuarter),changeMarketingActivity:cmd(changeActivity)}
};
export function registerMarketingRoutes(app:FastifyInstance,pool:Pool){
 app.get<{Params:{tenant:string;slug:string;photo?:string}}>('/v1/public/showcases/:tenant/:slug/:photo?',async(req,reply)=>{
  const {tenant,slug,photo}=req.params;
  if(![tenant,slug,...(photo?[photo]:[])].every(x=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(x)))return reply.code(404).send();const db=await pool.connect();try{await db.query('BEGIN READ ONLY');await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[tenant]);const result=await publicShowcase(db,tenant,slug,photo);await db.query('COMMIT');reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff');return !result?reply.code(404).send():Buffer.isBuffer(result)?reply.type('image/jpeg').send(result):reply.send(result);}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
 });
 app.get<{Params:{tenant:string;token:string}}>('/r/social-media/:tenant/:token',async(req,reply)=>{
  if(!/^[\da-f-]{36}$/i.test(req.params.tenant)||!/^[-_A-Za-z\d]{43}$/.test(req.params.token))return reply.code(404).send();
  const t=uuid(req.params.tenant),db=await pool.connect();try{await db.query('BEGIN READ ONLY');await db.query("SELECT set_config('fsm.tenant_id',$1,true)",[t]);
   const img=(await db.query<{'web_jpeg':Buffer}>("SELECT f.web_jpeg FROM social_public_photos f JOIN social_posts p ON(p.tenant_id,p.id)=(f.tenant_id,f.post_id) JOIN social_accounts a ON(a.tenant_id,a.id)=(p.tenant_id,p.account_id) WHERE f.tenant_id=$1 AND f.token_digest=$2 AND f.expires_at>statement_timestamp() AND p.status IN('sending','sent') AND a.revoked_at IS NULL",[t,socialHash(req.params.token)])).rows[0];await db.query('COMMIT');
   return img?reply.type('image/jpeg').header('X-Content-Type-Options','nosniff').header('Cache-Control','private, no-store').send(img.web_jpeg):reply.code(404).send();
  }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
 });
}
