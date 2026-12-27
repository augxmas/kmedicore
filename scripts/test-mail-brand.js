// Run after npm run build. No SMTP or database connection.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const templates = require('../email-templates.json').templates;
const db = require.resolve('../dist/config/database');
const logs = [];
require.cache[db] = { loaded:true, exports:{execute:async (_,values)=>logs.push(values)} };
const mail = require('../dist/services/system-mail');
const messages = [];
mail.systemTransport = () => ({sendMail:async message=>messages.push(message)});
const {sendEmail,sendRawEmail} = require('../dist/services/email.service');
const {loginEmail} = require('../dist/services/login-code');

test('outgoing mail uses KmediCore without changing codes or link destinations',async()=>{
  const to='test@example.invalid';
  assert.equal(mail.systemSender.name,'KmediCore');
  for (const key of Object.keys(templates)) {
    await sendEmail({to,templateKey:key,vars:{code:'012345',company_name:'모노라마',campaign_name:'광고 캠페인'}});
    const {subject,html}=messages.at(-1);
    assert.doesNotMatch(subject+html,/모노라마|광고|KmediCore KmediCore/);
    assert.equal(logs.at(-1)[2],subject);
    if (key==='email_verification') {
      assert.equal(subject,'[KmediCore] 이메일 본인확인 코드');
      assert.match(html,/>KmediCore</);
      assert.match(html,/012345/);
      assert.match(html,/KmediCore \| 대표이사/);
    }
  }
  const url='https://example.invalid/광고?code=012345';
  await sendRawEmail({to,subject:'모노라마 광고 관리 시스템',html:'<a href="'+url+'">광고</a> (주)모노라마'});
  assert.equal(messages.at(-1).subject,'KmediCore');
  assert.equal(messages.at(-1).html,'<a href="'+url+'">KmediCore</a> KmediCore');
  assert.equal(logs.at(-1)[5],messages.at(-1).html);
  for (const part of Object.values(loginEmail('012345'))) assert.match(part,/KmediCore/);
});
