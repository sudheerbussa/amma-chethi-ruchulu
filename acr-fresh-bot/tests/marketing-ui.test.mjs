import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
const html=fs.readFileSync(new URL('../public/admin.html',import.meta.url),'utf8');
const code=html.slice(html.indexOf('      // Template broadcasts: explicit confirmation'),html.indexOf('      function buyListTomorrow()'));
const dom=new JSDOM(html,{url:'https://test.invalid/admin/app',runScripts:'outside-only'});
const w=dom.window;const calls=[];
const template={id:'t1',name:'acr_fresh_offer',language:'en',supported:true,paramCount:3,body:'Hello {{1}}. {{2}} until {{3}}',components:[]};
w.confirm=()=>true;w.fetch=async()=>{throw new Error('No live network');};w.setTimeout=()=>0;w.clearTimeout=()=>{};
w.lsGet=k=>w.localStorage.getItem(k)||'';w.lsSet=(k,v)=>{if(v)w.localStorage.setItem(k,v);else w.localStorage.removeItem(k);return true;};
w.api=async(path,opts={})=>{
  const body=opts.body?JSON.parse(opts.body):null;calls.push({path,body});
  if(path.endsWith('/templates'))return {templates:[template]};
  if(path.endsWith('/audience'))return {count:32,foodConfigured:true};
  if(path.endsWith('/campaigns')&&!body)return {campaigns:[]};
  if((path.endsWith('/test-send')||path.endsWith('/campaigns'))&&body)return {id:body.id};
  if(path.includes('/campaigns/'))return {id:'test',status:'completed',total:1,counts:{failed:1},recipients:[{phone:'919999999999',status:'failed',wamid:'mock',error_code:'131049',failure_reason:'Meta per-user marketing limit',failed_at:'2026-11-07T10:00:00Z'}]};
  throw new Error('Unexpected API path');
};
w.eval(code);
const el=id=>w.document.getElementById('mt'+id);
test('admin card loads live templates and default audience, validates fields and previews safe text',async()=>{
  await el('Refresh').onclick();assert.equal(el('Ordered').checked,true);assert.match(el('Count').textContent,/32 eligible/);
  el('Template').value='t1|en';el('Template').onchange();
  w.document.getElementById('mtParam2').value='<b>Offer</b>';w.document.getElementById('mtParam3').value='8 Nov IST';w.document.getElementById('mtParam2').oninput();
  assert.match(el('Preview').textContent,/<b>Offer<\/b>/);assert.equal(el('Preview').querySelector('b'),null);
  await el('Test').onclick();assert.match(el('Msg').textContent,/Confirm marketing permission/);
});
test('test/audience sends retain durable UUIDs and distinguish campaign modes',async()=>{
  el('Consent').checked=true;el('Phone').value='919999999999';
  await el('Test').onclick();await el('Test').onclick();
  const tests=calls.filter(c=>c.path.endsWith('/test-send')&&c.body?.mode==='test');assert.equal(tests.length,2);assert.equal(tests[0].body.id,tests[1].body.id);assert.equal(tests[0].body.confirmed,true);
  await el('Send').onclick();const audience=calls.find(c=>c.path.endsWith('/campaigns')&&c.body?.mode==='audience');assert.equal(audience.body.expectedCount,32);assert.equal(audience.body.audience.excludeNeverOrdered,true);assert.notEqual(audience.body.id,tests[0].body.id);
  const prog=el('Progress'),details=w.document.getElementById('mtDetails');
  assert.equal(prog.hidden,false);
  // Main view: plain summary, masked phone, plain reason, no raw ids/codes.
  const summary=[...prog.children].filter(n=>n.id!=='mtDetails').map(n=>n.textContent).join(' ');
  assert.match(summary,/Test|Campaign/);assert.match(summary,/Recipients/);assert.match(summary,/Delivered/);assert.match(summary,/Read/);assert.match(summary,/Failed/);
  assert.match(el('Failures').textContent,/9199\*\*\*\*999 · Failed — Meta per-user marketing limit/);
  assert.doesNotMatch(summary,/wamid|131049|919999999999|Accepted = Meta accepted|failed_at|Campaign ID/);
  assert.equal(el('TFailed').textContent,'1');assert.equal(el('TDelivered').textContent,'0');
  // Debug info lives behind the collapsed Details toggle.
  assert.equal(details.open,false);
  assert.match(details.textContent,/Accepted = Meta accepted/);assert.match(details.textContent,/Meta code: 131049/);assert.match(details.textContent,/wamid: mock/);assert.match(details.textContent,/Campaign ID: test/);assert.match(details.textContent,/failed: .*IST/);
  assert.equal(el('Controls').hidden,true);
});
test('explicit New campaign is required to resend identical content under a new ID',async()=>{
  const before=JSON.parse(w.localStorage.getItem('acr_marketing_test')).id;el('New').onclick();await el('Test').onclick();const after=JSON.parse(w.localStorage.getItem('acr_marketing_test')).id;assert.notEqual(after,before);
});
test('pause/resume only appear for running or halted sends and delivered/read are counted separately',async()=>{
  const base={id:'x',total:3,recipients:[],created_at:'2026-12-08T12:51:07Z',spec:{mode:'test',name:'acr_fresh_restock',language:'en'}};
  w.api=async()=>({...base,status:'running',counts:{queued:1,delivered:1,read:1}});
  await el('History').onchange?.call(el('History'));await w.mtShowCampaign('x');
  assert.equal(el('Pause').hidden,false);assert.equal(el('Resume').hidden,true);assert.equal(el('TDelivered').textContent,'2');assert.equal(el('TRead').textContent,'1');
  assert.match(el('Head').textContent,/Test · restock \(en\) · 8 Dec 6:21 pm IST · Sending/);assert.match(el('Waiting').textContent,/1 still sending/);
  w.api=async()=>({...base,status:'halted',counts:{failed:3},recipients:[{phone:'918055292935',status:'failed',error_code:'131042',failure_reason:'Payment issue: check billing'}]});
  await w.mtShowCampaign('x');
  assert.equal(el('Pause').hidden,true);assert.equal(el('Resume').hidden,false);assert.match(el('Failures').textContent,/stopped automatically/);assert.match(el('Failures').textContent,/9180\*\*\*\*935 · Failed — Payment issue/);
  w.api=async()=>({...base,status:'completed',counts:{read:3}});await w.mtShowCampaign('x');
  assert.equal(el('Controls').hidden,true);assert.equal(el('Failures').hidden,true);
});
test.after(()=>dom.window.close());
