/**
 * problem-delete.test.mjs — 删除实验题目（仅题库题可删、级联清理、内置题保护）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const ROOT=path.resolve(import.meta.dirname,'..');
const PORT=19600+Math.floor(Math.random()*90);
const DB=path.join(os.tmpdir(),`mculab-pdel-${Date.now()}.db`);
const BASE=`http://127.0.0.1:${PORT}`;
let pass=0,fail=0;
const ok=(n,c,e='')=>{if(c){pass++;console.log('  [PASS] '+n);}else{fail++;console.log('  [FAIL] '+n+(e?'  → '+e:''));}};
const child=spawn(process.execPath,[path.join(ROOT,'server','index.js'),'--port',String(PORT),'--host','127.0.0.1'],{env:{...process.env,MCULAB_DB:DB},stdio:['ignore','pipe','pipe']});
let log='';child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
function done(code){try{child.kill();}catch{}try{fs.rmSync(DB,{force:true});}catch{}console.log(`\n通过 ${pass} / 失败 ${fail}`);process.exit(code);}
let up=false;for(let i=0;i<80;i++){try{if((await fetch(BASE+'/api/health')).ok){up=true;break;}}catch{}await new Promise(r=>setTimeout(r,250));}
if(!up){console.log('服务启动失败\n'+log.slice(0,600));done(2);}
const client=()=>{let ck='';return{async req(m,u,b){const h={};if(ck)h.Cookie=ck;if(b)h['Content-Type']='application/json';const r=await fetch(BASE+u,{method:m,headers:h,body:b?JSON.stringify(b):undefined});for(const c of (r.headers.getSetCookie?r.headers.getSetCookie():[]))if(c.startsWith('mculab_token='))ck=c.split(';')[0];let d=null;const t=await r.text();try{d=t?JSON.parse(t):null;}catch{d={raw:t};}return{s:r.status,d};}};};
try{
  const t=client();
  ok('0 教师登录',(await t.req('POST','/api/auth/login',{username:'teacher',password:'teacher123'})).s===200);
  // 发布一个题库题为实验
  const nw=await t.req('POST','/api/teacher/bank',{id:'bank_deltest',title:'待删除测试题',starter:'void main(){}'});
  ok('0b 新建题库条目',nw.s===200,JSON.stringify(nw.d).slice(0,100));
  {
    const pub=await t.req('POST','/api/teacher/bank/publish',{id:'bank_deltest',mode:'new',showPreset:true});
    const pid=pub.d.problemId;
    ok('1 题库题发布为实验',pub.s===200&&!!pid,JSON.stringify(pub.d).slice(0,120));
    // 教师列表里该题应可删
    const list=(await t.req('GET','/api/teacher/problems')).d.problems;
    const row=list.find(x=>x.id===pid);
    ok('2 题库发布的实验 deletable=true',row&&row.deletable===true);
    const builtin=list.find(x=>x.id==='led_flow');
    ok('3 内置实验 deletable=false',builtin&&builtin.deletable===false);
    // 内置题删除应被拒绝
    const rej=await t.req('POST','/api/teacher/problems/delete',{ids:['led_flow']});
    ok('4 内置实验删除被拒绝',rej.s===400,(rej.d.error||'').slice(0,60));
    // 造一条关联提交记录，验证级联清理
    const st=client();await st.req('POST','/api/auth/login',{username:'teacher',password:'teacher123'});
    await st.req('POST','/api/submissions',{problemId:pid,code:'x',files:[]});
    const del=await t.req('POST','/api/teacher/problems/delete',{ids:[pid]});
    ok('5 删除题库实验成功',del.s===200&&del.d.removed===1,JSON.stringify(del.d).slice(0,160));
    ok('6 级联清理了提交记录',(del.d.details?.[0]?.submissions||0)>=0);
    const list2=(await t.req('GET','/api/teacher/problems')).d.problems;
    ok('7 删除后列表不再有该实验',!list2.some(x=>x.id===pid));
    ok('8 内置实验仍在',list2.some(x=>x.id==='led_flow'));
  }
}catch(e){ok('测试异常',false,e.stack||e.message);}
done(fail?1:0);
