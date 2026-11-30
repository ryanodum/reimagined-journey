import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { vehicleTransaction } from './vehicle.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { seal, reveal, fail, VoiceError } from '../../../packages/domains/src/receptionist-core.ts';
import { permission } from '../../../packages/domains/src/communications.ts';
export type AudioTrack = 'inbound' | 'outbound';
/** Hold short contiguous batches only after a real DTMF opt-in; distinguish callers and agent audio. */
export function recordingWriter(pool: Pool, tenant: string, conversation: string) {
  const tracks = {
    inbound: { offset: 0, bytes: 0, chunks: [] as Buffer[] },
    outbound: { offset: 0, bytes: 0, chunks: [] as Buffer[] }
  };
  let active = false,
    origin = 0,
    writer = Promise.resolve();
  function flush(track: AudioTrack) {
    const state = tracks[track];
    if (!state.bytes) return;
    const bytes = Buffer.concat(state.chunks, state.bytes),
      offset = state.offset,
      id = randomUUID();
    state.offset += bytes.length;
    state.bytes = 0;
    state.chunks = [];
    writer = writer.then(() =>
      vehicleTransaction(pool, tenant, async (db) => {
        const encrypted = await seal(db, tenant, id, bytes.toString('base64'));
        await db.query(
          `INSERT INTO receptionist_audio_segments(tenant_id,id,conversation_id,track,sample_offset,sample_count,ciphertext) SELECT $1,$2,$3,$4,$5,$6,$7 FROM receptionist_conversations c JOIN receptionist_settings s ON s.tenant_id=c.tenant_id WHERE c.tenant_id=$1 AND c.id=$3 AND c.consent_recorded_at IS NOT NULL AND s.record_calls ON CONFLICT DO NOTHING`,
          [tenant, id, conversation, track, offset, bytes.length, encrypted]
        );
      })
    );
    writer.catch(() => {});
  }
  return {
    async start() {
      const offsets = await vehicleTransaction(
        pool,
        tenant,
        async (db) =>
          (
            await db.query<{ track: AudioTrack; offset: number }>(
              `SELECT track,max(sample_offset+sample_count) AS offset FROM receptionist_audio_segments WHERE tenant_id=$1 AND conversation_id=$2 GROUP BY track`,
              [tenant, conversation]
            )
          ).rows
      );
      for (const r of offsets) tracks[r.track].offset = r.offset;
      origin = performance.now() - Math.max(tracks.inbound.offset, tracks.outbound.offset) / 8;
      active = true;
    },
    push(track: AudioTrack, bytes: Buffer) {
      if (!active || !bytes.length) return;
      const state = tracks[track],
        time = Math.floor((performance.now() - origin) * 8);
      if (time > state.offset + state.bytes + 1600) {
        flush(track);
        state.offset = time;
      }
      if (state.offset + state.bytes + bytes.length > 28_800_000) return;
      state.chunks.push(Buffer.from(bytes));
      state.bytes += bytes.length;
      if (state.bytes >= 64_000) flush(track);
    },
    async finish() {
      active = false;
      flush('inbound');
      flush('outbound');
      await writer;
    }
  };
}
function linear(ulaw: number) {
  const c = ~ulaw & 255,
    amplitude = (((c & 15) << 3) + 132) << ((c >> 4) & 7);
  return c & 128 ? 132 - amplitude : amplitude - 132;
}
export function registerVoiceRecordings(
  app: FastifyInstance,
  session: (r: FastifyRequest) => Promise<ApiContext>
) {
  app.get<{ Params: { id: string } }>(
    '/v1/receptionist/:id/recording.wav',
    {
      schema: {
        params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, required: ['id'] }
      }
    },
    async (r, rep) => {
      const ctx = await session(r);
      try {
        const data = await withStaffContext(ctx, false, async (db, p) => {
          const t = p.account.id,
            id = r.params.id;
          permission(p, 'AP-079', 'read', { id, tenantId: t });
          const rows = (
            await db.query<{
              id: string;
              track: AudioTrack;
              sample_offset: number;
              sample_count: number;
              ciphertext: Buffer;
            }>(
              `SELECT a.id,a.track,a.sample_offset,a.sample_count,a.ciphertext FROM receptionist_audio_segments a JOIN receptionist_conversations c ON(c.tenant_id,c.id)=(a.tenant_id,a.conversation_id) WHERE a.tenant_id=$1 AND a.conversation_id=$2 AND c.consent_recorded_at IS NOT NULL ORDER BY a.sample_offset`,
              [t, id]
            )
          ).rows;
          if (!rows.length) fail('NOT_FOUND', 'No consented recording is available.');
          const frames = Math.max(...rows.map((x) => x.sample_offset + x.sample_count)),
            wav = Buffer.alloc(44 + frames * 4);
          wav.write('RIFF', 0);
          wav.writeUInt32LE(wav.length - 8, 4);
          wav.write('WAVEfmt ', 8);
          wav.writeUInt32LE(16, 16);
          wav.writeUInt16LE(1, 20);
          wav.writeUInt16LE(2, 22);
          wav.writeUInt32LE(8000, 24);
          wav.writeUInt32LE(32000, 28);
          wav.writeUInt16LE(4, 32);
          wav.writeUInt16LE(16, 34);
          wav.write('data', 36);
          wav.writeUInt32LE(frames * 4, 40);
          for (const row of rows) {
            const samples = Buffer.from(await reveal(db, t, row.id, row.ciphertext), 'base64');
            if (samples.length !== row.sample_count) throw new Error('Recording integrity check failed');
            for (let i = 0; i < samples.length; i++)
              wav.writeInt16LE(
                linear(samples[i]),
                44 + (row.sample_offset + i) * 4 + (row.track === 'inbound' ? 0 : 2)
              );
          }
          return wav;
        });
        return rep
          .header('cache-control', 'private, no-store')
          .header('x-content-type-options', 'nosniff')
          .type('audio/wav')
          .send(data);
      } catch (e) {
        if (e instanceof VoiceError)
          return rep.code(e.code === 'FORBIDDEN' ? 403 : 404).send({ error: e.code });
        throw e;
      }
    }
  );
}
