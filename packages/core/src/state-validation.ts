import { boundedText, finite, integer, record } from './contracts.ts';
import type { Fact, GameEvent, GameState, Player } from './contracts.ts';

const EVENT_NAMES = new Set(['GameStart', 'MinionSpawn', 'ChampionKill', 'TurretKilled', 'InhibKilled', 'DragonKill', 'BaronKill', 'RiftHeraldKill', 'Multikill', 'Ace', 'unknown_event']);
const OBJECTIVES = new Set(['Air', 'Chemtech', 'Cloud', 'Earth', 'Elder', 'Fire', 'Hextech', 'Infernal', 'Mountain', 'Ocean', 'Water']);
const STATE_KEYS = ['schemaVersion', 'featureVersion', 'sessionId', 'sequence', 'capturedAtMs', 'gameTimeSeconds', 'patch', 'perspective', 'source', 'activePlayerId', 'players', 'events', 'health', 'maxHealth', 'currentGold', 'position', 'enemyCooldowns'];
const PLAYER_KEYS = ['id', 'champion', 'team', 'level', 'isDead', 'respawnSeconds', 'kills', 'deaths', 'assists', 'cs'];
const EVENT_KEYS = ['id', 'name', 'gameTimeSeconds', 'actorId', 'subject'];
const FACT_KEYS = ['value', 'evidence', 'source', 'observedAtMs', 'confidence'];

function exactObject(input: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  const value = record(input, label);
  const actual = Object.getOwnPropertyNames(value);
  if (actual.length !== keys.length || actual.some(key => !keys.includes(key)) ||
      Object.values(Object.getOwnPropertyDescriptors(value)).some(property => !property.enumerable)) throw new Error(`Invalid ${label} fields`);
  return value;
}

/** JSON arrays only: reject sparse arrays, accessors, inherited elements and extra data. */
function array(input: unknown, min: number, max: number, label: string): unknown[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length < min || input.length > max || Object.getOwnPropertySymbols(input).length) throw new Error(`Invalid ${label}`);
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Object.keys(descriptors).length !== input.length + 1) throw new Error(`Invalid ${label} fields`);
  for (let index = 0; index < input.length; index++) {
    const descriptor = descriptors[String(index)];
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) throw new Error(`Invalid ${label} element`);
  }
  return input;
}

function playerId(input: unknown): string {
  // Native normalization allocates at most 32 identities per session; aliases are forbidden.
  if (typeof input !== 'string' || !/^p(?:[0-9]|[12][0-9]|3[01])$/u.test(input)) throw new Error('Invalid ephemeral player id');
  return input;
}

function observed(input: unknown, capturedAtMs: number, label: string, min: number): Fact<number> {
  const fact = exactObject(input, FACT_KEYS, label);
  if (fact.evidence !== 'observed' || fact.source !== 'riot-live-client' || fact.observedAtMs !== capturedAtMs || fact.confidence !== 1) throw new Error(`Invalid ${label} evidence`);
  return { value: finite(fact.value, label, min, 1e8), evidence: 'observed', source: 'riot-live-client', observedAtMs: capturedAtMs, confidence: 1 };
}

function unavailable<T>(input: unknown, capturedAtMs: number, label: string): Fact<T> {
  const fact = exactObject(input, FACT_KEYS, label);
  if (fact.value !== null || fact.evidence !== 'unknown' || fact.source !== 'unavailable' || fact.observedAtMs !== capturedAtMs || fact.confidence !== 0) throw new Error(`Invalid ${label} evidence`);
  return { value: null, evidence: 'unknown', source: 'unavailable', observedAtMs: capturedAtMs, confidence: 0 };
}

/** Validate untrusted native-process JSON and return a fresh, canonical state.
 * This boundary accepts only facts produced by lcd-v1, never additional source claims.
 * Session continuity and event-history consistency remain the event detector's responsibility.
 */
export function validateGameState(input: unknown): GameState {
  const root = exactObject(input, STATE_KEYS, 'game state');
  if (root.schemaVersion !== 1 || root.featureVersion !== 'lcd-v1' || root.perspective !== 'player' || root.source !== 'riot-live-client') throw new Error('Unsupported game state provenance');
  if (typeof root.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/u.test(root.sessionId)) throw new Error('Invalid session id');
  const sessionId = root.sessionId;
  const sequence = integer(root.sequence, 'sequence');
  const capturedAtMs = integer(root.capturedAtMs, 'capture time');
  const gameTimeSeconds = finite(root.gameTimeSeconds, 'game time', 0, 86400);
  if (root.patch !== null && (typeof root.patch !== 'string' || root.patch.length > 32 || !/^\d+\.\d+(?:\.\d+){0,2}$/u.test(root.patch))) throw new Error('Invalid patch');
  const patch = root.patch as string | null;
  const roster = new Set<string>();
  const players: Player[] = array(root.players, 1, 10, 'players').map(input => {
    const player = exactObject(input, PLAYER_KEYS, 'player');
    const id = playerId(player.id);
    if (roster.has(id)) throw new Error('Duplicate player id');
    roster.add(id);
    if (player.team !== 'ORDER' && player.team !== 'CHAOS') throw new Error('Invalid player team');
    if (typeof player.isDead !== 'boolean') throw new Error('Invalid player life state');
    return { id, champion: boundedText(player.champion, 'champion', 100), team: player.team,
      level: integer(player.level, 'level', 1, 30), isDead: player.isDead,
      respawnSeconds: finite(player.respawnSeconds, 'respawn time', 0, 600),
      kills: integer(player.kills, 'kills', 0, 10000), deaths: integer(player.deaths, 'deaths', 0, 10000),
      assists: integer(player.assists, 'assists', 0, 10000), cs: integer(player.cs, 'cs', 0, 100000) };
  });
  const activePlayerId = playerId(root.activePlayerId);
  if (!roster.has(activePlayerId)) throw new Error('Active player is not in current roster');
  const eventIds = new Set<number>();
  const events: GameEvent[] = array(root.events, 0, 20000, 'events').map(input => {
    const event = exactObject(input, EVENT_KEYS, 'event');
    const id = integer(event.id, 'event id');
    if (eventIds.has(id)) throw new Error('Duplicate event id');
    eventIds.add(id);
    if (typeof event.name !== 'string' || !EVENT_NAMES.has(event.name)) throw new Error('Invalid event name');
    if (event.subject !== null && (typeof event.subject !== 'string' || !OBJECTIVES.has(event.subject))) throw new Error('Invalid event subject');
    const actorId = event.actorId === null ? null : playerId(event.actorId);
    if (actorId !== null && !roster.has(actorId)) throw new Error('Event actor is not in current roster');
    return { id, name: event.name, gameTimeSeconds: finite(event.gameTimeSeconds, 'event time', 0, gameTimeSeconds), actorId, subject: event.subject as string | null };
  });
  const health = observed(root.health, capturedAtMs, 'health', 0);
  const maxHealth = observed(root.maxHealth, capturedAtMs, 'max health', 1);
  if (health.value! > maxHealth.value! + 1) throw new Error('Inconsistent health');
  return { schemaVersion: 1, featureVersion: 'lcd-v1', sessionId, sequence, capturedAtMs, patch, gameTimeSeconds,
    perspective: 'player', source: 'riot-live-client', activePlayerId, players, events,
    health, maxHealth, currentGold: observed(root.currentGold, capturedAtMs, 'gold', 0),
    position: unavailable(root.position, capturedAtMs, 'position'), enemyCooldowns: unavailable(root.enemyCooldowns, capturedAtMs, 'enemy cooldowns') };
}
