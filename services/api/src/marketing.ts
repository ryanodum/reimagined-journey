import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import type { Pool, PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import type { FastifyInstance } from 'fastify';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { uuid, type FieldRecordContext } from '../../../packages/domains/src/field-records-access.ts';
import {
  currentBrand,
  saveMarketingBrand,
  previewBrand,
  type ContentChannel
} from '../../../packages/domains/src/marketing-brand.ts';
import {
  startSocialConsent,
  finishSocialConsent,
  disconnectSocial,
  socialAccounts,
  socialPosts,
  publishingPhotos,
  generateSocialPosts,
  saveSocialPost,
  scheduleSocial
} from '../../../packages/domains/src/marketing-social.ts';
import {
  focusLines,
  focusServices,
  saveFocus,
  generateQuarter,
  changeActivity,
  addActivity,
  activities
} from '../../../packages/domains/src/marketing-calendar.ts';
import {
  marketingPerformance,
  recordSiteVisit,
  linkSiteReceipt
} from '../../../packages/domains/src/marketing-performance.ts';
import {
  suggestShowcases,
  createShowcase,
  showcases,
  decideShowcase,
  publicShowcase,
  withdrawShowcase
} from '../../../packages/domains/src/marketing-showcases.ts';
import {
  merchantProfiles,
  merchantForms,
  saveMerchantDetails,
  linkMerchantForm,
  reviewsInbox,
  syncMerchantReviews,
  merchantReviewResponse,
  compareMerchant,
  merchantBenchmarks,
  benchmarkInsight
} from '../../../packages/domains/src/marketing-merchant.ts';
import {
  configureCampaignCopy,
  copyCampaign,
  generateCampaign,
  rewriteCampaign,
  campaignPicture
} from '../../../packages/domains/src/marketing-campaign-content.ts';
import { configureTrigger } from '../../../packages/domains/src/marketing-campaign-trigger.ts';
import {
  senders,
  verifySender,
  previewEmail,
  confirmSender
} from '../../../packages/domains/src/marketing-sender.ts';
import {
  createMerchantProfile,
  confirmLocalListing,
  profilePhotoOptions,
  decideProfilePhoto,
  readMerchantPhoto
} from '../../../packages/domains/src/marketing-profile-publishing.ts';
import { clientFileDetails } from '../../../packages/domains/src/media-library.ts';
import { serviceMember, retentionGuard } from '../../../packages/domains/src/retention-core.ts';
import { socialHash, type SocialDriver } from '../../../packages/connectors/src/social-publishing.ts';
export const marketingSchema = `
 type CampaignSender{id:ID!,email:String!,name:String!,verified:Boolean!}
 input CampaignPresentationInput{commandId:ID!,id:ID!,expectedRevision:Int!,format:String!,ctaLabel:String,ctaUrl:String,photos:[SocialDraftPhoto!]!,confirmRights:Boolean!,referral:Boolean!}
 input CampaignCopyInput{commandId:ID!,id:ID!,name:String!,template:Boolean!}
 input CampaignRewriteInput{commandId:ID!,id:ID!,expectedRevision:Int!,tone:String!,length:String!}
 input CampaignGenerationInput{commandId:ID!,name:String!,prompt:String!,tone:String!,length:String!,ctaUrl:String}
 input CampaignTriggerInput{commandId:ID!,id:ID!,expectedRevision:Int!,kind:String!,delayDays:Int!,enabled:Boolean!}
 input CampaignSenderInput{commandId:ID!,email:String!,name:String!}
 input CampaignPreviewInput{commandId:ID!,campaignId:ID!,senderId:ID!}
 type CampaignPresentation{id:ID!,format:String!,kind:String!,ctaLabel:String,ctaUrl:String,photos:[PublishingPhoto!]!,senderId:ID,triggerKind:String,delayDays:Int}
 extend type Query{campaignSenders:[CampaignSender!]!,campaignPresentation(id:ID!):CampaignPresentation!}
 extend type Mutation{configureCampaignCopy(input:CampaignPresentationInput!):RetentionChange!,duplicateCampaign(input:CampaignCopyInput!):RetentionChange!,generateCampaign(input:CampaignGenerationInput!):RetentionChange!,rewriteCampaign(input:CampaignRewriteInput!):RetentionChange!,configureCampaignTrigger(input:CampaignTriggerInput!):RetentionChange!,verifyCampaignSender(input:CampaignSenderInput!):RetentionChange!,previewCampaignEmail(input:CampaignPreviewInput!):RetentionChange!}
 type PerformanceAction{tab:String!,label:String!}
 type PerformanceSource{name:String!,leads30:Int!,firstJobRevenue90:String}
 type MarketingPerformance{start:String!,end:String!,visits90:Int,visitors90:Int,requests90:Int,connectedProfiles:Int!,liveSites:Int,campaignReceipts:Int,actions:[PerformanceAction!]!,bySource:[PerformanceSource!]!}
 extend type Query{marketingPerformance:MarketingPerformance!}
 type ShowcaseSuggestion{id:ID!,title:String!,reason:String!,photos:[PublishingPhoto!]!}
 type MarketingShowcase{id:ID!,revision:Int!,title:String!,summary:String!,status:String!,jobId:ID,reviewId:ID,authorId:ID!,author:String!,websitePath:String,campaignId:ID}
 input ShowcaseDraftInput{commandId:ID!,jobId:ID,reviewId:ID,title:String!,summary:String,photos:[SocialDraftPhoto!]!}
 input ShowcaseApprovalInput{commandId:ID!,id:ID!,expectedRevision:Int!,approve:Boolean!,title:String!,summary:String!,website:Boolean!,email:Boolean!,accountIds:[ID!]!,dueAt:String,confirmRights:Boolean!}
 input ShowcaseWithdrawInput{commandId:ID!,id:ID!,expectedRevision:Int!}
 extend type Query{showcaseSuggestions(offset:Int):[ShowcaseSuggestion!]!,marketingShowcases(status:String,channel:String,authorId:ID,offset:Int):[MarketingShowcase!]!}
 extend type Mutation{createMarketingShowcase(input:ShowcaseDraftInput!):RetentionChange!,decideMarketingShowcase(input:ShowcaseApprovalInput!):RetentionChange!,withdrawMarketingShowcase(input:ShowcaseWithdrawInput!):RetentionChange!}
 input NewMerchantInput{commandId:ID!,displayName:String!,category:String!,street:String!,city:String!,region:String!,postalCode:String!,country:String!,phone:String!}
 type MerchantPhoto{jobId:ID!,title:String!,assetId:ID!,originKey:String!,name:String!,reason:String!}
 input MerchantPhotoDecision{commandId:ID!,profileId:ID!,jobId:ID!,assetId:ID!,originKey:String!,approve:Boolean!,confirmRights:Boolean!}
 extend type Query{profilePhotoOptions(id:ID!):[MerchantPhoto!]!}
 extend type Mutation{createMerchantProfile(input:NewMerchantInput!):RetentionChange!,confirmLocalMerchant(id:ID!):RetentionChange!,decideProfilePhoto(input:MerchantPhotoDecision!):RetentionChange!}
 type MerchantListing{localPending:Boolean!,id:ID!,name:String!,description:String,categories:[String!]!,services:[String!]!,revision:Int!,state:String!,bookingFormId:ID}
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
 type MarketingActivity{id:ID!,showcaseId:ID,planId:ID!,lineId:ID!,line:String!,channel:String!,body:String!,revision:Int!,status:String!,dueAt:String!,postId:ID,campaignId:ID}
 input ManualMarketingActivity{commandId:ID!,lineId:ID!,quarter:String!,channel:String!,body:String,showcaseId:ID,dueAt:String!}
 input MarketingActivityInput{commandId:ID!,id:ID!,expectedRevision:Int!,action:String!,body:String,dueAt:String,accountId:ID,photos:[SocialDraftPhoto!],approvePhotoUsage:Boolean}
 extend type Query{marketingBrand:MarketingBrand!,marketingVoices(channel:String!,idea:String!):[MarketingVoice!]!,publishingAccounts:[PublishingAccount!]!,publishingPhotos(id:ID!):[PublishingPhoto!]!,publishingPosts(state:String,search:String,limit:Int,offset:Int):[PublishingPost!]!,marketingLines:[MarketingLine!]!,marketingServices:[MarketingServiceOption!]!,marketingCalendar(quarter:String!):[MarketingActivity!]!}
 extend type Mutation{saveMarketingBrand(input:MarketingBrandInput!):RetentionChange!,startSocialConsent(driver:String!):PublishingConsent!,finishSocialConsent(input:SocialConsentInput!):RetentionChange!,disconnectSocial(id:ID!):RetentionChange!,generateSocialPosts(input:SocialGenerateInput!):RetentionChange!,saveSocialPost(input:SocialDraftInput!):RetentionChange!,scheduleSocialPost(input:ScheduleSocialInput!):RetentionChange!,saveMarketingLine(input:MarketingFocusInput!):RetentionChange!,generateMarketingCalendar(input:MarketingQuarterInput!):RetentionChange!,addMarketingActivity(input:ManualMarketingActivity!):RetentionChange!,changeMarketingActivity(input:MarketingActivityInput!):RetentionChange!}
`;
async function tx<R>(
  ctx: ApiContext,
  write: boolean,
  f: (db: PoolClient, c: FieldRecordContext) => Promise<R>
) {
  try {
    return await withStaffContext(ctx, write, (db, p) =>
      f(db, { actor: ctx.actor, policy: { ...p, transaction: db } })
    );
  } catch (e) {
    if (e instanceof CrmError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
function cmd<I, R>(f: (db: PoolClient, c: FieldRecordContext, i: I) => Promise<R>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) => tx(ctx, true, (db, c) => f(db, c, input));
}
function listing<R>(f: (db: PoolClient, c: FieldRecordContext) => Promise<R>) {
  return (_: unknown, _i: unknown, ctx: ApiContext) => tx(ctx, false, f);
}
export const marketingResolvers = {
  Query: {
    campaignSenders: listing(senders),
    campaignPresentation: (_: unknown, i: { id: string }, ctx: ApiContext) =>
      tx(ctx, false, async (db, c) => {
        retentionGuard(c, 'AP-017', 'read');
        const t = c.actor.tenantId,
          id = uuid(i.id);
        const r = (
          await db.query(
            'SELECT id,format,kind,cta_label AS "ctaLabel",cta_url AS "ctaUrl",sender_id AS "senderId",trigger_kind AS "triggerKind",trigger_delay_days AS "delayDays" FROM campaign_drafts WHERE tenant_id=$1 AND id=$2',
            [t, id]
          )
        ).rows[0];
        if (!r) throw new CrmError('NOT_FOUND', 'Campaign unavailable.');
        const photos = (
          await db.query(
            'SELECT asset_id AS "assetId",origin_key AS "originKey" FROM campaign_pictures WHERE tenant_id=$1 AND campaign_id=$2 ORDER BY ordering',
            [t, id]
          )
        ).rows;
        const { clientFileDetails } = await import('../../../packages/domains/src/media-library.ts');
        const checked = [];
        for (const p of photos) {
          const accessible = await clientFileDetails(db, c, { assetId: p.assetId, originKey: p.originKey });
          checked.push({ ...p, name: accessible.name });
        }
        return { ...r, photos: checked };
      }),
    marketingPerformance: listing(marketingPerformance),
    showcaseSuggestions: (_: unknown, i: { offset?: number }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => suggestShowcases(db, c, i.offset)),
    marketingShowcases: (_: unknown, i: Parameters<typeof showcases>[2], ctx: ApiContext) =>
      tx(ctx, false, (db, c) => showcases(db, c, i)),
    marketingAvailable: listing(async (_db, c) => {
      try {
        retentionGuard(c, 'AP-050', 'read');
        return true;
      } catch (e) {
        if (e instanceof CrmError && e.code === 'FORBIDDEN') return false;
        throw e;
      }
    }),
    merchantProfiles: listing(merchantProfiles),
    merchantForms: listing(merchantForms),
    profilePhotoOptions: (_: unknown, i: { id: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => profilePhotoOptions(db, c, i.id)),
    merchantReviews: (_: unknown, i: { profileId: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => reviewsInbox(db, c, i.profileId)),
    merchantBenchmarks: (_: unknown, i: { profileId: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => merchantBenchmarks(db, c, i.profileId)),
    merchantInsights: (_: unknown, i: { profileId: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => benchmarkInsight(db, c, i.profileId)),
    marketingBrand: listing(async (db, c) => {
      retentionGuard(c, 'AP-047', 'read');
      return currentBrand(db, c.actor.tenantId);
    }),
    marketingVoices: (_: unknown, i: { channel: ContentChannel; idea: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => previewBrand(db, c, i.channel, i.idea)),
    publishingAccounts: listing(socialAccounts),
    publishingPhotos: (_: unknown, i: { id: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => publishingPhotos(db, c, i.id)),
    publishingPosts: (_: unknown, i: Parameters<typeof socialPosts>[2], ctx: ApiContext) =>
      tx(ctx, false, (db, c) => socialPosts(db, c, i)),
    marketingLines: listing(focusLines),
    marketingServices: listing(focusServices),
    marketingCalendar: (_: unknown, i: { quarter: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => activities(db, c, i.quarter))
  },
  Mutation: {
    configureCampaignCopy: cmd(configureCampaignCopy),
    duplicateCampaign: cmd(copyCampaign),
    generateCampaign: cmd(generateCampaign),
    rewriteCampaign: cmd(rewriteCampaign),
    configureCampaignTrigger: cmd(configureTrigger),
    verifyCampaignSender: cmd(verifySender),
    previewCampaignEmail: cmd(previewEmail),
    createMarketingShowcase: cmd(createShowcase),
    decideMarketingShowcase: cmd(decideShowcase),
    withdrawMarketingShowcase: cmd(withdrawShowcase),
    startMerchantConsent: (_: unknown, _i: unknown, ctx: ApiContext) =>
      tx(ctx, true, (db, c) => startSocialConsent(db, c, 'google', 'AP-050')),
    createMerchantProfile: cmd(createMerchantProfile),
    confirmLocalMerchant: (_: unknown, i: { id: string }, ctx: ApiContext) =>
      tx(ctx, true, (db, c) => confirmLocalListing(db, c, i.id)),
    decideProfilePhoto: cmd(decideProfilePhoto),
    saveMerchantDetails: cmd(saveMerchantDetails),
    linkMerchantForm: cmd(linkMerchantForm),
    syncMerchantReviews: cmd(syncMerchantReviews),
    respondMerchantReview: cmd(merchantReviewResponse),
    compareMerchant: cmd(compareMerchant),
    saveMarketingBrand: cmd(saveMarketingBrand),
    startSocialConsent: (_: unknown, i: { driver: SocialDriver }, ctx: ApiContext) =>
      tx(ctx, true, (db, c) => startSocialConsent(db, c, i.driver)),
    finishSocialConsent: cmd(finishSocialConsent),
    disconnectSocial: (_: unknown, i: { id: string }, ctx: ApiContext) =>
      tx(ctx, true, (db, c) => disconnectSocial(db, c, i.id)),
    generateSocialPosts: cmd(generateSocialPosts),
    saveSocialPost: cmd(saveSocialPost),
    scheduleSocialPost: cmd(scheduleSocial),
    saveMarketingLine: cmd(saveFocus),
    generateMarketingCalendar: cmd(generateQuarter),
    addMarketingActivity: cmd(addActivity),
    changeMarketingActivity: cmd(changeActivity)
  }
};
export function registerMarketingRoutes(app: FastifyInstance, pool: Pool) {
  app.get<{ Params: { tenant: string; token: string } }>(
    '/r/campaign-image/:tenant/:token',
    async (req, reply) => {
      const t = req.params.tenant;
      if (!/^[a-f0-9-]{36}$/i.test(t) || !/^[-_A-Za-z0-9]{43}$/.test(req.params.token))
        return reply.code(404).send();
      const db = await pool.connect();
      try {
        await db.query('BEGIN READ ONLY');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [uuid(t)]);
        const bytes = await campaignPicture(db, t, req.params.token);
        await db.query('COMMIT');
        return bytes
          ? reply
              .type('image/jpeg')
              .header('Cache-Control', 'private, no-store')
              .header('X-Content-Type-Options', 'nosniff')
              .send(bytes)
          : reply.code(404).send();
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      } finally {
        db.release();
      }
    }
  );
  app.route<{ Params: { tenant: string; id: string; token: string } }>({
    method: ['GET', 'POST'],
    url: '/r/campaign-sender/:tenant/:id/:token',
    handler: async (req, reply) => {
      const { tenant, id, token } = req.params;
      if (
        ![tenant, id].every((x) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x)) ||
        !/^[-_A-Za-z0-9]{43}$/.test(token)
      )
        return reply.code(404).send();
      reply
        .type('text/html')
        .header('Cache-Control', 'private, no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
      if (req.method === 'GET')
        return reply.send(
          '<!doctype html><html lang="en"><title>Campaign sender verification</title><main><h1>Verify your campaign sender</h1><form method="post"><button>Confirm email ownership</button></form></main>'
        );
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
        await confirmSender(db, tenant, id, token);
        await db.query('COMMIT');
        return reply.send(
          '<!doctype html><html lang="en"><title>Verified</title><p>Email ownership confirmed.</p>'
        );
      } catch (e) {
        await db.query('ROLLBACK');
        if (e instanceof CrmError) return reply.code(404).send();
        throw e;
      } finally {
        db.release();
      }
    }
  });
  app.register(async (api) => {
    api.setErrorHandler((e, _, reply) => {
      const code = (e as { code?: string }).code;
      if (code && ['INVALID_INPUT', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'].includes(code))
        return reply
          .code(code === 'NOT_FOUND' ? 404 : code === 'FORBIDDEN' ? 403 : code === 'CONFLICT' ? 409 : 400)
          .send({ error: code });
      throw e;
    });
    api.addHook('onRequest',async (req,reply) => {
      const budget=await admit(pool,'site_visit',requestSource(req),1);
      if (!budget.allowed) return reply.header('retry-after',budget.wait_seconds).code(429).send({error:'RATE_LIMITED'});
    });
    api.post<{ Params: { host: string }; Body: Parameters<typeof recordSiteVisit>[2] }>(
      '/public/sites/:host/visits',
      { bodyLimit: 4096 },
      async (req, reply) =>
        reply.header('Cache-Control', 'no-store').send(await recordSiteVisit(pool, req.params.host, req.body))
    );
    api.post<{ Params: { host: string; id: string }; Body: Parameters<typeof linkSiteReceipt>[3] }>(
      '/public/sites/:host/visits/:id/receipt',
      { bodyLimit: 4096 },
      async (req, reply) => {
        await linkSiteReceipt(pool, req.params.host, req.params.id, req.body);
        return reply.code(204).send();
      }
    );
  });
  app.get<{ Params: { tenant: string; slug: string; photo?: string } }>(
    '/v1/public/showcases/:tenant/:slug/:photo?',
    async (req, reply) => {
      const { tenant, slug, photo } = req.params;
      if (
        ![tenant, slug, ...(photo ? [photo] : [])].every((x) =>
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(x)
        )
      )
        return reply.code(404).send();
      const db = await pool.connect();
      try {
        await db.query('BEGIN READ ONLY');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
        const result = await publicShowcase(db, tenant, slug, photo);
        await db.query('COMMIT');
        reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
        return !result
          ? reply.code(404).send()
          : Buffer.isBuffer(result)
            ? reply.type('image/jpeg').send(result)
            : reply.send(result);
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      } finally {
        db.release();
      }
    }
  );
  app.get<{ Params: { tenant: string; token: string; image: string } }>(
    '/r/:image(social-media|merchant-photo)/:tenant/:token',
    async (req, reply) => {
      if (!/^[\da-f-]{36}$/i.test(req.params.tenant) || !/^[-_A-Za-z\d]{43}$/.test(req.params.token))
        return reply.code(404).send();
      const t = uuid(req.params.tenant),
        db = await pool.connect();
      try {
        await db.query('BEGIN READ ONLY');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [t]);
        let bytes: Buffer | null = null;
        if (req.params.image === 'merchant-photo') bytes = await readMerchantPhoto(db, t, req.params.token);
        else {
          const img = (
            await db.query<{ web_jpeg: Buffer; asset_id: string; origin_key: string; approved_by: string }>(
              "SELECT f.web_jpeg,f.asset_id,pm.origin_key,p.approved_by FROM social_public_photos f JOIN social_posts p ON(p.tenant_id,p.id)=(f.tenant_id,f.post_id) JOIN social_accounts a ON(a.tenant_id,a.id)=(p.tenant_id,p.account_id) JOIN social_post_media pm ON(pm.tenant_id,pm.post_id,pm.asset_id)=(f.tenant_id,f.post_id,f.asset_id) WHERE f.tenant_id=$1 AND f.token_digest=$2 AND f.expires_at>statement_timestamp() AND p.status IN('sending','sent') AND a.revoked_at IS NULL",
              [t, socialHash(req.params.token)]
            )
          ).rows[0];
          if (img) {
            const sponsor = await serviceMember(db, t, img.approved_by);
            if (sponsor)
              try {
                await clientFileDetails(db, sponsor, { assetId: img.asset_id, originKey: img.origin_key });
                bytes = img.web_jpeg;
              } catch (e) {
                if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
              }
          }
        }
        await db.query('COMMIT');
        return bytes
          ? reply
              .type('image/jpeg')
              .header('X-Content-Type-Options', 'nosniff')
              .header('Cache-Control', 'private, no-store')
              .send(bytes)
          : reply.code(404).send();
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      } finally {
        db.release();
      }
    }
  );
}
