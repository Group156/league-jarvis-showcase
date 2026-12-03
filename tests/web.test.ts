import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';import {fileURLToPath} from 'node:url';import {server} from '../apps/web/server.mjs';
const port=4320;const base=`http://127.0.0.1:${port}`;test.before(()=>new Promise<void>(resolve=>server.listen(port,'127.0.0.1',resolve)));test.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
test('web shell includes product surfaces',async()=>{const html=await readFile(fileURLToPath(new URL('../apps/web/index.html',import.meta.url)),'utf8');for(const marker of ['data-page="overview"','data-page="matches"','data-page="coach"','data-page="settings"','data-action="onboarding"','data-action="export"','data-action="revoke"'])assert.ok(html.includes(marker),marker)});
test('web server serves assets with security headers',async()=>{const page=await fetch(`${base}/`);assert.equal(page.status,200);assert.match(await page.text(),/League Jarvis/);assert.match(page.headers.get('content-security-policy')??'',/script-src 'self'/);const js=await fetch(`${base}/app.mjs`);assert.equal(js.status,200);assert.match(await js.text(),/function route/);assert.equal((await fetch(`${base}/missing`)).status,404)});

import { loadPreview, savePreview, clearPreview, exportPreview } from '../apps/web/app.mjs';
function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
}
test('preview preferences survive reload and export contains only preview settings', () => {
  const storage = memoryStorage();
  const saved = savePreview(storage, { displayName: '  Example Player  ', recordingExample: true, accountToken: 'must-not-persist', consent: true });
  assert.deepEqual(loadPreview(storage), { displayName: 'Example Player', recordingExample: true });
  const exported = exportPreview(saved);
  assert.equal(exported.kind, 'browser_preview_settings');
  assert.deepEqual(exported.settings, saved);
  assert.equal(JSON.stringify(exported).includes('must-not-persist'), false);
  assert.match(exported.note, /No account data or collector captures/);
});
test('legacy demo consent never authorizes preview recording and clear affects only preview keys', () => {
  const storage = memoryStorage();
  storage.setItem('lj-local-consent', 'true');
  storage.setItem('unrelated-setting', 'keep');
  assert.equal(loadPreview(storage).recordingExample, false);
  savePreview(storage, { displayName: 'Example', recordingExample: true });
  assert.deepEqual(clearPreview(storage), { displayName: 'Player', recordingExample: false });
  assert.deepEqual(loadPreview(storage), { displayName: 'Player', recordingExample: false });
  assert.equal(storage.getItem('lj-local-consent'), null);
  assert.equal(storage.getItem('unrelated-setting'), 'keep');
});
test('corrupt or unavailable preview storage fails safely without claiming a successful save', () => {
  const storage = memoryStorage();
  storage.setItem('lj-preview-settings-v1', 'invalid JSON');
  assert.deepEqual(loadPreview(storage), { displayName: 'Player', recordingExample: false });
  assert.deepEqual(loadPreview(undefined), { displayName: 'Player', recordingExample: false });
  assert.throws(() => savePreview({ setItem() { throw new Error('quota'); } }, { displayName: 'Example' }), /quota/);
  assert.throws(() => clearPreview({ removeItem() { throw new Error('blocked'); } }), /blocked/);
});
