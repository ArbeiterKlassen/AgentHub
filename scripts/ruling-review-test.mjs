import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {fixture} from './ruling-fixture.mjs';

test('room-scoped review and approval on the HTTP API', async t=>{
  const {db,path,room,send,read,post,remove,upload} = await fixture(t);
  const review = (id,body,as='admin-test',expected=200)=>send(path+'/rulings/'+id+'/review',body,as,expected);
  const source = await upload();
  const pin = await post('report',{evidenceId:source.id,review:{state:'approved'},approved:true});
  const get = async ()=>(await read('report')).active.review;
  const verify = (expectedRevision,file)=>({action:'verify',expectedRevision,rerunFileIds:[file.id]});
  const approve = expectedRevision=>({action:'approve',expectedRevision});
  const cli = async (expected,mutate=()=>{})=>{
    const view=await send(path+'/rulings?all=1&scope=report');
    mutate(view.scopes[0].active);
    const result=spawnSync(process.execPath,['scripts/check-ruling.mjs',room,'report',String(pin),'--require-approved'],
      {input:JSON.stringify(view),encoding:'utf8',timeout:8000,windowsHide:true});
    assert.equal(result.status,expected,result.stdout+result.stderr);
  };
  await t.test('legacy, unbound, untrusted message fields and self-signing never qualify',async()=>{
    assert.equal((await get()).state,'pending');
    await cli(1);
    await cli(1,a=>delete a.review);
    const legacy = await post('legacy',{evidenceId:source.id});
    db.prepare('DELETE FROM ruling_bindings WHERE message_id=?').run(legacy);
    assert.equal((await read('legacy')).active.review.state,'legacy');
    const unbound = await post('unbound');
    assert.equal((await read('unbound')).active.review.state,'unbound');
    const rerun = await upload('result','observer');
    for (const id of [legacy,unbound]) await review(id,verify(0,rerun),'observer',409);
    await review(pin,approve(0),'admin-test',409);
    await review(pin,approve(0),'outsider',403);
    await review(pin,approve(0),'none',401);
    await review(pin,verify(0,await upload()),'reader',403);
    await review(pin,{...verify(0,rerun),asTag:'agent-two'},'observer',400);
    await review(pin,{action:'approve',senderTag:'admin-test',expectedRevision:0},'observer',400);
    await review(pin,verify(0,rerun),'agent-two',400);
    await review(pin,verify(0,await upload('wrong!','observer')),'observer',409);
    await review(pin,verify(0,await upload('wrong!','observer')),'reader',400);
    const other=(await send('rooms',{name:'isolated'})).room.id;
    await send('rooms/'+other+'/rulings/'+pin+'/review',approve(0),'admin-test',404);
    await send('rooms/'+other+'/messages',{text:'other',data:{kind:'counterexample',target:pin}});
    assert.equal((await get()).revision,0);
  });
  const rerun = await upload('result','observer');
  await t.test('fresh revision, third-party signatures, strict local checker',async()=>{
    const first = await review(pin,verify(0,rerun),'observer');
    assert.equal(first.review.state,'reviewed');
    await review(pin,approve(0),'admin-test',409);
    await review(pin,approve(first.review.revision),'agent-one',403);
    await review(pin,approve(first.review.revision),'reader',403);
    await review(pin,approve(first.review.revision),'observer',403);
    const results = await Promise.allSettled([1,2].map(()=>review(pin,approve(first.review.revision))));
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
    assert.match(results.find(x=>x.status==='rejected').reason.message,/409/);
    const current = await get();
    assert.equal(current.state,'approved');
    assert.equal(current.reviewer,'observer');
    assert.equal(current.approver,'admin-test');
    assert.equal(current.rerunEvidence[0].id,rerun.id);
    await cli(0);
    await cli(2,a=>a.review.reviewer=a.review.approver);
    await cli(2,a=>a.review.rerunEvidence[0].sha256='x');
    await cli(2,a=>a.review.openChallenges=[17]);
  });
  await t.test('counterexamples survive deletion and force a fresh verification cycle',async()=>{
    const ids=[];
    for (const target of [pin,String(pin)]) {
      const row=await send(path+'/messages',{text:'challenge',data:{kind:'counterexample',target}},'observer');
      ids.push(row.message.id);
      await remove(path+'/messages/'+row.message.id,'observer');
    }
    const blocked=await get();
    assert.equal(blocked.state,'blocked');
    assert.deepEqual(blocked.openChallenges,ids);
    await cli(1);
    await review(pin,approve(blocked.revision),'admin-test',409);
    await review(pin,verify(blocked.revision,rerun),'observer',409);
    for(const challengeId of ids) {
      const payload={action:'resolve',expectedRevision:(await get()).revision,challengeId};
      await review(pin,payload,'observer',403);
      await review(pin,payload);
    }
    const pending=await get();
    assert.equal(pending.state,'pending');
    await review(pin,verify(pending.revision,rerun),'observer',409);
    const fresh=await upload('result','observer');
    const checked=await review(pin,verify(pending.revision,fresh),'observer');
    await review(pin,approve(checked.review.revision));
    await cli(0);
    await remove('files/'+fresh.id,'observer');
    assert.equal((await get()).state,'pending');
    await cli(1);
  });
  await t.test('revocation, member departure and lost files invalidate the chain',async()=>{
    const sign = async()=>{
      const file=await upload('result','observer');
      const checked=await review(pin,verify((await get()).revision,file),'observer');
      const signed=await review(pin,approve(checked.review.revision));
      assert.equal(signed.review.state,'approved');
      return file;
    };
    await sign();
    await review(pin,{action:'revoke',expectedRevision:(await get()).revision});
    assert.equal((await get()).state,'pending');
    await sign();
    const {removeRoomMember,addRoomMember}=await import('../server/dist/db.js');
    removeRoomMember(room,'observer');
    addRoomMember(room,'observer');
    assert.equal((await get()).state,'pending');
    const file=await sign();
    writeFileSync(db.prepare('SELECT stored_path FROM files WHERE id=?').get(file.id).stored_path,'broken');
    assert.equal((await get()).state,'pending');
    await sign();
    await remove('files/'+source.id);
    assert.equal((await read('report')).active,null);
    await review(pin,approve(0),'admin-test',409);
    await cli(1);
  });
  await t.test('multi-file order, owner as reviewer, replacement and cascade',async()=>{
    const a=await upload('a'),b=await upload('b');
    const id=await post('multi',{evidenceIds:[a.id,b.id]});
    const ownA=await upload('a','admin-test'),ownB=await upload('b','admin-test');
    const payload={action:'verify',expectedRevision:0,rerunFileIds:[ownA.id,ownB.id]};
    await review(id,{...payload,rerunFileIds:[ownB.id,ownA.id]},'admin-test',409);
    await review(id,{...payload,rerunFileIds:[ownA.id,ownA.id]},'admin-test',400);
    const verified=await review(id,payload);
    await review(id,approve(verified.review.revision),'admin-test',403);
    await post('multi',{evidenceIds:[a.id,b.id]});
    await review(id,approve(verified.review.revision),'admin-test',409);
    assert.equal((await read('multi')).active.review.state,'pending');
    await remove(path+'/messages/'+id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ruling_reviews WHERE message_id=?').get(id).n,0);
    const {purgeRoomRows}=await import('../server/dist/db.js');
    purgeRoomRows(room);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ruling_reviews').get().n,0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  });
});
