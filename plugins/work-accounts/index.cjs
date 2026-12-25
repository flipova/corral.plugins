'use strict';
const act=(label,op,args={},extra={})=>({label,command:'operate',args:{op,...args},...extra});
const col=(id,label)=>({id,label});
// Derive human-facing URLs from the configured web host, never from an API URL or credentials.
function onboarding(target){
  if(!target||typeof target.host!=='string'||!target.host||/[\s/@?#\\]/.test(target.host))return null;
  let web;
  try{web=new URL('https://'+target.host);}catch{return null;}
  if(web.username||web.password||web.pathname!=='/'||web.search||web.hash)return null;
  const origin=web.origin;
  const routes={
    github:web.hostname==='github.com'?{name:'GitHub',signup:'/signup',token:'/settings/personal-access-tokens/new'}:{name:'GitHub Enterprise',signup:'/login',token:'/settings/tokens/new',managed:true},
    gitlab:{name:'GitLab',signup:'/users/sign_up',token:'/-/user_settings/personal_access_tokens'},
    gitea:{name:'Gitea',signup:'/user/sign_up',token:'/user/settings/applications'},
    forgejo:{name:'Forgejo',signup:'/user/sign_up',token:'/user/settings/applications'}
  };
  if(!Object.hasOwn(routes,target.kind))return null;
  const r=routes[target.kind];
  return {name:r.name,signup:origin+r.signup,token:origin+r.token,managed:!!r.managed};
}
async function pickTarget(c, allowPrimary=true){
  const clones=(await c.fleet()).filter(x=>x.cloned);
  const items=[...(allowPrimary?[{id:'@primary',label:'Primary ecosystem namespace'}]:[]),...clones.map(x=>({id:x.name,label:x.name}))];
  const r=await c.pick(items,{title:'Choose a forge namespace / repository'});
  return !r?null:r.id==='@primary'?'':r.id;
}
async function open({repo='',names=''}={},c){
  if(!c.accounts)throw Error('Update Corral first (work accounts API required)');
  const {profiles,target}=await c.accounts.list(repo);
  const matched=p=>target&&p.target.host===target.host&&p.target.org===target.org&&p.target.kind===target.kind&&p.target.api===target.api;
  const rows=profiles.map(p=>({id:p.id,cells:{account:p.label,login:p.login,forge:p.target.kind,namespace:p.target.host+'/'+p.target.org,identity:p.gitName+' <'+p.gitEmail+'>',state:p.active?'Active':p.configured?'Ready':'Credential missing',verified:p.verifiedAt||'—'},tone:p.active?'ok':p.configured?'':'warn',facets:{forge:p.target.kind,state:p.active?'Active':p.configured?'Ready':'Credential missing'},actions:[...(matched(p)?[act('Activate','select',{repo,id:p.id},{icon:'check'}),act('Check access / quota','check',{repo,id:p.id},{icon:'shield'}),...(repo?[act('Git operations','git-menu',{repo,id:p.id},{icon:'branch',text:true})]:[])]:[]),act('Replace token','rotate',{repo,id:p.id},{icon:'edit'}),act('Forget','remove',{repo,id:p.id},{icon:'trash'})]}));
  const actions=[act('Choose namespace','target',{}, {icon:'layers'}),act('Add account','add',{repo},{icon:'plus'}),act('Use primary account','primary',{repo},{icon:'user'}),act('Check active account','check',{repo},{icon:'shield'}),act('Refresh','refresh',{repo},{icon:'refresh'})];
  const guide=onboarding(target);
  if(guide)actions.splice(2,0,act(guide.managed?'Account access · '+guide.name:'Create account · '+guide.name,'signup',{repo},{icon:'user',text:true}),act('Create access token · '+guide.name,'token',{repo},{icon:'key',text:true}));
  if(repo)actions.push(act('Restore Git identity','restore',{repo},{icon:'history'}));
  return {view:{kind:'table',title:'Work accounts',icon:'users',repo,viewKey:'work-accounts:'+repo,notes:[target?target.host+'/'+target.org:'No target configured',profiles.filter(p=>p.active).length+' active namespace account(s)',...(guide?['Use an existing '+guide.name+' account or create one first. It must have access to '+target.org+'. Then create a personal access token and use Add account.',...(guide.managed?['Enterprise accounts may need an invitation or administrator provisioning.']:[])]:[])],columns:[col('account','Account'),col('login','Forge identity'),col('forge','Forge'),col('namespace','Namespace'),col('identity','Commit identity'),col('state','State'),col('verified','Verified at')],rows,filters:[{id:'forge',label:'Forge',options:['github','gitlab','gitea','forgejo'].map(value=>({value,label:value}))},{id:'state',label:'State',options:['Active','Ready','Credential missing'].map(value=>({value,label:value}))}],actions,foot:'Credentials remain in VS Code. Selecting an API account does not change Git author identity or external CLI authentication. Use Git operations for a matching cloned HTTPS repository. No automatic account rotation.'}};
}
async function operate(a,c){
  const repo=String(a.repo||''),id=String(a.id||'');
  switch(a.op){
    case 'target':{const r=await pickTarget(c);return open({repo:r===null?repo:r},c);}
    case 'signup':
    case 'token':{
      const {target}=await c.accounts.list(repo);
      const guide=onboarding(target);
      if(!guide)throw Error('Choose a supported forge namespace first');
      const signup=a.op==='signup';
      await c.offerLink(signup?guide.signup:guide.token,signup?(guide.managed?'Account access · ':'Create account · ')+guide.name:'Create a personal access token · '+guide.name);
      break;
    }
    case 'add': await c.accounts.add(repo);break;
    case 'select': await c.accounts.select(repo,id);break;
    case 'primary':await c.accounts.select(repo,'');break;
    case 'rotate':await c.accounts.rotate(id);break;
    case 'remove':await c.accounts.remove(id);break;
    case 'restore':await c.accounts.git(repo,'','restore');break;
    case 'git-menu':{
      const r=repo||await pickTarget(c,false);if(!r)return open({repo},c);
      const x=await c.pick([{id:'identity',label:'Set Git author identity (repository only)'},{id:'verify',label:'Check HTTPS Git authentication'},{id:'fetch',label:'Fetch as this work account'},{id:'push',label:'Push current branch as this work account (no force)'}],{title:'Git account operations'});
      if(x)await c.accounts.git(r,id,x.id);return open({repo:r},c);
    }
    case 'check':{
      const r=await c.accounts.check(repo,id);
      const rows=[{id:'auth',cells:{key:'Authenticated as',value:r.login}},{id:'source',cells:{key:'Authentication source',value:r.source}},{id:'namespace',cells:{key:'Scope',value:r.host+'/'+r.org}}];
      if(r.permissions)for(const [k,v] of Object.entries(r.permissions))rows.push({id:'permission:'+k,cells:{key:'Repository: '+k,value:typeof v==='object'?JSON.stringify(v):String(v)}});
      else rows.push({id:'permissions',cells:{key:'Repository permissions',value:'Not reported by the forge; not evidence of access or denial'}});
      if(r.quota)rows.push({id:'quota',cells:{key:'API quota',value:r.quota.remaining+' / '+r.quota.limit+' · reset '+new Date(r.quota.reset*1000).toISOString()}});
      if(r.warning)rows.push({id:'warning',tone:'warn',cells:{key:'Partial information',value:r.warning}});
      return {view:{kind:'table',title:'Work accounts · Access check',columns:[col('key','Check'),col('value','Result')],rows,actions:[act('Back','refresh',{repo})]}};
    }
    case 'refresh':break;
    default:throw Error('Unknown work account command');
  }
  return open({repo},c);
}
module.exports={open,operate};
