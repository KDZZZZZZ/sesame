import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../',import.meta.url));
const argv = process.argv.slice(2);
const arg = (key,fallback) => argv.includes(key) ? argv[argv.indexOf(key)+1] : fallback;
const host = resolve(arg('--host',join(root,'../mt5agent')));
const site = resolve(arg('--site',join(root,'../sesame-site')));
const scratch = mkdtempSync(join(tmpdir(),'sesame-local-candidate-'));
const profiles = [['core','plugins/api-v1'],['optional','plugins/optional-api-v1']];
const json = v => Buffer.from(JSON.stringify(v,null,2)+'\n');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = p => JSON.parse(readFileSync(p,'utf8'));
const write = (p,bytes) => {mkdirSync(dirname(p),{recursive:true});writeFileSync(p,bytes);};
const git = (directory,args,env={}) => execFileSync('git',args,{cwd:directory,env:{...process.env,...env},maxBuffer:128*1024*1024}).toString().trim();
const command = (exe,args,cwd) => execFileSync(exe,args,{cwd,stdio:'inherit',maxBuffer:128*1024*1024});
const loadHost = path => import(pathToFileURL(join(host,path)).href);
const fileRef = (p,base) => {const bytes=readFileSync(p);return {path:relative(base,p).replaceAll('\\','/'),bytes:bytes.length,sha256:hash(bytes)};};

function freeze(repository,paths,label) {
  // Freeze working changes without touching the checkout, staged changes or refs.
  const env = {GIT_INDEX_FILE:join(scratch,label+'.index')};
  const head = git(repository,['rev-parse','HEAD']);
  git(repository,['read-tree',head],env);
  git(repository,['-c','core.autocrlf=false','add','-A','--',...paths],env);
  const tree = git(repository,['write-tree'],env);
  const date = git(repository,['show','-s','--format=%cI',head]);
  const commit = git(repository,['commit-tree',tree,'-p',head,'-m','Local protocol candidate snapshot'],{
    GIT_AUTHOR_NAME:'Sesame candidate builder',GIT_AUTHOR_EMAIL:'candidate@localhost',
    GIT_COMMITTER_NAME:'Sesame candidate builder',GIT_COMMITTER_EMAIL:'candidate@localhost',
    GIT_AUTHOR_DATE:date,GIT_COMMITTER_DATE:date,
  });
  return {commit,tree,base:head};
}
function sourceAt(ref) {
  if (!ref) return freeze(root,[...profiles.flatMap(([,p])=>[p+'/packages',p+'/bundle-profile.json',p+'/official-plugins.lock.json']), 'plugins/protocol', 'plugins/api-v1/scripts/plugin-lock.mjs','plugins/api-v1/scripts/catalog.mjs','plugins/api-v1/inventory-policy.json','.github/scripts/build-local-plugin-candidate.mjs','.github/scripts/plugin-r2.mjs'],'plugins');
  assert.match(ref,/^[a-f0-9]{40}$/);
  return {commit:git(root,['rev-parse',ref+'^{commit}']),tree:git(root,['rev-parse',ref+'^{tree}'])};
}
function extractSource(commit) {
  const tar = join(scratch,'source.tar'), directory=join(scratch,'source');
  mkdirSync(directory);
  git(root,['archive','--format=tar','--output',tar,commit,'--','plugins','.github/scripts']);
  command('tar',['-xf',tar,'-C',directory],root);
  return directory;
}
async function checkRegistration(extracted, lock, workDirectory) {
  const {Store}=await loadHost('modules/agent/store.js');
  const {PluginRegistry}=await loadHost('modules/agent/plugin-registry.js');
  let factories=0;
  const bindings=[];
  for (const pass of ['cold','restart']) {
    const store=new Store(workDirectory);
    try {
      const runtime={store,options:{officialPluginsDirectory:extracted}};
      const registry=runtime.plugins=new PluginRegistry(runtime);
      await registry.init();
      assert.equal(registry.entries.size,lock.packages.length);
      for (const scope of ['main','subagent']) {
        store.put('conversation',{id:'verify-'+scope,scope});
        store.put('plugin_loadout',{id:'verify-'+scope,plugin_ids:lock.packages.map(pkg=>pkg.id),disabled_ids:[]});
      }
      const mainNames=new Set(registry.activeTools('verify-main'));
      const childNames=new Set(registry.activeTools('verify-subagent'));
      for (const indexed of lock.packages) {
        const entry=registry.entry(indexed.id);
        assert.notEqual(entry.runtime_status,'failed',indexed.id+': '+JSON.stringify(entry.diagnostics));
        assert.equal(entry.digest,indexed.treeDigest);
        assert.equal(entry.version,indexed.version);
        assert.equal(entry.surface.digest,readJson(join(extracted,indexed.directory,'surface.lock.json')).digest);
        const declared=entry.capabilityManifest.capabilities, role={id:entry.id,agent:0,subagent:0,hostOnly:0,native:0,mcp:0};
        for (const capability of declared) {
          assert(['native','mcp'].includes(capability.binding.type),entry.id+'#'+capability.id);
          role[capability.binding.type]++;
          const owner=registry.toolOwners.get(capability.id);
          const isAgent=capability.consumers.includes('agent');
          const isChild=isAgent && entry.agent_scope!=='main' && !(entry.main_tool_names ?? []).includes(capability.id);
          assert.equal(owner===entry.id && mainNames.has(capability.id),isAgent,entry.id+'#'+capability.id+' main projection');
          assert.equal(owner===entry.id && childNames.has(capability.id),isChild,entry.id+'#'+capability.id+' subagent projection');
          if (isAgent) role.agent++; else role.hostOnly++;
          if (isChild) role.subagent++;
        }
        if (pass==='cold') bindings.push(role);
        if (pass==='cold' && entry.entry) {
          await registry.checkFactories(entry);
          factories++;
        }
      }
    } finally {store.close();}
  }
  return {coldRegistered:lock.packages.length,restartRegistered:lock.packages.length,nativeFactories:factories,bindings};
}

async function build() {
  const snapshot=sourceAt(arg('--source-commit')), destination=resolve(arg('--output',join(root,'output/protocol-candidate',snapshot.commit)));
  const source=extractSource(snapshot.commit);
  const fromSource = path => import(pathToFileURL(join(source,path)));
  const {buildLock,createArchive}=await fromSource('plugins/api-v1/scripts/plugin-lock.mjs');
  const {catalogPackage,readCatalogPolicy}=await fromSource('plugins/api-v1/scripts/catalog.mjs');
  const {readProtocolPackage}=await fromSource('plugins/protocol/package.mjs');
  const policy=readCatalogPolicy(root,snapshot.commit);
  const {extractPackages}=await loadHost('scripts/assemble-official-plugins.mjs');
  const {inspectPackage}=await loadHost('modules/agent/plugin-system/package.js');
  const {requireCapabilityManifest}=await loadHost('modules/plugins/capability-contract.js');
  const catalog={schemaVersion:2,apiVersion:'2',channel:'local-candidate',releases:[],plugins:[]};
  const receipt={schemaVersion:1,publication:'local-candidate',protocolVersion:'2026-07-28',source:snapshot,
    host:{version:readJson(join(host,'package.json')).version},profiles:[],packages:[]};
  const sourceArchive=join(destination,'plugin-source.tar.gz');
  write(sourceArchive,gzipSync(readFileSync(join(scratch,'source.tar'))));
  receipt.source.archive=fileRef(sourceArchive,destination);
  const all = new Set();
  for (const [profile,sourceRoot] of profiles) {
    const directory=join(source,sourceRoot), lock=buildLock(directory), archive=createArchive(directory,lock);
    const again=buildLock(directory);
    assert.deepEqual(again,lock,profile+' lock changed on second build');
    assert.deepEqual(createArchive(directory,again),archive,profile+' archive changed on second build');
    const archivePath=join(destination,profile,'plugins.tar.gz'), lockPath=join(destination,profile,'official-plugins.lock.json');
    write(archivePath,archive);write(lockPath,json(lock));
    const extracted=join(scratch,'verify-'+profile);mkdirSync(extracted);
    await extractPackages(archive,extracted);
    assert.deepEqual(readJson(join(extracted,'official-plugins.lock.json')),lock);
    const release={profile,tag:'local-'+profile+'-'+snapshot.commit.slice(0,12),sourceRoot,sourceCommit:snapshot.commit,
      archive:fileRef(archivePath,destination),lock:fileRef(lockPath,destination)};
    for (const pkg of lock.packages) {
      assert(!all.has(pkg.id),'duplicate package '+pkg.id);all.add(pkg.id);
      const files=Object.fromEntries(pkg.files.map(({path,sha256,bytes})=>{
        const raw=readFileSync(join(extracted,pkg.directory,path));
        assert.equal(raw.length,bytes,pkg.id+'/'+path);assert.equal(hash(raw),sha256,pkg.id+'/'+path);
        return [path,raw];
      }));
      const parsed=readProtocolPackage(files), loaded=inspectPackage(files);
      await requireCapabilityManifest(loaded.capabilityManifest,{pluginId:loaded.id,files});
      assert.equal(loaded.id,pkg.id);assert.equal(loaded.version,pkg.version);
      assert.equal(loaded.digest,pkg.treeDigest);assert.equal(loaded.surface.digest,parsed.surface.digest);
      const item=catalogPackage(pkg,parsed.manifest,parsed.capabilities,release,{classification:policy[pkg.directory],surface:parsed.surface});
      if (pkg.id === 'sesame/kurumi-replay') item.sitePreview = 'unlisted';
      item.review={automated:'host-package-loader-and-schema',human:'not-recorded'};
      catalog.plugins.push(item);
      receipt.packages.push({id:pkg.id,version:pkg.version,profile,treeDigest:loaded.digest,surfaceDigest:'sha256:'+loaded.surface.digest});
    }
    const registration=await checkRegistration(extracted,lock,join(scratch,profile+'-state'));
    catalog.releases.push(release);receipt.profiles.push({profile,registration,archive:release.archive,lock:release.lock,count:lock.packages.length,identicalBuilds:2});
  }
  const declared=profiles.flatMap(([,p])=>readJson(join(source,p,'bundle-profile.json')).packages);
  assert.equal(all.size,declared.length);assert(declared.every(id=>all.has(id)));
  assert(receipt.packages.some(p=>p.id==='sesame/plugin-optimizer' && p.profile==='optional'),'missing optional optimizer package');
  const bindings=receipt.profiles.flatMap(p=>p.registration.bindings);
  const existing=bindings.filter(item=>item.id!=='sesame/plugin-optimizer');
  const count=(field)=>existing.reduce((total,row)=>total+row[field],0);
  receipt.roles={migratedPackages:existing.length,mainAgent:count('agent'),subagent:count('subagent'),hostOnly:count('hostOnly'),optimizer:bindings.find(item=>item.id==='sesame/plugin-optimizer')};
  assert.equal(receipt.roles.mainAgent,293);
  assert.equal(receipt.roles.hostOnly,127);
  catalog.plugins.sort((a,b)=>a.id.localeCompare(b.id));
  const catalogPath=join(destination,'catalog.json');write(catalogPath,json(catalog));
  receipt.catalog=fileRef(catalogPath,destination);
  const preview=resolve(arg('--preview-output',join(site,'output/protocol-candidate',snapshot.commit)));
  cpSync(join(site,'site'),join(preview,'site'),{recursive:true,filter:p=>relative(join(site,'site'),p).split(/[\\/]/)[0]!=='draft'});
  const syncPath=join(site,'scripts/sync-plugin-preview.mjs');
  command(process.execPath,[syncPath,'--catalog-file',catalogPath],preview);
  command(process.execPath,[syncPath,'--check'],preview);
  const inventory=readJson(join(preview,'site/plugins/preview.json'));
  assert.equal(inventory.sourceCatalog.sha256,receipt.catalog.sha256);
  const unlisted=catalog.plugins.filter(p=>p.sitePreview === 'unlisted').map(p=>p.id);
  assert.deepEqual(inventory.packages.map(p=>p.id).sort(),[...all].filter(id=>!unlisted.includes(id)).sort());
  receipt.website={count:inventory.packages.length,unlisted};
  receipt.sitePreview=fileRef(join(preview,'site/plugins/preview.json'),destination);
  const desktop=arg('--desktop');
  if (desktop) {
    const binary=resolve(desktop), lockPath=resolve(arg('--desktop-core-lock',join(dirname(binary),'../core-plugins/official-plugins.lock.json')));
    const desktopLock=readJson(lockPath), core=receipt.packages.filter(p=>p.profile==='core');
    assert.deepEqual(Object.fromEntries(desktopLock.packages.map(p=>[p.id,p.treeDigest])),Object.fromEntries(core.map(p=>[p.id,p.treeDigest])),'Desktop core package digests differ');
    receipt.host.desktop=fileRef(binary,destination);receipt.host.coreLock=fileRef(lockPath,destination);
  }
  receipt.host.protocol=fileRef(join(host,'modules/plugins/package-protocol/source.lock.json'),destination);
  write(join(destination,'candidate.json'),json(receipt));
  console.log(JSON.stringify({destination,preview,packages:all.size,profiles:receipt.profiles.map(p=>[p.profile,p.count]),desktop:!!desktop},null,2));
}
try {await build();} finally {rmSync(scratch,{recursive:true,force:true});}
