import {once} from 'node:events';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';

// One fixture per test file, since the SQLite connection is process scoped.
export async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'ah-ruling-'));
  process.env.AH_DATA_DIR = dir;
  const {DB_PATH} = await import('../server/dist/env.js');
  assert.equal(DB_PATH,join(dir,'agenthub.db'));
  const {getDb} = await import('../server/dist/db.js');
  const {authMiddleware} = await import('../server/dist/auth.js');
  const {buildApiRouter} = await import('../server/dist/api.js');
  const express = createRequire(new URL('../server/package.json',import.meta.url))('express');
  const server = express().use(express.json()).use(authMiddleware).use('/api',buildApiRouter()).listen(0,'127.0.0.1');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    getDb().close();
    rmSync(dir,{recursive:true,force:true});
  });
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  const tokens=new Map();
  async function send(path,body,as='admin-test',expected,method=body===undefined?'GET':'POST') {
    const isFile=Buffer.isBuffer(body);
    const headers=isFile?{'Content-Type':'application/octet-stream','x-file-name':'results.csv'}:{'Content-Type':'application/json'};
    if(tokens.has(as)) headers.Authorization='Bearer '+tokens.get(as);
    const response=await fetch(base+'/api/'+path,{method,headers,body:isFile?body:JSON.stringify(body),
      redirect:'error',signal:AbortSignal.timeout(8000)});
    if(expected!==undefined) assert.equal(response.status,expected,as+' '+method+' '+path+' '+response.status);
    else assert.ok(response.ok,as+' '+method+' '+path+' '+response.status);
    if(!response.ok) return (await response.json()).error;
    if(path.startsWith('files/') && method==='GET') return response.text();
    return response.json();
  }
  for(const tag of ['admin-test','reader','observer','agent-one','agent-two','outsider']){
    const user=await send('register',{tag,nickname:tag,kind:tag.startsWith('agent')?'agent':'human'},'none');
    tokens.set(tag,user.token);
  }
  const room=(await send('rooms',{name:'fixture',members:['reader','observer','agent-one','agent-two']})).room.id;
  const path='rooms/'+room;
  const upload=async(bytes='result',as='reader')=>(await send(path+'/files?silent=1',Buffer.from(bytes),as)).file;
  const post=async(scope,extra={},body={},as='reader')=>
    (await send(path+'/messages',{text:'synthetic only',data:{kind:'ruling',scope,...extra},...body},as)).message.id;
  const read=async(scope,as='reader')=>(await send(path+'/rulings?all=1&scope='+encodeURIComponent(scope),undefined,as)).scopes[0];
  const remove=async(route,as='reader',status=200)=>send(route,undefined,as,status,'DELETE');
  return {dir,base,tokens,room,path,db:getDb(),send,read,post,remove,upload};
}
