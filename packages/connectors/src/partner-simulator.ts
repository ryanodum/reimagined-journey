import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import {
  ProviderError,
  type AgreementPort,
  type EnvelopeInput,
  type EnvelopeState,
  type FleetPort,
  type FleetPosition,
  type PayrollPort,
  type PayrollInput,
  type Wire,
} from './partner-rails.ts';

export class PartnerSimulator implements AgreementPort, FleetPort, PayrollPort {
  private db: PoolClient;
  private tenant: string;
  private connection: string;
  constructor(db: PoolClient, tenant: string, connection: string) {
    this.db = db;
    this.tenant = tenant;
    this.connection = connection;
  }
  async read(key: string): Promise<Wire | null> {
    return (
      (
        await this.db.query(
          'SELECT content FROM provider_sim_objects WHERE tenant_id=$1 AND connection_id=$2 AND remote_key=$3',
          [this.tenant, this.connection, key],
        )
      ).rows[0]?.content ?? null
    );
  }
  async write(key: string, object: Wire) {
    await this.db.query(
      'INSERT INTO provider_sim_objects(tenant_id,connection_id,remote_key,content) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,connection_id,remote_key) DO UPDATE SET content=EXCLUDED.content,updated_at=now()',
      [this.tenant, this.connection, key, object],
    );
  }
  async draft(input: EnvelopeInput) {
    const id = createHash('sha256')
      .update(this.connection + '/' + input.key)
      .digest('hex')
      .slice(0, 32);
    if (!(await this.read(id))) await this.write(id, { input, state: 'draft' });
    return id;
  }
  async inspect(id: string): Promise<EnvelopeState> {
    const s = await this.read(id);
    if (!s) throw new ProviderError('invalid', 'Unknown simulated envelope.');
    return s.state as EnvelopeState;
  }
  async send(id: string) {
    const o = await this.read(id);
    if (!o) throw new ProviderError('invalid', 'Unknown simulated envelope.');
    if (o.state === 'draft') await this.write(id, { ...o, state: 'sent' });
  }
  async transition(id: string, state: 'signed' | 'declined' | 'void') {
    const o = await this.read(id);
    if (!o || !['sent', state].includes(String(o.state)))
      throw new ProviderError('conflict', 'The simulated envelope must be sent first.');
    await this.write(id, { ...o, state });
  }
  async signedDocument(id: string) {
    if ((await this.inspect(id)) !== 'signed')
      throw new ProviderError('conflict', 'The envelope is unsigned.');
    // Deterministic one-page PDF with byte-correct cross references. Remote output is never mutated by the FSM.
    const stream = 'BT /F1 12 Tf 40 730 Td (Signed simulator envelope ' + id + ') Tj ET',
      objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      ];
    let body = '%PDF-1.4\n';
    const offsets = [0];
    objects.forEach((v, i) => {
      offsets.push(body.length);
      body += i + 1 + ' 0 obj\n' + v + '\nendobj\n';
    });
    const xref = body.length;
    body +=
      'xref\n0 ' +
      offsets.length +
      '\n0000000000 65535 f \n' +
      offsets
        .slice(1)
        .map((x) => String(x).padStart(10, '0') + ' 00000 n \n')
        .join('') +
      'trailer\n<< /Size ' +
      offsets.length +
      ' /Root 1 0 R >>\nstartxref\n' +
      xref +
      '\n%%EOF';
    return Buffer.from(body);
  }
  async latest(): Promise<FleetPosition[]> {
    const f = await this.read('vehicles');
    return Array.isArray(f?.positions) ? (f.positions as FleetPosition[]) : [];
  }
  async syncApproved(i: PayrollInput) {
    const old = await this.read('payroll/' + i.payrollId);
    if (old?.processed) throw new ProviderError('conflict', 'The simulated payroll is already processed.');
    await this.write('payroll/' + i.payrollId, { ...old, input: i, processed: false });
    return i.payrollId;
  }
}
