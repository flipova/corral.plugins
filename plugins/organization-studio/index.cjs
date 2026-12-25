'use strict';
const act=(label,op,args={},extra={})=>({label,command:'operate',args:{op,...args},...extra});
const col=(id,label)=>({id,label});
const namesOf=n=>Array.isArray(n)?n.join(','):String(n||'');
const scopeArgs=a=>({repo:String(a.repo||''),names:namesOf(a.names)});
async function open(a={},c){return render(await c.organization.overview(a.repo||'',namesOf(a.names),Boolean(a.refresh)),a,c);}
function render(data,a,c){
  const scope=scopeArgs(a), page=a.page||'members', person=String(a.person||''), notes=[data.host+'/'+data.org,'Account: '+data.source,'Visible work: '+data.work.length+' · '+data.scanned.length+'/'+data.requested.length+' repositories fully scanned',...(data.partial?['PARTIAL — '+[...data.problems,...data.skipped.map(x=>'Other forge or inaccessible: '+x)].join(' · ')]:[])];
  const actions=[act('Members','page',{...scope,page:'members'},{navigation:true,active:page==='members'}),act('Teams / groups','page',{...scope,page:'teams'},{navigation:true,active:page==='teams'}),act('Work','page',{...scope,page:'work'},{navigation:true,active:page==='work'}),act('Choose namespace','target',{}, {icon:'layers'}),act('Choose repositories','scope',{...scope},{icon:'layers'}),act('Refresh','refresh',{...scope,page,person},{icon:'refresh'}),act('Add member','member-change',{...scope,action:'add',kind:data.kind},{icon:'plus'})];
  let columns,rows,filters=[];
  if(page==='teams'){
    columns=[col('name','Team / subgroup'),col('permission','Permission on forge')];
    rows=data.teams.map(x=>({id:x.id,url:x.url,cells:{name:x.name,permission:x.permission||'Not reported'},actions:[act('Members','team',{...scope,id:x.id,kind:data.kind},{icon:'users'}),...(data.kind!=='gitlab'?[act('Add member','member-change',{...scope,team:x.id,action:'add',kind:data.kind},{icon:'plus'})]:[])]}));
  }else if(page==='work'){
    columns=[col('repo','Repository'),col('type','Type'),col('title','Work item'),col('author','Author'),col('assigned','Assignees'),col('reviewers','Review requested'),col('branch','Branch'),col('updated','Updated')];
    rows=data.work.filter(x=>!person||[x.author,...x.assignees,...x.reviewers].includes(person)).map(x=>({id:x.repo+':'+x.type+':'+x.id,url:x.url,cells:{repo:x.repo,type:x.type,title:'#'+x.id+' '+x.title,author:x.author,assigned:x.assignees.join(', '),reviewers:x.reviewers.join(', '),branch:x.branch,updated:x.updated},facets:{type:x.type,repo:x.repo}}));
    filters=[{id:'type',label:'Type',options:['review','issue'].map(value=>({value,label:value}))},{id:'repo',label:'Repository',options:[...new Set(data.work.map(x=>x.repo))].map(value=>({value,label:value}))}];
    if(person){notes.push('Member: '+person);actions.push(act('All work','page',{...scope,page:'work'}));}
  }else{
    columns=[col('login','Member'),col('name','Name'),col('role','Organization role'),col('assigned','Assigned open'),col('reviews','Open reviews authored'),col('requested','Review requests'),col('repos','Repositories with visible work')];
    rows=data.members.map(m=>{const assigned=data.work.filter(x=>x.assignees.includes(m.login)),authored=data.work.filter(x=>x.type==='review'&&x.author===m.login),review=data.work.filter(x=>x.reviewers.includes(m.login)),repos=[...new Set([...assigned,...authored,...review].map(x=>x.repo))];return {id:m.id,url:m.url,cells:{login:m.login,name:m.name,role:m.role,assigned:assigned.length,reviews:authored.length,requested:review.length,repos:repos.join(', ')||'—'},facets:{role:m.role},actions:[act('View work','page',{...scope,page:'work',person:m.login},{icon:'table',text:true}),...(data.kind==='github'||data.kind==='gitlab'?[act('Change role','member-change',{...scope,kind:data.kind,action:'update',user:data.kind==='gitlab'?m.id:m.login},{icon:'edit'})]:[]),act('Remove member','member-change',{...scope,kind:data.kind,action:'remove',user:data.kind==='gitlab'?m.id:m.login},{icon:'trash'})]};});
    filters=[{id:'role',label:'Role',options:[...new Set(data.members.map(x=>x.role))].map(value=>({value,label:value}))}];
  }
  return {view:{kind:'table',title:'Organization Studio · '+(page==='work'?'Current work':page==='teams'?'Teams / groups':'Members'),icon:'users',viewKey:'org:'+data.host+'/'+data.org+':'+page,repo:scope.repo,columns,rows,actions,filters,notes,foot:'Counts describe currently visible open issues, pull/merge requests and requested reviews, not hours or productivity. Hidden repos, pagination limits and permission failures make results incomplete. Membership changes require explicit confirmation and forge permissions.'}};
}
async function operate(a,c){
  const scope=scopeArgs(a);
  if(a.op==='target'){
    const p=await c.pick([{id:'@primary',label:'Primary ecosystem namespace'},...(await c.fleet()).filter(x=>x.cloned).map(x=>({id:x.name,label:x.name}))],{title:'Choose forge namespace'});
    return open(p?{repo:p.id==='@primary'?'':p.id,names:''}:scope,c);
  }
  if(a.op==='scope'){const list=await c.pick((await c.fleet()).filter(x=>x.cloned&&x.enabled!==false).map(x=>({id:x.name,label:x.name})),{title:'Select up to 8 repositories on this forge',many:true});return open({...scope,names:Array.isArray(list)?list.map(x=>x.id).join(','):scope.names},c);}
  if(a.op==='team'){
    const x=await c.organization.team(scope.repo,a.id);
    return {view:{kind:'table',title:x.name+' · Members',notes:x.incomplete?['Partial team listing']:[],columns:[col('login','Member'),col('name','Name'),col('role','Role')],rows:x.members.map(m=>({id:m.id,cells:{login:m.login,name:m.name,role:m.role},url:m.url,actions:a.kind==='gitlab'?[]:[act('Remove from team','member-change',{...scope,kind:a.kind,team:a.id,action:'remove',user:m.login},{icon:'trash'})]})),actions:[act('Back','page',{...scope,page:'teams'}),...(a.kind==='gitlab'?[]:[act('Add to team','member-change',{...scope,team:a.id,kind:a.kind,action:'add'})])] }};
  }
  if(a.op==='member-change'){
    if(a.kind!=='github'&&a.kind!=='gitlab'&&!a.team&&a.action!=='remove')throw Error('On Gitea/Forgejo, choose an existing team and add the member there.');
    const user=a.user||await c.input(a.kind==='gitlab'?'Numeric GitLab user ID':'Forge username');if(!user)return open(scope,c);
    let role='';
    if(a.action!=='remove'){
      const opts=a.kind==='github'?(a.team?['member','maintainer']:['member','admin']):a.kind==='gitlab'?['10','20','30','40','50']:['member'];
      const p=await c.pick(opts.map(id=>({id,label:a.kind==='gitlab'?({10:'Guest',20:'Reporter',30:'Developer',40:'Maintainer',50:'Owner'}[id]):id})),{title:'Choose membership role'});if(!p)return open(scope,c);role=p.id;
    }
    const ok=await c.organization.change(scope.repo,{user,role,action:a.action,team:a.team||''});
    if(ok)await c.out('Membership updated on the forge','ok');
    return open({...scope,page:a.team?'teams':'members'},c);
  }
  if(!['page','refresh'].includes(a.op))throw Error('Unknown organization command');
  // Corral caches bounded snapshots per credential and namespace for one minute; explicit Refresh revalidates.
  return open({...a,refresh:a.op==='refresh'},c);
}
module.exports={open,operate,render};
