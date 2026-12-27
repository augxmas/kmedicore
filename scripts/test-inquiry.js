// Local HTTP tests only. Replace the transport before loading the router.
const assert=require('node:assert/strict');
const express=require('express');
const {once}=require('node:events');
require('ts-node/register/transpile-only');
const mails=[];
require('../src/services/system-mail').systemTransport=()=>({
  sendMail:async mail=>{
    mails.push(mail);
    if (mail.subject.endsWith('partial')) return {accepted:mail.to.slice(0,1),rejected:mail.to.slice(1)};
    if (mail.subject.endsWith('failure')) throw Error('SMTP failed');
    return {accepted:mail.to,rejected:[]};
  }
});
const app=express();
app.use('/api/public/inquiries',require('../src/routes/inquiry').default);
const server=app.listen(0,'127.0.0.1');
async function test() {
  await once(server,'listening');
  let count=0;
  const send=async(fields,status,file)=>{
    const body=new FormData();
    const payload={type:'이용문의',title:'문의 제목',content:'테스트 내용 <br>',...fields};
    for(const [k,v] of Object.entries(payload)) body.set(k,v);
    if (file) body.set('attachment',new Blob([file]),'소개서.pdf');
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/public/inquiries',{
      method:'POST',body,headers:{'X-Forwarded-For':'192.0.2.'+(++count)}});
    const data=await response.json();
    assert.equal(response.status,status,JSON.stringify(data));
    assert.equal(data.ok,status===200);
  };
  await send({name:'  '},400);
  await send({email:'bad'},400);
  await send({phone:'(02) 123-4567'},400);
  await send({mobile:'010abcd1234'},400);
  await send({mobile:'010-123'},400);
  await send({name:'Kim',type:'기타'},400);
  await send({name:'Kim',title:'  '},400);
  await send({name:'Kim',content:' '},400);
  await send({name:'Kim'},400,'invalid');
  await send({name:'Kim'},400,Buffer.alloc(10*1024*1024+1));
  assert.equal(mails.length,0);
  await send({name:'Kim'},200);
  await send({phone:'02-123-4567'},200);
  await send({mobile:'010-0000-1234'},200);
  await send({type:'제휴문의',email:'test@example.org'},200,'%PDF-1.7 test');
  assert.equal(mails.length,4);
  for(const mail of mails) {
    assert.deepEqual(mail.to,['kimch@monorama.kr','jyjsoo@jyjglobal.com']);
    assert.ok(mail.text.includes('테스트 내용 <br>'));
  }
  assert.match(mails[0].subject,/이용문의/);
  assert.match(mails[3].subject,/제휴문의/);
  assert.equal(mails[3].replyTo,'test@example.org');
  assert.equal(mails[3].attachments[0].filename,'소개서.pdf');
  assert.equal(mails[3].attachments[0].content.toString(),'%PDF-1.7 test');
  await send({name:'Kim',title:'partial'},502);
  await send({name:'Kim',title:'failure'},502);
  console.log('Inquiry validation, contacts, attachment, recipients and SMTP failures passed');
}
test().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
