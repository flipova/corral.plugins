'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const plugin=require('../index.cjs');
const target={kind:'github',host:'github.com',org:'flipova',api:'https://api.github.com'};
const profile={id:'a',label:'Alice',login:'alice',gitName:'Alice',gitEmail:'alice@example.test',target,configured:true,active:true};
const fake=()=>({accounts:{list:async()=>({profiles:[profile,{...profile,id:'b',target:{...target,org:'other'}}],target}),select:async()=>true,git:async()=>true,check:async()=>({login:'alice',source:'work',host:target.host,org:target.org,permissions:{push:true},quota:{remaining:5,limit:10,reset:1700000000}})},fleet:async()=>[{name:'app',cloned:true}],pick:async()=>({id:'verify'}),out:async()=>{}});
test('account display filters actions by exact namespace and shows Git tools only for repo',async()=>{const v=(await plugin.open({repo:'app'},fake())).view;assert.equal(v.rows.length,2);assert.ok(v.rows[0].actions.find(x=>x.args.op==='git-menu'));assert.ok(!v.rows[1].actions.find(x=>x.args.op==='select'));assert.equal(v.rows[0].tone,'ok');});
test('quota and repository rights displayed without secret',async()=>{const v=(await plugin.operate({repo:'app',id:'a',op:'check'},fake())).view;assert.ok(v.rows.find(x=>x.id==='quota'));assert.ok(v.rows.find(x=>x.id==='permission:push'));});
test('explicit Git operation delegates to the host',async()=>{const c=fake();let args;c.accounts.git=async(...a)=>{args=a;return true;};await plugin.operate({repo:'app',id:'a',op:'git-menu'},c);assert.deepEqual(args,['app','a','verify']);});

test('account onboarding actions link to the selected forge, not its API endpoint',async()=>{
  const cases=[
    [target,'https://github.com/signup','https://github.com/settings/personal-access-tokens/new'],
    [{...target,host:'git.example.test:8443',kind:'gitlab',api:'https://api.example.test/api/v4'},'https://git.example.test:8443/users/sign_up','https://git.example.test:8443/-/user_settings/personal_access_tokens'],
    [{...target,host:'gitea.example.test',kind:'gitea'},'https://gitea.example.test/user/sign_up','https://gitea.example.test/user/settings/applications'],
    [{...target,host:'forge.example.test',kind:'forgejo'},'https://forge.example.test/user/sign_up','https://forge.example.test/user/settings/applications'],
    [{...target,host:'github.example.test'},'https://github.example.test/login','https://github.example.test/settings/tokens/new']
  ];
  for(const [selected,signup,token] of cases){
    const c=fake(),links=[];c.accounts.list=async()=>({target:selected,profiles:[]});c.offerLink=async(url)=>links.push(url);
    const v=(await plugin.open({repo:'app'},c)).view;
    for(const op of ['signup','token']){const a=v.actions.find(x=>x.args.op===op);assert.ok(a);await plugin.operate({...a.args,url:'https://wrong.example.test'},c);}
    assert.deepEqual(links,[signup,token]);
  }
});
test('onboarding hides links with no target or invalid host and does not open a supplied URL',async()=>{
  for(const selected of [null,{...target,host:'wrong.example.test@github.com'},{...target,host:'github.com/path'},{...target,kind:'unknown'}]){
    const c=fake();c.accounts.list=async()=>({target:selected,profiles:[]});let opened=false;c.offerLink=async()=>{opened=true;};
    const v=(await plugin.open({},c)).view;assert.ok(!v.actions.some(a=>['signup','token'].includes(a.args.op)));
    await assert.rejects(plugin.operate({op:'signup',url:'https://wrong.example.test'},c),/supported forge/);assert.equal(opened,false);
  }
});
