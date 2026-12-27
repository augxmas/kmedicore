// Local integration test. SMTP and Socket.IO broadcasts stay inside this process.
const assert = require('node:assert/strict');
const fs = require('node:fs'),os=require('node:os'),path=require('node:path');
const {once}=require('node:events');
const express=require('express');
require('ts-node/register/transpile-only');
const root=process.cwd();
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'care-consult-'));
fs.copyFileSync(path.join(root,'email-templates.json'),path.join(tmp,'email-templates.json'));
process.chdir(tmp);
process.env.DB_DRIVER='sqlite';
const {default:db,checkDatabaseConnection}=require('../src/config/database');
const {ensureConsultScope}=require('../src/middleware/consult-hospital');
const mails=[],events=[];
require('../src/services/system-mail').systemTransport=()=>({sendMail:async mail=>mails.push(mail)});
const app=express();
app.set('io',{to:room=>({emit:event=>events.push([room,event])})});
app.use(express.json());
app.use('/public',require('../src/routes/consult-public').default);
let role='manager';
app.use('/staff',(req,res,next)=>{
  req.session={advertiser:{id:1},selectedHospital:{id:Number(req.get('clinic'))},
    user:req.get('clinic')==='3' && role!=='advertiser'?{role,id:101}:{role:'advertiser',id:1}};
  next();
},require('../src/routes/consult').default);
async function test(){
  await checkDatabaseConnection();
  await db.execute("UPDATE advertisers SET company_name='비노' WHERE id=1");
  await ensureConsultScope();
  await ensureConsultScope();
  await db.execute("INSERT INTO hospitals(id,company_name,hospital_id,business_no,serial_no,status) VALUES (3,'Mods','mods','111','20260725_0001','approved'),(4,'Other','other','222','BBB','approved')");
  await db.execute("INSERT INTO hospital_agency_requests(hospital_id,advertiser_id,status,token_hash) VALUES (3,1,'approved','a'),(4,1,'approved','b')");
  await db.execute("INSERT INTO managers(id,advertiser_id,name,email,status,hospital_id) VALUES (101,1,'A','staff@example.org','active',3)");
  await db.execute("INSERT INTO doctors(id,advertiser_id,name,email,status,hospital_id) VALUES (101,1,'D','doctor@example.org','active',3)");
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  const call=async (url,body,status=200,h=3)=>{
    const r=await fetch('http://127.0.0.1:'+server.address().port+url,{headers:{clinic:String(h),'Content-Type':'application/json'},method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
    const data=await r.json();
    assert.equal(r.status,status,url+' '+(data.error||''));
    return data;
  };
  try {
    const pub='/public/',key='?h=20260725_0001',other='?h=BBB',email='example@example.org';
    assert.equal((await call(pub+'meta?h=3')).hospital_name,'Mods');
    await call(pub+'meta?h=20260725_0001x',null,404);
    await call(pub+'send-code'+key,{email,language:'ko'});
    const code=mails[0].html.match(/>(\d{6})</)[1];
    await call(pub+'verify-code'+other,{email,code},400);
    const {boardToken}=await call(pub+'verify-code'+key,{email,code});
    const request={boardToken,code,title:'Test',body:'Test',language:'ko'};
    await call(pub+'posts'+other,request,401);
    const created=await call(pub+'posts'+key,request);
    assert.ok(created.chat_url.includes('h=20260725_0001&'));
    assert.deepEqual(events,[['consult:3','consult:changed']]);
    assert.equal((await call('/staff/dashboard-stats')).pending,1);
    assert.equal((await call('/staff/dashboard-stats',null,200,4)).pending,0);
    assert.equal((await call('/staff/posts?status=new')).total,1);
    const detail='/staff/posts/'+created.id;
    await call(detail,null,404,4);
    for (role of ['advertiser','doctor','manager']) {
      assert.equal((await call('/staff/dashboard-stats')).pending,1);
      assert.equal((await call('/staff/posts?status=new')).total,1);
      assert.equal(!!(await call(detail)).previewOnly,role==='doctor');
      if (role==='doctor') {
        await call(detail+'/history',null,403);
        await call(detail+'/answer',{body:'Not assigned'},403);
      }
    }
    const {post}=await call(detail);
    assert.equal(post.hospital_id,3);
    assert.equal(post.advertiser_id,1);
    await call(detail+'/history');
    await call(pub+'my-posts'+key,{boardToken});
    await call(pub+'chat/meta'+other+'&p='+post.id,null,404);
    await call(pub+'chat/join'+key,{email,code,p:post.id,language:'ko'});
    await call('/staff/conversations/'+post.conversation_id+'/messages',null,404,4);
    await call('/staff/conversations/'+post.conversation_id+'/messages');
    await call(detail+'/assign',{handle:'manager'});
    assert.equal((await call(detail)).post.handling_manager_id,101);
    assert.equal((await call('/staff/dashboard-stats')).pending,0);
    role='doctor';
    assert.equal((await call('/staff/dashboard-stats')).pending,0);
    await call(detail,null,403);
    const chat='/staff/conversations/'+post.conversation_id;
    await call(chat+'/messages',null,403);
    await call(chat+'/customer',null,403);
    assert.equal((await call('/staff/conversations')).data.length,0);
    role='manager';
    await call(detail+'/assign',{handle:'doctor',doctor_id:101});
    role='doctor';
    assert.equal((await call(detail)).post.assigned_doctor_id,101);
    assert.equal((await call('/staff/conversations')).data[0].doctor_name,'D');
    await call(chat+'/messages');
    await call(chat+'/customer');
    const handlers={}, rooms=new Set(), emitted=new (require('events').EventEmitter)();
    const sock={id:'doc',connected:true,rooms,handshake:{},request:{session:{
      advertiser:{id:1},selectedHospital:{id:3},user:{role:'doctor',id:101,name:'D'}}},
      on:(key,fn)=>handlers[key]=fn,join:key=>rooms.add(key),leave:key=>rooms.delete(key),
      emit:(key,payload)=>emitted.emit(key,payload)};
    const io=app.get('io');
    io.sockets={sockets:new Map([['doc',sock]])};
    io.on=(key,fn)=>handlers[key]=fn;
    require('../src/realtime/chat').initChat(io);
    await handlers.connection(sock);
    const payload={conversationId:post.conversation_id};
    const history=once(emitted,'chat:history',{signal:AbortSignal.timeout(3000)});
    handlers['chat:join'](payload);
    await history;
    assert.ok(rooms.has('conv:'+post.conversation_id));
    role='manager';
    await db.execute("INSERT INTO doctors(id,advertiser_id,name,email,status,hospital_id) VALUES (102,1,'D2','doctor2@example.org','active',3)");
    await call(detail+'/assign',{handle:'doctor',doctor_id:102});
    assert.ok(!rooms.has('conv:'+post.conversation_id));
    assert.ok(!rooms.has('conv-staff:'+post.conversation_id));
    role='doctor';
    assert.equal((await call('/staff/conversations')).data.length,0);
    await call(chat+'/messages',null,403);
    const denied=once(emitted,'chat:error',{signal:AbortSignal.timeout(3000)});
    handlers['chat:join'](payload);
    await denied;
    role='manager';
    await call('/staff/conversations');
    await call(detail+'/answer',{body:'Response'});
    assert.equal((await call(detail)).answers.length,1);
    assert.ok(mails.at(-1).html.includes('h=20260725_0001&'));
    assert.equal(mails.length,3);
    for(const language of ['en','th']) {
      const address=language+'@example.org';
      await call(pub+'send-code?h=3',{email:address,language});
      const otp=mails.at(-1).html.match(/>(\d{6})</)[1];
      const login=await call(pub+'verify-code'+key,{email:address,code:otp});
      const result=await call(pub+'posts'+key,{...request,language,code:otp,boardToken:login.boardToken});
      assert.equal(result.email_sent,true);
    }
    assert.equal(mails.length,7);
    for(const mail of mails) {
      assert.equal(mail.from.name,'KmediCore');
      assert.match(mail.subject,/^\[Mods\]/);
      assert.doesNotMatch(mail.subject+mail.html,/비노/);
    }
    console.log('Consultation messages use the hospital name only (ko, en, th)');
    console.log('Hospital serial, legacy, isolation, chat, manager alert and assignment passed');
  } finally {server.close();}
}
test().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{await db.end();process.chdir(root);fs.rmSync(tmp,{recursive:true,force:true});});
