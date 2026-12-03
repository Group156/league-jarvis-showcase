import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { replay } from '../packages/core/src/replay.ts';

const binary = resolve(process.argv[2] ?? `apps/windows-host/target/debug/league-jarvis-host${process.platform === 'win32' ? '.exe' : ''}`);
const fixture = JSON.parse(await readFile(new URL('../fixtures/synthetic-session.json', import.meta.url), 'utf8'));
const directory = await mkdtemp(join(tmpdir(), 'lj-native-parity-'));
const run = args => spawnSync(binary, args, { encoding: 'utf8', timeout: 10000, maxBuffer: 20 * 1024 * 1024 });
let checked=0;
try {
  const status=run(['status']); assert.equal(status.status,0,status.stderr); assert.equal(JSON.parse(status.stdout).cloudUpload,false);
  for (const args of [['observe'],['observe','--consent-local-processing','--samples','0'],['observe','--consent-local-processing','--url','https://example.com']]) assert.notEqual(run(args).status,0);
  if (process.platform !== 'win32') assert.notEqual(run(['observe','--consent-local-processing','--samples','1']).status,0);
  const validCases = [
    ['baseline', ()=>{}],
    ['roster-order', input => input.frames.slice(1).forEach(frame=>frame.data.allPlayers.reverse())],
    ['unknown-event-redaction', input => input.frames.forEach(frame=>frame.data.events.Events.forEach(event=>{event.EventName='PRIVATE-RIOT-NAME';event.DragonType='PRIVATE-RIOT-NAME';}))],
    ['unknown-actor', input => input.frames.forEach(frame=>frame.data.events.Events.forEach(event=>{event.KillerName='unresolvable';}))],
    ['fractional-observations', input => input.frames.forEach(frame=>{frame.data.gameData.gameTime+=0.125;frame.data.activePlayer.currentGold+=0.5;})],
    ['extra-untrusted-fields', input=>{input.modelVersion='active-evil';input.speak=true;input.frames.forEach(frame=>{frame.data.position={x:1,y:2};frame.data.enemyCooldowns={R:0};});}],
  ];
  for (const [name, mutate] of validCases) {
    const input=structuredClone(fixture); mutate(input);
    const file=join(directory, `${name}.json`);await writeFile(file,JSON.stringify(input));
    const native=run(['replay',file]);assert.equal(native.status,0,`${name}: ${native.stderr}`);
    const result=JSON.parse(native.stdout);
    assert.deepEqual(result.states,replay(input).timeline.map(frame=>frame.state),name);
    assert.equal(result.speak,false);assert.equal(result.cloudUpload,false);checked++;
  }
  const invalidCases = [
    ['oversized-patch', input=>{input.patch='1'.repeat(100000)+'.1';}],
    ['perspective-switch', input=>{const frame=input.frames[1];const other=frame.data.allPlayers[1];frame.data.activePlayer.riotId=other.riotId;frame.data.activePlayer.summonerName=other.summonerName;}],
    ['schema', input=>{input.schemaVersion=2;}],
    ['time-reversal', input=>{input.frames[1].capturedAtMs=0;}],
    ['future-event', input=>{input.frames[0].data.events.Events=[{EventID:123,EventName:'GameStart',EventTime:999999}];}],
    ['duplicate-player', input=>{input.frames[0].data.allPlayers.push(input.frames[0].data.allPlayers[0]);}],
    ['inconsistent-health', input=>{input.frames[0].data.activePlayer.championStats.currentHealth=1e8;}],
    ['roster-change', input=>{input.frames[1].data.allPlayers[0].championName='Changed';}],
    ['conflicting-history', input=>{input.frames[1].data.events.Events=[{EventID:999,EventName:'MinionSpawn',EventTime:1}];input.frames[2].data.events.Events=[{EventID:999,EventName:'GameStart',EventTime:1}];}],
  ];
  for (const [name,mutate] of invalidCases) {
    const input=structuredClone(fixture);mutate(input);assert.throws(()=>replay(input),undefined,name);
    const file=join(directory,`${name}.json`);await writeFile(file,JSON.stringify(input));
    const result=run(['replay',file]);assert.notEqual(result.status,0,name);assert.equal(result.stdout,'',name);checked++;
  }
  console.log(`Native/reference contract parity passed (${checked} scenarios; consent, platform and option gates checked)`);
} finally { await rm(directory,{recursive:true,force:true}); }
