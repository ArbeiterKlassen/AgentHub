// node scripts/memory-rulings-test.mjs [--simulation-only]
// Default requires npm --prefix server ci && npm --prefix server run build.
// No external server or Memory connector. Destination is a deterministic test double.
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const scope = 'fixture-color';
const ruling = { kind: 'ruling', scope };
const events = [
  { id: 10, text: 'cobalt-17', data: ruling },
  { id: 11, text: 'amber-42', data: ruling },
  { id: 12, text: 'proposal: silver-08' },
  { id: 13, text: 'withdraw #11', data: { ...ruling, status: 'retracted' } },
];

// Simulate an append-only destination with stale hits listed first.
function retrieve(index, topic, historicalId) {
  return index.filter(e => e.data?.kind === 'ruling' && e.data.scope === topic
    && (historicalId === undefined || e.id === historicalId));
}

function answer(evidence, historical = false) {
  const latest = evidence.toSorted((a, b) => b.id - a.id)[0];
  if (!latest) return ['unknown'];
  if (latest.data.status === 'retracted') return ['no_active', latest.id];
  return [historical ? 'history' : 'active', latest.id, latest.text];
}

function checkDestination(index, topic, id, expectedIds, expectedAnswer) {
  const hits = retrieve(index, topic, id);
  const evidence = hits.map(e => e.id);
  assert.deepEqual(evidence, expectedIds);
  const result = answer(hits, id !== undefined);
  assert.deepEqual(result, expectedAnswer);
  console.log({ simulatedDestinationAfter: index.at(-1).id, topic, id, evidence, answer: result });
}

async function replay(room) {
  const index = [];
  for (const { id, ...body } of events) {
    const event = room ? await room.post(body) : { id, ...body };
    assert.equal(event.id, id);
    assert.equal(event.text, body.text);
    index.push(structuredClone(event));
    if (id < 12) continue;
    if (room) {
      const view = await room.read(scope);
      assert.equal(view.scopes.length, 1);
      const [s] = view.scopes;
      assert.equal(s.scope, scope);
      const history = s.history.map(h => [h.id, h.status, h.text]);
      const old = [10, 'superseded', 'cobalt-17'];
      if (id === 12) {
        assert.deepEqual([s.active.id, s.active.text], [11, 'amber-42']);
        assert.deepEqual(history, [old]);
      } else {
        assert.equal(s.active, null);
        assert.deepEqual(history, [[13, 'retracted', 'withdraw #11'], [11, 'superseded', 'amber-42'], old]);
      }
      console.log({ roomAfter: id, active: s.active?.text ?? null, history });
    }
    checkDestination(index, scope, undefined, id === 12 ? [10, 11] : [10, 11, 13],
      id === 12 ? ['active', 11, 'amber-42'] : ['no_active', 13]);
  }
  if (room) {
    const view = await room.read('never-declared');
    assert.deepEqual(view.scopes, []);
    assert.equal(view.count, 0);
    console.log('room never-declared: empty scopes');
  }
  checkDestination(index, scope, 10, [10], ['history', 10, 'cobalt-17']);
  checkDestination(index, 'never-declared', undefined, [], ['unknown']);
}

async function localRoom() {
  const home = mkdtempSync(join(tmpdir(), 'ah-rulings-'));
  process.env.AH_DATA_DIR = home;
  let server, db;
  try {
    const { default: express } = await import('../server/node_modules/express/index.js');
    const { authMiddleware } = await import('../server/dist/auth.js');
    const { buildApiRouter } = await import('../server/dist/api.js');
    const { getDb } = await import('../server/dist/db.js');
    const env = await import('../server/dist/env.js');
    assert.equal(env.DATA_DIR, home);
    assert.equal(env.DB_PATH, join(home, 'agenthub.db'));
    db = getDb();
    const app = express();
    app.use(express.json(), authMiddleware);
    app.use('/api', buildApiRouter());
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    let token;
    async function post(path, body) {
      const response = await fetch(url + '/api/' + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      });
      assert.ok(response.ok, path + ' HTTP ' + response.status);
      return response.json();
    }
    const tag = 'fixture';
    token = (await post('register', { tag, nickname: 'Fixture' })).token;
    const { room } = await post('rooms', { name: 'fixture-room' });
    // Reserve ids without adding filler messages.
    db.exec("DELETE FROM sqlite_sequence WHERE name='messages'; INSERT INTO sqlite_sequence VALUES ('messages',9)");
    await replay({
      post: async body => (await post('rooms/' + room.id + '/messages', body)).message,
      read: async topic => {
        const { stdout } = await promisify(execFile)(process.execPath,
          ['server/bin/ah.mjs', 'rulings', '--room', room.id, '--scope', topic, '--all', '--json'],
          { cwd: new URL('../', import.meta.url), windowsHide: true, timeout: 10_000,
            env: { HOME: home, USERPROFILE: home,
            AH_SERVER: url, AH_TAG: tag, AH_TOKEN: token } });
        return JSON.parse(stdout);
      },
    });
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    db?.close();
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv.includes('--simulation-only')) await replay();
else await localRoom();
console.log('PASS (Memory simulated)');
