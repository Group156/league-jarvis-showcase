import { readFile, writeFile, rename, mkdir, lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { replay } from '../../../packages/core/src/replay.ts';
import { IdentityContext, normalizeLiveClient } from '../../../packages/core/src/live-client.ts';
import { EventDetector } from '../../../packages/core/src/events.ts';
import { LiveClientTransport } from './transport.ts';

const [command,...args] = process.argv.slice(2);
async function ensurePrivateRuntimeDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('Capture directory must be a private, non-symlink directory');
  }
}
async function main() {
  if (command === 'replay') {
    if (args.length !== 1) throw new Error('Usage: npm run replay -- <file>');
    const bytes = await readFile(args[0]);
    if (bytes.length > 8 * 1024 * 1024) throw new Error('Replay exceeds 8 MiB diagnostic budget');
    const result = replay(JSON.parse(bytes.toString('utf8')));
    console.log(JSON.stringify({schemaVersion: result.schemaVersion, mode: result.mode, synthetic: result.synthetic, frames: result.frames, events: result.events, interventions: result.interventions, modelVersion: result.modelVersion,
      timeline: result.timeline.map(f => ({gameTimeSeconds: f.state.gameTimeSeconds, events: f.events, decisionReason: f.decision.reason}))}, null, 2));
    return;
  }
  if (command !== 'capture') throw new Error('Use replay <file> or capture --consent-local-recording [--ca file] [--patch X.Y] [--frames 600]');
  const allowed = new Set(['--consent-local-recording','--ca','--patch','--frames']);
  const options = new Map<string,string>();
  for (let i=0; i<args.length; i++) {
    const key=args[i];
    if (!allowed.has(key) || options.has(key)) throw new Error('Unknown or duplicate capture option');
    if (key === '--consent-local-recording') options.set(key,'true');
    else { const value=args[++i]; if (!value || value.startsWith('--')) throw new Error('Missing option value'); options.set(key,value); }
  }
  if (!options.has('--consent-local-recording')) throw new Error('Explicit local recording consent required');
  if (process.platform !== 'win32') throw new Error('Live capture requires the Windows machine running League; replay works here');
  const patch = options.get('--patch') ?? null;
  const maxFrames = Number(options.get('--frames') ?? 600);
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > 3600) throw new Error('Frames must be 1–3600');
  const transport = await LiveClientTransport.withCertificate(options.get('--ca'));
  const detector = new EventDetector();
  const identity = new IdentityContext();
  const sessionId = randomUUID();
  const frames: unknown[]=[]; let totalBytes=0; let failure: unknown=null;
  const abort = new AbortController();
  process.once('SIGINT',()=>abort.abort());
  const seenEvents = new Set<number>();
  try {
    for(let sequence=0;sequence<maxFrames && !abort.signal.aborted;sequence++) {
      const data=await transport.read(abort.signal);
      const capturedAtMs=Date.now();
      const state=normalizeLiveClient(data,{sessionId,sequence,capturedAtMs,patch},identity);
      const transitions=detector.ingest(state);
      // Reconstruct an allowlisted, pseudonymous replay record; never save the raw API response.
      const events=state.events.filter(e=>!seenEvents.has(e.id));
      state.events.forEach(e=>seenEvents.add(e.id));
      const frame={capturedAtMs,data:{gameData:{gameTime:state.gameTimeSeconds},activePlayer:{summonerName:state.activePlayerId,currentGold:state.currentGold.value,championStats:{currentHealth:state.health.value,maxHealth:state.maxHealth.value}},allPlayers:state.players.map(p=>({summonerName:p.id,championName:p.champion,team:p.team,level:p.level,isDead:p.isDead,respawnTimer:p.respawnSeconds,scores:{kills:p.kills,deaths:p.deaths,assists:p.assists,creepScore:p.cs}})),events:{Events:events.map(e=>({EventID:e.id,EventName:e.name,EventTime:e.gameTimeSeconds,KillerName:e.actorId,DragonType:e.subject}))}}};
      totalBytes+=Buffer.byteLength(JSON.stringify(frame));
      if(totalBytes>7*1024*1024) throw new Error('Local capture byte budget reached');
      frames.push(frame);
      console.log(JSON.stringify({frame:sequence,gameTimeSeconds:state.gameTimeSeconds,events:transitions.length,mode:'shadow',cloudUpload:false}));
      await delay(1000,undefined,{signal:abort.signal});
    }
  } catch(error) { if (!abort.signal.aborted) failure=error; }
  finally { transport.close(); }
  if(frames.length) {
    const runtime = resolve('runtime');
    await ensurePrivateRuntimeDirectory(runtime);
    const path=resolve(runtime,`capture-${sessionId}.json`);
    await writeFile(`${path}.tmp`,JSON.stringify({schemaVersion:1,kind:'live-client-observations',synthetic:false,sessionId,patch,frames}),{flag:'wx',mode:0o600});
    await rename(`${path}.tmp`,path);
    console.log(`Saved ${frames.length} pseudonymous observations to ${path}`);
  }
  if(failure) throw failure;
}
main().catch(error=>{ console.error(error instanceof Error ? error.message : 'Operation failed'); process.exitCode=1; });
