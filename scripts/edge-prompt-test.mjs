// Run the actual CLI with a throwaway profile and loopback Hub/model.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

async function run(failures) {
  const home = await mkdtemp(join(tmpdir(), 'ah-edge-'));
  const calls = { prompt: [], model: [], reply: [], runs: [] };
  const promptsAt = [];
  const hub = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (body, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/events') {
      return json({ messages: [11, 12].map(id => ({
        id, senderKind: 'human', senderTag: 'tester', mentions: ['edge'], text: 'ping',
      })) });
    }
    if (req.method === 'GET' && url.pathname === '/api/rooms/lab/agents/edge/prompt') {
      const id = Number(url.searchParams.get('trigger'));
      if (id) {
        promptsAt.push(performance.now());
        calls.prompt.push(id);
      }
      const fault = id === 11 && failures.shift();
      if (fault === 'disconnect') {
        res.writeHead(200, { 'content-length': '1024' });
        res.write('{');
        setImmediate(() => res.destroy());
        return;
      }
      if (fault === 'timeout') return;
      if (fault) return json({ error: 'test failure' }, fault);
      return json({
        adapter: { id: 'fixture', kind: 'http', endpoint: origin + '/model', model: 'fake' },
        roomId: 'lab', chainId: 'test', hop: 1, prompt: String(id),
      });
    }
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (url.pathname === '/model') {
        const id = Number(body.messages.at(-1).content);
        calls.model.push(id);
        return json({ message: { content: 'response ' + id } });
      }
      if (url.pathname === '/api/rooms/lab/messages') {
        calls.reply.push(body.replyTo);
        return json({ message: { id: 100 + body.replyTo } });
      }
      if (url.pathname === '/api/agents/edge/runs') {
        calls.runs.push(body.triggerMsgId);
        return json({});
      }
    }
    json({ error: 'unexpected path' }, 404);
  });
  let origin;
  try {
    hub.listen(0, '127.0.0.1');
    await once(hub, 'listening');
    origin = 'http://127.0.0.1:' + hub.address().port;
    const { stderr } = await promisify(execFile)(process.execPath,
      ['server/bin/ah.mjs', 'agent', 'run', '--once', '--after', '10', '--json'],
      { cwd: new URL('../', import.meta.url), timeout: 15_000, windowsHide: true,
        env: { HOME: home, USERPROFILE: home, AH_SERVER: origin, AH_ROOM: 'lab',
          AH_TIMEOUT_MS: '1000', AH_TOKEN: 'fixture', AH_TAG: 'edge' } });
    return { calls, promptsAt, stderr };
  } finally {
    hub.close();
    hub.closeAllConnections();
    await rm(home, { force: true, recursive: true });
  }
}

describe('ah agent run prompt GET', { concurrency: 3 }, () => {
  for (const [label, faults, attempts, skip] of [
    ['503 recovers', [503], 2, false],
    ['408 then 429 recover', [408, 429], 3, false],
    ['404 is final', [404], 1, true],
    ['403 is final', [403], 1, true],
    ['503 exhausts three attempts', [503, 503, 503], 3, true],
    ['timeout recovers', ['timeout'], 2, false],
    ['interrupted response recovers', ['disconnect'], 2, false],
  ]) {
    it(label, async () => {
      const { calls, promptsAt, stderr } = await run([...faults]);
      const ids = skip ? [12] : [11, 12];
      assert.deepEqual(calls, {
        prompt: [...Array(attempts).fill(11), 12], model: ids, reply: ids, runs: ids,
      });
      assert.equal(stderr.includes('取提示词失败（#11）'), skip);
      // Allow small timer rounding while checking both backoff steps.
      for (let n = 1; n < attempts; n++) assert.ok(promptsAt[n] - promptsAt[n - 1] >= 1000 * n - 50);
    });
  }
});
