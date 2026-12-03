import type { GameState, Transition } from './contracts.ts';

/** Single session, bounded state; a new session needs an explicit new detector. */
export class EventDetector {
  #previous: GameState | null = null;
  #seen = new Map<number, string>();
  ingest(state: GameState): Transition[] {
    const previous = this.#previous;
    if (previous && state.sessionId !== previous.sessionId) throw new Error('Session boundary requires a new detector');
    if (previous && (state.sequence <= previous.sequence || state.capturedAtMs < previous.capturedAtMs || state.gameTimeSeconds < previous.gameTimeSeconds)) throw new Error('Out-of-order observation');
    if (previous && (state.patch !== previous.patch || state.featureVersion !== previous.featureVersion)) throw new Error('Version boundary requires a new detector');
    if (previous && state.activePlayerId !== previous.activePlayerId) throw new Error('Player perspective changed');
    if (previous && state.players.length !== previous.players.length) throw new Error('Roster changed');
    if (previous) {
      const beforeById = new Map(previous.players.map(player => [player.id, player]));
      for (const player of state.players) {
        const before = beforeById.get(player.id);
        if (!before || before.champion !== player.champion || before.team !== player.team) throw new Error('Roster changed');
      }
    }
    for (const event of state.events) {
      if (this.#seen.has(event.id) && this.#seen.get(event.id) !== JSON.stringify(event)) throw new Error('Conflicting event history');
    }
    const result: Transition[] = [];
    const emit = (kind: Transition['kind'], playerId: string | null, detail: string, key: string) => result.push({
      id: `${state.sessionId}:${state.sequence}:${key}`, sessionId: state.sessionId, sequence: state.sequence,
      gameTimeSeconds: state.gameTimeSeconds, kind, playerId, detail
    });
    if (previous && (state.capturedAtMs - previous.capturedAtMs > 2500 || state.sequence !== previous.sequence + 1 || state.gameTimeSeconds - previous.gameTimeSeconds > 2.5)) emit('observation_gap', null, 'Observation gap; intervening state is unknown', 'gap');
    for (const event of state.events) {
      if (!this.#seen.has(event.id)) {
        // Initial history is a baseline, not a burst of newly occurring events.
        if (previous) emit('observed_game_event', event.actorId, event.name, `event-${event.id}`);
        this.#seen.set(event.id, JSON.stringify(event));
      }
    }
    if (this.#seen.size > 20000) throw new Error('Session event budget exceeded');
    if (previous) for (const player of state.players) {
      const before = previous.players.find(p => p.id === player.id)!;
      if (before.level !== player.level) emit('level_changed', player.id, `${before.level} → ${player.level}`, `level-${player.id}`);
      if (before.isDead !== player.isDead) emit('life_state_changed', player.id, player.isDead ? 'dead' : 'alive', `life-${player.id}`);
    }
    this.#previous = structuredClone(state);
    return result;
  }
}
