#!/usr/bin/env node
// ah rulings --room "$ROOM" --scope "$SCOPE" --json | node scripts/check-ruling.mjs "$ROOM_ID" "$SCOPE" "$PIN"
// 用实验登记时保存的房间 ID、议题和裁定消息 ID 对照刚查询的视图。
// 0 当前仍有效，1 无匹配的生效裁定，2 输入异常。仅检查快照，无法识别旧版已丢失的记录。
import { TextDecoder } from 'node:util';

// A filtered --json response is small. Fail closed on unexpected exports or a broken pipe.
async function readView() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new RangeError('view too large');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function check(view, room, scope, pin, requireApproved) {
  if (typeof view?.room?.id !== 'string' || !view.room.id || !Array.isArray(view.scopes)) return 'invalid-view';
  if (view.room.id !== room) return 'wrong-room';
  const byScope = new Map();
  let total = 0;
  for (const entry of view.scopes) {
    if (typeof entry?.scope !== 'string' || byScope.has(entry.scope) ||
        !Number.isSafeInteger(entry.count) || entry.count < 1) return 'invalid-view';
    byScope.set(entry.scope, entry);
    total += entry.count;
  }
  if (!Number.isSafeInteger(view.count) || view.count !== total) return 'invalid-view';
  if (!byScope.has(scope)) return 'missing-scope';
  const { active, count, history } = byScope.get(scope);
  if (history !== undefined) {
    if (!Array.isArray(history) || history.length !== count - (active === null ? 0 : 1)) return 'invalid-view';
    let newer = active?.id ?? Infinity;
    for (const prev of history) {
      if (prev?.scope !== scope || !['retracted', 'superseded'].includes(prev.status) ||
          !Number.isSafeInteger(prev.id) || prev.id <= 0 || prev.id >= newer) return 'invalid-view';
      newer = prev.id;
    }
  }
  if (active === null) return 'no-active-ruling';
  if (byScope.get(scope).reason != null || active?.deleted === true) return 'invalid-view';
  if (active?.evidenceState !== undefined) {
    if (!Array.isArray(active.evidence) ||
        active.evidenceState !== (active.evidence.length ? 'verified' : 'unbound') ||
        active.evidence.some(f => typeof f?.id !== 'string' || !f.id || !/^[a-f0-9]{64}$/.test(f.sha256) ||
          !Number.isSafeInteger(f.version) || f.version < 1)) return 'invalid-view';
  }
  if (active?.scope !== scope || active.status !== 'active' || !Number.isSafeInteger(active.id) ||
      active.id <= 0 || active.data?.kind !== 'ruling' || (active.data.scope ?? 'general') !== scope ||
      (active.data.status !== undefined && active.data.status !== 'active') ||
      (active.explicitStatus ?? null) !== (active.data.status ?? null) ||
      active.supersededBy !== null || active.explicitSupersededBy != null ||
      active.data.supersededBy != null) return 'invalid-view';
  if (active.id !== pin) return 'different-id';
  if (requireApproved) {
    const r = active.review;
    if (r?.state !== 'approved') return 'not-approved';
    const actors = [active.sender,r.reviewer,r.approver];
    if (!Number.isSafeInteger(r.revision) || r.revision<1 || !Array.isArray(r.openChallenges) || r.openChallenges.length ||
        actors.some(s=>typeof s!=='string' || !s.trim()) || new Set(actors).size!==3 ||
        active.evidenceState!=='verified' || !Array.isArray(r.rerunEvidence) ||
        r.rerunEvidence.length!==active.evidence.length ||
        r.rerunEvidence.some((f,i)=>typeof f?.id!=='string' || !f.id || !Number.isSafeInteger(f.version) || f.version<1 ||
          active.evidence.some(p=>p.id===f.id) || f.sha256!==active.evidence[i].sha256) ||
        new Set(r.rerunEvidence.map(f=>f.id)).size!==r.rerunEvidence.length) return 'invalid-view';
  }
  return 'current';
}

const [room, scope, rawId, mode] = process.argv.slice(2);
let result = 'invalid-arguments';
if ((process.argv.length === 5 || (process.argv.length===6 && mode==='--require-approved')) &&
    room?.trim() && scope?.trim() && /^[1-9]\d*$/.test(rawId) &&
    Number.isSafeInteger(Number(rawId))) {
  let view;
  try {
    view = await readView();
  } catch {
    // An empty pipe, failed upstream command or malformed JSON must never pass.
  }
  result = check(view, room, scope, Number(rawId), mode==='--require-approved');
}
console.log(JSON.stringify({ result }));
process.exitCode = result === 'current' ? 0 : result.startsWith('invalid-') ? 2 : 1;
