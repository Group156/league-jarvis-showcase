import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createAccountReader, AccountError } from '../../../packages/account/src/supabase.ts';

const HOST = '127.0.0.1';
const PORT = 4331;
const BODY_LIMIT = 64 * 1024;

function json(response: import('node:http').ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extra });
  response.end(JSON.stringify(body));
}
function headers(response: import('node:http').ServerResponse) {
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
}
function localOrigin(request: import('node:http').IncomingMessage, port: number): boolean {
  if (request.headers.host !== `${HOST}:${port}`) return false;
  const origin = request.headers.origin;
  return !origin || origin === `http://${HOST}:${port}`;
}

type AccountReader = ReturnType<typeof createAccountReader>;
/** Local API boundary. Account reads are opt-in; ingestion stays disabled. */
export function createApiServer({ accountReader }: { accountReader?: AccountReader } = {}) {
let activeAccountReads = 0;
async function handle(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) {
  headers(response);
  // This local boundary has no streaming responses. Close rejected requests without
  // draining attacker-controlled bodies or reusing their connection.
  response.setHeader('Connection', 'close');
  const address = api.address();
  const boundPort = address && typeof address !== 'string' ? address.port : PORT;
  if (!localOrigin(request, boundPort)) { json(response, 403, { error: 'invalid_origin' }); return; }
  const readOnlyRoutes = ['/healthz', '/readyz', '/v1/product-config'];
  if (readOnlyRoutes.includes(request.url ?? '') && request.method !== 'GET') {
    json(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET' }); return;
  }
  if (request.method === 'GET' && request.url === '/healthz') {
    json(response, 200, { status: 'ok', service: 'league-jarvis-api', schemaVersion: 1, mode: 'shadow' }); return;
  }
  if (request.method === 'GET' && request.url === '/readyz') {
    json(response, 503, { status: 'blocked', checks: { auth: false, database: false, telemetryIngestion: false }, reason: accountReader ? 'Account reads are configured; ingestion and full product readiness remain blocked' : 'Account backend is not configured' }); return;
  }
  if (request.method === 'GET' && request.url === '/v1/product-config') {
    json(response, 200, { schemaVersion: 1, mode: 'shadow', delivery: 'disabled', cloudLearning: 'disabled', billing: 'not_configured' }); return;
  }
  if (request.url === '/v1/account') {
    if (request.method !== 'GET') { json(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET' }); return; }
    const authorization = request.headers.authorization;
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ') || !accountReader) {
      json(response, 401, { error: 'authentication_required' }, { 'WWW-Authenticate': 'Bearer' }); return;
    }
    if (activeAccountReads >= 8) { json(response, 503, { error: 'account_busy' }, { 'Retry-After': '1' }); return; }
    activeAccountReads += 1;
    const controller = new AbortController();
    const disconnect = () => { if (!response.writableEnded) controller.abort(); };
    response.once('close', disconnect);
    try {
      const snapshot = await accountReader(authorization.slice(7), controller.signal);
      if (!controller.signal.aborted) json(response, 200, snapshot);
    } catch (error) {
      if (controller.signal.aborted) return;
      const unauthorized = error instanceof AccountError && error.status === 401;
      json(response, unauthorized ? 401 : 503, { error: unauthorized ? 'authentication_required' : 'account_unavailable' },
        unauthorized ? { 'WWW-Authenticate': 'Bearer' } : {});
    } finally {
      activeAccountReads -= 1;
      response.removeListener('close', disconnect);
    }
    return;
  }
  if (request.url?.startsWith('/v1/account/')) {
    json(response, 404, { error: 'not_found' }); return;
  }
  if (request.url === '/v1/telemetry/session-summary') {
    if (request.method !== 'POST') { json(response, 405, { error: 'method_not_allowed' }, { Allow: 'POST' }); return; }
    if (Number(request.headers['content-length']) > BODY_LIMIT) { json(response, 413, { error: 'body_too_large' }); return; }
    // A per-request deadline also bounds slow trickles between socket timeouts.
    const deadline = setTimeout(() => request.destroy(), 5000);
    deadline.unref();
    try {
      let bytes = 0;
      // The default async iterator destroys the stream on an early return, which
      // can reset the connection before a 413 reaches the client.
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > BODY_LIMIT) { json(response, 413, { error: 'body_too_large' }); return; }
      }
    } finally { clearTimeout(deadline); }
    json(response, 503, { error: 'telemetry_ingestion_not_configured' }); return;
  }
  json(response, 404, { error: 'not_found' });
}

const api = createServer((request, response) => {
  // EventEmitter does not await an async request listener. Explicitly handle
  // rejection so an aborted upload cannot become an unhandled rejection.
  void handle(request, response).catch(() => {
    if (request.destroyed || response.destroyed) return;
    if (response.headersSent) { response.destroy(); return; }
    json(response, 400, { error: 'invalid_request' });
  });
});
api.setTimeout(10000);
api.requestTimeout = 5000;
api.headersTimeout = 5000;
api.maxHeadersCount = 32;
return api;
}

// Production secrets are never needed: this boundary uses the caller's access
// token and a public project key. Invalid or incomplete config fails startup.
const configured = Boolean(process.env.LJ_SUPABASE_URL || process.env.LJ_SUPABASE_PUBLISHABLE_KEY);
export const server = createApiServer({ accountReader: configured ? createAccountReader({
  url: process.env.LJ_SUPABASE_URL ?? '', publishableKey: process.env.LJ_SUPABASE_PUBLISHABLE_KEY ?? '',
}) : undefined });
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => console.log(`League Jarvis API boundary: http://${HOST}:${PORT}`));
  process.once('SIGINT', () => server.close());
}
