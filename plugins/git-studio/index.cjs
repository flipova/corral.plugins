'use strict';
// Git Studio: structured, repository-scoped Git commands. Never execute arbitrary user-supplied command lines.
const crypto = require('node:crypto');
const path = require('node:path');
const LIMIT = 199000;
const enc = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const strings = v => [...new Set((Array.isArray(v) ? v : String(v || '').split(',')).map(String).filter(Boolean))];
const lines = v => String(v || '').split(/\r?\n/).filter(Boolean);
const col = (id, label, props = {}) => ({ id, label, ...props });
const textField = (id, label, value = '', required = true) => ({ id, label, type: 'text', value, required });
const selectField = (id, label, options, value) => ({ id, label, type: 'select', options: options.map(o => typeof o === 'string' ? { value: o, label: o } : o), value, required: true });
const action = (label, op, args = {}, extra = {}) => ({ label, command: 'operate', args: { op, ...args }, ...extra });
const nav = (label, page, args = {}, extra = {}) => ({ label, command: 'view', args: { page, ...args }, navigation: true, ...extra });
const pages = [['Changes','changes'], ['Branches','branches'], ['History','history'], ['Stashes','stashes'], ['Tags','tags'], ['Recovery','reflog'], ['More','advanced']];
const rawRef = v => {
  v = String(v || '');
  if (!v || v.length > 300 || /^[-+]/.test(v) || /[\x00-\x20\x7f]/.test(v)) throw Error('Invalid Git reference.');
  return v;
};
const name = v => {
  v = rawRef(v);
  if (!/^[\w.\/-]+$/.test(v) || v.includes('..') || v.endsWith('/') || v.includes('@{')) throw Error('Invalid branch or tag name.');
  return v;
};
const lineText = (v, label, optional = false) => {
  v = String(v || '').trim();
  if ((!v && !optional) || v.length > 4000 || v.includes('\0')) throw Error('Invalid ' + label + '.');
  return v;
};
const samePath = (a,b) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
async function run(c, r, args, allowed = [0], timeout = 60000) {
  const literal = ['add','restore','rm','diff','log','blame'].includes(args[0]) ? ['--literal-pathspecs'] : [];
  const x = await c.exec('git', ['--no-pager', ...literal, '-c', 'color.ui=false', '-c', 'core.quotepath=false', '-c', 'core.editor=true', ...args], { cwd: r.dir, timeout });
  if (!allowed.includes(x.code)) throw Error('git ' + args[0] + ': ' + (x.stderr || x.stdout || 'exit ' + x.code).replace(/(https?:\/\/)[^\s/@]+@/gi,'$1[redacted]@').trim().slice(0, 1500));
  return { ...x, stdout: String(x.stdout || ''), stderr: String(x.stderr || '') };
}
async function read(c,r,args) {
  const x = await run(c,r,args);
  if (x.stdout.length >= LIMIT) throw Error('Git output is too large; narrow the scope before acting.');
  return x.stdout;
}
async function target(c, repo, allowUncloned = false) {
  const r = (await c.fleet()).find(x => x.name === repo);
  if (!r || !r.dir) throw Error('Choose a repository listed in Corral.');
  if (!r.cloned) { if (allowUncloned) return r; throw Error('Repository is not cloned. Open Git Studio from Repositories to clone or initialise it.'); }
  const top = (await read(c,r,['rev-parse','--show-toplevel'])).trim();
  if (!top || !samePath(top,r.dir)) throw Error('The Git working tree does not match the selected repository.');
  return r;
}
async function resolve(c,r,ref) {
  const sha = (await read(c,r,['rev-parse','--verify','--end-of-options',rawRef(ref)+'^{commit}'])).trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw Error('A commit could not be resolved.');
  return sha;
}
function parseStatus(raw) {
  const entries = raw.split('\0'), files = [], info = { branch:'', head:'', upstream:'', ahead:0, behind:0 };
  if (raw && !raw.endsWith('\0')) throw Error('Incomplete Git status.');
  for(let i=0;i<entries.length;i++) {
    const l=entries[i]; if(!l) continue;
    if(l.startsWith('# branch.oid ')) { info.head=l.slice(13); continue; }
    if(l.startsWith('# branch.head ')) { info.branch=l.slice(14); continue; }
    if(l.startsWith('# branch.upstream ')) { info.upstream=l.slice(18); continue; }
    if(l.startsWith('# branch.ab ')) { const m=l.match(/\+(\d+) -(\d+)/); if(m) {info.ahead=+m[1];info.behind=+m[2];} continue; }
    if(l.startsWith('# ')) continue;
    const type=l[0]; let file, xy, old='';
    if(type==='?') { file=l.slice(2);xy='??'; }
    else if(type==='1'||type==='2'||type==='u') {
      const parts=l.split(' ');xy=parts[1];file=parts.slice(type==='1'?8:type==='2'?9:10).join(' ');
      if(type==='2') old=entries[++i];
    } else throw Error('Unexpected Git status record.');
    if(!file || file.includes('\uFFFD') || old.includes('\uFFFD') || (type==='2'&&!old)) throw Error('Incomplete Git path record.');
    const conflicts=type==='u', untracked=type==='?', staged=!untracked&&!conflicts&&xy[0]!=='.', unstaged=!untracked&&!conflicts&&xy[1]!=='.';
    const id=enc([l,old]); files.push({id,path:file,old,xy,conflicts,untracked,staged,unstaged});
  }
  return {...info,files};
}
async function status(c,r) {return parseStatus(await read(c,r,['status','--porcelain=v2','-z','--branch','--untracked-files=all']));}
function stateOf(f) {return f.conflicts?'conflict':f.untracked?'untracked':f.staged&&f.unstaged?'both':f.staged?'staged':'unstaged';}
function selection(rows,ids, predicate=()=>true) {
  const wanted=strings(ids);
  if(!wanted.length) throw Error('Select at least one row.');
  const selected=wanted.map(id=>rows.find(x=>x.id===id));
  if(selected.some(x=>!x||!predicate(x))) throw Error('Selection changed or contains an ineligible row. Refresh and select again.');
  return selected;
}
function filters(id,label,values) {return {id,label,options:values.map(value=>({value,label:value}))};}
function view(r,page,columns,rows,actions=[],extra={}) {
  const tabs=pages.map(([label,p])=>nav(label,p,{repo:r.name},{active:p===page,icon:p==='changes'?'source':undefined}));
  return {view:{kind:'table',title:'Git Studio · '+(pages.find(p=>p[1]===page)?.[0]||page),icon:'branch',repo:r.name,viewKey:r.name+':'+page,
    notes:[r.name],columns,rows,selectionScope:'visible',actions:[nav('Repositories','fleet',{}, {icon:'layers'}),...tabs,...(pages.some(x=>x[1]===page)?[nav('Refresh',page,{repo:r.name},{navigation:false,icon:'refresh'})]:[]),...actions],...extra}};
}
const brief = s => [s.branch==='(detached)'?'Detached HEAD':s.branch||'Unborn',s.upstream? s.upstream+' · ↑'+s.ahead+' ↓'+s.behind:'No upstream',s.files.length+' changed'];
const pathsOf = files => [...new Set(files.flatMap(f=>f.old?[f.path,f.old]:[f.path]))];
const assertClean = s => {if(s.files.length) throw Error('Working tree is not clean. Commit or stash your changes first.');};
const assertBranch = s => {if(!s.branch||s.branch==='(detached)'||s.head==='(initial)') throw Error('Switch to a branch with a commit first.');};
async function fresh(c,r,old,checkFiles = true) {
  const current=await target(c,r.name);if(!samePath(current.dir,r.dir))throw Error('Repository location changed.');
  const now=await status(c,r);
  if(now.head!==old.head||now.branch!==old.branch||(checkFiles&&JSON.stringify(now.files.map(x=>x.id))!==JSON.stringify(old.files.map(x=>x.id)))) throw Error('Repository changed while awaiting confirmation. Refresh and try again.');
  return now;
}
async function confirm(c,r,s,what,detail='',checkFiles=true) {
  if(!await c.confirm(r.name+' · '+what,detail)) return false;
  await fresh(c,r,s,checkFiles); return true;
}
async function refs(c,r) {
  const list=lines(await read(c,r,['for-each-ref','--format=%(refname)%09%(objectname)%09%(upstream:short)%09%(symref)','refs/heads','refs/remotes']));
  return list.map(l=>{const [ref,sha,upstream,symref]=l.split('\t');return {id:enc([ref,sha]),ref,sha,upstream,symref,local:ref.startsWith('refs/heads/'),short:ref.replace(/^refs\/(heads|remotes)\//,'')};}).filter(x=>!x.symref);
}
async function stashList(c,r) {
  return lines(await read(c,r,['stash','list','--format=%gd%x09%H%x09%gs'])).map(l=>{const [ref,sha,...msg]=l.split('\t');return {id:enc([ref,sha]),ref,sha,message:msg.join('\t')};});
}
async function tags(c,r) {
  return lines(await read(c,r,['for-each-ref','--sort=-creatordate','--format=%(refname)%09%(objectname)%09%(subject)','refs/tags'])).map(l=>{const [ref,sha,...msg]=l.split('\t');return {id:enc([ref,sha]),ref,sha,name:ref.slice(10),message:msg.join('\t')};});
}
function remoteName(v) {
  v=String(v||'');
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(v))throw Error('Invalid remote name.');
  return v;
}
function remoteUrl(v) {
  v=String(v||'');
  if(v.length>1000||/[\x00-\x20\x7f]/.test(v))throw Error('Invalid remote address.');
  if(/^[\w.-]+@[\w.-]+:[\w./~-]+$/.test(v))return v;
  let u;try{u=new URL(v);}catch{throw Error('Use HTTPS, SSH or user@host:path.');}
  if(!['https:','ssh:'].includes(u.protocol)||!u.hostname||u.password||u.search||u.hash||(u.protocol==='https:'&&u.username))throw Error('Use HTTPS or SSH without embedded credentials or query parameters.');
  return v;
}
async function remotes(c,r) {return lines(await read(c,r,['remote']));}
async function pickRef(c,r,title) {
  const p=await c.pick((await refs(c,r)).map(x=>({id:x.ref,label:x.short,description:x.local?'Local':'Remote-tracking'})),{title});
  return p?.id || '';
}
async function backup(c,r,head) {
  const ref='corral/recovery-'+new Date().toISOString().replace(/\D/g,'').slice(0,14)+'-'+crypto.randomBytes(3).toString('hex');
  await run(c,r,['branch',ref,head]); await c.out('Recovery branch: '+ref,'info'); return ref;
}
function diffRows(raw) {
  const all=raw?raw.split('\n'):[], max=1200;
  return {rows:all.slice(0,max).map((l,i)=>({id:String(i),tone:l.startsWith('+')&&!l.startsWith('+++')?'ok':l.startsWith('-')&&!l.startsWith('---')?'bad':l.startsWith('@@')?'info':'',cells:{line:i+1,code:l.replace(/\r$/,'')}})),truncated:all.length>max||raw.length>=LIMIT};
}
async function diffView(c,r,args) {
  let command, title='';
  if(args.mode==='commit') {const sha=await resolve(c,r,args.ref); command=['show','--format=fuller','--no-ext-diff','--no-textconv','--stat','--patch',sha,'--'];title=sha.slice(0,12);}
  else if(args.mode==='compare') {const a=await resolve(c,r,args.base),b=await resolve(c,r,args.ref);command=['diff','--no-ext-diff','--no-textconv',a,b,'--'];title=args.base+' → '+args.ref;}
  else if(args.mode==='stash') {const f=selection(await stashList(c,r),args.ids)[0];command=['stash','show','--include-untracked','--patch','--no-ext-diff','--no-textconv',f.ref];title=f.ref;}
  else {
    const s=await status(c,r), f=args.ids?selection(s.files,args.ids)[0]:null;
    const p=f?pathsOf([f]):[];
    if(f?.untracked) {command=['diff','--no-index','--no-ext-diff','--no-textconv','--','/dev/null',f.path];title=f.path;}
    else {command=['diff','--no-ext-diff','--no-textconv',...(args.mode==='staged'?['--cached']:[]),'--',...p];title=(args.mode==='staged'?'Staged':'Working tree')+(f?' · '+f.path:'');}
  }
  const x=await run(c,r,command,command.includes('--no-index')?[0,1]:[0]);
  const d=diffRows(x.stdout);
  return view(r,'diff',[col('line','#',{mono:true}),col('code','Patch',{mono:true,preserve:true})],d.rows,[],{title:'Diff · '+title,layout:'diff',notes:[r.name,d.truncated?'Preview limited to 1,200 lines / 200 kB':'Read-only patch'],foot:'Read-only. Open the Changes screen for interactive line editing or conflict resolution.',empty:'No differences.'});
}
async function fleetView(args,c) {
  const wanted=strings(args.names), all=await c.fleet();
  const selected=wanted.length?all.filter(x=>wanted.includes(x.name)):all;
  if(wanted.length&&selected.length!==wanted.length) throw Error('Repository selection changed.');
  const rows=[]; let cursor=0;
  await Promise.all(Array.from({length:Math.min(5,selected.length)},async()=>{while(cursor<selected.length){
    const r=selected[cursor++];let s,err='';
    if(r.cloned) try {s=await status(c,await target(c,r.name));}catch(e){err=e.message;}
    const state=err?'error':!r.cloned?'not cloned':s.files.some(f=>f.conflicts)?'conflict':s.files.length?'dirty':'clean';
    rows.push({id:r.name,tone:state==='clean'?'ok':state==='error'||state==='conflict'?'bad':'warn',facets:{state,enabled:r.enabled===false?'disabled':'enabled'},cells:{repo:r.name,branch:s?.branch||'—',status:state,enabled:r.enabled===false?'disabled':'enabled',changes:s?.files.length??'—',ahead:s?.upstream?s.ahead:'—',behind:s?.upstream?s.behind:'—',upstream:s?.upstream||'—'},actions:r.cloned?[nav('Open Git workspace','changes',{repo:r.name},{navigation:false,icon:'branch',text:true})]:[action('Clone / import','clone',{repo:r.name},{icon:'download',text:true}),action('Initialise local Git','init',{repo:r.name},{icon:'plus'})]});
    if(err) await c.out(r.name+': '+err,'warn');
  }}));
  rows.sort((a,b)=>a.id.localeCompare(b.id));
  return {view:{kind:'table',title:'Git Studio · Repositories',icon:'branch',viewKey:'fleet',select:true,selectionScope:'visible',notes:[rows.length+' repositories'],columns:[col('repo','Repository'),col('branch','Branch'),col('status','Status',{state:true}),col('enabled','Fleet'),col('changes','Changes'),col('ahead','↑'),col('behind','↓'),col('upstream','Upstream')],rows,filters:[filters('state','State',['clean','dirty','conflict','not cloned','error']),filters('enabled','Fleet',['enabled','disabled'])],actions:[nav('Refresh','fleet',{names:wanted.join(',')},{navigation:false,icon:'refresh'}),action('Fetch selection','fleet-fetch',{names:wanted.join(',')},{selection:true,icon:'download'}),action('Pull selection (FF only)','fleet-pull',{names:wanted.join(',')},{selection:true,icon:'download'})],foot:'Select repositories or open one. Fetch and fast-forward pull report each failure independently; no force push.'}};
}
async function render(args,c) {
  const page=args.page||'changes';
  if(page==='fleet'||!args.repo)return fleetView(args,c);
  const r=await target(c,args.repo), s=await status(c,r);
  if(page==='diff') return diffView(c,r,args);
  if(page==='changes') {
    const rows=s.files.map(f=>({id:f.id,tone:f.conflicts?'bad':f.staged?'ok':'warn',facets:{state:[stateOf(f),...(f.staged?['staged']:[]),...(f.unstaged?['unstaged']:[])]},cells:{file:f.old?f.old+' → '+f.path:f.path,xy:f.xy,state:stateOf(f)},actions:[...(f.unstaged||f.untracked||f.conflicts?[nav('Working diff','diff',{repo:r.name,mode:'working'},{navigation:false,icon:'script'})]:[]),...(f.staged?[nav('Staged diff','diff',{repo:r.name,mode:'staged'},{navigation:false,icon:'script'})]:[]),action('File history / blame','file-tools',{}, {icon:'history'})]}));
    return view(r,page,[col('file','File',{mono:true}),col('xy','XY',{mono:true}),col('state','State',{state:true})],rows,[
      action('Stage','stage',{}, {selection:true,icon:'plus'}),action('Unstage','unstage',{}, {selection:true,icon:'minus'}),action('Commit','commit',{}, {kind:'primary',icon:'check',fields:[textField('message','Commit message')]}),action('Discard unstaged','restore',{}, {selection:true,kind:'danger',icon:'trash'}),nav('All staged diff','diff',{mode:'staged'},{navigation:false,icon:'script'}),nav('All working diff','diff',{mode:'working'},{navigation:false,icon:'script'}),action('Git actions','menu',{}, {icon:'dots'})],{select:true,notes:[r.name,...brief(s)],filters:[filters('state','State',['staged','unstaged','both','untracked','conflict'])],empty:'Working tree clean',foot:'Stage selected files, then commit the index. Discard only tracked unstaged changes; untracked files are never deleted.'});
  }
  if(page==='branches') {
    const list=await refs(c,r);
    const rows=list.map(b=>({id:b.id,tone:b.local&&b.short===s.branch?'ok':'',facets:{type:b.local?'local':'remote'},cells:{branch:b.short,type:b.local?'local':'remote',head:b.sha.slice(0,12),upstream:b.upstream||'—',current:b.local&&b.short===s.branch?'current':''},actions:[action('Branch operations','branch-menu',{}, {icon:'dots',text:true})]}));
    return view(r,page,[col('branch','Branch',{mono:true}),col('type','Type'),col('head','Commit',{mono:true}),col('upstream','Upstream'),col('current','Current',{state:true})],rows,[action('New branch','branch-create',{}, {kind:'primary',icon:'plus',fields:[textField('name','Branch name'),textField('base','Starting point','HEAD')]}),action('Merge','merge',{}, {icon:'source'}),action('Rebase','rebase',{}, {icon:'branch'}),action('Fetch','fetch',{}, {icon:'download'}),action('Pull FF','pull',{}, {icon:'download'}),action('Push','push',{}, {icon:'upload'}),action('Compare','compare',{}, {icon:'script',fields:[textField('base','Base','HEAD'),textField('ref','Compare to') ]})],{notes:[r.name,...brief(s)],filters:[filters('type','Scope',['local','remote'])]});
  }
  if(page==='history'||page==='reflog') {
    const reflog=page==='reflog';
    const limit=200;
    const raw=s.head==='(initial)'?'':await read(c,r,reflog?['reflog','show','-n',String(limit),'--format=%H%x09%gd%x09%gs']:['log','--all','-n',String(limit),'--format=%H%x09%as%x09%an%x09%s']);
    const rows=lines(raw).map((l,i)=>{const [sha,date,author,...subject]=l.split('\t');return {id:enc([sha,i]),cells:{sha:sha.slice(0,12),date,author:reflog?'':author,message:reflog?[author,...subject].join('\t'):subject.join('\t')},actions:[nav('Show commit diff','diff',{ref:sha,mode:'commit'},{navigation:false,icon:'script'}),action(reflog?'Recover as branch':'Commit operations',reflog?'recover':'commit-menu',{ref:sha},{icon:'dots',text:true})]};});
    return view(r,page,[col('sha','Commit',{mono:true}),col('date',reflog?'Reflog':'Date'),...(!reflog?[col('author','Author')]:[]),col('message','Message')],rows,[],{foot:'Latest '+limit+' entries. Recovery creates a new local branch without deleting existing history.'});
  }
  if(page==='stashes') {
    const rows=(await stashList(c,r)).map(f=>({id:f.id,cells:{ref:f.ref,sha:f.sha.slice(0,12),message:f.message},actions:[nav('Inspect patch','diff',{mode:'stash'},{navigation:false,icon:'script'}),action('Apply','stash-apply',{}, {icon:'download'}),action('Pop','stash-pop',{}, {icon:'history'}),action('Drop','stash-drop',{}, {icon:'trash'})]}));
    return view(r,page,[col('ref','Stash',{mono:true}),col('sha','Commit',{mono:true}),col('message','Message')],rows,[action('New stash','stash-save',{}, {kind:'primary',icon:'plus',fields:[textField('message','Description','',false),selectField('include','Files',[{value:'tracked',label:'Tracked only'},{value:'untracked',label:'Tracked + untracked'}],'tracked')]} )],{notes:[r.name,...brief(s)],foot:'Apply keeps the stash. Pop removes it only on successful application. Ignored files are never included.'});
  }
  if(page==='tags') {
    const rows=(await tags(c,r)).map(t=>({id:t.id,cells:{tag:t.name,sha:t.sha.slice(0,12),message:t.message},actions:[nav('Inspect commit','diff',{mode:'commit',ref:t.ref},{navigation:false,icon:'script'}),action('Publish tag','tag-push',{}, {icon:'upload'}),action('Delete local tag','tag-delete',{}, {icon:'trash'})]}));
    return view(r,page,[col('tag','Tag',{mono:true}),col('sha','Object',{mono:true}),col('message','Message')],rows,[action('Create annotated tag','tag-create',{}, {kind:'primary',icon:'plus',fields:[textField('name','Tag name'),textField('base','Commit or ref','HEAD'),textField('message','Message')]} )],{foot:'Tags are local until explicitly published. Existing tags are never overwritten.'});
  }
  if(page==='advanced') {
    const remoteNames=await remotes(c,r);
    const rows=remoteNames.map(n=>({id:enc(n),cells:{item:n,kind:'Remote',detail:'Configured remote (URL not displayed)'},actions:[action('Fetch this remote','fetch',{remote:n},{icon:'download'}),action('Rename remote','remote-rename',{remote:n},{icon:'edit'}),action('Remove local remote config','remote-remove',{remote:n},{icon:'trash'})]}));
    const b=await run(c,r,['bisect','log'],[0,1,2,128]);
    const running=b.code===0&&b.stdout.includes('git bisect start');
    rows.push({id:'bisect',cells:{item:'Bisect',kind:'Diagnostic',detail:running?'Session active':'No active session'},actions:[action('Bisect controls','bisect-menu',{}, {icon:'dots',text:true})]});
    rows.push({id:'worktrees',cells:{item:'Worktrees',kind:'Inspection',detail:'List linked working directories'},actions:[nav('View worktrees','worktrees',{}, {navigation:false,icon:'table'})]});
    return view(r,page,[col('item','Item'),col('kind','Type'),col('detail','Details')],rows,[action('Git actions','menu',{}, {icon:'dots'}),action('Add remote','remote-add',{}, {icon:'plus',fields:[textField('name','Remote name','origin'),textField('url','HTTPS or SSH URL')]}),action('Inspect file','file-inspect',{}, {icon:'history',fields:[textField('file','Repository-relative file'),selectField('mode','Inspect',['file-history','blame'],'file-history')]}),action('Compare references','compare',{}, {icon:'script',fields:[textField('base','Base','HEAD'),textField('ref','Target')]}),action('Start bisect','bisect-start',{}, {icon:'branch',fields:[textField('bad','Known bad','HEAD'),textField('good','Known good')]}),action('Reset (safe modes)','reset',{}, {icon:'history',fields:[textField('ref','Target','HEAD~1'),selectField('mode','Mode',['soft','mixed'],'soft')]} )],{foot:'Soft/mixed reset preserves working files. Rewriting history creates a recovery branch. No hard reset, clean or force push.'});
  }
  if(page==='worktrees') {
    const raw=await read(c,r,['worktree','list','--porcelain']); const rows=raw.trim().split(/\n\n/).filter(Boolean).map((block,i)=>({id:String(i),cells:{path:block.split('\n')[0].replace(/^worktree /,''),detail:block.split('\n').slice(1).join(' · ')}}));
    return view(r,page,[col('path','Directory',{mono:true}),col('detail','State')],rows,[],{foot:'Read-only linked worktree inventory.'});
  }
  if(page==='file-history') {
    const f=String(args.file||'');if(!f||f.includes('\0')||path.isAbsolute(f)||f.split(/[\\/]/).includes('..'))throw Error('Invalid file.');
    const raw=await read(c,r,['log','--follow','-n','100','--format=%H%x09%as%x09%s','--',f]);
    return view(r,page,[col('sha','Commit',{mono:true}),col('date','Date'),col('message','Message')],lines(raw).map((l,i)=>{const [sha,date,...msg]=l.split('\t');return {id:String(i),cells:{sha:sha.slice(0,12),date,message:msg.join('\t')},actions:[nav('Show commit','diff',{mode:'commit',ref:sha},{navigation:false,icon:'script'})]};}),[],{notes:[r.name,f]});
  }
  if(page==='blame') {
    const f=String(args.file||'');if(!f||f.includes('\0')||path.isAbsolute(f)||f.split(/[\\/]/).includes('..'))throw Error('Invalid file.');
    const out=await run(c,r,['blame','-l','HEAD','--',f]);const d=diffRows(out.stdout);
    return view(r,page,[col('line','#'),col('code','Line attribution',{mono:true,preserve:true})],d.rows,[],{layout:'diff',notes:[f,d.truncated?'Preview limited':'HEAD version']});
  }
  throw Error('Unknown Git Studio view.');
}

const menus = {
  menu: [['Fetch remote','fetch'],['Fast-forward pull','pull'],['Push current branch','push'],['Merge into current branch','merge'],['Rebase current branch','rebase'],['Continue merge','merge-continue'],['Abort merge','merge-abort'],['Continue rebase','rebase-continue'],['Abort rebase','rebase-abort'],['Continue cherry-pick','cherry-continue'],['Abort cherry-pick','cherry-abort'],['Continue revert','revert-continue'],['Abort revert','revert-abort']],
  'branch-menu': [['Switch','switch'],['Create branch from this reference','branch-create'],['Merge into current branch','merge'],['Rebase current branch onto this reference','rebase'],['Rename local branch','branch-rename'],['Delete merged local branch','branch-delete'],['Compare with HEAD','compare']],
  'commit-menu': [['Cherry-pick onto current branch','cherry-pick'],['Revert on current branch','revert'],['Recover / create branch here','recover'],['Create annotated tag','tag-create'],['Compare with HEAD','compare']],
  'bisect-menu': [['Mark current commit good','bisect-good'],['Mark current commit bad','bisect-bad'],['Skip current commit','bisect-skip'],['Reset bisect (return to original branch)','bisect-reset'],['Show bisect log','bisect-log']],
  'file-tools': [['History of this file','file-history'],['Blame (HEAD version)','blame']],
};
async function ask(c,title,value='') {const v=await c.input(title,{value});return v===null||v===undefined?null:String(v);}
async function chooseRemote(c,r,given) {
  const available=await remotes(c,r);
  if(given) {if(!available.includes(given))throw Error('Remote no longer exists.');return rawRef(given);}
  if(available.length===1)return rawRef(available[0]);
  if(!available.length)throw Error('No configured remote.');
  const p=await c.pick(available.map(n=>({id:n,label:n})),{title:'Select remote'});return p?rawRef(p.id):null;
}
async function operate(args,c) {
  const op=args.op;
  if(op==='fleet-fetch'||op==='fleet-pull') {
    const allowed=(await c.fleet()).filter(x=>!args.names||strings(args.names).includes(x.name));
    const selected=selection(allowed.map(x=>({...x,id:x.name})),args.ids,x=>x.cloned);
    if(!await c.confirm((op==='fleet-fetch'?'Fetch':'Fast-forward pull')+' '+selected.length+' repositories?',selected.map(x=>x.name).join('\n')))return fleetView(args,c);
    const results=[];let cursor=0;
    await Promise.all(Array.from({length:Math.min(4,selected.length)},async()=>{while(cursor<selected.length){const entry=selected[cursor++];
      try {const r=await target(c,entry.name);if(op==='fleet-pull') {const s=await status(c,r);assertClean(s);assertBranch(s);if(!s.upstream)throw Error('No upstream configured.');}
        await run(c,r,op==='fleet-fetch'?['fetch','--all']:['pull','--ff-only','--no-rebase'],[0],60000);results.push({name:r.name,status:'done',state:'ok'});}
      catch(e){results.push({name:entry.name,status:'failed',detail:e.message,state:'bad'});}
    }}));
    results.sort((a,b)=>a.name.localeCompare(b.name));
    const result=await fleetView(args,c);result.refreshFleet=true;result.rows=results;result.view.problems=results.filter(x=>x.state==='bad').map(x=>x.name+': '+x.detail);return result;
  }
  if(op==='clone'||op==='init') {
    const r=await target(c,args.repo,true);
    if(r.cloned)return render({repo:r.name,page:'changes'},c);
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(r.name))throw Error('Invalid repository name.');
    if(op==='clone') {
      // Corral handles its own confirmation, credentials, local folder adoption and workspace refresh.
      if(await c.confirm('Clone or import '+r.name+'?', 'Use Corral’s existing clone/import flow.'))await c.run('corral repos bulk clone '+r.name);
    } else {
      const probe=await c.exec('git',['rev-parse','--show-toplevel'],{cwd:r.dir,timeout:10000});
      if(probe.code===0)throw Error('This directory is already inside a Git working tree.');
      if(!await c.confirm('Initialise local Git in '+r.name+'?',r.dir+'\nExisting directory only; no remote or commit is created.'))return fleetView({},c);
      const now=await target(c,r.name,true);if(now.cloned)throw Error('Repository was initialised while awaiting confirmation.');
      const second=await c.exec('git',['rev-parse','--show-toplevel'],{cwd:r.dir,timeout:10000});
      if(second.code===0)throw Error('Directory is now within a Git working tree.');
      await run(c,r,['init']);
    }
    const result=await fleetView({},c);result.refreshFleet=true;return result;
  }
  const r=await target(c,args.repo),s=await status(c,r);
  let page='changes', command, description='', detail='', recheck, recovery=false, allowed=[0], message='';
  const branchOp=['switch','branch-rename','branch-delete'].includes(op);
  let ref=args.ref;
  let b;
  if(menus[op]) {
    let items=menus[op];
    let next={...args};
    if(op==='branch-menu') {
      b=selection(await refs(c,r),args.ids)[0];next.ref=b.ref;next.base=b.ref;
      if(!b.local)items=[['Create tracking branch','branch-track'],...items.filter(x=>!['switch','branch-rename','branch-delete'].includes(x[1]))];
    }
    if(op==='file-tools') {const f=selection(s.files,args.ids)[0];next.file=f.path;items=items.filter(x=>!f.untracked||x[1]==='file-history');}
    const p=await c.pick(items.map(([label,id])=>({id,label})),{title:'Git Studio · '+r.name});
    if(!p)return render({repo:r.name,page:op==='branch-menu'?'branches':op==='commit-menu'?'history':op==='bisect-menu'?'advanced':'changes'},c);
    if(p.id==='file-history'||p.id==='blame')return render({repo:r.name,page:p.id,file:next.file},c);
    return operate({...next,op:p.id},c);
  }
  if(op==='file-inspect'){if(!['file-history','blame'].includes(args.mode))throw Error('Invalid file inspection mode.');return render({repo:r.name,page:args.mode,file:args.file},c);}
  if(op==='compare')return render({repo:r.name,page:'diff',mode:'compare',base:args.base&&args.base!==args.ref?args.base:'HEAD',ref:args.ref},c);
  if(['stage','unstage','restore'].includes(op)) {
    const eligible=f=>op==='stage'?(f.untracked||f.unstaged||f.conflicts):op==='unstage'?f.staged:f.unstaged&&!f.conflicts&&!f.untracked;
    const files=selection(s.files,args.ids,eligible);
    const paths=op==='stage'?files.map(f=>f.path):pathsOf(files);
    if(op==='stage') {command=['add','--',...paths];description='Stage '+files.length+' selected files';detail=files.map(f=>f.path).join('\n')+'\nFor conflicts, stage only after resolving them.';}
    if(op==='unstage') {command=s.head==='(initial)'?['rm','--cached','--',...paths]:['restore','--staged','--',...paths];description='Unstage selected files';detail='Working files are kept.\n'+paths.join('\n');}
    if(op==='restore') {
      // No untracked deletion; restore only the explicitly selected tracked working tree paths from the index.
      command=['restore','--worktree','--',...paths];description='Discard unstaged changes in '+files.length+' selected file(s)?';detail='This replaces working files with their staged/index version. Unstaged edits are lost.\n'+paths.join('\n');
      const diffArgs=['diff','--no-ext-diff','--no-textconv','--',...paths];
      const before=await read(c,r,diffArgs);
      recheck=async()=>{if(await read(c,r,diffArgs)!==before)throw Error('The selected patch changed. Review it again before discarding.');};
    }
  } else if(op==='commit') {
    const msg=lineText(args.message??await ask(c,'Commit message'),'commit message');
    if(s.files.some(f=>f.conflicts))throw Error('Resolve conflicts before committing.');
    if(!s.files.some(f=>f.staged))throw Error('No staged files. Select and stage changes first.');
    const patchArgs=['diff','--cached','--raw','-z','--no-abbrev','--'];
    const staged=await run(c,r,['diff','--cached','--name-only','-z']);
    const patch=await read(c,r,patchArgs);
    command=['commit','-m',msg];description='Commit staged files';detail=msg+'\n\n'+staged.stdout.split('\0').filter(Boolean).join('\n');
    recheck=async()=>{if(await read(c,r,patchArgs)!==patch)throw Error('The index changed during review.');};
  } else if(op==='branch-create'||op==='recover') {
    page='branches';
    const newName=args.name??await ask(c,'New local branch name',op==='recover'?'recovery/':'feat/');
    if(!newName)return render({repo:r.name,page},c);
    const n=name(newName);await run(c,r,['check-ref-format','--branch',n]);
    const sha=await resolve(c,r,args.ref||args.base||'HEAD');
    command=['switch','-c',n,sha];description='Create and switch to '+n;detail='Starting at '+sha+'. Existing branches are unchanged.';
  } else if(op==='branch-track') {
    page='branches';
    const chosen=selection(await refs(c,r),args.ids,x=>!x.local)[0];
    const proposed=chosen.short.split('/').slice(1).join('/');
    const input=args.name??await ask(c,'Local tracking branch name',proposed);
    if(!input)return render({repo:r.name,page},c);
    const n=name(input);await run(c,r,['check-ref-format','--branch',n]);
    recheck=async()=>{selection(await refs(c,r),chosen.id,x=>!x.local);};
    command=['switch','--track','-c',n,chosen.ref];description='Create tracking branch '+n;detail='Tracks '+chosen.short+'.';
  } else if(branchOp) {
    page='branches'; b=selection(await refs(c,r),args.ids,x=>x.local)[0];
    const short=b.short;
    recheck=async()=>{selection(await refs(c,r),b.id,x=>x.local);};
    if(op==='switch'){command=['switch','--no-guess','--',short];description='Switch to '+short;detail='Git refuses if a local modification would be overwritten.';}
    if(op==='branch-rename'){
      const input=args.name??await ask(c,'New branch name',short);if(!input)return render({repo:r.name,page},c);
      const n=name(input);await run(c,r,['check-ref-format','--branch',n]);command=['branch','-m','--',short,n];description='Rename '+short+' to '+n;detail='Local branch only; remote branches are unchanged.';
    }
    if(op==='branch-delete') {
      const origin=await run(c,r,['symbolic-ref','-q','--short','refs/remotes/origin/HEAD'],[0,1]);
      if(short===s.branch||['main','master','trunk',origin.stdout.trim().replace(/^origin\//,'')].includes(short))throw Error('Current and default branches are protected.');
      const check=await run(c,r,['merge-base','--is-ancestor',b.sha,'HEAD'],[0,1]);if(check.code!==0)throw Error('Branch is not merged into current HEAD.');
      command=['branch','-d','--',short];description='Delete merged local branch '+short;detail='No remote branch is deleted; no forced deletion.';
    }
  } else if(['merge','rebase','cherry-pick','revert','reset'].includes(op)) {
    assertBranch(s);assertClean(s);
    page=op==='reset'?'advanced':op==='cherry-pick'||op==='revert'?'history':'branches';
    if(!ref&&['merge','rebase'].includes(op))ref=await pickRef(c,r,op==='merge'?'Merge into '+s.branch:'Rebase '+s.branch+' onto');
    if(!ref)return render({repo:r.name,page},c);
    const sha=await resolve(c,r,ref);
    if(op==='merge'){command=['merge','--no-edit',sha];description='Merge into '+s.branch;detail=ref+' · '+sha.slice(0,12)+'\nConflicts stop the operation.';}
    if(op==='rebase'){command=['rebase','--no-autostash',sha];recovery=true;description='Rebase '+s.branch+' onto '+ref;detail='Replays local commits. '+(s.upstream?'This branch tracks '+s.upstream+'; remote history will not be overwritten. ':'')+'A recovery branch is created before rewriting.';}
    if(op==='cherry-pick'){command=['cherry-pick',sha];description='Cherry-pick '+sha.slice(0,12);detail='Apply to '+s.branch+'; conflicts stop the operation.';}
    if(op==='revert'){command=['revert','--no-edit',sha];description='Revert '+sha.slice(0,12);detail='Creates a new commit on '+s.branch+'; history is preserved.';}
    if(op==='reset'){if(!['soft','mixed'].includes(args.mode))throw Error('Only soft and mixed reset are supported.');command=['reset','--'+args.mode,sha];recovery=true;description='Reset '+s.branch+' ('+args.mode+')';detail='Move HEAD to '+sha+'. Working files are preserved; a recovery branch keeps the original HEAD.';}
  } else if(['fetch','pull','push'].includes(op)) {
    page='branches';
    if(op==='pull') {assertClean(s);assertBranch(s);if(!s.upstream)throw Error('No upstream. Publish the branch first.');command=['pull','--ff-only','--no-rebase'];description='Fast-forward pull '+s.branch;detail='Refuses divergent history; never automatically rebases or creates a merge commit.';}
    else {
      const remote=await chooseRemote(c,r,args.remote);if(!remote)return render({repo:r.name,page},c);
      if(op==='fetch'){command=['fetch','--',remote];description='Fetch '+remote;detail='Updates remote-tracking refs only.';}
      else {assertBranch(s);const branch=name(s.branch);command=['push','--set-upstream','--',remote,'refs/heads/'+branch+':refs/heads/'+branch];description='Publish '+branch+' to '+remote;detail='Push current branch only; no force and no automatic tag publication.';}
    }
  } else if(['remote-add','remote-rename','remote-remove'].includes(op)) {
    page='advanced';
    const current=await remotes(c,r);
    recheck=async()=>{if(JSON.stringify(await remotes(c,r))!==JSON.stringify(current))throw Error('Remote configuration changed.');};
    if(op==='remote-add') {
      const n=remoteName(args.name),url=remoteUrl(args.url);
      if(current.includes(n))throw Error('Remote name is already in use.');
      command=['remote','add','--',n,url];description='Add remote '+n;detail='Stores its address locally; no network request or upload.';
    }else{
      const n=remoteName(args.remote);if(!current.includes(n))throw Error('Remote no longer exists.');
      if(op==='remote-rename'){
        const input=args.name??await ask(c,'New remote name',n);if(!input)return render({repo:r.name,page},c);
        const to=remoteName(input);if(current.includes(to))throw Error('Remote name is already in use.');
        command=['remote','rename','--',n,to];description='Rename local remote '+n+' to '+to;detail='Updates local remote-tracking refs and configuration only.';
      }else{
        command=['remote','remove','--',n];description='Remove local remote '+n;detail='Removes local remote-tracking refs and configuration. It does not delete the repository or branches on the forge.';
      }
    }
  } else if(op.startsWith('stash-')) {
    page='stashes';
    if(op==='stash-save') {
      if(!s.files.length)throw Error('Nothing to stash.');
      if(s.files.some(f=>f.conflicts))throw Error('Resolve conflicts before stashing.');
      if((args.include||'tracked')==='tracked'&&s.files.every(f=>f.untracked))throw Error('Only untracked files exist. Select tracked + untracked.');
      if(!['tracked','untracked'].includes(args.include||'tracked'))throw Error('Invalid stash scope.');
      const msg=lineText(args.message,'stash message',true);
      command=['stash','push',...(args.include==='untracked'?['--include-untracked']:[]),...(msg?['-m',msg]:[])];description='Save a stash';detail=(args.include==='untracked'?'Tracked and untracked changes':'Tracked changes only')+'; ignored files excluded.';
    }else if(['stash-apply','stash-pop','stash-drop'].includes(op)){
      const f=selection(await stashList(c,r),args.ids)[0];
      if(op!=='stash-drop')assertClean(s);
      // Resolve the current selector against the same immutable object before using its index.
      recheck=async()=>{selection(await stashList(c,r),f.id);};
      command=['stash',op.slice(6),...(op==='stash-drop'?[]:['--index']),f.ref];description=op.slice(6)+' '+f.ref;detail=f.message+'\n'+(op==='stash-drop'?'Permanently remove this stash reference.':op==='stash-pop'?'Restore the index and working changes; Git removes the stash only if successful.':'Restore index and working changes; keep the stash.');
    }
  } else if(op.startsWith('tag-')) {
    page='tags';
    if(op==='tag-create'){
      const input=args.name??await ask(c,'Tag name','v');if(!input)return render({repo:r.name,page},c);
      const n=name(input);await run(c,r,['check-ref-format','refs/tags/'+n]);const sha=await resolve(c,r,args.ref||args.base||'HEAD');
      const msg=lineText(args.message??await ask(c,'Tag message',n),'tag message');
      command=['tag','-a','-m',msg,'--',n,sha];description='Create local annotated tag '+n;detail='Commit '+sha+'; not published automatically.';
    } else if(['tag-push','tag-delete'].includes(op)){
      const t=selection(await tags(c,r),args.ids)[0];recheck=async()=>{selection(await tags(c,r),t.id);};
      if(op==='tag-push'){const remote=await chooseRemote(c,r,args.remote);if(!remote)return render({repo:r.name,page},c);command=['push','--',remote,t.ref+':'+t.ref];description='Publish '+t.name+' to '+remote;detail='Only the selected tag, without force.';}
      else {command=['tag','-d','--',t.name];description='Delete local tag '+t.name;detail='Remote tag is unchanged.';}
    }
  } else if(op.startsWith('bisect-')) {
    page='advanced';
    if(op==='bisect-log'){const out=await run(c,r,['bisect','log']);const d=diffRows(out.stdout);return view(r,'bisect log',[col('line','#'),col('code','Log',{mono:true,preserve:true})],d.rows,[],{layout:'diff'});}
    if(op==='bisect-start'){assertClean(s);assertBranch(s);const active=await run(c,r,['bisect','log'],[0,1,2,128]);if(active.code===0&&active.stdout.includes('git bisect start'))throw Error('A bisect session is already running. Reset it before starting another.');const bad=await resolve(c,r,args.bad||'HEAD'),good=await resolve(c,r,args.good);if(good===bad)throw Error('Good and bad commits must differ.');const check=await run(c,r,['merge-base','--is-ancestor',good,bad],[0,1]);if(check.code!==0)throw Error('Known good must be an ancestor of known bad.');command=['bisect','start',bad,good,'--'];description='Start bisect';detail='Git checks out candidate commits until the first bad commit is found.';}
    else if(['bisect-good','bisect-bad','bisect-skip','bisect-reset'].includes(op)){assertClean(s);command=['bisect',op.slice(7)];description=op.replace('-',' ');detail='The bisect session may change the checked-out commit.';}
  } else {
    const continuations={'merge-continue':['merge','--continue'],'merge-abort':['merge','--abort'],'rebase-continue':['rebase','--continue'],'rebase-abort':['rebase','--abort'],'cherry-continue':['cherry-pick','--continue'],'cherry-abort':['cherry-pick','--abort'],'revert-continue':['revert','--continue'],'revert-abort':['revert','--abort']};
    if(continuations[op]){command=continuations[op];description=op.replace('-',' ');detail=op.endsWith('abort')?'Abort the ongoing operation; Git restores its pre-operation state where possible.':'Resolve and stage all conflicts before continuing.';if(op.endsWith('continue')&&s.files.some(f=>f.conflicts))throw Error('Resolve and stage the conflicts first.');}
  }
  if(!command)throw Error('Unknown Git Studio operation.');
  if(!await confirm(c,r,s,description,detail))return render({repo:r.name,page},c);
  if(recheck)await recheck();
  if(recovery)await backup(c,r,s.head);
  let error='';
  try {const result=await run(c,r,command,allowed,120000);message=(result.stdout||result.stderr).replace(/(https?:\/\/)[^\s/@]+@/gi,'$1[redacted]@').trim().slice(0,500);await c.out(description+': done','ok');}
  catch(e){error=e.message;await c.out(error,'bad');}
  const out=await render({repo:r.name,page:error?'changes':page},c);
  out.refresh=r.dir;
  if(error)out.view.problems=[error,'Inspect Changes. Git actions includes continue and abort when an operation is interrupted.'];
  else if(message)out.view.notes=[...out.view.notes.slice(0,2),message];
  return out;
}
module.exports={
  async open(args,c){return args.repo?render({repo:args.repo,page:'changes'},c):fleetView(args,c);},
  view:render,
  operate,
};
