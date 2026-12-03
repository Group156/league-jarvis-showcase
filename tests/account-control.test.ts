import assert from 'node:assert/strict';
import test from 'node:test';
import { openAccountControl } from '../apps/coach/src/account-control.ts';

const TOKEN = 'private_header.private_payload.private_signature';
const credentials = (accessToken = TOKEN) => Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'credentials', accessToken }) + '\n');
const command = (kind: string) => Buffer.from(JSON.stringify({ schemaVersion: 1, kind }) + '\n');
const settle = async () => { for (let index = 0; index < 12; index += 1) await Promise.resolve(); };
function pipe() {
  const queue: IteratorResult<Uint8Array>[] = [];
  let waiting: ((value: IteratorResult<Uint8Array>) => void) | undefined;
  let returned = 0;
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        next() { return new Promise(resolve => {
          const item = queue.shift();
          if (item) resolve(item); else waiting = resolve;
        }); },
        return() { returned += 1; return new Promise<IteratorResult<Uint8Array>>(() => {}); },
      };
    },
  };
  function send(value: IteratorResult<Uint8Array>) {
    if (waiting) { const resolve = waiting; waiting = undefined; resolve(value); }
    else queue.push(value);
  }
  return { source, write: (value: Uint8Array) => send({ done: false, value }), end: () => send({ done: true, value: undefined }), get returned() { return returned; } };
}
const publicError = (error: unknown) => error instanceof Error && error.message === 'account_control_unavailable'
  && !String(error.stack).includes(TOKEN);

test('fragmented parent credentials remain usable only while the channel stays open', async () => {
  const channel = pipe();
  const pending = openAccountControl(channel.source, new AbortController().signal);
  for (const byte of credentials()) channel.write(Uint8Array.of(byte));
  const control = await pending;
  assert.equal(await control.getAccessToken(new AbortController().signal), TOKEN);
  assert.equal(control.sessionSignal.aborted, false);
  assert.equal(control.localConsentSignal.aborted, false);
  control.close();
  assert.equal(control.sessionSignal.aborted, true);
  assert.equal(control.localConsentSignal.aborted, true);
  await assert.rejects(control.getAccessToken(new AbortController().signal), publicError);
  assert.equal(channel.returned, 1);
});

test('sign out and local revocation publish distinct permanent stop signals', async () => {
  for (const kind of ['sign_out', 'revoke_local_processing']) {
    const channel = pipe(); channel.write(credentials());
    const control = await openAccountControl(channel.source, new AbortController().signal);
    let unavailableAfterAbort: Promise<void> | undefined;
    control.localConsentSignal.addEventListener('abort', () => {
      unavailableAfterAbort = assert.rejects(control.getAccessToken(new AbortController().signal), publicError);
    });
    channel.write(command(kind)); await settle();
    assert.equal(control.localConsentSignal.aborted, true);
    assert.equal(control.sessionSignal.aborted, kind === 'sign_out');
    await unavailableAfterAbort;
    channel.write(credentials()); await settle();
    await assert.rejects(control.getAccessToken(new AbortController().signal), publicError);
  }
});

test('EOF invalidates credentials and never treats a closed pipe as an authenticated session', async () => {
  const channel = pipe(); channel.write(credentials());
  const control = await openAccountControl(channel.source, new AbortController().signal);
  channel.end(); await settle();
  assert.equal(control.sessionSignal.aborted, true);
  await assert.rejects(control.getAccessToken(new AbortController().signal), publicError);
  const empty = pipe(); empty.end();
  await assert.rejects(openAccountControl(empty.source, new AbortController().signal), publicError);
});

test('invalid first messages, extra fields, invalid UTF8, empty chunks and oversized credentials fail without exposing input', async () => {
  const inputs = [
    Buffer.from(TOKEN + '\n'),
    Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'credentials', accessToken: TOKEN, password: TOKEN }) + '\n'),
    credentials('not a JWT ' + TOKEN),
    credentials('a'.repeat(8190) + '.b.c'),
    Buffer.from([0xff, 10]),
    Buffer.alloc(0),
    Buffer.alloc(9 * 1024, 65),
    Buffer.alloc(16 * 1024 + 1, 65),
    command('sign_out'),
  ];
  for (const input of inputs) {
    const channel = pipe(); channel.write(input);
    await assert.rejects(openAccountControl(channel.source, new AbortController().signal), publicError);
    assert.equal(channel.returned, 1);
  }
});

test('duplicate credentials, malformed/trailing messages and truncated command close a ready channel', async () => {
  for (const suffix of [credentials(), command('refresh'), Buffer.from('\n'), Buffer.from(TOKEN + '\n'), Buffer.from('{"schemaVersion":1')]) {
    const channel = pipe(); channel.write(credentials());
    const control = await openAccountControl(channel.source, new AbortController().signal);
    channel.write(suffix); channel.end(); await settle();
    assert.equal(control.sessionSignal.aborted, true);
    await assert.rejects(control.getAccessToken(new AbortController().signal), publicError);
  }
});

test('same-chunk invalidation is published before the ready consumer can launch', async () => {
  const channel = pipe(); channel.write(Buffer.concat([credentials(), credentials()]));
  const control = await openAccountControl(channel.source, new AbortController().signal);
  assert.equal(control.sessionSignal.aborted, true);
  await assert.rejects(control.getAccessToken(new AbortController().signal), publicError);
});

test('first credential deadline cancels an unresponsive iterator and late credentials cannot resurrect it', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const channel = pipe();
  const pending = openAccountControl(channel.source, new AbortController().signal);
  const rejection = assert.rejects(pending, publicError);
  await settle();
  context.mock.timers.tick(10_000);
  await rejection;
  assert.equal(channel.returned, 1);
  channel.write(credentials()); await settle();
  assert.equal(channel.returned, 1);
});

test('external cancellation interrupts initial and established reads without waiting for iterator cleanup', async () => {
  for (const established of [false, true]) {
    const channel = pipe(); const external = new AbortController();
    if (established) channel.write(credentials());
    const pending = openAccountControl(channel.source, external.signal);
    const control = established ? await pending : undefined;
    const rejection = established ? undefined : assert.rejects(pending, publicError);
    external.abort(TOKEN);
    if (control) {
      assert.equal(control.sessionSignal.aborted, true);
      await assert.rejects(control.getAccessToken(new AbortController().signal), publicError);
    }
    await rejection;
    assert.equal(channel.returned, 1);
  }
  const external = new AbortController(); external.abort(TOKEN);
  await assert.rejects(openAccountControl(pipe().source, external.signal), publicError);
});

test('token retrieval respects caller cancellation and queued close', async () => {
  const channel = pipe(); channel.write(credentials());
  const control = await openAccountControl(channel.source, new AbortController().signal);
  const caller = new AbortController();
  const retrieval = control.getAccessToken(caller.signal);
  caller.abort(TOKEN);
  await assert.rejects(retrieval, publicError);
  assert.equal(await control.getAccessToken(new AbortController().signal), TOKEN);
  const closing = control.getAccessToken(new AbortController().signal);
  control.close();
  await assert.rejects(closing, publicError);
});

test('secret-bearing source exceptions are replaced with a fixed public error', async () => {
  const source: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]() { throw new Error(TOKEN); } };
  await assert.rejects(openAccountControl(source, new AbortController().signal), publicError);
  const rejecting: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]() {
    return { next: () => Promise.reject(new Error(TOKEN)), return() { throw new Error(TOKEN); } };
  } };
  await assert.rejects(openAccountControl(rejecting, new AbortController().signal), publicError);
});
