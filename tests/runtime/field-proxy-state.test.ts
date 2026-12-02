import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

test(
  'mobile proxy survives an interrupted response and a timed-out upstream, then serves the next request',
  { timeout: 50000 },
  async (t) => {
    let attempt = 0;
    const upstream = createServer(async (req, res) => {
      for await (const _ of req) {
        /* Consume the complete consented fixture request. */
      }
      attempt++;
      if (attempt === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.write('{"partial":');
      }
      if (attempt === 3) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '12' });
        res.end('{"error":{"message":"Try again later."}}');
      }
    });
    const port = await listen(upstream);
    t.after(() => {
      upstream.closeAllConnections();
      upstream.close();
    });
    const reserved = createServer(),
      mobile = await listen(reserved);
    await new Promise<void>((resolve) => reserved.close(() => resolve()));
    const dir = await mkdtemp(join(tmpdir(), 'field-proxy-regression-'));
    await writeFile(join(dir, 'index.html'), 'Fieldwork');
    t.after(() => rm(dir, { recursive: true, force: true }));
    const origin = 'http://127.0.0.1:' + mobile;
    const processHandle = spawn(process.execPath, ['apps/mobile/tools/serve-web.ts'], {
      env: {
        ...process.env,
        FSM_MOBILE_PORT: String(mobile),
        FSM_API_ORIGIN: 'http://127.0.0.1:' + port,
        FSM_MOBILE_ORIGIN: origin,
        FSM_EXPO_DIST: dir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(async () => {
      if (processHandle.exitCode === null && processHandle.signalCode === null) {
        const terminated = once(processHandle, 'exit');
        processHandle.kill('SIGTERM');
        await terminated;
      }
    });
    await once(processHandle.stdout, 'data');
    const send = (signal?: AbortSignal) =>
      fetch(origin + '/mobile-api/v1/session/login', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: '{}',
        signal,
      });
    const stop = new AbortController(),
      partial = await send(stop.signal);
    assert.equal(partial.status, 503);
    stop.abort();
    await partial.body?.cancel().catch(() => {});
    const slow = await send();
    assert.equal(slow.status, 504);
    const limited = await send();
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '12');
    assert.equal((await limited.json()).error.message, 'Try again later.');
    assert.equal(await (await fetch(origin)).text(), 'Fieldwork');
    assert.equal(processHandle.exitCode, null);
  },
);
