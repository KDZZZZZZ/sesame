import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { activateResidentSteps, closeResidentSteps, residentStep } from '../resident-step.js';
import { createCapabilities } from '../index.js';
import { closeRecords,records } from '../records.js';

test('a resident OS process permits immediate task workspace release and preserves other callers',async t=>{
  const root=await mkdtemp(join(tmpdir(),'backtrader-task-release-')),storage=join(root,'plugin-storage');
  const a=join(root,'task-a'),b=join(root,'task-b');
  await Promise.all([mkdir(a),mkdir(b)]);
  const children=new Map(),paths=[];
  const childProgram=`
    const fs=require('node:fs'), token=JSON.parse(fs.readFileSync('boot.json','utf8')).token;
    fs.writeFileSync('ready.tmp',JSON.stringify({token,ready:true,pid:process.pid}));fs.renameSync('ready.tmp','ready.json');
    setInterval(()=>{
      if(fs.existsSync('stop-'+token))process.exit(0);
      if(!fs.existsSync('request.json'))return;
      const {id,request}=JSON.parse(fs.readFileSync('request.json','utf8'));fs.unlinkSync('request.json');
      fs.writeFileSync('result.tmp',JSON.stringify({id,token,response:{status:'completed',value:request.event.id}}));
      fs.renameSync('result.tmp','out-'+id);
    },25);
  `;
  const supervisor={context:{storageRoot:storage,workspaceRoot:null},capabilities:{async invoke(name,{cwd}){
    assert.equal(name,'host.process.exec');
    const child=spawn(process.execPath,['-e',childProgram],{cwd,windowsHide:true,stdio:'ignore'});
    const id='process-'+paths.length,done=once(child,'exit');paths.push(cwd);children.set(id,{child,done});
    await once(child,'spawn');return {type:'run',run:{id}};
  }},runs:{
    read:({id})=>({run:{status:children.get(id).child.exitCode===null?'running':'completed'}}),
    cancel:({id})=>children.get(id).child.kill(),
    async wait({id}){await children.get(id).done;return {reason:'settled',run:{status:'cancelled'}};},
  }};
  activateResidentSteps(supervisor);
  t.after(async()=>{try{await closeResidentSteps(supervisor);}finally{
    for(const {child} of children.values())child.kill();
    await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }});
  const request={instance:'shared-name',program:{programDigest:'fixed',adapterDigest:'adapter'},event:{id:'one'}};
  function step(workspace,session,event){
    const caller={context:{storageRoot:storage,workspaceRoot:workspace,sessionId:session}};
    return residentStep(caller,'fixture-python',{...request,event:{id:event}},undefined,10);
  }
  assert.equal((await step(a,'A','a')).value,'a');
  assert.equal((await step(b,'B','b')).value,'b');
  assert.equal(paths.length,2);
  assert.ok(paths.every(path=>dirname(path)===storage));
  await rm(a,{recursive:true}); // Windows refuses this if the live process owns any cwd inside the task.
  assert.equal((await step(b,'B','still-running')).value,'still-running');
  assert.equal(paths.length,2);
  supervisor.runs.cancel=supervisor.runs.wait=()=>{throw Error('Process port has already closed');};
  await closeResidentSteps(supervisor);
  assert.deepEqual(await readdir(storage),[]);
});

async function supervise(t, modes) {
  const workspace = await mkdtemp(join(tmpdir(), 'backtrader-resident-test-'));
  const running = new Map(), received = [], jobs = [];
  const host = {
    context: { storageRoot: workspace, workspaceRoot: workspace, sessionId: 'fixture' },
    capabilities: { async invoke(capability, {cwd}) {
      assert.equal(capability, 'host.process.exec');
      const run = { id: 'worker-' + (running.size + 1), status: 'running' }, mode = modes[running.size];
      assert.ok(mode, 'unexpected additional worker');
      running.set(run.id, run);
      const {token} = JSON.parse(await readFile(join(cwd, 'boot.json'), 'utf8'));
      await writeFile(join(cwd, 'ready.json'), JSON.stringify({token, ready: true}));
      jobs.push((async () => {
        const input = join(cwd, 'request.json');
        for (;;) {
          let envelope;
          try { envelope = JSON.parse(await readFile(input, 'utf8')); }
          catch (error) {
            if (run.status !== 'running') return;
            if (!['ENOENT','EPERM','EACCES','EBUSY'].includes(error.code)) throw error;
            await delay(5);
            continue;
          }
          received.push(envelope.request);
          if (mode !== 'unclaimed' && mode !== 'cancelled') await rm(input);
          if (mode === 'return') {
            const response = { status: 'completed', eventId: envelope.request.event.id, checkpoint: envelope.request.checkpoint };
            const final = join(cwd, 'out-' + envelope.id);
            await writeFile(final + '.tmp', JSON.stringify({ id: envelope.id, token, response }));
            await rename(final + '.tmp', final);
          } else {
            run.status = mode === 'cancelled' ? 'cancelled' : 'unknown';
            run.error = {code:'PROCESS_EXIT'};
          }
          return;
        }
      })());
      return {type:'run',run:{id:run.id}};
    }},
    runs: {
      read({id}) { return {run:running.get(id)}; },
      cancel({id}) { running.get(id).status='cancelled'; },
      wait({id}) { return {reason:'settled',run:running.get(id)}; },
    },
  };
  activateResidentSteps(host);
  t.after(async () => {
    try { await closeResidentSteps(host); await Promise.all(jobs); }
    finally { await rm(workspace, {recursive:true,force:true,maxRetries:8}); }
  });
  const request = {operation:'step',instance:'test',program:{programDigest:'program',adapterDigest:'adapter'},
    event:{id:'timer-1'},checkpoint:{state:{count:2}}};
  return { run:()=>residentStep(host, 'fixture-python', request, undefined, 15), request, received, running, host };
}

test('a genuinely unconfirmed process exit retains its cleanup error and still releases the Backtrader SQLite database',async t=>{
  const f=await supervise(t,['return']);
  await f.run();
  const before=records(f.host),originalWait=f.host.runs.wait;
  f.host.runs.wait=()=>({reason:'timeout'});
  try{
    await assert.rejects(createCapabilities(f.host).find(c=>c.name==='backtrader_dispose').execute(),{code:'PROCESS_CLEANUP_PENDING'});
    assert.notEqual(records(f.host),before);
  }finally{f.host.runs.wait=originalWait;closeRecords(f.host);}
});

test('a terminated worker leaves an unclaimed envelope and exactly one replacement evaluates the same checkpoint', async t => {
  const f=await supervise(t,['unclaimed','return']);
  const result=await f.run();
  assert.deepEqual(result.checkpoint,f.request.checkpoint);
  assert.equal(result.eventId,'timer-1');
  assert.equal(f.received.length,2);
  const {workdir:first,...p1}=f.received[0].program, {workdir:second,...p2}=f.received[1].program;
  assert.notEqual(first,second); assert.deepEqual(p1,p2);
  assert.deepEqual(f.received.map(v=>v.event.id),['timer-1','timer-1']);
  assert.deepEqual(f.received[0].checkpoint,f.received[1].checkpoint);
  assert.ok(!Object.hasOwn(f.request.program,'workdir'));
});

for (const [label,modes] of [
  ['an input already claimed by the evaluator', ['claimed']],
  ['a supervisor cancellation', ['cancelled']],
  ['a second unclaimed process exit', ['unclaimed','unclaimed']],
]) {
  test('reports '+label+' promptly and stops relaunching',async t=>{
    const f=await supervise(t,modes),start=performance.now();
    await assert.rejects(f.run(),{code:'PROCESS_EXIT'});
    assert.ok(performance.now()-start<8000,'should observe the process exit before the 15-second step deadline');
    assert.equal(f.running.size,modes.length);
  });
}
