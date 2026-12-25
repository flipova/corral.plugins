'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const plugin=require('../index.cjs');

const exec=(cwd,args)=>{
  const r=spawnSync('git',args,{cwd,encoding:'utf8',env:{...process.env,GIT_TERMINAL_PROMPT:'0'},maxBuffer:4*1024*1024});
  return {code:r.status??127,stdout:r.stdout||'',stderr:r.stderr||r.error?.message||''};
};
function git(cwd,...args){const r=exec(cwd,args);assert.equal(r.code,0,r.stderr);return r.stdout.trim();}
async function setup(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'git-studio-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'demo');await fs.mkdir(dir);
  git(dir,'init','-b','main');git(dir,'config','user.name','Test');git(dir,'config','user.email','test@example.invalid');
  await fs.writeFile(path.join(dir,'tracked.txt'),'first\n');
  await fs.writeFile(path.join(dir,'comma, space.txt'),'original\n');
  git(dir,'add','.');git(dir,'commit','-m','Initial');
  const calls=[],confirmations=[],answers=[];
  const flags={accept:true,onConfirm:null};
  const fleet=[{name:'demo',dir,cloned:true,enabled:true}];
  const c={fleet:async()=>fleet,exec:async(program,args,opts)=>{assert.equal(program,'git');calls.push({args,cwd:opts.cwd});return exec(opts.cwd,args);},confirm:async(title,detail)=>{confirmations.push({title,detail});await flags.onConfirm?.();return flags.accept;},out:async()=>{},input:async()=>answers.shift()??null,run:async(line)=>{calls.push({line});}};
  // Quick-pick queue accepts a command id or remote name.
  c.pick=async(items)=>{const v=answers.shift();return items.find(i=>i.id===v)||null;};
  return {root,dir,c,calls,confirmations,flags,answers,fleet,run:(op,args={})=>plugin.operate({repo:'demo',op,...args},c),view:(page='changes',args={})=>plugin.view({repo:'demo',page,...args},c)};
}
const row=(v,file)=>v.view.rows.find(x=>x.cells.file===file);
const ok=v=>assert.ok(!v.view.problems?.length,JSON.stringify(v.view.problems));
test('status, filtered selection and literal path staging/unstaging, commit and diff',async t=>{
  const w=await setup(t);
  await fs.writeFile(path.join(w.dir,'tracked.txt'),'changed\n');
  await fs.writeFile(path.join(w.dir,'comma, space.txt'),'new\n');
  await fs.writeFile(path.join(w.dir,'-option.txt'),'new\n');
  const v=await w.view();assert.equal(v.view.rows.length,3);assert.equal(v.view.selectionScope,'visible');
  const id=row(v,'comma, space.txt').id;
  const patch=await w.view('diff',{mode:'working',ids:id});assert.ok(patch.view.rows.some(x=>x.cells.code==='+new'));
  ok(await w.run('stage',{ids:id}));assert.equal(git(w.dir,'diff','--cached','--name-only'),'comma, space.txt');
  await assert.rejects(w.run('stage',{ids:id}),/Selection changed/);
  const staged=row(await w.view(),'comma, space.txt');ok(await w.run('unstage',{ids:staged.id}));
  assert.equal(git(w.dir,'diff','--cached','--name-only'),'');
  const now=await w.view();
  ok(await w.run('stage',{ids:[row(now,'comma, space.txt').id,row(now,'-option.txt').id].join(',')}));
  ok(await w.run('commit',{message:'Selected files only'}));
  assert.equal(git(w.dir,'log','-1','--format=%s'),'Selected files only');
  assert.equal(git(w.dir,'status','--porcelain'),'M tracked.txt');
});
test('untracked diff, exact discard and confirmation cancellation; stale patch refuses write',async t=>{
  const w=await setup(t);await fs.writeFile(path.join(w.dir,'tracked.txt'),'change\n');await fs.writeFile(path.join(w.dir,'new.txt'),'untracked\n');
  const v=await w.view(),newId=row(v,'new.txt').id,oldId=row(v,'tracked.txt').id;
  assert.ok((await w.view('diff',{mode:'working',ids:newId})).view.rows.some(x=>x.cells.code==='+untracked'));
  await assert.rejects(w.run('restore',{ids:newId}),/ineligible/);
  w.flags.accept=false;await w.run('restore',{ids:oldId});assert.equal(await fs.readFile(path.join(w.dir,'tracked.txt'),'utf8'),'change\n');
  w.flags.accept=true;w.flags.onConfirm=()=>fs.writeFile(path.join(w.dir,'tracked.txt'),'newer\n');
  await assert.rejects(w.run('restore',{ids:oldId}),/patch changed/);
  w.flags.onConfirm=null;ok(await w.run('restore',{ids:row(await w.view(),'tracked.txt').id}));
  assert.equal(await fs.readFile(path.join(w.dir,'tracked.txt'),'utf8'),'first\n');assert.equal(await fs.readFile(path.join(w.dir,'new.txt'),'utf8'),'untracked\n');
});
test('stash including untracked: inspect, apply, drop and pop against real Git',async t=>{
  const w=await setup(t);await fs.writeFile(path.join(w.dir,'tracked.txt'),'stash\n');await fs.writeFile(path.join(w.dir,'new.txt'),'new\n');
  ok(await w.run('stash-save',{message:'WIP example',include:'untracked'}));
  const v=await w.view('stashes'),id=v.view.rows[0].id;assert.equal(v.view.rows.length,1);
  assert.ok((await w.view('diff',{mode:'stash',ids:id})).view.rows.some(x=>x.cells.code==='+stash'));
  assert.equal(git(w.dir,'status','--porcelain'),'');
  ok(await w.run('stash-apply',{ids:id}));assert.equal(await fs.readFile(path.join(w.dir,'tracked.txt'),'utf8'),'stash\n');
  assert.equal((await w.view('stashes')).view.rows.length,1);
  ok(await w.run('stash-drop',{ids:id}));assert.equal((await w.view('stashes')).view.rows.length,0);
  ok(await w.run('stash-save',{include:'untracked',message:'second'}));
  const second=(await w.view('stashes')).view.rows[0].id;
  ok(await w.run('stash-pop',{ids:second}));assert.equal((await w.view('stashes')).view.rows.length,0);
  assert.equal(await fs.readFile(path.join(w.dir,'new.txt'),'utf8'),'new\n');
});
test('branches, merge, delete only merged, annotated tags, history and reflog recovery',async t=>{
  const w=await setup(t);const initial=git(w.dir,'rev-parse','HEAD');
  ok(await w.run('branch-create',{name:'feat/demo',base:'HEAD'}));assert.equal(git(w.dir,'branch','--show-current'),'feat/demo');
  await fs.writeFile(path.join(w.dir,'feat.txt'),'feature\n');git(w.dir,'add','.');git(w.dir,'commit','-m','Feature');
  let branches=(await w.view('branches')).view.rows;
  ok(await w.run('branch-rename',{ids:branches.find(x=>x.cells.branch==='feat/demo').id,name:'feat/renamed'}));
  branches=(await w.view('branches')).view.rows;
  ok(await w.run('switch',{ids:branches.find(x=>x.cells.branch==='main').id}));
  branches=(await w.view('branches')).view.rows;
  await assert.rejects(w.run('branch-delete',{ids:branches.find(x=>x.cells.branch==='feat/renamed').id}),/not merged/);
  ok(await w.run('merge',{ref:'feat/renamed'}));
  assert.equal(git(w.dir,'log','-1','--format=%s'),'Feature');
  branches=(await w.view('branches')).view.rows;ok(await w.run('branch-delete',{ids:branches.find(x=>x.cells.branch==='feat/renamed').id}));
  ok(await w.run('tag-create',{name:'v0.1.0',base:'HEAD',message:'Release'}));assert.equal(git(w.dir,'tag'),'v0.1.0');
  assert.ok((await w.view('history')).view.rows.some(x=>x.cells.message==='Feature'));
  assert.ok((await w.view('reflog')).view.rows.length>1);
  ok(await w.run('recover',{name:'recovered',ref:initial}));assert.equal(git(w.dir,'rev-parse','HEAD'),initial);
});
test('rebase and reset preserve recovery branches; unsafe reset and injected refs refused',async t=>{
  const w=await setup(t);git(w.dir,'switch','-c','topic');await fs.writeFile(path.join(w.dir,'topic'),'a');git(w.dir,'add','.');git(w.dir,'commit','-m','topic');
  const original=git(w.dir,'rev-parse','HEAD');git(w.dir,'switch','main');await fs.writeFile(path.join(w.dir,'main'),'b');git(w.dir,'add','.');git(w.dir,'commit','-m','main');git(w.dir,'switch','topic');
  ok(await w.run('rebase',{ref:'main'}));assert.notEqual(git(w.dir,'rev-parse','HEAD'),original);
  assert.ok(git(w.dir,'branch','--list','corral/recovery-*').includes('corral/recovery-'));
  await assert.rejects(w.run('reset',{mode:'hard',ref:'HEAD~1'}),/Only soft and mixed/);
  await assert.rejects(w.run('merge',{ref:'--abort'}),/Invalid Git reference/);
  ok(await w.run('reset',{mode:'soft',ref:'HEAD~1'}));assert.ok(git(w.dir,'diff','--cached','--name-only').includes('topic'));
});
test('conflicted merge is surfaced, abort works without losing pre-operation history',async t=>{
  const w=await setup(t);git(w.dir,'switch','-c','topic');await fs.writeFile(path.join(w.dir,'tracked.txt'),'topic\n');git(w.dir,'commit','-am','topic');
  git(w.dir,'switch','main');await fs.writeFile(path.join(w.dir,'tracked.txt'),'main\n');git(w.dir,'commit','-am','main');
  const before=git(w.dir,'rev-parse','HEAD');const v=await w.run('merge',{ref:'topic'});
  assert.ok(v.view.problems.length);assert.equal(row(v,'tracked.txt').cells.state,'conflict');
  ok(await w.run('merge-abort'));assert.equal(git(w.dir,'rev-parse','HEAD'),before);assert.equal(git(w.dir,'status','--porcelain'),'');
});
test('fleet scoped fetch and local remote publication, bisect sessions and worktree inventory',async t=>{
  const w=await setup(t),remote=path.join(w.root,'remote.git');await fs.mkdir(remote);git(remote,'init','--bare');
  git(w.dir,'remote','add','origin',remote);ok(await w.run('push'));
  assert.equal(git(remote,'rev-parse','refs/heads/main'),git(w.dir,'rev-parse','HEAD'));
  const fleet=await plugin.open({names:'demo'},w.c);assert.equal(fleet.view.rows.length,1);
  ok(await w.run('fleet-fetch',{ids:'demo',names:'demo'}));
  await assert.rejects(w.run('fleet-pull',{ids:'unknown',names:'demo'}),/Selection changed/);
  const first=git(w.dir,'rev-parse','HEAD');for(let i=0;i<3;i++){await fs.writeFile(path.join(w.dir,'tracked.txt'),String(i));git(w.dir,'commit','-am','commit '+i);}
  ok(await w.run('bisect-start',{good:first,bad:'HEAD'}));ok(await w.run('bisect-good'));ok(await w.run('bisect-reset'));
  assert.equal(git(w.dir,'branch','--show-current'),'main');
  assert.ok((await w.view('worktrees')).view.rows.length);
});
test('cherry-pick and revert create new commits, no history rewrite',async t=>{
  const w=await setup(t);git(w.dir,'switch','-c','topic');await fs.writeFile(path.join(w.dir,'copy.txt'),'copy');git(w.dir,'add','.');git(w.dir,'commit','-m','copy');const sha=git(w.dir,'rev-parse','HEAD');
  git(w.dir,'switch','main');ok(await w.run('cherry-pick',{ref:sha}));assert.equal(await fs.readFile(path.join(w.dir,'copy.txt'),'utf8'),'copy');
  const tip=git(w.dir,'rev-parse','HEAD');ok(await w.run('revert',{ref:tip}));await assert.rejects(fs.stat(path.join(w.dir,'copy.txt')),{code:'ENOENT'});
});
test('remote configuration is local, tracking checkout uses an existing verified remote ref',async t=>{
  const w=await setup(t);
  await assert.rejects(w.run('remote-add',{name:'bad',url:'ext::sh -c whoami'}),/Invalid remote address/);
  await assert.rejects(w.run('remote-add',{name:'bad',url:'https://token@example.invalid/repo.git'}),/embedded credentials/);
  ok(await w.run('remote-add',{name:'upstream',url:'https://example.invalid/owner/repo.git'}));
  assert.equal(git(w.dir,'remote'),'upstream');
  ok(await w.run('remote-rename',{remote:'upstream',name:'other'}));assert.equal(git(w.dir,'remote'),'other');
  ok(await w.run('remote-remove',{remote:'other'}));assert.equal(git(w.dir,'remote'),'');
  const remote=path.join(w.root,'remote.git');await fs.mkdir(remote);git(remote,'init','--bare');
  git(w.dir,'remote','add','origin',remote);git(w.dir,'push','origin','HEAD:refs/heads/topic');git(w.dir,'fetch','origin');
  const b=(await w.view('branches')).view.rows.find(x=>x.cells.branch==='origin/topic');
  ok(await w.run('branch-track',{name:'topic',ids:b.id}));
  assert.equal(git(w.dir,'rev-parse','--abbrev-ref','@{upstream}'),'origin/topic');
});
test('local Git init and clone dispatch are scoped to fleet folders, and cancellation is inert',async t=>{
  const w=await setup(t);const dir=path.join(w.root,'plain');await fs.mkdir(dir);await fs.writeFile(path.join(dir,'source.txt'),'keep');
  const row={name:'plain',dir,cloned:false};w.fleet.push(row);
  w.c.fleet=async()=>{row.cloned=await fs.stat(path.join(dir,'.git')).then(()=>true,()=>false);return w.fleet;};
  w.flags.accept=false;await plugin.operate({repo:'plain',op:'init'},w.c);assert.equal(row.cloned,false);
  w.flags.accept=true;await plugin.operate({repo:'plain',op:'clone'},w.c);
  assert.ok(w.calls.some(x=>x.line==='corral repos bulk clone plain'));
  const r=await plugin.operate({repo:'plain',op:'init'},w.c);assert.equal(r.refreshFleet,true);
  assert.equal(row.cloned,true);assert.equal(await fs.readFile(path.join(dir,'source.txt'),'utf8'),'keep');
  await assert.rejects(plugin.operate({repo:'not-listed',op:'init'},w.c),/listed/);
});
test('renamed and special filenames stage/unstage using literal paths; stash identity is rechecked',async t=>{
  const w=await setup(t);git(w.dir,'mv','tracked.txt','renamed.txt');const v=await w.view();
  const renamed=row(v,'tracked.txt → renamed.txt');assert.ok(renamed);
  ok(await w.run('unstage',{ids:renamed.id}));
  assert.equal(git(w.dir,'diff','--cached','--name-only'),'');
  await fs.writeFile(path.join(w.dir,'tracked.txt'),'again');
  ok(await w.run('stash-save',{message:'one',include:'untracked'}));
  const saved=(await w.view('stashes')).view.rows[0].id;
  await fs.writeFile(path.join(w.dir,'tracked.txt'),'two');ok(await w.run('stash-save',{message:'two',include:'untracked'}));
  await assert.rejects(w.run('stash-drop',{ids:saved}),/Selection changed/);
  assert.equal((await w.view('stashes')).view.rows.length,2);
});
