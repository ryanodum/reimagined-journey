// Loopback TLS termination for the production Client Hub in disposable WebKit tests.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const [port, upstream, certFile, keyFile] = process.argv.slice(2);
for (const value of [port, upstream]) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
    throw new Error('A valid loopback port is required.');
}
const server = https.createServer({cert:fs.readFileSync(certFile), key:fs.readFileSync(keyFile)}, (request, response) => {
  const proxy = http.request({
    hostname: '127.0.0.1',
    port: Number(upstream),
    path: request.url,
    method: request.method,
    headers: { ...request.headers, host: '127.0.0.1:'+port, 'x-forwarded-proto': 'https' },
  }, result => {
    response.writeHead(result.statusCode, result.headers);
    result.pipe(response);
  });
  proxy.on('error', () => { response.writeHead(502); response.end(); });
  request.on('aborted', () => proxy.destroy());
  request.pipe(proxy);
});
server.listen(Number(port), '127.0.0.1');
