import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type { createPkceAuth } from '../../../packages/account/src/pkce.ts';

type Auth = ReturnType<typeof createPkceAuth>;
export class DesktopLoginError extends Error {
  constructor() { super('desktop_login_unavailable'); this.name = 'DesktopLoginError'; }
}
const failure = () => new DesktopLoginError();
const CALLBACK = '/auth/callback';
const LIFETIME_MS = 300000;
const assets = new Map([['/', ['index.html', 'text/html; charset=utf-8']],
  ['/login.js', ['login.js', 'text/javascript; charset=utf-8']], ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/complete', ['complete.html', 'text/html; charset=utf-8']]]);

/** One loopback-bound email/PKCE attempt; no persistence and no token-facing browser API. */
export async function startDesktopLogin(options: { auth: Auth; signal: AbortSignal; port?: number }) {
  const port = options.port ?? 4322;
  if (!Number.isInteger(port) || port < 0 || port > 65535 || options.signal.aborted) throw failure();
  let launchSecret = randomBytes(32).toString('base64url');
  let state = randomBytes(32).toString('base64url');
  let verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const controller = new AbortController();
  const started = performance.now(); let phase = 'ready'; let requests = 0; let origin = '';
  let resolveResult!: (value: { accessToken: string; expiresAtMonotonicMs: number }) => void;
  let rejectResult!: (reason: Error) => void;
  const result = new Promise<{ accessToken: string; expiresAtMonotonicMs: number }>((resolve, reject) => {
    resolveResult = resolve; rejectResult = reject;
  });
  // The caller receives this after listen; early cancellation must not be unhandled.
  void result.catch(() => {});
  let sending: Promise<void> | undefined;
  let lifetime: ReturnType<typeof setTimeout> | undefined;
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  function close() {
    if (phase === 'closed') return;
    phase = 'closed'; launchSecret = ''; state = ''; verifier = '';
    controller.abort(); clearTimeout(lifetime); options.signal.removeEventListener('abort', close);
    rejectResult(failure());
    server.close(() => clearTimeout(cleanupTimer));
    server.closeIdleConnections();
    cleanupTimer = setTimeout(() => server.closeAllConnections(), 1000); cleanupTimer.unref();
  }
  function current() {
    if (controller.signal.aborted || (phase !== 'complete' && performance.now() - started >= LIFETIME_MS)) { close(); throw failure(); }
  }
  function send(response: ServerResponse, status: number, body: string, type = 'application/json; charset=utf-8') {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, { 'Content-Type': type }); response.end(body);
  }
  function validLaunch(request: IncomingMessage) {
    const supplied = request.headers['x-jarvis-launch'];
    return typeof supplied === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(supplied) && launchSecret.length === 43
      && timingSafeEqual(Buffer.from(supplied), Buffer.from(launchSecret)) && request.headers.origin === origin;
  }
  async function emailBody(request: IncomingMessage): Promise<string> {
    if (request.headers['content-type'] !== 'application/json') throw failure();
    const declared = request.headers['content-length'];
    if (declared && (!/^\d+$/u.test(declared) || Number(declared) > 1024)) throw failure();
    const buffer = Buffer.alloc(1024); let size = 0;
    const timer = setTimeout(() => request.destroy(), 2000);
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        if (size + chunk.length > buffer.length) throw failure();
        buffer.set(chunk, size); size += chunk.length;
      }
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
      if (!value || typeof value !== 'object' || Object.keys(value).length !== 1 || typeof value.email !== 'string') throw failure();
      return value.email;
    } finally { clearTimeout(timer); buffer.fill(0); }
  }
  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('Cache-Control', 'no-store'); response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff'); response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader('Connection', 'close');
    if (++requests > 1024) { send(response, 429, '{"error":"unavailable"}'); return; }
    current();
    if (request.headers.host !== new URL(origin).host || (request.url?.length ?? 0) > 4096) {
      send(response, 403, '{"error":"unavailable"}'); return;
    }
    if (request.url?.startsWith(CALLBACK) && request.method === 'GET') {
      const callback = new URL(request.url, origin);
      const keys = [...callback.searchParams.keys()];
      if (callback.pathname !== CALLBACK || keys.length !== 2 || !keys.includes('state') || !keys.includes('code')
        || callback.searchParams.get('state') !== state || !state
        || !/^[A-Za-z0-9_-]{1,2048}$/u.test(callback.searchParams.get('code') ?? '')) {
        send(response, 400, '{"error":"invalid_callback"}'); return;
      }
      if (phase === 'sending') { await sending; current(); }
      if (phase !== 'awaiting_callback') { send(response, 409, '{"error":"attempt_unavailable"}'); return; }
      phase = 'exchanging'; const exchangeStarted = performance.now();
      try {
        const session = await options.auth.exchange({ authCode: callback.searchParams.get('code')!, verifier }, controller.signal);
        current();
        // Guard even injected adapters: runtime output never trusts unvalidated credentials.
        if (typeof session.accessToken !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(session.accessToken)
          || session.accessToken.length > 8192 || !Number.isSafeInteger(session.expiresInSeconds)
          || session.expiresInSeconds < 1 || session.expiresInSeconds > 86400) throw failure();
        phase = 'complete'; clearTimeout(lifetime); verifier = ''; state = '';
        response.writeHead(303, { Location: '/complete' }); response.end();
        resolveResult({ accessToken: session.accessToken, expiresAtMonotonicMs: exchangeStarted + session.expiresInSeconds * 1000 });
      } catch { send(response, 400, '{"error":"sign_in_failed"}'); close(); }
      return;
    }
    if (request.method === 'POST' && ['/email', '/cancel'].includes(request.url ?? '')) {
      if (!validLaunch(request)) { send(response, 403, '{"error":"unavailable"}'); return; }
      if (request.url === '/cancel') { send(response, 200, '{"status":"cancelled"}'); close(); return; }
      let email: string;
      try { email = await emailBody(request); } catch { send(response, 400, '{"error":"invalid_request"}'); return; }
      current();
      if (phase !== 'ready') { send(response, 409, '{"error":"attempt_unavailable"}'); return; }
      phase = 'sending';
      try {
        sending = (async () => {
          await options.auth.requestEmail({ email, redirectTo: `${origin}${CALLBACK}?state=${state}`, challenge }, controller.signal);
          current(); phase = 'awaiting_callback';
        })();
        await sending;
        send(response, 200, '{"status":"check_email"}');
      } catch { send(response, 400, '{"error":"sign_in_failed"}'); close(); }
      return;
    }
    if (request.headers.origin && request.headers.origin !== origin) { send(response, 403, '{"error":"unavailable"}'); return; }
    const asset = request.method === 'GET' ? assets.get(request.url ?? '') : undefined;
    if (!asset || (request.url === '/complete' && phase !== 'complete')) { send(response, 404, '{"error":"not_found"}'); return; }
    send(response, 200, await readFile(new URL(`../public/${asset[0]}`, import.meta.url), 'utf8'), asset[1]);
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => send(response, 400, '{"error":"unavailable"}'));
  });
  server.maxConnections = 8; server.maxHeadersCount = 20;
  server.headersTimeout = 3000; server.requestTimeout = 3000; server.setTimeout(10000);
  lifetime = setTimeout(close, LIFETIME_MS);
  options.signal.addEventListener('abort', close, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { server.removeListener('error', failed); controller.signal.removeEventListener('abort', failed); };
      const failed = () => { cleanup(); reject(failure()); };
      server.once('error', failed);
      controller.signal.addEventListener('abort', failed, { once: true });
      server.listen({ port, host: '127.0.0.1', signal: controller.signal }, () => { cleanup(); resolve(); });
    });
    server.on('error', close);
    current();
    const address = server.address(); if (!address || typeof address === 'string') throw failure();
    origin = `http://127.0.0.1:${address.port}`;
    return { url: `${origin}/#${launchSecret}`, result, signal: controller.signal, close };
  } catch { close(); throw failure(); }
}
