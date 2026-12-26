import { HttpError } from './auth.js';
import {
  findMember, getDb, getFile, isRoomMember, parseJson,
  type MemberRow, type RoomRow, type RulingBinding,
} from './db.js';

type Pin = RulingBinding['evidence'][number];
type Action = 'verify' | 'approve' | 'resolve' | 'revoke';
type Event = {
  revision:number; action:Action | 'challenge'; actor:string|null; actor_created:number|null;
  occurred_at:number; challenge_id:number|null; evidence:string;
};
type Entry = {id:number; sender:string; createdAt:number; evidence:Pin[]};
type Valid = (pin:Pin) => boolean;
export type ReviewRequest = {
  action:Action; expectedRevision:number; challengeId?:number; rerunFileIds?:string[];
};

export function parseReview(value:unknown): ReviewRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400,'缺少复核操作');
  const req = value as ReviewRequest;
  const {action,expectedRevision,rerunFileIds:ids,challengeId} = req;
  const keys = ['action','expectedRevision'];
  if (action === 'verify') keys.push('rerunFileIds');
  if (action === 'resolve') keys.push('challengeId');
  if (!['verify','approve','resolve','revoke'].includes(action) || !Number.isSafeInteger(expectedRevision) ||
      expectedRevision<0 || Object.keys(req).some(k=>!keys.includes(k))) throw new HttpError(400,'操作、版本或附加字段无效');
  if (action === 'resolve' && (!Number.isSafeInteger(challengeId) || Number(challengeId)<1))
    throw new HttpError(400,'需要提供反例消息编号');
  if (action === 'verify' && (!Array.isArray(ids) || !ids.length || ids.length>10 ||
      ids.some(id=>typeof id!=='string' || !id.trim() || id.length>200) || new Set(ids).size!==ids.length))
    throw new HttpError(400,'需要提供独立复跑的文件编号');
  return req;
}

function humanOwner(room:RoomRow, actor:MemberRow) {
  return actor.kind === 'human' && (actor.role === 'admin' ||
    (room.created_by===actor.tag && actor.created_at<=room.created_at));
}

function signer(room:RoomRow, event:Event) {
  const account = event.actor && findMember(event.actor);
  return account && account.created_at===event.actor_created && isRoomMember(room.id,account.tag) ? account : null;
}

function proofs(event:Event): Pin[] {
  const data = parseJson<Pin[]>(event.evidence,[]);
  return Array.isArray(data) && data.length<=10 && data.every(p=>typeof p?.id==='string' &&
    typeof p.sha256==='string' && Number.isSafeInteger(p.version)) ? data : [];
}

// 只需读取最近一次仍可能有效的复跑文件，进入事务后还会核对版本和实际签认链。
export function latestProofs(id:number) {
  const row = getDb().prepare("SELECT * FROM ruling_reviews WHERE message_id=? AND action!='approve' ORDER BY revision DESC LIMIT 1")
    .get(id) as Event|undefined;
  return row?.action==='verify' ? proofs(row) : [];
}

function matches(room:RoomRow, entry:Entry, reviewer:MemberRow, rerun:Pin[], valid:Valid) {
  return reviewer.tag!==entry.sender && rerun.length===entry.evidence.length && rerun.length>0 &&
    new Set(rerun.map(p=>p.id)).size===rerun.length && rerun.every((pin,i)=>{
      const file = getFile(pin.id);
      return file && file.room_id===room.id && file.uploader_tag===reviewer.tag &&
        file.created_at>=Math.max(entry.createdAt,reviewer.created_at) &&
        !entry.evidence.some(p=>p.id===pin.id) && file.version===pin.version &&
        pin.sha256===entry.evidence[i].sha256 && valid(pin);
    });
}

type State = 'legacy'|'unbound'|'pending'|'blocked'|'reviewed'|'approved';
type Review = {
  state:State; revision:number; openChallenges:number[];
  reviewer:string|null; approver:string|null; rerunEvidence:Pin[];
};

export function reviewOf(room:RoomRow, entry:Entry, valid:Valid): Review {
  const binding = getDb().prepare('SELECT actor, actor_created FROM ruling_bindings WHERE message_id=?')
    .get(entry.id) as {actor:string; actor_created:number}|undefined;
  const result:Review = {state:'legacy',revision:0,openChallenges:[],reviewer:null,approver:null,rerunEvidence:[]};
  if (!binding || binding.actor!==entry.sender) return result;
  const events = getDb().prepare('SELECT * FROM ruling_reviews WHERE message_id=? ORDER BY revision')
    .all(entry.id) as unknown as Event[];
  const open = new Set<number>();
  let verification:Event|undefined, approval:Event|undefined;
  for (const event of events) {
    result.revision=event.revision;
    if (event.action==='challenge') open.add(event.challenge_id!);
    if (event.action==='resolve') open.delete(event.challenge_id!);
    if (event.action==='approve') {
      approval=event;
    } else {
      verification=event.action==='verify' ? event : undefined;
      approval=undefined;
    }
  }
  result.openChallenges=[...open];
  if (open.size) return {...result,state:'blocked'};
  if (!entry.evidence.length) return {...result,state:'unbound'};
  result.state='pending';
  if (!verification) return result;
  const reviewer = signer(room,verification);
  const rerun = proofs(verification);
  if (!reviewer || !matches(room,entry,reviewer,rerun,valid)) return result;
  result.state='reviewed';
  result.reviewer=reviewer.tag;
  result.rerunEvidence=rerun;
  const approver = approval && signer(room,approval);
  if (approver && approver.tag!==entry.sender && approver.tag!==reviewer.tag && humanOwner(room,approver)) {
    result.approver=approver.tag;
    result.state='approved';
  }
  return result;
}

/** 在同一写事务里核对当前状态、版本、账号、权限和磁盘指纹。正文中的自报身份不参与签认。 */
export function appendReview(room:RoomRow, entry:Entry, me:MemberRow, req:ReviewRequest, rerun:Pin[], valid:Valid) {
  const actor = findMember(me.tag);
  if (!actor || actor.created_at!==me.created_at || actor.token_hash!==me.token_hash || !isRoomMember(room.id,actor.tag))
    throw new HttpError(403,'签认人必须仍是房间成员');
  const view = reviewOf(room,entry,valid);
  if (view.state==='legacy' || view.revision!==req.expectedRevision)
    throw new HttpError(409,'旧版消息或签认版本已变化，请查询当前裁定');
  if (actor.tag===entry.sender || (req.action!=='verify' && !humanOwner(room,actor)))
    throw new HttpError(403,'作者不能自验，处置反例和签署须由人类群主或管理员完成');
  switch(req.action) {
    case 'verify':
      const previous = getDb().prepare('SELECT occurred_at FROM ruling_reviews WHERE message_id=? AND revision=?')
        .get(entry.id,view.revision) as {occurred_at:number}|undefined;
      if (view.state!=='pending' || !matches(room,entry,actor,rerun,valid) ||
          (previous && rerun.some(p=>getFile(p.id)!.created_at<previous.occurred_at)))
        throw new HttpError(409,'需无待处理反例且复跑附件与当前证据逐项匹配');
      break;
    case 'approve':
      if (actor.tag===view.reviewer) throw new HttpError(403,'复核者不能签署自己的复核');
      if (view.state!=='reviewed') throw new HttpError(409,'请先完成独立复跑与反例处置');
      break;
    case 'resolve':
      if (!view.openChallenges.includes(req.challengeId!)) throw new HttpError(409,'没有这条未处置反例');
      break;
    case 'revoke':
      if (view.state!=='approved' && view.state!=='reviewed') throw new HttpError(409,'当前没有可撤销的签认');
      break;
  }
  getDb().prepare('INSERT INTO ruling_reviews(message_id,action,actor,actor_created,occurred_at,challenge_id,evidence) VALUES(?,?,?,?,?,?,?)')
    .run(entry.id,req.action,actor.tag,actor.created_at,Date.now(),req.challengeId??null,JSON.stringify(rerun));
  return reviewOf(room,entry,valid);
}
