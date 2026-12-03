import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { IdentityContext, normalizeLiveClient } from '../packages/core/src/live-client.ts';
import { validateGameState } from '../packages/core/src/state-validation.ts';
import type { GameState } from '../packages/core/src/contracts.ts';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/synthetic-session.json', import.meta.url), 'utf8'));
function state(): GameState {
  return normalizeLiveClient(fixture.frames[0].data, { sessionId: fixture.sessionId, sequence: 0, capturedAtMs: fixture.frames[0].capturedAtMs, patch: fixture.patch });
}
function rejects(mutate: (value: GameState) => void, message?: RegExp): void {
  const value = state();
  mutate(value);
  assert.throws(() => validateGameState(value), message);
}
function freeze(value: unknown): void {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
}

test('state boundary round-trips all fixture frames and canonicalizes native JSON key order', () => {
  const identity = new IdentityContext();
  for (const [sequence, frame] of fixture.frames.entries()) {
    const original = normalizeLiveClient(frame.data, { sessionId: fixture.sessionId, sequence, capturedAtMs: frame.capturedAtMs, patch: fixture.patch }, identity);
    // serde_json sorts keys. Validation restores TS event ordering for history equality.
    const reorder = (value: unknown): unknown => Array.isArray(value) ? value.map(reorder) : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, reorder(child)])) : value;
    const validated = validateGameState(reorder(original));
    assert.deepEqual(validated, original);
    assert.equal(JSON.stringify(validated.events), JSON.stringify(original.events));
  }
});

test('state boundary returns fresh nested objects and never mutates frozen input', () => {
  const original = state();
  freeze(original);
  const result = validateGameState(original);
  assert.deepEqual(result, original);
  assert.notEqual(result, original);
  assert.notEqual(result.players, original.players);
  assert.notEqual(result.events, original.events);
  assert.notEqual(result.events[0], original.events[0]);
  for (const key of ['health', 'maxHealth', 'currentGold', 'position', 'enemyCooldowns'] as const) assert.notEqual(result[key], original[key]);
  result.players[0].champion = 'Changed';
  result.health.value = 1;
  assert.notEqual(result.players[0].champion, original.players[0].champion);
  assert.notEqual(result.health.value, original.health.value);
});

test('state boundary rejects extra fields at every object boundary without retaining raw identities', () => {
  for (const target of [(s: GameState) => s, (s: GameState) => s.players[0], (s: GameState) => s.events[0],
    (s: GameState) => s.health, (s: GameState) => s.maxHealth, (s: GameState) => s.currentGold, (s: GameState) => s.position, (s: GameState) => s.enemyCooldowns]) {
    rejects(s => Object.assign(target(s), { riotId: 'private@example.test#123' }), /fields/);
  }
  rejects(s => { s.players[0].id = 'private@example.test'; }, /ephemeral/);
  rejects(s => { s.events[0].name = 'private@example.test'; }, /event name/);
  rejects(s => { s.events[0].subject = 'private@example.test'; }, /event subject/);
  rejects(s => { s.events[0].actorId = 'private@example.test'; }, /ephemeral/);
});

test('state boundary rejects accessors, symbols, nonplain objects and malformed arrays without executing getters', () => {
  let calls = 0;
  rejects(s => { Object.defineProperty(s, 'players', { get() { calls++; return []; } }); });
  rejects(s => { Object.defineProperty(s.players[0], 'champion', { get() { calls++; return 'Ahri'; } }); });
  rejects(s => { Object.defineProperty(s.events, '0', { get() { calls++; return {}; } }); });
  assert.equal(calls, 0);
  rejects(s => { Object.assign(s, { [Symbol('secret')]: true }); });
  rejects(s => { Object.assign(s.events, { [Symbol('secret')]: true }); });
  rejects(s => { Object.defineProperty(s.health, 'secret', { value: 'private' }); });
  rejects(s => { Object.setPrototypeOf(s.health, { value: 100 }); });
  rejects(s => { Object.setPrototypeOf(s.players, Object.create(Array.prototype)); });
  rejects(s => { Object.assign(s.events, { privateAlias: 'private' }); });
  rejects(s => { delete s.players[0]; });
  rejects(s => { Object.defineProperty(s.players, '0', { value: s.players[0], enumerable: false }); });
  for (const invalid of [null, undefined, [], new Date(), 'state']) assert.throws(() => validateGameState(invalid));
});

test('state boundary requires exact schema, source, perspective and bounded session metadata', () => {
  for (const [key, values] of Object.entries({ schemaVersion: [2, '1'], featureVersion: ['other'], source: ['lcu'], perspective: ['spectator'],
    sessionId: ['', 'raw name', 'x'.repeat(81), 'a\n'], sequence: [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1],
    capturedAtMs: [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1], gameTimeSeconds: [-1, Infinity, 86400.1],
    patch: ['', '16', '16.18.1.2.3', '1'.repeat(33) + '.1', 16] })) {
    for (const value of values) rejects(s => { Object.assign(s, { [key]: value }); });
  }
  const valid = state(); valid.patch = null; valid.gameTimeSeconds = 86400;
  assert.equal(validateGameState(valid).patch, null);
});

test('state boundary enforces current roster membership, unique canonical IDs and player bounds', () => {
  rejects(s => { s.players = []; });
  rejects(s => { s.players = Array.from({ length: 11 }, (_, i) => ({ ...s.players[0], id: `p${i}` })); });
  rejects(s => { s.players[1].id = s.players[0].id; }, /Duplicate/);
  for (const id of ['p01', 'p-1', 'p32', 'p99999999999999999999']) rejects(s => { s.players[0].id = id; });
  rejects(s => { s.activePlayerId = 'p31'; }, /current roster/);
  rejects(s => { s.events[0].actorId = 'p31'; }, /current roster/);
  for (const [key, values] of Object.entries({ champion: ['', 'a'.repeat(101), 'bad\n'], team: ['NEUTRAL'], level: [0, 31, 1.2],
    isDead: [0, 'false'], respawnSeconds: [-1, 601, Infinity], kills: [-1, 10001, .2], deaths: [-1, 10001], assists: [-1, 10001], cs: [-1, 100001] })) {
    for (const value of values) rejects(s => Object.assign(s.players[0], { [key]: value }));
  }
  const valid = state(); valid.players[0].id = 'p31'; valid.activePlayerId = 'p31'; valid.events[0].actorId = 'p31';
  assert.equal(validateGameState(valid).events[0].actorId, 'p31');
});

test('state boundary bounds history and rejects duplicate, unsafe and future events', () => {
  rejects(s => { s.events = Array(20001).fill(s.events[0]); }, /events/);
  rejects(s => { s.events.push({ ...s.events[0] }); }, /Duplicate/);
  for (const id of [-1, .1, Infinity, Number.MAX_SAFE_INTEGER + 1]) rejects(s => { s.events[0].id = id; });
  for (const time of [-1, Infinity, 301]) rejects(s => { s.events[0].gameTimeSeconds = time; });
  const valid = state(); valid.events[0].subject = 'Air'; valid.events[0].name = 'unknown_event';
  assert.deepEqual(validateGameState(valid).events, valid.events);
});

test('state boundary accepts fractional observations but requires exact evidence and matching timestamps', () => {
  const valid = state(); valid.health.value = 12.5; valid.currentGold.value = .25; valid.gameTimeSeconds = 300.25;
  assert.deepEqual(validateGameState(valid), valid);
  for (const key of ['health', 'maxHealth', 'currentGold'] as const) {
    for (const [field, value] of [['evidence', 'estimated'], ['source', 'model'], ['observedAtMs', 0], ['confidence', .99], ['value', null], ['value', NaN], ['value', 1e8 + 1], ['value', -1]]) {
      rejects(s => Object.assign(s[key], { [field as string]: value }));
    }
  }
  rejects(s => { s.maxHealth.value = 0; });
  rejects(s => { s.health.value = s.maxHealth.value! + 1.01; }, /Inconsistent/);
  const tolerated = state(); tolerated.health.value = tolerated.maxHealth.value! + 1;
  assert.equal(validateGameState(tolerated).health.value, tolerated.health.value);
});

test('state boundary never accepts unsupported position or enemy cooldown knowledge', () => {
  for (const key of ['position', 'enemyCooldowns'] as const) {
    for (const [field, value] of [['evidence', 'observed'], ['source', 'riot-live-client'], ['observedAtMs', 0], ['confidence', 1], ['value', {}]]) {
      rejects(s => Object.assign(s[key], { [field as string]: value }));
    }
  }
});
