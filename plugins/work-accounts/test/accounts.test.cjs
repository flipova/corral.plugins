'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const plugin=require('../index.cjs');
const target={kind:'github',host:'github.com',org:'flipova',api:'https://api.github.com'};
const profile={id:'a',label:'Alice',login:'alice',gitName:'Alice',gitEmail:'alice@example.test',target,configured:true,active:true};
const fake=()=>({accounts:{list:async()=>({profiles:[profile,{...profile,id:'b',target:{...target,org:'other'}}],target}),select:async()=>true,git:async()=>true,check:async()=>({login:'alice',source:'work',host:target.host,org:target.org,permissions:{push:true},quota:{remaining:5,limit:10,reset:1700000000}})},fleet:async()=>[{name:'app',cloned:true}],pick:async()=>({id:'verify'}),out:async()=>{}});
test('account display filters actions by exact namespace and shows Git tools only for repo',async()=>{const v=(await plugin.open({repo:'app'},fake())).view;assert.equal(v.rows.length,2);assert.ok(v.rows[0].actions.find(x=>x.args.op==='git-menu'));assert.ok(!v.rows[1].actions.find(x=>x.args.op==='select'));assert.equal(v.rows[0].tone,'ok');});
test('quota and repository rights displayed without secret',async()=>{const v=(await plugin.operate({repo:'app',id:'a',op:'check'},fake())).view;assert.ok(v.rows.find(x=>x.id==='quota'));assert.ok(v.rows.find(x=>x.id==='permission:push'));});
test('explicit Git operation delegates to the host',async()=>{const c=fake();let args;c.accounts.git=async(...a)=>{args=a;return true;};await plugin.operate({repo:'app',id:'a',op:'git-menu'},c);assert.deepEqual(args,['app','a','verify']);});
