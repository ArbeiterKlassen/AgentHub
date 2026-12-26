// Run from repository root after npm --prefix server run build.
// Real router, auth, SQLite and CLI. Never connect to a configured AgentHub.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import test from 'node:test';

test('pinned ruling through API → ah → check-ruling', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-pin-'));
  process.env.AH_DATA_DIR = dir;
  const { DB_PATH } = await import('../server/dist/env.js');
  assert.equal(DB_PATH, join(dir, 'agenthub.db'));
  const express = createRequire(new URL('../server/package.json', import.meta.url))('express');
  const { buildApiRouter } = await import('../server/dist/api.js');
  const { authMiddleware } = await import('../server/dist/auth.js');
  const { getDb } = await import('../server/dist/db.js');
  const app = express().use(express.json()).use(authMiddleware).use('/api', buildApiRouter());
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    getDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const tag = 'synthetic';
  let token;
  async function api(path, body, method = 'POST') {
    const res = await fetch(base + '/api/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify(body),
    });
    assert.ok(res.ok, method + ' ' + path + ' returned ' + res.status);
    return res.json();
  }
  token = (await api('register', { tag, nickname: 'Synthetic' })).token;
  const room = (await api('rooms', { name: 'synthetic' })).room.id;
  const scope = '阈值-v2';
  const messages = 'rooms/' + room + '/messages';
  async function post(data) {
    return (await api(messages, { text: 'synthetic only', data })).message.id;
  }
  async function read(history = false) {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['server/bin/ah.mjs', 'rulings', '--room', room, '--scope', scope, '--json', ...(history ? ['--all'] : [])],
      { timeout: 5000, windowsHide: true, env: { HOME: dir, USERPROFILE: dir, AH_SERVER: base, AH_TOKEN: token, AH_TAG: tag } });
    return stdout;
  }
  function expect(input, pin, code, result, roomId = room) {
    const p = spawnSync(process.execPath, ['scripts/check-ruling.mjs', roomId, scope, String(pin)],
      { input, encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(p.status, code, result + ' ' + p.stdout + p.stderr);
    assert.deepEqual(JSON.parse(p.stdout), { result });
    t.diagnostic('exit ' + code + ' ' + result);
  }

  expect(await read(), 1, 1, 'missing-scope');
  const v1 = await post({ kind: 'ruling', scope });
  await post({ kind: 'ruling', scope: 'control' });
  const first = await read();
  expect(first, v1, 0, 'current');
  expect(first, v1, 1, 'wrong-room', room + '-other');
  expect(first, '1.0', 2, 'invalid-arguments');
  expect('', v1, 2, 'invalid-view');
  expect(first.slice(0, -3), v1, 2, 'invalid-view');
  expect(' '.repeat(8 * 1024 * 1024) + first, v1, 2, 'invalid-view');
  expect(JSON.stringify({ ...JSON.parse(first), count: 0 }), v1, 2, 'invalid-view');
  const conflict = JSON.parse(first);
  conflict.scopes[0].active.explicitStatus = 'retracted';
  expect(JSON.stringify(conflict), v1, 2, 'invalid-view');
  const duplicate = JSON.parse(first);
  duplicate.scopes.push(duplicate.scopes[0]);
  expect(JSON.stringify(duplicate), v1, 2, 'invalid-view');
  const inconsistent = JSON.parse(first);
  inconsistent.scopes[0].active.data.status = 'retracted';
  expect(JSON.stringify(inconsistent), v1, 2, 'invalid-view');
  const v2 = await post({ kind: 'ruling', scope, status: 'active' });
  expect(await read(), v1, 1, 'different-id');
  expect(await read(), v2, 0, 'current');
  const full = await read(true);
  expect(full, v2, 0, 'current');
  const malformedHistory = JSON.parse(full);
  malformedHistory.scopes[0].history[0].id = v2 + 1;
  expect(JSON.stringify(malformedHistory), v2, 2, 'invalid-view');
  const counter = await post({ kind: 'counterexample', target: v2 });
  // Characterize today's limits: a counterexample alone does not revoke a ruling.
  assert.equal(JSON.parse(await read()).scopes[0].active.id, v2);
  const withdrawal = await post({ kind: 'ruling', scope, status: 'retracted', evidence: counter });
  expect(await read(), v1, 1, 'no-active-ruling');
  expect(await read(), v2, 1, 'no-active-ruling');
  // Physical deletion retains a minimal tombstone, never a copy of the deleted text.
  await api(messages + '/' + withdrawal, undefined, 'DELETE');
  const after = await read(true);
  expect(after, v2, 1, 'no-active-ruling');
  const item = JSON.parse(after).scopes[0];
  assert.equal(item.history[0].deleted,true);
  assert.equal(item.history[0].text,'');
  assert.equal(item.history.length,3);
  await assert.rejects(post({kind:'ruling',scope,status:'retractd'}), /returned 400/);
  expect(await read(), v2, 1, 'no-active-ruling');
});
