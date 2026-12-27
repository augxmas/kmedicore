const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
require('ts-node/register/transpile-only');

const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'care-survey-'));
process.chdir(temp);
process.env.DB_DRIVER = 'sqlite';
const { default: pool, checkDatabaseConnection } = require('../src/config/database');
const app = express();
app.use(express.json());
let user = {role:'doctor',id:110};
app.use((req, res, next) => {
  req.session = {advertiser:{id:1}, user, selectedHospital:{id: Number(req.get('test-hospital') || 3)}};
  next();
});
// No external translation or email requests.
let calls = 0;
require('../src/services/llm.service').translateSurvey = async (texts,lang) => {
  calls++;
  assert.ok(!texts.includes('OPT1'));
  return lang === 'vi' ? null : texts.map(text => lang + '-' + text);
};
app.use('/surveys',require('../src/routes/survey').default);
app.use('/public',require('../src/routes/survey-public').default);

async function test() {
  await checkDatabaseConnection();
  await pool.execute("INSERT INTO hospitals(id,company_name,hospital_id,business_no,serial_no,status) VALUES (3,'Clinic','mods','test','test','approved')");
  await pool.execute("INSERT INTO hospital_agency_requests(hospital_id,advertiser_id,status,token_hash) VALUES (3,1,'approved','test')");
  await pool.execute("INSERT INTO doctors(id,advertiser_id,name,email,status,hospital_id) VALUES (110,1,'Doctor','doc@example.org','active',3)");
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const send = async (url,form,method='POST') => (await fetch(base+url,form ? {
    method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(form)
  } : {})).json();
  try {
    const form = {title:'수술',categories:['안내'],questions:[
      {type:'objective',text:'통증,필수,멀티',options:'있음,OPT1\n없음,OPT2'},
      {type:'subjective',text:'어디,필수,40',precondition:{qIdx:0,values:['OPT1']}}
    ],status:'active'};
    const legacy = await send('/surveys',form);
    assert.ok(legacy.id,JSON.stringify(legacy));
    assert.deepEqual((await send('/surveys/'+legacy.id)).survey.supported_languages,['ko']);
    form.supported_languages = ['en','th','bad'];
    const preview = await send('/surveys/preview-language',{...form,language:'en'});
    assert.equal(preview.pack['있음'],'en-있음');
    const result = await send('/surveys',form);
    assert.ok(result.id, JSON.stringify(result));
    assert.equal(calls,2);
    const url = '/surveys/'+result.id;
    const pub = '/public/test/'+result.id;
    const row = (await send(pub)).survey;
    assert.deepEqual(row.supported_languages,['ko','th','en']);
    assert.deepEqual(row.questions,form.questions);
    assert.equal(row.translations.th['통증'],'th-통증');
    assert.equal(row.translations.en['수술'],'en-수술');
    const answers = [{idx:0,type:'objective',text:'통증',answer:'OPT1'}];
    assert.ok((await send(pub+'/submit',{answers})).ok);
    const [responses] = await pool.execute('SELECT survey_id,advertiser_id,answers FROM survey_submissions WHERE survey_id=?',[result.id]);
    assert.deepEqual(responses,[{survey_id:result.id,advertiser_id:1,answers:JSON.stringify(answers)}]);
    const copy = await send(url+'/duplicate',{});
    assert.equal((await send('/public/test/'+copy.id)).survey.translations.en['수술 (복사)'],'en-수술 (복사)');
    const updated = {...form, title:'상담',supported_languages:['en'],collects_personal_info:1,personal_fields:['name'],privacy_text:'동의'};
    assert.ok((await send(url,updated,'PUT')).ok);
    const edit = (await send(url)).survey;
    assert.deepEqual(edit.supported_languages,['ko','en']);
    assert.equal(edit.translations.en['동의'],'en-동의');
    assert.equal(edit.translations.en['상담'],'en-상담');
    assert.equal(edit.translations.th,undefined);
    const fail = {...form,supported_languages:['vi']};
    assert.ok((await send(url,fail,'PUT')).error);
    assert.equal((await send(pub)).survey.title,'상담');
    const draft = await send('/surveys',{...fail,status:'draft'});
    assert.ok(draft.id);
    assert.ok((await send('/public/test/'+draft.id)).error);
    user = {role:'advertiser',id:1};
    assert.deepEqual((await send('/surveys')).data.find(s => s.id === result.id).supported_languages,['ko','en']);
    const savedPreview = await send(url+'/preview/en');
    assert.equal(savedPreview.pack['상담'],'en-상담');
    assert.equal(savedPreview.temporary,false);
    assert.ok((await send(url+'/preview/ja')).error);
    await pool.execute("UPDATE surveys SET translations=NULL WHERE id=?",[result.id]);
    const tempPreview = await send(url+'/preview/en');
    assert.equal(tempPreview.temporary,true);
    assert.equal(tempPreview.pack['상담'],'en-상담');
    assert.deepEqual((await send(url)).survey.translations,{});
    console.log('Agency preview, language restrictions and no writes OK');
    console.log('Survey packs, preview reuse, options, edit, copy, draft and failure OK');
  } finally { server.close(); }
}
test().catch(error => {console.error(error); process.exitCode=1;}).finally(async () => {
  await pool.end();
  process.chdir(root);
  fs.rmSync(temp,{recursive:true,force:true});
});
