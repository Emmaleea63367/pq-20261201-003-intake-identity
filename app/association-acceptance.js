import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Desk } from './desk.js';
import { Terminal } from '../terminal/simulator.js';
import { readInput } from './files.js';
import { checksum,keypair,stamp } from '../core/proof.js';

const scenario=readInput(fileURLToPath(new URL('../fixtures/association.json',import.meta.url)));
const root=mkdtempSync(join(tmpdir(),'reserve-association-'));
const deskRoot=join(root,'desk');
let at=20;
let desk;
const terminals=new Map();
const clock=()=>at;
const image=checksum('approved simulated terminal image for cross channel');
const run=(actor,op,input={},operation)=>desk.execute(actor,op,input,{operation});
const channelSecrets=new Map();

function setup() {
  const identity=Desk.create(deskRoot,{name:scenario.name,admin:{id:'security',organization:'control-team'}},{clock});
  desk=new Desk(deskRoot,{clock});
  for (const operator of [
    {id:'dispatch',organization:'reserve-ops',role:'dispatcher',zone:scenario.zone},
    {id:'inspect',organization:'assurance',role:'inspector',zone:scenario.zone},
    {id:'audit',organization:'record-review',role:'auditor'},
  ]) run('security','add-operator',operator);
  run('security','install-profile',{
    id:scenario.profile,revision:1,zone:scenario.zone,image,features:scenario.features,maxAge:120,
  });
  const evidence=[];
  for (const station of scenario.stations) {
    const path=join(root,station);
    const init=Terminal.create(path,{station,desk:identity.name,public:identity.public});
    const terminal=new Terminal(path);
    terminals.set(station,terminal);
    run('security','enroll-station',{id:station,zone:scenario.zone,profile:scenario.profile,
      public:init.public,capacity:10});
    evidence.push(terminal.observe(at,{boot:'initial',image,features:scenario.features}));
  }
  run('inspect','import-observations',{
    id:'station-evidence',zone:scenario.zone,items:evidence,manifest:evidence.map(checksum),
  });
  return identity;
}

function openChannelRequest(spec) {
  channelSecrets.set(spec.channel,keypair());
  run('dispatch','open-order',{
    id:spec.order,zone:scenario.zone,product:'diesel-demo',quantity:4,purpose:'exercise',due:200,
    channel:spec.channel,channelRef:spec.ref,channelHandler:spec.handler,
  },'open-'+spec.order);
  run('inspect','confirm-order',{order:spec.order});
  return channelCredential(spec);
}

function channelCredential(spec,issuedAt=at) {
  const pair=channelSecrets.get(spec.channel);
  const payload={channel:spec.channel,channelRef:spec.ref,channelHandler:spec.handler,
    work:spec.order,issuedAt,credentialKey:pair.public};
  return stamp('reserve-desk/channel-credential/v1',payload,pair.secret);
}

function operate(station,reservation,action='produce') {
  return desk.terminal('dispatch',terminals.get(station),{reservation,action});
}

try {
  const identity=setup();

  // 1. 两个渠道各开一单，各自编号、各自原经办人，分别预约到两个本地终端并签发
  const dutyCredential=openChannelRequest(scenario.duty);
  const paperCredential=openChannelRequest(scenario.paper);
  run('dispatch','reserve',{id:scenario.duty.reservation,order:scenario.duty.order,
    station:'primary',expires:80},'reserve-duty');
  run('dispatch','reserve',{id:scenario.paper.reservation,order:scenario.paper.order,
    station:'reserve',expires:80},'reserve-paper');
  run('dispatch','issue-permit',{reservation:scenario.duty.reservation},'issue-duty');
  run('dispatch','issue-permit',{reservation:scenario.paper.reservation},'issue-paper');

  // 2. 两个终端都实际合成出库凭单；纸单终端的回执先送达，值班终端回执迟到
  at=22;
  const dutyEffect=operate('primary',scenario.duty.reservation);
  const paperEffect=operate('reserve',scenario.paper.reservation);
  run('inspect','record-receipt',paperEffect.receipt);
  assert.equal(run('dispatch','reservation-status',{reservation:scenario.paper.reservation}).receipt.outcome,
    'produced');

  // 3. 相似但未认定前，系统只允许开待确认，不能据此并单或取消任一独立请求
  const similar=run('dispatch','flag-similar',{
    id:'similarity-note',orders:[scenario.duty.order,scenario.paper.order],
    reason:'品类数量相同，先挂待确认，不自动取消',
  });
  assert.equal(similar.state,'pending');
  assert.throws(()=>run('inspect','decide-association',
    {id:'similarity-note',decision:'link',primary:scenario.paper.order}),{code:'STATE'});
  run('inspect','decide-association',{id:'similarity-note',decision:'reject',
    primary:scenario.duty.order,reason:'待确认阶段不并单，转正式凭据认定'});

  // 4. 两边各自的可信凭据到达，独立经办认定属于同一项已核准放行动作（以纸单为主办）
  const linked=run('inspect','request-association',{
    id:scenario.association,orders:[scenario.duty.order,scenario.paper.order],
    reason:'两渠道可信凭据指向同一核准放行动作',
    evidence:{
      [scenario.duty.order]:{credential:dutyCredential},
      [scenario.paper.order]:{credential:paperCredential},
    },
  },'request-link');
  assert.equal(linked.state,'pending');
  const decided=run('inspect','decide-association',
    {id:scenario.association,decision:'link',primary:scenario.paper.order},'decide-link');
  assert.equal(decided.state,'linked');
  assert.equal(decided.sharedExecutable,scenario.paper.order);
  // 从属（值班）已下发许可被撤销进入复核，但凭单与回执归属不挪动
  const dutyClaim=run('dispatch','reservation-status',{reservation:scenario.duty.reservation});
  assert.equal(dutyClaim.reservation.state,'review');
  assert.equal(dutyClaim.permit.revoked_at!==null,true);
  // 并单后从属请求不能再独立预约或签发
  assert.throws(()=>run('dispatch','reserve',{id:'duty-again',order:scenario.duty.order,
    station:'primary',expires:90}),{code:'DENIED'});

  // 5. 迟到的值班终端真实回执到达，与再次判定相遇：两边都有确凿交付，保留冲突与两个出处
  at=24;
  run('inspect','record-receipt',dutyEffect.receipt,'record-duty-late');
  const conflict=run('dispatch','association-explain',{id:scenario.association});
  assert.equal(conflict.state,'conflicting');
  assert.equal(conflict.producedEvidence,2);
  assert.equal(conflict.adjudication.kept,true);
  assert.deepEqual(conflict.adjudication.sources.map(s=>s.order).sort(),
    [scenario.duty.order,scenario.paper.order]);
  // 两份实做仍然各自独立可查，没有被合并成一份
  for (const reservation of [scenario.duty.reservation,scenario.paper.reservation]) {
    const trace=run('dispatch','reservation-status',{reservation});
    assert.equal(trace.receipt.outcome,'produced');
  }

  // 6. 后续证据证明两单本来独立，更正关联：恢复各自尚可执行部分，已属实做不挪动
  const split=run('inspect','correct-association',
    {id:scenario.association,reason:'独立裁决：两笔对应不同核准动作，恢复独立办理'},'correct-link');
  assert.equal(split.state,'split');
  const restored=split.events.find(e=>e.action==='split-case').note.restored;
  // 从属（值班）曾因并单撤销且已有真实回执：保留既有结果待复核，不把回执挪给另一单
  const dutyRestore=restored.find(r=>r.order===scenario.duty.order);
  const paperRestore=restored.find(r=>r.order===scenario.paper.order);
  assert.equal(dutyRestore.executable,'review-existing-result');
  assert.equal(paperRestore.executable,'observed');
  // 归属不变：值班回执仍挂在值班预约，纸单回执仍挂在纸单预约
  assert.equal(run('dispatch','reservation-status',
    {reservation:scenario.duty.reservation}).reservation.order_id,scenario.duty.order);
  assert.equal(run('dispatch','reservation-status',
    {reservation:scenario.paper.reservation}).reservation.order_id,scenario.paper.order);
  // 已 split 后两边均可独立推进各自回执的复核，凭单来源仍是原许可
  assert.equal(run('inspect','reconcile-receipt',
    {reservation:scenario.paper.reservation,decision:'recognize-produced'}).state,'completed');
  assert.equal(run('inspect','reconcile-receipt',
    {reservation:scenario.duty.reservation,decision:'recognize-produced'}).state,'completed');

  // 7. 全库巡检与审计链仍然完整
  const checked=run('audit','inspect');
  assert.equal(checked.valid,true);
  const journal=run('audit','audit',{entity:scenario.association,limit:50});
  const actions=journal.entries.map(e=>e.action);
  for (const expected of ['association-open','association-link','association-conflict','association-split']) {
    assert.ok(actions.includes(expected),'审计缺少 '+expected);
  }
  const provenance=run('dispatch','order-associations',{order:scenario.duty.order});
  assert.equal(provenance.channel,scenario.duty.channel);
  assert.equal(provenance.channelRef,scenario.duty.ref);
  const explain=run('dispatch','association-explain',{id:scenario.association});
  assert.deepEqual(explain.provenance.map(p=>p.channel).sort(),
    [scenario.duty.channel,scenario.paper.channel]);
  // 两个原始渠道、原编号与原经办人均可在认定档案中追溯
  assert.deepEqual(explain.provenance.map(p=>p.channelHandler).sort(),
    [scenario.duty.handler,scenario.paper.handler].sort());

  console.log(JSON.stringify({
    status:'验收通过',
    terminals:scenario.stations,
    stages:{similarity:'pending-then-rejected',link:decided.state,
      conflict:conflict.state,split:split.state},
    producedEvidence:conflict.producedEvidence,
    reconciled:[scenario.duty.reservation,scenario.paper.reservation],
    auditEntries:journal.entries.length,
    inspectionValid:checked.valid,
  },null,2));
} finally {
  for (const terminal of terminals.values()) terminal.close();
  desk?.close();
  rmSync(root,{recursive:true,force:true});
}
