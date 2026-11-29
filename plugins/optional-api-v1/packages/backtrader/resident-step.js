import { mkdir, mkdtemp, writeFile, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { digest, check } from '@sesame/plugin-sdk/protocol';

const instances=new Map(), workers=new Set(), owners=new Map(), MAX_WORKERS=8;
export function activateResidentSteps(host){
  if(!owners.has(host.context.storageRoot))owners.set(host.context.storageRoot,{host,root:resolve(host.context.storageRoot),scope:new AsyncResource('sesame.backtrader.workers')});
  return {ready:true};
}
const idleMs=30000, lifetime=240000, maxBytes=16*1024*1024;
const finished=new Set(['completed','cancelled','unknown','interrupted']);
async function sharedFile(action,signal){
  const deadline=performance.now()+2000;
  for(let delay=5;;delay=Math.min(50,delay*2)){
    signal.throwIfAborted();
    try{return await action();}
    catch(error){
      if(process.platform!=='win32' || !['EBUSY','EACCES','EPERM'].includes(error.code) || performance.now()>=deadline)throw error;
      await sleep(delay,undefined,{signal});
    }
  }
}
async function receipt(path,signal){
  try{
    const info=await sharedFile(()=>stat(path),signal);
    check(info.size<=maxBytes,'Worker receipt exceeded 16 MiB','PROCESS_EXIT');
    return JSON.parse(await sharedFile(()=>readFile(path,'utf8'),signal));
  }catch(error){if(error.code!=='ENOENT')throw error;}
}
async function file(worker,path,signal){
  let nextProbe=performance.now()+150;
  for(;;){
    signal.throwIfAborted();
    const value=await receipt(path,signal);
    if(value!==undefined)return value;
    if(performance.now()>=nextProbe){
      const {run}=await worker.owner.host.runs.read(worker.run);
      if(finished.has(run.status)){
        worker.ended=['completed','cancelled'].includes(run.status) || run.error?.code==='PROCESS_EXIT';
        const final=await receipt(path,signal);
        if(final!==undefined)return final;
        const error=new Error('Resident strategy process '+run.status+' before returning its step receipt.');
        error.code='PROCESS_EXIT';error.unexpectedExit=run.status==='completed' || (run.status==='unknown' && run.error?.code==='PROCESS_EXIT');
        throw error;
      }
      nextProbe=performance.now()+250;
    }
    await sleep(5,undefined,{signal});
  }
}
async function stopProcess(worker) {
  // The host may revoke process ports while disposing a package. Request an
  // orderly exit via this exact worker's private channel before asking the
  // host to cancel it. Never signal a PID ourselves to terminate it.
  await writeFile(join(worker.path,'stop-'+worker.token),'',{mode:0o600});
  try {await worker.owner.host.runs.cancel(worker.run,{reason:'Strategy worker released'});}
  catch { /* The Run may already be settled or its host closing. */ }
  try {
    const final=await worker.owner.host.runs.wait(worker.run,{until:'settled',timeoutMs:5000});
    if(final.reason!=='timeout' && (['completed','cancelled'].includes(final.run?.status) || final.run?.error?.code==='PROCESS_EXIT'))return;
  } catch { /* Use independently verified process exit below. */ }
  if(!worker.pid){
    const ready=await receipt(join(worker.path,'ready.json'),new AbortController().signal);
    if(ready?.token===worker.token && Number.isSafeInteger(ready.pid) && ready.pid>0)worker.pid=ready.pid;
  }
  if(worker.pid){
    const until=performance.now()+2500;
    do{
      try{process.kill(worker.pid,0);}
      catch(error){if(error.code==='ESRCH')return;throw error;}
      await sleep(25);
    }while(performance.now()<until);
  }
  check(false,'The resident process has no confirmed exit yet','PROCESS_CLEANUP_PENDING');
}
async function retire(worker){
  if(worker.closing)return worker.closing;
  worker.closed=true;clearTimeout(worker.idle);clearTimeout(worker.retry);
  if(instances.get(worker.key)===worker)instances.delete(worker.key);
  worker.closing=(async()=>{
    // Disposal may race mkdtemp or process admission. Wait for the exact
    // launch result before cancelling its Run or removing its working files.
    await worker.launch?.catch(()=>{});
    if(worker.run && !worker.ended) {
      await stopProcess(worker);
      worker.ended=true;
    }
    const path=worker.path;
    if(path && dirname(resolve(path))===worker.owner.root && basename(path).startsWith('.backtrader-worker-'))
      await rm(path,{recursive:true,force:true,maxRetries:10,retryDelay:100});
    workers.delete(worker);
  })().catch(error=>{
    // Keep an uncertain process in the bounded set. No other task can acquire
    // it or remove its directory while its supervisor still has an open Run.
    worker.closing=undefined;
    worker.retry=setTimeout(()=>void retire(worker).catch(()=>{}),5000);worker.retry.unref?.();
    throw error;
  });
  return worker.closing;
}
function acquire(host,key,python){
  const previous=instances.get(key);
  if(previous && !previous.closed && performance.now()-previous.started<lifetime)return previous;
  if(previous && !previous.busy)void retire(previous).catch(()=>{});
  check(workers.size<MAX_WORKERS,'All resident strategy workers are busy','RESOURCE_EXHAUSTED');
  const owner=owners.get(host.context.storageRoot);
  check(owner,'The Backtrader worker supervisor has not started','PREREQUISITE_REQUIRED');
  const worker={owner,key,python,token:randomBytes(32).toString('hex'),started:performance.now(),tail:Promise.resolve(),busy:0};
  instances.set(key,worker);workers.add(worker);return worker;
}
async function launch(w){
  // The supervisor can outlive many task workspaces. Its process and IPC
  // files must have the same lifetime, particularly on Windows where a live
  // process holds an undeletable handle to its current directory.
  await mkdir(w.owner.root,{recursive:true});
  w.path=await mkdtemp(join(w.owner.root,'.backtrader-worker-'));
  await writeFile(join(w.path,'boot.json'),JSON.stringify({token:w.token,memoryMiB:768,idleMs:idleMs+5000,lifetimeMs:lifetime+10000}),{mode:0o600});
  check(!w.closed,'Strategy worker was released before launch','PROCESS_EXIT');
  const launched=await w.owner.scope.runInAsyncScope(()=>w.owner.host.capabilities.invoke('host.process.exec',
    {argv:[w.python,'-I','-B',fileURLToPath(new URL('./resident_step.py',import.meta.url)),w.path],cwd:w.path,timeoutMs:lifetime+15000}));
  check(launched.type==='run','The host must supervise the strategy worker','PROCESS_EXIT');w.run=launched.run;
}
async function initialize(w,signal){
  w.launch=launch(w);
  await w.launch;
  check(!w.closed,'Strategy worker was released during launch','PROCESS_EXIT');
  const ready=await file(w,join(w.path,'ready.json'),signal);
  check(ready.token===w.token && ready.ready===true,ready.error ?? 'Strategy worker startup failed','PROCESS_EXIT');
  if(Number.isSafeInteger(ready.pid) && ready.pid>0)w.pid=ready.pid;
}
export async function residentStep(host,python,request,signal,timeout){
  const key=digest([host.context.storageRoot,host.context.workspaceRoot,host.context.ownerSessionId ?? host.context.sessionId,python,
    request.instance,request.program.programDigest,request.program.adapterDigest]);
  const deadline=AbortSignal.timeout(Math.max(1,timeout)*1000), stop=signal?AbortSignal.any([signal,deadline]):deadline;
  for(let attempt=0;;attempt++){
    const w=acquire(host,key,python);
    clearTimeout(w.idle);w.busy++;
    const work=w.tail.then(async()=>{
      stop.throwIfAborted();
      if(w.closed)throw Object.assign(new Error('Worker ended before the queued step.'),{code:'PROCESS_EXIT',unclaimed:true});
      let published=false;
      try{
        if(!w.run)await initialize(w,stop);
        const id=randomUUID(),src=join(w.path,'pending-'+id),target=join(w.path,'out-'+id);
        const material=JSON.stringify({id,token:w.token,request:{...request,program:{...request.program,workdir:w.path}}});
        check(Buffer.byteLength(material)<=32*1024*1024,'Strategy step input exceeds 32 MiB','INVALID_ARGUMENT');
        await writeFile(src,material,{mode:0o600});await sharedFile(()=>rename(src,join(w.path,'request.json')),stop);
        published=true;
        const result=await file(w,target,stop);
        check(result.id===id && result.token===w.token,'Unrelated worker reply','PROCESS_EXIT');
        await sharedFile(()=>rm(target,{force:true}),stop);return result.response;
      }catch(error){
        if(error.unexpectedExit){
          // The Python worker removes the request before evaluating any strategy
          // code. A claimed step may have run, so it is never guessed or replayed here.
          error.unclaimed=!published;
          if(published){
            try{error.unclaimed=(await sharedFile(()=>stat(join(w.path,'request.json')),stop)).isFile();}
            catch(cause){if(cause.code!=='ENOENT')throw cause;}
          }
        }
        throw error;
      }
    });
    w.tail=work.catch(()=>retire(w)).catch(()=>{});
    try{return await work;}
    catch(error){
      await retire(w);
      if(deadline.aborted && !signal?.aborted)throw Object.assign(new Error('The resident step exceeded its deadline.'),{code:'TIMEOUT'});
      if(attempt || !error.unclaimed || stop.aborted)throw error;
    }finally{
      w.busy--;
      if(!w.busy&&!w.closed){w.idle=setTimeout(()=>void retire(w).catch(()=>{}),idleMs);w.idle.unref?.();}
    }
  }
}
export async function closeResidentSteps(host){
  await Promise.all([...workers].filter(w=>w.owner===owners.get(host.context.storageRoot)).map(retire));
  owners.get(host.context.storageRoot)?.scope.emitDestroy();owners.delete(host.context.storageRoot);
}
