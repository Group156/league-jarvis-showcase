const $=id=>document.getElementById(id);
let current=null;
const set=(id,value)=>{$(id).textContent=String(value);};
async function inspect(text){
  if(new TextEncoder().encode(text).length>8*1024*1024)throw new Error('Capture exceeds the 8 MiB diagnostic limit.');
  const response=await fetch('/replay',{method:'POST',headers:{'Content-Type':'application/json'},body:text});
  const result=await response.json();if(!response.ok)throw new Error(result.error??'Could not inspect this capture.');
  current=result;set('frames',result.frames);set('events',result.events);
  $('frame').max=String(result.frames-1);$('frame').value='0';$('frame').disabled=false;
  set('status',result.synthetic?'Synthetic session loaded. These observations demonstrate software behavior, not coaching accuracy.':'Local capture loaded. Raw file contents are processed in memory and are not saved by this inspector.');
  render();
}
function render(){
  const index=Number($('frame').value);const entry=current.timeline[index];const state=entry.state;
  set('frame-label',`${index+1} / ${current.frames} · ${state.gameTimeSeconds.toFixed(1)}s`);
  set('patch',state.patch===null?'Patch unknown':`Patch ${state.patch}${current.synthetic?' · synthetic':''}`);
  $('players').replaceChildren(...state.players.map(player=>{const tr=document.createElement('tr');for(const text of [player.id,player.champion,player.team,player.level,`${player.kills} / ${player.deaths} / ${player.assists}`,player.cs,player.isDead?'Dead':'Alive']){const td=document.createElement('td');td.textContent=String(text);tr.append(td);}return tr;}));
  set('health',`${state.health.value} / ${state.maxHealth.value}`);
  set('decision',entry.decision.reason==='unknown_patch'?'Silent: the patch is unknown. Patch-sensitive predictions are ineligible.':'Silent: no validated model supplied an action estimate. Live delivery remains disabled.');
  const events=current.timeline.slice(0,index+1).flatMap(f=>f.events);
  $('timeline').replaceChildren(...events.map(event=>{const li=document.createElement('li');const time=document.createElement('small');time.textContent=`${event.gameTimeSeconds.toFixed(1)}s`;const detail=document.createElement('span');detail.textContent=`${event.kind.replaceAll('_',' ')} · ${event.detail}`;li.append(time,detail);return li;}));
  if(!events.length){const li=document.createElement('li');li.textContent='Initial observation establishes the baseline.';$('timeline').append(li);}
}
async function run(task){$('sample').disabled=true;try{await task();}catch(error){set('status',error.message??'Invalid replay');}finally{$('sample').disabled=false;}}
$('sample').addEventListener('click',()=>run(async()=>{const r=await fetch('/sample');await inspect(await r.text());}));
$('file').addEventListener('change',()=>run(async()=>{const file=$('file').files[0];if(!file)return;if(file.size>8*1024*1024)throw new Error('Capture exceeds the 8 MiB diagnostic limit.');await inspect(await file.text());}));
$('frame').addEventListener('input',render);
