const fs=require('fs'),assert=require('assert/strict'),express=require('express'),os=require('os'),path=require('path');
// Local SQLite only. The mock checks the consultation context and never calls an external model.
require('ts-node/register/transpile-only');
const root=process.cwd();
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'care-appt-'));
process.chdir(tmp);process.env.DB_DRIVER='sqlite';process.env.ANTHROPIC_API_KEY='mock';
let action='create_appointment';let input={doctor_name:'Doc',date:'2030-12-12',time:'13:00',status:'operating',duration_min:120};
require('@anthropic-ai/sdk');require.cache[require.resolve('@anthropic-ai/sdk')].exports=class {messages={create:async r=>{
 if(action==='reschedule_appointment'){
 assert(JSON.stringify(r.messages).includes('Tuesday'));assert(JSON.stringify(r.messages).includes('Ok'));assert(!JSON.stringify(r.messages).includes('a@example.org'));assert(!r.tools.some(t=>t.name==='create_appointment'));
}else assert(!r.tools.find(x=>x.name==='create_appointment').input_schema.required.includes('customer_email'));
 return {usage:{input_tokens:1,output_tokens:2},stop_reason:'tool_use',content:[{type:'tool_use',name:action,input}]};
}}};
const {default:db,checkDatabaseConnection}=require('../src/config/database');
const {bookConversationAppointment:book,systemChat}=require('../src/services/llm.service');
let server;
(async()=>{
 await checkDatabaseConnection();
 await require('../src/middleware/consult-hospital').ensureConsultScope();
 for(const sql of [
 "CREATE TABLE hospital_calendar_days(hospital_id,advertiser_id,holiday_date,name,day_type)",
 "INSERT INTO hospitals(id,company_name,hospital_id,business_no,serial_no,status) VALUES(3,'Test','test','111','TEST','approved')",
 "INSERT INTO hospital_agency_requests(hospital_id,advertiser_id,status,token_hash) VALUES (3,1,'approved','a')",
 "INSERT INTO managers(id,advertiser_id,name,email,status,hospital_id) VALUES (101,1,'A','staff@example.org','active',3)",
 "INSERT INTO managers(id,advertiser_id,name,email,status,hospital_id) VALUES (104,1,'B','staff2@example.org','active',3)",
 "INSERT INTO doctors(id,advertiser_id,name,email,status,hospital_id) VALUES(102,1,'Doc','doc@example.org','active',3),(103,1,'Other','other@example.org','active',3)",
 "INSERT INTO campaigns(id,advertiser_id,hospital_id,campaign_name,from_date,to_date) VALUES ('ABC',1,3,'Test','2026-01-01','2026-12-31')",
 "INSERT INTO customer_visits(id,campaign_id,name,email) VALUES(1,'ABC','Sample','a@example.org')",
 "INSERT INTO chat_conversations(id,advertiser_id,hospital_id,customer_email) VALUES(3,1,3,'a@example.org')"
 ])await db.execute(sql);
 const actor={type:'manager',hospitalId:3,id:101};
 assert.equal((await book(1,{...actor,type:'advertiser'},3,input)).ok,false);
 assert.equal((await book(1,{...actor,hospitalId:4},3,input)).ok,false);
 let alert;
 const reply=await systemChat(1,actor,3,[{role:'user',content:'book surgery'}],'2030-12-11',d=>alert=d);
 console.log(reply);assert.equal(alert,102);
 assert.equal((await book(1,actor,3,input)).ok,false);
 const app=express();app.use((req,res,next)=>{req.session={advertiser:{id:1},selectedHospital:{id:3},user:{id:Number(req.get('doc')),role:'doctor'}};next()},require('../src/routes/schedule').default);
 server=app.listen(0,'127.0.0.1');await require('events').once(server,'listening');
 const get=async(url,id=102,method='GET')=>{const r=await fetch('http://127.0.0.1:'+server.address().port+url,{headers:{doc:id},method});assert.equal(r.status,200);return (await r.json()).data};
 assert.equal((await get('/doctor-alerts',103)).length,0);
 const a=await get('/doctor-alerts');assert.equal(a.length,1);assert.equal(a[0].end_at,'15:00');
 const ap=await get('/appointments?from=2030-12-12&to=2030-12-12');
 assert.equal(ap.length,1);assert.equal(ap[0].visit_id,1);assert.equal(ap[0].status,'operating');
 await get('/doctor-alerts/'+a[0].id+'/read',103,'POST');assert.equal((await get('/doctor-alerts')).length,1);
 await get('/doctor-alerts/'+a[0].id+'/read',102,'POST');assert.equal((await get('/doctor-alerts')).length,0);
 const {latestPlan,decidePlan,chatContext,preparePlan}=require('../src/services/chat-context');
 await db.execute("UPDATE chat_conversations SET customer_lang='en' WHERE id=3");
 for(const [id,sender,text] of [[1,'customer','Can I change this schedule?'],[2,'manager','Tuesday at 1pm?'],[3,'customer','Ok'],[4,'manager','notify the agreed change']])
   await db.execute('INSERT INTO chat_messages(id,advertiser_id,conversation_id,sender_type,original_text,staff_only) VALUES (?,1,3,?,?,?)',[id,sender,text,id===4?1:0]);
 action='reschedule_appointment';input={appointment_id:ap[0].id,date:'2030-12-17',time:'13:00'};
 const draft=await systemChat(1,actor,3,[{role:'user',content:'notify the agreed change'}],'2030-12-11',null,4);
 console.log(draft);
 let p=await latestPlan(1,actor,3);assert.equal(p.state,'pending');assert.deepEqual(p.evidence,['Tuesday at 1pm?','Ok']);assert.match(p.notice,/13:00~15:00/);
 assert.equal((await get('/appointments?from=2030-12-12&to=2030-12-12')).length,1);
 await assert.rejects(decidePlan(1,{...actor,type:'advertiser'},3,4,true));
 await assert.rejects(decidePlan(1,actor,4,4,true));
 await db.execute("INSERT INTO appointments(advertiser_id,doctor_id,status,start_at,end_at) VALUES (1,102,'absent','2030-12-17 14:00:00','2030-12-17 16:00:00')");
 await assert.rejects(decidePlan(1,actor,3,4,true));
 await db.execute("UPDATE appointments SET is_deleted=1 WHERE status='absent'");
 await db.execute("CREATE TRIGGER fail_delivery BEFORE INSERT ON chat_messages BEGIN SELECT RAISE(ABORT, 'mock failure'); END");
 await assert.rejects(decidePlan(1,actor,3,4,true));
 assert.equal((await get('/appointments?from=2030-12-12&to=2030-12-12')).length,1);
 await db.execute('DROP TRIGGER fail_delivery');
 const nextManager={...actor,id:104};
 assert.deepEqual(await latestPlan(1,nextManager,3),p);
 const res=await decidePlan(1,nextManager,3,4,true);
 assert.equal(res.message.translated_text,p.notice);
 await assert.rejects(decidePlan(1,actor,3,4,true));
 assert.equal((await get('/appointments?from=2030-12-12&to=2030-12-12')).length,0);
 assert.equal((await get('/appointments?from=2030-12-17&to=2030-12-17')).length,1);
 assert.equal((await get('/doctor-alerts')).length,1);
 assert.equal((await chatContext(1,actor,3,99)).history[0].chatSent,true);
 const [first]=await get('/appointments?from=2030-12-17&to=2030-12-17');
 const ask=async()=>{const [q]=await db.execute("INSERT INTO chat_messages(advertiser_id,conversation_id,sender_type,original_text,staff_only) VALUES (1,3,'manager','notify',1)");return q.insertId};
 await db.execute('UPDATE appointments SET notified_at=NOW() WHERE id=?',[first.id]);
 const next=await ask();
 await preparePlan(1,actor,3,next,{appointment_id:first.id},false);
 const reminder=await latestPlan(1,actor,3);
 assert.ok(reminder.emailAt&&reminder.chatSent);
 await ask();
 await assert.rejects(decidePlan(1,actor,3,next,true));
 await decidePlan(1,actor,3,next,false);
 assert.equal((await latestPlan(1,actor,3)).state,'cancelled');
 for(let i=0;i<32;i++)await ask();
 const history=await chatContext(1,actor,3,999);
 assert.equal(history.recent.length,30);
 assert.ok(history.earlier.some(x=>x.text==='Ok'));
 console.log('context, approval, conflict, rollback, notification, stale drafts, cancellation and replay passed');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{server?.close();await db.end();process.chdir(root);fs.rmSync(tmp,{recursive:true,force:true})})
