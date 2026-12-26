import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {cpSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {fixture} from './ruling-fixture.mjs';

function child(dir,room,code) {
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {getDb,findRoom,getFile} from './server/dist/db.js';
    import {readRulings} from './server/dist/rulings.js';
    import {removeFile} from './server/dist/files.js';
    const room=findRoom(process.argv[1]);
    const read=async scope=>(await readRulings(room,scope,true)).scopes[0];
    ${code}
    getDb().close();
  `,room],{env:{...process.env,AH_DATA_DIR:dir},encoding:'utf8',timeout:8000,windowsHide:true});
  assert.equal(result.status,0,result.stderr);
}

test('rulings survive migration, withdrawal, evidence loss and restart',async t=>{
  const {dir,room,path,db,send,read,post,remove,upload}=await fixture(t);
  const files='files/';
  const messages=path+'/messages';
  const stored=id=>db.prepare('SELECT stored_path FROM files WHERE id=?').get(id).stored_path;
  const v1=await upload();
  const v2=await upload('update');
  const base=await post('metrics',{evidenceId:v1.id},{files:[v1.id]});
  let state=await read('metrics');
  assert.equal(state.active.id,base);
  assert.equal(state.active.evidenceState,'verified');
  assert.deepEqual(state.active.evidence,[{id:v1.id,sha256:v1.sha256,version:1}]);
  assert.equal((await send(files+v1.id,undefined,'reader')),'result');
  assert.equal(v2.version,2);
  assert.equal(v2.previousId,v1.id);

  await t.test('reject wrong room, impersonation, missing or contradictory fields',async()=>{
    await send(path+'/rulings',undefined,'outsider',403);
    await send(messages,{text:'x',data:{kind:'ruling'}},'outsider',403);
    const foreign=(await send('rooms',{name:'other-room'})).room.id;
    const foreignFile=(await send('rooms/'+foreign+'/files?silent=1',Buffer.from('foreign'))).file.id;
    const bad=async (data,status=400,other={},as='reader')=>send(messages,{text:'x',data:{kind:'ruling',scope:'metrics',...data},...other},as,status);
    assert.equal(await bad({evidenceId:foreignFile}),await bad({evidenceId:'unknown'}));
    await bad({},400,{files:[foreignFile]});
    await bad({},403,{senderTag:'agent-two'},'agent-one');
    await bad({},403,{senderTag:'reader'},'admin-test');
    for(const input of [{scope:' x '},{scope:6},{status:'retractd'},{status:['active']},{evidenceIds:[]},
      {evidenceId:null},{status:'active',supersededBy:4},{supersededBy:-1}]) await bad(input);
    await remove(files+v1.id,'observer',403);
    assert.equal((await read('metrics')).active.id,base);
  });

  await t.test('same-size tampering, restored bytes, replaced row and deleted attachments',async()=>{
    const disk=stored(v1.id);
    writeFileSync(disk,'RESULT');
    assert.equal((await read('metrics')).reason,'evidence_unavailable');
    writeFileSync(disk,'result');
    assert.equal((await read('metrics')).active.id,base);
    db.prepare('UPDATE files SET version=3 WHERE id=?').run(v1.id);
    assert.equal((await read('metrics')).active,null);
    db.prepare('UPDATE files SET version=1 WHERE id=?').run(v1.id);
    await post('attachments',{},{files:[v1.id,v2.id]});
    await post('ids',{evidenceIds:[v1.id,v2.id]});
    const second=await post('metrics',{evidenceId:v2.id});
    assert.equal((await read('metrics')).active.id,second);
    await remove(files+v2.id);
    for(const scope of ['attachments','ids','metrics']){
      const invalid=await read(scope);
      assert.equal(invalid.active,null);
      assert.equal(invalid.reason,'evidence_unavailable');
      assert.equal(invalid.history.length,invalid.count);
    }
    await upload('update');
    assert.equal((await read('metrics')).active,null,'same-name reupload cannot substitute evidence');
    await remove(messages+'/'+second);
    assert.equal((await read('metrics')).reason,'deleted');
    assert.equal((await read('metrics')).active,null,'older version not resurrected');
    const fresh=await post('metrics',{evidenceId:v1.id});
    assert.equal((await read('metrics')).active.id,fresh);
  });

  await t.test('legacy views fail closed, recover older DB without altering old messages',async()=>{
    const id=await post('legacy');
    db.prepare('DELETE FROM ruling_bindings WHERE message_id=?').run(id);
    assert.equal((await read('legacy')).active.evidenceState,'unbound');
    db.prepare('UPDATE messages SET data=? WHERE id=?').run(JSON.stringify({kind:'ruling',scope:'legacy',status:'retractd'}),id);
    assert.equal((await read('legacy')).reason,'invalid_status');
    const legacy=join(dir,'legacy');
    const {mkdirSync}=await import('node:fs');
    mkdirSync(legacy);
    db.prepare('VACUUM INTO ?').run(join(legacy,'agenthub.db'));
    const {DatabaseSync}=await import('node:sqlite');
    const prior=new DatabaseSync(join(legacy,'agenthub.db'));
    prior.exec('DROP TRIGGER ruling_challenge; DROP TRIGGER ruling_departure; DROP TABLE ruling_reviews; DROP TRIGGER ruling_delete_barrier; DROP TRIGGER ruling_room_purge; DROP TABLE ruling_tombstones; DROP TABLE ruling_bindings;');
    prior.close();
    child(legacy,room,`assert.equal((await read('legacy')).reason,'invalid_status');assert.equal(getDb().prepare('SELECT count(*) AS n FROM ruling_bindings').get().n,0)`);
  });

  await t.test('submission and binding rollback together, withdrawal survives physical deletion and process restart',async()=>{
    db.exec("CREATE TRIGGER simulated_disk_error BEFORE INSERT ON ruling_bindings BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    const {insertMessage,getMessage}=await import('../server/dist/db.js');
    assert.throws(()=>insertMessage({...getMessage(base),text:'do not persist'},{actor:'reader',actorCreated:1,evidence:[]}),/fixture/);
    db.exec('DROP TRIGGER simulated_disk_error');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text='do not persist'").get().n,0);
    await post('withdraw');
    const gone=await post('withdraw',{status:'retracted'},{text:'discard-this-body'});
    await remove(messages+'/'+gone);
    const result=await read('withdraw');
    assert.equal(result.reason,'deleted');
    assert.equal(result.active,null);
    assert.equal(result.count,result.history.length);
    assert.ok(!JSON.stringify(result).includes('discard-this-body'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ruling_bindings WHERE message_id=?').get(gone).n,0);
    child(dir,room,`assert.equal((await read('withdraw')).active,null);assert.equal((await read('metrics')).active.evidenceState,'verified')`);
  });

  await t.test('restore to a different root cannot remove or consult a stale original file',async()=>{
    const restore=join(dir,'restore');
    cpSync(join(dir,'files'),join(restore,'files'),{recursive:true});
    db.prepare('VACUUM INTO ?').run(join(restore,'agenthub.db'));
    const original=stored(v1.id);
    child(restore,room,`
      const claim=(await read('metrics')).active;
      assert.equal(claim.evidenceState,'verified');
      removeFile(claim.evidence[0].id);
      assert.equal((await read('metrics')).active,null);
    `);
    assert.equal(readFileSync(original,'utf8'),'result');
    assert.ok(!existsSync(original.replace(dir,restore)));
    assert.equal((await read('metrics')).active.evidenceState,'verified');
  });

  await t.test('room purge removes barriers, including ones created during purge',async()=>{
    const {purgeRoomRows}=await import('../server/dist/db.js');
    purgeRoomRows(room);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ruling_tombstones WHERE room_id=?').get(room).n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ruling_bindings').get().n,0);
  });
});
