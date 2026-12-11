import { writeFile, rename, rm } from 'node:fs/promises';
import { requireProductionRuntime } from '../../../packages/contracts/src/production-guards.ts';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';
import { processReplenishment } from './replenishment.ts';
import { processMemberships } from './memberships.ts';
import { drainMembershipRenewals } from '../../../packages/domains/src/service-extensions.ts';
import { batchReady } from './readiness.ts';
import {drainResponsibidContacts} from '../../../packages/domains/src/responsibid.ts';
import {drainRoofOrders} from '../../../packages/domains/src/roof-orders.ts';
import {runCustomerPartner} from '../../../packages/domains/src/customer-partners.ts';
import {drainInstantPayouts} from './instant-payouts.ts';
import {runMarketingDelivery} from '../../../packages/domains/src/partner-marketing.ts';
import {drainInvoiceNotices} from './invoice-notices.ts';
import { pruneCentralExports } from '../../../packages/domains/src/central-reports.ts';
import { drainReportSchedule } from '../../../packages/domains/src/report-schedules.ts';
import {drainServiceNotices} from './service-notices.ts';
import {drainMoneyServiceQueue} from './money-services.ts';
import {runPartnerWork} from '../../../packages/domains/src/partner-work.ts';
import {drainSecurityRecovery} from '../../../packages/domains/src/account-security.ts';
import { drainSitePublications } from './websites.ts';
import { drainManagedBooks } from './bookkeeping.ts';
import {drainRequestAi} from './request-ai.ts';
import { drainMarketing } from './marketing.ts';
import { drainReportExport } from '../../../packages/domains/src/report-exports.ts';
import { drainRetention } from './retention.ts';
import { drainDeveloperHook } from '../../../packages/domains/src/developer-events.ts';
import { drainDeveloperExport } from '../../../packages/domains/src/developer-oauth.ts';
import { drainAutomation,drainAutomationNotice,drainAutomationCallback } from './automations.ts';
import { drainCommunicationTexts } from './communications.ts';
import { drainSmsOverage } from './sms-overage.ts';
import { drainExpenseOcr } from './expense-ocr.ts';
import { drainInvoiceCallback } from './invoice-callbacks.ts';
import { drainVehicleArrivals } from './vehicle-sms.ts';
import { drainMediaIndex } from './media-index.ts';
import { drainAccounting, drainAccountingPull, drainBookCallback } from '../../../packages/domains/src/accounting-sync.ts';
import { drainSimulatedSettlement } from '../../../packages/domains/src/processor-settlement.ts';
import { drainRecurringBilling } from '../../../packages/domains/src/recurring-billing-worker.ts';
import { drainMandateSms, drainMandateSmsCallback } from '../../../packages/domains/src/recurring-sms.ts';
import { drainJobRecurrence } from '../../../packages/domains/src/jobs-worker.ts';
import { flushWorkforceWorker } from '../../../packages/domains/src/workforce-worker.ts';
import { drainTerminalCallback } from './terminal-callbacks.ts';
import { drainFieldShare } from './field-share.ts';
import { drainFieldPush } from "./field-push.ts";
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { drainQuoteDelivery, drainQuoteReceipt, drainSimQuoteCallback } from './quote-delivery.ts';
import { drainWalletDetachment } from '../../../packages/domains/src/wallet.ts';
import { globalStorageLimit, storageDriver } from '../../../packages/connectors/src/object-storage.ts';
import { offloadMedia } from '../../../packages/domains/src/media-storage.ts';
import { drainHubMail } from '../../../packages/domains/src/client-hub-mail.ts';
import { OutboxWorker, readTenants, activeWorkerTenants, TenantRoundRobin } from './delivery.ts';
import { connectConsumer, connectRelay, enqueue, openQueueConnections } from './queue.ts';
import { log } from './logger.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
try {
  requireProductionRuntime(process.env, { role: 'worker' });
} catch (error) {
  // This guard reports configuration field names and never their values.
  log.fatal({ reason: (error as Error).message }, 'Worker configuration rejected');
  process.exit(1);
}
const pinned = process.env.FSM_WORKER_TENANTS ? readTenants(process.env.FSM_WORKER_TENANTS) : undefined;
const tenants = new Set<string>();
const externalStorage = storageDriver() !== 'postgres';
const redisUrl = required('FSM_REDIS_URL');
const pool = new pg.Pool({
  connectionString: required('FSM_WORKER_DATABASE_URL'),
  max: 12,
  options: globalStorageLimit() !== undefined ? '-c fsm.max_total_storage_bytes=' + globalStorageLimit() : undefined,
  lock_timeout: 4000,
  idle_in_transaction_session_timeout: 15000,
  connectionTimeoutMillis: 5000
});
const mailPool=process.env.FSM_HUB_MAIL_MODE==='production' && process.env.FSM_HUB_MAIL_DATABASE_URL
  ? new pg.Pool({connectionString:process.env.FSM_HUB_MAIL_DATABASE_URL,max:4}) : pool;
const scheduler=new TenantRoundRobin();
const polls=new Map<string,()=>Promise<void>>();
const runtime = new OutboxWorker(pool, tenants);
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
const queueConnections = openQueueConnections(redisUrl);
function outboxLogId(tenantId: string, id: string | undefined): string | undefined {
  const prefix = `member-deactivated-${tenantId}-`;
  // A malformed Redis job can carry arbitrary text in its ID.
  if (id?.startsWith(prefix) && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id.slice(prefix.length))) return id;
}
function assign(tenantId: string) {
  tenants.add(tenantId);
  const queue = connectRelay(queueConnections.relay, tenantId);
  const worker = connectConsumer(queueConnections.consumer, tenantId, runtime);
  // Error messages from transports can contain endpoint or connection details.
  queue.on('error', () => log.error({ tenantId }, 'Outbox Redis connection unavailable'));
  worker.on('error', () => log.error({ tenantId }, 'Consumer connection unavailable'));
  worker.on('stalled', (id) => log.warn({ event: 'outbox.stalled', tenantId, jobId: outboxLogId(tenantId, id) }, 'Outbox job stalled'));
  worker.on('completed', (job) => {
    if (job.stalledCounter > 0 && job.finishedOn !== undefined) {
      log.info({
        event: 'outbox.recovered', tenantId, jobId: outboxLogId(tenantId, job.id),
        stalledCount: job.stalledCounter, enqueueToCompletionMs: job.finishedOn - job.timestamp,
      }, 'Outbox job recovered');
    }
  });
  worker.on('failed', (job) => log.error({ tenantId, jobId: outboxLogId(tenantId, job?.id) }, 'Event consumption failed'));
  let polling:Promise<void>|undefined;
  const failed = () => {
    log.fatal({ tenantId }, 'Tenant processing stopped unexpectedly');
    process.exitCode = 1;
    stop.abort();
  };
  const processing = worker.run().catch(failed);
  polls.set(tenantId, () => polling = poll(tenantId, queue).catch(failed));
  return async () => {
    polls.delete(tenantId);
    await polling;
    await worker.close();
    await processing;
    await queue.close();
    tenants.delete(tenantId);
    for (const key of subsystemRetries.keys()) if (key.startsWith(tenantId+'/')) subsystemRetries.delete(key);
  };
}

pool.on('connect', client => client.on('error', () => {}));
pool.on('error', () => log.error('Idle worker database connection lost'));
const subsystemRetries=new Map<string,{after:number,attempt:number}>();
async function poll(tenantId: string, queue: ReturnType<typeof connectRelay>) {
    try {
      await runtime.relay(tenantId, (pointer) => enqueue(queue, pointer));
    } catch {
      log.error({ tenantId }, 'Tenant outbox reconciliation failed');
    }
    try { await recurringTransaction(pool, tenantId, db => db.query('SELECT fsm.prune_portability_parts()')); }
    catch { log.error({ tenantId }, 'Expired workspace download cleanup failed'); }
    if (await batchReady(pool, tenantId, 'messages')) {
      try {
        await drainQuoteReceipt(pool, tenantId);
        await drainQuoteDelivery(pool, tenantId);
        await drainSimQuoteCallback(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Quote delivery reconciliation failed');
      }
      try {
        await drainTerminalCallback(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Local terminal delivery failed');
      }
      try {
        await drainInvoiceCallback(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Invoice callback delivery failed');
      }
      try {
        await drainVehicleArrivals(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Arrival notice delivery failed');
      }
      try {
        await drainExpenseOcr(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Expense OCR processing failed');
      }
      try {
        await drainCommunicationTexts(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Communication delivery failed');
      }
      try {
        await drainAutomation(pool, tenantId);
        await drainAutomationNotice(pool, tenantId);
        await drainAutomationCallback(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Automation processing failed');
      }
      try {
        await drainDeveloperExport(pool, tenantId);
        await drainDeveloperHook(pool, tenantId,process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:'+(process.env.FSM_PORT ?? 4000));
      } catch {
        log.error({ tenantId }, 'Developer export processing failed');
      }
    }
    const engagementReady = await batchReady(pool, tenantId, 'engagement');
    if (engagementReady) {
      try {
        await drainRetention(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Marketing delivery failed');
      }
      try {
        await drainReportExport(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Report export delivery failed');
      }
      try {
        await drainMarketing(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Marketing schedule processing failed');
      }
      try {
        await drainManagedBooks(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Bookkeeping feed and notice processing failed');
      }
    }
    const integrationsReady = await batchReady(pool, tenantId, 'integrations');
    for (const [name, processTenant] of [
      ['Request quote drafting and cleanup', drainRequestAi],
      ['Media index update', drainMediaIndex],
      ['Inventory replenishment',processReplenishment],
      ['SMS overage billing', drainSmsOverage],
      ['Membership renewals',drainMembershipRenewals],
      ['Membership billing and benefits',processMemberships],
      ['Report scheduling',drainReportSchedule],
      ['Expired Central report downloads',pruneCentralExports],
      ['Site publication', drainSitePublications],
      ['Account recovery delivery', drainSecurityRecovery],
      ['Partner synchronization', runPartnerWork],
      ['EagleView roof reports',drainRoofOrders],
      ['ResponsiBid linked contacts',drainResponsibidContacts],
      ['Partner marketing delivery',runMarketingDelivery],
      ['Hatch and Broadly dispatch',runCustomerPartner],
      ['Money services', drainMoneyServiceQueue],
      ['Invoice delivery and reminders',drainInvoiceNotices],
      ['Instant payout submissions',drainInstantPayouts],
      ['Appointment notifications', drainServiceNotices],
    ] as const) {
      // Central cleanup has its own narrow database privilege and expiry index.
      if (processTenant === drainRequestAi) {
        if (!engagementReady) continue;
      } else if (processTenant === drainMediaIndex) {
        if (process.env.FSM_MEDIA_EMBEDDINGS_MODE === 'disabled') continue;
      } else if (!integrationsReady && processTenant !== pruneCentralExports && processTenant !== processReplenishment && processTenant !== drainSmsOverage) continue;
      const key=tenantId+'/'+name,previous=subsystemRetries.get(key);
      if(previous&&previous.after>Date.now())continue;
      try { await processTenant(pool, tenantId); subsystemRetries.delete(key); }
      catch (error) {
        const attempt=(previous?.attempt??0)+1;subsystemRetries.set(key,{attempt,after:Date.now()+Math.min(300000,2500*2**Math.min(attempt,7))});
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        const sqlState = typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? code : undefined;
        log.error({ tenantId, subsystem: name, attempt, sqlState }, 'Tenant subsystem failed');
      }
    }
    try { await offloadMedia(pool, tenantId, !externalStorage); }
    catch { log.error({ tenantId }, 'Media offload failed'); }
    if (await batchReady(pool, tenantId, 'finance')) {
      try {
        await drainAccountingPull(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Accounting pull failed');
      }
      try {
        await drainAccounting(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Accounting export failed');
      }
      try {
        await drainBookCallback(
          pool,
          tenantId,
          process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000)
        );
      } catch {
        log.error({ tenantId }, 'Accounting reconciliation failed');
      }
      try {
        await drainSimulatedSettlement(
          pool,
          tenantId,
          process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:' + (process.env.FSM_PORT ?? 4000)
        );
      } catch {
        log.error({ tenantId }, 'Processor settlement delivery failed');
      }
      try {
        await drainRecurringBilling(pool, tenantId);
        await drainMandateSms(pool, tenantId);
        await drainMandateSmsCallback(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Recurring invoice reconciliation failed');
      }
      try {
        await drainJobRecurrence(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Recurring visit generation failed');
      }
      try {
        await flushWorkforceWorker(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Workforce reconciliation failed');
      }
      try {
        await drainFieldShare(pool, tenantId);
        await drainFieldPush(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Field document delivery failed');
      }
      try {
        await drainWalletDetachment(pool, tenantId);
      } catch {
        log.error({ tenantId }, 'Wallet detachment reconciliation failed');
      }
    }
    try {await drainHubMail(mailPool,tenantId);} catch {log.error({ tenantId }, 'Hub mail delivery failed');}
}

// Orchestrators compare mtime with twice the configured discovery interval.
const heartbeat = process.env.FSM_WORKER_HEARTBEAT_FILE;
const assignments = new Map<string, () => Promise<void>>();
const dispatch=(async()=>{
  while(!stop.signal.aborted) {
    // A slow tenant occupies one slot while later ticks can use the others.
    void scheduler.tick(polls).catch(()=>{process.exitCode=1;stop.abort();});
    await delay(500,undefined,{signal:stop.signal}).catch(()=>{});
  }
})().catch(()=>{process.exitCode=1;stop.abort();});
try {
  const interval = Number(process.env.FSM_WORKER_DISCOVERY_INTERVAL_MS ?? 30000);
  if (!Number.isSafeInteger(interval) || interval < 100 || interval > 3600000) throw new Error('Invalid worker discovery interval');
  const mode = pinned ? 'pinned' : 'discovery';
  log.info({ mode }, 'Worker started');
  let initialized = false;
  do {
    let desired = pinned;
    if (!desired) {
      try { desired = await activeWorkerTenants(pool); }
      catch { log.error('Worker tenant discovery unavailable'); }
    }
    if (!pinned) {
      try {
        const {rows} = await pool.query('SELECT fsm.closed_workspaces_with_cleanup() AS id');
        for (const row of rows) {
          try {
            await recurringTransaction(pool,row.id,db=>db.query('SELECT fsm.prune_portability_parts()'));
            await offloadMedia(pool,row.id,true);
          } catch { log.error({ tenantId: row.id }, 'Closed workspace cleanup failed'); }
        }
      } catch { log.error('Closed workspace media cleanup failed'); }
    }
    if (desired) {
      let added = 0;
      let removed = 0;
      for (const [id, release] of assignments) {
        if (!desired.has(id)) { await release(); assignments.delete(id); removed++; }
      }
      for (const id of desired) {
        if (!assignments.has(id)) { assignments.set(id, assign(id)); added++; }
      }
      if (!initialized || added || removed) {
        log.info({ mode, tenantCount: assignments.size, added, removed }, 'Worker tenant assignments ready');
        initialized = true;
      }
    }
    if (heartbeat && desired) {
      try {
        await pool.query('SELECT 1');
        await writeFile(heartbeat + '.' + process.pid, JSON.stringify({pid:process.pid, tenants:assignments.size, at:new Date()}), {mode:0o600});
        await rename(heartbeat + '.' + process.pid, heartbeat);
      } catch { log.error('Worker readiness heartbeat unavailable'); }
    }
    await delay(interval,undefined,{signal:stop.signal}).catch(() => {});
  } while (!stop.signal.aborted);
} finally {
  stop.abort();
  if (heartbeat) await rm(heartbeat, {force:true}).catch(() => {});
  await dispatch;
  await Promise.all([...assignments.values()].map(release => release()));
  if(mailPool!==pool) await mailPool.end();
  queueConnections.close();
  await pool.end();
}
