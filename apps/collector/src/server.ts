import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = new URL('../../../',import.meta.url);
const routes = new Map([
  ['/', ['apps/inspector/index.html','text/html; charset=utf-8']],
  ['/inspector.mjs',['apps/inspector/inspector.mjs','text/javascript; charset=utf-8']],
  ['/style.css',['apps/inspector/style.css','text/css; charset=utf-8']],
  ['/sample',['fixtures/synthetic-session.json','application/json; charset=utf-8']]
]);
// TS core is run server-side. There is no remote URL fetch, upload persistence, account, or cloud service.
const {replay}=await import('../../../packages/core/src/replay.ts');
export const server=createServer(async(req,res)=>{
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  if(req.headers.host !== '127.0.0.1:4317') {res.writeHead(403);res.end('Invalid host');return;}
  const origin=req.headers.origin;
  if(origin && origin!=='http://127.0.0.1:4317') {res.writeHead(403);res.end('Invalid origin');return;}
  try {
    if(req.method==='POST' && req.url==='/replay') {
      if(origin!=='http://127.0.0.1:4317' || req.headers['content-type']!=='application/json') {res.writeHead(403);res.end('Local JSON requests only');return;}
      let bytes=0; const chunks:Buffer[]=[];
      for await(const chunk of req) { bytes+=chunk.length; if(bytes>8*1024*1024) {res.writeHead(413);res.end('Replay exceeds 8 MiB');return;} chunks.push(chunk); }
      const result=replay(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result));return;
    }
    const route=routes.get(req.url??'');
    if(req.method!=='GET' || !route) {res.writeHead(404);res.end('Not found');return;}
    const body=await readFile(new URL(route[0],root));
    res.setHeader('Content-Type',route[1]);res.end(body);
  } catch(error) {res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:error instanceof Error?error.message:'Invalid input'}));}
});
server.requestTimeout=5000;server.headersTimeout=5000;server.maxHeadersCount=32;
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  server.listen(4317,'127.0.0.1',()=>console.log('League Jarvis local replay inspector: http://127.0.0.1:4317'));
  process.once('SIGINT',()=>server.close());
}
