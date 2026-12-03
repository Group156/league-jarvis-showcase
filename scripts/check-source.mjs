import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const forbidden = [
  /OpenProcess|ReadProcessMemory|WriteProcessMemory|CreateRemoteThread/iu,
  /VirtualAllocEx|LoadLibraryA|DLL injection|Vanguard bypass/iu,
  /SendInput|mouse_event|keybd_event/iu,
  /\b(?:http|ws):\/\/(?:127\.0\.0\.1|localhost|\[::1\]):2999\b/iu,
  /127\.0\.0\.1:2999.*(?:http:|ws:)/iu
];
const allowed = new Set(['.ts', '.mjs', '.html']);
const ignored = new Set(['node_modules', '.git', 'runtime']);
const files = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (allowed.has(path.slice(path.lastIndexOf('.')))) files.push(path);
  }
}
await walk(root);
const findings = [];
for (const path of files.filter(path => !path.endsWith('/scripts/check-source.mjs'))) {
  const content = await readFile(path, 'utf8');
  for (const pattern of forbidden) if (pattern.test(content)) findings.push(`${relative(root, path)} matches ${pattern}`);
}
if (findings.length) { console.error(findings.join('\n')); process.exit(1); }
console.log(`source policy check passed (${files.length} files)`);
