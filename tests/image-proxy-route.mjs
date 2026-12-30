import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
const base=process.env.ANYMANGA_TEST_URL??'http://127.0.0.1:3002';
const calls=[];let status=429;
const origin=createServer((req,res)=>{calls.push({method:req.method,url:req.url});if(req.method!=='HEAD'){res.writeHead(500);res.end('Image bytes must never be requested from PC');return}res.writeHead(status,{'retry-after':'17','x-anymanga-image-authorization':'allowed'});res.end()});
origin.listen(18080,'127.0.0.1');await once(origin,'listening');
try{
 const query=new URLSearchParams({url:'https://cdn.readdetectiveconan.com/file/mangap/fixture/1.png',format:'webp',delivery:'vercel'});
 for(const code of [429,401]){status=code;const r=await fetch(`${base}/api/manga/image?${query}`);assert.equal(r.status,code);if(code===429)assert.equal(r.headers.get('retry-after'),'17')}
 assert.equal(calls.length,2);assert(calls.every(r=>r.method==='HEAD'));
 for(const url of ['https://127.0.0.1/secret','https://www.mangaread.org/admin','https://cdn.readdetectiveconan.com.evil.test/file/mangap/1.png']){const r=await fetch(`${base}/api/manga/image?${new URLSearchParams({url})}`);assert.equal(r.status,400)}
 assert.equal(calls.length,2,'invalid targets reached PC authorization');
 const post=await fetch(`${base}/api/manga/image`,{method:'POST'});assert.equal(post.status,405);
 console.log('PASS actual Next route uses HEAD only, preserves auth/429 Retry-After and rejects invalid targets/methods before fetching');
}finally{origin.closeAllConnections();await new Promise(r=>origin.close(r))}
