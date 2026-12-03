import { boundedText, finite, integer, record } from './contracts.ts';
import type { Fact, GameState, GameEvent, Player } from './contracts.ts';

export type CaptureContext = { sessionId: string; sequence: number; capturedAtMs: number; patch: string | null };
const KNOWN_DRAGON_TYPES = new Set(['Air', 'Chemtech', 'Cloud', 'Earth', 'Elder', 'Fire', 'Hextech', 'Infernal', 'Mountain', 'Ocean', 'Water']);
/** Session-only identity resolver. Raw aliases never leave this process or enter a state/telemetry record. */
export class IdentityContext {
  #aliases = new Map<string, string>();
  #ambiguous = new Set<string>();
  #nextId = 0;
  resolve(raw: Record<string, unknown>): string {
    const aliases = [raw.riotId, raw.summonerName].filter((v): v is string => typeof v === 'string' && v.length > 0).map(v => boundedText(v, 'player identity', 128));
    const known = [...new Set(aliases.filter(alias => this.#aliases.has(alias) && !this.#ambiguous.has(alias)).map(alias => this.#aliases.get(alias)!))];
    if (known.length > 1) throw new Error('Conflicting player identity aliases');
    const id = known[0] ?? `p${this.#nextId++}`;
    for (const alias of aliases) {
      const previous = this.#aliases.get(alias);
      if (previous && previous !== id) { this.#aliases.delete(alias); this.#ambiguous.add(alias); }
      else if (!this.#ambiguous.has(alias)) this.#aliases.set(alias, id);
    }
    if (aliases.some(alias => this.#ambiguous.has(alias))) throw new Error('Ambiguous player identity');
    return id;
  }
  resolveActive(raw: Record<string, unknown>): string {
    const aliases = [raw.riotId, raw.summonerName].filter((v): v is string => typeof v === 'string' && v.length > 0).map(v => boundedText(v, 'player identity', 128));
    const known = [...new Set(aliases.filter(alias => this.#aliases.has(alias) && !this.#ambiguous.has(alias)).map(alias => this.#aliases.get(alias)!))];
    if (known.length !== 1) throw new Error('Cannot resolve active player');
    return known[0];
  }
}
/** Alias resolution is ephemeral. Never persist Riot names in normalised training trajectories. */
export function normalizeLiveClient(input: unknown, context: CaptureContext, identity = new IdentityContext()): GameState {
  boundedText(context.sessionId, 'sessionId');
  integer(context.sequence, 'sequence');
  integer(context.capturedAtMs, 'capturedAtMs');
  if (context.patch !== null && (typeof context.patch !== 'string' || context.patch.length > 32 || !/^\d+\.\d+(?:\.\d+){0,2}$/u.test(context.patch))) throw new Error('Invalid patch');
  const root = record(input, 'Live Client response');
  const game = record(root.gameData, 'gameData');
  const active = record(root.activePlayer, 'activePlayer');
  const stats = record(active.championStats, 'championStats');
  if (!Array.isArray(root.allPlayers) || root.allPlayers.length < 1 || root.allPlayers.length > 10) throw new Error('Invalid players');
  const players: Player[] = root.allPlayers.map(raw => {
    const p = record(raw, 'player');
    const score = record(p.scores, 'scores');
    const id = identity.resolve(p);
    if (p.team !== 'ORDER' && p.team !== 'CHAOS') throw new Error('Unsupported team');
    if (typeof p.isDead !== 'boolean') throw new Error('Invalid life state');
    return { id, champion: boundedText(p.championName, 'champion'), team: p.team,
      level: integer(p.level, 'level', 1, 30), isDead: p.isDead,
      respawnSeconds: finite(p.respawnTimer, 'respawnTimer', 0, 600),
      kills: integer(score.kills, 'kills', 0, 10000), deaths: integer(score.deaths, 'deaths', 0, 10000),
      assists: integer(score.assists, 'assists', 0, 10000), cs: integer(score.creepScore, 'creepScore', 0, 100000) };
  });
  if (new Set(players.map(player => player.id)).size !== players.length) throw new Error('Ambiguous player identity');
  const activeId = identity.resolveActive(active);
  if (!players.some(player => player.id === activeId)) throw new Error('Active player is not in current roster');
  const time = finite(game.gameTime, 'gameTime', 0, 86400);
  const sourceEvents = record(root.events, 'events').Events;
  if (!Array.isArray(sourceEvents) || sourceEvents.length > 20000) throw new Error('Invalid events');
  const eventIds = new Set<number>();
  const events: GameEvent[] = sourceEvents.map(raw => {
    const e = record(raw, 'event');
    const id = integer(e.EventID, 'event id');
    if (eventIds.has(id)) throw new Error('Duplicate event id');
    eventIds.add(id);
    const rawName = boundedText(e.EventName, 'event name', 64);
    const knownNames = new Set(['GameStart', 'MinionSpawn', 'ChampionKill', 'TurretKilled', 'InhibKilled', 'DragonKill', 'BaronKill', 'RiftHeraldKill', 'Multikill', 'Ace']);
    const name = knownNames.has(rawName) ? rawName : 'unknown_event';
    const actor = e.KillerName ?? e.Acer;
    let actorId: string | null = null;
    if (typeof actor === 'string') {
      try { actorId = identity.resolveActive({ summonerName: actor, riotId: actor }); } catch { actorId = null; }
    }
    // Preserve only the closed set of objective labels; arbitrary event strings may contain account names.
    const objective = e.DragonType;
    const subject = typeof objective === 'string' && KNOWN_DRAGON_TYPES.has(objective) ? objective : null;
    return { id, name, gameTimeSeconds: finite(e.EventTime, 'event time', 0, time), actorId, subject };
  });
  const fact = <T>(value: T): Fact<T> => ({ value, evidence: 'observed', source: 'riot-live-client', observedAtMs: context.capturedAtMs, confidence: 1 });
  const unknown = <T>(): Fact<T> => ({ value: null, evidence: 'unknown', source: 'unavailable', observedAtMs: context.capturedAtMs, confidence: 0 });
  const health = finite(stats.currentHealth, 'health', 0, 1e8);
  const maxHealth = finite(stats.maxHealth, 'max health', 1, 1e8);
  if (health > maxHealth + 1) throw new Error('Inconsistent health');
  return { schemaVersion: 1, featureVersion: 'lcd-v1', ...context, gameTimeSeconds: time,
    perspective: 'player', source: 'riot-live-client', activePlayerId: activeId, players, events,
    health: fact(health), maxHealth: fact(maxHealth), currentGold: fact(finite(active.currentGold, 'gold', 0, 1e8)),
    position: unknown(), enemyCooldowns: unknown() };
}
