// 核對對帳的性質測試：用固定亂數種子造「帳目與餘額一致」的世界（排程收支、確認入帳、手記、外幣、轉帳），
// 各帳戶的「對不上」必須都是 0。曾抓到：確認入帳後改日期／改帳戶／停用原固定項目、外幣尾差，都會被誤判成漏記或假轉帳。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx={console,structuredClone}; vm.createContext(ctx);
for (const r of ['reference-data','config','validation','planning','money','snapshots']) vm.runInContext(fs.readFileSync(`${root}/shared/${r}.js`,'utf8'),ctx);
const {Money,Snapshots}=vm.runInContext('({Money,Snapshots})',ctx);
let seed=7; const rnd=()=>{seed=(seed*1664525+1013904223)%4294967296;return seed/4294967296;}; const ri=(a,b)=>a+Math.floor(rnd()*(b-a+1));
const accts=['A','B','C'];
const addDays=(y,n)=>Money.ymd(new Date(+y.slice(0,4),+y.slice(5,7)-1,+y.slice(8,10)+n));
function world(mode){
  const flows=[
    {id:'inc',type:'income',kind:'full_time',payBasis:'monthly',amountCents:5000000,dayOfMonth:ri(1,31),accountId:'A',active:true},
    {id:'exp',type:'expense',kind:'fixed_expense',amountCents:1200000,dayOfMonth:ri(1,31),accountId:'B',essential:true,active:true},
    {id:'sav',type:'saving',kind:'saving',amountCents:300000,dayOfMonth:ri(1,31),accountId:'B',fromAccountId:'A',active:true},
  ];
  const rec=Money.calcRecurringMonthly(flows,{});
  const start='2026-01-01', end='2026-06-30';
  const bal={A:1000000,B:500000,C:0}; const entries=[]; const truth={}; // truth[date]=balances at end of day
  const evs=Money.flowEvents(rec.items,start,end);
  const byDate={}; const push=(d,f)=>(byDate[d]=byDate[d]||[]).push(f);
  for(const ev of evs){
    const confirmed=(mode==='disabled'&&ev.flowId==='exp')||rnd()<0.6;
    if(!confirmed){ if(ev.type==='income')push(ev.date,b=>b[ev.accountId]+=ev.cents);else if(ev.type==='expense')push(ev.date,b=>b[ev.accountId]-=ev.cents);else{push(ev.date,b=>{b[ev.accountId]+=ev.cents;b[ev.fromAccountId]-=ev.cents});} continue;}
    if(ev.type==='saving'){ // saving realized entries are not a thing; keep plan
      push(ev.date,b=>{b[ev.accountId]+=ev.cents;b[ev.fromAccountId]-=ev.cents}); continue;}
    let date=ev.date, acc=ev.accountId, cents=ev.cents;
    if(mode==='shiftDate') date=addDays(date,ri(-5,5));
    if(mode==='otherAcct') acc='C';
    if(mode==='amount') cents+=ri(-5000,5000);
    const sign=ev.type==='income'?1:-1;
    entries.push({id:ev.id,recurringFlowId:ev.flowId,date,type:ev.type,account:acc,currency:'TWD',rateToTWD:1,amountCents:sign*cents,status:'realized'});
    push(date,b=>b[acc]+=sign*cents);
  }
  let n=0;
  for(let i=0;i<40;i++){
    const date=addDays(start,ri(0,180)); const t=ri(0,3); const id='m'+(n++);
    const a=accts[ri(0,2)]; let amt=ri(100,300000);
    if(t===0){entries.push({id,date,type:'expense',account:a,currency:'TWD',rateToTWD:1,amountCents:-amt,status:'realized'});push(date,b=>b[a]-=amt);}
    else if(t===1){entries.push({id,date,type:'income',account:a,currency:'TWD',rateToTWD:1,amountCents:amt,status:'realized'});push(date,b=>b[a]+=amt);}
    else if(t===2){const to=accts[(accts.indexOf(a)+1)%3];entries.push({id,date,type:'transfer',account:a,fromAccount:a,toAccount:to,currency:'TWD',rateToTWD:1,amountCents:amt,status:'realized'});push(date,b=>{b[a]-=amt;b[to]+=amt});}
    else{ const rate=mode==='fx'?31.5:30; const loc=ri(100,5000); const twd=Math.round(loc*rate);entries.push({id,date,type:'expense',account:a,currency:'USD',rateToTWD:rate,amountCents:-loc,status:'realized'});push(date,b=>b[a]-=twd);}
  }
  if(mode==='hidden'){for(let i=0;i<5;i++){const date=addDays(start,ri(0,180));const a=accts[ri(0,2)];const to=accts[(accts.indexOf(a)+1)%3];const amt=ri(1000,200000);push(date,b=>{b[a]-=amt;b[to]+=amt});}}
  const snapDates=[...new Set(Array.from({length:6},()=>addDays(start,ri(0,180))))].sort();
  const snaps=[]; let d=start;
  for(let i=0;i<=181;i++){const day=addDays(start,i); for(const f of byDate[day]||[])f(bal); if(snapDates.includes(day)) snaps.push({id:'s'+day,date:day,balances:{...bal}});}
  if(mode==='disabled'){ /* flow deleted after confirm */ rec.items=rec.items.filter(x=>x.id!=='exp'); }
  return {rec,entries,snaps};
}
const MODES = { plain: '一般', fx: '外幣尾差', shiftDate: '確認入帳後改日期', otherAcct: '確認入帳後改帳戶', amount: '確認入帳後改金額', disabled: '確認入帳後停用固定項目', hidden: '沒記的帳戶互轉' };
for (const [mode, label] of Object.entries(MODES)) {
  test(`核對對帳：${label}，每個帳戶都對得上`, () => {
    let periods = 0;
    for (let k = 0; k < 60; k++) {
      const { rec, entries, snaps } = world(mode);
      let p = Snapshots.periods(snaps, rec.items, entries, null);
      if (mode === 'hidden') {
        const r = Snapshots.syncInferred({ snapshots: snaps, flows: rec.items, entries, scopeIds: null, dismissed: [] });
        assert.equal(Snapshots.syncInferred({ snapshots: snaps, flows: rec.items, entries: r.entries, scopeIds: null, dismissed: [] }).changed, false, '重算不應再變動');
        p = Snapshots.periods(snaps, rec.items, r.entries, null);
      }
      for (const x of p) { periods++; assert.equal(x.accounts.filter(a => a.unrecordedCents).length, 0, `${x.from}→${x.to}`); }
    }
    assert.ok(periods > 100);
  });
}
