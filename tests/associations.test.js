import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { setup } from './world.js';

function twoChannels(s,values={}) {
  s.profile();
  s.enroll('primary',{capacity:12});
  s.enroll('backup',{capacity:12});
  const duty=s.channelRequest('duty-order','duty-system',values.duty??{});
  const paper=s.channelRequest('paper-order','paper-transcript',values.paper??{});
  return {duty,paper};
}

function linkCase(s,id='link-a',orders=['duty-order','paper-order'],primary='duty-order') {
  const evidence={
    'duty-order':s.evidenceFor('duty-system','duty-order'),
    'paper-order':s.evidenceFor('paper-transcript','paper-order'),
  };
  const opened=s.dispatcher('request-association',{id,orders,reason:'两边凭据指向同一核准放行动作',evidence});
  assert.equal(opened.state,'pending');
  return s.inspect('decide-association',{id,decision:'link',primary});
}

test('两份渠道记录各带可信凭据可认定同一项，关联后共用一项可执行资格',t=>{
  const s=setup(t);
  twoChannels(s);
  const linked=linkCase(s);
  assert.equal(linked.state,'linked');
  assert.equal(linked.sharedExecutable,'duty-order');
  assert.deepEqual(linked.members.map(m=>[m.order,m.role]).sort(),
    [['duty-order','primary'],['paper-order','secondary']]);
  const view=s.dispatcher('association',{id:'link-a'});
  assert.deepEqual(view.members.map(m=>m.channel).sort(),['duty-system','paper-transcript']);
  assert.equal(view.producedEvidence,0);
  // 从属请求不能再独立预约或签发
  assert.throws(()=>s.reserve('paper-claim','paper-order','backup'),{code:'DENIED'});
  assert.throws(()=>s.dispatcher('close-order',{order:'paper-order'}),{code:'DENIED'});
  // 主办请求仍可正常预约与签发
  assert.equal(s.reserve('duty-claim','duty-order','primary').state,'held');
  s.issue('duty-claim');
  assert.equal(s.inspect('reservation-status',{reservation:'duty-claim'}).reservation.state,'dispatched');
});

test('同一渠道原编号重复登记被拒绝，不同渠道允许各自编号',t=>{
  const s=setup(t);
  s.profile();s.enroll();
  s.channelRequest('one','duty-system',{channelRef:'dup-ref'});
  assert.throws(()=>s.channelRequest('two','duty-system',{channelRef:'dup-ref'}),{code:'CONFLICT'});
  s.channelRequest('three','paper-transcript',{channelRef:'dup-ref'});
  assert.equal(s.dispatcher('order-associations',{order:'one'}).channel,'duty-system');
});

test('相似产品数量只生成待确认，不能自动并单或取消独立请求',t=>{
  const s=setup(t);
  twoChannels(s,{paper:{quantity:5}});
  const flagged=s.dispatcher('flag-similar',{
    id:'sim-a',orders:['duty-order','paper-order'],reason:'品类相同数量接近，需人工确认',
  });
  assert.equal(flagged.state,'pending');
  assert.equal(flagged.basis,'similarity');
  // 相似不能作为并单依据
  assert.throws(()=>s.inspect('decide-association',{id:'sim-a',decision:'link',primary:'duty-order'}),
    {code:'STATE'});
  // 两个独立请求都仍然可以各自预约，没有被自动取消
  assert.equal(s.reserve('duty-claim','duty-order','primary').state,'held');
  assert.equal(s.reserve('paper-claim','paper-order','backup').state,'held');
  // 不够相似则不能开待确认（同品类但数量相差超过 2）
  s.channelRequest('other-order','paper-transcript',{quantity:9,channelRef:'paper-ref-other'});
  assert.throws(()=>s.dispatcher('flag-similar',{
    id:'sim-b',orders:['duty-order','other-order'],reason:'x',
  }),{code:'INPUT'});
});

test('凭据签名或归属被篡改时认定被拒绝',t=>{
  const s=setup(t);
  twoChannels(s);
  const good=s.evidenceFor('duty-system','duty-order');
  const forged=structuredClone(good);
  forged.credential.payload.channelRef='changed-ref';
  assert.throws(()=>s.dispatcher('request-association',{
    id:'bad-a',orders:['duty-order','paper-order'],reason:'x',
    evidence:{'duty-order':forged,'paper-order':s.evidenceFor('paper-transcript','paper-order')},
  }),{code:'SIGNATURE'});
  const wrongWork=s.credential('duty-system','paper-order');
  assert.throws(()=>s.dispatcher('request-association',{
    id:'bad-b',orders:['duty-order','paper-order'],reason:'x',
    evidence:{'duty-order':{credential:wrongWork.payload},
      'paper-order':s.evidenceFor('paper-transcript','paper-order')},
  }),{code:'INTEGRITY'});
});

test('一边已下发结果不明、另一边仍预约：并单后从属预约撤销且保留占用待查',t=>{
  const s=setup(t);
  twoChannels(s);
  // 纸单一侧先预约并下发（结果不明）
  s.reserve('paper-claim','paper-order','primary');
  s.issue('paper-claim');
  // 值班一侧只预约（held）
  s.reserve('duty-claim','duty-order','backup');
  // 以纸单为主办认定同一项
  const linked=linkCase(s,'link-a',['duty-order','paper-order'],'paper-order');
  const paper=linked.members.find(m=>m.order==='paper-order');
  const duty=linked.members.find(m=>m.order==='duty-order');
  assert.equal(paper.role,'primary');
  assert.equal(duty.role,'secondary');
  // 从属 held 预约被释放，不再占用名额
  assert.equal(duty.reservation,null);
  assert.equal(s.inspect('reservation-status',{reservation:'duty-claim'}).reservation.state,'released');
  // 主办的下发预约保持 dispatched 不变
  assert.equal(paper.reservation.state,'dispatched');
  assert.throws(()=>s.reserve('duty-retry','duty-order','backup'),{code:'DENIED'});
});

test('从属侧已下发许可在并单时撤销进入复核，原真实回执仍按完整审批来源复核',t=>{
  const s=setup(t);
  twoChannels(s);
  s.reserve('paper-claim','paper-order','primary');
  s.issue('paper-claim');
  s.reserve('duty-claim','duty-order','backup');
  s.issue('duty-claim');
  // 从属（值班）终端已实际产出凭单，回执尚未登记
  s.time(11);
  const result=s.operate('backup','duty-claim','produce');
  const linked=linkCase(s,'link-a',['duty-order','paper-order'],'paper-order');
  const duty=linked.members.find(m=>m.order==='duty-order');
  assert.equal(duty.reservation.state,'review');
  assert.equal(duty.reservation.permitRevoked!==null,true);
  // 迟到但真实的回执仍可用其原始许可与来源登记、复核
  s.time(12);
  const recorded=s.record(result);
  assert.equal(recorded.state,'review');
  assert.equal(s.reconcile('duty-claim','recognize-produced').state,'completed');
  // 凭单与回执没有被挪给主办单
  const trace=s.inspect('reservation-status',{reservation:'duty-claim'});
  assert.equal(trace.reservation.order_id,'duty-order');
  assert.equal(trace.receipt.outcome,'produced');
});

test('两边都有确凿交付证据时保留冲突和两个出处，不把两份实做合并成一份',t=>{
  const s=setup(t);
  twoChannels(s);
  s.reserve('duty-claim','duty-order','primary');
  s.issue('duty-claim');
  s.reserve('paper-claim','paper-order','backup');
  s.issue('paper-claim');
  s.time(11);
  const dutyResult=s.operate('primary','duty-claim','produce');
  const paperResult=s.operate('backup','paper-claim','produce');
  s.record(dutyResult);
  const linked=linkCase(s);
  assert.equal(linked.state,'linked');
  // 第二份真实回执迟到登记，触发冲突（从属许可已撤销，回执进入复核）
  const conflicted=s.record(paperResult);
  assert.equal(conflicted.state,'review');
  const view=s.dispatcher('association-explain',{id:'link-a'});
  assert.equal(view.state,'conflicting');
  assert.equal(view.producedEvidence,2);
  assert.equal(view.adjudication.kept,true);
  assert.deepEqual(view.adjudication.sources.map(x=>x.order).sort(),['duty-order','paper-order']);
  // 两份回执与各自预约、出处仍然各自独立可查
  for (const id of ['duty-claim','paper-claim']) {
    const trace=s.inspect('reservation-status',{reservation:id});
    assert.equal(trace.receipt.outcome,'produced');
  }
});

test('回执迟到与再次判定相遇：先并单后第二份凭单到达即冲突',t=>{
  const s=setup(t);
  twoChannels(s);
  s.reserve('duty-claim','duty-order','primary');
  s.issue('duty-claim');
  s.reserve('paper-claim','paper-order','backup');
  s.issue('paper-claim');
  s.time(11);
  const dutyResult=s.operate('primary','duty-claim','produce');
  s.record(dutyResult);
  // 此时纸单终端已产出，但调度台还没收到回执
  const paperResult=s.operate('backup','paper-claim','produce');
  // 先完成并单认定
  const linked=linkCase(s);
  assert.equal(linked.state,'linked');
  // 迟到回执到达，与再次判定路径相遇
  s.record(paperResult);
  const view=s.dispatcher('association',{id:'link-a'});
  assert.equal(view.state,'conflicting');
  assert.equal(view.conflictAt!==null,true);
  // 冲突状态不能直接再并单，必须先更正
  assert.throws(()=>s.inspect('decide-association',{id:'link-a',decision:'link',primary:'duty-order'}),
    {code:'STATE'});
});

test('更正为独立后恢复各自尚可执行部分，不挪动已属原办理的凭单回执',t=>{
  const s=setup(t);
  twoChannels(s);
  s.reserve('duty-claim','duty-order','backup');
  s.issue('duty-claim');
  s.reserve('paper-claim','paper-order','primary');
  s.issue('paper-claim');
  const linked=linkCase(s,'link-a',['duty-order','paper-order'],'paper-order');
  const duty=linked.members.find(m=>m.order==='duty-order');
  assert.equal(duty.reservation.state,'review');
  // 更正：证据证明两单本来独立
  const split=s.inspect('correct-association',{id:'link-a',reason:'后续凭据显示两单对应不同核准动作'});
  assert.equal(split.state,'split');
  const restored=split.events.find(e=>e.action==='split-case').note.restored;
  const dutyRestore=restored.find(r=>r.order==='duty-order');
  // 无回执、仅因并单撤销的从属许可恢复可执行
  assert.equal(dutyRestore.executable,'dispatched');
  const trace=s.inspect('reservation-status',{reservation:'duty-claim'});
  assert.equal(trace.reservation.state,'dispatched');
  assert.equal(trace.permit.revoked_at,null);
  // 恢复后两边都能再次独立预约新资格（既有许可仍在）
  assert.equal(s.dispatcher('permit-status',{reservation:'duty-claim'}).eligible,true);
  assert.equal(s.dispatcher('permit-status',{reservation:'paper-claim'}).eligible,true);
  // 已 split 的关联不再阻挡任何一边
  s.time(13);
  assert.doesNotThrow(()=>s.operate('backup','duty-claim','produce'));
});

test('更正不会恢复已经释放的 held 预约，也不会动已复核的真实结果',t=>{
  const s=setup(t);
  twoChannels(s);
  s.reserve('paper-claim','paper-order','primary');
  s.issue('paper-claim');
  s.reserve('duty-claim','duty-order','backup');
  s.time(11);
  const result=s.operate('primary','paper-claim','produce');
  s.record(result);
  s.reconcile('paper-claim','recognize-produced');
  const linked=linkCase(s,'link-a',['duty-order','paper-order'],'paper-order');
  const duty=linked.members.find(m=>m.order==='duty-order');
  assert.equal(duty.reservation,null);
  const split=s.inspect('correct-association',{id:'link-a',reason:'核验为两笔独立办理'});
  const restored=split.events.find(e=>e.action==='split-case').note.restored;
  assert.equal(restored.find(r=>r.order==='duty-order').executable,null);
  // 已完成的真实结果归属不变
  const paper=split.members.find(m=>m.order==='paper-order');
  assert.equal(paper.reservation.state,'completed');
  assert.equal(paper.reservation.receipt.outcome,'produced');
  // 值班单 released 后可重新预约自己的新资格
  assert.equal(s.reserve('duty-new','duty-order','backup').state,'held');
});

test('驳回相似待确认后两单保持独立，历史过程可完整追溯',t=>{
  const s=setup(t);
  twoChannels(s);
  const flagged=s.dispatcher('flag-similar',{
    id:'sim-a',orders:['duty-order','paper-order'],reason:'人工待确认',
  });
  const rejected=s.inspect('decide-association',{id:'sim-a',decision:'reject',primary:'duty-order',
    reason:'凭据显示为不同核准动作'});
  assert.equal(rejected.state,'split');
  assert.equal(rejected.basis,'correction');
  // 没有任何订单留在活动关联成员表中
  for (const order of ['duty-order','paper-order']) {
    assert.equal(s.db().get('SELECT 1 FROM active_membership WHERE order_id=?',order),undefined);
  }
  assert.equal(s.reserve('duty-claim','duty-order','primary').state,'held');
  assert.equal(s.reserve('paper-claim','paper-order','backup').state,'held');
  const page=s.dispatcher('association-page',{zone:'north'});
  assert.equal(page.items[0].events.map(e=>e.action)[0],'open-case');
});

test('关联全流程进入审计链并通过全库巡检',t=>{
  const s=setup(t);
  twoChannels(s);
  linkCase(s);
  s.inspect('correct-association',{id:'link-a',reason:'独立裁决更正'});
  const inspect=s.audit('inspect');
  assert.equal(inspect.valid,true);
  const actions=s.audit('audit',{entity:'link-a',limit:50}).entries.map(e=>e.action);
  assert.ok(actions.includes('association-open'));
  assert.ok(actions.includes('association-link'));
  assert.ok(actions.includes('association-split'));
});

function race(program,args) {
  return new Promise((resolve,reject)=>{
    const proc=spawn(process.execPath,['--input-type=module','-e',program,...args],{stdio:['ignore','pipe','pipe']});
    const stdout=[];
    const stderr=[];
    proc.stdout.on('data',data=>stdout.push(data));
    proc.stderr.on('data',data=>stderr.push(data));
    proc.on('error',reject);
    proc.on('close',status=>resolve({status,out:Buffer.concat(stdout).toString(),error:Buffer.concat(stderr).toString()}));
  });
}

test('未签名的录入说明不能作为并单依据，必须有渠道私钥签名凭据',t=>{
  const s=setup(t);
  twoChannels(s);
  const unsigned={credential:{channel:'duty-system',channelRef:'duty-ref-duty-order',
    channelHandler:'handler-duty-system',issuedAt:10,work:'duty-order'}};
  // 请求阶段只建立待确认档案，不会因未签名而失败
  s.dispatcher('request-association',{
    id:'unsigned-case',orders:['duty-order','paper-order'],reason:'x',
    evidence:{'duty-order':unsigned,'paper-order':s.evidenceFor('paper-transcript','paper-order')},
  });
  // 但并单判定必须拒绝未签名凭据
  assert.throws(()=>s.inspect('decide-association',
    {id:'unsigned-case',decision:'link',primary:'duty-order'}),{code:'DENIED'});
  assert.equal(s.dispatcher('association',{id:'unsigned-case'}).state,'pending');
});

test('巡检能发现被篡改的关联凭据和悬空活动成员',t=>{
  const s=setup(t);
  twoChannels(s);
  linkCase(s);
  assert.equal(s.audit('inspect').valid,true);
  s.db().change('UPDATE association_orders SET evidence_digest=? WHERE association=?',
    'a'.repeat(64),'link-a');
  const checked=s.audit('inspect');
  assert.equal(checked.valid,false);
  assert.ok(checked.issues.some(i=>i.group==='associations'&&i.id==='link-a'));
});

test('两个进程同时把同一对请求挂待确认，只有一个能建立未决关联',async t=>{
  const s=setup(t);
  twoChannels(s);
  const deskModule=new URL('../app/desk.js',import.meta.url).href;
  const program=`
    const deskModule=process.argv[1];
    const {Desk}=await import(deskModule);
    const desk=new Desk(process.argv[2],{clock:()=>12});
    const id=process.argv[3];
    try {
      const view=desk.execute('dispatch','flag-similar',
        {id,orders:['duty-order','paper-order'],reason:'并发挂待确认'});
      console.log(JSON.stringify({state:view.state,id}));
    } catch(error) {
      console.log(JSON.stringify({error:error.code,id}));
    } finally {
      desk.close();
    }
  `;
  const results=await Promise.all(['case-x','case-y']
    .map(id=>race(program,[deskModule,s.deskPath,id])));
  for (const result of results) assert.equal(result.status,0,result.error);
  const parsed=results.map(result=>JSON.parse(result.out));
  assert.equal(parsed.filter(entry=>entry.state==='pending').length,1);
  assert.equal(parsed.filter(entry=>entry.error==='CONFLICT').length,1);
  assert.equal(s.dispatcher('association-page',{zone:'north'}).items.length,1);
});
