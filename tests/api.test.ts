import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { server } from '../apps/api/src/server.ts';

const port = 4331;
const base = `http://127.0.0.1:${port}`;
test.before(() => new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve)));
test.after(() => new Promise<void>(resolve => server.close(() => resolve())));

test('API exposes honest health and blocked readiness state', async () => {
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', service: 'league-jarvis-api', schemaVersion: 1, mode: 'shadow' });
  const ready = await fetch(`${base}/readyz`);
  assert.equal(ready.status, 503);
  assert.equal((await ready.json()).status, 'blocked');
});

test('API never accepts unauthenticated account or unconfigured telemetry writes', async () => {
  const account = await fetch(`${base}/v1/account`);
  assert.equal(account.status, 401);
  assert.equal(account.headers.get('www-authenticate'), 'Bearer');
  const telemetry = await fetch(`${base}/v1/telemetry/session-summary`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(telemetry.status, 503);
  const badOrigin = await fetch(`${base}/healthz`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(badOrigin.status, 403);
});

function rawRequest(payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(payload));
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(2000, () => socket.destroy(new Error('response deadline exceeded')));
    socket.on('data', chunk => { response += chunk; });
    socket.on('error', reject);
    socket.on('end', () => resolve(response));
  });
}

test('oversized fixed and unfinished chunked uploads return 413 and close promptly', async () => {
  const declared = await rawRequest(`POST /v1/telemetry/session-summary HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 65537\r\n\r\n`);
  assert.match(declared, /^HTTP\/1\.1 413/);
  assert.match(declared, /body_too_large/);
  const body = 'x'.repeat(65537);
  // Deliberately omit the terminating chunk: rejection must not wait for EOF.
  const chunked = await rawRequest(`POST /v1/telemetry/session-summary HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n`);
  assert.match(chunked, /^HTTP\/1\.1 413/);
  assert.match(chunked, /body_too_large/);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('an abrupt disconnect while reading an upload does not crash the service', async () => {
  await new Promise<void>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`POST /v1/telemetry/session-summary HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 100\r\n\r\nx`);
    });
    socket.on('error', reject);
    socket.setTimeout(2000, () => socket.destroy(new Error('abort test deadline exceeded')));
    server.once('request', request => {
      request.once('data', () => socket.destroy());
      request.once('close', () => {
        assert.equal(request.complete, false);
        resolve();
      });
    });
  });
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/readyz`)).status, 503);
});

test('method and Host boundaries remain closed', async () => {
  const method = await fetch(`${base}/v1/telemetry/session-summary`);
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'POST');
  assert.equal((await fetch(`${base}/healthz`, { method: 'POST', body: 'ignored' })).status, 405);
  assert.match(await rawRequest('GET /healthz HTTP/1.1\r\nHost: attacker.example\r\n\r\n'), /^HTTP\/1\.1 403/);
  assert.equal((await fetch(`${base}/v1/accountant`)).status, 404);
});
