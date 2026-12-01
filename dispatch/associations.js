import { canonical, choice, code, ensure, required, shape, smallText } from '../core/input.js';
import { checkStamp, checksum, publicKey } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { order } from './orders.js';
import { transition } from './reservations.js';
import { getPermit } from './permit.js';

export const associationStates=['pending','linked','conflicting','split'];
const credentialDomain='reserve-desk/channel-credential/v1';

export function activeAssociationOf(store,orderId) {
  return store.get(
    `SELECT a.* FROM active_membership AS m JOIN associations AS a ON a.id=m.association
      WHERE m.order_id=?`,orderId,
  );
}

function associationRow(store,id) {
  return required(store.get('SELECT * FROM associations WHERE id=?',code(id,'关联单')),'关联单');
}

function memberRows(store,id) {
  return store.all('SELECT * FROM association_orders WHERE association=? ORDER BY order_id',id);
}

function ordersOf(store,id) {
  return memberRows(store,id).map(row=>order(store,row.order_id));
}

function activeReservation(store,orderId) {
  return store.get("SELECT * FROM reservations WHERE order_id=? AND state<>'released'",orderId);
}

function producedCount(store,id) {
  return store.get(`
    SELECT COUNT(*) AS total FROM association_orders AS a
      JOIN reservations AS r ON r.order_id=a.order_id AND r.state<>'released'
      JOIN receipts AS t ON t.reservation=r.id AND t.outcome='produced'
    WHERE a.association=?`,id).total;
}

function verifyCredential(work,body) {
  shape(body,['channel','channelRef','channelHandler','issuedAt'],['work','credentialKey','signature']);
  const channel=choice(body.channel,['duty-system','paper-transcript'],'来件渠道');
  code(body.channelRef,'渠道原编号');
  smallText(body.channelHandler,'渠道原经办人',128);
  ensure(Number.isSafeInteger(body.issuedAt)&&body.issuedAt>0,'INPUT','凭据出具时间不合法');
  if (body.work!==undefined) ensure(body.work===work,'INTEGRITY','可信凭据不属于该工单');
  if (body.signature===undefined) return {payload:{...body,work},signature:null};
  publicKey(body.credentialKey);
  ensure(typeof body.signature==='string'&&body.signature.length===88,'SIGNATURE','渠道凭据签名编码错误');
  const payload={channel,channelRef:body.channelRef,channelHandler:body.channelHandler,
    issuedAt:body.issuedAt,work,credentialKey:body.credentialKey};
  const signed={payload,signature:body.signature};
  const checked=checkStamp(credentialDomain,signed,body.credentialKey);
  ensure(checked.work===work&&checked.channel===channel&&checked.channelRef===body.channelRef,
    'INTEGRITY','渠道凭据内容与签名不符');
  return signed;
}

function verifyEvidence(work,evidence) {
  shape(evidence,['credential'],['note']);
  if (evidence.note!==undefined) smallText(evidence.note,'凭据说明',256);
  const credential=evidence.credential;
  ensure(credential&&typeof credential==='object'&&!Array.isArray(credential),'INPUT','渠道凭据须为对象');
  const body=credential.payload!==undefined?{...credential.payload,signature:credential.signature}:credential;
  const signed=verifyCredential(work,body);
  return {signed,digest:checksum(signed)};
}

function appendEvent(store,id,at,operator,action,note) {
  const seq=store.get('SELECT COALESCE(MAX(sequence),0)+1 AS next FROM association_events WHERE association=?',id).next;
  store.change('INSERT INTO association_events VALUES(?,?,?,?,?,?)',id,seq,at,operator,action,canonical(note));
}

function memberSummary(store,row) {
  const work=order(store,row.order_id);
  const res=activeReservation(store,work.id);
  const receipt=res?store.get('SELECT outcome,reviewed_at FROM receipts WHERE reservation=?',res.id):null;
  const permit=res?store.get('SELECT revoked_at FROM permits WHERE reservation=?',res.id):null;
  return {
    order:work.id,role:row.role,channel:work.channel,channelRef:work.channel_ref,channelHandler:work.channel_handler,
    product:work.product,quantity:work.quantity,
    reservation:res?{id:res.id,state:res.state,station:res.station,permitRevoked:permit?.revoked_at??null,
      receipt:receipt?{outcome:receipt.outcome,reviewedAt:receipt.reviewed_at}:null}:null,
  };
}

export function associationView(store,id) {
  const row=associationRow(store,id);
  const members=memberRows(store,id).map(entry=>memberSummary(store,entry));
  const events=store.all('SELECT sequence,at,operator,action,note FROM association_events WHERE association=? ORDER BY sequence',id)
    .map(entry=>({...entry,note:JSON.parse(entry.note)}));
  const primary=members.find(member=>member.role==='primary');
  return {
    id:row.id,zone:row.zone,state:row.state,basis:row.basis,reason:row.reason,
    openedAt:row.opened_at,openedBy:row.opened_by,
    decidedAt:row.decided_at??null,decidedBy:row.decided_by??null,
    conflictAt:row.conflict_at??null,splitAt:row.split_at??null,splitBy:row.split_by??null,
    splitReason:row.split_reason??null,
    sharedExecutable:row.state==='linked'?primary.order:null,
    producedEvidence:producedCount(store,id),
    members,events,
  };
}

function ensureSameZone(store,person,works) {
  const zone=works[0].zone;
  requireZone(person,zone);
  ensure(works.every(work=>work.zone===zone),'DENIED','关联工单必须属于同一库区');
  return zone;
}

function ensureDistinctChannels(works) {
  const channels=new Set(works.map(work=>work.channel));
  ensure(channels.size===works.length&&works.length===2,'INPUT','关联须覆盖两个不同来件渠道的独立请求');
}

function ensureNotActive(store,works) {
  for (const work of works) {
    ensure(!store.get('SELECT 1 FROM active_membership WHERE order_id=?',work.id),
      'CONFLICT','工单已在未决关联中');
  }
}

function createCase(store,person,at,input,basis) {
  shape(input,['id','orders','reason'],['evidence']);
  const id=code(input.id,'关联单');
  const reason=smallText(input.reason,'认定依据说明',256);
  ensure(!store.get('SELECT 1 FROM associations WHERE id=?',id),'CONFLICT','关联单编号已登记');
  const works=input.orders.map(workId=>order(store,code(workId,'工单')));
  ensure(works.length===2,'INPUT','每次关联只受理两份请求');
  const zone=ensureSameZone(store,person,works);
  ensureDistinctChannels(works);
  ensureNotActive(store,works);
  store.change('INSERT INTO associations(id,zone,state,basis,reason,opened_at,opened_by) VALUES(?,?,?,?,?,?,?)',
    id,zone,'pending',basis,reason,at,person.id);
  const evidence=[];
  for (const work of works) {
    let record=null;
    if (input.evidence?.[work.id]) {
      record=verifyEvidence(work.id,input.evidence[work.id]);
    }
    store.change('INSERT INTO association_orders(association,order_id,role,evidence_digest,evidence_signed) VALUES(?,?,?,?,?)',
      id,work.id,'secondary',record?.digest??null,record?canonical(record.signed):null);
    // 数据库级唯一约束：同一请求不能同时进入两个未决关联（跨进程原子）
    store.change('INSERT INTO active_membership(order_id,association) VALUES(?,?)',work.id,id);
    evidence.push({order:work.id,channel:work.channel,channelRef:work.channel_ref,digest:record?.digest??null});
  }
  appendEvent(store,id,at,person.id,'open-case',{basis,orders:works.map(work=>work.id),evidence});
  event(store,person,at,'association-open',id,{basis,orders:works.map(work=>work.id)});
  return associationView(store,id);
}

export function requestAssociation(store,person,at,input) {
  shape(input,['id','orders','reason','evidence']);
  ensure(input.orders.length===2&&Object.keys(input.evidence).length===2,'INPUT','可信凭据认定须同时提交两份渠道凭据');
  return createCase(store,person,at,input,'trusted-credentials');
}

export function flagSimilar(store,person,at,input) {
  shape(input,['id','orders','reason'],['evidence']);
  const works=input.orders.map(workId=>order(store,code(workId,'工单')));
  ensure(works.length===2,'INPUT','每次关联只受理两份请求');
  ensure(works[0].product===works[1].product&&Math.abs(works[0].quantity-works[1].quantity)<=2,
    'INPUT','两份请求不够相似，不能只做待确认提示');
  const view=createCase(store,person,at,input,'similarity');
  return view;
}

function revokeSecondary(store,person,at,id,secondary,note) {
  const affected=[];
  const row=activeReservation(store,secondary.id);
  if (!row) return affected;
  if (row.state==='held') {
    transition(store,person,at,row,'released','association-linked');
    affected.push({reservation:row.id,state:'released'});
  } else if (['dispatched','observed','review'].includes(row.state)) {
    const permit=getPermit(store,row.id);
    if (permit.revoked_at===null) {
      store.change('UPDATE permits SET revoked_at=?,revocation_reason=? WHERE reservation=?',
        at,'association-linked',row.id);
    }
    transition(store,person,at,row,'review','association-linked');
    affected.push({reservation:row.id,state:'review'});
  }
  appendEvent(store,id,at,person.id,'merge-secondary',{order:secondary.id,...note,affected});
  return affected;
}

function clearMembership(store,works) {
  for (const work of works) {
    store.change('DELETE FROM active_membership WHERE order_id=?',work.id);
  }
}

export function decideAssociation(store,person,at,input) {
  shape(input,['id','decision','primary'],['reason']);
  const row=associationRow(store,input.id);
  requireZone(person,row.zone);
  ensure(row.state==='pending','STATE','关联单已认定，须先更正才能再判定');
  const decision=choice(input.decision,['link','reject'],'关联判定');
  const works=ordersOf(store,input.id);
  const primary=code(input.primary,'主办工单');
  const primaryOrder=works.find(work=>work.id===primary);
  required(primaryOrder,'主办工单');
  const secondary=works.find(work=>work.id!==primary);
  if (decision==='reject') {
    const reason=smallText(input.reason??'凭据不足以认定同一项办理','驳回说明',256);
    store.change('UPDATE associations SET state=?,basis=?,reason=?,decided_at=?,decided_by=? WHERE id=?',
      'split','correction',reason,at,person.id,row.id);
    clearMembership(store,works);
    appendEvent(store,row.id,at,person.id,'reject-case',{orders:works.map(work=>work.id),reason});
    event(store,person,at,'association-reject',row.id,{orders:works.map(work=>work.id)});
    return associationView(store,row.id);
  }
  ensure(row.basis==='trusted-credentials','STATE','相似请求只能待确认，不能据此自动并单');
  const credentials=memberRows(store,row.id);
  ensure(credentials.every(entry=>entry.evidence_digest!==null),'DENIED','认定同一项办理须有两边的可信凭据');
  for (const entry of credentials) {
    const stored=JSON.parse(entry.evidence_signed);
    ensure(stored.signature!==null&&typeof stored.signature==='string',
      'DENIED','并单认定须依据经渠道私钥签名的可信凭据，不能仅凭未签录入说明');
  }
  const merged=revokeSecondary(store,person,at,row.id,secondary,{primary});
  store.change('UPDATE associations SET state=?,decided_at=?,decided_by=? WHERE id=?',
    'linked',at,person.id,row.id);
  store.change("UPDATE association_orders SET role='primary' WHERE association=? AND order_id=?",row.id,primary);
  appendEvent(store,row.id,at,person.id,'link-case',{primary,secondary:secondary.id,merged});
  event(store,person,at,'association-link',row.id,{primary,secondary:secondary.id});
  const produced=producedCount(store,row.id);
  if (produced>=2) {
    store.change('UPDATE associations SET state=?,conflict_at=? WHERE id=?','conflicting',at,row.id);
    appendEvent(store,row.id,at,person.id,'delivery-conflict',{produced});
    event(store,person,at,'association-conflict',row.id,{produced});
  }
  return associationView(store,row.id);
}

export function correctAssociation(store,person,at,input) {
  shape(input,['id','reason']);
  const row=associationRow(store,input.id);
  requireZone(person,row.zone);
  ensure(['linked','conflicting'].includes(row.state),'STATE','只有已认定的关联可以更正');
  const reason=smallText(input.reason,'更正依据',256);
  const works=ordersOf(store,row.id);
  const restored=[];
  for (const work of works) {
    const res=activeReservation(store,work.id);
    let executable=null;
    if (res) {
      if (res.state==='review') {
        const permit=store.get('SELECT * FROM permits WHERE reservation=?',res.id);
        const receipt=store.get('SELECT outcome FROM receipts WHERE reservation=?',res.id);
        if (permit&&permit.revocation_reason==='association-linked'&&!receipt) {
          store.change('UPDATE permits SET revoked_at=NULL,revocation_reason=NULL WHERE reservation=?',res.id);
          transition(store,person,at,res,'dispatched','association-corrected');
          executable='dispatched';
        } else if (receipt) {
          executable='review-existing-result';
        } else {
          executable=res.state;
        }
      } else if (res.state==='held'||res.state==='dispatched'||res.state==='observed'||res.state==='completed') {
        executable=res.state;
      }
    }
    restored.push({order:work.id,reservation:res?.id??null,executable});
  }
  clearMembership(store,works);
  store.change('UPDATE associations SET state=?,split_at=?,split_by=?,split_reason=? WHERE id=?',
    'split',at,person.id,reason,row.id);
  appendEvent(store,row.id,at,person.id,'split-case',{reason,restored});
  event(store,person,at,'association-split',row.id,{orders:works.map(work=>work.id),restored});
  return associationView(store,row.id);
}

export function receiptConflict(store,person,at,associationId) {
  const row=associationRow(store,associationId);
  if (row.state!=='linked') return null;
  const produced=producedCount(store,associationId);
  if (produced<2) return null;
  store.change('UPDATE associations SET state=?,conflict_at=? WHERE id=? AND state=?',
    'conflicting',at,associationId,'linked');
  appendEvent(store,associationId,at,person.id,'delivery-conflict',{produced,trigger:'late-receipt'});
  event(store,person,at,'association-conflict',associationId,{produced});
  return associationView(store,associationId);
}

export function getAssociation(store,person,_at,input) {
  shape(input,['id']);
  const row=associationRow(store,input.id);
  requireZone(person,row.zone);
  return associationView(store,input.id);
}

export function associationPage(store,person,_at,input) {
  shape(input,['zone'],['after','limit','state']);
  const zone=code(input.zone,'库区');
  requireZone(person,zone);
  const after=input.after===undefined?'':code(input.after,'游标');
  const limit=Number.isSafeInteger(input.limit)?input.limit:25;
  ensure(limit>=1&&limit<=100,'INPUT','查询数量超出范围');
  if (input.state!==undefined) choice(input.state,associationStates,'关联状态');
  const rows=store.all(`
    SELECT id FROM associations WHERE zone=? AND id>? AND (? IS NULL OR state=?)
    ORDER BY id LIMIT ?`,zone,after,input.state??null,input.state??null,limit+1);
  const items=rows.slice(0,limit).map(entry=>associationView(store,entry.id));
  return {items,next:rows.length>limit?rows[limit-1].id:null};
}

export function orderAssociations(store,person,_at,input) {
  shape(input,['order']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  const rows=store.all('SELECT association FROM association_orders WHERE order_id=? ORDER BY association',work.id);
  return {order:work.id,channel:work.channel,channelRef:work.channel_ref,channelHandler:work.channel_handler,
    associations:rows.map(row=>associationView(store,row.association))};
}

export function guardSecondaryReservation(store,work) {
  const link=activeAssociationOf(store,work.id);
  if (!link||link.state==='split'||link.state==='pending') return;
  const role=store.get('SELECT role FROM association_orders WHERE association=? AND order_id=?',link.id,work.id);
  ensure(role?.role!=='secondary','DENIED','该请求已并入同一项办理，不能再独立预约或签发');
}

export function associationReceiptGuard(store,person,row,at) {
  const work=order(store,row.order_id);
  const link=activeAssociationOf(store,work.id);
  if (!link||link.state==='split') return null;
  return receiptConflict(store,person,at,link.id);
}

export function explainAssociation(store,person,_at,input) {
  shape(input,['id']);
  const view=getAssociation(store,person,_at,input);
  const provenance=view.members.map(member=>{
    const entry=store.get('SELECT evidence_digest,evidence_signed FROM association_orders WHERE association=? AND order_id=?',
      view.id,member.order);
    return {order:member.order,channel:member.channel,channelRef:member.channelRef,
      channelHandler:member.channelHandler,credentialDigest:entry.evidence_digest,
      credential:entry.evidence_signed?JSON.parse(entry.evidence_signed):null};
  });
  return {...view,provenance,
    adjudication:view.state==='conflicting'?{
      kept:true,
      message:'两份确凿交付证据均保留，关联不合并实做，须由独立组织裁决',
      sources:view.members.map(member=>({order:member.order,reservation:member.reservation?.id??null,
        receipt:member.reservation?.receipt??null})),
    }:null};
}
