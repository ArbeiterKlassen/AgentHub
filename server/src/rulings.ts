import { createHash } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { storedFile } from './files.js';
import { HttpError } from './auth.js';
import { UPLOAD_MAX_BYTES } from './env.js';
import { findRoom, getDb, getFile, getMessage, parseJson, type MemberRow, type MessageRow, type RoomRow, type RulingBinding } from './db.js';
import { appendReview, latestProofs, parseReview, reviewOf } from './ruling-review.js';

type Data = Record<string, unknown>;
type Pin = RulingBinding['evidence'][number];
type Source = Pick<MessageRow, 'id' | 'text' | 'created_at' | 'sender_tag' | 'data' | 'files' | 'meta'> &
  {scope: string; pinned: string | null; deleted: number};
type Claim = Source & {payload: Data};
const validHash = /^[a-f0-9]{64}$/;
const maxEvidence = 10;

function disposition(data: Data): string | null {
  if (data.status !== undefined &&
      (typeof data.status !== 'string' || !['active', 'retracted', 'superseded'].includes(data.status))) return 'invalid_status';
  if (data.supersededBy != null && (!Number.isSafeInteger(data.supersededBy) || Number(data.supersededBy) <= 0 ||
    data.status === 'active' || data.status === 'retracted')) return 'invalid_status';
  if (data.status === 'retracted') return 'retracted';
  return data.status === 'superseded' || data.supersededBy != null ? 'superseded' : null;
}

function evidenceIds(data: Data, files: unknown): string[] | null {
  if (!Array.isArray(files)) return null;
  const ids = [...files];
  if ('evidenceId' in data) ids.push(data.evidenceId);
  if ('evidenceIds' in data) {
    if (!Array.isArray(data.evidenceIds) || !data.evidenceIds.length) return null;
    ids.push(...data.evidenceIds);
  }
  if (ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 200)) return null;
  const unique = [...new Set<string>(ids)];
  return unique.length <= maxEvidence ? unique : null;
}

function filePin(roomId: string, id: string): Pin | null {
  const file = getFile(id);
  if (!file || file.room_id !== roomId || !validHash.test(file.sha256) ||
      !Number.isSafeInteger(file.version) || file.version < 1) return null;
  return {id, sha256:file.sha256, version:file.version};
}

export function bindRuling(roomId: string, me: MemberRow, sender: MemberRow, data: Data, files: unknown): RulingBinding {
  if (sender.tag !== me.tag) throw new HttpError(403, '裁定必须用实际登录身份提交');
  if (data.scope !== undefined && (typeof data.scope !== 'string' || !data.scope.trim() ||
      data.scope.trim() !== data.scope || data.scope.length > 256 || /[\x00-\x1f]/.test(data.scope))) {
    throw new HttpError(400, '请使用非空、无首尾空格、最多 256 字的裁定议题');
  }
  if (disposition(data) === 'invalid_status') throw new HttpError(400, '裁定状态或替代消息编号无效');
  const ids = evidenceIds(data, files === undefined ? [] : files);
  if (!ids || (Array.isArray(files) && files.length > maxEvidence)) throw new HttpError(400, '请提供最多 10 个本房间的证据文件 ID');
  const evidence = ids.map(id => {
    const pin = filePin(roomId, id);
    if (!pin) throw new HttpError(400, '证据文件不可用，请核对本房间的文件列表');
    return pin;
  });
  return {actor:me.tag, actorCreated:me.created_at, evidence};
}

/** 只在本房间取数据，旧消息不因新增表而自动获得签认。整个查询按 id 排序，包括无正文的撤回记录。 */
function claims(roomId: string, scope: string) {
  const rows = getDb().prepare(`
    SELECT m.id, m.text, m.created_at, m.sender_tag, m.data, m.files, m.meta,
           CAST(COALESCE(json_extract(m.data,'$.scope'),'general') AS TEXT) AS scope,
           b.evidence AS pinned, 0 AS deleted
      FROM messages m LEFT JOIN ruling_bindings b ON b.message_id=m.id
      WHERE m.room_id=? AND CASE WHEN json_valid(m.data) THEN json_extract(m.data,'$.kind')='ruling' ELSE 0 END
      AND (?='' OR CAST(COALESCE(json_extract(m.data,'$.scope'),'general') AS TEXT)=?)
    UNION ALL
    SELECT message_id,'',deleted_at,'','{}','[]','{}',scope,NULL,1
      FROM ruling_tombstones WHERE room_id=? AND (?='' OR scope=?)
    ORDER BY 1
  `).all(roomId, scope, scope, roomId, scope, scope) as unknown as Source[];
  const byScope = new Map<string, Claim[]>();
  for (const row of rows) {
    const list = byScope.get(row.scope) ?? [];
    list.push({...row,payload:parseJson<Data>(row.data,{})});
    byScope.set(row.scope,list);
  }
  return byScope;
}

function pinsOf(roomId: string, row: Claim): Pin[] | null {
  const meta = parseJson<Data>(row.meta,{});
  // 删除附件会把 id 从 files 中摘掉。旧版只有 fileDeleted，新版另有独立的固定摘要。
  if (Array.isArray(meta?.fileDeleted) && meta.fileDeleted.length) return null;
  const ids = evidenceIds(row.payload,parseJson(row.files,null));
  if (!ids) return null;
  const pinned = row.pinned === null ? null : parseJson<Pin[] | null>(row.pinned,null);
  if (row.pinned !== null && (!Array.isArray(pinned) || pinned.length !== ids.length)) return null;
  const pins: Pin[] = [];
  for (const [i,id] of ids.entries()) {
    const pin = filePin(roomId,id);
    if (!pin || (pinned && (pinned[i]?.id !== id || pinned[i].version !== pin.version || pinned[i].sha256 !== pin.sha256))) return null;
    pins.push(pin);
  }
  return pins;
}

/** 恢复备份后只接受当前数据根下按上传规则构造的文件，绝不访问数据库里的旧绝对路径。 */
function locate(roomId: string, pin: Pin) {
  const row = getFile(pin.id);
  if (!row || row.room_id !== roomId || row.sha256 !== pin.sha256) return null;
  const path = storedFile(row);
  if (!path) return null;
  const stat = lstatSync(path,{bigint:true});
  if (!stat.isFile() || Number(stat.size)!==row.size || row.size<=0) return null;
  return {path,size:row.size,stamp:[stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs,stat.size].join(':')};
}

type Checked = Map<string,string>;
function validNow(roomId:string,pin:Pin,checked:Checked): boolean {
  try {
    const current=locate(roomId,pin);
    return !!current && checked.get(pin.id) === current.stamp;
  } catch { return false; }
}

let reading = 0;
async function verify(roomId: string, pins: Pin[]) {
  const checked: Checked = new Map();
  if (!pins.length) return checked;
  if (reading >= 3) throw new HttpError(503,'证据检查繁忙，请稍后按议题重试');
  reading++;
  try {
    let remaining = Math.max(UPLOAD_MAX_BYTES,512*1024*1024);
    for (const pin of pins) {
      let file;
      try { file=locate(roomId,pin); } catch { continue; }
      if (!file) continue;
      if ((remaining-=file.size)<0) throw new HttpError(413,'本次复核的证据总量过大，请按议题分别查询或缩小附件');
      try {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file.path,{end:file.size-1})) hash.update(chunk);
        if (hash.digest('hex') === pin.sha256) checked.set(pin.id,file.stamp);
      } catch { /* 消失或不可读的文件都留在未验证态 */ }
    }
    return checked;
  } finally { reading--; }
}

function describe(row: Claim) {
  const {payload:data}=row;
  return {
    id:row.id, scope:row.scope, sender:row.sender_tag, text:row.text,
    note:typeof data.note==='string'?data.note:null,
    explicitStatus:typeof data.status==='string'?data.status:null,
    explicitSupersededBy:Number.isSafeInteger(data.supersededBy)?Number(data.supersededBy):null,
    createdAt:row.created_at, data, ...(row.deleted ? {deleted:true} : {}),
  };
}

async function checkEvidence(room:RoomRow, scope:string, extra:Pin[]=[]) {
  const groups = claims(room.id,scope);
  const pending = new Map<string,Pin>();
  for (const list of groups.values()) {
    const head = list[list.length-1];
    if (head.deleted || disposition(head.payload)) continue;
    const pins = pinsOf(room.id,head);
    if (!pins?.length) continue;
    for (const pin of [...pins,...latestProofs(head.id)]) pending.set(pin.id,pin);
  }
  for (const pin of extra) pending.set(pin.id,pin);
  return verify(room.id,[...pending.values()]);
}

function current(head:Claim, room:RoomRow, checked:Checked) {
  const reason = head.deleted ? 'deleted' : disposition(head.payload);
  const pins = reason ? [] : pinsOf(room.id,head);
  const valid = (pin:Pin)=>validNow(room.id,pin,checked);
  if (!pins || !pins.every(valid)) return {active:null,reason:'evidence_unavailable'};
  if (reason) return {active:null,reason};
  const entry = {...describe(head),status:'active',supersededBy:null,
    evidence:pins,evidenceState:pins.length?'verified':'unbound'};
  return {active:{...entry,review:reviewOf(room,entry,valid)},reason:null};
}

export async function reviewRuling(room:RoomRow, id:number, me:MemberRow, body:unknown) {
  const req = parseReview(body);
  const row = getMessage(id);
  const payload = row && parseJson<Data>(row.data,{});
  if (!row || row.room_id!==room.id || payload?.kind!=='ruling') throw new HttpError(404,'裁定不存在');
  const scope = String(payload.scope??'general');
  const rerun = (req.rerunFileIds??[]).map(id=>{
    const file = filePin(room.id,id);
    if (!file || getFile(id)?.uploader_tag!==me.tag) throw new HttpError(400,'请提供本人在当前房间上传的复跑文件');
    return file;
  });
  const checked = await checkEvidence(room,scope,rerun);
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const fresh = findRoom(room.id);
    const head = claims(room.id,scope).get(scope)?.at(-1);
    const active = fresh && head?.id===id && current(head,fresh,checked).active;
    if (!fresh || !active) throw new HttpError(409,'裁定已失效或已更换');
    const review = appendReview(fresh,active,me,req,rerun,pin=>validNow(room.id,pin,checked));
    db.exec('COMMIT');
    return {id,scope,review};
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function readRulings(room:RoomRow, scope:string, includeHistory:boolean) {
  const checked = await checkEvidence(room,scope);
  // 等磁盘读完后再取最新视图。并行换稿或删除决不能使旧结果继续生效。
  const latest = claims(room.id,scope);
  const scopes = [...latest].map(([scope,list])=>{
    const head = list[list.length-1];
    const {active,reason} = current(head,room,checked);
    const history=includeHistory ? list.slice(0,list.length-Number(!!active)).reverse().map(row=>({
      ...describe(row),
      status:row.deleted || row.payload.status==='retracted' ? 'retracted':'superseded',
      supersededBy:Number.isSafeInteger(row.payload.supersededBy)?row.payload.supersededBy:(row.id===head.id?null:head.id),
    })) : undefined;
    return {scope,active,reason,history,count:list.length};
  });
  return {
    room:{id:room.id,name:room.name}, scopes, count:scopes.reduce((n,s)=>n+s.count,0),
    hint:'active 仅表示当前引用有效，未绑定证据或未独立复核的裁定不能作为投稿审批。',
  };
}
