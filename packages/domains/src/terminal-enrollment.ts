import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorizeNamed, type TrustedPolicyContext } from '../../policy/src/index.ts';
import {
  simulatorTerminalReferences,
  terminalRail,
  TerminalRailError,
} from '../../connectors/src/field-terminal.ts';
import type { Merchant } from '../../connectors/src/wallet.ts';
import { supportedDevice } from './field-terminal.ts';

export class EnrollmentError extends Error {
  readonly code: 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'INVALID_INPUT' | 'UNAVAILABLE';
  constructor(code: EnrollmentError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
const fail = (code: EnrollmentError['code'], msg: string): never => {
  throw new EnrollmentError(code, msg);
};
function uuid(value: string) {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value))
    fail('INVALID_INPUT', 'Enter a valid record ID.');
  return value.toLowerCase();
}
type Access = 'terminalEnrollments' | 'saveTerminalEnrollment' | 'revokeTerminalEnrollment';
export function enrollmentAccess(p: TrustedPolicyContext, op: Access) {
  return authorizeNamed(p, op, {
    featureId: 'OPS124',
    surface: 'api',
    operation: op === 'terminalEnrollments' ? 'read' : 'write',
    target: { id: p.account.id, tenantId: p.account.id },
  }).allowed;
}
function permit(p: TrustedPolicyContext, op: Access) {
  if (!enrollmentAccess(p, op)) fail('FORBIDDEN', 'Administrator access to payment settings is required.');
}
export interface DeviceEnrollment {
  deviceId: string;
  memberId: string;
  memberName: string;
  platform: string;
  deviceActive: boolean;
  lastSeen: string | null;
  mode: 'tap' | 'reader' | null;
  model: string | null;
  osVersion: string | null;
  nfc: boolean | null;
  approved: boolean;
  gatewayId: string | null;
  locationRef: string | null;
  readerRef: string | null;
  revision: number;
  pending: boolean;
}
const deviceQuery = `SELECT d.id AS "deviceId",d.member_id AS "memberId",m.display_name AS "memberName",d.platform,
 m.state='active' AND d.revoked_at IS NULL AS "deviceActive",to_char(d.last_active_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "lastSeen",
 e.mode,e.model,e.os_version AS "osVersion",e.nfc,COALESCE(e.approved,false) AS approved,e.gateway_id AS "gatewayId",
 e.location_ref AS "locationRef",e.reader_ref AS "readerRef",COALESCE(e.revision,0) AS revision,
 EXISTS(SELECT FROM field_terminal_collections c WHERE (c.tenant_id,c.device_id)=(d.tenant_id,d.id) AND c.finished_at IS NULL) AS pending
 FROM field_devices d JOIN members m ON (m.tenant_id,m.id)=(d.tenant_id,d.member_id)
 LEFT JOIN field_terminal_devices e ON(e.tenant_id,e.device_id)=(d.tenant_id,d.id) WHERE d.tenant_id=$1`;
async function devices(db: PoolClient, t: string, id?: string) {
  return (
    await db.query<DeviceEnrollment>(
      deviceQuery +
        (id
          ? ' AND d.id=$2'
          : ' AND (d.revoked_at IS NULL OR e.device_id IS NOT NULL) ORDER BY m.display_name,d.last_active_at DESC NULLS LAST,d.id'),
      id ? [t, id] : [t],
    )
  ).rows;
}
async function gateway(db: PoolClient, t: string) {
  return (
    await db.query<Merchant>(
      `SELECT id,tenant_id AS "tenantId",provider,country,merchant_ref AS "merchantRef",credential_ref AS "credentialRef"
 FROM payment_gateways WHERE tenant_id=$1 AND enabled AND provider='stripe_connect'`,
      [t],
    )
  ).rows[0];
}
const isSim = (m: Merchant) =>
  m.credentialRef.startsWith('simulator:') && process.env.NODE_ENV !== 'production';
export async function terminalEnrollments(db: PoolClient, p: TrustedPolicyContext) {
  permit(p, 'terminalEnrollments');
  const g = await gateway(db, p.account.id),
    rows = await devices(db, p.account.id);
  return {
    gateway: g
      ? {
          id: g.id,
          country: g.country,
          simulation: isSim(g),
          suggestedLocation: isSim(g) ? simulatorTerminalReferences(g).locationRef : null,
          suggestedReader: isSim(g) ? simulatorTerminalReferences(g).readerRef : null,
        }
      : null,
    devices: rows,
  };
}
export interface Command {
  deviceId: string;
  commandId: string;
  expectedRevision: number;
}
export interface SaveInput extends Command {
  mode: 'tap' | 'reader';
  model: string;
  osVersion: string;
  nfc: boolean;
  locationRef: string;
  readerRef?: string | null;
}
function base(i: Command): Command {
  if (!Number.isInteger(i.expectedRevision) || i.expectedRevision < 0)
    fail('INVALID_INPUT', 'Enter the current enrollment revision.');
  return { deviceId: uuid(i.deviceId), commandId: uuid(i.commandId), expectedRevision: i.expectedRevision };
}
function clean(i: SaveInput): SaveInput {
  const b = base(i),
    model = i.model.trim(),
    osVersion = i.osVersion.trim(),
    locationRef = i.locationRef.trim(),
    readerRef = i.readerRef?.trim() || null;
  if (
    !['tap', 'reader'].includes(i.mode) ||
    model.length < 1 ||
    model.length > 100 ||
    /[\u0000-\u001f\u007f]/.test(model) ||
    !/^\d{1,3}(?:\.\d{1,4}){0,3}$/.test(osVersion) ||
    typeof i.nfc !== 'boolean'
  )
    fail('INVALID_INPUT', 'Enter a device model, numeric operating-system version and collection mode.');
  if (
    !/^tml_[A-Za-z0-9]{1,120}$/.test(locationRef) ||
    (i.mode === 'reader' ? !readerRef || !/^tmr_[A-Za-z0-9]{1,120}$/.test(readerRef) : !!readerRef)
  )
    fail(
      'INVALID_INPUT',
      'Enter a processor location. A physical-reader enrollment also requires its reader reference.',
    );
  return { ...b, mode: i.mode, model, osVersion, nfc: i.nfc, locationRef, readerRef };
}
function digest(op: Access, i: Command) {
  return createHash('sha256')
    .update(JSON.stringify([op, i]))
    .digest();
}
async function replay(db: PoolClient, p: TrustedPolicyContext, op: Access, i: Command) {
  const row = (
    await db.query<{ member_id: string; input_hash: Buffer; response: DeviceEnrollment }>(
      'SELECT member_id,input_hash,response FROM team_command_receipts WHERE tenant_id=$1 AND id=$2',
      [p.account.id, i.commandId],
    )
  ).rows[0];
  if (row && (row.member_id !== p.principal.memberId || !row.input_hash.equals(digest(op, i))))
    fail('CONFLICT', 'That command ID already identifies a different change.');
  return row?.response;
}
function auditState(d: DeviceEnrollment) {
  return {
    mode: d.mode,
    model: d.model,
    osVersion: d.osVersion,
    nfc: d.nfc,
    approved: d.approved,
    revision: d.revision,
    gatewayId: d.gatewayId,
  };
}
async function record(
  db: PoolClient,
  p: TrustedPolicyContext,
  op: Access,
  i: Command,
  previous: DeviceEnrollment,
  value: DeviceEnrollment,
) {
  const args = [p.account.id, i.commandId, p.principal.memberId];
  await db.query(
    'INSERT INTO team_command_receipts(tenant_id,id,member_id,input_hash,response) VALUES($1,$2,$3,$4,$5)',
    [...args, digest(op, i), value],
  );
  await db.query(
    `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
 VALUES($1,$2,'member',$3,'field_terminal_device',$4,$5,$6)`,
    [
      p.account.id,
      p.principal.memberId,
      op === 'saveTerminalEnrollment' ? 'terminal.enrolled' : 'terminal.revoked',
      i.deviceId,
      {
        before: auditState(previous),
        after: auditState(value),
        locationChanged: previous.locationRef !== value.locationRef,
        readerChanged: previous.readerRef !== value.readerRef,
      },
      i.commandId,
    ],
  );
  return value;
}
async function targetDevice(db: PoolClient, p: TrustedPolicyContext, i: Command) {
  const device = (await devices(db, p.account.id, i.deviceId))[0];
  if (!device) fail('NOT_FOUND', 'The registered field device is unavailable.');
  if (i.expectedRevision !== device.revision)
    fail('CONFLICT', 'The enrollment changed. Reload the device before editing.');
  if (device.pending)
    fail('CONFLICT', 'Finish or reconcile the pending collection before changing this device.');
  return device;
}
interface Verification {
  input: SaveInput;
  merchant: Merchant;
  previous: DeviceEnrollment;
}
export async function prepareEnrollment(
  db: PoolClient,
  p: TrustedPolicyContext,
  raw: SaveInput,
): Promise<{ replay: DeviceEnrollment } | Verification> {
  permit(p, 'terminalEnrollments');
  const i = clean(raw),
    prior = await replay(db, p, 'saveTerminalEnrollment', i);
  if (prior) return { replay: prior };
  const d = await targetDevice(db, p, i);
  if (!d.deviceActive) fail('CONFLICT', 'Reactivate the member and register an active field device.');
  const g = await gateway(db, p.account.id);
  if (!g || g.country !== p.account.country)
    fail('CONFLICT', 'Connect an active Stripe merchant for this workspace and country.');
  if (
    (d.platform === 'web' && !isSim(g)) ||
    !supportedDevice(
      {
        platform: d.platform,
        mode: i.mode,
        model: i.model,
        os_version: i.osVersion,
        nfc: i.nfc,
        approved: true,
        location_ref: i.locationRef,
        reader_ref: i.readerRef ?? null,
      },
      p.account.country,
      isSim(g),
    )
  )
    fail('INVALID_INPUT', 'This device or collection mode is unsupported in the workspace country.');
  return { input: i, merchant: g, previous: d };
}
const verified = new WeakMap<Verification, string>();
function proofKey(v: Verification) {
  return createHash('sha256')
    .update(JSON.stringify([v.input, v.merchant]))
    .digest('hex');
}
export async function verifyEnrollment(v: Verification) {
  try {
    await terminalRail(v.merchant).verifyEnrollment(
      v.merchant,
      v.input.locationRef,
      v.input.readerRef ?? null,
    );
    verified.set(v, proofKey(v));
  } catch (e) {
    if (e instanceof TerminalRailError) fail('UNAVAILABLE', e.message);
    throw e;
  }
}
export async function commitEnrollment(db: PoolClient, p: TrustedPolicyContext, v: Verification) {
  if (verified.get(v) !== proofKey(v)) fail('FORBIDDEN', 'Merchant enrollment verification is required.');
  permit(p, 'saveTerminalEnrollment');
  const result = await prepareEnrollment(db, p, v.input);
  if ('replay' in result) return result.replay;
  if (
    result.merchant.id !== v.merchant.id ||
    result.merchant.merchantRef !== v.merchant.merchantRef ||
    result.merchant.credentialRef !== v.merchant.credentialRef
  )
    fail('CONFLICT', 'The merchant connection changed during verification. Retry this enrollment.');
  const i = v.input;
  await db.query(
    `INSERT INTO field_terminal_devices(tenant_id,device_id,mode,model,os_version,nfc,approved,location_ref,reader_ref,gateway_id,enrolled_by)
 VALUES($1,$2,$3,$4,$5,$6,true,$7,$8,$9,$10) ON CONFLICT(tenant_id,device_id) DO UPDATE SET mode=excluded.mode,model=excluded.model,
 os_version=excluded.os_version,nfc=excluded.nfc,approved=true,location_ref=excluded.location_ref,reader_ref=excluded.reader_ref,
 gateway_id=excluded.gateway_id,enrolled_by=excluded.enrolled_by,revision=field_terminal_devices.revision+1`,
    [
      p.account.id,
      i.deviceId,
      i.mode,
      i.model,
      i.osVersion,
      i.nfc,
      i.locationRef,
      i.readerRef,
      v.merchant.id,
      p.principal.memberId,
    ],
  );
  return record(
    db,
    p,
    'saveTerminalEnrollment',
    i,
    result.previous,
    (await devices(db, p.account.id, i.deviceId))[0],
  );
}
export async function revokeEnrollment(db: PoolClient, p: TrustedPolicyContext, raw: Command) {
  permit(p, 'revokeTerminalEnrollment');
  const i = base(raw),
    prior = await replay(db, p, 'revokeTerminalEnrollment', i);
  if (prior) return prior;
  const d = await targetDevice(db, p, i);
  if (!d.approved) fail('CONFLICT', 'This device has no active terminal approval.');
  await db.query(
    'UPDATE field_terminal_devices SET approved=false,enrolled_by=$3,revision=revision+1 WHERE tenant_id=$1 AND device_id=$2',
    [p.account.id, i.deviceId, p.principal.memberId],
  );
  return record(db, p, 'revokeTerminalEnrollment', i, d, (await devices(db, p.account.id, i.deviceId))[0]);
}
