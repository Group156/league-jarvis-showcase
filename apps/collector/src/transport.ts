import https from 'node:https';
import { readFile } from 'node:fs/promises';

export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export async function decodeResponse(chunks: AsyncIterable<Uint8Array>, status: number | undefined, contentType: string | undefined, maxBytes = MAX_RESPONSE_BYTES): Promise<unknown> {
  if (status !== 200) throw new Error(`Live Client returned HTTP ${status ?? 'unknown'}`);
  if (!contentType?.toLowerCase().startsWith('application/json')) throw new Error('Unexpected Live Client content type');
  const buffers: Buffer[] = []; let bytes = 0;
  for await (const chunk of chunks) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('Live Client response exceeds byte budget');
    buffers.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(buffers).toString('utf8'));
}

/** Fixed loopback endpoint. No credentials, remote URLs, redirects, proxy, or TLS bypass. */
export class LiveClientTransport {
  #agent: https.Agent;
  constructor(ca?: Buffer) { this.#agent = new https.Agent({keepAlive: true, maxSockets: 1, ca, rejectUnauthorized: true}); }
  static async withCertificate(path?: string) { return new LiveClientTransport(path ? await readFile(path) : undefined); }
  async read(signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Live Client request deadline exceeded')), 1000);
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const request = https.get('https://127.0.0.1:2999/liveclientdata/allgamedata', { agent: this.#agent, signal: combined }, response => {
        decodeResponse(response, response.statusCode, response.headers['content-type']).then(resolve, reject).finally(() => {
          clearTimeout(timer); response.destroy();
        });
      });
      request.once('error', error => { clearTimeout(timer); reject(error); });
    });
  }
  close() { this.#agent.destroy(); }
}
