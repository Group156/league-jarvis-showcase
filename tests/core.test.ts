import test from 'node:test';
import assert from 'node:assert/strict';
import { IdentityContext, normalizeLiveClient } from '../packages/core/src/live-client.ts';
import { EventDetector } from '../packages/core/src/events.ts';
import { InterventionEngine } from '../packages/core/src/intervention.ts';

function live(overrides: Record<string, unknown> = {}) {
  const player = (name: string, champion: string, team: 'ORDER'|'CHAOS') => ({
    summonerName: name, riotId: `${name}#TEST`, championName: champion, team, level: 5,
    isDead: false, respawnTimer: 0, scores: { kills: 0, deaths: 0, assists: 0, creepScore: 30 }
  });
  return {
    gameData: { gameTime: 300 },
    activePlayer: { summonerName: 'Player', riotId: 'Player#TEST', currentGold: 850,
      championStats: { currentHealth: 800, maxHealth: 1000 } },
    allPlayers: [player('Player', 'Ahri', 'ORDER'), player('Opponent', 'Annie', 'CHAOS')],
    events: { Events: [{ EventID: 0, EventName: 'GameStart', EventTime: 0 }] },
    ...overrides
  };
}
const context = { sessionId: 'session', sequence: 0, capturedAtMs: 1_000, patch: '16.18' } as const;

test('normalizes observed state while preserving unavailable facts as unknown', () => {
  const state = normalizeLiveClient(live(), context);
  assert.equal(state.activePlayerId, 'p0');
  assert.equal(state.players[1].champion, 'Annie');
  assert.equal(state.health.value, 800);
  assert.equal(state.position.evidence, 'unknown');
  assert.equal(state.enemyCooldowns.value, null);
  assert.deepEqual(state.events[0], { id: 0, name: 'GameStart', gameTimeSeconds: 0, actorId: null, subject: null });
});

test('normalizer rejects ambiguous names, inconsistent health, and duplicate event ids', () => {
  const duplicateNames = live({ allPlayers: [
    { summonerName: 'Player', riotId: 'same-a', championName: 'Ahri', team: 'ORDER', level: 5, isDead: false, respawnTimer: 0, scores: { kills: 0, deaths: 0, assists: 0, creepScore: 30 } },
    { summonerName: 'Player', riotId: 'same-b', championName: 'Annie', team: 'CHAOS', level: 5, isDead: false, respawnTimer: 0, scores: { kills: 0, deaths: 0, assists: 0, creepScore: 30 } }
  ] });
  assert.throws(() => normalizeLiveClient(duplicateNames, context), /Ambiguous player identity/);
  assert.throws(() => normalizeLiveClient(live({ activePlayer: { ...live().activePlayer, currentGold: -1 } }), context), /Invalid gold/);
  assert.throws(() => normalizeLiveClient(live({ events: { Events: [{ EventID: 1, EventName: 'x', EventTime: 1 }, { EventID: 1, EventName: 'y', EventTime: 2 }] } }), context), /Duplicate event id/);
});

test('normalizer rejects accessor and non-plain input objects', () => {
  const withGetter = live();
  Object.defineProperty(withGetter, 'gameData', { get: () => ({ gameTime: 1 }) });
  assert.throws(() => normalizeLiveClient(withGetter, context), /Invalid Live Client response/);
  assert.throws(() => normalizeLiveClient(Object.create(null), context), /Invalid gameData/);
});

test('normalizer redacts unknown event labels and stable identity survives reordered players', () => {
  const identity = new IdentityContext();
  const first = normalizeLiveClient(live({ events: { Events: [{ EventID: 1, EventName: 'Private account alice@example.com', EventTime: 1 }] } }), context, identity);
  assert.equal(first.events[0].name, 'unknown_event');
  const reversed = live({ gameData: { gameTime: 301 }, activePlayer: { ...live().activePlayer }, allPlayers: [live().allPlayers[1], live().allPlayers[0]], events: { Events: [{ EventID: 1, EventName: 'Private account alice@example.com', EventTime: 1 }] } });
  const second = normalizeLiveClient(reversed, { ...context, sequence: 1, capturedAtMs: 2_000 }, identity);
  assert.deepEqual(new Set(first.players.map(p => p.id)), new Set(second.players.map(p => p.id)));
  assert.equal(second.activePlayerId, first.activePlayerId);
});

test('normalizer rejects future events and duplicate identities', () => {
  assert.throws(() => normalizeLiveClient(live({ gameData: { gameTime: 10 }, events: { Events: [{ EventID: 1, EventName: 'GameStart', EventTime: 11 }] } }), { ...context, sequence: 0 }), /Invalid event time/);
  const duplicate = live({ allPlayers: [
    { ...live().allPlayers[0], riotId: 'same' }, { ...live().allPlayers[1], riotId: 'same', summonerName: 'Other' }
  ] });
  assert.throws(() => normalizeLiveClient(duplicate, context), /Ambiguous player identity/);
});

test('normalizer bounds identity aliases and drops arbitrary objective labels', () => {
  const oversized = live({ allPlayers: live().allPlayers.map((player, index) => index === 0 ? { ...player, summonerName: 'x'.repeat(129) } : player) });
  assert.throws(() => normalizeLiveClient(oversized, context), /Invalid player identity/);
  const state = normalizeLiveClient(live({ events: { Events: [
    { EventID: 1, EventName: 'DragonKill', EventTime: 1, DragonType: 'Alice123' },
    { EventID: 2, EventName: 'DragonKill', EventTime: 2, DragonType: 'Air' },
    { EventID: 3, EventName: 'TurretKilled', EventTime: 3, TurretKilled: 'Alice123' }
  ] } }), context);
  assert.equal(state.events[0].subject, null);
  assert.equal(state.events[1].subject, 'Air');
  assert.equal(state.events[2].subject, null);
});

test('event detector emits only transitions, preserves gaps, and rejects out-of-order input', () => {
  const detector = new EventDetector();
  const first = normalizeLiveClient(live(), context);
  assert.deepEqual(detector.ingest(first), []);
  const secondRaw = live({ gameData: { gameTime: 301 }, allPlayers: [
    { ...live().allPlayers[0], level: 6 }, live().allPlayers[1]
  ], events: { Events: [{ EventID: 0, EventName: 'GameStart', EventTime: 0 }, { EventID: 1, EventName: 'ChampionKill', EventTime: 301, KillerName: 'Player' }] } });
  const second = normalizeLiveClient(secondRaw, { ...context, sequence: 1, capturedAtMs: 4_000 });
  const transitions = detector.ingest(second);
  assert.deepEqual(transitions.map(t => t.kind), ['observation_gap', 'observed_game_event', 'level_changed']);
  assert.throws(() => detector.ingest(first), /Out-of-order observation/);
});

test('event detector marks sequence and game-time gaps even when wall clock is close', () => {
  const detector = new EventDetector();
  detector.ingest(normalizeLiveClient(live(), context));
  const next = normalizeLiveClient(live({ gameData: { gameTime: 310 } }), { ...context, sequence: 2, capturedAtMs: 1_100 });
  assert.equal(detector.ingest(next)[0].kind, 'observation_gap');
});

test('intervention engine stays silent for unknown, stale, unsupported, or overlapping estimates', () => {
  const state = normalizeLiveClient(live(), context);
  const engine = new InterventionEngine({ minConfidence: .8, minSupport: 10, minGain: .05, maxStateAgeMs: 1500, cooldownMs: 1000, maxPerMinute: 2 });
  assert.equal(engine.evaluate(state, [], 1000).reason, 'no_validated_model_proposal');
  assert.equal(new InterventionEngine({ minConfidence: .8, minSupport: 10, minGain: .05, maxStateAgeMs: 1500, cooldownMs: 1000, maxPerMinute: 2 }).evaluate(state, [], 3000).reason, 'stale_state');
  const proposal = {
    id: 'proposal', sessionId: 'session', stateSequence: 0, computedAtMs: 1000, expiresAtMs: 1200,
    baselineAction: 'fight', urgency: 1, interruptionCost: 0, phrase: 'Hold.',
    alternatives: [
      { action: 'fight', expectedValue: .4, lowerValue: .3, upperValue: .5, confidence: .99, support: 100 },
      { action: 'retreat', expectedValue: .93, lowerValue: .91, upperValue: .95, confidence: .99, support: 100 }
    ], provenance: { modelVersion: 'm1', calibrationVersion: 'c1', datasetVersion: 'd1', featureVersion: 'lcd-v1', patch: '16.18', evaluationStatus: 'passed' }
  } as const;
  const stateNow = normalizeLiveClient(live({ gameData: { gameTime: 301 } }), { ...context, sequence: 1, capturedAtMs: 2000 });
  assert.equal(engine.evaluate(stateNow, [proposal], 2000).reason, 'state_mismatch');
  const good = { ...proposal, stateSequence: 1, computedAtMs: 2000, expiresAtMs: 3200 };
  const decision = engine.evaluate(stateNow, [good], 2000);
  assert.equal(decision.wouldSpeak, true);
  assert.equal(decision.speak, false);
  assert.equal(decision.action, 'retreat');
});

test('intervention engine fails closed on malformed proposal objects', () => {
  const state = normalizeLiveClient(live(), context);
  const engine = new InterventionEngine();
  assert.equal(engine.evaluate(state, [null, { provenance: null }], 1_000).reason, 'invalid_proposal');
});

test('session perspective and active roster membership cannot silently change', () => {
  const identity = new IdentityContext();
  const detector = new EventDetector();
  detector.ingest(normalizeLiveClient(live(), context, identity));
  const next = live();
  next.activePlayer.summonerName = 'Opponent'; next.activePlayer.riotId = 'Opponent#TEST';
  const state = normalizeLiveClient(next, { ...context, sequence: 1, capturedAtMs: 2000 }, identity);
  assert.throws(() => detector.ingest(state), /perspective/);
  const missing = live(); missing.allPlayers = [missing.allPlayers[1]];
  assert.throws(() => normalizeLiveClient(missing, context, identity), /current roster/);
  assert.throws(() => normalizeLiveClient(live(), { ...context, patch: '1'.repeat(100000) + '.1' }), /patch/);
});
