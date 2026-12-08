// Loaded only by dev:demo. Customer mail is served from a read-only view on loopback.
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Pool } from 'pg';

const url = new URL(process.env.FSM_DEMO_MAIL_DATABASE_URL ?? '');
const password = process.env.FSM_DEMO_PASSWORD;
const port = Number(process.env.FSM_DEMO_MAIL_PORT);
if (!password || process.env.NODE_ENV === 'production' || url.hostname !== '127.0.0.1' ||
    url.username !== 'demo_mail_reader') throw Error('Local demo mailbox configuration required.');
const recipients = ['sarah.chen@example.test','ops@harborplaza.example.test'];
const digest = (value:string) => createHash('sha256').update(value).digest();
const pool = new Pool({connectionString:url.href,max:2});
const server = createServer(async (req,res) => {
  res.setHeader('cache-control','no-store');
  res.setHeader('referrer-policy','no-referrer');
  if (req.headers.host !== '127.0.0.1:'+port || req.method !== 'GET' || req.url !== '/') {
    res.writeHead(404).end();
    return;
  }
  const auth = req.headers.authorization ?? '';
  const recipient = recipients.find(email => timingSafeEqual(digest(auth),digest('Basic '+Buffer.from(email+':'+password).toString('base64'))));
  if (!recipient) {
    res.writeHead(401,{'www-authenticate':'Basic realm="Northstar demo customer mailbox"'}).end('Enter your demo customer email and password.');
    return;
  }
  try {
    const result = await pool.query('SELECT body_text FROM demo_customer_mail WHERE recipient=$1 ORDER BY delivered_at DESC LIMIT 10',[recipient]);
    const escape = (s:string) => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
    const messages = result.rows.map(row => {
      const message = String(row.body_text);
      return '<p>'+message.split(/(https?:\/\/[^\s<>]+)/).map(piece => {
        const safe = escape(piece);
        return piece.startsWith(process.env.FSM_HUB_ORIGIN + '/') ? '<a href="'+safe+'">'+safe+'</a>' : safe;
      }).join('')+'</p>';
    });
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'"})
      .end('<!doctype html><title>Northstar demo mail</title><h1>'+recipient+'</h1>'+messages.join('<hr>'));
  } catch { res.writeHead(503).end('Demo mailbox unavailable.'); }
});
server.listen(port,'127.0.0.1');
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close(() => { void pool.end(); });
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
