// Run with node scripts/test-campaign-registration.js. No live accounts or DB.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
require('ts-node/register/transpile-only');

const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'care-campaign-'));
process.chdir(temp);
process.env.DB_DRIVER = 'sqlite';
const { default: pool, checkDatabaseConnection } = require('../src/config/database');
const app = express();
const broadcasts = [];
app.set('io', { to: room => ({ emit: event => broadcasts.push({ room, event }) }) });
app.use(express.json(), express.urlencoded({extended:false}));
app.use((req, res, next) => {
  req.session = { advertiser: { id: 1 }, selectedHospital: { id: 3 } };
  if (req.get('x-test-supervisor')) req.session.supervisor = { username: 'test' };
  next();
});
// Mock the OTP session store only. The actual supervisor role guard remains active.
require('../src/services/supervisor-otp').checkSupervisorSession = (req,res,next) => next();
app.use('/api/admin', require('../src/routes/admin').default);
app.use('/api/campaigns', require('../src/routes/campaign').default);

async function test() {
  await checkDatabaseConnection();
  await pool.execute("INSERT INTO hospitals(id,company_name,hospital_id,business_no,serial_no,status) VALUES (3,'Clinic','mods','test','test','approved')");
  await pool.execute("INSERT INTO hospital_agency_requests(hospital_id,advertiser_id,status,token_hash) VALUES (3,1,'approved','test')");
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/campaigns';
  async function create(i) {
    const body = new FormData();
    body.set('campaign_name', '캠페인 ' + i);
    body.set('description', '등록 테스트');
    body.set('from_date', '2099-01-01');
    body.set('to_date', '2099-01-03');
    body.set('supported_languages', 'ko,en,th');
    body.set('lang_campaign_name_en', 'Campaign ' + i);
    body.set('lang_image_url_th', '/uploads/active/1/library/example.png');
    body.set('collect_items', 'channel,email,birth_ym');
    body.set('collect_default_channel', 'line');
    body.set('collect_required_email', '1');
    const res = await fetch(url, { method: 'POST', body });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.match(data.campaignId, /^\d{6}_\d{4}$/);
    return data.campaignId;
  }
  try {
    const first = await create(0);
    const ids = await Promise.all(Array.from({length: 6}, (_, i) => create(i + 1)));
    assert.equal(new Set([first, ...ids]).size, 7);
    const list = await (await fetch(url)).json();
    assert.equal(list.total, 7);
    const row = list.data.find(item => item.id === first);
    const options = JSON.parse(row.collect_item_options);
    assert.equal(options.__localizedText.en.campaign_name, 'Campaign 0');
    assert.equal(options.email.required, true);
    assert.equal(row.image_url, '/uploads/active/1/library/example.png');
    assert.equal(row.hospital_id, 3);
    console.log('Campaign registration, concurrent IDs and list checks passed');
    const feed = async () => (await (await fetch(url+'/popups/mods?lang=th-TH,en')).json()).data;
    const day = new Date(Date.now()+9*3600000).toISOString().slice(0,10);
    await pool.execute('UPDATE campaigns SET from_date=?,to_date=?',[day,day]);
    assert.deepEqual(await feed(), []);
    await pool.execute("UPDATE campaigns SET status='입금확인' WHERE id=?",[first]);
    await pool.execute("UPDATE campaigns SET status='광고중' WHERE id=?",[ids[0]]);
    await pool.execute("UPDATE campaigns SET status='광고중',hospital_id=4 WHERE id=?",[ids[1]]);
    await pool.execute("UPDATE campaigns SET status='광고중',to_date='2020-01-01' WHERE id=?",[ids[2]]);
    await pool.execute("UPDATE campaigns SET status='입금확인',from_date='2099-01-01' WHERE id=?",[ids[3]]);
    await pool.execute("UPDATE campaigns SET status='취소' WHERE id=?",[ids[4]]);
    await pool.execute("UPDATE campaigns SET status='광고중',is_deleted=1 WHERE id=?",[ids[5]]);
    const slides = await feed();
    assert.deepEqual(slides.map(x=>x.id), [ids[0],first]);
    assert.equal(slides[1].lang,'th');
    assert.equal(slides[1].image,row.image_url);
    const active = ids[0];
    const detail = async () => (await (await fetch(url+'/'+active)).json()).data;
    const edit = (extra = {}) => {
      const body = new FormData();
      for (const [key,value] of Object.entries({
        campaign_name:'수정안', description:'수정 설명', discount_rate:'12',
        supported_languages:'ko,en,th', lang_image_url_th:'/uploads/new.png', ...extra
      })) body.set(key,value);
      return fetch(url+'/'+active,{method:'PUT',body});
    };
    const review = (version,decision,admin=true) => fetch(url.replace('/api/campaigns','/api/admin/campaigns/')+active+'/edit-review',{
      method:'PUT',redirect:'manual',headers:{'Content-Type':'application/json',...(admin?{'x-test-supervisor':'1'}:{})},
      body:JSON.stringify({version,decision})
    });
    const alerts = async () => {
      const response = await fetch(url.replace('/api/campaigns','/api/admin/campaign-edit-requests'), {
        headers:{'x-test-supervisor':'1'}
      });
      assert.equal(response.status,200);
      return (await response.json()).data;
    };
    assert.deepEqual(await alerts(),[]);
    const statuses = async () => {
      const result = await (await fetch(url + '/statuses')).json();
      assert.equal(result.advertiserId, 1);
      assert.ok(!result.data.some(row => row.id === ids[5]));
      assert.ok(result.data.every(row => !('pending_edit' in row)));
      return result.data.find(row => row.id === active);
    };
    assert.equal((await statuses()).status, '광고중');
    broadcasts.length = 0;
    const original = await detail();
    assert.equal((await edit({from_date:'2099-01-01'})).status,400);
    assert.equal((await edit({to_date:'2099-01-01'})).status,400);
    assert.equal((await edit()).status,200);
    assert.equal((await statuses()).review,'pending');
    assert.deepEqual(broadcasts,[{room:'adv:1',event:'campaign:changed'}]);
    const v1 = (await detail()).edit_version;
    assert.deepEqual((await alerts()).map(a=>a.id),[active]);
    assert.equal((await detail()).campaign_name,original.campaign_name);
    assert.equal((await feed())[0].image,slides[0].image);
    assert.equal((await review(v1,'approve',false)).ok,false);
    assert.equal((await edit({edit_version:v1})).status,200);
    assert.equal((await review(v1,'approve')).status,409);
    assert.deepEqual((await alerts()).map(a=>a.edit_version),[(await detail()).edit_version]);
    assert.equal((await review((await detail()).edit_version,'reject')).status,200);
    assert.equal((await detail()).pending_edit,null);
    assert.equal((await statuses()).review,'reject');
    assert.deepEqual(await alerts(),[]);
    assert.equal((await detail()).campaign_name,original.campaign_name);
    assert.equal((await edit()).status,200);
    const version = (await detail()).edit_version;
    assert.equal((await review(version,'approve')).status,200);
    assert.equal((await review(version,'approve')).status,409);
    assert.deepEqual(await alerts(),[]);
    assert.equal((await statuses()).review,'approve');
    assert.equal(broadcasts.length,5);
    assert.ok(broadcasts.every(msg => msg.room === 'adv:1' && msg.event === 'campaign:changed'));
    const approved = await detail();
    for (const key of ['from_date','to_date','ad_days','status']) assert.equal(approved[key],original[key]);
    assert.equal(approved.campaign_name,'수정안');
    assert.equal(approved.discount_rate,12);
    assert.equal(approved.pending_edit,null);
    assert.equal((await feed())[0].image,'/uploads/new.png');
    assert.equal(approved.image_url,'/uploads/new.png');
    console.log('Campaign edit, review and publication checks passed');
    const { token } = slides[1];
    for (const event of ['click','view','click']) {
      const response = await fetch(url+'/popups/mods/'+first,{method:'POST',body:new URLSearchParams({token,event})});
      assert.equal(response.status,204);
    }
    for (const source of [token, null]) {
      const response = await fetch(url+'/form/'+first, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({popup_token:source, email:'test@example.org', birth_ym:'200101'})
      });
      assert.equal(response.status,200);
    }
    const stats = async () => (await (await fetch(url)).json()).data.find(item=>item.id===first);
    const counts = await stats();
    assert.deepEqual([counts.popup_views,counts.popup_clicks,counts.popup_leads,counts.popup_patients,counts.customer_count],[1,1,1,0,2]);
    const [[entry]] = await pool.query('SELECT visit_id FROM campaign_popup_views WHERE token=?',[token]);
    const response = await fetch(url+'/customer-visits/'+entry.visit_id, {
      method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({hospital_patient_id:'patient'})
    });
    assert.equal(response.status,200);
    assert.equal((await stats()).popup_patients,0);
    await pool.execute('UPDATE customer_visits SET user_id=? WHERE id=?',['patient',entry.visit_id]);
    assert.equal((await stats()).popup_patients,1);
    await pool.execute("UPDATE hospital_agency_requests SET status='pending'");
    assert.deepEqual(await feed(),[]);
    console.log('Popup eligibility, attribution and conversion checks passed');
  } finally {
    server.close();
  }
}

test().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await pool.end();
  process.chdir(root);
  fs.rmSync(temp, {recursive:true, force:true});
}).catch(error => { console.error(error); process.exitCode = 1; });
